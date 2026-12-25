/**
 * motion-memory 外部会话与记忆文档（chat-sessions，只读）
 *
 * 参考 ci_tools_pack/chat 的思路，给 memory_chat 工具与 memory_query(openTurn) 增加其他平台访问：
 *
 *   会话 ref：wb:<会话id>@轮次:视图 / qw:<会话id>@轮次:视图（平台简写 + 会话 id）
 *   视图与 DSH openTurn 一致：last（缺省）/ user / full / tailN / stepN[-M]
 *   多轮：wb:<id>@1,3,5-8:last；多会话：wb:<id1>@3:last; qw:<id2>@last
 *   @last 或只写 wb:<id>（不带 @）= 最后一轮 / 最近 N 轮（只看用户）
 *
 *   记忆文档 ref：wb_memory:<文档>@<节号或标题片段> / qw_memory:<文档>@<节号>
 *                不给 @ = 列章节目录
 *
 * 数据来源（只读打开，不改平台库、不建索引）：
 *   WB   <home>/.workbuddy/workbuddy.db（sessions 元数据）+ projects/<slug>/<id>.jsonl（正文）
 *   QW   %APPDATA%/QwenWorkCN/data/agents.db（chats/messages）+ ~/.qwenworkcn/.harness/flash-cli/qwenwork/qwenwork.db（步级）
 *   WB 文档  ~/.workbuddy/{MEMORY.md,SOUL.md,IDENTITY.md,USER.md,memory/*.md,user-xxx/MEMORY.md} + 工作区 .workbuddy/memory/*.md
 *   QW 文档  ~/.qwenworkcn/awareness/main/{MEMORY.md,USER.md,AGENTS.md,memory/*.md}
 *            （memory/*.md 含 <!-- memory-chat:<chatId> --> 块，块内带会话 id 与 ## Session: 标题）
 *
 * 轮次与步的输出复用 turn-digest.mjs 的 formatTurnSpec，格式与 DSH 的 openTurn 一致。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { formatTurnSpec } from './turn-digest.mjs'

const DAY = 86400000

// ── 基础工具 ──────────────────────────────────────────────────────────
function p2(n) { return String(n).padStart(2, '0') }
function errText(e) { return String((e && e.message) || e || '') }
function fmtTime(ms, withYear) {
  const t = Number(ms) || 0
  if (!t) return '--'
  const d = new Date(t)
  if (Number.isNaN(d.getTime())) return '--'
  return (withYear ? d.getFullYear() + '-' : '') + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes())
}
function ago(ms) {
  const t = Number(ms) || 0
  if (!t) return '?'
  const s = (Date.now() - t) / 1000
  if (s < 90) return '刚刚'
  if (s < 3600) return Math.floor(s / 60) + ' 分钟前'
  if (s < 86400) return Math.floor(s / 3600) + ' 小时前'
  return Math.floor(s / 86400) + ' 天前'
}
function oneLine(s, n) {
  const str = String(s || '').replace(/\s+/g, ' ').trim()
  const nn = Math.max(4, Number(n) || 60)
  return str.length <= nn ? str : str.slice(0, nn - 1) + '…'
}
function clip(s, n) {
  const str = String(s || '')
  const nn = Math.max(50, Number(n) || 4000)
  return str.length <= nn ? str : str.slice(0, nn) + '\n…（已截断，共 ' + str.length + ' 字）'
}
function fmtSize(n) {
  const v = Number(n) || 0
  return v >= 1024 ? (v / 1024).toFixed(1) + ' KB' : v + ' B'
}
function normPath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}
function expandHome(p) {
  const s = String(p || '').trim()
  if (!s) return ''
  if (s === '~') return os.homedir()
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(os.homedir(), s.slice(2))
  return s
}
function snippet(text, q, width) {
  const s = String(text || '').replace(/\s+/g, ' ').trim()
  const low = String(q || '').toLowerCase()
  const i = low ? s.toLowerCase().indexOf(low) : -1
  if (i < 0) return oneLine(s, (width || 60) * 2)
  const w = Number(width) || 60
  const a = Math.max(0, i - w)
  const b = Math.min(s.length, i + low.length + w)
  return (a > 0 ? '…' : '') + s.slice(a, b) + (b < s.length ? '…' : '')
}

// 先取 <user_query> 内文，再剥掉宿主注入的上下文（移植自 ci_chat_core.clean_user_text）
function cleanUserText(t) {
  if (!t) return ''
  let s = String(t)
  const m = /<user_query>([\s\S]*?)<\/user_query>/i.exec(s)
  if (m) s = m[1]
  s = s.replace(/<system-reminder\b[\s\S]*?<\/system-reminder>/gi, '')
  s = s.replace(/<(workspace_context|identity_context|product_identity)\b[\s\S]*?<\/\1>/gi, '')
  s = s.replace(/^Available MCP servers:\s*$\n(?:^[-*].*\n)*/gmi, '')
  s = s.replace(/^Use [\w.\-]+ to see all tools.*$\n?/gmi, '')
  s = s.replace(/^- \w[\w.\-]*: .*$\n?/gmi, '')
  s = s.replace(/^Time sampled while preparing.*$\n?/gmi, '')
  s = s.replace(/^Browser time zone for this request.*$\n?/gmi, '')
  s = s.replace(/^Elapsed since the preceding model-visible message.*$\n?/gmi, '')
  s = s.replace(/\n{3,}/g, '\n\n')
  return s.trim()
}

// 轮次片段：'1,3,5-8' / '2-4' → [[1,1],[3,3],[5,8]]
function parseTurnsSpec(spec) {
  const out = []
  for (const piece of String(spec || '').split(/[,，]/)) {
    const t = piece.trim()
    if (!t) continue
    const rm = /^(\d+)\s*[-~～]\s*(\d+)$/.exec(t)
    if (rm) {
      let a = Number(rm[1]); let b = Number(rm[2])
      if (a > b) { const x = a; a = b; b = x }
      out.push([a, b])
    } else if (/^\d+$/.test(t)) out.push([Number(t), Number(t)])
  }
  return out
}

// 视图后缀 → formatTurnDigest 的 mode
function viewOf(raw) {
  const v = String(raw || '').trim().toLowerCase()
  if (!v || v === 'last' || v === '末步' || v === '末') return { mode: 'last' }
  if (v === 'user' || v === 'users' || v === '用户') return { mode: 'user' }
  if (v === 'full' || v === 'all' || v === '全') return { mode: 'full' }
  let m = /^tail(\d+)$/.exec(v)
  if (m) return { mode: 'tail', tailN: Math.max(1, Number(m[1])) }
  m = /^step(\d+)(?:-(\d+))?$/.exec(v)
  if (m) {
    const a = Number(m[1])
    return { mode: 'step', stepFrom: a, stepTo: m[2] !== undefined ? Number(m[2]) : a }
  }
  return { mode: 'last' }
}

// ── node:sqlite 动态加载（运行环境不支持时降级，不影响只靠文件读取的 WB）──
let _sqlite = null
let _sqliteTried = false
let _sqliteErr = ''
async function sqliteMod() {
  if (_sqliteTried) return _sqlite
  _sqliteTried = true
  try {
    const m = await import('node:sqlite')
    _sqlite = (m && m.DatabaseSync) ? m : ((m && m.default) || null)
  } catch (e) { _sqlite = null; _sqliteErr = errText(e) }
  return _sqlite
}
function openDb(sq, file) {
  if (!sq || !file) return null
  try { if (!fs.existsSync(file)) return null } catch (e) { return null }
  try { return new sq.DatabaseSync(file, { readOnly: true }) } catch (e) {}
  try { return new sq.DatabaseSync(file) } catch (e) { return null }
}
function pidAlive(pid) {
  const n = Number(pid) || 0
  if (n <= 0) return false
  try { process.kill(n, 0); return true } catch (e) { return !!(e && e.code === 'EPERM') }
}

function splitMarkdownSections(text, fallbackTitle) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n')
  const secs = []
  let cur = null
  for (const l of lines) {
    if (/^##\s+/.test(l)) {
      if (cur) secs.push(cur)
      cur = { title: l.replace(/^##\s+/, '').trim(), body: '' }
    } else if (cur) {
      cur.body += (cur.body ? '\n' : '') + l
    }
  }
  if (cur) secs.push(cur)
  if (!secs.length) secs.push({ title: fallbackTitle || '全文', body: text })
  return secs.map((s, i) => ({ no: i + 1, title: s.title || ('第 ' + (i + 1) + ' 节'), body: String(s.body || '').trim() }))
}

/**
 * 平台路径解析（v11）：从配置解析出 WB / QW 根目录与 QW profile 的实际路径，并探测存在性。
 * 与内部 wbRoot / qwRoot / qwProfile 同一口径；设置页路径显示与手动覆盖共用。
 */
export function chatPaths(cfgObj) {
  const c = (cfgObj && cfgObj.chat) || {}
  const cwb = c.wb || {}
  const cqw = c.qw || {}
  const isDir = (p0) => { try { return fs.statSync(p0).isDirectory() } catch (e) { return false } }
  const isFile = (p0) => { try { return fs.statSync(p0).isFile() } catch (e) { return false } }
  const wbDir = String(cwb.root || '').trim() ? expandHome(String(cwb.root).trim()) : path.join(os.homedir(), '.workbuddy')
  const appdata = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
  const qwDir = String(cqw.root || '').trim() ? expandHome(String(cqw.root).trim()) : path.join(appdata, 'QwenWorkCN')
  const qwProf = String(cqw.profile || '').trim() ? expandHome(String(cqw.profile).trim()) : path.join(os.homedir(), '.qwenworkcn')
  return {
    wb: { root: wbDir, custom: !!String(cwb.root || '').trim(), exists: isDir(wbDir), db: isFile(path.join(wbDir, 'workbuddy.db')), projects: isDir(path.join(wbDir, 'projects')) },
    qw: {
      root: qwDir, custom: !!String(cqw.root || '').trim(), exists: isDir(qwDir), agentsDb: isFile(path.join(qwDir, 'data', 'agents.db')),
      profile: qwProf, profileCustom: !!String(cqw.profile || '').trim(), profileExists: isDir(qwProf), engineDb: isFile(path.join(qwProf, '.harness', 'flash-cli', 'qwenwork', 'qwenwork.db')),
    },
  }
}

function splitQwMemoryBlocks(text) {
  const re = /<!--\s*memory-chat:([\w-]+)\s*-->([\s\S]*?)<!--\s*\/memory-chat:\1\s*-->/g
  const secs = []
  let m
  while ((m = re.exec(text))) {
    let body = String(m[2] || '').trim()
    let title = ''
    const tm = /^##\s+Session:\s*(.+)$/m.exec(body)
    if (tm) { title = tm[1].trim(); body = body.replace(tm[0], '').trim() }
    secs.push({ no: secs.length + 1, title: title || ('会话 ' + m[1]), body, chat: m[1] })
  }
  return secs
}

/**
 * @param {{ cfg?: () => object, getCwd?: () => string }} deps
 */
export function createChatSessions(deps) {
  const d = deps || {}
  const cfgFn = typeof d.cfg === 'function' ? d.cfg : () => ({})
  const getCwd = typeof d.getCwd === 'function' ? d.getCwd : () => ''
  const chatCfg = () => { try { const c = cfgFn() || {}; return c.chat || {} } catch (e) { return {} } }

  function wbRoot() { return chatPaths({ chat: chatCfg() }).wb.root }
  function qwRoot() { return chatPaths({ chat: chatCfg() }).qw.root }
  function qwProfile() { return chatPaths({ chat: chatCfg() }).qw.profile }

  // ── WB（WorkBuddy）会话 ─────────────────────────────────────────────
  function wbFiles(root) {
    const out = new Map()
    const base = path.join(root, 'projects')
    let slugs = []
    try { slugs = fs.readdirSync(base) } catch (e) { return out }
    for (const slug of slugs) {
      const dir = path.join(base, slug)
      let names = []
      try { if (!fs.statSync(dir).isDirectory()) continue; names = fs.readdirSync(dir) } catch (e) { continue }
      for (const f of names) if (f.endsWith('.jsonl')) out.set(f.slice(0, -6), path.join(dir, f))
    }
    return out
  }
  function wbLive(root) {
    const out = new Set()
    const dir = path.join(root, 'sessions')
    let names = []
    try { names = fs.readdirSync(dir) } catch (e) { return out }
    for (const f of names) {
      if (!f.endsWith('.json')) continue
      try {
        const o = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) || {}
        if (o.sessionId && pidAlive(o.pid)) out.add(String(o.sessionId))
      } catch (e) {}
    }
    return out
  }
  async function wbItemsAll() {
    const root = wbRoot()
    const files = wbFiles(root)
    const live = wbLive(root)
    const items = []
    const seen = new Set()
    let dbState = 'ok'
    const sq = await sqliteMod()
    const dbFile = path.join(root, 'workbuddy.db')
    if (!sq) dbState = 'sqlite 不可用'
    else if (!fs.existsSync(dbFile)) dbState = '无 workbuddy.db'
    const db = sq ? openDb(sq, dbFile) : null
    if (sq && fs.existsSync(dbFile) && !db) dbState = 'db 打开失败'
    if (db) {
      try {
        const rows = db.prepare("select id, cwd, title, custom_title, created_at, updated_at, coalesce(last_activity_at, updated_at) as last_ts from sessions where deleted_at is null order by last_ts desc").all()
        for (const r of rows) {
          const id = String(r.id || '')
          if (!id) continue
          seen.add(id)
          items.push({ app: 'wb', id, title: String(r.custom_title || r.title || ''), cwd: String(r.cwd || ''), created: Number(r.created_at || 0), updated: Number(r.last_ts || 0), path: files.get(id) || '', live: live.has(id) })
        }
      } catch (e) { dbState = '查询失败：' + errText(e) }
      try { db.close() } catch (e) {}
    }
    // jsonl 里有、DB 没有的（DB 不可用或被清理）：补进列表，保证还能读
    for (const [id, f] of files) {
      if (seen.has(id)) continue
      let st = null
      try { st = fs.statSync(f) } catch (e) { continue }
      items.push({ app: 'wb', id, title: '', cwd: '', created: 0, updated: Math.round(st.mtimeMs || 0), path: f, live: live.has(id) })
    }
    items.sort((a, b) => (b.updated || 0) - (a.updated || 0))
    return { items, files, live, dbState, root }
  }

  function loadWbTurns(sess) {
    const turns = new Map()
    let title = ''
    const f = sess && sess.path
    if (!f) return { turns, maxTurn: 0, title }
    let content = ''
    try { content = fs.readFileSync(f, 'utf8') } catch (e) { return { turns, maxTurn: 0, title } }
    let cur = null
    for (const line of content.split(/\r?\n/)) {
      const s = line.trim()
      if (!s) continue
      let o
      try { o = JSON.parse(s) } catch (e) { continue }
      const typ = o && o.type
      const ts = Number(o && o.timestamp) || 0
      if (typ === 'message') {
        const role = String(o.role || '').toLowerCase()
        const texts = []
        for (const c of (Array.isArray(o.content) ? o.content : [])) {
          if (c && typeof c === 'object' && (c.type === 'input_text' || c.type === 'output_text' || c.type === 'text') && c.text) texts.push(String(c.text))
        }
        const text = texts.join('\n').trim()
        if (role === 'user') {
          cur = { no: turns.size + 1, users: [cleanUserText(text)], steps: [], atStart: ts, atEnd: ts }
          turns.set(cur.no, cur)
        } else if (role === 'assistant') {
          if (!cur) { cur = { no: turns.size + 1, users: [], steps: [], atStart: ts, atEnd: ts }; turns.set(cur.no, cur) }
          cur.steps.push({ step: cur.steps.length + 1, text, time: ts })
          if (ts) cur.atEnd = ts
        }
      } else if (typ === 'ai-title') {
        title = String(o.aiTitle || o.title || title || '')
      }
    }
    return { turns, maxTurn: turns.size, title }
  }

  // ── QW（千问办公）会话 ─────────────────────────────────────────────
  function qwLive(profile) {
    const out = new Set()
    try {
      const lease = path.join(profile, 'runtime', 'engine-process-leases.json')
      const drafts = path.join(qwRoot(), 'session-drafts.json')
      if (!fs.existsSync(lease) || !fs.existsSync(drafts)) return out
      const procs = (JSON.parse(fs.readFileSync(lease, 'utf8')) || {}).processes || []
      const sessions = (JSON.parse(fs.readFileSync(drafts, 'utf8')) || {}).sessions || {}
      for (const pr of procs) {
        if (!pidAlive(pr && pr.pid)) continue
        const sub = String((pr && pr.resourceId) || '').split('/')[0]
        const info = sessions[sub] || {}
        if (info.chatId) out.add(info.chatId)
      }
    } catch (e) {}
    return out
  }
  async function qwItemsAll() {
    const root = qwRoot()
    const profile = qwProfile()
    const dbFile = path.join(root, 'data', 'agents.db')
    const items = []
    let dbState = 'ok'
    const sq = await sqliteMod()
    if (!sq) return { items, root, profile, dbState: 'sqlite 不可用（' + (_sqliteErr || '无 node:sqlite') + '）' }
    if (!fs.existsSync(dbFile)) return { items, root, profile, dbState: '无 agents.db（' + dbFile + '）' }
    const db = openDb(sq, dbFile)
    if (!db) return { items, root, profile, dbState: 'db 打开失败' }
    const live = qwLive(profile)
    try {
      const rows = db.prepare("select c.id, c.name, c.worktree_path, c.created_at, c.updated_at, (select count(*) from messages m where m.chat_id = c.id) as cnt, (select max(m.created_at) from messages m where m.chat_id = c.id) as last_ts from chats c where c.deleted_at is null and c.archived_at is null order by coalesce(last_ts, c.updated_at) desc").all()
      for (const r of rows) {
        const id = String(r.id || '')
        if (!id) continue
        items.push({ app: 'qw', id, title: String(r.name || ''), cwd: String(r.worktree_path || ''), created: Number(r.created_at || 0) * 1000, updated: Number(r.last_ts || r.updated_at || 0) * 1000, msgs: Number(r.cnt || 0), live: live.has(id) })
      }
    } catch (e) { dbState = '查询失败：' + errText(e) }
    try { db.close() } catch (e) {}
    return { items, root, profile, dbState }
  }

  function qwGroup(msgs, parts) {
    const turns = new Map()
    let cur = null
    for (const r of msgs) {
      let data = {}
      try { data = typeof r.data === 'string' ? JSON.parse(r.data || '{}') : (r.data || {}) } catch (e) { data = {} }
      const role = String(data.role || '').toLowerCase()
      const tms = Number(data.time && data.time.created) || 0
      const texts = []
      const tools = []
      for (const raw of (parts.get(r.id) || [])) {
        let pp
        try { pp = typeof raw === 'string' ? JSON.parse(raw || '{}') : raw } catch (e) { continue }
        const list = Array.isArray(pp) ? pp : [pp]
        for (const item of list) {
          if (!item || typeof item !== 'object') continue
          const typ = String(item.type || '')
          if (typ === 'text') { if (item.text) texts.push(String(item.text)) }
          else if (typ === 'tool') tools.push(String(item.tool || '?'))
          else if (typ.startsWith('tool-')) {
            const nm = typ.slice(5)
            if (nm.toLowerCase() !== 'thinking') tools.push(nm)
          }
        }
      }
      const text = texts.join('\n').trim()
      if (role === 'user') {
        cur = { no: turns.size + 1, users: [cleanUserText(text)], steps: [], atStart: tms, atEnd: tms }
        turns.set(cur.no, cur)
      } else if (role === 'assistant') {
        if (!cur) { cur = { no: turns.size + 1, users: [], steps: [], atStart: tms, atEnd: tms }; turns.set(cur.no, cur) }
        cur.steps.push({ step: cur.steps.length + 1, text, time: tms, tools })
        if (tms) cur.atEnd = tms
      }
    }
    return turns
  }

  // engine 的 user 文本混着宿主上下文（workspace_context / MCP 清单）：用 desktop 投影的干净原文按时间替换
  async function qwRepairUserText(turns, sess) {
    const sq = await sqliteMod()
    if (!sq) return
    const db = openDb(sq, path.join(qwRoot(), 'data', 'agents.db'))
    if (!db) return
    try {
      const rows = db.prepare("select created_at, searchable_text, parts from messages where chat_id = ? and role = 'user' order by sequence").all(sess.id)
      const pool = []
      for (const r of rows) {
        let text = String(r.searchable_text || '')
        if (!text) {
          try {
            const arr = JSON.parse(r.parts || '[]')
            for (const it of (Array.isArray(arr) ? arr : [arr])) if (it && it.type === 'text' && it.text) text += String(it.text)
          } catch (e) {}
        }
        pool.push([Number(r.created_at || 0) * 1000, cleanUserText(text)])
      }
      if (!pool.length) return
      for (const t of turns.values()) {
        const tms = Number(t.atStart || 0)
        if (!tms) continue
        let best = ''
        let bestD = 60000
        for (const [ts, txt] of pool) {
          const dd = Math.abs(ts - tms)
          if (dd < bestD) { bestD = dd; best = txt }
        }
        if (best) t.users = [best]
      }
    } catch (e) {} finally { try { db.close() } catch (e) {} }
  }

  async function qwTurnsFromEngine(dbFile, sess) {
    const sq = await sqliteMod()
    if (!sq) return null
    const db = openDb(sq, dbFile)
    if (!db) return null
    try {
      const target = normPath(sess.cwd || '')
      if (!target) return null
      let hasParent = false
      try { hasParent = db.prepare('PRAGMA table_info(session)').all().some(r => r && r.name === 'parent_id') } catch (e) {}
      // 同目录可能有多个顶层 session：单轮用满上下文时 QW 会另起一个顶层 session 接着聊，旧 session 停在半路
      // （实测 2026-12-15 chat mxoabrmsa3z0km8n：1 轮 + 28 轮）。按 time_created 升序合并全部顶层 session，
      // 轮次统一重编号（1..N）；只取最新一个会丢掉旧 session 的轮次。
      const sql = 'select id, directory, time_created from session' + (hasParent ? ' where parent_id is null' : '') + ' order by time_created asc, id asc'
      const sids = []
      for (const r of db.prepare(sql).all()) {
        if (normPath(r.directory) === target && !sids.includes(r.id)) sids.push(r.id)
      }
      if (!sids.length) return null
      const msgStmt = db.prepare('select id, data from message where session_id = ? order by rowid')
      const partStmt = db.prepare('select message_id, data from part where session_id = ? order by rowid')
      const merged = new Map()
      let seq = 0
      for (const sid of sids) {
        const msgs = msgStmt.all(sid)
        if (!msgs.length) continue
        const parts = new Map()
        for (const r of partStmt.all(sid)) {
          let arr = parts.get(r.message_id)
          if (!arr) { arr = []; parts.set(r.message_id, arr) }
          arr.push(r.data)
        }
        const sub = qwGroup(msgs, parts)
        if (!sub.size) continue
        for (const rec of sub.values()) {
          seq += 1
          rec.no = seq
          merged.set(seq, rec)
        }
      }
      if (!merged.size) return null
      await qwRepairUserText(merged, sess)
      return { turns: merged, maxTurn: merged.size, engine: sids.join(',') }
    } catch (e) { return null } finally { try { db.close() } catch (e) {} }
  }

  async function qwTurnsFromDesktop(dbFile, sess) {
    const sq = await sqliteMod()
    if (!sq) return { turns: new Map(), maxTurn: 0 }
    const db = openDb(sq, dbFile)
    if (!db) return { turns: new Map(), maxTurn: 0 }
    try {
      const rows = db.prepare('select id, sequence, role, parts, searchable_text, created_at from messages where chat_id = ? order by sequence').all(sess.id)
      const msgs = []
      const parts = new Map()
      for (const r of rows) {
        const role = String(r.role || '').toLowerCase()
        const tms = Number(r.created_at || 0) * 1000
        let partsJson = r.parts
        if (role === 'user') {
          const cl = cleanUserText(r.searchable_text || '')
          if (cl) partsJson = JSON.stringify([{ type: 'text', text: cl }])
        }
        msgs.push({ id: r.id, data: JSON.stringify({ role, time: { created: tms } }) })
        parts.set(r.id, [partsJson])
      }
      const turns = qwGroup(msgs, parts)
      return { turns, maxTurn: turns.size, engine: '' }
    } catch (e) { return { turns: new Map(), maxTurn: 0 } } finally { try { db.close() } catch (e) {} }
  }

  async function loadQwTurns(sess) {
    const eng = path.join(qwProfile(), '.harness', 'flash-cli', 'qwenwork', 'qwenwork.db')
    if (fs.existsSync(eng)) {
      const r = await qwTurnsFromEngine(eng, sess)
      if (r && r.turns && r.turns.size) return r
    }
    return await qwTurnsFromDesktop(path.join(qwRoot(), 'data', 'agents.db'), sess)
  }

  // ── 会话选择与索引加载 ────────────────────────────────────────────
  function pickByPrefix(items, sid) {
    const key = String(sid || '').trim()
    if (!key) return { error: '缺少会话 id' }
    const exact = items.find(x => x.id === key)
    if (exact) return { sess: exact }
    const low = key.toLowerCase()
    const pref = items.filter(x => String(x.id || '').toLowerCase().startsWith(low))
    if (pref.length === 1) return { sess: pref[0] }
    if (pref.length > 1) {
      pref.sort((a, b) => (b.updated || 0) - (a.updated || 0))
      return { sess: pref[0], note: 'id 前缀 ' + key + ' 命中 ' + pref.length + ' 个，已取最近；候选：' + pref.slice(0, 4).map(x => x.id).join('、') }
    }
    return { error: '找不到会话 ' + key + '（前缀未命中）' }
  }

  async function loadIndex(app, rawId) {
    let items
    if (app === 'wb') items = (await wbItemsAll()).items
    else items = (await qwItemsAll()).items
    const pk = pickByPrefix(items, rawId)
    if (pk.error) return { error: pk.error }
    const sess = pk.sess
    let idx
    let title = sess.title || ''
    if (app === 'wb') {
      const r = loadWbTurns(sess)
      idx = { turns: r.turns, maxTurn: r.maxTurn }
      if (!title) title = r.title || ''
    } else {
      const r = await loadQwTurns(sess)
      idx = { turns: r.turns, maxTurn: r.maxTurn }
    }
    if (!idx.turns || !idx.turns.size) return { error: '没有可解析的轮次' }
    return { index: idx, title, sessId: sess.id, note: pk.note }
  }

  // ── 记忆文档（wb_memory / qw_memory）─────────────────────────────
  function wbDocEntries() {
    const root = wbRoot()
    const out = []
    const add = (id, file) => { try { if (fs.statSync(file).isFile()) out.push({ app: 'wb_memory', id, path: file }) } catch (e) {} }
    for (const n of ['MEMORY.md', 'SOUL.md', 'IDENTITY.md', 'USER.md', 'BOOTSTRAP.md']) add(n, path.join(root, n))
    try {
      const md = path.join(root, 'memory')
      for (const f of fs.readdirSync(md)) if (f.toLowerCase().endsWith('.md')) add('memory/' + f, path.join(md, f))
    } catch (e) {}
    try {
      for (const dname of fs.readdirSync(root)) {
        if (!/^user-.*-personal$/.test(dname)) continue
        const f = path.join(root, dname, 'MEMORY.md')
        if (fs.existsSync(f)) { add('personal/MEMORY.md', f); break }
      }
    } catch (e) {}
    const cwd = String(getCwd() || '').replace(/\\/g, '/')
    if (cwd) {
      const wsMem = path.join(cwd, '.workbuddy', 'memory')
      try {
        for (const f of fs.readdirSync(wsMem)) if (f.toLowerCase().endsWith('.md')) add('ws/' + f, path.join(wsMem, f))
      } catch (e) {}
    }
    for (const p0 of ((chatCfg().wbMemory && chatCfg().wbMemory.paths) || [])) {
      const full = expandHome(String(p0 || ''))
      try {
        const st = fs.statSync(full)
        if (st.isDirectory()) {
          for (const f of fs.readdirSync(full)) if (f.toLowerCase().endsWith('.md')) add('ext/' + f, path.join(full, f))
        } else if (st.isFile()) add('ext/' + path.basename(full), full)
      } catch (e) {}
    }
    const seen = new Set()
    return out.filter(e => { if (seen.has(e.id)) return false; seen.add(e.id); return true })
  }
  function qwDocEntries() {
    const aware = path.join(qwProfile(), 'awareness', 'main')
    const out = []
    const add = (id, file) => { try { if (fs.statSync(file).isFile()) out.push({ app: 'qw_memory', id, path: file }) } catch (e) {} }
    for (const n of ['MEMORY.md', 'USER.md', 'AGENTS.md']) add(n, path.join(aware, n))
    try {
      const md = path.join(aware, 'memory')
      for (const f of fs.readdirSync(md)) if (f.toLowerCase().endsWith('.md')) add('memory/' + f, path.join(md, f))
    } catch (e) {}
    for (const p0 of ((chatCfg().qwMemory && chatCfg().qwMemory.paths) || [])) {
      const full = expandHome(String(p0 || ''))
      try {
        const st = fs.statSync(full)
        if (st.isDirectory()) {
          for (const f of fs.readdirSync(full)) if (f.toLowerCase().endsWith('.md')) add('ext/' + f, path.join(full, f))
        } else if (st.isFile()) add('ext/' + path.basename(full), full)
      } catch (e) {}
    }
    const seen = new Set()
    return out.filter(e => { if (seen.has(e.id)) return false; seen.add(e.id); return true })
  }
  function docEntriesByApp(app) {
    const a = String(app || '').toLowerCase()
    const out = []
    if (!a || a === 'all' || a === 'wb_memory') out.push(...wbDocEntries())
    if (!a || a === 'all' || a === 'qw_memory') out.push(...qwDocEntries())
    return out
  }
  function parseDoc(entry) {
    let raw = ''
    try { raw = fs.readFileSync(entry.path, 'utf8') } catch (e) { return null }
    const text = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
    let sections = []
    if (entry.app === 'qw_memory' && /^memory\//i.test(entry.id)) {
      sections = splitQwMemoryBlocks(text)
      if (!sections.length) sections = splitMarkdownSections(text, path.basename(entry.id))
    } else if (entry.app === 'qw_memory' && /(^|\/)(MEMORY|USER)\.md$/i.test(entry.id)) {
      const parts = text.split(/\n\s*§\s*\n/).map(s => s.trim()).filter(Boolean)
      if (parts.length > 1) sections = parts.map((b, i) => ({ no: i + 1, title: oneLine(b, 26), body: b }))
      else sections = splitMarkdownSections(text, path.basename(entry.id))
    } else {
      sections = splitMarkdownSections(text, path.basename(entry.id))
    }
    let st = null
    try { st = fs.statSync(entry.path) } catch (e) {}
    return { entry, sections, size: raw.length, mtime: st ? Math.round(st.mtimeMs || 0) : 0 }
  }
  function findDocEntry(app, docId) {
    const list = app === 'wb_memory' ? wbDocEntries() : qwDocEntries()
    const low = String(docId || '').toLowerCase()
    if (!low) return { list }
    const exact = list.find(e => e.id.toLowerCase() === low)
    if (exact) return { entry: exact, list }
    const suffix = list.filter(e => e.id.toLowerCase().endsWith('/' + low))
    if (suffix.length === 1) return { entry: suffix[0], list }
    if (suffix.length > 1) return { ambiguous: suffix, list }
    return { list }
  }

  function readDocRef(app, rest, opts) {
    const raw = String(rest || '').trim()
    if (!raw) return { ok: false, text: '（缺少文档名；用 op=docs 看可用文档）' }
    const at = raw.lastIndexOf('@')
    const docId = (at > 0 ? raw.slice(0, at) : raw).trim()
    const secSpec = at > 0 ? raw.slice(at + 1).trim() : ''
    const found = findDocEntry(app, docId)
    if (found.ambiguous) return { ok: false, text: '（文档名 ' + docId + ' 有多个：' + found.ambiguous.map(e => e.id).join('、') + '；请写完整 id）' }
    if (!found.entry) {
      const names = (found.list || []).map(e => e.id)
      return { ok: false, text: '（未找到 ' + app + ' 文档：' + docId + '；可用：' + (names.length ? names.join('、') : '（无）') + '）' }
    }
    const doc = parseDoc(found.entry)
    if (!doc) return { ok: false, text: '（文档读取失败：' + found.entry.path + '）' }
    if (!secSpec) {
      const lines = ['【' + app + ' ' + found.entry.id + '】共 ' + doc.sections.length + ' 节 · ' + fmtSize(doc.size) + ' · ' + fmtTime(doc.mtime) + '（op=read ref="' + app + ':' + found.entry.id + '@节号" 读正文）']
      for (const s of doc.sections.slice(0, 60)) lines.push('  ' + s.no + '. ' + oneLine(s.title, 40) + '（' + (s.body || '').length + ' 字）' + (s.chat ? ' · chat=' + s.chat : ''))
      if (doc.sections.length > 60) lines.push('  …（共 ' + doc.sections.length + ' 节，仅列前 60）')
      return { ok: true, text: lines.join('\n') }
    }
    let sec = null
    if (/^\d+$/.test(secSpec)) {
      sec = doc.sections[Number(secSpec) - 1] || null
      if (!sec) return { ok: false, text: '（' + found.entry.id + ' 只有 ' + doc.sections.length + ' 节，@' + secSpec + ' 越界）' }
    } else {
      const low = secSpec.toLowerCase()
      const hits = doc.sections.filter(s => s.title.toLowerCase().includes(low) || String(s.body || '').toLowerCase().includes(low))
      if (hits.length === 1) sec = hits[0]
      else if (!hits.length) return { ok: false, text: '（' + found.entry.id + ' 没有匹配「' + secSpec + '」的节；先不带 @ 列目录）' }
      else return { ok: true, text: '（「' + secSpec + '」命中 ' + hits.length + ' 节：' + hits.slice(0, 12).map(s => s.no + '.' + oneLine(s.title, 20)).join('；') + '；改用 @节号）' }
    }
    const cap = Math.min(Math.max(200, Number(opts && opts.cap) || 6000), 12000)
    const head = '【' + app + ' ' + found.entry.id + ' § ' + sec.no + '/' + doc.sections.length + ' · ' + sec.title + (sec.chat ? '｜chat=' + sec.chat : '') + '】（' + (sec.body || '').length + ' 字）'
    const tail = sec.chat ? '\n（该节是会话记忆块：会话 qw:' + sec.chat + '@last）' : ''
    return { ok: true, text: head + '\n' + clip(sec.body, cap) + tail }
  }

  function listDocs(app) {
    const a = String(app || '').toLowerCase()
    const entries = docEntriesByApp(a)
    if (!entries.length) return { ok: true, text: '【记忆文档】' + (a || '全部') + '：无可用文档' }
    const groups = { wb_memory: [], qw_memory: [] }
    for (const e of entries) groups[e.app].push({ e, doc: parseDoc(e) })
    const lines = []
    lines.push('【记忆文档】' + ['wb_memory', 'qw_memory'].filter(g => groups[g].length).map(g => (g === 'wb_memory' ? 'WB(wb_memory)' : 'QW(qw_memory)') + ' ' + groups[g].length + ' 份').join(' · '))
    for (const g of ['wb_memory', 'qw_memory']) {
      for (const x of groups[g]) {
        lines.push('· [' + g + '] ' + x.e.id + ' · ' + (x.doc ? x.doc.sections.length : 0) + ' 节 · ' + fmtSize(x.doc ? x.doc.size : 0) + ' · ' + fmtTime(x.doc ? x.doc.mtime : 0))
      }
    }
    lines.push('（读：op=read ref="wb_memory:<文档>@<节号>" / "qw_memory:<文档>@<节号>"；搜：op=search q=关键词；不带 @ 列章节目录）')
    return { ok: true, text: lines.join('\n') }
  }

  function searchDocs(q, app, limit) {
    const query = String(q || '').trim()
    if (!query) return { ok: false, text: '（op=search 需要 q=关键词）' }
    const low = query.toLowerCase()
    const max = Math.max(1, Math.min(Number(limit) || 10, 30))
    const entries = docEntriesByApp(app)
    const hits = []
    let files = 0
    for (const e of entries) {
      const doc = parseDoc(e)
      if (!doc) continue
      files++
      for (const s of doc.sections) {
        const t = String(s.title || '').toLowerCase()
        const bl = String(s.body || '').toLowerCase()
        if (!t.includes(low) && !bl.includes(low)) continue
        let cnt = 0
        let pos = 0
        while ((pos = bl.indexOf(low, pos)) >= 0 && cnt < 5) { cnt++; pos += low.length }
        hits.push({ app: e.app, id: e.id, sec: s, score: (t.includes(low) ? 2 : 0) + cnt })
      }
    }
    if (!hits.length) return { ok: true, text: '【文档搜索 "' + query + '"】在 ' + files + ' 份文档中无命中' }
    hits.sort((a, b) => b.score - a.score)
    const lines = ['【文档搜索 "' + query + '"】' + files + ' 份文档 · ' + hits.length + ' 节命中' + (hits.length > max ? '（显示前 ' + max + '）' : '')]
    for (const h of hits.slice(0, max)) {
      lines.push('· [' + h.app + '] ' + h.id + ' § ' + h.sec.no + ' ' + oneLine(h.sec.title, 30) + (h.sec.chat ? '（chat=' + h.sec.chat + '）' : '') + '：' + snippet(h.sec.body, query, 50))
    }
    lines.push('（读：op=read ref="' + hits[0].app + ':' + hits[0].id + '@' + hits[0].sec.no + '"）')
    return { ok: true, text: lines.join('\n') }
  }

  // ── 会话列表文本 ─────────────────────────────────────────────────
  function filterPage(items, o) {
    const cutoff = o.days > 0 ? Date.now() - o.days * DAY : 0
    const inWin = cutoff ? items.filter(x => (x.updated || 0) >= cutoff) : items
    const pages = Math.max(1, Math.ceil(inWin.length / o.limit))
    const cur = Math.min(Math.max(1, o.page), pages)
    return { total: inWin.length, pages, cur, slice: inWin.slice((cur - 1) * o.limit, cur * o.limit) }
  }
  function listText(appLabel, shortId, items, opts, extra) {
    const o = opts || {}
    const days = o.days === undefined ? 7 : Number(o.days) || 0
    const limit = Math.max(1, Math.min(Number(o.limit) || 20, 100))
    const page = Math.max(1, Number(o.page) || 1)
    const fp = filterPage(items, { days, limit, page })
    const ups = items.map(x => x.updated || 0).filter(Boolean)
    const range = ups.length ? fmtTime(Math.min(...ups)) + ' ~ ' + fmtTime(Math.max(...ups)) : '--'
    const head = '【' + appLabel + ' 会话】' + (days > 0 ? '近 ' + days + ' 天' : '全部') + ' · ' + fp.total + ' 个 / 共 ' + items.length + ' 个 · 可查范围 ' + range + (fp.pages > 1 ? ' · 第 ' + fp.cur + '/' + fp.pages + ' 页（page=' + (fp.cur < fp.pages ? fp.cur + 1 : fp.cur - 1) + '）' : '')
    const lines = [head]
    for (const it of fp.slice) {
      lines.push('  [' + shortId + '] ' + String(it.id).slice(0, 8) + ' ' + fmtTime(it.updated) + ' ' + ago(it.updated) + (it.live ? ' ●live' : '') + ' · ' + oneLine(it.title || '(无标题)', 48))
    }
    if (!fp.total) lines.push('  （该时间窗内没有会话；试 days=0）')
    if (days > 0 && items.length > fp.total) lines.push('  （另有 ' + (items.length - fp.total) + ' 个早于 ' + days + ' 天的会话，days=0 看全部）')
    lines.push('  （读轮次：memory_chat op=read ref="' + shortId + ':<id>@3:last"；id 可写前缀）')
    if (extra) lines.push('  （' + extra + '）')
    return lines.join('\n')
  }
  async function listWbText(opts) {
    const all = await wbItemsAll()
    if (!all.items.length) return '【WB 会话】（无：' + all.root + ' 下没有 workbuddy.db / projects/*.jsonl）'
    return listText('WB', 'wb', all.items, opts, all.dbState !== 'ok' ? '元数据 ' + all.dbState + '，列表来自 jsonl 扫描' : '')
  }
  async function listQwText(opts) {
    const all = await qwItemsAll()
    if (!all.items.length) return '【QW 会话】' + (all.dbState === 'ok' ? '（无会话）' : '不可用：' + all.dbState)
    return listText('QW', 'qw', all.items, opts, all.dbState !== 'ok' ? all.dbState : '')
  }

  // ── 读轮次：wb:<id>@轮次:视图 / qw:<id>@轮次:视图 ──────────────────
  async function readChatRef(ref, opts) {
    const o = opts || {}
    const raw = String(ref || '').trim()
    if (!raw) return { ok: false, text: '（空 ref）' }
    const docM = /^(wb_memory|qw_memory)\s*:\s*([\s\S]+)$/i.exec(raw)
    if (docM) return readDocRef(docM[1].toLowerCase(), docM[2].trim(), o)

    const turnsN = Math.max(1, Math.min(Number(o.turns) || 30, 200))
    const cap = Math.max(512, Number(o.cap) || 24000)
    const segs = raw.split(/[;\n]+/).map(s => s.trim()).filter(Boolean)
    const scopes = []
    const errors = []
    const indexes = new Map()
    const notes = []
    const titles = []
    let recent = false
    for (const seg of segs) {
      const at = seg.lastIndexOf('@')
      const head = (at > 0 ? seg.slice(0, at) : seg).trim()
      const rest = at > 0 ? seg.slice(at + 1).trim() : ''
      const pm = /^(wb|qw)\s*:\s*(.+)$/i.exec(head)
      if (!pm) {
        if (/^dsh\s*:/i.test(head)) notes.push(head + '：DSH 会话请直接用 openTurn（不加 dsh: 前缀）')
        else if (/^(session-|[0-9a-f]{8}-[0-9a-f]{4}-)/i.test(head)) notes.push(head + '：DSH 会话段请单独用 memory_query(openTurn=…)')
        else errors.push(seg + '（格式：wb:<会话id>@轮次:视图 / qw:<会话id>@轮次:视图）')
        continue
      }
      const app = pm[1].toLowerCase()
      const rawId = pm[2].trim()
      if (!rawId) { errors.push(seg + '（缺少会话 id）'); continue }
      const res = await loadIndex(app, rawId)
      if (res.error) { errors.push(seg + '：' + res.error); continue }
      if (res.note) notes.push(res.note)
      let sid = head
      if (indexes.has(sid)) sid = head + '#' + (indexes.size + 1)
      indexes.set(sid, res.index)
      titles.push(app.toUpperCase() + ' · ' + oneLine(res.title || '（无标题）', 50) + ' · ' + res.sessId + ' · ' + res.index.maxTurn + ' 轮')
      const maxT = Number(res.index.maxTurn) || 0
      let turnSpec = rest
      let viewRaw = ''
      const vm = /^(.*?):(user|users|用户|last|末步|末|full|all|全|tail\d+|step\d+(?:-\d+)?)$/i.exec(turnSpec)
      if (vm) { turnSpec = vm[1].trim(); viewRaw = vm[2] }
      const v = viewOf(viewRaw)
      let ranges
      let mode = v.mode
      let desc = false
      if (!rest || /^(last|末尾)$/i.test(turnSpec)) {
        if (!rest) { recent = true; mode = 'user'; ranges = [[Math.max(1, maxT - turnsN + 1), maxT]]; desc = true }
        else ranges = [[maxT, maxT]]
      } else {
        ranges = parseTurnsSpec(turnSpec)
      }
      if (!ranges.length) { errors.push(seg + '（轮次无法识别：' + turnSpec + '）'); continue }
      scopes.push({ sid, turns: ranges, mode, tailN: v.tailN, stepFrom: v.stepFrom, stepTo: v.stepTo, desc })
    }
    if (!scopes.length) {
      const msg = []
      if (notes.length) msg.push(...notes)
      if (errors.length) msg.push(...errors)
      return { ok: false, text: '（' + (msg.length ? msg.join('；') : '无法解析引用') + '）' }
    }
    let text = formatTurnSpec({ scopes, errors }, indexes, { cap, withCompaction: false })
    const pre = []
    for (const t of [...new Set(titles)]) pre.push('（' + t + '）')
    for (const n of [...new Set(notes)]) pre.push('（' + n + '）')
    if (recent) pre.push('（未指定 @轮次：按最近 ' + turnsN + ' 轮倒序（新→旧）、只看用户消息；看细节加 @轮次:last）')
    if (pre.length) text = pre.join('\n') + '\n' + text
    return { ok: true, text }
  }

  // ── status ───────────────────────────────────────────────────────
  async function statusText() {
    const lines = ['【外部会话与记忆文档（只读）】']
    const wb = await wbItemsAll()
    lines.push('· WB  ' + wb.root + ' · ' + wb.dbState + ' · 会话 ' + wb.items.length + ' 个 · jsonl ' + wb.files.size + ' 个')
    const qw = await qwItemsAll()
    const eng = path.join(qw.profile, '.harness', 'flash-cli', 'qwenwork', 'qwenwork.db')
    lines.push('· QW  ' + qw.root + ' · ' + qw.dbState + ' · 会话 ' + qw.items.length + ' 个 · ' + (fs.existsSync(eng) ? 'engine ok' : 'engine 缺失'))
    lines.push('· 文档 wb_memory ' + wbDocEntries().length + ' 份 · qw_memory ' + qwDocEntries().length + ' 份')
    lines.push('（路径覆盖：memory cmd=config patch {"chat":{"wb":{"root":"…"},"qw":{"root":"…","profile":"…"}}}；缺省自动发现）')
    return { ok: true, text: lines.join('\n') }
  }

  // ── memory_chat 工具入口 ──────────────────────────────────────────
  async function chatCmd(args) {
    const a = args || {}
    const op = String(a.op || 'list').toLowerCase()
    try {
      if (op === 'status') return await statusText()
      if (op === 'read') return await readChatRef(a.ref, { cap: 32768, turns: a.turns, page: a.page })
      if (op === 'search') return searchDocs(a.q, a.app, a.limit)
      if (op === 'docs') return listDocs(a.app)
      const app = String(a.app || 'all').toLowerCase()
      if (app === 'wb_memory' || app === 'qw_memory') return listDocs(app)
      const parts = []
      if (app === 'all' || app === 'wb') parts.push(await listWbText({ days: a.days, limit: a.limit, page: a.page }))
      if (app === 'all' || app === 'qw') parts.push(await listQwText({ days: a.days, limit: a.limit, page: a.page }))
      if (!parts.length) return { ok: false, text: 'app 只能是 wb / qw / wb_memory / qw_memory / all' }
      return { ok: true, text: parts.join('\n\n') }
    } catch (e) {
      return { ok: false, text: 'memory_chat 错误：' + errText(e) }
    }
  }

  function isChatRef(ref) { return /^\s*(wb|qw|wb_memory|qw_memory)\s*:/i.test(String(ref || '')) }

  return { isChatRef, readChatRef, chatCmd, listWbText, listQwText, listDocs, searchDocs, statusText }
}
