// mm-compress host half — 运动记忆「会话压缩」设置页插件（批次 C）
// 本批只做「页面能打开、档案表格能增删行、配置能存能读」：
//   - 不接压缩后端：不调 compactRegion、不写 compaction/summary，只读写配置字段
//   - 三个新配置块：compress（对象）/ profiles（数组）/ confirmPrefs（对象）
//   - profiles 整组替换 + sanitizeProfiles 校验（不做逐项合并）
//
// 通道沿用 mm-profile 的写法：registerRpcChannel 注册 /mmcompress（DSH 0.1.5 起
// connection.rpc.handle 从插件侧调用必抛 "cannot get property webServer without inject"）。
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs'
import { registerRpcChannel } from '../motion-memory-modules/rpc-route.mjs'

export const name = 'mm-compress'
// webServer：0.3.0 的 webserver 激活晚于插件 apply，通道注册须等它就绪（同 mm-settings）。
export const inject = ['fs', 'connection', 'webServer']

// 配置默认值：与界面 Section 一一对应（profiles 默认只有「默认配置」一行）
// 规则列表：百分比 1..99 + 动作（自动/提醒）；默认 80% 自动、60% 提醒、40% 提醒。
// 100% 非模型压缩兜底是运行时固定行为，不进规则列表。
const DEFAULT_RULES = [{ percent: 80, action: 'auto' }, { percent: 60, action: 'remind' }, { percent: 40, action: 'remind' }]
const RULE_ACTIONS = ['auto', 'remind']
// deepseek-account 下的模型默认授权（不写入 compress.authorizedModels，避免配置随目录变化）
const DEFAULT_AUTH_PROVIDER = 'deepseek-account'
const COMPRESS_DEFAULTS = {
  enabled: true,
  backend: 'native',
  autoTrigger: '0.8',
  manualCommand: true,
  budget: 15000,
  hintTokens: 1200,
  turnMarks: true,
  turnMarksTime: false,
  onLimit: 'ask',
  // v15：子代理与座位相关（与 compressParams 的默认值保持一致）
  mode: 'dynamic',
  retainTokens: 0,
  fullCap: 5,
  window: 0,
  subagentTokens: 150,
  subPoolTokens: 1500,
  includeSubagents: true,
  subagentSkipDone: false,
  // v17：压缩前的模型预选（全局默认；档案行可覆盖）
  allowModelCompress: false,
  // 模型授权：只存用户勾选的非 deepseek-account 模型（provider/model 粒度）
  authorizedModels: [],
  // 规则列表：缺省→默认三档；显式数组→按白名单收敛并倒序（见 sanitizeRules）
  rules: DEFAULT_RULES,
}
const BACKENDS = ['native', 'digest']
const AUTO_TRIGGERS = ['0.8', 'off']
const ON_LIMITS = ['ask', 'to-trunc-dynamic', 'to-trunc', 'stop']

function defaultRow() {
  return { id: 'default', type: '默认配置', models: [] }
}

// 预算：接受 15000 或 '30%'；其余一律非法（返回 undefined）
function normBudget(v) {
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined
  if (typeof v === 'string') {
    const s = v.trim()
    if (/^\d+$/.test(s)) return Number(s)
    const m = s.match(/^(\d+(?:\.\d+)?)%$/)
    if (m) {
      const n = Number(m[1])
      if (Number.isFinite(n) && n > 0 && n <= 100) return s
    }
  }
  return undefined
}

function normEnum(v, list) {
  return list.indexOf(v) >= 0 ? v : undefined
}
function normBool(v) {
  return v === undefined || v === null ? undefined : !!v
}
function normInt(v, min) {
  const n = Number(v)
  return Number.isFinite(n) ? Math.max(min === undefined ? 0 : min, Math.round(n)) : undefined
}
function normStr(v, max) {
  if (v === undefined || v === null) return undefined
  const s = String(v).trim()
  return s ? s.slice(0, max || 40) : ''
}

// profiles 整组替换前的校验：id 唯一非空、models 每个元素为非空字符串、budget 合法、未知字段丢弃。
// 「默认配置」行（id=default）允许 models 为空 —— 语义是「全部未匹配的模型」，且固定排首行。
function sanitizeProfiles(input) {
  const out = []
  const seen = new Set()
  let dropped = 0
  const list = Array.isArray(input) ? input : []
  for (let i = 0; i < list.length; i++) {
    const row = list[i]
    if (!row || typeof row !== 'object' || Array.isArray(row)) { dropped++; continue }
    const id = String(row.id === undefined || row.id === null ? '' : row.id).trim()
    if (!id || !/^[A-Za-z0-9._-]{1,64}$/.test(id) || seen.has(id)) { dropped++; continue }
    const isDefault = id === 'default'
    if (!Array.isArray(row.models)) { dropped++; continue }
    const models = []
    let badModel = false
    for (const m of row.models) {
      if (typeof m !== 'string') { badModel = true; break }
      const s = m.trim()
      if (!s) continue
      if (models.indexOf(s) < 0) models.push(s.slice(0, 160))
    }
    // models：每个元素必须是非空字符串；数组本身可为空（新增的空行在压缩侧不匹配任何模型）
    if (badModel) { dropped++; continue }
    const item = {
      id,
      type: normStr(row.type, 40) || (isDefault ? '默认配置' : '未命名'),
      models: isDefault ? [] : models,
    }
    if (row.budget !== undefined && row.budget !== null && row.budget !== '') {
      const b = normBudget(row.budget)
      if (b === undefined) { dropped++; continue }
      item.budget = b
    }
    if (row.hintTokens !== undefined) { const n = normInt(row.hintTokens, 0); if (n !== undefined) item.hintTokens = n }
    if (row.backend !== undefined) { const b = normEnum(row.backend, BACKENDS); if (b) item.backend = b }
    if (row.autoTrigger !== undefined) { const a = normEnum(row.autoTrigger, AUTO_TRIGGERS); if (a) item.autoTrigger = a }
    if (row.onLimit !== undefined) { const o = normEnum(row.onLimit, ON_LIMITS); if (o) item.onLimit = o }
    if (row.allowModelCompress !== undefined) { const v = normBool(row.allowModelCompress); if (v !== undefined) item.allowModelCompress = v }
    if (row.allowPrecis !== undefined) { const v = normBool(row.allowPrecis); if (v !== undefined) item.allowPrecis = v }
    if (row.mode !== undefined) { const s = normStr(row.mode, 32); if (s !== undefined) item.mode = s }
    // 子代理 / 座位参数也允许按档案覆盖（单个模型想更省就得能单独调）
    if (row.subagentTokens !== undefined) { const n = normInt(row.subagentTokens, 0); if (n !== undefined) item.subagentTokens = n }
    if (row.subPoolTokens !== undefined) { const n = normInt(row.subPoolTokens, 0); if (n !== undefined) item.subPoolTokens = n }
    if (row.includeSubagents !== undefined) { const v = normBool(row.includeSubagents); if (v !== undefined) item.includeSubagents = v }
    if (row.subagentSkipDone !== undefined) { const v = normBool(row.subagentSkipDone); if (v !== undefined) item.subagentSkipDone = v }
    if (row.retainTokens !== undefined) { const n = normInt(row.retainTokens, 0); if (n !== undefined) item.retainTokens = n }
    if (row.fullCap !== undefined) { const n = normInt(row.fullCap, 1); if (n !== undefined) item.fullCap = n }
    if (row.window !== undefined) { const n = normInt(row.window, 0); if (n !== undefined) item.window = n }
    seen.add(id)
    out.push(item)
  }
  const di = out.findIndex(r => r.id === 'default')
  if (di < 0) out.unshift(defaultRow())
  else if (di > 0) out.unshift(out.splice(di, 1)[0])
  return { profiles: out, dropped }
}

// 规则：字段缺失/非数组 → 默认三档；显式数组 → 逐条收敛（percent 1..99 整数且唯一、action ∈ auto/remind），
// 按 percent 倒序；非法条目丢弃（显式空数组保留为空），与 context-rules.mjs 的 normalizeCompressRules 同一口径。
function defaultRules() {
  return DEFAULT_RULES.map(r => ({ percent: r.percent, action: r.action }))
}
function sanitizeRules(input) {
  if (!Array.isArray(input)) return defaultRules()
  const out = []
  const seen = new Set()
  for (const row of input) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue
    const p = Number(row.percent)
    if (!Number.isFinite(p) || Math.round(p) !== p) continue
    const percent = Math.round(p)
    if (percent < 1 || percent > 99) continue
    const action = RULE_ACTIONS.indexOf(row.action) >= 0 ? row.action : null
    if (!action) continue
    if (seen.has(percent)) continue
    seen.add(percent)
    out.push({ percent, action })
  }
  out.sort((a, b) => b.percent - a.percent)
  return out
}

// 模型授权：只存非 deepseek-account 的用户选择；按 provider+model 去重，空值/非法值丢弃。
function sanitizeAuthorizedModels(input) {
  if (!Array.isArray(input)) return []
  const out = []
  const seen = new Set()
  for (const row of input) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue
    const provider = normStr(row.provider, 80)
    const model = normStr(row.model, 160)
    if (!provider || !model) continue
    if (provider === DEFAULT_AUTH_PROVIDER) continue
    const key = provider + '\u0000' + model
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ provider, model })
  }
  return out
}

// compress 对象：按白名单逐键收敛（缺省键补默认值，非法值回落默认值）
function sanitizeCompress(input) {
  const src = input && typeof input === 'object' ? input : {}
  const out = {}
  out.enabled = src.enabled === undefined ? COMPRESS_DEFAULTS.enabled : !!src.enabled
  out.backend = normEnum(src.backend, BACKENDS) || COMPRESS_DEFAULTS.backend
  out.autoTrigger = normEnum(src.autoTrigger, AUTO_TRIGGERS) || COMPRESS_DEFAULTS.autoTrigger
  out.manualCommand = src.manualCommand === undefined ? COMPRESS_DEFAULTS.manualCommand : !!src.manualCommand
  const b = src.budget === undefined ? undefined : normBudget(src.budget)
  out.budget = b === undefined ? COMPRESS_DEFAULTS.budget : b
  const h = src.hintTokens === undefined ? undefined : normInt(src.hintTokens, 0)
  out.hintTokens = h === undefined ? COMPRESS_DEFAULTS.hintTokens : h
  out.turnMarks = src.turnMarks === undefined ? COMPRESS_DEFAULTS.turnMarks : !!src.turnMarks
  out.turnMarksTime = src.turnMarksTime === undefined ? COMPRESS_DEFAULTS.turnMarksTime : !!src.turnMarksTime
  out.onLimit = normEnum(src.onLimit, ON_LIMITS) || COMPRESS_DEFAULTS.onLimit
  out.mode = normStr(src.mode, 32) || COMPRESS_DEFAULTS.mode
  const rt = src.retainTokens === undefined ? undefined : normInt(src.retainTokens, 0)
  out.retainTokens = rt === undefined ? COMPRESS_DEFAULTS.retainTokens : rt
  const fc = src.fullCap === undefined ? undefined : normInt(src.fullCap, 1)
  out.fullCap = fc === undefined ? COMPRESS_DEFAULTS.fullCap : fc
  const win = src.window === undefined ? undefined : normInt(src.window, 0)
  out.window = win === undefined ? COMPRESS_DEFAULTS.window : win
  const st = src.subagentTokens === undefined ? undefined : normInt(src.subagentTokens, 0)
  out.subagentTokens = st === undefined ? COMPRESS_DEFAULTS.subagentTokens : st
  const sp = src.subPoolTokens === undefined ? undefined : normInt(src.subPoolTokens, 0)
  out.subPoolTokens = sp === undefined ? COMPRESS_DEFAULTS.subPoolTokens : sp
  out.includeSubagents = src.includeSubagents === undefined ? COMPRESS_DEFAULTS.includeSubagents : !!src.includeSubagents
  out.subagentSkipDone = src.subagentSkipDone === undefined ? COMPRESS_DEFAULTS.subagentSkipDone : !!src.subagentSkipDone
  out.allowModelCompress = src.allowModelCompress === undefined ? COMPRESS_DEFAULTS.allowModelCompress : !!src.allowModelCompress
  // 模型授权与规则列表：字段缺失补默认，非法值收敛（不丢其他已有字段）
  out.authorizedModels = sanitizeAuthorizedModels(src.authorizedModels)
  out.rules = sanitizeRules(src.rules)
  return out
}

function sanitizePrefs(input) {
  const src = input && typeof input === 'object' ? input : {}
  const out = {}
  for (const k of Object.keys(src)) {
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(k)) continue
    out[k] = !!src[k]
  }
  return out
}

export function apply(ctx) {
  const state = { modelsCache: null }

  // 读 settings 命名空间：0.3.x 用 settings.get(ns)；0.4.0 换成 SettingsForms（无 get），
  // 默认模型改问 agentDefaultModel.currentSelection()，llm-pi-ai 改读 configEditor.configuration()。
  function settingsNsVal(ns) {
    try {
      const svc = ctx.get('settings')
      if (svc && typeof svc.get === 'function') {
        const v = svc.get(ns)
        if (v !== undefined) return v
      }
    } catch (e) {}
    try {
      if (ns === 'agent-default-model') {
        const adm = ctx.get('agentDefaultModel')
        const sel = adm && typeof adm.currentSelection === 'function' ? adm.currentSelection() : null
        if (sel && sel.provider) return { provider: sel.provider, model: sel.model || '' }
      }
      if (ns === 'llm-pi-ai') {
        const ce = ctx.get('configEditor')
        if (ce && typeof ce.configuration === 'function') {
          for (const row of ce.configuration() || []) {
            const entry = row && row.entry
            const id = entry && ((entry.options && entry.options.id) || entry.id)
            if (id !== 'llm-pi-ai') continue
            return Object.assign({}, row.inherited || {}, row.override || {})
          }
        }
      }
    } catch (e) {}
    return undefined
  }

  function dshHome() {
    const h = String(process.env.DSH_HOME || '').replace(/\\/g, '/')
    if (h) return h
    const up = String(process.env.USERPROFILE || '').replace(/\\/g, '/')
    return up ? up + '/.dsh' : ''
  }
  // 配置固定位：优先 motionMemoryApi 暴露的路径（若运行时提供），否则按
  // DSH_HOME/profiles/<DSH_PROFILE>/motion-memory.config.json 推导（与运行时同一份文件）。
  function configFile() {
    try {
      const api = ctx.get('motionMemoryApi')
      if (api) {
        if (typeof api.configPath === 'function') {
          const cp = api.configPath()
          if (cp) return String(cp).replace(/\\/g, '/')
        }
        if (typeof api.configPath === 'string' && api.configPath) return api.configPath.replace(/\\/g, '/')
      }
    } catch (e) {}
    const home = dshHome()
    if (!home) return ''
    return home + '/profiles/' + String(process.env.DSH_PROFILE || 'web') + '/motion-memory.config.json'
  }

  function readCfg() {
    const cp = configFile()
    if (!cp) return { ok: false, text: '无法推导配置文件路径（DSH_HOME / USERPROFILE 均未设置）', cfg: {} }
    try {
      if (!existsSync(cp)) return { ok: true, cfg: {}, path: cp }
      let text = readFileSync(cp, 'utf8')
      if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1)
      const obj = JSON.parse(text)
      return { ok: true, cfg: obj && typeof obj === 'object' ? obj : {}, path: cp }
    } catch (e) {
      return { ok: false, text: '读取配置失败：' + String((e && e.message) || e), cfg: {}, path: cp }
    }
  }

  function writeCfg(cfg, cp) {
    try {
      const idx = cp.lastIndexOf('/')
      if (idx > 0) mkdirSync(cp.slice(0, idx), { recursive: true })
      const tmp = cp + '.mm-compress.tmp'
      writeFileSync(tmp, JSON.stringify(cfg, null, 1), 'utf8')
      renameSync(tmp, cp)
      return { ok: true }
    } catch (e) {
      return { ok: false, text: '写入配置失败：' + String((e && e.message) || e) }
    }
  }

  // DSH 官方（原生压缩引擎）的自动压缩阈值百分比：规则里没有「自动」档时它生效，有 auto 档时被规则取代。
  // 从主插件的 compressEngine() 读引擎实际 config.thresholdRatio（DSH 0.4.0 默认 0.9 → 90%）。
  function officialAutoPercent() {
    try {
      const api = ctx.get('motionMemoryApi')
      if (api && typeof api.compressEngine === 'function') {
        const e = api.compressEngine()
        if (e && typeof e.officialRatio === 'number' && e.officialRatio > 0) return Math.round(e.officialRatio * 100)
        if (e && typeof e.officialPercent === 'number') return Math.round(e.officialPercent)
      }
    } catch (e) {}
    return 90
  }

  function view(cfg) {
    const adm = cfg.admin && typeof cfg.admin === 'object' ? cfg.admin : {}
    const w = Number(adm.contextTokens) || 128000
    return {
      compress: sanitizeCompress(cfg.compress),
      profiles: Array.isArray(cfg.profiles) ? cfg.profiles : [],
      confirmPrefs: sanitizePrefs(cfg.confirmPrefs),
      modelWindow: w,
      officialAutoPercent: officialAutoPercent(),
    }
  }

  // 模型候选：照 mm-settings 的 case 'models'（settings 默认模型 + llm 目录），带缓存
  async function listModels(expand) {
    const now = Date.now()
    const key = expand ? 'full' : 'fast'
    const ttl = expand ? 1800000 : 300000
    if (state.modelsCache && state.modelsCache[key] && now - state.modelsCache[key].at < ttl) {
      return state.modelsCache[key].data
    }
    const out = { providers: [], defaultModel: null, current: null }
    let defaultProvider = ''
    let defaultModel = ''
    try {
      const val = settingsNsVal('agent-default-model')
      if (val && val.provider) {
        defaultProvider = String(val.provider)
        defaultModel = String(val.model || '')
        out.defaultModel = defaultProvider + '/' + defaultModel
        out.current = { provider: defaultProvider, model: defaultModel }
      }
    } catch (e) { out.settingsErr = String((e && e.message) || e) }
    try {
      const llmSvc = ctx.get('llm')
      if (llmSvc) {
        const activeSet = new Set()
        try {
          const reg = llmSvc.listProviders ? llmSvc.listProviders() : []
          for (const rp of reg) {
            const nm = (typeof rp === 'string' ? rp : (rp && (rp.provider || rp.id || rp.name))) || ''
            if (nm) activeSet.add(nm)
          }
        } catch (e) {}
        if (defaultProvider) activeSet.add(defaultProvider)
        const seen = new Set()
        const dir = llmSvc.listConfigurableProviders ? llmSvc.listConfigurableProviders() : []
        for (const p of dir || []) {
          const provider = (p && (p.provider || p.id || p.name)) || ''
          if (!provider || seen.has(provider)) continue
          seen.add(provider)
          let models = []
          let cfgModels = null
          try {
            const lpi = settingsNsVal('llm-pi-ai')
            const pr = lpi && lpi.providers ? lpi.providers[provider] : null
            if (pr && Array.isArray(pr.models)) {
              cfgModels = pr.models.map(m => (typeof m === 'string' ? m : (m && (m.id || m.model)))).filter(Boolean)
            }
          } catch (e) {}
          if (cfgModels && cfgModels.length) {
            models = cfgModels
          } else if (expand) {
            try {
              const ms = llmSvc.listModels ? await llmSvc.listModels(provider) : []
              models = Array.isArray(ms) ? ms.map(m => (typeof m === 'string' ? m : (m && (m.model || m.id || m.name)))).filter(Boolean) : []
            } catch (e) {}
          }
          if (!models.length && provider === defaultProvider && defaultModel) models = [defaultModel]
          out.providers.push({
            provider,
            displayName: (p && p.displayName) || provider,
            active: activeSet.has(provider),
            models,
          })
        }
        if (defaultProvider && !seen.has(defaultProvider)) {
          out.providers.push({ provider: defaultProvider, displayName: defaultProvider, active: true, models: defaultModel ? [defaultModel] : [] })
        }
        out.providers.sort((a, b) => {
          if (a.active !== b.active) return a.active ? -1 : 1
          if (a.provider === defaultProvider) return -1
          if (b.provider === defaultProvider) return 1
          return 0
        })
      }
    } catch (e) { out.llmErr = String((e && e.message) || e) }
    state.modelsCache = state.modelsCache || {}
    state.modelsCache[key] = { at: Date.now(), data: out }
    return out
  }

  async function handle(endpoint, payload) {
    switch (endpoint) {
      case 'config': {
        const r = readCfg()
        if (!r.ok) return { ok: false, text: r.text, ...view({}) }
        return { ok: true, ...view(r.cfg), path: r.path }
      }
      case 'config-set': {
        const patch = (payload && payload.patch) || {}
        const r = readCfg()
        if (!r.ok) return { ok: false, text: r.text }
        const cfg = r.cfg || {}
        const notes = []
        if (patch.compress && typeof patch.compress === 'object') {
          cfg.compress = sanitizeCompress(Object.assign({}, sanitizeCompress(cfg.compress), patch.compress))
          state.modelsCache = null
        }
        if (patch.profiles !== undefined) {
          const s = sanitizeProfiles(patch.profiles)
          cfg.profiles = s.profiles
          if (s.dropped) notes.push('已丢弃 ' + s.dropped + ' 行非法档案')
        }
        if (patch.confirmPrefs && typeof patch.confirmPrefs === 'object') {
          cfg.confirmPrefs = sanitizePrefs(Object.assign({}, sanitizePrefs(cfg.confirmPrefs), patch.confirmPrefs))
        }
        const w = writeCfg(cfg, r.path)
        if (!w.ok) return { ok: false, text: w.text }
        return { ok: true, ...view(cfg), path: r.path, text: notes.join('；') }
      }
      case 'models': {
        const out = await listModels(!!(payload && payload.expand))
        return { ok: true, ...out }
      }
      case 'diagnostics': {
        // 最近一次压缩：读主插件写在本地的「压缩记录」（记忆根/.cache/压缩记录/YYYY/MM/session-*.json）
        let engine = null
        try {
          const api0 = ctx.get('motionMemoryApi')
          if (api0 && typeof api0.compressEngine === 'function') engine = api0.compressEngine()
        } catch (e) {}
        try {
          const api = ctx.get('motionMemoryApi')
          if (api && typeof api.compressRecords === 'function') {
            const r = await api.compressRecords({ limit: 1 })
            const last = (r && Array.isArray(r.records) && r.records[0]) || null
            if (last) {
              return {
                ok: true, available: true, dir: (r && r.dir) || '',
                engine,
                compactCount: Number(last.compCount) || 0,
                outputTokens: Number(last.renderedTokens) || 0,
                rawTokens: Number(last.rawTokens) || 0,
                droppedCount: Number(last.droppedCount) || 0,
                subagentCount: Number(last.subagentCount) || 0,
                lastAt: String(last.at || ''),
                lastTurnSpan: String(last.turnSpan || ''),
                lastMode: String(last.mode || ''),
                lastVia: String(last.via || ''),
                lastModelSelect: last.modelSelect || null,
              }
            }
            return { ok: true, available: false, engine, dir: (r && r.dir) || '', compactCount: 0, outputTokens: null, lastAt: '' }
          }
        } catch (e) {}
        return { ok: true, available: false, engine, compactCount: null, outputTokens: null, lastAt: '' }
      }
      default:
        return { ok: false, text: '未知 endpoint：' + endpoint }
    }
  }

  const ok = registerRpcChannel(ctx, '/mmcompress', async (endpoint, payload) => {
    try {
      const result = await handle(endpoint, payload)
      return { ok: true, value: result }
    } catch (e) {
      return { ok: true, value: { ok: false, text: 'mm-compress 处理失败：' + String((e && e.message) || e) } }
    }
  })
  if (!ok) console.error('mm-compress: 注册 /mmcompress 通道失败（webServer 不可用）')
}
