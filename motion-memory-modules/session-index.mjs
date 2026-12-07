/**
 * session-index.mjs — 会话 / 轮次索引（只读，零模型）
 *
 * 复用 buildTurnIndex（openTurn / 压缩计划共用的轮次底座），给模型一个"先找会话、
 * 再看最近轮次"的导航层：
 *   listSessions({ days, agent, page, limit })  最近会话，按智能体分组、时间倒序
 *   listTurns(sid, { page, per })               某会话最近轮次，24h 内优先、倒序分页
 *
 * 数据来源都是只读的：
 *   - 会话清单：DSH_HOME/sessions 下的目录 + 日志 mtime（不读正文）
 *   - 标题 / 智能体：readSessionTitleFromLog / resolveOwner（日志早期帧）
 *   - 轮次：buildTurnIndex（atStart/atEnd/steps/calls + compactions 覆盖范围）
 *
 * 与压缩的关系：只读 compactions 元数据标「已压缩」；压缩关掉时该字段为空，
 * 功能不受影响——不要把本模块挂到 compress-plan 上。
 */

import { statSync, readdirSync } from 'node:fs'

import { buildTurnIndex } from './turn-digest.mjs'
import { sessionLogsRoot } from './session-log.mjs'

const DAY = 86400000

function pad2(n) { return String(n).padStart(2, '0') }

/** 毫秒 → `12-04 15:16`；跨年补年份。 */
function fmtTime(ms) {
  const t = Number(ms)
  if (!t) return ''
  const d = new Date(t)
  if (Number.isNaN(d.getTime())) return ''
  const now = new Date()
  const md = pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes())
  return d.getFullYear() === now.getFullYear() ? md : d.getFullYear() + '-' + md
}

function ago(ms) {
  const d = Date.now() - Number(ms || 0)
  if (!Number(ms)) return ''
  if (d < 90e3) return '刚刚'
  if (d < 3600e3) return Math.floor(d / 60000) + ' 分钟前'
  if (d < DAY) return Math.floor(d / 3600e3) + ' 小时前'
  return Math.floor(d / DAY) + ' 天前'
}

function oneLine(s, n) {
  const t = String(s || '').replace(/\s*\n+\s*/g, ' ⏎ ').trim()
  return t.length <= n ? t : t.slice(0, n - 1) + '…'
}

/**
 * @param {object} deps
 * @param {(sid:string)=>object|null} deps.readSessionLogFrames
 * @param {(sid:string)=>string} deps.readSessionTitleFromLog
 * @param {(sid:string)=>object|null} deps.sessionLastTurnInfo
 * @param {(sid:string)=>Promise<string>} deps.resolveOwner  返回 preset:xxx / 空
 * @param {(ownerKey:string)=>Promise<string>} deps.presetLabel
 */
export function createSessionIndex(deps) {
  const {
    readSessionLogFrames, readSessionTitleFromLog, sessionLastTurnInfo,
    resolveOwner, presetLabel,
  } = deps || {}

  /** 扫 sessions 根目录：只 stat，不解压。返回按 mtime 倒序。 */
  function scanLogs() {
    const root = sessionLogsRoot()
    if (!root) return []
    const out = []
    let projects = []
    try { projects = readdirSync(root) } catch (e) { return out }
    for (const proj of projects) {
      const pdir = root + '/' + proj
      let sids = []
      try { sids = readdirSync(pdir) } catch (e) { continue }
      for (const sidDir of sids) {
        // 主会话目录是 `session-<uuid>`；裸 childId 是子代理会话，列表默认不列（与设置页一致）
        if (!/^session-/.test(sidDir)) continue
        const dir = pdir + '/' + sidDir
        let files = []
        try { files = readdirSync(dir) } catch (e) { continue }
        const log = files.find(n => /^session(\..+)?\.jsonl\.zstd$/.test(n))
        if (!log) continue
        let st
        try { st = statSync(dir + '/' + log) } catch (e) { continue }
        out.push({ sid: sidDir, path: dir + '/' + log, mtime: st.mtimeMs })
      }
    }
    out.sort((a, b) => b.mtime - a.mtime)
    return out
  }

  async function labelOf(ownerKey) {
    if (!ownerKey) return '（无归属）'
    try {
      const lb = presetLabel ? await presetLabel(ownerKey) : ''
      return lb || ownerKey
    } catch (e) { return ownerKey }
  }

  // ── 会话血统（只读 header，不建图）────────────────────────────
  // DSH 的 session header 已经带 parentSession / delegationDepth / origin，
  // 向上走链即可；向下（谁由我拉起）看本会话日志里的 S1..Sn 名录（readSubagentMap）。
  function headerOf(sid) {
    try {
      const f = readSessionLogFrames ? readSessionLogFrames(sid) : null
      return (f && f.header) || null
    } catch (e) { return null }
  }

  function isSubagentSession(sid) {
    const h = headerOf(sid)
    return !!(h && (h.origin === 'subagent' || h.parentSession))
  }

  function parentOf(sid) {
    const h = headerOf(sid)
    return (h && h.parentSession) || ''
  }

  function rootOf(sid) {
    let cur = sid
    for (let i = 0; i < 8; i++) {
      const p = parentOf(cur)
      if (!p) return cur
      cur = p
    }
    return cur
  }

  /** 从根到自身的链（含自身）；用于「上级 / 深度」展示。 */
  function lineageOf(sid) {
    const arr = [sid]
    let cur = sid
    for (let i = 0; i < 8; i++) {
      const p = parentOf(cur)
      if (!p) break
      arr.unshift(p)
      cur = p
    }
    return arr
  }

  /** openTurn 的 parent / ^ / root 别名 → 真实 sid（无上级返回空串）。 */
  function resolveAlias(word, caller) {
    if (!caller) return ''
    const w = String(word || '').toLowerCase()
    if (w === 'parent' || w === '^') return parentOf(caller)
    if (w === 'root') return rootOf(caller)
    return ''
  }

  /**
   * 最近会话（按智能体分组、时间倒序）。
   * @returns {Promise<string>} 纯文本，直接塞进 memory_query 回包
   */
  async function listSessions(opts) {
    const o = opts || {}
    const days = o.days === undefined ? 7 : Number(o.days) || 0
    const limit = Math.max(1, Math.min(Number(o.limit) || 20, 100))
    const page = Math.max(1, Number(o.page) || 1)
    const agent = String(o.agent || '').trim()
    const caller = String(o.caller || '').trim()

    // 子代理视角：没显式给 agent 时，默认收窄到「上级智能体」，并提示上级是谁
    let scope = agent
    let callerNote = ''
    if (caller && !scope && isSubagentSession(caller)) {
      const p = parentOf(caller)
      const h = headerOf(caller) || {}
      const depth = Number(h.delegationDepth) || 1
      if (p) {
        scope = (await resolveOwner(p)) || ''
        callerNote = '本会话是子代理（深度 ' + depth + '）· 上级 ' + p +
          (scope ? ' · 默认只看 ' + (await labelOf(scope)) + ' 的会话' : '')
      }
    }

    const all = scanLogs()
    if (!all.length) return '【最近会话】（没有找到会话日志；DSH_HOME 未设置或 sessions 为空）'

    const range = { from: all[all.length - 1].mtime, to: all[0].mtime }
    const cutoff = days > 0 ? Date.now() - days * DAY : 0
    const inWindow = all.filter(x => !cutoff || x.mtime >= cutoff)

    // 只对候选解析归属（要读日志早期帧）；标题留到翻页后只给当前页，避免 150 个会话全扫标题
    const scanCap = Math.min(inWindow.length, 300)
    const items = []
    for (const x of inWindow.slice(0, scanCap)) {
      let owner = ''
      try { owner = (await resolveOwner(x.sid)) || '' } catch (e) { owner = '' }
      if (!owner) continue                 // 子会话/非预设会话：与设置页口径一致，不列入
      if (scope && owner !== scope) continue
      items.push({ sid: x.sid, mtime: x.mtime, owner, title: '' })
    }

    const pages = Math.max(1, Math.ceil(items.length / limit))
    const cur = Math.min(page, pages)
    const slice = items.slice((cur - 1) * limit, cur * limit)
    // 标题只读当前页（readSessionTitleFromLog 可能要扫全文件，别为看不见的会话买单）
    for (const it of slice) {
      try { it.title = readSessionTitleFromLog(it.sid) || '' } catch (e) { it.title = '' }
    }
    // 页内按智能体分组（组序＝该组最近一条出现的位置）
    const groups = new Map()
    for (const it of slice) {
      if (!groups.has(it.owner)) groups.set(it.owner, [])
      groups.get(it.owner).push(it)
    }

    const head = '【最近会话】' + (days > 0 ? '近 ' + days + ' 天' : '全部') +
      ' · ' + items.length + ' 个 / 共 ' + all.length + ' 个' +
      ' · 可查范围 ' + fmtTime(range.from) + ' ~ ' + fmtTime(range.to) +
      (pages > 1 ? ' · 第 ' + cur + '/' + pages + ' 页（page=' + (cur < pages ? cur + 1 : cur - 1) + '）' : '')
    const lines = callerNote ? [callerNote, head] : [head]

    for (const [owner, arr] of groups) {
      lines.push('· ' + (await labelOf(owner)) + '（' + arr.length + '）')
      for (const it of arr) {
        let turnInfo = null
        try { turnInfo = sessionLastTurnInfo ? sessionLastTurnInfo(it.sid) : null } catch (e) { turnInfo = null }
        const cnt = turnInfo ? (turnInfo.turnCount || 0) : 0
        const lastSteps = turnInfo ? (turnInfo.lastTurnSteps || 0) : 0
        lines.push('  · ' + fmtTime(it.mtime) + ' ' + ago(it.mtime) +
          (cnt ? ' · ' + cnt + ' 轮/末轮 ' + lastSteps + ' 步' : '') +
          ' · ' + it.sid +
          (it.title ? ' · ' + oneLine(it.title, 48) : ''))
      }
    }
    if (!items.length) lines.push('  （该时间窗内没有可归属智能体的会话；试 days=0 或去掉 agent 过滤）')
    else if (inWindow.length > scanCap) lines.push('  … 时间窗内还有 ' + (inWindow.length - scanCap) + ' 个更早会话未解析（缩小 days 或翻页）')
    if (days > 0 && all.length > inWindow.length) lines.push('  … 另有 ' + (all.length - inWindow.length) + ' 个早于 ' + days + ' 天的会话（days=0 看全部）')
    return lines.join('\n')
  }

  /** 某会话的压缩覆盖：turn → "第n次(a-b)"。 */
  function compactionMap(index) {
    const map = new Map()
    const cs = (index && index.compactions) || []
    for (const c of cs) {
      if (c.turnFrom === null || c.turnTo === null) continue
      for (let t = c.turnFrom; t <= c.turnTo; t++) {
        if (!map.has(t)) map.set(t, '第' + c.n + '次压缩 ' + c.turnFrom + '-' + c.turnTo)
      }
    }
    return map
  }

  /**
   * 某会话最近轮次（24h 内优先，倒序分页）。
   * @returns {Promise<string>}
   */
  async function listTurns(sid, opts) {
    const o = opts || {}
    if (!sid) return '【最近轮次】缺少会话 id'
    const per = Math.max(1, Math.min(Number(o.per) || 30, 100))
    const page = Math.max(1, Number(o.page) || 1)

    const frames = readSessionLogFrames ? readSessionLogFrames(sid) : null
    const events = (frames && frames.events) || []
    if (!events.length) return '【最近轮次】' + sid + ' 读不到会话日志（可能还没开始对话）'

    const index = buildTurnIndex(events)
    const entries = [...index.turns.entries()].sort((a, b) => b[0] - a[0])
    if (!entries.length) return '【最近轮次】' + sid + ' 还没有轮次'

    const now = Date.now()
    const recent = entries.filter(([, rec]) => (Number(rec.atStart) || 0) >= now - DAY)
    const pool = recent.length ? recent : entries
    const pages = Math.max(1, Math.ceil(pool.length / per))
    const cur = Math.min(page, pages)
    const slice = pool.slice((cur - 1) * per, cur * per)

    let title = ''
    try { title = readSessionTitleFromLog(sid) || '' } catch (e) { title = '' }
    let owner = ''
    try { owner = (await resolveOwner(sid)) || '' } catch (e) { owner = '' }
    const firstAt = Number(entries[entries.length - 1][1].atStart) || 0
    const lastAt = Number(entries[0][1].atStart) || 0
    const hdr = headerOf(sid) || {}
    const depth = Number(hdr.delegationDepth) || 0
    const parent = hdr.parentSession || ''
    const lin = (depth > 0 && parent) ? ' · 上级 ' + parent + '（深度 ' + depth + '）' : ''
    const labs = []

    labs.push('【最近轮次】' + sid + (title ? ' · ' + oneLine(title, 40) : '') +
      (owner ? ' · ' + await labelOf(owner) : '') + lin)
    labs.push((recent.length ? '最近 24 小时' : '24 小时内无轮次，按时间倒序') +
      '：第 ' + cur + '/' + pages + ' 页（每页 ' + per + ' 轮，候选 ' + pool.length + ' 轮）· 共 ' +
      entries.length + ' 轮 · ' + fmtTime(firstAt) + ' ~ ' + fmtTime(lastAt) +
      (pages > 1 ? ' · 翻页 page=' + (cur < pages ? cur + 1 : cur - 1) : ''))

    const cmap = compactionMap(index)
    for (const [no, rec] of slice) {
      const steps = (rec.steps || []).length
      const calls = (rec.calls || []).length
      const user = (rec.users || [])[0] || ''
      const tail = (rec.assistants || []).slice(-1)[0] || ''
      const comp = cmap.get(no)
      const who = user ? '用户：' : (tail ? '助手末步：' : '')
      labs.push('· #' + no + ' ' + fmtTime(rec.atStart) +
        ' · ' + steps + ' 步' + (calls ? ' / ' + calls + ' 次工具' : '') +
        (comp ? ' · 〔' + comp + '〕' : '') +
        (who ? ' · ' + who + oneLine(user || tail, 60) : ' ·（本轮无文本）'))
    }
    labs.push('（要看某轮细节：memory_query openTurn="' + sid + '@<轮次>:full|last"）')
    return labs.join('\n')
  }

  return { listSessions, listTurns, scanLogs, resolveAlias, parentOf, rootOf, lineageOf, isSubagentSession }
}