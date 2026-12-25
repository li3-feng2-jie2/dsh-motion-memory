/**
 * motion-memory 记忆强度 / 衰减 / 归档策略模块（纯函数，无 core 依赖）
 *
 * 设计（见《motion-memory-跨会话记忆衰减与归档设计.md》）：
 *   - 稳定度 S（半衰期，天）：新建按类型给 s0；每次「提取」按间隔重复增益；更新按净增量加；
 *     restore / reattach 给提升（带冷却窗，防归档↔拉回震荡刷分）
 *   - 保持率 R = 0.5^(闲置天数 / S)；归档看 R、闲置天数、容量三条件
 *   - 曝光（检索命中未打开）不参与评分：只记录 exposureCount / lastSeenAt，不读入 strengthOf
 *   - updateKind：update 事件的语义子类型，模型可显式指定（updateType），否则按内容判别
 */

export const DECAY_DEFAULTS = {
  s0: 7,               // 默认初始半衰期（天）
  sMax: 180,           // 半衰期上限
  alpha: 0.3,          // 提取增益系数
  beta: 2,             // 扩充系数（天）
  correctPenalty: 0,   // 纠正扣分（天）0=不扣
  restoreFloor: 14,    // restore 后保底半衰期
  restoreBoost: 1.2,
  reattachBoost: 1.1,
  cooldownDays: 7,     // restore/reattach 加成冷却窗（天）
  s0ByKind: { keyword: 14, event: 7, period: 7, works: 5, 'no-model': 3 },
}

export const ARCHIVE_DEFAULTS = {
  enabled: true,       // 开=按策略归档；关=不做容量归档（仍保留 no-model 原超期归档）
  maxItems: 200,       // 池容量上限（条）
  idleDays: 30,        // 闲置下限（天）
  keepRatio: 0.25,     // 保持率下限（R < keepRatio 才可归档）
  batchMax: 20,        // 单次最多归档条数
}

export const UPDATE_KINDS = ['extend', 'refine', 'correct', 'merge', 'reinforce', 'trim', 'link', 'unknown']

export function normDecay(cfg) {
  const c = (cfg && typeof cfg === 'object') ? cfg : {}
  const d = Object.assign({}, DECAY_DEFAULTS, c)
  d.s0ByKind = Object.assign({}, DECAY_DEFAULTS.s0ByKind, (c && typeof c.s0ByKind === 'object' && c.s0ByKind) ? c.s0ByKind : {})
  for (const k of ['s0', 'sMax', 'alpha', 'beta', 'correctPenalty', 'restoreFloor', 'restoreBoost', 'reattachBoost', 'cooldownDays']) {
    const n = Number(d[k])
    d[k] = Number.isFinite(n) ? n : DECAY_DEFAULTS[k]
  }
  if (!(d.s0 > 0)) d.s0 = DECAY_DEFAULTS.s0
  if (!(d.sMax > 0)) d.sMax = DECAY_DEFAULTS.sMax
  if (d.sMax < d.s0) d.sMax = d.s0
  if (d.alpha < 0) d.alpha = 0
  if (d.beta < 0) d.beta = 0
  if (d.restoreBoost < 1) d.restoreBoost = 1
  if (d.reattachBoost < 1) d.reattachBoost = 1
  if (d.cooldownDays < 0) d.cooldownDays = 0
  return d
}

export function normArchivePolicy(cfg) {
  const c = (cfg && typeof cfg === 'object') ? cfg : {}
  const p = Object.assign({}, ARCHIVE_DEFAULTS, c)
  p.enabled = p.enabled !== false
  for (const k of ['maxItems', 'idleDays', 'batchMax']) {
    const n = Number(p[k])
    p[k] = Number.isFinite(n) && n >= 0 ? n : ARCHIVE_DEFAULTS[k]
  }
  if (p.maxItems < 1) p.maxItems = 1
  if (p.batchMax < 1) p.batchMax = 1
  const kr = Number(p.keepRatio)
  p.keepRatio = Number.isFinite(kr) ? Math.max(0, Math.min(1, kr)) : ARCHIVE_DEFAULTS.keepRatio
  return p
}

function msOf(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  const t = Date.parse(String(v || ''))
  return Number.isFinite(t) ? t : 0
}

export function s0OfKind(kind, decay) {
  const d = decay && typeof decay === 'object' && decay.s0ByKind ? decay : DECAY_DEFAULTS
  const k = String(kind || '').toLowerCase()
  const by = d.s0ByKind || {}
  if (Number.isFinite(Number(by[k]))) return Number(by[k])
  return Number.isFinite(Number(d.s0)) ? Number(d.s0) : DECAY_DEFAULTS.s0
}

/** 锁定档位：pinned（永不淘汰）/ protected（不容量归档）/ normal */
export function lockOf(obj) {
  const l = String((obj && (obj.lock || obj.locked)) || '').toLowerCase()
  if (l === 'pinned' || l === 'pin') return 'pinned'
  if (l === 'protected' || l === 'protect') return 'protected'
  return 'normal'
}

/** 更新历史的 updateKind（旧数据无字段时按 charsDelta 粗推断） */
export function updateKindOfHistoryEntry(h) {
  const k = String((h && h.updateKind) || '')
  if (UPDATE_KINDS.includes(k)) return k
  if (h && Number.isFinite(Number(h.charsDelta))) {
    const n = Number(h.charsDelta)
    if (n > 0) return 'extend'
    if (n < 0) return 'trim'
    return 'correct'
  }
  return 'unknown'
}

/**
 * 更新类型判别（程序自动兜底；模型显式 updateType 优先走调用方）
 * @param {{oldContent?:string,newContent?:string,append?:boolean,mergeVariant?:boolean,linksOnly?:boolean}} input
 */
export function classifyUpdate(input) {
  const it = input || {}
  const oldC = String(it.oldContent === undefined ? '' : it.oldContent)
  const newC = String(it.newContent === undefined ? '' : it.newContent)
  if (it.mergeVariant) return 'merge'
  if (it.linksOnly) return 'link'
  if (oldC === newC) return 'reinforce'
  if (!oldC) return 'extend'
  if (it.append) return 'extend'
  if (newC.startsWith(oldC) || newC.includes(oldC)) return 'extend'
  const net = newC.length - oldC.length
  if (net > 0) return 'refine'
  if (net < 0) return 'trim'
  return 'correct'
}

function updateDeltaS(kind, h, d) {
  if (kind === 'extend') {
    const n = Math.max(0, Number(h && h.charsDelta) || 0)
    return Math.min(14, d.beta * Math.log(1 + n))
  }
  if (kind === 'refine') {
    const n = Math.max(0, Number(h && h.charsDelta) || 0)
    return Math.min(14, 0.5 * d.beta * Math.log(1 + n))
  }
  if (kind === 'merge') return 2
  if (kind === 'reinforce') return 1
  return 0
}

/**
 * 重放一条记忆的 history → 强度
 * @returns {{S:number,R:number,idleDays:number,lastActiveAt:number,lastRecallAt:number,recallCount:number}}
 */
export function strengthOf(obj, decayCfg, nowMs) {
  const d = normDecay(decayCfg)
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now()
  const kind = obj && obj.kind ? String(obj.kind) : ''
  const s0 = s0OfKind(kind, d)
  let S = s0
  let lastRecallAt = msOf(obj && obj.createdAt) || 0
  let lastActiveAt = lastRecallAt
  let lastBoostAt = 0
  let recallCount = 0
  const hist = Array.isArray(obj && obj.history) ? obj.history : []
  for (const h of hist) {
    if (!h) continue
    const at = msOf(h.at)
    const op = String(h.op || '')
    if (op === 'create') {
      S = Math.max(S, s0)
      if (at) lastActiveAt = Math.max(lastActiveAt, at)
      if (!lastRecallAt && at) lastRecallAt = at
      continue
    }
    if (op === 'query') {
      const times = Array.isArray(h.times) && h.times.length ? h.times : (h.at ? [h.at] : [])
      for (const t of times) {
        const tm = msOf(t)
        if (!tm) continue
        const prev = lastRecallAt > 0 ? lastRecallAt : tm
        const dtDays = Math.max(0, (tm - prev) / 86400000)
        S = Math.min(d.sMax, S * (1 + d.alpha * Math.log(1 + dtDays)))
        lastRecallAt = Math.max(lastRecallAt, tm)
        lastActiveAt = Math.max(lastActiveAt, tm)
        recallCount++
      }
      continue
    }
    if (op === 'update') {
      const k = updateKindOfHistoryEntry(h)
      S = Math.min(d.sMax, S + updateDeltaS(k, h, d))
      if (k === 'correct' && d.correctPenalty > 0) S = Math.max(1, S - d.correctPenalty)
      if (at) lastActiveAt = Math.max(lastActiveAt, at)
      continue
    }
    if (op === 'restore' || op === 'reattach' || op === 'promote') {
      const cdMs = d.cooldownDays * 86400000
      if (!lastBoostAt || (at && at - lastBoostAt >= cdMs)) {
        if (op === 'restore') S = Math.max(S, d.restoreFloor) * d.restoreBoost
        else S = Math.max(S, 7) * d.reattachBoost
        S = Math.min(d.sMax, S)
        if (at) lastBoostAt = at
      }
      if (at) lastActiveAt = Math.max(lastActiveAt, at)
      continue
    }
    if (op === 'move' || op === 'forget' || op === 'forget-update' || op === 'isolation') {
      // 移出/归档/隔离：不算有效活动（不续命）
      continue
    }
    // necessary / 未知：只刷新最后活动时间
    if (at) lastActiveAt = Math.max(lastActiveAt, at)
  }
  if (!lastActiveAt) lastActiveAt = msOf(obj && (obj.updatedAt || obj.createdAt)) || now
  const idleDays = Math.max(0, (now - lastActiveAt) / 86400000)
  const R = Math.pow(0.5, idleDays / Math.max(1e-6, S))
  return {
    S: Math.round(S * 100) / 100,
    R: Math.round(R * 10000) / 10000,
    idleDays: Math.round(idleDays * 100) / 100,
    lastActiveAt,
    lastRecallAt,
    recallCount,
  }
}

/**
 * 归档筛选：容量 + 闲置双门槛，按保持率 R 升序（同 R 更旧优先），单次 ≤ batchMax
 * @param {Array<{obj:object}>} entries 池内条目（tombstone 由调用方过滤）
 * @returns {Array<{entry:object,st:object}>} 应归档的条目（空数组 = 不动）
 */
export function pickArchiveCandidates(entries, decayCfg, policyCfg, nowMs) {
  const d = normDecay(decayCfg)
  const p = normArchivePolicy(policyCfg)
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now()
  if (!p.enabled) return []
  const pool = []
  for (const e of (Array.isArray(entries) ? entries : [])) {
    const obj = e && e.obj
    if (!obj) continue
    const lk = lockOf(obj)
    if (lk === 'pinned' || lk === 'protected') continue
    pool.push({ entry: e, st: strengthOf(obj, d, now) })
  }
  if (pool.length <= p.maxItems) return []
  pool.sort((a, b) => (a.st.R - b.st.R) || (a.st.lastActiveAt - b.st.lastActiveAt))
  const out = []
  for (const it of pool) {
    if (out.length >= p.batchMax) break
    if (it.st.idleDays < p.idleDays) continue
    if (it.st.R >= p.keepRatio) continue
    out.push({ entry: it.entry, st: it.st })
  }
  return out
}
