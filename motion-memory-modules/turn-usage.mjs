/**
 * motion-memory 轮次工具使用情况模块（turn-usage）
 *
 * 目标：模型查询某个轮次时，除了「用户说了什么 + 末尾几步」，再多一段
 * 「本轮工具使用情况」——由适配插件把它自己的调用重新解读成一句人话。
 * 模型看结论，不必逐步回放。
 *
 * 注册（插件侧，数组提交，见 register）：
 *   { key, description, tools: [{ name, expectedMs }], handler(payload) => string|null }
 *
 * 三种形态由 tools 数组长度决定，无需额外声明：
 *   0 个 → 无工具（恒定触发，只给会话+轮次）
 *   1 个 → 单工具（该工具本轮有调用才触发）
 *   多个 → 多工具（任一命中即触发）
 *
 * 超时：Σ(该工具命中次数 × 该工具 expectedMs)，再乘安全余量；
 *       无工具形态固定用 defaultToolMs，不参与合计。
 * 保护：单项超时不影响其他项；整体还有查询级总预算，到点先返回已完成的。
 *
 * 纯逻辑模块：不做 IO、不读会话日志，事件数据由调用方（主文件）备好传入。
 */

import { buildRegistryIndex, keysOfTool } from './usage-attrib.mjs'

/** 单项固定开销（毫秒）：handler 起一次就是这么多，与命中条数无关 */
export const DEFAULT_BASE_MS = 300
/** 每多一条命中的预估增量（毫秒）：纯文本整理，一条命中远小于一次完整处理 */
export const DEFAULT_INCR_MS = 20
/** 兼容旧名（v0.5.4 用过 defaultToolMs 表示「每次命中 300ms」，实测在长轮次上会放大到 130s） */
export const DEFAULT_TOOL_MS = DEFAULT_INCR_MS
/** 查询级总预算（毫秒）：所有功能并行，到点先出已完成的部分 */
export const DEFAULT_TOTAL_MS = 5000
/** 单项输出上限（字） */
const DEFAULT_PER_KEY_CHARS = 400
/** 总输出上限（字） */
const DEFAULT_TOTAL_CHARS = 1200
/** 预估 × 余量，避免刚好卡在预估线上被误判超时 */
const TIMEOUT_MARGIN = 1.5

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0 }

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, Math.max(0, ms)))
}

/** 单行化 + 限长（超长中间省略），返回值里的换行会打乱「一条 key 一行」的排版 */
function oneLine(text, cap) {
  const s = String(text === undefined || text === null ? '' : text).replace(/\s*\n+\s*/g, ' ⏎ ').trim()
  const n = Math.max(40, Math.floor(num(cap) || DEFAULT_PER_KEY_CHARS))
  if (s.length <= n) return s
  return s.slice(0, n) + ' …（省略 ' + (s.length - n) + ' 字）'
}

/**
 * 归一化单条注册项；不合法返回 null（由调用方记警告并跳过）。
 * @param raw - 插件提交的原始项
 * @returns 归一化后的项，或 null
 */
export function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object') return null
  const key = String(raw.key || '').trim()
  if (!key) return null
  const handler = raw.handler
  if (typeof handler !== 'function') return null
  const tools = []
  for (const t of (Array.isArray(raw.tools) ? raw.tools : [])) {
    // 允许简写：'ci_read' 等价于 { name: 'ci_read' }
    const name = typeof t === 'string' ? t : String((t && t.name) || '').trim()
    if (!name) continue
    const expectedMs = num(t && t.expectedMs) || 0
    if (tools.some(x => x.name === name)) continue
    tools.push({ name, expectedMs: expectedMs > 0 ? expectedMs : 0 })
  }
  return {
    key,
    description: String(raw.description || '').trim(),
    tools,
    handler,
    kind: tools.length === 0 ? 'no-tool' : (tools.length === 1 ? 'single-tool' : 'multi-tool'),
  }
}

/**
 * 建一个轮次工具使用登记表 + 分发器。
 * @param options {{ defaultToolMs?, totalBudgetMs?, perKeyChars?, totalChars?, warn? }}
 * @returns 注册表与执行入口
 */
export function createTurnUsage(options) {
  const opts = options || {}
  const defaultToolMs = num(opts.expectedMs) || num(opts.defaultToolMs) || DEFAULT_INCR_MS
  const baseMsOption = num(opts.baseMs) || DEFAULT_BASE_MS
  const totalBudgetMs = num(opts.totalBudgetMs) || DEFAULT_TOTAL_MS
  const perKeyChars = num(opts.perKeyChars) || DEFAULT_PER_KEY_CHARS
  const totalChars = num(opts.totalChars) || DEFAULT_TOTAL_CHARS
  const warn = typeof opts.warn === 'function' ? opts.warn : () => {}
  // 配置动态读取：让「设置页改完不用重启」也覆盖到本模块（与插件其它域的 cfg() 同源）
  const getConfig = typeof opts.getConfig === 'function' ? opts.getConfig : () => ({})

  /** 合并静态默认 + 动态配置，每次执行时现算 */
  function resolved() {
    let c = {}
    try { c = getConfig() || {} } catch (e) { c = {} }
    return {
      enabled: c.enabled !== false,
      baseMs: num(c.baseMs) || baseMsOption,
      defaultToolMs: num(c.expectedMs) || num(c.defaultToolMs) || defaultToolMs,
      totalBudgetMs: num(c.totalBudgetMs) || totalBudgetMs,
      perKeyChars: num(c.perKeyChars) || perKeyChars,
      totalChars: num(c.totalChars) || totalChars,
    }
  }

  /** 注册项（保持提交顺序，输出也按这个顺序） */
  let entries = []

  /**
   * 批量登记（数组提交）。同 key 重复登记以**后提交者**为准（插件热重载时是覆盖语义）。
   * @param list - 注册项数组
   * @returns 实际生效的条目数
   */
  function register(list) {
    const incoming = Array.isArray(list) ? list : [list]
    const normalized = []
    for (const raw of incoming) {
      const item = normalizeEntry(raw)
      if (!item) { warn('turn-usage: 注册项被忽略（缺 key 或 handler 不是函数）'); continue }
      normalized.push(item)
    }
    if (!normalized.length) return 0
    const map = new Map()
    for (const e of entries) map.set(e.key, e)
    for (const e of normalized) map.set(e.key, e)
    // 用原顺序 + 新增项追加，保证老功能位置稳定
    const next = []
    const seen = new Set()
    for (const e of entries) {
      const v = map.get(e.key)
      if (v && !seen.has(e.key)) { next.push(v); seen.add(e.key) }
    }
    for (const e of normalized) {
      if (!seen.has(e.key)) { next.push(map.get(e.key)); seen.add(e.key) }
    }
    entries = next
    return normalized.length
  }

  /** 当前登记的功能列表（给「可选功能 key」注入用，不含 handler） */
  function list() {
    return entries.map(e => ({
      key: e.key,
      description: e.description,
      kind: e.kind,
      tools: e.tools.map(t => t.name),
    }))
  }

  function clear() {
    entries = []
  }

  function size() {
    return entries.length
  }

  /**
   * 反向索引：工具名 → 功能 key 集合（一个工具可归多个功能）。
   * 同时登记 MCP 去前缀名（`mcp__ci__read` ↔ `ci_read`），
   * 否则插件注册 `ci_read` 时匹配不到 2/3 的调用。
   * @returns {Map<string, Set<string>>}
   */
  function indexTools() {
    return buildRegistryIndex(entries)
  }

  /**
   * 走轮次索引里的 calls，按 key 收集命中。
   * @param turnIndex - buildTurnIndex 的结果
   * @param turnNums - 要处理的轮次号数组
   * @returns {Map<string, Array<{turn:number, tool:string, step:number, callId:string, args:string, a:object|null}>>}
   */
  function collectHits(turnIndex, turnNums) {
    const byTool = indexTools()
    const out = new Map()
    for (const turn of (turnNums || [])) {
      const rec = turnIndex && turnIndex.turns && turnIndex.turns.get(turn)
      const calls = (rec && rec.calls) || []
      for (const c of calls) {
        const keys = keysOfTool(c.name, byTool)
        if (!keys) continue
        for (const k of keys) {
          let arr = out.get(k)
          if (!arr) { arr = []; out.set(k, arr) }
          arr.push({
            turn,
            tool: c.name,
            step: c.step,
            callId: c.callId || '',
            args: c.args || '',
            a: c.a || null,
          })
        }
      }
    }
    return out
  }

  /**
   * 该功能的超时预算：**固定开销 + 按命中增量**，再乘余量。
   *
   * v0.5.4 的算法是「每次命中都按 300ms 计」，在真实数据上会失控：实测每轮 290 次调用
   * 会算成 130 秒，而 p90 的 36 次就已经 16 秒，远超查询级 5 秒预算。
   * 300ms 是「handler 起一次」的量级，不是「多一条命中」的量级。
   *
   *   timeout = max(baseMs, Σ(命中次数 × 该工具 expectedMs)) × 1.5
   */
  function timeoutOf(entry, hits, conf) {
    const c = conf || resolved()
    const base = c.baseMs
    const fallback = c.defaultToolMs
    if (!entry.tools.length) return Math.max(50, base)
    const cost = new Map(entry.tools.map(t => [t.name, t.expectedMs || fallback]))
    let total = 0
    for (const h of hits) total += (cost.get(h.tool) || fallback)
    return Math.max(50, Math.round(Math.max(base, total) * TIMEOUT_MARGIN))
  }

  /** 带超时的单项调用：超时返回 { timeout: true }，不抛 */
  async function callOne(entry, payload, timeoutMs) {
    let timer
    try {
      const text = await Promise.race([
        Promise.resolve().then(() => entry.handler(payload)),
        new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { __timeout: true })), timeoutMs) }),
      ])
      return { ok: true, text }
    } catch (e) {
      if (e && e.__timeout) return { ok: false, timeout: true }
      return { ok: false, error: e }
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  /**
   * 分发并格式化。
   * @param hitsByKey - collectHits 的结果
   * @param meta - { sessionId, turns:number[] }
   * @returns 追加文本（可能为空串）
   */
  async function run(hitsByKey, meta) {
    if (!entries.length) return ''
    const conf = resolved()
    if (!conf.enabled) return ''
    const sessionId = String((meta && meta.sessionId) || '')
    const turns = (meta && meta.turns) || []
    const multiTurn = turns.length > 1

    const results = []
    const tasks = []
    for (const entry of entries) {
      const all = hitsByKey.get(entry.key) || []
      const noTool = entry.tools.length === 0
      // 无工具：恒定触发，每轮一次（多轮时也只给会话+轮次，故一次即可）
      if (noTool) {
        const payload = { sessionId, turn: turns[0] || 0, key: entry.key }
        const timeoutMs = timeoutOf(entry, [], conf)
        tasks.push(callOne(entry, payload, timeoutMs).then(r => {
          results.push({ entry, turn: turns[0] || 0, noTool: true, ...r })
        }))
        continue
      }
      // 有工具：按轮次分组，一轮一次（payload 的语义是「某一轮」）
      const byTurn = new Map()
      for (const h of all) {
        let arr = byTurn.get(h.turn)
        if (!arr) { arr = []; byTurn.set(h.turn, arr) }
        arr.push(h)
      }
      for (const [turn, hits] of byTurn) {
        const payload = {
          sessionId,
          turn,
          key: entry.key,
          hits: hits.map(h => ({ tool: h.tool, step: h.step, callId: h.callId, args: h.args, a: h.a })),
        }
        const timeoutMs = timeoutOf(entry, hits, conf)
        tasks.push(callOne(entry, payload, timeoutMs).then(r => {
          results.push({ entry, turn, hits, ...r })
        }))
      }
    }
    if (!tasks.length) return ''

    // 查询级总预算：到点先出已完成的，其余标未完成
    const all = Promise.all(tasks)
    await Promise.race([all, sleep(conf.totalBudgetMs)])
    const done = results.length
    const pending = (new Set(tasks)).size - done

    const lines = []
    let used = 0
    for (const r of results) {
      const label = multiTurn ? '轮次 ' + r.turn + ' · ' + r.entry.key : r.entry.key
      if (r.timeout) {
        lines.push('  · ' + label + '：插件处理响应超时')
        continue
      }
      if (!r.ok) {
        warn('turn-usage: ' + r.entry.key + ' 处理失败 ' + String((r.error && r.error.message) || r.error))
        continue
      }
      const text = oneLine(r.text, conf.perKeyChars)
      if (!text) continue
      if (used + text.length > conf.totalChars) {
        lines.push('  ·（其余功能省略：超出 ' + conf.totalChars + ' 字上限）')
        break
      }
      used += text.length
      lines.push('  · ' + label + '：' + text)
    }
    if (pending > 0) lines.push('  ·（' + pending + ' 个功能未在 ' + conf.totalBudgetMs + 'ms 内完成）')
    if (!lines.length) return ''
    // 只返回条目行，标题由调用方拼（多会话/内置统计行要与插件行合并）
    return lines.join('\n')
  }

  return { register, list, clear, size, indexTools, collectHits, timeoutOf, run }
}
