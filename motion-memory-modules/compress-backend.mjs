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
import { normalizeCompressRules, autoThresholdPercent } from './context-rules.mjs'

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
/**
 * 找到**全部** compaction 引擎实例。
 *
 * ⚠ 0.3.0 起的真实结构：`dsh-base` 的 compaction-basic 被 `web-app` 配置 disable，
 * 每个 preset 的 cordis 组里各有一份独立实例（`isolate: {compaction: true}` 的 group →
 * 每个 preset 一个 BasicCompactionEngine）。registry 里通常同时有多个 `compaction` provision；
 * 只 patch 第一个会让其他 preset 的会话仍走原生摘要（自动压力压缩接管失效）。
 * 另外 preset 可能是懒挂载的，调用方应在 pre-step 节流重扫，给新实例补装。
 *
 * @returns {{engines: Array<{engine:object, via:string, fiber:string}>, names:string[]}}
 */
export function findCompactionEngines(ctx) {
  const names = []
  const engines = []
  const seen = new Set()
  // 形状校验：除了有这两个方法，还要看参数个数 —— 真引擎是
  // compactRegion(start, end, agent, signal) / summarize(input, agent, signal)，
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
  const pushName = (n) => { if (n && names.indexOf(n) < 0) names.push(n) }
  const add = (v, via, fiberName) => {
    if (!probe(v) || seen.has(v)) return false
    seen.add(v)
    engines.push({ engine: v, via, fiber: String(fiberName || '') })
    return true
  }

  // ① 同 scope（web profile / 未 isolate 的情况）
  try { add(ctx.get('compaction'), 'ctx.get', '') } catch (e) {}
  // ② 放宽 fiber 状态（strict=false：只要求 provide 过，不要求当时 active）
  try {
    const e = ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get('compaction', false) : null
    add(e, 'ctx.reflect.get', '')
  } catch (e) {}
  // ③ 跨 isolate scope：遍历 registry → runtime.fibers → fiber.provisions，全部收集
  try {
    const reg = ctx.registry
    const runtimes = reg && typeof reg.values === 'function' ? [...reg.values()] : []
    for (const rt of runtimes) {
      let fibers = []
      try { fibers = rt && rt.fibers ? [...rt.fibers] : [] } catch (e) { fibers = [] }
      for (const fiber of fibers) {
        let provs = []
        try { provs = (fiber && fiber.provisions && fiber.provisions[Symbol.iterator]) ? [...fiber.provisions] : [] } catch (e) { provs = [] }
        const fname = String((fiber && fiber.runtime && fiber.runtime.name) || (fiber && fiber.name) || (rt && rt.name) || '?')
        for (const p of provs) {
          if (!p || !p.name) continue
          pushName(p.name)
          if (p.name === 'compaction') add(p.value, 'registry:' + fname, fname)
        }
      }
    }
  } catch (e) {}
  return { engines, names }
}

/**
 * 兼容旧调用：返回第一个匹配的引擎（诊断 / 命令入口用），count 为实例总数。
 * @returns {{engine:object|null, via:string, names:string[], count:number}}
 */
export function findCompactionEngine(ctx) {
  const all = findCompactionEngines(ctx)
  const first = all.engines[0] || null
  return { engine: first ? first.engine : null, via: first ? first.via : '', names: all.names, count: all.engines.length }
}

/**
 * 调引擎写盘一次。两条路径**互补**（compaction-basic:456-461 的守卫）：
 *   ① `compactRegion(owner='current-turn')`：要求会话里有 open turn —— 模型在一轮对话的
 *      工具调用里触发时成立；
 *   ② `compactNow(owner=null)`：要求「agent 空闲 + 会话无 open turn」—— 人在输入框里敲
 *      `/mmcompact` 时正是这个状态（命令不在轮次内执行）。
 * 所以先试 ①，命中 `no open turn` 再换 ②。两者选区口径一致：compactNow 内部用
 * `selectCompactableRange(retainTokens=0)`，即从首个可压表面节点（跳过受保护的初始 system/message）到「保持 tool 配对平衡的尾节点前一个」，
 * 与调用方给的 [首个可压节点, nodes[n-2]] 同义。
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
 * 首个可压缩表面节点下标：当前 DSH 的 surface[0] 可能是受保护的初始
 * system/message（compactRegion / selectCompactableRange 都不替换它）。
 * 与引擎 systemHead 同口径：仅头节点是 system/message 时跳过一个节点。
 */
export function firstCompactableIndex(agent, nodes) {
  const list = Array.isArray(nodes) ? nodes : []
  if (!list.length) return 0
  try {
    const session = agent && agent.session
    let head = null
    if (session && typeof session.eventAt === 'function') head = session.eventAt(list[0])
    if (!head && session && session.surface && Array.isArray(session.surface.systemNodes)) {
      if (session.surface.systemNodes.some(n => n && n.seq === list[0])) return 1
    }
    if (head && head.type === 'system/message') return 1
  } catch (e) {}
  return 0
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

/**
 * 接管 DSH 普通 pressure 自动压缩的触发阈值（规则列表的 auto 档）。
 *
 * 为什么要补丁：DSH compaction-basic 在 agent/pre-step 里调用
 * `compactIfNeeded(agent, 'pressure', signal)` → `compactPressure`，再用
 * `engine.config.thresholdRatio`（默认 0.8）算阈值。插件的 compress.rules 要让
 * 用户自定义的 auto 档真正生效，必须改这个判断。最小安全边界：
 *   - 只拦 trigger==='pressure'；context-overflow（100% 非模型兜底）原样转调原生。
 *   - 没有 auto 档 → 不接管，回落 DSH 原生阈值（官方百分比生效；溢出兜底仍在原生路径）。
 *   - 模型切换走原生 `compactPressure(agent, switched, signal, true)`，不经过这里，
 *     因此保留 DSH 自己的阈值与失败语义（不会因调高 auto 档导致切模型失败）。
 *   - 原生 compactPressure 在第一次 await 之前就读取 this.config 并算出 policy；
 *     这里只在同步调用窗口内换 config，拿到 promise 后立刻还原，避免影响并发会话。
 *   - DSH 的 pressureBudget（contextWindow - reservedCompletionTokens - headroomTokens）
 *     仍会取 min，因此窗口较小时实际触发点可能早于 auto 档；这是保留原生的安全余量，
 *     不在本补丁里动 headroom（避免摘要请求超出路由窗口）。
 * 幂等：engine.__mmRuleBackend 挡住重复包装。
 * @param {{engine:object, getRules?:()=>Array, isEnabled?:()=>boolean, logger?:object}} options
 * @returns {boolean}
 */
export function installRuleBackend(options) {
  const o = options || {}
  const engine = o.engine
  const logger = o.logger || null
  const warn = (m) => { try { if (logger && typeof logger.warn === 'function') logger.warn(m) } catch (e) {} }
  const info = (m) => { try { if (logger && typeof logger.info === 'function') logger.info(m) } catch (e) {} }
  if (!engine || typeof engine.compactIfNeeded !== 'function') {
    warn('motion-memory: compression engine has no compactIfNeeded; rule backend not installed')
    return false
  }
  if (engine.__mmRuleBackend === true) return true
  const getRules = typeof o.getRules === 'function' ? o.getRules : () => undefined
  const isEnabled = typeof o.isEnabled === 'function' ? o.isEnabled : () => true
  const origCompactIfNeeded = engine.compactIfNeeded.bind(engine)

  engine.compactIfNeeded = async function (agent, trigger, signal) {
    // 溢出兜底/其它触发：完全保留 DSH 原生逻辑
    if (trigger !== 'pressure') return origCompactIfNeeded(agent, trigger, signal)
    let enabled = true
    try { enabled = isEnabled() !== false } catch (e) {}
    // 插件压缩总开关关闭时退回 DSH 原生行为（不改变用户没启用本插件时的触发时机）
    if (!enabled) return origCompactIfNeeded(agent, trigger, signal)
    let pct = null
    try { pct = autoThresholdPercent(normalizeCompressRules(getRules())) } catch (e) {}
    // 规则里没有「自动」档（被移除/未设）→ 不接管，回落 DSH 原生阈值（官方百分比生效）
    if (pct === null) return origCompactIfNeeded(agent, trigger, signal)
    const engineCfg = engine.config
    if (!engineCfg || typeof engineCfg !== 'object' || typeof engineCfg.thresholdRatio !== 'number') {
      // 引擎配置形状变了 → 不猜，沿用原生判断
      return origCompactIfNeeded(agent, trigger, signal)
    }
    // resolveCompactSpec 要求 retainTokens < thresholdTokens；按 retainRatio 留一点余量，
    // 防止用户把 auto 档设得比 DSH 的尾部保留比例还低时直接抛配置错误。
    const retainRatio = Number(engineCfg.retainRatio)
    const minRatio = Number.isFinite(retainRatio) ? Math.min(0.99, Math.max(0.02, retainRatio + 0.01)) : 0.02
    let ratio = Math.min(0.99, Math.max(pct / 100, minRatio))
    // DSH 0.4.0-alpha.1+：compaction-basic 新增 minSummaryTokens 校验 —— 触发阈值必须给摘要请求
    // 留出 minSummaryTokens 输出（fittedOutputCap >= mins），否则首次请求后每个 step 记录
    // `step compaction failed` 并跳过自动压缩。默认 headroom 32768 时恒安全；仅当引擎配置的
    // headroomTokens 小于所需余量（默认 mins=16384 → 需 21846）时，按窗口钳低 ratio 并抬 headroom。
    let headroomOverride
    if (engineCfg.minSummaryTokens !== undefined) {
      try {
        const mins = Number(engineCfg.minSummaryTokens) > 0
          ? Number(engineCfg.minSummaryTokens)
          : Math.min(16384, Number(engineCfg.maxTokens) || 65536)
        // 与 compaction-basic output-cap.inputBudget 同式：room - min(32768, room/4) >= mins
        const roomMin = mins <= 3 * 32768 ? Math.ceil(mins * 4 / 3) : mins + 32768
        const headroomCfg = Number.isFinite(Number(engineCfg.headroomTokens)) ? Number(engineCfg.headroomTokens) : 32768
        if (headroomCfg < roomMin) {
          let W = 0
          try {
            const llmSvc = (engine.ctx && (engine.ctx.llm || (typeof engine.ctx.get === 'function' ? engine.ctx.get('llm') : null))) || null
            const hdr = agent && agent.session && typeof agent.session.requestHeader === 'function'
              ? agent.session.requestHeader() : null
            const hc = hdr && hdr.config
            if (llmSvc && hc && typeof llmSvc.resolveModelInfo === 'function') {
              const info = await llmSvc.resolveModelInfo(hc.provider, hc.model, signal)
              W = Number(info && info.context && info.context.contextWindow) || 0
            }
          } catch (e) { W = 0 }
          if (W > roomMin) {
            const cap = Math.max(0.01, (W - roomMin) / W)
            if (ratio > cap) ratio = cap
            headroomOverride = roomMin
            warn('motion-memory: auto threshold clamped for minSummaryTokens (ratio=' + ratio.toFixed(4) + ', headroomTokens=' + roomMin + ')')
          } else {
            warn('motion-memory: headroomTokens (' + headroomCfg + ') is below the minSummaryTokens room (' + roomMin + '); automatic compaction may be rejected by DSH config validation')
          }
        }
      } catch (e) {}
    }
    const needOverride = Math.abs(ratio - engineCfg.thresholdRatio) > 1e-9 || headroomOverride !== undefined
    if (!needOverride) return origCompactIfNeeded(agent, trigger, signal)

    let pendingPromise
    const prevConfig = engine.config
    try {
      engine.config = Object.freeze({
        ...engineCfg,
        thresholdRatio: ratio,
        ...(headroomOverride !== undefined ? { headroomTokens: headroomOverride } : {}),
      })
    } catch (e) {
      // 引擎实例不让改 config → 不猜，沿用原生阈值
      warn('motion-memory: cannot override engine.config for rule threshold; using native threshold')
      return origCompactIfNeeded(agent, trigger, signal)
    }
    try {
      pendingPromise = origCompactIfNeeded(agent, trigger, signal)
    } finally {
      try { engine.config = prevConfig } catch (e) {}
    }
    return await pendingPromise
  }
  engine.__mmRuleBackend = true
  info('motion-memory: rule backend installed (pressure auto threshold follows compress.rules)')
  return true
}
