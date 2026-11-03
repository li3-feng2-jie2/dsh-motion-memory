/**
 * motion-memory 轮次轻量读取模块（turn-digest）
 *
 * 目的：按「会话id@轮次」定位历史对话，但**不全量读原文**——压缩上下文还留着才有意义。
 * 提供三种低开销视图 + 一次扫描建索引：
 *
 *   user   只看用户说了什么（同一轮的多条用户消息全收）
 *   last   用户要求 + 模型**最后一步**输出
 *   tailN  用户要求 + 末尾 N 步（旧 readTurnTail 口径）
 *   step   指定步数段
 *   full   整轮（旧 readTurn 口径，兜底）
 *
 * 多值查询语法：
 *   session-a@12                 单轮整读
 *   session-a@12:user            单轮只看用户
 *   session-a@1,3,5-8:user       多轮（逗号/区间）
 *   session-a@1-30:last          区间 + 末步视图
 *   session-a@1-3; session-b@7,9:user   多会话（分号/换行分隔）
 *
 * 一次查询里同一会话只解压一次（buildTurnIndex 由调用方按 sid 复用），
 * 之后所有轮次读出都是内存切片。
 */

import { textOfContent, usageOf } from './event-text.mjs'

const MODE_ALIASES = new Map([
  ['user', 'user'], ['users', 'user'], ['用户', 'user'],
  ['last', 'last'], ['末步', 'last'], ['末', 'last'],
  ['full', 'full'], ['all', 'full'], ['全', 'full'],
])

/**
 * 解析轮次引用规格（支持多会话、多轮次、模式后缀）。
 * @returns {{ok:boolean, scopes:Array, errors:string[]}}
 */
export function parseTurnSpec(spec) {
  const raw = String(spec || '').trim()
  const scopes = []
  const errors = []
  if (!raw) return { ok: false, scopes, errors: ['（空引用）'] }
  for (const part of raw.split(/[;\n]+/)) {
    const seg = part.trim()
    if (!seg) continue
    const at = seg.lastIndexOf('@')
    if (at <= 0) { errors.push(seg); continue }
    const sid = seg.slice(0, at).trim()
    // 剥掉句子切分 / 节约模式后缀
    let body = seg.slice(at + 1).trim()
      .replace(/#s\d+$/, '')
      .replace(/:truncated(#s\d+)?$/, '')
    let mode = 'full'
    let tailN
    let stepFrom
    let stepTo
    const m = body.match(/^(.*?):(user|users|用户|last|末步|末|full|all|全|tail(\d+)|step(\d+)(?:-(\d+))?)$/)
    if (m) {
      body = m[1]
      if (MODE_ALIASES.has(m[2])) mode = MODE_ALIASES.get(m[2])
      else if (m[3] !== undefined) { mode = 'tail'; tailN = Number(m[3]) }
      else if (m[4] !== undefined) { mode = 'step'; stepFrom = Number(m[4]); stepTo = m[5] !== undefined ? Number(m[5]) : Number(m[4]) }
    }
    const turns = []
    for (const piece of body.split(/[,，]/)) {
      const t = piece.trim()
      if (!t) continue
      const rm = t.match(/^(\d+)\s*[-~～]\s*(\d+)$/)
      if (rm) {
        let a = Number(rm[1])
        let b = Number(rm[2])
        if (a > b) { const x = a; a = b; b = x }
        turns.push([a, b])
      } else if (/^\d+$/.test(t)) {
        turns.push([Number(t), Number(t)])
      } else {
        errors.push(seg + '（轮次片段无法识别：' + t + '）')
      }
    }
    if (!turns.length) { errors.push(seg); continue }
    scopes.push({ sid, turns, mode, tailN, stepFrom, stepTo })
  }
  return { ok: scopes.length > 0, scopes, errors }
}

/** 轮次区间 → 升序去重数组（带 maxTurn 截断） */
export function expandTurns(ranges, maxTurn) {
  const out = []
  const seen = new Set()
  const cap = Number.isFinite(maxTurn) && maxTurn > 0 ? maxTurn : Infinity
  for (const [a, b] of ranges || []) {
    const hi = Math.min(b, cap === Infinity ? b : cap)
    for (let t = a; t <= hi; t++) { if (!seen.has(t)) { seen.add(t); out.push(t) } }
  }
  return out.sort((x, y) => x - y)
}

/**
 * 是否为「用户本人发言」。
 * 会话日志里 user/message 混着系统注入（runtime-context / skill-catalog /
 * compact-checkpoint / motion-memory / agent-message / subagent-settled …），
 * 唯一干净判据是 `data.source.kind === 'user'`；缺 source 的旧日志按用户处理。
 */
export function isRealUserMessage(d) {
  const kind = d && d.source && d.source.kind
  return kind === undefined || kind === 'user'
}

/**
 * 一次扫描事件流，建出轮次索引。
 * @returns {{maxTurn:number, turns:Map<number,{users:string[],steps:Array<{step:number,text:string}>,assistants:string[],usage:object|null,injected:number}>, compactions:Array, turnSeqs:Array}}
 */
export function buildTurnIndex(events) {
  const turns = new Map()
  const turnSeqs = []
  const compactions = []
  let cur = null
  let pendingUsers = []
  const ensure = (t) => {
    let rec = turns.get(t)
    if (!rec) { rec = { users: [], steps: [], assistants: [], usage: null, injected: 0 }; turns.set(t, rec) }
    return rec
  }
  for (const e of events || []) {
    if (!e || typeof e !== 'object') continue
    const d = e.data || {}
    if (e.type === 'turn/start') {
      const t = Number(d.turn)
      if (!Number.isFinite(t)) continue
      cur = t
      turnSeqs.push({ turn: t, start: Number(e.seq) || 0, end: undefined })
      if (pendingUsers.length) { ensure(t).users.push(...pendingUsers); pendingUsers = [] }
      continue
    }
    if (e.type === 'turn/end') {
      const t = Number(d.turn)
      for (let i = turnSeqs.length - 1; i >= 0; i--) {
        if (turnSeqs[i].turn === t && turnSeqs[i].end === undefined) { turnSeqs[i].end = Number(e.seq) || 0; break }
      }
      cur = null
      continue
    }
    if (e.type === 'user/message') {
      const txt = textOfContent(d.content)
      if (!txt) continue
      if (!isRealUserMessage(d)) { if (cur !== null) ensure(cur).injected++ ; continue }
      if (cur === null) pendingUsers.push(txt)
      else ensure(cur).users.push(txt)
      continue
    }
    if (e.type === 'assistant/message') {
      const t = Number(d.turn) || cur
      if (!t) continue
      const txt = textOfContent(d.message && d.message.content)
      const step = Number(d.step) || 0
      const rec = ensure(t)
      if (txt) { rec.steps.push({ step, text: txt }); rec.assistants.push(txt) }
      const u = usageOf(e)
      if (u) rec.usage = u
      continue
    }
    if (e.type === 'compaction/summary') {
      const r = d.shadowedRange || {}
      compactions.push({
        id: String(d.compactionId || ''),
        seqFrom: Number(r.start) || 0,
        seqTo: Number(r.end) || 0,
        tokens: Number(d.shadowedTokenCount) || 0,
        at: Number(e.time) || 0,
      })
    }
  }
  // turn/end 缺失的轮次：用下一个 turn/start 之前作为结束
  for (let i = 0; i < turnSeqs.length; i++) {
    if (turnSeqs[i].end !== undefined) continue
    let end = Infinity
    for (let j = i + 1; j < turnSeqs.length; j++) { if (turnSeqs[j].start > turnSeqs[i].start) { end = turnSeqs[j].start - 1; break } }
    turnSeqs[i].end = end
  }
  // 压缩 → 覆盖轮次（seq 区间与轮次区间相交）
  compactions.sort((a, b) => a.seqFrom - b.seqFrom)
  compactions.forEach((c, i) => {
    c.n = i + 1
    const hit = turnSeqs.filter(x => x.start <= c.seqTo && (x.end === undefined || x.end === Infinity || x.end >= c.seqFrom))
    c.turnFrom = hit.length ? hit[0].turn : null
    c.turnTo = hit.length ? hit[hit.length - 1].turn : null
    c.turnCount = hit.length
  })
  let maxTurn = 0
  for (const t of turns.keys()) if (t > maxTurn) maxTurn = t
  for (const x of turnSeqs) if (x.turn > maxTurn) maxTurn = x.turn
  return { maxTurn, turns, compactions, turnSeqs }
}

/** 压缩轮次索引行（只给编号，不给摘要正文） */
export function compactionLines(index, turnSet, limit) {
  const cs = (index && index.compactions) || []
  if (!cs.length) return []
  const lines = []
  let n = 0
  for (const c of cs) {
    const overlaps = c.turnFrom !== null && turnSet && turnSet.size
      ? (turnSet.has(c.turnFrom) || turnSet.has(c.turnTo) || [...turnSet].some(t => t >= c.turnFrom && t <= c.turnTo))
      : true
    if (!overlaps) continue
    if (limit && n >= limit) { lines.push('…（其余压缩省略）'); break }
    n++
    lines.push('第 ' + c.n + ' 次压缩 · 轮次 ' + (c.turnFrom === null ? '?' : c.turnFrom + '-' + c.turnTo)
      + '（' + (c.turnCount || 0) + ' 轮）· 约 ' + Math.round((c.tokens || 0) / 1000) + 'k tok 已被摘要替换')
  }
  return lines
}

function clip(text, n) {
  const s = String(text || '').replace(/\r/g, '').trim()
  const nn = Math.max(20, Math.floor(Number(n) || 400))
  if (s.length <= nn) return s
  return s.slice(0, nn) + ' …（省略 ' + (s.length - nn) + ' 字）'
}

function oneLine(text, n) {
  return clip(String(text || '').replace(/\s*\n+\s*/g, ' ⏎ '), n)
}

/**
 * 按视图格式化某会话的若干轮次。
 * @param {object} index buildTurnIndex 结果
 * @param {number[]} turnNums 轮次列表
 * @param {string} mode user|last|tail|step|full
 * @param {object} opts {tailN, stepFrom, stepTo, capUser, capStep, cap}
 */
export function formatTurnDigest(index, turnNums, mode, opts) {
  const o = opts || {}
  const capUser = Number(o.capUser) || 400
  const capStep = Number(o.capStep) || 900
  const lines = []
  for (const t of turnNums) {
    const rec = index.turns.get(t)
    if (!rec) { lines.push('轮次 ' + t + '｜（无记录）'); continue }
    const users = rec.users || []
    const steps = rec.steps || []
    if (mode === 'user') {
      const body = users.length
        ? (users.length > 1 ? '（' + users.length + ' 条）' : '') + users.map(u => oneLine(u, capUser)).join(' ／ ')
        : '（无用户消息）'
      lines.push('轮次 ' + t + '｜' + body)
      continue
    }
    if (mode === 'last') {
      const head = users.length ? oneLine(users[users.length - 1], capUser) : '（无用户消息）'
      lines.push('轮次 ' + t + '｜用户：' + head)
      const last = pickLastTextStep(steps)
      lines.push('        末步' + (last ? ' ' + last.step : '') + '：' + (last ? oneLine(last.text, capStep) : '（本步无文本输出）'))
      continue
    }
    if (mode === 'tail') {
      const n = Math.max(1, Math.floor(Number(o.tailN) || 1))
      const head = users.length ? users.map(u => oneLine(u, capUser)).join(' ／ ') : '（无用户消息）'
      lines.push('轮次 ' + t + '｜用户：' + head)
      const tail = steps.length > n ? steps.slice(-n) : steps
      if (!tail.length) { lines.push('        （无步骤）'); continue }
      const label = tail.length < steps.length ? '（末尾 ' + tail.length + ' / 共 ' + steps.length + ' 步）' : '（共 ' + tail.length + ' 步）'
      lines.push('  ' + label)
      for (const s of tail) lines.push('  [step ' + s.step + '] ' + oneLine(s.text, capStep))
      continue
    }
    if (mode === 'step') {
      const from = Number(o.stepFrom) || 1
      const to = Number(o.stepTo) || from
      const seg = steps.filter(s => s.step >= from && s.step <= to)
      const head = users.length ? users.map(u => oneLine(u, capUser)).join(' ／ ') : '（无用户消息）'
      lines.push('轮次 ' + t + '｜用户：' + head)
      if (!seg.length) { lines.push('        （step ' + from + '-' + to + ' 无文本）'); continue }
      for (const s of seg) lines.push('  [step ' + s.step + '] ' + oneLine(s.text, capStep))
      continue
    }
    // full
    lines.push('轮次 ' + t + '｜用户：' + (users.length ? users.map(u => clip(u, capUser)).join(' ／ ') : '（无用户消息）'))
    for (const s of steps) {
      const head = '  回答' + (s.step ? '（step ' + s.step + '）' : '') + '：'
      const body = clip(s.text, capStep).split('\n')
      lines.push(head + body[0])
      for (const l of body.slice(1)) lines.push(l ? '      ' + l : '')
    }
    if (!steps.length) lines.push('  （无回答文本）')
  }
  return lines
}

/** 取最后一个「有文本」的步骤（末步常是纯工具调用，没有文本） */
function pickLastTextStep(steps) {
  for (let i = (steps || []).length - 1; i >= 0; i--) {
    if (steps[i] && String(steps[i].text || '').trim()) return steps[i]
  }
  return null
}

/** 轮次区间 → 紧凑文案（1,3,5-8） */
function turnRangesLabel(ranges) {
  return (ranges || []).map(([a, b]) => (a === b ? String(a) : a + '-' + b)).join(',')
}

/**
 * 顶层：把 parseTurnSpec 的结果 + 每个会话的 index 格式化为最终文本。
 * @param {object} spec parseTurnSpec 返回值
 * @param {Map<string,object>} indexes sid → buildTurnIndex 结果
 * @param {object} opts {cap, withCompaction}
 */
export function formatTurnSpec(spec, indexes, opts) {
  const o = opts || {}
  const cap = Number(o.cap) || 24000
  const out = []
  for (const sc of spec.scopes || []) {
    const index = indexes.get(sc.sid)
    if (!index) { out.push('【' + sc.sid + '】（会话日志不可用）'); continue }
    const turnNums = expandTurns(sc.turns, index.maxTurn)
    if (!turnNums.length) {
      out.push('【' + sc.sid + '】（请求轮次 ' + turnRangesLabel(sc.turns) + ' 超出范围：会话共 ' + (index.maxTurn || 0) + ' 轮）')
      continue
    }
    const modeLabel = sc.mode === 'user' ? '只看用户'
      : sc.mode === 'last' ? '用户 + 末步输出'
        : sc.mode === 'tail' ? '用户 + 末尾 ' + (sc.tailN || 1) + ' 步'
          : sc.mode === 'step' ? '步骤 ' + sc.stepFrom + (sc.stepTo !== sc.stepFrom ? '-' + sc.stepTo : '')
            : '整轮'
    const span = turnNums.length === 1 ? String(turnNums[0])
      : (turnNums.length ? turnNums[0] + '-' + turnNums[turnNums.length - 1] + '（' + turnNums.length + ' 轮）' : '（空）')
    const head = '【' + sc.sid + '｜轮次 ' + span + '｜' + modeLabel + '｜会话共 ' + (index.maxTurn || 0) + ' 轮】'
    const body = formatTurnDigest(index, turnNums, sc.mode, sc)
    const cLines = o.withCompaction === false ? [] : compactionLines(index, new Set(turnNums), 8)
    const block = [head]
    if (cLines.length) {
      block.push('  压缩索引：')
      for (const l of cLines) block.push('    · ' + l)
      block.push('  （被压缩轮次上下文里只剩摘要，原文仍可按上述编号读取）')
    }
    block.push(...(body.length ? body : ['（无对应轮次记录）']))
    out.push(block.join('\n'))
  }
  if (spec.errors && spec.errors.length) out.push('（以下引用无法解析：' + spec.errors.join('；') + '）')
  let text = out.join('\n\n')
  if (text.length > cap) {
    text = text.slice(0, cap) + '\n…（超出 ' + cap + ' 字上限，已截断；可缩小轮次范围或改用 :user 视图）…'
  }
  return text
}
