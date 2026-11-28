/**
 * compress-model.mjs — 压缩前的「模型预选」
 *
 * 定位：不改变压缩方案（dynamic / trunc-dynamic / trunc 仍是用户三选一），
 * 只在压缩**执行前**把待压缩轮次的摘要交给模型，让它按 fold / keep / precis
 * 给出取舍；没被列到的轮次照旧走方案内部的自动分配。
 *
 * 与 memory_turn_mark 的关系：同一个 marks 结构（Map<turn,{op,reason,precis}>）。
 * 手动标记优先——本模块只补「还没有标记」的轮次，绝不覆盖。
 *
 * 纯函数，不碰 fs / llm；调用方（motion-memory.js）负责取摘要、调模型、传文本进来。
 */

import { formatTurnDigest } from './turn-digest.mjs'

const OP_OK = { fold: 1, keep: 1, precis: 1 }

/** 单行化 + 截断 */
function sq(s, n) {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n) + '…' : t
}

/**
 * 选出「值得问模型」的轮次：升序、跳过最近 tailKeep 轮（尾部本来全文保留，问了也用不上）。
 * @param {object} index buildTurnIndex 结果
 * @param {{tailKeep?:number, maxTurns?:number}} opts
 * @returns {number[]}
 */
export function selectCandidateTurns(index, opts) {
  const o = opts || {}
  const tailKeep = Math.max(0, Math.floor(Number(o.tailKeep) || 0))
  const maxTurns = Math.max(1, Math.floor(Number(o.maxTurns) || 200))
  const all = []
  for (const ts of (index && index.turnSeqs) || []) {
    const t = Number(ts && ts.turn)
    if (Number.isFinite(t) && t > 0) all.push(t)
  }
  const uniq = [...new Set(all)].sort((a, b) => a - b)
  const head = tailKeep > 0 ? uniq.slice(0, Math.max(0, uniq.length - tailKeep)) : uniq
  return head.slice(0, maxTurns)
}

/**
 * 拼「预选」用的 prompt。
 * @param {object} index buildTurnIndex 结果
 * @param {number[]} turns 候选轮次（升序）
 * @param {object} opts { capUser, capStep, capChars, keepMax, mode }
 * @returns {{text:string, listed:number[], omitted:number[]}}
 */
export function buildSelectPrompt(index, turns, opts) {
  const o = opts || {}
  const capUser = Math.max(40, Math.floor(Number(o.capUser) || 160))
  const capStep = Math.max(60, Math.floor(Number(o.capStep) || 300))
  const capChars = Math.max(1500, Math.floor(Number(o.capChars) || 11000))
  const keepMax = Math.max(1, Math.floor(Number(o.keepMax) || 6))

  // 正序填：早期的轮次最需要判断（近期的会被全文保留），先保证它们进 prompt
  const listed = []
  let chars = 0
  for (const t of turns) {
    const one = formatTurnDigest(index, [t], 'last', { capUser, capStep }).join('\n')
    if (chars + one.length > capChars && listed.length) break
    listed.push(t)
    chars += one.length + 1
  }
  const omitted = turns.slice(listed.length)
  const body = listed.length
    ? formatTurnDigest(index, listed, 'last', { capUser, capStep }).join('\n')
    : '（无轮次）'

  const lines = [
    '你是会话压缩的取舍助手。下面是一段会话里较早的轮次摘要（轮次号｜用户说了什么｜最后一步的结论）。',
    '压缩会把它们换成摘要写进上下文，你要决定每一轮保留多少。对每一轮选一种处置：',
    '- fold：已完成、以后不必回看原文（试错、被推翻的方案、一次性查询）→ 折成一行',
    '- keep：后面还要依赖的具体约定、数字、路径、接口名、未完成事项 → 保留全文',
    '- precis：内容重要但太长（大段粘贴、报错堆栈、长日志）→ 用不超过 60 字重述代替原文',
    '没列出的轮次会自动分配，不用管。能 fold 就 fold；只有确实还要用才 keep（最多 ' + keepMax + ' 条）。',
    '只输出 JSON，不要解释、不要代码块：',
    '{"marks":[{"turn":3,"op":"fold","reason":"试错已废弃"},{"turn":7,"op":"precis","precis":"确定用 A 方案，预算 3 万"}]}',
    '',
    body,
  ]
  return { text: lines.join('\n'), listed, omitted }
}

/**
 * 解析模型回复。宽松：允许代码块、允许顶层数组、允许前后废话。
 * @param {string} text 模型输出
 * @param {Iterable<number>} allowed 允许的轮次
 * @param {{keepMax?:number, precisMin?:number, precisMax?:number}} opts
 * @returns {{list:Array<{turn:number,op:string,reason:string,precis:string}>, keepDemoted:number[], dropped:number}}
 */
export function parseSelectReply(text, allowed, opts) {
  const o = opts || {}
  const allow = allowed instanceof Set ? allowed : new Set(allowed || [])
  const keepMax = Math.max(1, Math.floor(Number(o.keepMax) || 6))
  const precisMin = Math.max(4, Math.floor(Number(o.precisMin) || 8))
  const precisMax = Math.max(60, Math.floor(Number(o.precisMax) || 400))

  const raw = String(text || '').replace(/```(?:json)?/gi, '')
  let obj = null
  const a = raw.indexOf('{')
  const b = raw.lastIndexOf('}')
  if (a >= 0 && b > a) { try { obj = JSON.parse(raw.slice(a, b + 1)) } catch (e) { obj = null } }
  if (!obj) {
    const c = raw.indexOf('[')
    const d = raw.lastIndexOf(']')
    if (c >= 0 && d > c) { try { obj = JSON.parse(raw.slice(c, d + 1)) } catch (e) { obj = null } }
  }
  const arr = Array.isArray(obj) ? obj
    : (obj && Array.isArray(obj.marks) ? obj.marks
      : (obj && Array.isArray(obj.turns) ? obj.turns : []))

  const out = []
  const seen = new Set()
  let dropped = 0
  for (const it of arr) {
    if (!it || typeof it !== 'object') { dropped++; continue }
    const turn = Number(it.turn != null ? it.turn : it.t)
    const op = String(it.op || '').toLowerCase()
    if (!Number.isFinite(turn) || turn <= 0 || !allow.has(turn)) { dropped++; continue }
    if (!OP_OK[op] || seen.has(turn)) { dropped++; continue }
    const precis = op === 'precis' ? sq(it.precis, precisMax) : ''
    if (op === 'precis' && precis.replace(/…$/, '').length < precisMin) { dropped++; continue }
    seen.add(turn)
    out.push({ turn, op, reason: sq(it.reason, 120), precis })
  }

  // keep 超上限 → 降为 fold（模型爱多标 keep，不能让它把预算吃光）
  const keeps = out.filter(x => x.op === 'keep')
  const keepDemoted = []
  if (keeps.length > keepMax) {
    // 保留轮次号最小的 keepMax 条？不——越近的越可能要保；保留最大的 keepMax 条
    const sorted = keeps.slice().sort((x, y) => x.turn - y.turn)
    const demote = sorted.slice(0, Math.max(0, sorted.length - keepMax))
    for (const d of demote) {
      d.op = 'fold'
      d.precis = ''
      if (!d.reason) d.reason = 'keep 超出上限，改为折叠'
      keepDemoted.push(d.turn)
    }
  }
  out.sort((x, y) => x.turn - y.turn)
  return { list: out, keepDemoted, dropped }
}

/**
 * 把预选结果并入已有 marks（手动标记优先，不覆盖）。
 * @param {Map} base readTurnMarks 返回的 Map
 * @param {Array} list parseSelectReply 的 list
 * @returns {{marks:Map, added:number, kept:number, stat:{fold:number,keep:number,precis:number}}}
 */
export function mergeSelectMarks(base, list) {
  const marks = new Map(base instanceof Map ? base : new Map())
  const stat = { fold: 0, keep: 0, precis: 0 }
  let added = 0
  let kept = 0
  for (const it of list || []) {
    if (marks.has(it.turn)) { kept++; continue }
    marks.set(it.turn, {
      op: it.op,
      reason: it.reason || '',
      precis: it.precis || '',
      subTurn: 0,
      seq: 0,
      by: 'model',
    })
    stat[it.op] = (stat[it.op] || 0) + 1
    added++
  }
  return { marks, added, kept, stat }
}
