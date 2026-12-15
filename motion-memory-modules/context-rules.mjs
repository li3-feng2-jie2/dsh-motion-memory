/**
 * 上下文压缩授权 / 规则 / 提醒的纯逻辑（v0.7）
 *
 * 口径（设计定稿，改动请同步 PLAN-context-authorization.md）：
 *   - 授权看模型选择：provider === 'deepseek-account' 默认授权；其他模型只有列在
 *     compress.authorizedModels（[{provider, model}]）里才授权；无法判定按未授权。
 *   - 规则 compress.rules=[{percent, action}]：percent 1..99 的整数、同百分比唯一、
 *     action 仅 auto/remind；按百分比降序保存与计算。100% 非模型兜底是隐式行为，不进列表。
 *   - 提醒只按当前模型实际 contextWindow 的百分比：默认 40/60 remind、80 auto；
 *     窗口 <128K 不自动发周期提醒（不设 64K 等绝对档位表）。
 *   - 本模块不读盘不调模型，便于离线单测；调用方传入 agent/meta 与配置值。
 */

export const CONTEXT_REMIND_MIN_WINDOW = 128 * 1024

export const DEFAULT_COMPRESS_RULES = Object.freeze([
  Object.freeze({ percent: 80, action: 'auto' }),
  Object.freeze({ percent: 60, action: 'remind' }),
  Object.freeze({ percent: 40, action: 'remind' }),
])

/** 返回一份可修改的默认规则（新配置 / 旧配置缺 rules 时用）。 */
export function defaultCompressRules() {
  return DEFAULT_COMPRESS_RULES.map(r => ({ percent: r.percent, action: r.action }))
}

/**
 * 归一化规则列表：过滤非法项、同百分比去重（先到先得）、按百分比降序。
 * 非数组（旧配置没有 rules）→ 默认规则；空数组保留为空（用户主动清空全部规则）。
 */
export function normalizeCompressRules(input) {
  if (!Array.isArray(input)) return defaultCompressRules()
  const byPercent = new Map()
  for (const item of input) {
    if (!item || typeof item !== 'object') continue
    const percent = Number(item.percent)
    if (!Number.isInteger(percent) || percent < 1 || percent > 99) continue
    const action = item.action === 'auto' ? 'auto' : (item.action === 'remind' ? 'remind' : '')
    if (!action) continue
    if (!byPercent.has(percent)) byPercent.set(percent, { percent, action })
  }
  return [...byPercent.values()].sort((a, b) => b.percent - a.percent)
}

/** 规则里最早的自动档（越过即触发自动压缩）；没有 auto 档返回 null（只留 100% 兜底）。 */
export function autoThresholdPercent(rules) {
  const list = normalizeCompressRules(rules)
  let min = null
  for (const r of list) {
    if (r.action !== 'auto') continue
    if (min === null || r.percent < min) min = r.percent
  }
  return min
}

/** 提醒档百分比升序数组（只含 action=remind）。 */
export function remindThresholds(rules) {
  return normalizeCompressRules(rules)
    .filter(r => r.action === 'remind')
    .map(r => r.percent)
    .sort((a, b) => a - b)
}

/** 归一化授权模型列表：[{provider, model}]，两边都非空、去重（同 provider+model）。 */
export function normalizeAuthorizedModels(input) {
  if (!Array.isArray(input)) return []
  const seen = new Set()
  const out = []
  for (const item of input) {
    if (!item || typeof item !== 'object') continue
    const provider = String(item.provider === undefined || item.provider === null ? '' : item.provider).trim()
    const model = String(item.model === undefined || item.model === null ? '' : item.model).trim()
    if (!provider || !model) continue
    // deepseek-account 隐式授权，不写入/保留在数组里（避免设置页保存后出现冗余条目）
    if (provider === 'deepseek-account') continue
    const key = provider + '\u0000' + model
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ provider, model })
  }
  return out
}

/** 模型是否已授权：deepseek-account provider 隐式授权，其余按 authorizedModels 精确匹配。 */
export function isModelAuthorized(provider, model, authorizedModels) {
  const p = String(provider === undefined || provider === null ? '' : provider).trim()
  const m = String(model === undefined || model === null ? '' : model).trim()
  if (!p) return false
  if (p === 'deepseek-account') return true
  if (!m) return false
  for (const row of normalizeAuthorizedModels(authorizedModels)) {
    if (row.provider === p && row.model === m) return true
  }
  return false
}

/**
 * 当前模型的 provider/model。优先级：显式 selection（pre-step 的 modelSelection）→
 * session.requestHeader().config（最近一次实际路由）→ agent.model.current() →
 * agent.options → fallback（工具 meta 里的 modelProvider/modelName）。
 * 取不到 provider 时返回空串，调用方按未授权 fail-closed。
 */
export function resolveModelIdentity(agent, selection, fallback) {
  const take = (provider, model) => {
    const p = String(provider === undefined || provider === null ? '' : provider).trim()
    const m = String(model === undefined || model === null ? '' : model).trim()
    return p ? { provider: p, model: m } : null
  }
  if (selection && typeof selection === 'object') {
    const s = take(selection.provider, selection.model)
    if (s) return s
  }
  try {
    const h = agent && agent.session && typeof agent.session.requestHeader === 'function' ? agent.session.requestHeader() : null
    const c = h && h.config
    if (c) { const s = take(c.provider, c.model); if (s) return s }
  } catch (e) {}
  try {
    const cur = agent && agent.model && typeof agent.model.current === 'function' ? agent.model.current() : null
    if (cur) { const s = take(cur.provider, cur.model); if (s) return s }
  } catch (e) {}
  try {
    if (agent && agent.options) { const s = take(agent.options.provider, agent.options.model); if (s) return s }
  } catch (e) {}
  if (fallback && typeof fallback === 'object') {
    const s = take(fallback.provider, fallback.model)
    if (s) return s
  }
  return { provider: '', model: '' }
}

/** 当前占用已越过的最高提醒档；没越过返回 0。 */
export function crossedRemindThreshold(percent, thresholds) {
  const list = Array.isArray(thresholds) ? thresholds : []
  const v = Number(percent)
  if (!Number.isFinite(v)) return 0
  let hit = 0
  for (const t of list) {
    const n = Number(t)
    if (!Number.isFinite(n)) continue
    if (v >= n && n > hit) hit = n
  }
  return hit
}

/**
 * 提醒状态推进：只在「向上越过一档」时 inject 该档；占用下降到更低档（压缩后）时重置 level。
 * 首次观察（prevLevel===null）只建立基准不注入，避免进程重启/插件重载时立刻补一条旧提醒。
 * @returns {{inject:number, level:number, reset:boolean, first:boolean}}
 */
export function advanceRemindLevel(prevLevel, percent, thresholds) {
  const crossed = crossedRemindThreshold(percent, thresholds)
  const prev = (prevLevel === null || prevLevel === undefined || !Number.isFinite(Number(prevLevel))) ? null : Number(prevLevel)
  if (prev === null) return { inject: 0, level: crossed, reset: false, first: true }
  if (crossed < prev) return { inject: 0, level: crossed, reset: true, first: false }
  if (crossed > prev) return { inject: crossed, level: crossed, reset: false, first: false }
  return { inject: 0, level: prev, reset: false, first: false }
}

/** 总览的「上下文管理」段：按当前模型是否授权给出不同指引（不出现旧「模型自主」百分比档）。 */
export function contextManagementLines(authorized) {
  if (authorized === true) {
    return ['上下文管理：当前模型已获授权。可在任务阶段完成时主动压缩较早轮次：先用 memory_turn_mark 保留需求原文/关键决策，再用 memory_compress_commit(dryRun=true) 预演，确认后 dryRun=false 提交；不需要再询问用户。达到 100% 时系统会自动走非模型兜底。']
  }
  return ['上下文管理：当前模型未获授权。压缩较早轮次时调用 memory_compress_commit(dryRun=false) 会请求用户确认（仅本次允许）；拒绝或审批不可用时不写入。需要长期允许请在设置页把当前模型加入授权列表；dryRun=true 只预演，不需要确认。']
}

/** DSH 审批结果里只有 allowed-once 放行；其余（含未知/空）一律 fail-closed。 */
export function approvalOutcomeAllowed(outcome) {
  return outcome === 'allowed-once'
}

/** 审批未放行时给模型/用户的明确原因。 */
export function approvalRejectionText(outcome) {
  if (outcome === 'rejected') return '用户拒绝或会话审批策略为 never'
  if (outcome === 'cancelled') return '审批被取消'
  if (outcome === 'unavailable') return '没有可用的审批应答方'
  return '审批结果未授权（' + String(outcome || '未知') + '）'
}
