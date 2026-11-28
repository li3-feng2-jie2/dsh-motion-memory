/**
 * motion-memory 轮次标记模块（turn-marks）
 *
 * 第一批两个能力（**不实现压缩后端**）：
 *   ① expandAtSession：openTurn 里以 `@` 开头的会话段替换成当前会话 id（纯函数，可复用）
 *   ② memory_turn_mark：轮次意图标记（intent-only）+ readTurnMarks：倒查解析
 *
 * 标记本身不落盘、不改记忆表层、不触发压缩：它只依赖宿主已经写进会话日志的
 * `tool/call`（参数）+ `tool/result`（是否 ok）两条事件。压缩后端将来读
 * readTurnMarks(sid) 自行决定怎么用。
 */

import { buildTurnIndex } from './turn-digest.mjs'

/** 标记工具名（与注册壳、倒查两侧共用） */
export const TURN_MARK_TOOL = 'memory_turn_mark'

/** 优先级：数值越大越难被覆盖；keep 永不被覆盖 */
const OP_PRIORITY = { fold: 1, precis: 2, keep: 3 }

// ── ① @ 当前会话简写 ──────────────────────────────────────────────────────────

/**
 * 把 openTurn 里以 `@` 开头的会话段替换成当前 sid。
 *   会话id@轮次 的语法允许省略会话 id：`@12:last` / `@1-80:last` / `@12`
 * 只处理「段首」（串首或分号/换行之后）的 `@`，其余段原样保留。
 *
 * @param {string} openTurn 原始 openTurn 串
 * @param {string} sid 当前会话 id（空则原样返回，由调用方兜底报错）
 * @returns {string}
 */
export function expandAtSession(openTurn, sid) {
  const raw = String(openTurn == null ? '' : openTurn)
  const cur = String(sid == null ? '' : sid).trim()
  if (!raw || !cur) return raw
  // 段分隔符只有分号/换行（与 parseTurnSpec 一致）；空白不算分隔
  return raw.replace(/(^|[;\n])([ \t]*)@/g, (m, sep, ws) => sep + ws + cur + '@')
}

// ── ①b 子代理编号简写 ─────────────────────────────────────────────────────────

/**
 * 把 openTurn 里的 `S1` / `sub:S1` 会话段替换成子代理的 childId。
 *
 * 编号来自当前会话的子代理登记表（`turn-digest` 的 `index.subagents`，按 catalog 顺序 S1..Sn，
 * 与压缩产物里的「子代理名录」用的是同一套号）。子代理会话在 sessions 下的目录名就是裸
 * childId（主会话是 `session-<uuid>`），所以替换后 `readTurnRef` 能直接读它自己的轮次：
 * `S1@3:last` = 子代理 1 的第 3 轮（用户话 + 末步），`S1@1-34:last` = 全程摘录。
 *
 * 查不到的编号原样保留，让 readTurnRef 走它自己的「未找到」分支，避免静默读错会话。
 *
 * @param {string} ref openTurn 串（可已做过 @ 简写）
 * @param {object|Map} map 编号 → childId，形如 { S1: 'dfaea1d6-…' }
 * @returns {string}
 */
export function expandSubRef(ref, map) {
  const raw = String(ref == null ? '' : ref)
  if (!raw || !map) return raw
  const lookup = (no) => {
    const key = 'S' + String(Number(no))
    if (map instanceof Map) return map.get(key) || ''
    return map[key] || ''
  }
  return raw.replace(/(^|[;\n])([ \t]*)(?:sub:)?S(\d+)@/gi, (m, sep, ws, no) => {
    const cid = lookup(no)
    return cid ? sep + ws + cid + '@' : m
  })
}

// ── 轮次参数解析 ──────────────────────────────────────────────────────────────

/**
 * 解析 turns 参数：`38` / `38,41` / `38-42` / `38,41-43` / `12.2`（子轮次 = 轮.子）
 * @returns {{ok:boolean, error?:string, items:Array<{turn:number,sub:number}>, text:string}}
 */
export function parseMarkTurns(spec) {
  const raw = String(spec == null ? '' : spec).trim()
  const bad = (error) => ({ ok: false, error, items: [], text: '' })
  if (!raw) return bad('缺少 turns（轮次）')
  const items = []
  const seen = new Set()
  const labels = []
  const push = (turn, sub) => {
    const key = sub ? turn + '.' + sub : String(turn)
    if (seen.has(key)) return
    seen.add(key)
    items.push({ turn, sub: sub || 0 })
    labels.push(key)
  }
  for (const piece of raw.split(/[,，、\s]+/)) {
    const p = piece.trim()
    if (!p) continue
    let m = p.match(/^(\d+)\s*\.\s*(\d+)$/)
    if (m) {
      const turn = Number(m[1])
      const sub = Number(m[2])
      if (turn < 1 || sub < 1) return bad('轮次必须 ≥ 1：' + p)
      push(turn, sub)
      continue
    }
    m = p.match(/^(\d+)\s*[-~～]\s*(\d+)$/)
    if (m) {
      let a = Number(m[1])
      let b = Number(m[2])
      if (a > b) { const x = a; a = b; b = x }
      if (a < 1) return bad('轮次必须 ≥ 1：' + p)
      if (b - a > 1000) return bad('轮次区间过大（>1000）：' + p)
      for (let t = a; t <= b; t++) push(t, 0)
      continue
    }
    m = p.match(/^(?:sub:)?[Ss](\d+)$/)
    if (m) {
      const no = Number(m[1])
      if (no < 1) return bad('子代理编号必须 ≥ 1：' + p)
      const key = 'S' + no
      if (!seen.has(key)) {
        seen.add(key)
        items.push({ turn: 0, sub: 0, sno: no })
        labels.push(key)
      }
      continue
    }
    if (/^\d+$/.test(p)) {
      const turn = Number(p)
      if (turn < 1) return bad('轮次必须 ≥ 1：' + p)
      push(turn, 0)
      continue
    }
    return bad('轮次片段无法识别：' + p)
  }
  if (!items.length) return bad('turns 为空')
  if (items.length > 2000) return bad('轮次数量过多（' + items.length + '）')
  return { ok: true, items, text: labels.join(', ') }
}

// ── 事件解析（倒查标记） ──────────────────────────────────────────────────────

function parseArguments(v) {
  if (!v) return null
  if (typeof v === 'object') return v
  const s = String(v).trim()
  if (!s) return null
  try { const o = JSON.parse(s); return o && typeof o === 'object' ? o : null } catch (e) { return null }
}

/** tool/call 与 tool/result 的 callId 位置兼容两种形状 */
function callIdOf(data) {
  const d = data || {}
  if (d.callId) return String(d.callId)
  const src = d.message && d.message.source
  if (src && src.callId) return String(src.callId)
  if (d.toolCallId) return String(d.toolCallId)
  return ''
}

/**
 * tool/result 是否 ok:true。宿主只持久化渲染后的文本，因此按三档判定：
 *   1) 结构化对象里的 ok 布尔（d.result / d.output）
 *   2) 文本本身是 JSON（含 ok 布尔）
 *   3) 工具自己约定的文本前缀：✔ = 已记录 / ✘ = 未记录
 * 都没有时按 isError/error 兜底（未报错视为成功）。
 */
function resultOk(data) {
  const d = data || {}
  let errorFlag = !!(d.error || d.isError === true)
  const texts = []
  const walk = (content) => {
    if (!Array.isArray(content)) return
    for (const c of content) {
      if (!c || typeof c !== 'object') continue
      if (c.isError === true) errorFlag = true
      if (typeof c.text === 'string') texts.push(c.text)
      if (Array.isArray(c.content)) walk(c.content)
    }
  }
  walk(d.message && d.message.content)
  if (typeof d.content === 'string') texts.push(d.content)
  if (typeof d.text === 'string') texts.push(d.text)
  const cands = [d.result, d.output, d.data, ...texts]
  for (const c of cands) {
    if (c && typeof c === 'object' && typeof c.ok === 'boolean') return c.ok
    if (typeof c === 'string') {
      const s = c.trim()
      if (s.charAt(0) === '{') {
        try {
          const o = JSON.parse(s)
          if (o && typeof o.ok === 'boolean') return o.ok
        } catch (e) {}
      }
      if (s.charAt(0) === '✔') return true
      if (s.charAt(0) === '✘') return false
    }
  }
  return !errorFlag
}

/**
 * 同一轮的合并规则：优先级高者胜（keep > precis > fold），同级后写覆盖先写；
 * keep 一旦写入永不被覆盖（含后续 keep，保留最早那条的 reason）。
 */
function mergeMark(map, turn, entry) {
  const prev = map.get(turn)
  if (prev && prev.op === 'keep') return
  if (prev && OP_PRIORITY[entry.op] < OP_PRIORITY[prev.op]) return
  map.set(turn, entry)
}

/**
 * 纯函数：从事件数组里收集有效标记。
 * @param {Array} events 会话事件（{type, seq, time, data}）
 * @returns {Map<number,{op:string,reason:string,precis:string,subTurn:number,seq:number}>}
 */
export function collectTurnMarks(events) {
  const list = events || []
  const results = new Map()
  for (const e of list) {
    if (!e || e.type !== 'tool/result') continue
    const id = callIdOf(e.data)
    if (!id) continue
    results.set(id, resultOk(e.data))
  }
  const out = new Map()
  for (const e of list) {
    if (!e || e.type !== 'tool/call') continue
    const d = e.data || {}
    if (String(d.name || '') !== TURN_MARK_TOOL) continue
    const id = callIdOf(d)
    if (!id || results.get(id) !== true) continue
    const args = parseArguments(d.arguments)
    if (!args) continue
    const op = String(args.op || '')
    if (!OP_PRIORITY[op]) continue
    const parsed = parseMarkTurns(args.turns)
    if (!parsed.ok) continue
    const seq = Number(e.seq) || 0
    for (const it of parsed.items) {
      mergeMark(out, it.sno ? ('S' + it.sno) : it.turn, {
        op,
        reason: String(args.reason || ''),
        precis: String(args.precis || ''),
        subTurn: it.sub || 0,
        seq,
      })
    }
  }
  return out
}

// ── 依赖绑定 + 按事件数缓存 ───────────────────────────────────────────────────

let eventsReader = null
let tokenEstimator = null
let langTokensProvider = null
// 当前模型档案的压缩参数（由 motion-memory.js 注入；用于 allowPrecis 门控）
let paramsProvider = null

/** 由 motion-memory.js 在拿到 readSessionEvents / estimateTokens 后注入一次 */
export function bindTurnMarkDeps(deps) {
  const d = deps || {}
  if (typeof d.readSessionEvents === 'function') eventsReader = d.readSessionEvents
  if (typeof d.estimateTokens === 'function') tokenEstimator = d.estimateTokens
  if (typeof d.compressParams === 'function') paramsProvider = d.compressParams
  if (typeof d.langTokens === 'function') langTokensProvider = d.langTokens
  else if (Array.isArray(d.langTokens)) { const t = d.langTokens; langTokensProvider = () => t }
}

// 与 turnIndexCache 同策略：按 sid 缓存，以事件数组长度做失效判据；超过 32 收缩到 16
const marksCache = new Map()

/**
 * 倒查某会话的轮次标记。
 * @param {string} sid 会话 id
 * @returns {Promise<Map<number,{op:string,reason:string,precis:string,subTurn:number,seq:number}>>}
 */
export async function readTurnMarks(sid) {
  const id = String(sid || '')
  if (!id) return new Map()
  if (!eventsReader) throw new Error('readTurnMarks: 未绑定会话事件读取器（bindTurnMarkDeps）')
  const events = (await eventsReader(id)) || []
  const hit = marksCache.get(id)
  if (hit && hit.count === events.length) return new Map(hit.marks)
  const marks = collectTurnMarks(events)
  marksCache.set(id, { count: events.length, marks })
  if (marksCache.size > 32) {
    for (const k of marksCache.keys()) { if (marksCache.size <= 16) break; marksCache.delete(k) }
  }
  return new Map(marks)
}

// ── ② memory_turn_mark 工具实现 ──────────────────────────────────────────────

function tokenOf(text) {
  if (tokenEstimator) {
    let lt = null
    try { lt = langTokensProvider ? langTokensProvider() : null } catch (e) { lt = null }
    return tokenEstimator(text, lt)
  }
  return Math.ceil(String(text || '').length / 2)
}

const WIN_PATH_RE = /[A-Za-z]:\\[^\s"'（）()【】\[\]{},;:：]+/g
const POSIX_PATH_RE = /(?:^|[\s"'（(【\[,，;；=:：])(\/[A-Za-z0-9_\-./]+)/g

/** 抽取两类路径：`[A-Za-z]:\...` 与 `/...`（排除 // 与纯 /） */
function extractPaths(text) {
  const s = String(text || '')
  const out = []
  const push = (v) => {
    const p = String(v || '').replace(/[.,;:：]+$/, '')
    if (!p || p === '/' || p.indexOf('//') === 0) return
    if (out.indexOf(p) >= 0) return
    out.push(p)
  }
  let m
  WIN_PATH_RE.lastIndex = 0
  while ((m = WIN_PATH_RE.exec(s))) push(m[0])
  POSIX_PATH_RE.lastIndex = 0
  while ((m = POSIX_PATH_RE.exec(s))) push(m[1])
  return out
}

/** precis 是否保留了该路径（原样或统一成 / 后比对，避免转义差异误杀） */
function containsPath(text, p) {
  if (text.indexOf(p) >= 0) return true
  const norm = (x) => String(x).replace(/\\/g, '/')
  return norm(text).indexOf(norm(p)) >= 0
}

/**
 * precis 的比对原文：纯轮次取该轮全部真用户消息；子轮次取对应 step 的文本。
 * （真用户消息由 buildTurnIndex 用 source.kind 过滤过，注入消息不计）
 */
function precisSource(index, items) {
  const parts = []
  for (const it of items) {
    const rec = index.turns.get(it.turn)
    if (!rec) continue
    if (it.sub) {
      for (const s of rec.steps || []) if (Number(s.step) === it.sub && s.text) parts.push(s.text)
    } else {
      for (const u of rec.users || []) if (u) parts.push(u)
    }
  }
  return parts.join('\n')
}

const uniq = (arr) => { const o = []; for (const x of arr || []) if (o.indexOf(x) < 0) o.push(x); return o }

/**
 * memory_turn_mark 的 run 体：只校验 + 回显，不写盘、不改表层、不触发压缩。
 * 真正的「记录」是宿主已经写下的 tool/call 事件本身。
 */
export async function memCmdTurnMark(args, meta) {
  const a = args || {}
  const fail = (msg) => ({ ok: false, text: '✘ 未记录：' + msg })
  const op = String(a.op || '').trim()
  if (!OP_PRIORITY[op]) return fail('op 必须是 fold / keep / precis')
  const parsed = parseMarkTurns(a.turns)
  if (!parsed.ok) return fail(parsed.error)
  const reason = String(a.reason == null ? '' : a.reason).trim()
  if (op === 'fold' && reason.length < 10) {
    return fail('op=fold 必须给出 reason（≥10 字），说明为什么本轮不必再回顾')
  }
  const precis = String(a.precis == null ? '' : a.precis).trim()
  if (op === 'precis' && !precis) return fail('op=precis 必须给出 precis（重述后的正文）')
  // ④ 档案行「精确引用」：当前模型的档案禁止 precis 时直接拒绝（默认允许）
  if (op === 'precis' && paramsProvider) {
    let allow = true
    try { const p = paramsProvider(meta || {}); if (p && p.allowPrecis === false) allow = false } catch (e) {}
    if (!allow) return fail('当前模型档案禁止精确引用（allowPrecis=false）：设置 → 运动记忆 · 会话压缩 → ④ 模型档案 → 展开该行 → 精确引用')
  }

  const sid = String((meta && meta.session) || '')
  if (!sid) return fail('当前会话不可用')
  if (!eventsReader) return fail('会话事件读取器未就绪')

  let events = []
  try { events = (await eventsReader(sid)) || [] } catch (e) {
    return fail('会话日志读取失败：' + String((e && e.message) || e))
  }
  const index = buildTurnIndex(events)
  const known = new Set()
  for (const x of index.turnSeqs || []) known.add(x.turn)
  for (const t of index.turns.keys()) known.add(t)
  const knownSubs = new Set((index.subagents || []).map(s => s.no))
  const missing = parsed.items
    .filter(it => (it.sno ? !knownSubs.has(it.sno) : !known.has(it.turn)))
    .map(it => (it.sno ? 'S' + it.sno : (it.sub ? it.turn + '.' + it.sub : String(it.turn))))
  if (missing.length) {
    return fail('轮次不存在：' + missing.join(', ') + '（会话共 ' + (index.maxTurn || 0) + ' 轮）')
  }

  const warnings = []
  if (op === 'precis') {
    const subItems = parsed.items.filter(it => it.sno)
    const turnItems = parsed.items.filter(it => !it.sno)
    if (subItems.length) {
      warnings.push('子代理标记 ' + subItems.map(it => 'S' + it.sno).join(',')
        + ' 不做逐字硬校验（没有可比的用户原文）；原文可用 @sub:S' + subItems[0].sno + ' 回读')
    }
    if (turnItems.length) {
      const source = precisSource(index, turnItems)
      if (!source.trim()) return fail('该轮次没有可重述的用户原文')

      // 1 必保：文件路径缺任一 → 拒绝
      const paths = extractPaths(source)
      const missingPaths = paths.filter(p => !containsPath(precis, p))
      if (missingPaths.length) return fail('precis 缺少必保文件路径：' + missingPaths.join('  '))

      // 4 必须比原文短 30% 以上 → 否则拒绝
      const st = tokenOf(source)
      const pt = tokenOf(precis)
      if (pt > st * 0.7) {
        return fail('precis 不够短：约 ' + pt + ' tokens，原文约 ' + st + ' tokens（需比原文短 30% 以上）')
      }

      // 2 必提：全大写报错码缺 → 只警告
      const codes = uniq(source.match(/\b[A-Z][A-Z0-9_]{5,}\b/g) || [])
      const missingCodes = codes.filter(c => precis.indexOf(c) < 0)
      if (missingCodes.length) warnings.push('全大写报错码未保留（不阻断）：' + missingCodes.join(', '))

      // 3 必提：数值概括需写「另有 N 处数值」→ 只警告
      const nums = (source.match(/\d+(?:\.\d+)?/g) || []).length
      if (nums > 0 && !new RegExp('(?:另有\\s*)?' + nums + '\\s*处数值').test(precis)) {
        warnings.push('原文另有 ' + nums + ' 处数值，precis 未写「另有 ' + nums + ' 处数值」')
      }
    }
  }
  const subCount = parsed.items.filter(it => it.sub).length
  const head = '✔ 已标记：op=' + op + ' · 轮次 ' + parsed.text
    + (subCount ? '（含 ' + subCount + ' 个子轮次）' : '') + ' · 将在压缩时生效'
  const lines = [head]
  if (op === 'keep') lines.push('原因：' + (reason || '用户要求保留'))
  if (op === 'fold') lines.push('原因：' + reason)
  for (const w of warnings) lines.push('⚠ ' + w)
  return {
    ok: true,
    text: lines.join('\n'),
    data: { op, turns: parsed.items.map(it => (it.sub ? it.turn + '.' + it.sub : String(it.turn))), warnings },
  }
}
