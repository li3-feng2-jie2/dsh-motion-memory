/**
 * motion-memory 压缩后端补丁（批次 3，v2）
 *
 * 插件不能 import harness 的类，接管方式是给单例引擎实例打补丁。这里做两件事：
 *   ① compactRegion / compactNow（手动路径）：进入前用 computePlan 算好计划，按会话 id 暂存；
 *   ② summarize：有暂存计划就用它渲染检查点，否则原样转调 origSummarize。
 *
 * 为什么必须两段式：`SummarizationInput` 只有 system/tools/messages，没有轮次归属，
 * summarize 无法自己判断「哪条消息属于哪一轮」；只能让外层先算、内层直接用。
 *
 * ⚠ v2 关键修正：**主路径改为 compactRegion，不是 compactNow**。
 *   `compactNow` 内部走 `agent.runMaintenance` 且 region 用 `owner:null`，
 *   要求「agent 空闲 + 会话无 open turn」（region.ts:172-183）。而本插件的
 *   `memory_compress_commit` 是在一轮对话的工具调用里执行的 —— 那时 turn 必然开着，
 *   所以 compactNow 一定会被自己的守卫拒掉（`the session already has an open turn`）。
 *   `compactRegion` 用的是 `owner:'current-turn'` / `stability:'whole-surface'`，
 *   允许 open turn，正是工具内触发该走的路径。
 *   compactNow 的 patch 仍保留：DSH 自带的手动压缩命令若被调用也能用上 digest 摘要。
 *
 * 约束：
 *   - 自动路径 compactIfNeeded 不 patch（它没有 pending → 原生摘要）。
 *   - 补丁幂等：engine.__mmDigestBackend 挡住重复包装（套娃会无限递归）。
 *   - 渲染失败回落 origSummarize：宁可走原生摘要，也不能让压缩整体失败。
 *
 * 依赖注入（便于单测 mock）：engine / logger / readSessionEvents / readTurnMarks /
 * paramsFor(agent) / langTokens()。
 */

import { computePlan, renderText } from './compress-plan.mjs'

function msgOf(e) {
  return String((e && e.message) || e)
}

/** 会话 id：引擎摘要与工具侧都以 agent.session.id 为准，agent.id 兜底 */
export function agentSidOf(agent) {
  try {
    const s = agent && agent.session && agent.session.id
    if (s) return String(s)
  } catch (e) {}
  try { return String((agent && agent.id) || '') } catch (e) { return '' }
}

/**
 * 找压缩引擎实例。
 *
 * ⚠ desktop profile 的 preset 把 compaction 放在 `isolate: {compaction: true}` 的 group 里
 * （见 profiles/desktop/cordis.patch.yml 的 preset-super-code → plugins → compaction）。
 * Cordis 的 isolate 只换 store 的 label：root 层的 `ctx.get('compaction')` 查的是 root label，
 * 拿到 undefined —— 但实例本身仍挂在那个 fiber 的 `provisions` 上，所以沿 registry 能捞回来。
 *
 * @param {object} ctx 插件上下文
 * @returns {{engine:object|null, via:string, names:string[]}} names = 扫到的服务名（诊断用）
 */
export function findCompactionEngine(ctx) {
  const names = []
  // 形状校验：除了有这两个方法，还要看参数个数 —— 真引擎是
  // compactRegion(start, end, agent, signal) / summarize(input, agent, abort)，
  // 而某些 Proxy 桩或占位对象上任何属性都是函数，靠 length 把它们挡掉。
  const probe = (v) => {
    try {
      return !!v
        && typeof v.compactRegion === 'function'
        && typeof v.summarize === 'function'
        && Number(v.compactRegion.length) >= 2
        && Number(v.summarize.length) >= 1
    } catch (e) { return false }
  }
  const push = (n) => { if (n && names.indexOf(n) < 0) names.push(n) }

  // ① 同 scope（web profile / 未 isolate 的情况）
  try { const e = ctx.get('compaction'); if (probe(e)) return { engine: e, via: 'ctx.get', names } } catch (e) {}
  // ② 放宽 fiber 状态（strict=false：只要求 provide 过，不要求当时 active）
  try {
    const e = ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get('compaction', false) : null
    if (probe(e)) return { engine: e, via: 'ctx.reflect.get', names }
  } catch (e) {}

  // ③ 跨 isolate scope：遍历 registry → runtime.fibers → fiber.provisions
  try {
    const reg = ctx.registry
    const runtimes = reg && typeof reg.values === 'function' ? [...reg.values()] : []
    for (const rt of runtimes) {
      for (const fiber of (rt && rt.fibers) || []) {
        const provs = (fiber && fiber.provisions) || []
        for (const p of provs) {
          if (!p || !p.name) continue
          push(p.name)
          if (p.name === 'compaction' && probe(p.value)) {
            return { engine: p.value, via: 'registry:' + String((fiber && fiber.name) || '?'), names }
          }
        }
      }
    }
  } catch (e) {}
  return { engine: null, via: '', names }
}

/**
 * 调引擎写盘一次。两条路径**互补**（compaction-basic:456-461 的守卫）：
 *   ① `compactRegion(owner='current-turn')`：要求会话里有 open turn —— 模型在一轮对话的
 *      工具调用里触发时成立；
 *   ② `compactNow(owner=null)`：要求「agent 空闲 + 会话无 open turn」—— 人在输入框里敲
 *      `/mmcompact` 时正是这个状态（命令不在轮次内执行）。
 * 所以先试 ①，命中 `no open turn` 再换 ②。两者选区口径一致：compactNow 内部用
 * `selectCompactableRange(retainTokens=0)`，即从 surface[0] 到「保持 tool 配对平衡的尾节点前一个」，
 * 与调用方给的 [nodes[0], nodes[n-2]] 同义。
 *
 * @param {object} engine 压缩引擎（已装 digest 补丁）
 * @param {object} agent 当前 agent
 * @param {number} start 选区起点 seq
 * @param {number} end 选区终点 seq
 * @param {{logger?:object, signal?:AbortSignal, sourceCommandId?:string}} [opts]
 * @returns {Promise<{result:object|null, path:string, error:Error|null}>}
 */
export async function compactWithFallback(engine, agent, start, end, opts) {
  const o = opts || {}
  const warn = (m) => { try { if (o.logger && typeof o.logger.warn === 'function') o.logger.warn(m) } catch (e) {} }
  const newSignal = () => (o.signal || new AbortController().signal)

  let lastErr = null
  // ① 轮次内路径
  try {
    const r = await engine.compactRegion(start, end, agent, newSignal())
    if (r) return { result: r, path: 'compactRegion', error: null }
    lastErr = new Error('compactRegion 返回空结果')
  } catch (e) {
    lastErr = e
  }
  const msg = String((lastErr && lastErr.message) || lastErr)
  if (!/no open turn/i.test(msg)) return { result: null, path: 'compactRegion', error: lastErr }

  // ② 轮次外路径：命令入口（/mmcompact）走这条
  if (typeof engine.compactNow !== 'function') {
    return { result: null, path: 'compactNow', error: new Error(msg + '（引擎没有 compactNow，无法在轮次外压缩）') }
  }
  warn('motion-memory: no open turn; falling back to compactNow (command path)')
  try {
    const r = await engine.compactNow(agent, newSignal(), o.sourceCommandId)
    if (!r) return { result: null, path: 'compactNow', error: new Error('会话太短：没有可压缩区间（compactNow 返回 null）') }
    return { result: r, path: 'compactNow', error: null }
  } catch (e) {
    return { result: null, path: 'compactNow', error: e }
  }
}

/** 从 agent.session.surface 里取表面节点 seq 数组（兼容数组与 {nodes:[]} 两种形状） */
export function surfaceNodesOf(agent) {
  try {
    const surf = agent && agent.session && agent.session.surface
    if (!surf) return null
    if (Array.isArray(surf)) return surf.slice()
    if (Array.isArray(surf.nodes)) return surf.nodes.slice()
    return null
  } catch (e) {
    return null
  }
}

/**
 * 算一次压缩计划。失败一律返回 null（调用方回落原生摘要），绝不抛。
 * @returns {Promise<object|null>}
 */
export function makePlanComputer(deps) {
  const o = deps || {}
  const warn = (m) => { try { if (o.logger && typeof o.logger.warn === 'function') o.logger.warn(m) } catch (e) {} }
  const readSessionEvents = o.readSessionEvents
  const readTurnMarks = o.readTurnMarks
  const paramsFor = typeof o.paramsFor === 'function' ? o.paramsFor : () => ({})
  // 本次生效的 marks（含命令里的模型预选结果）：patch 内部会重算计划，
  // 只读磁盘标记会把模型预选丢掉，所以调用方可以覆盖
  const marksFor = typeof o.marksFor === 'function' ? o.marksFor : null
  const langTokens = typeof o.langTokens === 'function' ? o.langTokens : () => null

  return async function computePlanFor(agent) {
    try {
      const sid = agentSidOf(agent)
      if (!sid || typeof readSessionEvents !== 'function') return null
      // readSessionEvents 可能是同步（帧级缓存）也可能是异步 —— 一律 await
      const events = await readSessionEvents(sid)
      if (!events || !events.length) return null
      let marks = new Map()
      let overrode = false
      try {
        const extra = marksFor ? await marksFor(agent) : null
        if (extra instanceof Map) { marks = extra; overrode = true }
      } catch (e) {}
      if (!overrode) {
        try {
          const m = typeof readTurnMarks === 'function' ? await readTurnMarks(sid) : null
          if (m instanceof Map) marks = m
        } catch (e) {}
      }
      const p = await paramsFor(agent) || {}
      return computePlan({
        sid, events, marks,
        mode: p.mode,
        budget: p.budget,
        hintTokens: p.hintTokens,
        retainTokens: p.retainTokens,
        subagentTokens: p.subagentTokens,
        subPoolTokens: p.subPoolTokens,
        includeSubagents: p.includeSubagents,
        subagentSkipDone: p.subagentSkipDone,
        fullCap: p.fullCap,
        window: p.window,
        turnMarks: p.turnMarks,
        turnMarksTime: p.turnMarksTime,
        langTokens: langTokens(),
        // 真写入：产物必须 ≤ 预算（渲染开销纳入分配）；区间为引擎原生全前缀
        fitRender: true,
        nativeFullRange: true,
      })
    } catch (e) {
      warn('motion-memory: digest plan computation failed; native summary will be used: ' + msgOf(e))
      return null
    }
  }
}

/**
 * 给引擎实例装 digest 补丁。
 * @param {object} options { engine, logger, readSessionEvents, readTurnMarks, paramsFor, marksFor, langTokens }
 * @returns {boolean} 是否已装好（含原本已装）
 */
export function installDigestBackend(options) {
  const o = options || {}
  const engine = o.engine
  const logger = o.logger || null
  const warn = (m) => { try { if (logger && typeof logger.warn === 'function') logger.warn(m) } catch (e) {} }
  const info = (m) => { try { if (logger && typeof logger.info === 'function') logger.info(m) } catch (e) {} }

  if (!engine
    || typeof engine.summarize !== 'function'
    || typeof engine.compactRegion !== 'function') {
    warn('motion-memory: compression engine unavailable; digest backend not installed')
    return false
  }
  // 幂等：重复调用（ready 前后各一次 / 热重载后手动补装）不得套娃 patch
  if (engine.__mmDigestBackend === true) return true

  const computePlanFor = makePlanComputer({
    logger,
    readSessionEvents: o.readSessionEvents,
    readTurnMarks: o.readTurnMarks,
    paramsFor: o.paramsFor,
    marksFor: o.marksFor,
    langTokens: o.langTokens,
  })

  const origSummarize = engine.summarize.bind(engine)
  const origCompactRegion = engine.compactRegion.bind(engine)
  const origCompactNow = typeof engine.compactNow === 'function' ? engine.compactNow.bind(engine) : null
  // 会话 id → 计划。两个会话并发压缩时按 sid 隔离，不会互相串计划。
  const pendingBySid = new Map()

  /**
   * 包一层：进入前确保有 pending，退出（无论成败）清掉自己创建的那份。
   * 已有的 pending（外层 compactNow 设好的）不动，留给外层清。
   */
  async function withPending(agent, call) {
    const key = agentSidOf(agent) || '__agent__'
    let created = false
    if (!pendingBySid.has(key)) {
      const plan = await computePlanFor(agent)
      if (plan) { pendingBySid.set(key, plan); created = true }
    }
    try {
      return await call()
    } finally {
      if (created) pendingBySid.delete(key)
    }
  }

  // 主路径：工具内触发（owner='current-turn'，允许 open turn）
  const compactRegionPatched = function (start, end, agent, signal) {
    return withPending(agent, () => origCompactRegion(start, end, agent, signal))
  }
  compactRegionPatched.__mmOriginal = origCompactRegion

  // 备用：DSH 自带手动命令走这条（要求 idle + 无 open turn）
  const compactNowPatched = origCompactNow
    ? function (agent, signal, sourceCommandId) {
      return withPending(agent, () => origCompactNow(agent, signal, sourceCommandId))
    }
    : null
  if (compactNowPatched) compactNowPatched.__mmOriginal = origCompactNow

  const summarizePatched = async (input, agent, signal) => {
    const plan = pendingBySid.get(agentSidOf(agent) || '__agent__')
    if (!plan) return origSummarize(input, agent, signal)
    try {
      const text = renderText(plan)
      if (!String(text || '').trim()) throw new Error('empty rendered checkpoint')
      // 未走 LLM：unmarked template summarizer（SummaryResult 第二分支），
      // provider/model 记录真实来源；rawOutput / llmStreamCall 一并省略。
      return {
        summary: [{ type: 'text', text }],
        provider: 'motion-memory',
        model: 'digest',
      }
    } catch (e) {
      // 渲染失败宁可走原生摘要，也不能让压缩整体失败
      warn('motion-memory: digest render failed; falling back to native summary: ' + msgOf(e))
      return origSummarize(input, agent, signal)
    }
  }
  summarizePatched.__mmOriginal = origSummarize

  engine.compactRegion = compactRegionPatched
  if (compactNowPatched) engine.compactNow = compactNowPatched
  engine.summarize = summarizePatched
  engine.__mmDigestBackend = true
  info('motion-memory: digest backend installed (compactRegion + summarize)')
  return true
}
