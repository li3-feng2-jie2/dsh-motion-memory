/**
 * motion-memory 轮次工具「归属」模块（usage-attrib）
 *
 * 职责：把一轮里的 tool/call 分成三类，并格式化成概况行 / 明细行。
 *
 *   有归属  —— 工具名在注册表里（插件注册了功能 key），交给插件解读；这里只统计次数
 *   原生    —— DSH 自带工具（read / pwsh / edit …），没有插件可注册，记忆插件代劳
 *   未认领  —— 以上都不是：插件没适配，或适配插件被移除（MCP + 伴生插件场景）
 *
 * 纯函数：不做 IO、不读日志、不调插件。
 */

/**
 * DSH 原生工具默认表。
 * 按环境会变（Linux 上没有 pwsh、可能有 zsh），所以允许配置覆盖：`toolUsage.nativeTools`。
 *
 * 子代理两件套也在里面（已用 ci 在 harness 源码里核过）：
 *   `subagent`     → packages/subagent/tool-subagent（拉起子代理）
 *   `send_message` → packages/subagent/tool-subagent-control（唤回已 settle 的子代理）
 * 这两个 turn-digest 本来就在解析（spawn 队列 + targetOf → 子代理名录 S1..Sn），
 * 所以它们属于「记忆插件已经代劳」的原生工具，不该落进未认领。
 */
export const DEFAULT_NATIVE_TOOLS = [
  'read', 'write', 'edit', 'grep', 'glob', 'list', 'ls',
  'pwsh', 'bash', 'shell',
  'todo_write', 'todo',
  'skill', 'ask_user_question',
  'web_search', 'web_fetch',
  'subagent', 'send_message', 'job_output',
]

/** `mcp__<server>__<raw>` → { server, raw }；不是 MCP 命名返回 null。
 *  server 用**懒惰**匹配：`mcp__ci__read` 必须是 server=ci / raw=read，
 *  贪婪版会把 server 吃成 `ci__read` 再回溯到最后一个 `__`，多层命名就解析错。 */
export function parseMcpName(name) {
  const m = /^mcp__([A-Za-z0-9_-]+?)__(.+)$/.exec(String(name || ''))
  return m ? { server: m[1], raw: m[2] } : null
}

/**
 * 建「工具名 → 功能 key 集合」的反查表。
 *
 * **全字匹配**：插件登记什么名字，就只匹配什么名字。`mcp__ci__read` 与 `ci_read` 是两个不同的工具，
 * 插件要用哪个就在注册项里写哪个——记忆插件不做前缀猜测（猜错会和原生 `read` 撞车）。
 *
 * @param list - turnUsage.list() 的结果（[{key, tools:[name]}...]）
 * @returns {Map<string, Set<string>>}
 */
export function buildRegistryIndex(list) {
  const byTool = new Map()
  for (const item of (Array.isArray(list) ? list : [])) {
    const key = String((item && item.key) || '')
    if (!key) continue
    for (const t of (item.tools || [])) {
      const name = String((t && t.name) || t || '')
      if (!name) continue
      let set = byTool.get(name)
      if (!set) { set = new Set(); byTool.set(name, set) }
      set.add(key)
    }
  }
  return byTool
}

/** 反查一个工具属于哪些 key（全字匹配） */
export function keysOfTool(name, registry) {
  if (!registry) return null
  const hit = registry.get(String(name || ''))
  return hit && hit.size ? hit : null
}

/**
 * 分成四类：插件注册工具 / MCP 工具 / 原生工具 / 未认领。
 *
 * MCP 单独一类，因为它的**适配方式不同**：插件注册工具就在当前进程里，注册项直接生效；
 * MCP 工具跑在别的进程，只能靠伴生插件按**全字**名字代注册。分开计数，模型才能看出
 * 「这块有谁在管、那块没人管」。
 *
 * 匹配一律全字：`mcp__ci__read` 就是 `mcp__ci__read`，不折成 `ci_read` 也不折成 `read`。
 *
 * @param calls - turn index 里该轮的 rec.calls（[{name, a, step}...]）
 * @param opts - { registry, nativeTools }
 * @returns {{total:number, plugins:Array, mcp:Array, native:object, unclaimed:object}}
 *   plugins: [{ key, total, items }] · mcp: [{ server, total, items }]
 *   分组项 items: [{tool, count}]
 */
export function classify(calls, opts) {
  const o = opts || {}
  const registry = o.registry || null
  const nativeList = Array.isArray(o.nativeTools) && o.nativeTools.length ? o.nativeTools : DEFAULT_NATIVE_TOOLS
  const nativeSet = new Set(nativeList)

  const plugins = new Map()
  const mcpServers = new Map()
  const nativeItems = new Map()
  const unclaimedItems = new Map()
  let total = 0
  let nativeTotal = 0
  let unclaimedTotal = 0

  const bump = (map, name) => map.set(name, (map.get(name) || 0) + 1)

  for (const c of (calls || [])) {
    const name = String((c && c.name) || '')
    if (!name) continue
    total++
    // ① 插件注册的工具（全字匹配）
    const keys = keysOfTool(name, registry)
    if (keys) {
      for (const k of keys) {
        let g = plugins.get(k)
        if (!g) { g = { key: k, total: 0, items: new Map() }; plugins.set(k, g) }
        g.total++
        bump(g.items, name)
      }
      continue
    }
    // ② MCP 工具（跨进程，按 server 聚合；名字里的 server 段是 mcp-client 的命名契约，可直接用）
    const mc = parseMcpName(name)
    if (mc) {
      let g = mcpServers.get(mc.server)
      if (!g) { g = { server: mc.server, total: 0, items: new Map() }; mcpServers.set(mc.server, g) }
      g.total++
      bump(g.items, mc.raw)
      continue
    }
    // ③ DSH 原生工具
    if (nativeSet.has(name)) {
      nativeTotal++
      bump(nativeItems, name)
      continue
    }
    // ④ 没人管
    unclaimedTotal++
    bump(unclaimedItems, name)
  }

  const toItems = (map) => [...map.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([tool, count]) => ({ tool, count }))

  return {
    total,
    plugins: [...plugins.values()].map(g => ({ key: g.key, total: g.total, items: toItems(g.items) })),
    mcp: [...mcpServers.values()].map(g => ({ server: g.server, total: g.total, items: toItems(g.items) })),
    native: { total: nativeTotal, items: toItems(nativeItems) },
    unclaimed: { total: unclaimedTotal, items: toItems(unclaimedItems) },
  }
}

/** 展示名：MCP 工具去掉 `mcp__` 前缀，其余原样（全字匹配，不做折叠） */
function shortName(name) {
  return String(name || '')
}

function joinItems(items, maxItems) {
  const cap = Math.max(1, maxItems || 6)
  const shown = items.slice(0, cap).map(it => shortName(it.tool) + '×' + it.count).join('、')
  const more = items.length > cap ? ' 等 ' + items.length + ' 个工具' : ''
  return shown + more
}

/**
 * 概况行（每类一行）。
 * @param classified - classify 的结果
 * @param opts - { maxItems }
 * @returns {string[]} 形如 `  · 归属 ci 18 次：ci_read×9、ci_grep×9`
 */
export function formatGroups(classified, opts) {
  const o = opts || {}
  const lines = []
  if (!classified || !classified.total) return lines
  const sorted = (classified.plugins || []).slice().sort((a, b) => b.total - a.total)
  for (const g of sorted) {
    if (!g.total) continue
    lines.push('  · 归属 ' + g.key + ' ' + g.total + ' 次：' + joinItems(g.items, o.maxItems))
  }
  const servers = (classified.mcp || []).slice().sort((a, b) => b.total - a.total)
  for (const g of servers) {
    if (!g.total) continue
    lines.push('  · MCP ' + g.server + ' ' + g.total + ' 次：' + joinItems(g.items, o.maxItems))
  }
  if (classified.native && classified.native.total) {
    lines.push('  · 原生 ' + classified.native.total + ' 次：' + joinItems(classified.native.items, o.maxItems))
  }
  if (classified.unclaimed && classified.unclaimed.total) {
    lines.push('  · 未认领 ' + classified.unclaimed.total + ' 次：' + joinItems(classified.unclaimed.items, o.maxItems))
  }
  return lines
}

// ── 查询记录（记忆插件自身）──────────────────────────────────────────────

const QUERY_CMDS = new Set(['status', 'recent', 'history', 'recall_past', 'restore', 'enhance', 'period_status'])

/**
 * 从该轮的 memory_* 调用里提取「查了什么」。
 *
 * 只统计**查询类**（`memory_query` / `memory` 的 status|recent|history|recall_past|restore），
 * `memory_add` 是写入不算查询。数据源用 tool/call 的参数而不是查询日志文件——
 * 轮次粒度上参数比日志更准（日志没有轮次字段）。
 *
 * @param calls - 该轮的 rec.calls
 * @returns 一行正文（不含前缀）；没有查询返回空串
 */
export function formatQueryLine(calls) {
  const cut = (s, n) => {
    const t = String(s || '').replace(/\s+/g, ' ').trim()
    return t.length > n ? t.slice(0, n - 1) + '…' : t
  }
  // openTurn 的值常是 `session-xxxx@18`，只留 `@18` 那段
  const shortTurn = (s) => {
    const str = String(s || '')
    const i = str.lastIndexOf('@')
    return i >= 0 ? cut(str.slice(i), 24) : cut(str, 24)
  }
  const count = new Map()
  const bump = (label) => count.set(label, (count.get(label) || 0) + 1)
  for (const c of (calls || [])) {
    const name = String((c && c.name) || '')
    if (name !== 'memory_query' && name !== 'memory') continue
    const a = c.a || null
    if (!a) { bump('查询'); continue }
    if (a.openTurn) bump('openTurn ' + shortTurn(a.openTurn))
    else if (a.open) bump('open"' + cut(a.open, 20) + '"')
    else if (a.keyword) bump('keyword"' + cut(a.keyword, 20) + '"')
    else if (a.recent) bump('recent ' + Number(a.recent))
    else if (a.restore) bump('restore ' + cut(a.restore, 20))
    else if (a.history) bump('history ' + cut(a.history, 20))
    else if (a.cmd && QUERY_CMDS.has(String(a.cmd))) bump(String(a.cmd))
    else if (a.cmd) continue            // memory 的写入类子命令（add/config…）不算查询
    else bump('查询')
  }
  if (!count.size) return ''
  return [...count.entries()].map(([k, v]) => k + ' ×' + v).join('、')
}

// ── 明细（keys=detail）────────────────────────────────────────────────────
// 只列**指令**，不读 tool/result：模型查轮次是为了知道过去发生了什么，
// 结果在当下已经是既成状态（文件、工作树、构建产物），附历史输出只增噪音。
//
// 有归属的工具**不在这里出现**——它们由插件自己解读（keys=ci.symbols 等）；
// 明细只服务没人解读的那部分：原生工具 + 未认领工具。

const clip = (s, n) => {
  const t = String(s === undefined || s === null ? '' : s).replace(/\s+/g, ' ').trim()
  const cap = Math.max(8, Number(n) || 48)
  return t.length > cap ? t.slice(0, cap - 1) + '…' : t
}

/** 只留末段：`D:\a\b\c.ts` → `c.ts`（一条明细里塞完整路径会撑爆行宽） */
const tailSeg = (p) => {
  const s = String(p || '').replace(/\\/g, '/')
  const i = s.lastIndexOf('/')
  return i >= 0 ? s.slice(i + 1) : s
}

/** 行范围：offset/limit 都可能缺省（缺省＝全文） */
function rangeOf(a) {
  const offset = Number(a && a.offset) || 0
  const limit = Number(a && a.limit) || 0
  if (offset && limit) return 'L' + offset + '-' + (offset + limit - 1)
  if (offset) return 'L' + offset + '+'
  if (limit) return 'L1-' + limit
  return ''
}

/** 往记录里加文件：`read` 收行范围，`edit`/`write` 只计数。
 *  同时认 DSH 原生的 `file_path`/`paths` 与 MCP 侧常见的 `file`/`files`。 */
function addFile(rec, a, withRange) {
  if (!a) return
  const files = []
  for (const k of ['file_path', 'file', 'path']) {
    if (typeof a[k] === 'string') files.push(a[k])
  }
  for (const k of ['paths', 'files']) {
    const v = a[k]
    if (v && Array.isArray(v.v)) files.push(...v.v)
    else if (typeof v === 'string') files.push(v)
  }
  for (const f of files) {
    if (!f) continue
    const key = tailSeg(f)
    let e = rec.files.get(key)
    if (!e) { e = { name: key, n: 0, ranges: [] }; rec.files.set(key, e) }
    e.n++
    const r = withRange ? rangeOf(a) : ''
    if (r && !e.ranges.includes(r)) e.ranges.push(r)
  }
}

/** 往记录里加一条文字（命令 / 关键词），去重并限长 */
function addText(rec, text) {
  const t = clip(text, 40)
  if (!t) return
  if (!rec.texts.includes(t)) rec.texts.push(t)
}

/** 参数里这些键装的是「内容」不是「目标」，取值时跳过——否则明细里会出现一大段源码 */
const CONTENT_KEYS = new Set([
  'content', 'text', 'body', 'old', 'new', 'old_string', 'new_string',
  'patch', 'diff', 'reason', 'justification', 'description',
])

/** 路径类取值只留末段；URL 与其他字符串原样（未认领工具常把整条绝对路径塞进来） */
function shortTarget(s) {
  const t = String(s || '')
  if (!t || t.length < 24) return t
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) return t      // http:// https:// file:// 等
  if (!/[\\/]/.test(t)) return t
  return tailSeg(t)
}

/** 未认领 / MCP 工具的通用取值：先按「最像目标」的键找，找不到跳过内容型键 */
function genericItem(a) {
  if (!a) return ''
  const prefer = [
    'file', 'files', 'file_path', 'path', 'paths', 'position', 'workspace',
    'url', 'uri', 'query', 'q', 'pattern', 'symbol', 'name', 'title', 'objective', 'command',
  ]
  for (const k of prefer) {
    const v = a[k]
    if (typeof v === 'string' && v) return shortTarget(v)
    if (v && Array.isArray(v.v) && v.v.length) return shortTarget(v.v[0])   // 数组型：取第一项
  }
  for (const k of Object.keys(a)) {
    if (CONTENT_KEYS.has(k)) continue
    if (typeof a[k] === 'string' && a[k]) return shortTarget(a[k])
  }
  if (a.todos && typeof a.todos === 'object') {
    const n = Number(a.todos.n) || (Array.isArray(a.todos.v) ? a.todos.v.length : 0)
    if (n) return n + ' 项待办'
  }
  return ''
}

/** 子代理拉起的参数 → `名称（说明）`；实测字段是 name / description / prompt */
function subagentItem(a) {
  if (!a) return ''
  const name = typeof a.name === 'string' ? a.name : ''
  const desc = typeof a.description === 'string' ? a.description : ''
  if (name && desc) return name + '（' + clip(desc, 30) + '）'
  if (name) return name
  const fallback = desc || (typeof a.prompt === 'string' ? a.prompt : '')
  return clip(fallback, 40)
}

/** 唤回子代理的参数 → `→ 目标：消息首行`；实测字段是 agent_id / message */
function sendMessageItem(a) {
  if (!a) return ''
  const target = a.target || a.agent_id || a.subagent_id || a.child_id || ''
  const msg = typeof a.message === 'string' ? a.message.split('\n')[0] : ''
  const head = target ? '→ ' + clip(String(target), 18) : ''
  return clip((head + (msg ? (head ? '：' : '') + msg : '')), 48)
}

/**
 * 明细行。
 * @param calls - 该轮的 rec.calls
 * @param opts - { registry, nativeTools, maxTools=8, maxFiles=3, maxTexts=3 }
 * @returns {string[]}
 */
export function formatDetail(calls, opts) {
  const o = opts || {}
  const nativeList = Array.isArray(o.nativeTools) && o.nativeTools.length ? o.nativeTools : DEFAULT_NATIVE_TOOLS
  const nativeSet = new Set(nativeList)
  const registry = o.registry || null
  const maxTools = Math.max(1, Number(o.maxTools) || 8)
  const maxFiles = Math.max(1, Number(o.maxFiles) || 3)
  const maxTexts = Math.max(1, Number(o.maxTexts) || 3)

  const stats = new Map()
  for (const c of (calls || [])) {
    const name = String((c && c.name) || '')
    if (!name) continue
    // 有归属的不进明细：插件自己会解读，重复列一遍只是噪音
    if (keysOfTool(name, registry)) continue
    const mc = parseMcpName(name)
    // MCP 工具按「server + 裸名」展示，但仍按全字 name 分组（不同 server 的同名工具不合并）
    const label = mc ? mc.raw : name
    const kind = mc ? ('MCP ' + mc.server) : (nativeSet.has(name) ? '原生' : '未认领')
    let rec = stats.get(name)
    if (!rec) {
      rec = {
        label,
        name,
        kind,
        count: 0,
        files: new Map(),
        texts: [],
      }
      stats.set(name, rec)
    }
    rec.count++
    const a = c.a
    // 语义按「裸工具名」判：`mcp__ci__grep` 与原生 `grep` 都按 grep 处理（差异只在参数键名，addFile 两者都认）
    const semantic = mc ? mc.raw : name
    if (semantic === 'read') addFile(rec, a, true)
    else if (semantic === 'edit' || semantic === 'write' || semantic === 'str_replace_editor') addFile(rec, a, false)
    else if (semantic === 'pwsh' || semantic === 'bash' || semantic === 'shell') addText(rec, (a && (a.description || a.command)) || '')
    else if (semantic === 'grep' || semantic === 'glob') addText(rec, (a && a.pattern) || '')
    else if (semantic === 'subagent') addText(rec, subagentItem(a))
    else if (semantic === 'send_message') addText(rec, sendMessageItem(a))
    else addText(rec, genericItem(a))
  }

  const entries = [...stats.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
  const lines = []
  for (const e of entries.slice(0, maxTools)) {
    const head = '  · ' + e.kind + ' ' + e.label + '×' + e.count + '：'
    let body = ''
    if (e.files.size) {
      const files = [...e.files.values()]
      const shown = files.slice(0, maxFiles).map(f => {
        const r = f.ranges.slice(0, 3).join('、')
        const times = f.n > 1 ? '×' + f.n : ''
        return f.name + times + (r ? ' ' + r : '') + (f.ranges.length > 3 ? ' 等 ' + f.ranges.length + ' 段' : '')
      })
      body = shown.join('、') + (files.length > maxFiles ? ' 等 ' + files.length + ' 个文件' : '')
    } else {
      body = e.texts.slice(0, maxTexts).join('、') + (e.texts.length > maxTexts ? ' 等 ' + e.texts.length + ' 条' : '')
    }
    lines.push(head + (body || '（仅计数）'))
  }
  if (entries.length > maxTools) lines.push('  ·（另 ' + (entries.length - maxTools) + ' 个工具未展开）')
  return lines
}

