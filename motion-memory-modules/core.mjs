/**
 * motion-memory 核心运行时模块（拆分自 motion-memory.js，C 档第一步）
 *
 * createCore(ctx) 工厂：构建并返回全部共享基础设施——
 *   state / paths / 会话工作区解析 / fs helpers / 智能体归属 / 查找 / 配置与 init / 查询日志。
 * 由 motion-memory.js apply() 调用，解构同名局部变量以保持后续代码零改动。
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync, statSync, readdirSync, openSync, writeSync, fsyncSync, closeSync, renameSync, unlinkSync } from 'node:fs'
import { resolve as pathResolve } from 'node:path'
import { pad, nowIso, parts, ymPath, parseIso, uid, isEventRel, stamp } from './time-utils.mjs'
import { histEntry, sanitizeFile } from './memory-objects.mjs'
import { reconstructAt } from './text-utils.mjs'

/**
 * 外部平台路径配置合并（v11）：只改明确给出的子字段，其余平台 / 记忆文档路径原样保留。
 * 模型工具（memory cmd=config）与设置页（mm-settings config-set）共用，避免 chat 被整对象覆盖。
 */
export function mergeChatConfig(cur, patch) {
  let changed = false
  const c = (cur && typeof cur === 'object') ? cur : {}
  const p = (patch && typeof patch === 'object') ? patch : {}
  for (const sub of ['wb', 'qw']) {
    if (!p[sub] || typeof p[sub] !== 'object') continue
    c[sub] = c[sub] || {}
    for (const k of ['root', 'profile']) {
      if (p[sub][k] === undefined) continue
      const v = String(p[sub][k] || '').trim()
      if (String(c[sub][k] || '') !== v) { c[sub][k] = v; changed = true }
    }
  }
  for (const sub of ['wbMemory', 'qwMemory']) {
    if (p[sub] && Array.isArray(p[sub].paths)) {
      const arr = p[sub].paths.map(x => String(x || '').trim()).filter(Boolean)
      const old = (c[sub] && Array.isArray(c[sub].paths)) ? c[sub].paths : []
      if (JSON.stringify(arr) !== JSON.stringify(old)) { c[sub].paths = arr; changed = true }
    }
  }
  return { chat: c, changed }
}

/**
 * 活跃索引 refs 上限（条）：v12 从废弃的 indexScore.maxRefs 迁到顶层 activeMaxRefs；旧配置仍回退读取。
 */
export function activeMaxRefsOf(c) {
  const cc = c || {}
  const legacy = cc.indexScore || {}
  const v = cc.activeMaxRefs !== undefined ? cc.activeMaxRefs : legacy.maxRefs
  return Math.max(1, Number(v) || 50)
}

/**
 * 事件区定向扫描月份窗口：v12 从废弃的 indexScore.scanMonths 迁到顶层 eventScanMonths；旧配置仍回退读取。
 */
export function eventScanMonthsOf(c) {
  const cc = c || {}
  const legacy = cc.indexScore || {}
  const v = cc.eventScanMonths !== undefined ? cc.eventScanMonths : legacy.scanMonths
  return Math.max(1, Number(v) || 3)
}

/**
 * 周期总结模式（v13 实验性）：auto=按总结模型窗口自动判定（≥ minWindowTokens 走线索批），clue=强制线索批，legacy=旧会话原文素材。
 */
export function periodClueModeOf(c) {
  const p = (c && c.admin && c.admin.period) || {}
  const m = String(p.clueMode || 'auto').toLowerCase()
  return (m === 'clue' || m === 'legacy') ? m : 'auto'
}

/** 周期总结线索批预算 / 模型窗口门槛（v13）：单批默认 100k tokens，窗口门槛默认 1M。 */
export function periodClueBudgetOf(c) {
  const p = (c && c.admin && c.admin.period) || {}
  const batch = Math.max(2000, Number(p.batchBudgetTokens) || 100000)
  const minWin = Math.max(1000, Number(p.minWindowTokens) || 1000000)
  return { batchBudgetTokens: batch, minWindowTokens: minWin }
}

/** 发起整理自动允许（v13）：设置开启后 memory_organize / 会话内 period_run 不再弹用户确认。 */
export function organizeAutoApproveOf(c) {
  const p = (c && c.admin && c.admin.period) || {}
  return p.autoApprove === true || p.autoApprove === 'true'
}


/**
 * 配置键白名单：全项目唯一来源。
 *
 * motion-memory.js 的 config 命令、状态视图、mm-settings 设置页曾经各存一份，
 * 已经漂移成 20 / 14 / 18 个键（summaryCharsK 只能读不能写、readTrimChars 只能写不能显示）。
 * 新增配置项只改这里，三处消费者都 import。
 */
export const CONFIG_KEYS = [
  'enabled', 'inject', 'injectLimitBytes', 'root',
  'recentOverviewN', 'cascadeDepth', 'activeMaxRefs', 'eventScanMonths', 'summaryCharsK',
  'queryHistoryN', 'updateHistoryN', 'historyPageSize',
  'decayDays', 'activeNotify', 'readTrimChars',
  'decay', 'archivePolicy', 'chat',
  'activeNoModelSummarize', 'queryOtherAgents',
  'injectUserProfile', 'injectUserReqs', 'autoUpdateCheck', 'updatePolicy',
]

/**
 * 路径归一（所有白名单比较都必须先过它）：斜杠统一 + 解析 . 与 .. + 去尾斜杠。
 *
 * 旧实现只把反斜杠换成斜杠就做 startsWith 判断，于是「插件目录/../../evil.js」
 * 这种串会被判成「在插件目录内」—— 清单更新的越界写就卡在这个缺口上。
 */
export function normAbs(v) {
  const s = String(v || '').replace(/\\/g, '/').trim()
  if (!s) return ''
  try { return pathResolve(s).replace(/\\/g, '/').replace(/\/+$/, '') } catch (e) { return s.replace(/\/+$/, '') }
}

/**
 * 原子写（原生 fs 通道）：先写同目录临时文件 + fsync，再 rename 覆盖目标。
 * 直接 writeFileSync 到目标，进程被杀/断电就留下半截 JSON；rename 在同一卷上是原子的，
 * 于是磁盘上只存在「完整旧内容」或「完整新内容」两种状态，不会出现读不出来的中间态。
 * 放在模块作用域是为了让 mm-settings 写配置时也走同一实现（否则两个进程写同一份 config，
 * 对方读到的可能是半截 JSON）。
 */
export function writeFileAtomicSync(target, text) {
  const s = String(target)
  const idx = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'))
  if (idx > 0) mkdirSync(s.slice(0, idx), { recursive: true })
  const tmp = s + '.tmp-' + process.pid + '-' + Date.now().toString(36)
  const fd = openSync(tmp, 'w')
  try {
    writeSync(fd, String(text), 0, 'utf8')
    try { fsyncSync(fd) } catch (e) {}
  } finally {
    try { closeSync(fd) } catch (e) {}
  }
  try {
    renameSync(tmp, s)
  } catch (e) {
    try { unlinkSync(tmp) } catch (e2) {}
    throw e
  }
}

export function createCore(ctx) {
  const fs = ctx.fs
  const tools = ctx.tools
  const sandboxPolicy = ctx.sandboxPolicy
  const llm = ctx.get('llm')

  // ── state ──────────────────────────────────────────────────────────────
  const state = {
    config: null,
    root: null,
    currentTurn: new Map(),
    incidents: new Map(),
    readyPromise: null,
    sessionCwd: '',
    necessaryCache: new Map(),
    migrated: false,
    turnEvents: 0,
    requestEvents: 0,
    eventDelivered: false,
    lastSid: '',
    lastActiveDiff: null,   // 阶段3：最近一次活跃变更 diff（注入载体）
    diffQueue: [],          // v4：变更 diff 队列（注入失败/覆盖不丢，下一轮重试）
    notifyOff: new Set(),   // 阶段3：memory_notify off 的会话 sid 集合
    configMtime: 0,         // 配置热重载：上次加载的配置文件 mtime（方案B）
    sessionLogCache: new Map(), // 会话日志缓存：sid -> { path, events, header, size, mtimeMs, frameCount }
    ownerKeyCache: new Map(),   // ownerKey 结果缓存：sid -> 'preset:xxx'（会话内固定，页面刷新免重复解析）
    activeMigrateReport: null,  // 启动迁移报告（界面状态区可展示）
  }

  // ── paths（默认根目录 = 会话工作区 .cache/运动记忆）─────────────────────
  function normWs(ws) { return String(ws || '').replace(/\\/g, '/').replace(/\/+$/, '') }
  function baseWs() { return normWs(state.sessionCwd || (sandboxPolicy && sandboxPolicy.workspaceRoot)) }
  // 工作区主目录：0.3.x 是 Workspace.path；0.4.0 起 Workspace.path 移除（存储升 v3，
  // 目录移到默认环境），改问 workspaceRegistry.environments.mainDirectory(defaultEnvironmentId)。
  function wsMainPathOf(wsReg, w) {
    if (!w) return ''
    if (w.path) return w.path
    try {
      const env = wsReg && wsReg.environments
      if (env && typeof env.mainDirectory === 'function' && w.defaultEnvironmentId) {
        return env.mainDirectory(w.defaultEnvironmentId) || ''
      }
    } catch (e) {}
    return ''
  }
  function defaultRootFrom(ws) { return normWs(ws) + '/.cache/运动记忆' }
  function p() {
    const out = []
    for (let i = 0; i < arguments.length; i++) {
      const s = String(arguments[i])
      if (s !== '' && s != null) out.push(s.replace(/\\/g, '/'))
    }
    return out.join('/')
  }
  function relOf(path) { return String(path).replace(String(state.root).replace(/\\/g, '/'), '').replace(/^\/+/, '') }
  function root() { return state.root }
  function dshHome() {
    const h = String(process.env.DSH_HOME || '').replace(/\\/g, '/')
    if (h) return h
    const up = String(process.env.USERPROFILE || '').replace(/\\/g, '/')
    return up ? p(up, '.dsh') : ''
  }
  function dshProfile() { return String(process.env.DSH_PROFILE || 'web') }
  // 配置固定到 profile 全局位置（不随工作区/会话漂移，重启不丢、不重置）；
  // 读写走原生 node:fs —— config 是插件自身持久化文件，不受会话文件沙箱限制
  function configPath() {
    const home = dshHome()
    if (home) return p(home, 'profiles', dshProfile(), 'motion-memory.config.json')
    return p(baseWs(), '.cache', '运动记忆', 'config.json')
  }
  function readConfigFile() {
    const cp = configPath()
    try {
      if (!existsSync(cp)) return undefined
      const text = readFileSync(cp, 'utf8').replace(/^\uFEFF/, '')  // 剥 BOM（防御外部工具写入）
      return JSON.parse(text)
    } catch (e) { return undefined }
  }
  function writeConfigFile(obj) {
    const cp = configPath()
    try {
      const idx = cp.lastIndexOf('/')
      if (idx > 0) mkdirSync(cp.slice(0, idx), { recursive: true })
      writeFileAtomicSync(cp, JSON.stringify(obj, null, 1))
      try { state.configMtime = statSync(cp).mtimeMs } catch (e) {}  // 方案B：写回后同步 mtime
      return true
    } catch (e) { console.error('motion-memory: 写配置失败 ' + cp + ': ' + (e && e.message)); return false }
  }
  // 旧配置位置（一次性迁移：固定位无配置时从旧位置读入合并）。
  // 枚举：会话工作区 + 进程 cwd + 工作区注册表（地址管理）里的全部工作区 + 固定位自身，
  // 避免服务启动目录/会话捕获时序不同导致迁错 root
  function legacyConfigPaths() {
    const out = []
    const seen = new Set()
    const add = (r) => {
      const rr = normWs(r)
      if (!rr || seen.has(rr)) return
      seen.add(rr)
      out.push(p(rr, '.cache', '运动记忆', 'config.json'))
    }
    add(baseWs())
    if (sandboxPolicy && sandboxPolicy.workspaceRoot) add(sandboxPolicy.workspaceRoot)
    try {
      const wsReg = ctx.get('workspaceRegistry')
      if (wsReg && typeof wsReg.list === 'function') {
        for (const w of wsReg.list()) { const wp = wsMainPathOf(wsReg, w); if (wp) add(wp) }
      }
    } catch (e) {}
    const home = dshHome()
    if (home) out.push(p(home, 'profiles', dshProfile(), 'motion-memory.config.json'))
    return out
  }
  function readJsonFileNative(filePath) {
    try {
      if (!existsSync(filePath)) return undefined
      let text = readFileSync(filePath, 'utf8')
      // 剥离 UTF-8 BOM（Windows PowerShell Set-Content -Encoding UTF8 会写入 BOM，JSON.parse 会失败）
      if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1)
      return JSON.parse(text)
    } catch (e) { return undefined }
  }
  // 远端 JSON 解析（BOM 剥离）：GitHub raw 可能返回带 BOM 的内容
  async function parseRemoteJson(resp) {
    const text = String(await resp.text())
    return JSON.parse(text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text)
  }
  // 统计一个记忆根下的记忆文件数（重要 + 补充 + 事件），用于迁移时选数据最丰富的旧配置
  function memoryFileCount(rootPath) {
    let n = 0
    const countDir = (dir) => {
      try { for (const name of readdirSync(dir)) { const full = dir + '/' + name; try { if (existsSync(full)) n++ } catch (e) {} } } catch (e) {}
    }
    countDir(p(rootPath, '记忆累积', '重要'))
    countDir(p(rootPath, '记忆累积', '补充'))
    countDir(p(rootPath, '记忆累积', '2026'))
    return n
  }
  // 初始默认记忆根 = 当前工作区根（首次写入固定 config 后固定，不再随工作区变）
  function globalDefaultRoot() { return defaultRootFrom(baseWs()) }
  function necessaryDir() { return p(root(), '记忆累积/必要') }
  function importantDir() { return p(root(), '记忆累积/重要') }
  function archiveBaseDir() { return p(root(), '记忆累积/补充') }
  // v3：补充区年/月两级（补充/YYYY/MM）
  function archiveDirFor(d) { const q = parts(d || new Date()); return p(archiveBaseDir(), q.y, q.m) }
  function dailyBaseDir() { return p(root(), '记忆累积') }
  // 周期记忆目录（C 档：period 域拆出后归 core——纯路径函数，mem-files 与 period 域共用）
  function periodBaseDir() { return p(dailyBaseDir(), '周期记忆') }
  function activeDir() { return p(root(), '当前活跃') }
  // 无模型记忆整理区：无模型降级生成的工作摘要落盘处（可被扫描检索）
  function noModelDir() { return p(root(), '记忆累积', '无模型记忆整理') }
  function isolationDir() { return p(root(), '隔离记忆') }
  function quarantineDir() { return p(isolationDir(), '_审阅') }
  function queryLogPath() { return p(root(), '_querylog.json') }

  // ── 会话工作区解析 ─────────────────────────────────────────────────────
  function setSessionCwd(cwd) {
    if (cwd && !state.sessionCwd) state.sessionCwd = normWs(cwd)
  }
  function sessionCwdOf(session) {
    try {
      if (session && session.header && session.header.cwd) return session.header.cwd
    } catch (e) {}
    try {
      if (session && session.meta && session.meta.cwd) return session.meta.cwd
    } catch (e) {}
    return undefined
  }
  function cwdOf(agent, sid) {
    try {
      if (agent && agent.session && agent.session.header && agent.session.header.cwd) return agent.session.header.cwd
    } catch (e) {}
    try {
      const sessions = ctx.get('sessions')
      if (sessions && sid) {
        const s = sessions.get(sid)
        if (s && s.header && s.header.cwd) return s.header.cwd
      }
    } catch (e) {}
    try {
      const ws = ctx.get('workspaceRegistry')
      if (ws) {
        const list = ws.list()
        if (list && list.length && list[0]) { const wp = wsMainPathOf(ws, list[0]); if (wp) return wp }
      }
    } catch (e) {}
    return undefined
  }

  // ── 会话策略（写盘边界 = 会话工作区）───────────────────────────────────
  function sessionPolicy() {
    try {
      if (sandboxPolicy && state.lastSid) {
        const sessions = ctx.get('sessions')
        const s = sessions && sessions.get(state.lastSid)
        if (s) return sandboxPolicy.resolve({ session: s })
      }
    } catch (e) {}
    return undefined
  }

  // ── fs helpers ─────────────────────────────────────────────────────────
  // 写并发控制：进程内 per-path 互斥锁（防止同进程 async 写交错）+ 版本 CAS。
  // version 字段维护：所有 writeJson 自动 version+1；带 expectedVersion 的
  // 调用（writeJsonCAS）在比对不一致时返回冲突，不覆盖。
  const writeLocks = new Map()
  async function acquireWriteLock(path) {
    const key = String(path)
    const prev = writeLocks.get(key) || Promise.resolve()
    let release
    const cur = new Promise(res => { release = res })
    writeLocks.set(key, prev.then(() => cur))
    await prev
    return release
  }
  // ── 跨进程写锁 ──────────────────────────────────────────────────────
  // 上面那个 Map 只防本进程 async 交错；记忆根是全局共享的（桌面版与 web profile 可能同时开着，
  // 也可能两个会话同时写同一份活跃文件），两个进程各自「读 version → 比 → 写」，后写者会盖掉先写者。
  // 这里用 O_EXCL 独占创建 <文件>.mmlock，把「读改写」这一段真正串行化；拿不到就退让重试，
  // 超过 20s 的陈旧锁（进程被杀留下的）直接打破。锁粒度是单文件，不会挡住其它记忆文件的写。
  const LOCK_STALE_MS = 20000
  const LOCK_WAIT_MS = 4000
  async function lockKeyOf(path) {
    try {
      const t = await fs.resolve(path)
      const s = (t && typeof t === 'object') ? (t.displayPath || t.targetKey || '') : String(t || '')
      if (s) return s
    } catch (e) {}
    return String(path)
  }
  async function acquireFileLock(target) {
    const lock = String(target) + '.mmlock'
    const idx = Math.max(lock.lastIndexOf('/'), lock.lastIndexOf('\\'))
    if (idx > 0) { try { mkdirSync(lock.slice(0, idx), { recursive: true }) } catch (e) {} }
    const start = Date.now()
    for (;;) {
      let fd = null
      try {
        fd = openSync(lock, 'wx')
      } catch (e) {
        if (!e || e.code !== 'EEXIST') return () => {}  // 不是「被占用」→ 退化成不加锁（与旧版等价）
        let stale = false
        try { stale = (Date.now() - statSync(lock).mtimeMs) > LOCK_STALE_MS } catch (e2) { stale = true }
        if (stale) { try { unlinkSync(lock) } catch (e3) {} ; continue }
        if (Date.now() - start > LOCK_WAIT_MS) {
          console.error('[motion-memory] 写锁等待超时，放弃加锁: ' + lock)
          return () => {}
        }
        await new Promise((r) => setTimeout(r, 20 + Math.floor(Math.random() * 30)))
        continue
      }
      try { writeSync(fd, String(process.pid) + ' ' + new Date().toISOString(), 0, 'utf8') } catch (e) {}
      try { closeSync(fd) } catch (e) {}
      return () => { try { unlinkSync(lock) } catch (e) {} }
    }
  }
  async function readJson(path) {
    let target
    try {
      target = await fs.resolve(path)
      const info = await fs.stat(target)
      if (!info || info.type !== 'file') return undefined
    } catch (e) { return undefined }
    let text
    try {
      text = await fs.readText(target)
    } catch (e) { return undefined }
    try {
      return JSON.parse(String(text).replace(/^\uFEFF/, ''))
    } catch (e) {
      // 可能是别处正在非原子写（读到半截）→ 稍等再读一次，仍不可解析才判为损坏并隔离
      try {
        await new Promise((r) => setTimeout(r, 60))
        const again = await fs.readText(target)
        return JSON.parse(String(again).replace(/^\uFEFF/, ''))
      } catch (e2) {
        quarantineCorrupt(target, e2)
        return undefined
      }
    }
  }
  // 损坏文件隔离：改名成 <文件>.corrupt-<时间戳>，既留证又不挡后续写（后续写会新建干净文件）。
  // 旧实现把 JSON.parse 失败与 ENOENT 一起吞成 undefined，下次写就用空白对象把那份
  // 「其实还在盘上、只是半截」的文件覆盖掉 —— 对记忆类插件等于静默丢数据。
  function quarantineCorrupt(target, err) {
    try {
      const s = String(target)
      const bad = s + '.corrupt-' + new Date().toISOString().replace(/[:.]/g, '-')
      renameSync(s, bad)
      console.error('[motion-memory] JSON 损坏已隔离: ' + s + ' → ' + bad + '（' + ((err && err.message) || err) + '）')
    } catch (e) {
      console.error('[motion-memory] JSON 损坏且隔离失败: ' + String(target) + '（' + ((err && err.message) || err) + '）: ' + ((e && e.message) || e))
    }
  }
  // 维护 version：旧文件 version+1，新文件 version=1
  function bumpVersion(existing, obj) {
    const prev = (existing && typeof existing.version === 'number') ? existing.version : 0
    if (obj && typeof obj === 'object') obj.version = prev + 1
    return obj
  }
  // 记忆根白名单写通道：DSH 沙箱的可写根硬编码为「工作区 + 平台临时区」，而记忆根由配置决定
  // （默认 = 首次使用时那个工作区的 .cache/运动记忆，用户可改到任意位置，常在会话工作区之外），
  // 目标落在记忆根下时与插件配置文件同待遇走原生 node:fs —— 只放行 state.root 这一棵子树，
  // 会话沙箱边界（模型工具写盘）完全不变。其余路径维持 ctx.fs + 会话 sandboxPolicy。
  // ⚠ 前提：state.root 只应由用户在设置页/配置文件设定（不采信模型输入），否则这条通道等于任意写口。
  function isUnderMemoryRoot(p) {
    const r = normAbs(state.root || '')
    const t = normAbs(String(p || ''))
    return !!(r && (t === r || t.startsWith(r + '/')))
  }
  // 插件代码目录白名单：更新覆盖（清单驱动增量下载）需要写插件自身文件，
  // 与配置文件同待遇走原生 node:fs（仅放行插件目录本身，不含其它任意路径）。
  function isUnderPluginDir(p) {
    const base = normAbs(pluginDir())
    const t = normAbs(String(p || ''))
    return !!(base && (t === base || t.startsWith(base + '/')))
  }
  // 原生写（更新覆盖/备份/清理专用）：仅放行插件目录与临时目录，其它路径一律拒绝
  // 原生写白名单：插件目录本身，或任意层级下段名恰为 motion-memory-tmp / motion-memory-bak 的路径。
  // 旧实现用 indexOf 裸子串判定，'C:\\x\\motion-memory-bak-evil\\y' 也能过；且比较前不解析 ..，
  // 「插件目录/../..」会被当成「在插件目录内」。两处都改成 normAbs + 按路径段匹配。
  function nativeWriteAllowed(p) {
    const t = normAbs(String(p || ''))
    if (!t) return false
    if (isUnderPluginDir(t)) return true
    return /(^|\/)(motion-memory-tmp|motion-memory-bak)(\/|$)/.test(t)
  }
  // 原子写在模块作用域（见文件头 writeFileAtomicSync），mm-settings 也复用同一实现
  async function writeTextChannel(target, text, policy) {
    const disp = (target && typeof target === 'object' ? (target.displayPath || target.targetKey || '') : String(target || ''))
    if (isUnderMemoryRoot(disp)) {
      writeFileAtomicSync(disp, text)
      return
    }
    await fs.writeText(target, text, undefined, undefined, policy)
  }
  // 记忆文件落盘后通知界面层（mm-settings 订阅 → SSE 推页面 → 清对应页缓存）：
  // 对话跟踪/记忆工具/界面保存全部经 writeJson/writeJsonCAS 写盘，统一在此发事件
  function notifyDataChanged(path) {
    try {
      if (ctx && typeof ctx.emit === 'function') {
        ctx.emit('motion-memory/data-changed', { rel: relOf(path), path: String(path || '') })
      }
    } catch (e) {}
  }
  async function writeJson(path, obj, allowReadonly) {
    const releaseLocal = await acquireWriteLock(path)
    let releaseFile = null
    try {
      releaseFile = await acquireFileLock(await lockKeyOf(path))
      const existing = await readJson(path)
      // 只读溯源文件（阶段8）：事件/周期 readonly=true，除显式允许（周期总结标记 summarizedAt）外拒绝写
      if (existing && existing.readonly === true && !allowReadonly) {
        throw new Error('只读溯源文件，不允许修改：' + path)
      }
      const next = bumpVersion(existing, obj)
      const target = await fs.resolve(path)
      const policy = sessionPolicy()
      await writeTextChannel(target, JSON.stringify(next, null, 1), policy)
      notifyDataChanged(path)
      return path
    } finally {
      if (releaseFile) releaseFile()
      releaseLocal()
    }
  }
  // CAS 写：expectedVersion 与磁盘当前 version 不一致 → 冲突返回（不覆盖）
  // 返回 { ok:true, path } 或 { ok:false, conflict:true, latest, latestVersion, path }
  async function writeJsonCAS(path, obj, expectedVersion, allowReadonly) {
    const releaseLocal = await acquireWriteLock(path)
    let releaseFile = null
    try {
      releaseFile = await acquireFileLock(await lockKeyOf(path))
      const existing = await readJson(path)
      if (existing && existing.readonly === true && !allowReadonly) {
        return { ok: false, conflict: false, readonly: true, path }
      }
      const curVersion = (existing && typeof existing.version === 'number') ? existing.version : 0
      if (expectedVersion !== undefined && expectedVersion !== null && curVersion !== expectedVersion) {
        return { ok: false, conflict: true, latest: existing || null, latestVersion: curVersion, path }
      }
      const next = bumpVersion(existing, obj)
      const target = await fs.resolve(path)
      const policy = sessionPolicy()
      await writeTextChannel(target, JSON.stringify(next, null, 1), policy)
      notifyDataChanged(path)
      return { ok: true, path, version: next.version }
    } finally {
      if (releaseFile) releaseFile()
      releaseLocal()
    }
  }
  async function listFiles(dirPath, recursive) {
    const out = []
    try {
      const target = await fs.resolve(dirPath)
      const info = await fs.stat(target)
      if (!info || info.type !== 'directory') return out
      const entries = await fs.listDir(target)
      for (const e of entries) {
        const child = p(dirPath, e.name)
        if (isArtifactName(e.name)) continue
        if (e.type === 'directory') { if (recursive) out.push(...(await listFiles(child, true))) }
        else if (e.type === 'file') out.push({ path: child, name: e.name })
      }
    } catch (e) { /* 目录不存在视为空 */ }
    return out
  }
  // 插件自己的中间产物不算记忆文件：写锁（.mmlock）、原子写临时文件（.tmp-）、损坏隔离副本（.corrupt-）
  function isArtifactName(name) {
    const n = String(name || '')
    return n.endsWith('.mmlock') || n.indexOf('.tmp-') >= 0 || n.indexOf('.corrupt-') >= 0
  }
  async function tombstone(path, movedTo) { await writeJson(path, { tombstone: true, movedTo, at: nowIso() }) }
  function isTombstone(o) { return !!(o && o.tombstone) }
  function fileNameOf(path) { return String(path).split('/').pop() }

  // stateAt：结合 history 的 move 操作重建状态（依赖 relOf/p/root，保留在 core）
  function stateAt(obj, path, tMs) {
    const content = reconstructAt(obj, tMs, parseIso)
    let cur = path
    const hist = (obj.history || []).slice()
    for (let i = hist.length - 1; i >= 0; i--) {
      if (parseIso(hist[i].at) <= tMs) break
      if (hist[i].op === 'move' && hist[i].toPath === relOf(cur)) cur = p(root(), hist[i].fromPath)
    }
    return { content, path: cur }
  }

  // ── 智能体归属：谁创造的记忆归谁；管理员 memory-admin 产物对全体共享 ─────
  function ownerOf(obj) {
    if (!obj) return ''
    const c = obj.createdBy || obj.lastModifiedBy
    if (c && c.agent) return String(c.agent)
    const h = obj.history
    if (Array.isArray(h) && h.length) {
      for (const e of h) { if (e && e.agent) return String(e.agent) }
      for (const e of h) { if (e && e.session) return String(e.session) }
    }
    return ''
  }
  function currentOwner(meta) {
    return (meta && (meta.agent || meta.session)) ? String(meta.agent || meta.session) : ''
  }
  function isAdminAgent(meta) {
    return !!meta && String(meta.agent || '') === 'memory-admin'
  }
  // 归属过滤值：'' = 全量（管理员始终全量；queryOtherAgents=true 时普通智能体也全量）
  function scopeOwner(meta) {
    if (isAdminAgent(meta)) return ''
    const c = cfg()
    if (c && c.queryOtherAgents) return ''
    return currentOwner(meta)
  }
  // 查询归属范围（明确指定）：ownerKey 空 = 按开关的本智能体；preset:xxx = 指定智能体；all = 所有智能体
  function queryOwnerOf(meta, args) {
    const ow = String((args && args.ownerKey) || '').trim()
    if (!ow) return scopeOwner(meta)
    if (ow === 'all') return ''
    return ow
  }
  // ── 智能体身份键：优先用 agentPreset（同一 preset 的会话 = 同一智能体，共享记忆；
  //    子智能体/无 preset 的会话回退 session id 隔离）─────────────────────────
  // DSH 0.1.2+（27bf1039/5660f44）Session 移除 .events 全量数组，改 snapshotEvents()/
  // eventAt(seq) 读取——live 会话事件访问统一走这里，旧版 .events 数组保留兜底。
  // 权威语义（与 DSH agentPreset 投影一致，网页头部徽标同源）：
  //   header/首帧只是创建 init 值（GUI 常先以默认 cordis 建档、随后发 agent-preset/selected
  //   写入真实选择），选择事件必须优先于 init——否则新建会话归属被固定成 cordis。
  function lastPresetSelectedOf(s) {
    try {
      let list = null
      if (s && typeof s.snapshotEvents === 'function') list = s.snapshotEvents()
      else if (s && Array.isArray(s.events)) list = s.events
      if (!Array.isArray(list) || !list.length) return ''
      let sel = ''
      for (const e of list) {
        if (e && e.type === 'agent-preset/selected') {
          const v = (e.data && e.data.agentPreset) || e.agentPreset
          if (v) sel = String(v)   // 事件有序，保留最后一次选择
        }
      }
      return sel
    } catch (e) { return '' }
  }
  function sessionPresetOf(agentOrSession) {
    try {
      const s = (agentOrSession && agentOrSession.session) || agentOrSession
      // ① 选择事件优先（live 会话实时反映"创建后改预设"；0.1.2 起经 snapshotEvents）
      const sel = lastPresetSelectedOf(s)
      if (sel) return sel
      // ② header/meta init 值兜底（无选择事件时即创建预设）
      if (s && s.header && s.header.agentPreset) return String(s.header.agentPreset)
      if (s && s.meta && s.meta.agentPreset) return String(s.meta.agentPreset)
    } catch (e) {}
    return ''
  }
  function ownerKeyOf(agentOrSession) {
    const preset = sessionPresetOf(agentOrSession)
    return preset ? 'preset:' + preset : ''
  }
  // 异步版：权威语义 =「header 初始值」+「其后最后一次 agent-preset/selected 选择事件」
  // （与 DSH 0.1.2 agentPreset 投影一致，网页头部徽标同源）。创建后改预设的会话 header
  // 不可变仍是旧值、首帧记录也只是 init——选择事件必须优先于 init。
  // live 会话直接扫内存事件（零 IO，与投影折叠同一份数据）；非 live 会话用便宜的限帧扫描。
  async function sessionPresetOfAsync(sid) {
    // sid 归一化：DSH 会话 id / 日志目录名约定带 session- 前缀；
    // 会话记忆列表派生的 sid 可能不带前缀（文件名 slice 掉前缀），不归一化则日志路径查找全部落空
    if (sid && sid.indexOf('session-') !== 0) sid = 'session-' + sid
    // ① live 会话内存事件（零 IO）：取最后一个 agent-preset/selected（最新一次选择为准）
    try {
      const sessions = ctx.get('sessions')
      if (sessions && sid) {
        const s = sessions.get(sid)
        const sel = lastPresetSelectedOf(s)
        if (sel) return sel
      }
    } catch (e) {}
    // ② header 快路径（init 值）：DSH sessions 服务内存对象，不含文件 IO
    try {
      const sessions = ctx.get('sessions')
      if (sessions && sid) {
        const s = sessions.get(sid)
        if (s) {
          if (s.header && s.header.agentPreset) return String(s.header.agentPreset)
          if (s.meta && s.meta.agentPreset) return String(s.meta.agentPreset)
        }
      }
    } catch (e) {}
    // ③ 日志选择事件扫描（非 live 会话；限前 30 帧，实测改预设事件都在第 2~3 帧）。
    // 必须先于首帧 init 记录——旧版顺序（先首帧后扫描）导致选择事件被 init 值遮蔽，是"固定显示旧预设"的根因
    try {
      const events = await (_readerFirstFrames ? _readerFirstFrames(sid, 30) : [])
      if (Array.isArray(events) && events.length) {
        let sel = ''
        for (const e of events) {
          if (e && e.type === 'agent-preset/selected') {
            const v = (e.data && e.data.agentPreset) || e.agentPreset
            if (v) sel = String(v)   // 取最后一个
          }
        }
        if (sel) return sel
      }
    } catch (e) {}
    // ④ 日志首帧 session 事件（init 值；DSH 0.1.2+ 日志格式，非 live 会话的 header 记录）
    try {
      const first = await (_readerFirstFrames ? _readerFirstFrames(sid, 1) : [])
      if (Array.isArray(first)) {
        for (const e of first) {
          if (e && e.type === 'session' && e.agentPreset) return String(e.agentPreset)
        }
      }
    } catch (e) {}
    return ''
  }
  // 异步版 ownerKey：结果缓存（会话内 preset 固定，sid → ownerKey 直接复用，
  // 避免会话记忆页每次刷新对全部会话重复解析）
  async function ownerKeyOfAsync(sid) {
    if (!sid) return ''
    const cached = state.ownerKeyCache && state.ownerKeyCache.get(sid)
    if (cached) return cached
    const preset = await sessionPresetOfAsync(sid)
    const ownerKey = preset ? 'preset:' + preset : ''
    state.ownerKeyCache = state.ownerKeyCache || new Map()
    if (state.ownerKeyCache.size > 500) state.ownerKeyCache.clear()
    state.ownerKeyCache.set(sid, ownerKey)
    return ownerKey
  }
  // ── 依赖注入槽（由 apply 组装时注入：session-log 工厂的限帧读取、mem-files 工厂的 MemFiles）──
  let _readerFirstFrames = null
  let _MemFiles = null
  function setReaderFirstFrames(fn) { _readerFirstFrames = fn }
  function setMemFiles(mf) { _MemFiles = mf }
  // 旧记忆归属归并（一次性）：把 owner 为 session-xxx 的历史记忆迁移到当前 preset 名下，
  // 使同一智能体（preset）的新会话能看到上一个会话创建的记忆
  let legacyMerged = false
  async function mergeLegacyOwners(ownerKey) {
    if (legacyMerged || !ownerKey || ownerKey.indexOf('preset:') !== 0) return
    legacyMerged = true
    try {
      const seen = new Set()
      const walk = async (dir, recursive) => {
        for (const f of await listFiles(dir, recursive)) {
          if (seen.has(f.path)) continue
          seen.add(f.path)
          const o = await readJson(f.path)
          if (!o || isTombstone(o)) continue
          const ow = ownerOf(o)
          if (!ow || ow.indexOf('session-') !== 0) continue
          // 旧记忆 createdBy.agent 可能为空、owner 由 history 回退而来：直接归并到当前 preset
          o.createdBy = o.createdBy || {}
          o.createdBy.agent = ownerKey
          o.history = o.history || []
          o.history.push(histEntry('move', { agent: ownerKey, note: '归属归并：' + ow + ' → ' + ownerKey }))
          o.updatedAt = nowIso()
          await writeJson(f.path, o)
          console.log('[motion-memory] 归属归并 ' + f.path + '：' + ow + ' → ' + ownerKey)
        }
      }
      await walk(importantDir(), false)
      await walk(archiveBaseDir(), true)
      // 事件/周期只读（阶段8）：归属归并只处理重要/补充词条，不碰事件与周期溯源文件
      // await walk(dailyBaseDir(), true)
    } catch (e) { console.error('motion-memory: 归属归并失败 ' + (e && e.message)); legacyMerged = false }
  }

  // ── 查找（owner 归属过滤：'' 表示全量；普通查询只返回 自己 + memory-admin 共享）──
  async function scanDir(dir, recursive, owner) {
    const out = []
    for (const f of await listFiles(dir, recursive)) {
      const o = await readJson(f.path)
      if (o && !isTombstone(o)) {
        if (owner) { const ow = ownerOf(o); if (ow && ow !== owner && ow !== 'memory-admin') continue }
        out.push({ obj: o, path: f.path, name: f.name })
      }
    }
    return out
  }
  async function findInDir(dir, title, recursive, owner) {
    for (const e of await scanDir(dir, recursive, owner)) { if (e.obj.title === title) return e }
    return undefined
  }
  async function findImportant(title, owner) {
    // 拼接路径直读（重要目录文件名 = 标题净化）：O(1) 精确查询，避免全目录扫描
    try {
      const name = sanitizeFile(title) + '.json'
      const path = p(importantDir(), name)
      const o = await readJson(path)
      if (o && !isTombstone(o) && o.title === title) {
        if (owner) { const ow = ownerOf(o); if (ow && ow !== owner && ow !== 'memory-admin') return undefined }
        return { obj: o, path, name }
      }
    } catch (e) {}
    // 兜底：uniquePath 冲突命名（title-2.json）或历史遗留 → 扫描匹配
    return findInDir(importantDir(), title, false, owner)
  }
  async function findArchive(title, owner) { return findInDir(archiveBaseDir(), title, true, owner) }
  async function findKeyword(title, owner) {
    const a = await findImportant(title, owner)
    if (a) return { ...a, zone: 'important' }
    const b = await findArchive(title, owner)
    if (b) return { ...b, zone: 'archive' }
    return undefined
  }
  // 近似标题候选（写入分流）：标题包含关系 / 共享词（中文分词：标点与"的"切分）
  // 返回 [{ title, shared }] 按关联强度降序；minShared 控制候选宽度（提示用 1，自动关联用 2）
  function titleWords(s) {
    return String(s || '').split(/[\s，。、；：,.;:的]+/).map(w => w.trim()).filter(w => w.length >= 2)
  }
  async function findSimilarTitles(title, owner, minShared) {
    const out = []
    const t = String(title || '').trim()
    const min = Math.max(1, Number(minShared) || 1)
    if (!t) return out
    const tw = titleWords(t)
    for (const e of await scanDir(importantDir(), false, owner)) {
      const cand = String(e.obj.title || '')
      if (!cand || cand === t) continue
      let shared = 0
      if (t.length >= 4 && (cand.indexOf(t) >= 0 || t.indexOf(cand) >= 0)) {
        shared = Math.max(shared, 3)  // 包含关系 = 强关联
      }
      const cw = titleWords(cand)
      let inter = 0
      for (const w of tw) if (cw.includes(w)) inter++
      shared = Math.max(shared, inter)
      if (shared >= min) out.push({ title: cand, shared })
    }
    out.sort((a, b) => b.shared - a.shared)
    return out.slice(0, 5)
  }
  async function searchTitles(dir, keyword, recursive, owner) {
    const kw = String(keyword || '')
    const hits = []
    for (const e of await scanDir(dir, recursive, owner)) {
      if (!kw || (e.obj.title || '').includes(kw) || (e.obj.content || '').includes(kw)) hits.push(e.obj.title)
    }
    return hits
  }
  function lastOpTime(o) {
    const h = (o.history || [])
    return h.length ? parseIso(h[h.length - 1].at) : (parseIso(o.updatedAt) || parseIso(o.createdAt))
  }
  function lastOp(o) {
    const h = (o.history || [])
    return h.length ? h[h.length - 1] : null
  }
  function isoStr(t) { return new Date(t).toISOString() }
  async function uniquePath(dir, filename) {
    const names = new Set((await listFiles(dir, false)).map(f => f.name))
    if (!names.has(filename)) return p(dir, filename)
    for (let i = 2; i < 100; i++) { const cand = filename.replace(/\.json$/, '') + '-' + i + '.json'; if (!names.has(cand)) return p(dir, cand) }
    return p(dir, 'x-' + uid() + '.json')
  }
  function pageSlice(list, page, pageSize) {
    const pg = Math.max(1, page || 1)
    const size = Math.min(100, Math.max(1, pageSize || 20))
    return { items: list.slice((pg - 1) * size, pg * size), page: pg, pageSize: size, total: list.length }
  }

  // ── 配置 ───────────────────────────────────────────────────────────────
  function defaultConfig(ws) {
    return {
      enabled: true, inject: true, injectLimitBytes: 4096,
      root: globalDefaultRoot(),
      recordModel: { provider: '', model: '' },
        recentOverviewN: 3, cascadeDepth: 3, activeMaxRefs: 50, eventScanMonths: 3,
      // 总结摘要字数（k token，默认 2）：统一控制 ①works 记录链总量预算 ②B-2 注入【本会话现有工作信息】软限制；
      // 换算走 estimateTokens+langTokens（中文约 1.5 字/token）。旧 activeWorksTokens 值迁移到此。
      summaryCharsK: 2,
      // 自动检查更新（默认开）：启动后 8 秒 + 每 12 小时自动检查一次（git/版本号/清单对比）；
      // 关 = 仅手动点"检查更新"。检查是只读的，不会自动下载覆盖。
      autoUpdateCheck: true,
      queryHistoryN: 0, updateHistoryN: 0, historyPageSize: 20,
      rootUserSet: false,
        // 检索回看天数（天）：周期记忆（近 N 天）进入关键词检索与语义索引的时间窗；强度衰减走 decay 半衰期模型
        decayDays: 30,
        // 挂回/晋升是否记录 reattach / restore 强度事件（提升系数由 decay.reattachBoost / restoreBoost 决定）
        activeUsageScore: { enabled: false },
        // 记忆强度/衰减模型（跨会话记忆 v7）：半衰期 S + 保持率 R = 0.5^(闲置天数/S)
        decay: {
          s0: 7, sMax: 180, alpha: 0.3, beta: 2, correctPenalty: 0,
          restoreFloor: 14, restoreBoost: 1.2, reattachBoost: 1.1, cooldownDays: 7,
          s0ByKind: { keyword: 14, event: 7, period: 7, works: 5, 'no-model': 3 },
        },
        // 倒序归档策略：容量 + 闲置双门槛，按保持率 R 升序淘汰（同 R 按更旧优先）
        archivePolicy: {
          enabled: true, maxItems: 200, idleDays: 30, keepRatio: 0.25, batchMax: 20,
        },
        // 外部会话与记忆文档（v11）：wb=WorkBuddy、qw=千问办公；wb_memory / qw_memory 为两平台的随手记/长期记忆文档
        // 空 = 自动发现默认路径；paths 为附加文档路径（文件或目录）
        chat: {
          wb: { root: '' },
          qw: { root: '', profile: '' },
          wbMemory: { paths: [] },
          qwMemory: { paths: [] },
        },
      // 活跃变更注入通知：默认开；agent 可 memory_notify 按会话关闭
      activeNotify: true, readTrimChars: 500,
      // 无模型降级：无模型时是否允许规则提取生成会话工作摘要（默认关；开启后摘要落盘无模型记忆整理区）
      activeNoModelSummarize: false,
      // 智能体归属：默认只查本智能体（创建者）的记忆；true = 扩大到查询其他智能体记忆（管理员始终全量）
      queryOtherAgents: false,
      // 用户画像/用户要求注入（批次 B，默认开）：全局用户级文件随首轮总览注入，
      // 让不同智能体快速了解用户习惯/要求；关 = 不注入（仍可 memory_add 读写与页面编辑）
      injectUserProfile: true,
      // 每轮注入轮次号（P0 上下文版，默认开）：每个新轮次第一步给模型一行「运动记忆·轮次 #N」，
      // 让 memory_turn_mark(turns="N") 有可指称的编号。DSH 原生上下文不带轮次号；
      // 不注入的话模型无法指定「哪一轮该丢」。关掉不影响压缩产物里的轮次标记（compress.turnMarks 是另一套）。
      injectTurnMark: true,
      injectUserReqs: true,
      // 记忆管理员（阶段1+）：指定模型后启用，空 = 全部关闭
      admin: {
        enabled: false,
        model: { provider: '', model: '' },
        contextTokens: 128000,
        summaryPercent: 50,
        langTokens: [
          { kind: 'cn', lang: '中文', per: 1.5 },
          { kind: 'en', lang: 'english', per: 1 },
          { kind: 'ja', lang: '日文', per: 1.5 },
          { kind: 'ko', lang: '韩文', per: 1.5 },
          { kind: 'other', lang: '其他', per: 1 },
        ],
        concurrency: 0,
        singleFileTokens: 2048,
        recallDepth: 1,
        outputTokens: 0,
        extraJson: null,
        dailyBudget: 0,
      },
      // LLM 写入消歧判定（P0-2）：memory_add 有近似候选时让模型判断"同一实体/不同实体/不确定"
      // （默认关省 token；模型失败自动回退机械查重规则）
      dedupJudge: {
        enabled: false,
        model: { provider: '', model: '' },
        topCandidates: 3,
      },
      // 语义检索（P0-1）：本地 embedding（ollama / lmstudio）向量索引 + 关键词多路召回融合
      // （默认关；provider 不可用或 embed 失败自动回退纯关键词检索）
      semanticSearch: {
        enabled: false,
        provider: '',        // 'ollama' | 'lmstudio' | ''
        model: '',           // 如 ollama:bge-m3 / nomic-embed-text；lmstudio:模型名
        topK: 8,             // 语义召回条数
        threshold: 0.35,     // 余弦相似度阈值（低于不召回）
        weight: 0.5,         // 语义分在融合排序中的权重（0-1）
        indexEvents: false,  // 事件记忆是否索引（默认不索引控制体积）
      },
      // 会话压缩（设置页「会话压缩」写的就是这一段）。必须在这里给默认值：
      // 否则「UI 补默认 → 显示已启用」与「运行时读到 undefined → 视为未启用」两边不一致。
      // 与 mm-compress/index.js 的 COMPRESS_DEFAULTS 逐字同步（改动要两边一起改）。
      compress: {
        enabled: true,
        backend: 'native',
        autoTrigger: '0.8',
        manualCommand: true,
        budget: 15000,
        hintTokens: 1200,
        turnMarks: true,
        turnMarksTime: false,
        onLimit: 'ask',
        mode: 'dynamic',
        retainTokens: 0,
        fullCap: 5,
        window: 0,
        subagentTokens: 150,
        subPoolTokens: 1500,
        includeSubagents: true,
        subagentSkipDone: false,
        allowModelCompress: false,
        // 上下文压缩授权（v0.7）：provider/model 粒度；deepseek-account provider 下的模型隐式授权，不写入此数组。
        // 授权只能在设置页加入列表（模型选择即授权），压缩规则/提醒都不决定授权。
        authorizedModels: [],
        // 上下文压缩规则（v0.7）：按百分比降序、1..99、同百分比唯一；action 仅 auto/remind。
        // 100% 非模型兜底是隐式行为，不进列表；旧 autoTrigger 仅保留兼容，不再作为规则依据。
        rules: [
          { percent: 80, action: 'auto' },
          { percent: 60, action: 'remind' },
          { percent: 40, action: 'remind' },
        ],
      },
          // 轮次工具使用情况（v0.5.4）：模型查轮次时，按适配插件注册的「功能 key」
          // 追加一段「本轮工具使用情况」——由插件自己把调用重新解读成一句人话。
          // 不传 keys 时只出内置默认行（本轮调了几次什么工具），不调任何插件。
          toolUsage: {
            enabled: true,
            baseMs: 300,            // 单项固定开销：handler 起一次就是这么多，与命中条数无关
            expectedMs: 20,         // 每多一条命中的增量（旧值 300ms 是「一次完整处理」的量级，实测会放大到 130s）
            totalBudgetMs: 5000,    // 查询级总预算：到点先出已完成的，其余标未完成
            perKeyChars: 400,       // 单个功能输出上限（字）
            totalChars: 1200,       // 整段输出上限（字）
            nativeTools: [],        // 原生工具表；留空用 usage-attrib 内置默认（Linux 等环境可覆盖）
          },
          // 模型档案（设置页「④ 模型档案」）：首行 default 负责全部未匹配模型
          profiles: [{ id: 'default', type: '默认配置', models: [] }],
      // 设置页「不再询问」记忆（确认浮层勾选后写入）
      confirmPrefs: {},
    }
  }
  function cfg() { return state.config || defaultConfig(baseWs()) }
  // admin 子配置读取（C 档：admin 域拆出后归 core——纯配置读取，供各域工厂与主文件共用）
  function adminCfg() {
    const c = cfg()
    if (!c.admin) c.admin = {}
    return c.admin
  }

  // ── 插件目录（供 isUnderPluginDir 前向引用；非 git 安装也适用）──────────
  // 定位策略（v0.4.3 修复）：
  //   ① import.meta.url / __filename 指向本模块（core.mjs 或 motion-memory.js）。
  //      单文件版：import.meta.url 即 motion-memory.js，取其所在目录；
  //      模块化版：本文件位于 <插件根>/motion-memory-modules/core.mjs，上溯两级即插件根。
  //   ② 若 import.meta.url 不可用（DSH 新加载机制可能改写）→ 从配置推导：
  //      DSH_HOME/profiles/<profile>/plugins/motion-memory-dist（或 -modules 同级）。
  //   ③ 均失败返回 ''，由调用方安全兜底（拒绝更新而非写错目录）。
  function pluginGitDir() {
    try {
      const base = pluginDir()
      if (!base) return ''
      let cur = base
      for (let i = 0; i < 8; i++) {
        if (existsSync(cur + '/.git')) return cur.replace(/\/+$/, '')
        const last = cur.lastIndexOf('/')
        if (last <= 0) break
        cur = cur.slice(0, last)
      }
    } catch (e) {}
    return ''
  }
  // 插件所在目录（motion-memory.js 的上级目录；非 git 安装也适用；统一 / 分隔）
  function pluginDir() {
    try {
      // ① import.meta.url / __filename 定位
      let p = ''
      try { p = (typeof import.meta !== 'undefined' && import.meta.url) ? import.meta.url : '' } catch (e) {}
      if (!p && typeof __filename !== 'undefined') p = __filename
      if (p) {
        if (p.startsWith('file://')) p = decodeURIComponent(p.slice(7))
        p = String(p).replace(/\\/g, '/').replace(/^\/+/, '')
        // 模块化版：<插件根>/motion-memory-modules/core.mjs → 插件根 = 上溯两级
        const mIdx = p.toLowerCase().indexOf('/motion-memory-modules/')
        if (mIdx >= 0) return p.slice(0, mIdx).replace(/\/+$/, '')
        // 单文件版：import.meta.url 含 motion-memory.js → 其所在目录
        const idx = p.toLowerCase().indexOf('motion-memory.js')
        if (idx >= 0) return p.slice(0, idx).replace(/\/+$/, '')
      }
      // ② fallback：从配置路径推导插件目录（DSH 新加载机制改写 import.meta.url 时的兜底）
      const home = dshHome()
      const profile = dshProfile()
      if (home) {
        const candidates = [
          p(home, 'profiles', profile, 'plugins', 'motion-memory-dist'),
          p(home, 'profiles', profile, 'plugins', 'motion-memory'),
          p(home, 'profiles', profile, 'plugins'),
        ]
        for (const c of candidates) {
          try {
            if (existsSync(p(c, 'motion-memory.js')) || existsSync(p(c, 'motion-memory-modules'))) return normWs(c)
          } catch (e) {}
        }
      }
    } catch (e) {}
    return ''
  }

  // ── preset 显示名映射（id → DSH 用户显示名，跨智能体查询用）──────────
  // 来源：DSH agentPresets 服务 list()（含内置 cordis/standard 与用户自定义 preset）；
  // 拿不到服务/列表时降级为只显示 ownerKey（id）。
  let _presetNameCache = null
  async function presetDisplayName(id) {
    const cid = String(id || '').trim()
    if (!cid) return ''
    if (!_presetNameCache) {
      _presetNameCache = new Map()
      try {
        const ap = ctx.get('agentPresets')
        if (ap && typeof ap.list === 'function') {
          const list = await ap.list()
          for (const p of list || []) {
            if (p && p.id) _presetNameCache.set(String(p.id), p.name || '')
          }
        }
      } catch (e) {}
    }
    return _presetNameCache.get(cid) || ''
  }
  // ownerKey → 可读标签：preset:xxx → "preset:xxx（显示名）"，非 preset 原样返回
  async function presetOwnerLabel(ownerKey) {
    const k = String(ownerKey || '')
    if (k.indexOf('preset:') === 0) {
      const name = await presetDisplayName(k.slice(7))
      return name ? k + '（' + name + '）' : k
    }
    return k
  }

  // ── 返回共享对象 ───────────────────────────────────────────────────────
  return {
    ctx, fs, tools, sandboxPolicy, llm, state,
    // 纯函数共享层（time-utils / memory-objects 直通，供各域工厂解构）
    nowIso, parseIso, uid, isEventRel, stamp, histEntry, sanitizeFile,
    // paths
    normWs, baseWs, defaultRootFrom, p, relOf, root, dshHome, dshProfile,
    configPath, readConfigFile, writeConfigFile, legacyConfigPaths, readJsonFileNative,
    parseRemoteJson, memoryFileCount, globalDefaultRoot,
    necessaryDir, importantDir, archiveBaseDir, archiveDirFor, dailyBaseDir, activeDir,
    periodBaseDir,
    noModelDir, isolationDir, quarantineDir, queryLogPath,
    // 会话工作区
    setSessionCwd, sessionCwdOf, cwdOf, sessionPolicy,
    // fs helpers
    acquireWriteLock, readJson, bumpVersion, isUnderMemoryRoot, isUnderPluginDir,
    nativeWriteAllowed, writeTextChannel, writeJson, writeJsonCAS, listFiles,
    tombstone, isTombstone, fileNameOf, stateAt,
    // 归属
    ownerOf, currentOwner, isAdminAgent, scopeOwner, queryOwnerOf,
    sessionPresetOf, ownerKeyOf, sessionPresetOfAsync, ownerKeyOfAsync, mergeLegacyOwners,
    // preset 显示名（跨智能体查询）
    presetDisplayName, presetOwnerLabel,
    // 查找
    scanDir, findInDir, findImportant, findArchive, findKeyword, titleWords,
    findSimilarTitles, searchTitles, lastOpTime, lastOp, isoStr, uniquePath, pageSlice,
    // 配置
    defaultConfig, cfg, adminCfg, pluginGitDir, pluginDir,
    // 依赖注入（由 apply 组装时调用）
    setReaderFirstFrames, setMemFiles,
  }
}
