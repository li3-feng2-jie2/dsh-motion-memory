/**
 * motion-memory 会话压缩计算层（compress-plan，批次 2）
 *
 * **纯函数层，零副作用**：只根据会话事件算出「该压成什么样」，
 * 不读文件、不打补丁、不调用 compactRegion、不产出任何 compaction 事件。
 *
 * 对外四件套（对应定稿 §6）：
 *   buildTurnDigest(turns, marks, opts)          每轮摘录条目
 *   applyBudget(entries, B, mode, opts)          预算分配（座位 / 全文 / 丢弃）
 *   planCompaction(idx, entries, budget)         append / recompact 决策
 *   selectCompactableRangeLocal(session, m, n)   复刻 compaction-basic 的尾锚定选区
 * 另加三个纯辅助（本批自用，批次 3 也会用）：
 *   buildSurface(events)                         从日志重建当前表面（surfaceOp 折叠）
 *   measureSurface(session, opts)                逐表面节点估 token（喂给选区函数）
 *   collectChoices(events)                       ask_user_question 的提问/选项/选择
 *   validatePrecis(source, precis, tokenOf)      precis 分级校验（路径必保）
 *   runDryRun(input)                             上面全部串起来，产出报告文本 + data
 *
 * 说明：这里所有 token 都是 estimateTokens 估的，引擎侧用的是 provider 路由计价；
 * 两者数值不会相等，选区的「尾锚定边界」因此可能与引擎略有出入（见批次回报）。
 */

import { estimateTokens } from './chunker.mjs'
import { textOfContent } from './event-text.mjs'
import { buildTurnIndex } from './turn-digest.mjs'

const DEFAULT_FULL_CAP = 5   // dynamic：末尾连续全文轮数上限
const DEFAULT_WINDOW = 10    // trunc-dynamic：只看最近 N 轮
// 骨架档：每轮只留用户话首 45 tok + 末步首 35 tok（约 80 tok/轮）
// 作用：预算装不下全部轮次的用户话时，用骨架**覆盖全部轮次**，
// 而不是直接丢弃最早的一半（那样就退化成截断了）
const SKEL_USER_CAP = 45
const SKEL_STEP_CAP = 35
// 阶梯升级时给「全文」的份额：剩余预算的 60% 给近期轮次升全文，40% 给中期升用户话
const FULL_POOL_RATIO = 0.6
// 每个子代理的 closing message 截取上限（实测平均 995 tok）
const DEFAULT_SUBAGENT_TOKENS = 150

function tok(text, langTokens) {
  return estimateTokens(String(text == null ? '' : text), langTokens)
}

function num(v) {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

function fmt(n) {
  const s = String(Math.round(num(n)))
  return s.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

/**
 * 「距上次使用」的人类可读形式。
 * 子代理是 continuable 的，模型看到「0.2 天前」就知道可以直接唤回，
 * 看到「37 天前」就知道那个上下文大概已经不可靠了。
 */
function fmtDays(d) {
  if (d == null || !isFinite(d)) return ''
  if (d < 0.02) return '刚刚'
  if (d < 0.2) return (d * 24).toFixed(1) + ' 小时前'
  if (d < 10) return d.toFixed(1) + ' 天前'
  return Math.round(d) + ' 天前'
}

/**
 * 轮.步 坐标。
 *
 * **写法必须与记忆工具的输入语法一致**：`会话id@轮次:stepN`（见 memory_query 的 openTurn）。
 * 这里省掉会话 id 只留 `@轮:stepN`——`expandAtSession` 会自动补当前会话，所以
 * 产物里的坐标**拷出来就是合法的 openTurn 值**，不用换算、不用拼前缀。
 * 不能用 `12.5` —— 那里已经被「轮.子轮次」（第 12 轮第 1 条用户话）占掉了，
 * 子代理坐标再写 `11.1` 就会被误读成子轮次。
 * 拿不到步号就退成 `@12`。
 */
/**
 * 是否需要「模型判断去留」（压缩前的闸门）。
 *
 * 判据是「有没有实质非主线内容」：只有每轮跟随的模板注入（runtime-context /
 * skill-catalog / user-approval / motion-memory / subagent-settled）时，模型根本
 * 不知道哪些轮次信息可以丢 —— 问它等于让它瞎猜，所以直接跳过，连 hint 也不出。
 *
 * 需要模型裁决的三种情形：① 含子代理回传 / 历史压缩点（本身是语义内容）；
 * ② 单条注入 >800 tok（大块）；③ 单轮 >3 条注入（密集）。
 *
 * @param {{total:number, tokens:number, maxSingle:number, maxPerTurn:number, kinds:object, substantive:number}} inj
 * @returns {{needed:boolean, reason:string, detail:string}}
 */
function judgeReview(inj) {
  const p = inj || {}
  const total = num(p.total)
  const kinds = Object.keys(p.kinds || {})
  if (!total) return { needed: false, reason: 'none', detail: '区间内没有系统注入' }
  // 实质内容：子代理回传（agent-message / subagent-report）与历史压缩点（compact-checkpoint /
  // plugin/compact）—— 这些是模型可以真的判断「能不能丢」的语义内容。
  // 其余全部（plugin/dsh-system-prompt 沙箱快照、skill-catalog、runtime-context、time-context、
  // motion-memory-*、user-approval、subagent-settled、goal、tool-jobs、coordinator）都是
  // 模板型跟随注入 —— 即使单条 1.5k 也不该拿去问模型。
  const isSub = (k) => k === 'agent-message' || k === 'subagent-report'
    || k === 'compact-checkpoint' || k === 'plugin/compact'
  const subKinds = kinds.filter(isSub)
  if (subKinds.length) {
    const cnt = subKinds.reduce((a, k) => a + num(p.kinds[k]), 0)
    return { needed: true, reason: 'substantive', detail: '含 ' + cnt + ' 条实质非主线内容（' + subKinds.join('/') + '）' }
  }
  return {
    needed: false, reason: 'scattered',
    detail: '仅 ' + total + ' 条零散跟随注入（' + kinds.join('、') + '，共 ' + num(p.tokens) + ' tok）',
  }
}


function coord(turn, step) {
  const s = num(step) || 0
  return s > 0 ? '@' + turn + ':step' + s : '@' + turn
}

/**
 * 「只回了一句已完成」的 closing：这种子代理在产物里没有信息量，`subagentSkipDone`
 * 打开时直接不渲染（名录里仍然留着编号与发起坐标，不至于忘记挂过）。
 * 判据故意保守：整段去标点后必须就是完成/搞定/done 这类词，长汇报一律不算。
 */
function isDoneOnly(s) {
  const t = String(s == null ? '' : s).trim().replace(/[*`]/g, '').replace(/\s+/g, ' ')
  if (!t || t.length > 40) return false
  return /^(已|已经)?(完成|搞定|done|finished)[。.!！]?$/i.test(t)
}

/** 会话短名：日志 id 常带 session- 前缀，展示时剥掉（真实 sid 是 8 位 uuid 前缀时不影响） */
function shortSid(sid) {
  let s = String(sid || '')
  if (!s) return '（未知）'
  const cut = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'))
  if (cut >= 0) s = s.slice(cut + 1)
  s = s.replace(/\.jsonl$/, '').replace(/\.jsonl\.zstd$/, '')
  if (s.indexOf('session-') === 0) s = s.slice(8)
  return s.slice(0, 8)
}

function callIdOf(data) {
  const d = data || {}
  if (d.callId) return String(d.callId)
  const src = d.message && d.message.source
  if (src && src.callId) return String(src.callId)
  if (d.toolCallId) return String(d.toolCallId)
  return ''
}

function parseArguments(v) {
  if (!v) return null
  if (typeof v === 'object') return v
  const s = String(v).trim()
  if (!s) return null
  try { const o = JSON.parse(s); return o && typeof o === 'object' ? o : null } catch (e) { return null }
}

// ── 表面重建 ────────────────────────────────────────────────────────────────

/**
 * 从会话事件重建当前表面节点（有序 seq 数组）。
 *
 * 日志信封里的 `surfaceOp` 是权威依据：
 *   'append'                         → 该事件进入表面
 *   { op:'replace', start/end 或 startSeq/endSeq } → 先移除区间内表面节点，再把本条加进去
 * （压缩落盘就是 append 一条 user/message 检查点 + replace 旧区间，见 region.ts commitCompactionBody）
 *
 * 旧日志一条 surfaceOp 都没有时，退化为「user/message、assistant/message、tool/result 全部视为 append」。
 *
 * @param {Array} events 会话事件
 * @returns {{nodes:number[], eventBySeq:Map<number,object>, replaced:number, legacy:boolean}}
 */
export function buildSurface(events) {
  const list = events || []
  const anyOp = list.some(e => e && e.surfaceOp !== undefined)
  const nodes = []
  const eventBySeq = new Map()
  let replaced = 0
  for (const e of list) {
    if (!e || typeof e !== 'object') continue
    const seq = Number(e.seq)
    if (!Number.isFinite(seq)) continue
    const op = e.surfaceOp
    let append = false
    if (op === 'append') append = true
      else if (op && typeof op === 'object' && op.op === 'replace') {
        // DSH 0.3.0-rc.2 的 surfaceOp 使用 startSeq/endSeq；旧日志/其它路径用 start/end，两种都兼容。
        const a = num(op.start !== undefined ? op.start : op.startSeq)
        const b = num(op.end !== undefined ? op.end : op.endSeq)
        for (let i = nodes.length - 1; i >= 0; i--) {
          if (nodes[i] >= a && nodes[i] <= b) nodes.splice(i, 1)
        }
        append = true
        replaced++
    } else if (!anyOp && (e.type === 'user/message' || e.type === 'assistant/message' || e.type === 'tool/result')) {
      append = true
    }
    if (!append) continue
    nodes.push(seq)
    eventBySeq.set(seq, e)
  }
  return { nodes, eventBySeq, replaced, legacy: !anyOp }
}

/** 表面事件的文本（用于估 token）：assistant 文本 + tool-call 参数 + tool/result 文本 */
function surfaceEventText(e) {
  if (!e || !e.data) return ''
  const d = e.data
  if (e.type === 'user/message') return textOfContent(d.content)
  if (e.type === 'tool/result') {
    return textOfContent(d.message && d.message.content) || textOfContent(d.content)
  }
  if (e.type === 'assistant/message') {
    const blocks = d.message && d.message.content
    let out = textOfContent(blocks)
    if (Array.isArray(blocks)) {
      for (const b of blocks) {
        if (!b || b.type !== 'tool-call') continue
        const args = b.arguments !== undefined ? b.arguments : b.input
        out += '\n' + (typeof args === 'string' ? args : JSON.stringify(args || {}))
      }
    }
    return out
  }
  return ''
}

/**
 * 逐表面节点估 token，产出与引擎 TokenMeasurement 同形的 `nodes`。
 * @param {{surface:{nodes:number[]}, eventBySeq?:Map}} session 表面会话（buildSurface 产物可直接拼）
 * @param {{langTokens?:Array}} opts
 * @returns {{nodes:Array<{seq:number,tokens:number,heuristicTokens:number}>, totalTokens:number}}
 */
export function measureSurface(session, opts) {
  const o = opts || {}
  const nodes = (session && session.surface && session.surface.nodes) || []
  const bySeq = (session && session.eventBySeq) || new Map()
  const priced = nodes.map(seq => {
    const t = tok(surfaceEventText(bySeq.get(seq)), o.langTokens)
    return { seq, tokens: t, heuristicTokens: t }
  })
  let total = 0
  for (const p of priced) total += p.tokens
  return { nodes: priced, totalTokens: total }
}

// ── 工具配对平衡（复刻 tool-pairing.ts）──────────────────────────────────────

/** 单个表面事件的「在途 tool-call」增量 */
function eventDelta(e) {
  if (!e) return 0
  if (e.type === 'assistant/message') {
    const c = e.data && e.data.message && e.data.message.content
    return Array.isArray(c) ? c.filter(b => b && b.type === 'tool-call').length : 0
  }
  if (e.type === 'tool/result') return -1
  return 0
}

/**
 * 表面每个切点的平衡状态：cuts[i] 表示「第 i 个节点之前」的切点是否平衡，
 * cuts[n] 是表面尾部之后的切点。与 tool-pairing.ts 的 cutBalanced 同义。
 *
 * 引擎（tool-pairing.ts extendCache）遇到没有配对 call 的 tool/result 直接抛错，
 * 但它是**惰性**的：只折叠到被查询的切点为止。复刻时如果一次性扫全表面，窗口之外的
 * 孤儿结果会把整条校验毒死（c0cf5704 的真实故障）。
 *
 * 因此这里给两个开关：
 *   `stopAtIdx`  只折叠到该下标（含），与引擎的惰性口径对齐；
 *   `tolerant`   容忍「孤儿结果」——它的 tool-call 已被此前的压缩移除，不构成在途调用，
 *                按 0 计并把 seq 收进 orphans，由调用方如实汇报，不静默吞掉。
 * @returns {{cuts:boolean[], orphans:number[]}}
 */
export function balanceCutsLocal(session, opts) {
  const o = opts || {}
  const tolerant = o.tolerant === true
  const stopAt = Number.isInteger(o.stopAtIdx) ? o.stopAtIdx : -1
  const nodes = (session && session.surface && session.surface.nodes) || []
  const bySeq = (session && session.eventBySeq) || new Map()
  const events = (session && session.events) || []
  const find = (seq) => {
    if (bySeq.has(seq)) return bySeq.get(seq)
    if (events[seq] && Number(events[seq].seq) === seq) return events[seq]
    for (const e of events) if (e && Number(e.seq) === seq) return e
    throw new Error('tool-pairing balance: surface seq ' + seq + ' has no matching session event (corrupt surface)')
  }
  const cuts = [true]
  const orphans = []
  let inProgress = 0
  const limit = stopAt >= 0 ? Math.min(stopAt, nodes.length - 1) : nodes.length - 1
  for (let i = 0; i <= limit; i++) {
    const seq = nodes[i]
    const delta = eventDelta(find(seq))
    if (tolerant && delta < 0 && inProgress + delta < 0) {
      // 孤儿结果：调用不在表面上，不产生在途增量；切点按无在途调用处理
      orphans.push(seq)
    } else {
      inProgress += delta
      if (inProgress < 0) {
        throw new Error('tool-pairing balance: tool/result at surface seq ' + seq + ' has no matching tool-call (corrupt surface)')
      }
    }
    cuts.push(inProgress === 0)
  }
  return { cuts, orphans }
}

// ── A1 每轮摘录条目 ─────────────────────────────────────────────────────────

/** 取最后一个「有文本」的步骤（末步常是纯工具调用，没有文本） */
function pickLastStepText(steps) {
  const list = steps || []
  for (let i = list.length - 1; i >= 0; i--) {
    const s = list[i]
    if (s && String(s.text || '').trim()) return String(s.text)
  }
  return ''
}

function choiceText(c) {
  const opts = (c.options || []).map((label, i) => String.fromCharCode(65 + i) + '. ' + label).join(' / ')
  const ans = (c.selected && c.selected.length) ? c.selected.join('、') : (c.custom || '（未选）')
  return '问：' + (c.question || c.header || '（提问）') + '\n'
    + '选项：' + (opts || '（无）') + '\n'
    + '答：' + ans
}

/**
 * 收集 ask_user_question 的「提问 + 选项 + 选择」。
 *
 * 关键事实：这类答复在日志里是 `tool/result`（source.kind === 'tool'），**不是**
 * `user/message`，所以 buildTurnIndex 的 users 里没有它——只能靠 tool/call 的参数
 * （questions/options）+ tool/result 的答案（answers）配对还原，否则只剩一个 "B"。
 *
 * @param {Array} events
 * @returns {Map<number,Array<{seq:number,question:string,header:string,options:string[],selected:string[],custom:string}>>}
 */
export function collectChoices(events) {
  const list = events || []
  const calls = new Map()
  for (const e of list) {
    if (!e || e.type !== 'tool/call') continue
    const d = e.data || {}
    if (String(d.name || '') !== 'ask_user_question') continue
    const id = callIdOf(d)
    if (!id) continue
    const args = parseArguments(d.arguments)
    const qs = (args && Array.isArray(args.questions)) ? args.questions : []
    if (!qs.length) continue
    calls.set(id, { turn: num(d.turn), seq: num(e.seq), questions: qs })
  }
  const out = new Map()
  for (const e of list) {
    if (!e || e.type !== 'tool/result') continue
    const d = e.data || {}
    const call = calls.get(callIdOf(d))
    if (!call) continue
    const answers = extractAnswers(d)
    if (!answers.length) continue
    const arr = out.get(call.turn) || []
    call.questions.forEach((q, i) => {
      const ans = answers.find(a => q && q.id && a.id === q.id) || answers[i] || null
      if (!ans) return
      arr.push({
        seq: num(e.seq),
        question: String((q && (q.question || q.header)) || ''),
        header: String((q && q.header) || ''),
        options: ((q && q.options) || []).map(o => String((o && (o.label || o.value)) || '')),
        selected: (ans.selected || []).map(String),
        custom: String(ans.custom || ''),
      })
    })
    out.set(call.turn, arr)
  }
  return out
}

/** 从 tool/result 里挖出 answers 数组（宿主只落渲染后的文本，因此按 JSON 文本找） */
function extractAnswers(data) {
  const d = data || {}
  const texts = []
  const walk = (content) => {
    if (!Array.isArray(content)) return
    for (const c of content) {
      if (!c || typeof c !== 'object') continue
      if (typeof c.text === 'string') texts.push(c.text)
      if (Array.isArray(c.content)) walk(c.content)
    }
  }
  walk(d.message && d.message.content)
  if (typeof d.content === 'string') texts.push(d.content)
  const cands = [d.result, d.output, ...texts]
  for (const c of cands) {
    if (c && typeof c === 'object' && Array.isArray(c.answers)) return c.answers
    if (typeof c === 'string') {
      const s = c.trim()
      if (s.charAt(0) !== '{') continue
      try {
        const o = JSON.parse(s)
        if (o && Array.isArray(o.answers)) return o.answers
      } catch (e) {}
    }
  }
  return []
}

/**
 * A1：每轮摘录条目。
 *
 * @param {Map|object} turns
 *   - Map<turn, rec>：buildTurnIndex().turns
 *   - 或 { turns, turnSeqs, choices }：需要轮次顺序与选项配对时传这个（推荐）
 * @param {Map} marks readTurnMarks() 的返回值
 * @param {{hintTokens?:number, withTime?:boolean, langTokens?:Array}} opts
 * @returns {Array<{turn:number, subTurns:Array, lastStep:string, tokens:{user:number,step:number}, marks:object|null, hint?:boolean, precisFrom?:number, at?:number|null}>}
 */
export function buildTurnDigest(turns, marks, opts) {
  const o = opts || {}
  const hintTokens = Math.max(0, num(o.hintTokens))
  // 每个子代理截取的 token 上限。实测 closing message 平均 995 tok，全留会吃掉 6% 预算
  const subagentTokens = Math.max(0, num(o.subagentTokens) || DEFAULT_SUBAGENT_TOKENS)
  const langTokens = o.langTokens
  const isIndex = !!turns && typeof turns === 'object' && turns.turns instanceof Map
  const map = isIndex ? turns.turns : (turns instanceof Map ? turns : new Map())
  const choices = (isIndex && turns.choices instanceof Map) ? turns.choices : new Map()
  const turnSeqs = (isIndex && Array.isArray(turns.turnSeqs)) ? turns.turnSeqs : []
  /**
   * 子代理元数据：childId → { no:'S1', useCount, lastUsedAt, activations }
   * 由 turn-digest 的 index.subagents 提供；拿不到时按出现顺序临时编号。
   */
  const subMeta = new Map()
  // 子代理开关：关闭时连名录、发起行都不出（整个子系统不在产物里露面）
  const includeSubs = o.includeSubagents !== false
  const skipDone = o.subagentSkipDone === true
  const subList = (isIndex && includeSubs && Array.isArray(turns.subagents)) ? turns.subagents : []
  for (const s of subList) if (s && s.childId) subMeta.set(String(s.childId), s)
  const nowMs = num(o.now) || Date.now()
  // 轮次开始时刻（turn/start 事件时间）：产物块头带时间用，旧索引没有 at 就是 0（不显示）
  const seqAt = new Map()
  for (const x of turnSeqs) if (x && x.turn !== undefined) seqAt.set(Number(x.turn), num(x.at))

  const order = []
  const seen = new Set()
  for (const ts of turnSeqs) {
    if (!map.has(ts.turn) || seen.has(ts.turn)) continue
    seen.add(ts.turn)
    order.push(ts.turn)
  }
  for (const t of map.keys()) if (!seen.has(t)) { seen.add(t); order.push(t) }
  order.sort((a, b) => a - b)

  const out = []
  for (const turn of order) {
    const rec = map.get(turn) || {}
    const subTurns = []
    // 规则 1：该轮全部真人用户消息，按顺序编号 12.1 / 12.2 …，全保留、不截断、不取最后一条
    let seqNo = 0
    let rawUser = 0
    for (const u of rec.users || []) {
      const text = String(u == null ? '' : u)
      if (!text.trim()) continue
      seqNo++
      subTurns.push({ idx: turn + '.' + seqNo, text, kind: 'user' })
      rawUser += tok(text, langTokens)
    }
    // 规则 2：ask_user_question 的答复 → kind:'choice'，保留提问 + 选项 + 选择三行
    for (const c of choices.get(turn) || []) {
      seqNo++
      const text = choiceText(c)
      subTurns.push({ idx: turn + '.' + seqNo, text, kind: 'choice' })
      rawUser += tok(text, langTokens)
    }
    // 规则 3：末步 = 最后一个「含文本」的 step
    const lastStep = pickLastStepText(rec.steps)
    const stepTokens = tok(lastStep, langTokens)
    const mark = (marks && typeof marks.get === 'function') ? (marks.get(turn) || null) : null

    // 规则 5：precis 轮用 precis 长度（省预算），并记下原长
    let userTokens = rawUser
    let precisFrom
    if (mark && mark.op === 'precis' && mark.precis) {
      userTokens = tok(mark.precis, langTokens)
      precisFrom = rawUser
    }

    const entry = { turn, at: num(seqAt.get(turn)), subTurns, lastStep, tokens: { user: userTokens, step: stepTokens }, marks: mark }
    /**
     * 本轮「发起」了哪些子代理（主会话在第几步拉起谁）。
     * 与用户发言 / 末步汇报同级的一条主线事件：坐标准确、每行只 ~10 tok，
     * 所以**每个发起点都留**，不随档位丢弃 —— 它回答的是「这条长线任务用过子代理吗」。
     */
    const spawns = []
    for (const s of subList) {
      if (num(s.atTurn) !== turn) continue
      spawns.push({
        no: s.no ? ('S' + s.no) : '',
        childId: String(s.childId || ''),
        label: String(s.label || ''),
        step: num(s.atStep) || 0,
        useCount: num(s.useCount) || 1,
        lastUsedAt: num(s.lastUsedAt) || 0,
      })
    }
    if (spawns.length) entry.spawns = spawns
    // 子代理：closing message 在这里就截到 subagentTokens，避免渲染时再算一次。
    // 同一轮可能被注入多次（重启激活 → 新的 closing），**只留最后一次**。
    if (includeSubs && rec.subagents && rec.subagents.length) {
      const byChild = new Map()
      for (const a of rec.subagents) {
        const cid = String(a.childId || '')
        byChild.set(cid || ('#' + byChild.size), a)
      }
      entry.subagents = [...byChild.values()]
        .filter(x => !skipDone || !isDoneOnly(x.closing))
        .map(a => {
        const cid = String(a.childId || '')
        const meta = subMeta.get(cid) || {}
        const lastUsedAt = num(meta.lastUsedAt) || num(a.time) || 0
        const no = meta.no ? ('S' + meta.no) : String(a.no || '')
        const smark = (no && marks && typeof marks.get === 'function') ? (marks.get(no) || null) : null
        const rawText = String(a.closing || '').replace(/\s*\n+\s*/g, ' ')
        const rawTokens = Math.round(tok(rawText, langTokens))
        let text = ''
        let subPrecisFrom
        if (smark && smark.op === 'fold') {
          text = '（已折叠）' + (smark.reason || '无需再回顾') + (no ? '；原文 @sub:' + no : '')
        } else if (smark && smark.op === 'precis' && smark.precis) {
          text = clipToTokens(String(smark.precis).replace(/\s*\n+\s*/g, ' '), subagentTokens, langTokens)
          if (rawTokens > 0) subPrecisFrom = rawTokens
        } else if (smark && smark.op === 'keep') {
          text = rawText
        } else {
          text = clipToTokens(rawText, subagentTokens, langTokens)
        }
        return {
          no,
          childId: cid,
          atStep: num(a.atStep) || 0,
          label: a.label || meta.label || '',
          mode: a.mode || meta.mode || '',
          model: meta.model || '',
          useCount: num(meta.useCount) || 1,
          lastUsedAt,
          daysAgo: lastUsedAt ? Math.max(0, (nowMs - lastUsedAt) / 86400000) : null,
          text,
          rawTokens,
          precisFrom: subPrecisFrom,
          markOp: smark ? smark.op : '',
        }
      })
    }
    // 规则 4：用户话超 hintTokens → hint 标记（供 P0，本批只算不渲染）。
    // 判据用「原始用户话」而不是 precis 后的长度：hint 说的是原文太长。
    if (hintTokens > 0 && rawUser > hintTokens) entry.hint = true
    if (precisFrom !== undefined) entry.precisFrom = precisFrom
    if (o.withTime) {
      const ts = turnSeqs.find(x => x.turn === turn)
      entry.at = num(rec.time || (ts && ts.time)) || null
    }
    out.push(entry)
  }
  return out
}

// ── A2 预算分配 ─────────────────────────────────────────────────────────────

function dropRanges(turns) {
  const sorted = turns.slice().sort((a, b) => a - b)
  const out = []
  for (const t of sorted) {
    const last = out[out.length - 1]
    if (last && t === last.to + 1) last.to = t
    else out.push({ from: t, to: t })
  }
  return out
}

/**
 * A2：预算分配。
 *
 *   dynamic        两轮分配：① 先锁最近 fullCap(=5) 轮「全文」（用户话 + 末步）
 *                  → ② 剩余预算从次新轮倒序给「座位」（只留用户话）
 *                  → ③ 更早的轮次丢弃（只留轮次号区间）
 *   trunc-dynamic  同上，但只作用于最近 10 轮，更早的直接丢弃
 *   trunc          不降级，只装完整轮；装不下就丢
 *
 * 座位用该轮**实际 token**（不是均值）——用户话 p50 约 23 tok、max 5,113 tok，
 * 用均值会把边界算错。
 *
 * ⚠ v13 修订（实测推翻原设计）：原先是「座位先占，剩余升级末步」，实测在
 *   c9bda5f5（82 轮 / 249k tok）上 73 轮用户话把 15k 预算吃光 → 全文数 0，
 *   模型一个末步都看不到，比丢几轮用户话糟糕得多。用户话与末步是**并列核心**，
 *   不是「用户话优先、末步次之」，所以改成近轮全文优先。
 *
 * 边界约定（本实现的取舍，如实记录）：
 *   - 连最新一轮的全文都装不下 → 该轮退一步只留用户话（若用户话也装不下则丢弃）
 *   - 全文从最新轮向旧轮连续进行，遇到第一个装不下的就停（保证「末尾连续全文轮」）
 *   - atLimit：dynamic = 全文数已压到下限（≤fullCap）**且确实发生了降级或丢弃**；
 *              trunc-dynamic = 发生了窗口截断或轮内降级；trunc 恒 false
 *     （旧实现写成 `fullCount >= fullCap`，方向反了：全文数充足时反而误报，
 *       全文数 0 的真退化却不报）
 *
 * @param {Array} entries buildTurnDigest 结果
 * @param {number} B 预算（tokens）
 * @param {'dynamic'|'trunc-dynamic'|'trunc'} mode
 * @param {{fullCap?:number, window?:number}} opts
 * @returns {{seats:Array<{turn:number,level:string,tokens:number}>, fullCount:number, seatCount:number, dropped:Array<{from:number,to:number}>, used:number, remaining:number, atLimit:boolean, overBudget:boolean}}
 */
/** 某一轮在指定档位下的 token 口径（与 ①②③④ 里的算法保持一致） */
function tokensAtLevel(e, level) {
  const u = num(e && e.tokens && e.tokens.user)
  const s = num(e && e.tokens && e.tokens.step)
  if (level === 'full') return u + s
  if (level === 'userOnly') return u
  if (level === 'skeleton') return Math.min(u, SKEL_USER_CAP) + Math.min(s, SKEL_STEP_CAP)
  return 0
}

/**
 * 轮次标记对分配结果的覆盖（v17）。
 *
 *   fold → 降到「一行描述」（skeleton）：已完成/被推翻的轮次不该占全文预算
 *   keep → 升到 full（只从剩余预算里升，装不下就保原级并计入 keepShort）
 *
 * 只升不救：已经被 dropped 的轮次不去捞回来 —— 丢弃段必须保持「最前面连续」，
 * 中间捞一轮会让单区间校验（② 能形成单个连续区间）失败。
 *
 * @returns {{used:number, foldApplied:number, keepApplied:number, keepShort:number[]}}
 */
function applyMarkOverrides(seats, entries, budget, marks) {
  const out = { used: 0, foldApplied: 0, foldMarked: 0, keepApplied: 0, keepShort: [] }
  for (const s of seats) out.used += num(s.tokens)
  if (!marks || typeof marks.get !== 'function') return out
  const byTurn = new Map((entries || []).map(e => [e.turn, e]))

  // ① fold：降到「一行」——骨架与只留用户话取更省的那个，退还差额
  //    （用户话极短、末步超长的轮次，userOnly 比 skeleton 还便宜）
  for (const s of seats) {
    const mk = marks.get(s.turn)
    if (!mk || mk.op !== 'fold') continue
    if (s.level === 'dropped') continue
    const e = byTurn.get(s.turn)
    if (!e) continue
    const skelTok = tokensAtLevel(e, 'skeleton')
    const userTok = tokensAtLevel(e, 'userOnly')
    const target = skelTok <= userTok ? 'skeleton' : 'userOnly'
    const after = Math.min(skelTok, userTok)
    const before = num(s.tokens)
    s.markOp = 'fold'
    out.foldMarked++
    if (after >= before) continue
    s.level = target
    s.tokens = after
    out.used -= (before - after)
    out.foldApplied++
  }

  // ② keep：按剩余预算升到全文；不够就留在原级（不破坏丢弃段连续性）
  for (const s of seats) {
    const mk = marks.get(s.turn)
    if (!mk || mk.op !== 'keep') continue
    const e = byTurn.get(s.turn)
    if (!e) continue
    if (s.level === 'full') { s.markOp = 'keep'; out.keepApplied++; continue }
    if (s.level === 'dropped') { out.keepShort.push(s.turn); continue }
    const want = tokensAtLevel(e, 'full')
    const delta = want - num(s.tokens)
    if (delta <= 0) { s.level = 'full'; s.tokens = want; s.markOp = 'keep'; out.keepApplied++; continue }
    if (out.used + delta <= budget) {
      s.level = 'full'
      s.tokens = want
      s.markOp = 'keep'
      out.used += delta
      out.keepApplied++
    } else {
      out.keepShort.push(s.turn)
    }
  }
  return out
}

export function applyBudget(entries, B, mode, opts) {
  const o = opts || {}
  const budget = Math.max(0, num(B))
  const m = (mode === 'trunc' || mode === 'trunc-dynamic') ? mode : 'dynamic'
  const fullCap = Math.max(1, Math.floor(num(o.fullCap) || DEFAULT_FULL_CAP))
  const window = Math.max(1, Math.floor(num(o.window) || DEFAULT_WINDOW))

  const list = (entries || []).slice().sort((a, b) => a.turn - b.turn)
  let pool = list
  const windowDropped = []
  if (m === 'trunc-dynamic' && list.length > window) {
    for (const e of list.slice(0, list.length - window)) windowDropped.push(e.turn)
    pool = list.slice(list.length - window)
  }

  const seats = []
  const dropped = []
  let used = 0
  let seatFrom = pool.length

  if (m === 'trunc') {
    for (let i = pool.length - 1; i >= 0; i--) {
      const e = pool[i]
      const t = num(e.tokens && e.tokens.user) + num(e.tokens && e.tokens.step)
      if (used + t <= budget) {
        seats.unshift({ turn: e.turn, level: 'full', tokens: t })
        used += t
        seatFrom = i
      } else if (seats.length === 0) {
        seats.unshift({ turn: e.turn, level: 'full', tokens: t })
        used += t
        seatFrom = i
      } else break
    }
  } else {
    // ── 阶梯分配：skeleton(骨架) → userOnly(用户话) → full(用户话+末步) ──
    //
    // v13-2 重写。原实现是「座位预留 + 全文优先」，实测在用户话本身就超预算的
    // 会话上会退化成截断：61de73cc 用户话总量 20,282 > 15,000，全文先吃掉 11.7k，
    // 座位只剩 3.3k → 丢 47 轮（超过一半），和 trunc-dynamic 没区别。
    //
    // 现在：先用最低成本的「骨架」保住**每一轮**（不漏轮次），再把剩余预算从
    // 最新轮倒序逐级升级。这样预算紧时得到「近期全文 + 中期用户话 + 早期骨架」，
    // 而不是「后半段全留 + 前半段全丢」。
    const userOf = (e) => num(e.tokens && e.tokens.user)
    const stepOf = (e) => num(e.tokens && e.tokens.step)
    const skelOf = (e) => Math.min(userOf(e), SKEL_USER_CAP) + Math.min(stepOf(e), SKEL_STEP_CAP)

    const levels = new Array(pool.length).fill('dropped')
    let keepFrom = pool.length   // 有骨架保底的最旧索引

    // ① 骨架保底：从最新轮倒序装，装不下的更早轮次才 dropped
    for (let i = pool.length - 1; i >= 0; i--) {
      const c = skelOf(pool[i])
      if (used + c <= budget) { levels[i] = 'skeleton'; used += c; keepFrom = i }
      else break
    }

    // ② 剩余预算 60% 给近期轮次升「全文」
    const avail = Math.max(0, budget - used)
    const fullPool = avail * FULL_POOL_RATIO
    let usedFull = 0
    let upFullFrom = pool.length
    for (let i = pool.length - 1; i >= keepFrom; i--) {
      const e = pool[i]
      const delta = userOf(e) + stepOf(e) - skelOf(e)
      if (delta <= 0) { levels[i] = 'full'; upFullFrom = i; continue }   // 短轮骨架≈全文，直接给满
      if (usedFull + delta <= fullPool) { levels[i] = 'full'; usedFull += delta; upFullFrom = i }
      else break
    }

    // ③ 剩余预算继续从「首个未升满的轮次」往旧升「用户话」
    //    装不下的轮次只跳过、不 break —— 否则一个超长用户话会把后面几十个小轮全连坐
    const userRest = avail - usedFull
    let usedUser = 0
    for (let i = upFullFrom - 1; i >= keepFrom; i--) {
      const e = pool[i]
      const delta = userOf(e) - Math.min(userOf(e), SKEL_USER_CAP)
      if (delta <= 0) { levels[i] = 'userOnly'; continue }
      if (usedUser + delta <= userRest) { levels[i] = 'userOnly'; usedUser += delta }
    }
    used += usedFull + usedUser

    // ④ 仍有剩余就继续往旧升「全文」（把 ② 因为 60% 分池而没升完的补上）
    let leftover = Math.max(0, budget - used)
    for (let i = upFullFrom - 1; i >= keepFrom && leftover > 0; i--) {
      const e = pool[i]
      const cur = levels[i] === 'userOnly' ? userOf(e) : skelOf(e)
      const delta = userOf(e) + stepOf(e) - cur
      if (delta <= 0) { levels[i] = 'full'; continue }
      if (delta <= leftover) { levels[i] = 'full'; leftover -= delta; used += delta }
    }

    // ④ 生成 seats（按轮次正序 push）
    for (let i = 0; i < pool.length; i++) {
      const e = pool[i]
      const lv = levels[i]
      const tk = lv === 'full' ? userOf(e) + stepOf(e)
        : lv === 'userOnly' ? userOf(e)
          : lv === 'skeleton' ? skelOf(e) : 0
      seats.push({ turn: e.turn, level: lv, tokens: tk })
      if (lv === 'dropped') dropped.push(e.turn)
    }
    seatFrom = 0   // 已自行处理 dropped，后续补集循环不再执行
  }

  for (let i = seatFrom - 1; i >= 0; i--) {
    dropped.push(pool[i].turn)
    seats.unshift({ turn: pool[i].turn, level: 'dropped', tokens: 0 })
  }
  for (const t of windowDropped) dropped.push(t)
  for (let i = windowDropped.length - 1; i >= 0; i--) {
    seats.unshift({ turn: windowDropped[i], level: 'dropped', tokens: 0 })
  }

  // ⑤ 标记覆盖（v17）：fold 降到一行描述，keep 优先保全文
  const mkRes = applyMarkOverrides(seats, pool, budget, (o.marks instanceof Map) ? o.marks : null)
  used = mkRes.used

  const fullCount = seats.filter(s => s.level === 'full').length
  const skeletonCount = seats.filter(s => s.level === 'skeleton').length
  const userOnlyCount = seats.filter(s => s.level === 'userOnly').length
  const seatCount = seats.filter(s => s.level !== 'dropped').length
  const overBudget = used > budget
  // atLimit = 「再压就只剩骨架了」：
  //   dynamic 下连保底 fullCap 轮全文都升不上去，才算到极限（骨架不算极限，
  //   它本来就是为「预算不够时的全轮覆盖」设计的）；另外丢了轮次也算。
  //   显式 fold 的轮次是「有意折成一行」，不算压不下去，否则模型一折叠就误报到极限。
  //   ⚠ 还要排除「轮数本来就少于 fullCap」：那时全文数小于 fullCap 是没得压，
  //     不是压不下去。少了 hasUpgradable 这一项，3 轮全全文也会报「已到模式极限」。
  let atLimit = false
  if (m === 'dynamic') {
    const upgraded = fullCount + mkRes.foldApplied
    const hasUpgradable = seats.length > upgraded
    atLimit = hasUpgradable && upgraded < fullCap
    if (dropped.length > 0) atLimit = true
  }
  else if (m === 'trunc-dynamic') atLimit = windowDropped.length > 0 || dropped.length > 0 || skeletonCount > mkRes.foldApplied

  return {
    seats,
    fullCount,
    userOnlyCount,
    skeletonCount,
    seatCount,
    dropped: dropRanges(dropped),
    used,
    remaining: budget - used,
    atLimit,
    overBudget,
    markApplied: { fold: mkRes.foldApplied, foldMarked: mkRes.foldMarked, keep: mkRes.keepApplied, keepShort: mkRes.keepShort },
  }
}

// ── A3 append / recompact 决策 ──────────────────────────────────────────────

/** 表面里第一个 >= seq 的节点 */
function firstSurfaceAtOrAfter(nodes, seq) {
  for (const s of nodes) if (s >= seq) return s
  return null
}

/**
 * A3：决定这次是「接着已有的压缩往后追加」还是「从头重算」。
 *
 * 只看 idx.compactions 的最后一条（不遍历全文）。
 *   prevTokens + 新增 ≤ B → append，startSeq = prevSeqTo + 1
 *   超了                 → recompact，startSeq = surface[0]
 *   没有历史压缩          → append，startSeq = surface[0]
 *
 * ⚠ 日志 seq 是稀疏的（会跳号），`prevSeqTo + 1` 往往不是表面节点。
 * 因此额外给出 `startSeqResolved`（第一个 > prevSeqTo 的真实表面节点），
 * 批次 3 落 compactRegion 时必须用它，别直接用 startSeq。
 *
 * @param {object} idx buildTurnIndex 结果，可额外带 `surface:number[]`（表面 seq 有序数组）
 * @param {Array|object} entries 摘要条目数组，或 applyBudget 的返回值（用它才能拿到 used）
 * @param {number} budget
 * @returns {{action:'append'|'recompact', startSeq:number, endSeq:number, prevSeqTo:number|null, prevTokens:number, startSeqResolved:number|null, addedTokens:number, endTurn:number|null}}
 */
export function planCompaction(idx, entries, budget) {
  const comps = (idx && Array.isArray(idx.compactions)) ? idx.compactions : []
  const last = comps.length ? comps[comps.length - 1] : null
  const surface = (idx && Array.isArray(idx.surface)) ? idx.surface : []
  const turnSeqs = (idx && Array.isArray(idx.turnSeqs)) ? idx.turnSeqs : []
  const isDigest = Array.isArray(entries)

  let kept
  let added
  if (isDigest) {
    kept = entries
    added = entries.reduce((a, e) => a + num(e.tokens && e.tokens.user) + num(e.tokens && e.tokens.step), 0)
  } else {
    const seats = (entries && Array.isArray(entries.seats)) ? entries.seats : []
    kept = seats.filter(s => s.level !== 'dropped')
    added = num(entries && entries.used)
  }

  const turns = kept.map(e => num(e.turn)).filter(t => t > 0)
  const endTurn = turns.length ? Math.max(turns[0], ...turns) : null
  const ts = endTurn === null ? null : turnSeqs.find(x => x.turn === endTurn)
  const rawEnd = ts ? num(ts.end) : 0
  let endSeq = rawEnd
  if (surface.length && rawEnd > 0) {
    let best = null
    for (const s of surface) if (s <= rawEnd && (best === null || s > best)) best = s
    endSeq = best === null ? surface[0] : best
  } else if (surface.length) {
    endSeq = surface[surface.length - 1]
  }

  const prevSeqTo = last ? num(last.seqTo) : null
  const prevTokens = last ? num(last.tokens) : 0
  let action = 'append'
  if (last && prevTokens + added > Math.max(0, num(budget))) action = 'recompact'

  let startSeq
  if (!last) startSeq = surface.length ? surface[0] : (ts ? num(ts.start) : 0)
  else if (action === 'append') startSeq = prevSeqTo + 1
  else startSeq = surface.length ? surface[0] : (ts ? num(ts.start) : 0)

  let startSeqResolved = null
  if (action === 'append' && last) startSeqResolved = firstSurfaceAtOrAfter(surface, startSeq)
  else if (startSeq > 0) startSeqResolved = startSeq

  return {
    action,
    startSeq,
    endSeq,
    prevSeqTo,
    prevTokens,
    startSeqResolved,
    addedTokens: added,
    endTurn,
  }
}

// ── A4 尾锚定选区（复刻 region.ts selectCompactableRange）──────────────────

/**
 * 复刻 `compaction-basic/src/region.ts` 的 `selectCompactableRange`。
 *
 * 逐行对照原实现：
 *   1. pricedNodes 为空 → null
 *   2. surface 与 measurement 的 seq 序列必须完全一致，否则抛错（同原文案）
 *   3. 先跳过受保护的初始 system/message（firstIdx = 0 或 1）
 *   4. 从末尾往前累加 tokens，到 ≥ retainTokens 的那个下标就是 keepFromIdx
 *   5. keepFromIdx <= firstIdx → null
 *   6. 往前回退到 toolPairingBalancedBefore 为真的切点；到 firstIdx → null
 *   7. 返回 { start: surface[firstIdx], end: surface[keepFromIdx - 1] }
 *
 * 与原实现的差异（如实说明）：
 *   - 原实现用 session 的权威 TokenMeasurement（provider 路由计价）与本会话表面对象；
 *     这里用 measureSurface 的 estimateTokens 估值 + 从日志重建的表面。token 数值与
 *     provider 计价不同，因此 keepFromIdx 可能相差几个节点（retainTokens 边界附近）。
 *   - 原实现有 generation 级增量缓存；这里每次现折叠（节点数 ≤ 数千，开销可忽略）。
 *   - 其余算法与边界条件（null 条件、抛错条件）一致。
 *
 * @param {{surface:{nodes:number[]}, eventBySeq?:Map, events?:Array}} session 表面会话
 * @param {{nodes:Array<{seq:number,tokens:number}>}} measurement
 * @param {number} retainTokens
 * @returns {{start:number, end:number}|null}
 */
export function selectCompactableRangeLocal(session, measurement, retainTokens) {
  const priced = (measurement && Array.isArray(measurement.nodes)) ? measurement.nodes : []
  if (priced.length === 0) return null

  const nodes = (session && session.surface && session.surface.nodes) || []
  if (nodes.length !== priced.length || nodes.some((seq, i) => seq !== priced[i].seq)) {
    throw new Error('compaction: token-meter surface does not match the current session surface')
  }
  // 当前 DSH：surface[0] 若是受保护的初始 system/message，压选区从下一个节点开始
  // （与 compaction-basic 的 systemHead / selectCompactableRange 同口径）。
  let head = null
  try {
    if (typeof session.eventAt === 'function') head = session.eventAt(nodes[0])
    if (!head && session.eventBySeq && typeof session.eventBySeq.get === 'function') head = session.eventBySeq.get(nodes[0])
  } catch (e) {}
  const firstIdx = head && head.type === 'system/message' ? 1 : 0

  const retain = Math.max(0, num(retainTokens))
  let accumulated = 0
  let keepFromIdx = priced.length
  for (let i = priced.length - 1; i >= 0; i--) {
    accumulated += num(priced[i].tokens)
    keepFromIdx = i
    if (accumulated >= retain) break
  }
  if (keepFromIdx <= firstIdx) return null

  const { cuts } = balanceCutsLocal(session, { tolerant: true })
  while (keepFromIdx > firstIdx) {
    if (cuts[keepFromIdx] === true) break
    keepFromIdx--
  }
  if (keepFromIdx <= firstIdx) return null

  return { start: nodes[firstIdx], end: nodes[keepFromIdx - 1] }
}

// ── precis 分级校验（与 turn-marks 同口径）──────────────────────────────────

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

function containsPath(text, p) {
  if (String(text).indexOf(p) >= 0) return true
  const norm = (x) => String(x).replace(/\\/g, '/')
  return norm(text).indexOf(norm(p)) >= 0
}

/**
 * precis 分级校验：路径必保（error）／报错码与数值只警告（warning）／必须短 30%（error）。
 * @param {string} source 原始用户话
 * @param {string} precis 重述正文
 * @param {(text:string)=>number} tokenOf token 估算函数
 * @returns {{ok:boolean, errors:string[], warnings:string[], sourceTokens:number, precisTokens:number}}
 */
export function validatePrecis(source, precis, tokenOf) {
  const errors = []
  const warnings = []
  const src = String(source || '')
  const pre = String(precis || '')
  if (!pre.trim()) {
    return { ok: false, errors: ['precis 为空'], warnings, sourceTokens: tok(src), precisTokens: 0 }
  }
  const paths = extractPaths(src)
  const missingPaths = paths.filter(p => !containsPath(pre, p))
  if (missingPaths.length) errors.push('precis 缺少必保文件路径：' + missingPaths.join('  '))

  const st = typeof tokenOf === 'function' ? tokenOf(src) : tok(src)
  const pt = typeof tokenOf === 'function' ? tokenOf(pre) : tok(pre)
  if (pt > st * 0.7) errors.push('precis 不够短：约 ' + pt + ' tok，原文约 ' + st + ' tok（需短 30% 以上）')

  const codes = []
  for (const c of (src.match(/\b[A-Z][A-Z0-9_]{5,}\b/g) || [])) if (codes.indexOf(c) < 0) codes.push(c)
  const missingCodes = codes.filter(c => pre.indexOf(c) < 0)
  if (missingCodes.length) warnings.push('全大写报错码未保留（不阻断）：' + missingCodes.join(', '))

  const nums = (src.match(/\d+(?:\.\d+)?/g) || []).length
  if (nums > 0 && !new RegExp('(?:另有\\s*)?' + nums + '\\s*处数值').test(pre)) {
    warnings.push('原文另有 ' + nums + ' 处数值，precis 未写「另有 ' + nums + ' 处数值」')
  }
  return { ok: errors.length === 0, errors, warnings, sourceTokens: st, precisTokens: pt }
}

// ── dryRun 全链路 ───────────────────────────────────────────────────────────

function entryRawUserTokens(entry, langTokens) {
  let n = 0
  for (const s of (entry && entry.subTurns) || []) n += tok(s.text, langTokens)
  return n
}

/** 一轮「压缩前」的全量 token：全部用户话 + 该轮所有有文本的 step（不是只算末步） */
function entryFullTokens(entry, rec, langTokens) {
  let n = entryRawUserTokens(entry, langTokens)
  for (const s of (rec && rec.steps) || []) n += tok(s && s.text, langTokens)
  return n
}

/**
 * 计算一次压缩计划（批次 3 的唯一链路）。
 *
 * 把 buildSurface → buildTurnDigest → applyBudget → planCompaction → 选区 → 五条校验
 * 串起来，返回**结构化状态**（entries / seatPlan / plan / checks …）与 dryRun 同款 data。
 * 纯函数：只吃 events/marks/配置，不写任何东西。
 *
 * `runDryRun` 与 `memory_compress_commit(dryRun:false)` 都调用它，保证「预演看到的」
 * 与「真写入算的」是同一份计划。
 *
 * @param {object} input
 *   { sid, events, marks, index?, mode?, budget?, hintTokens?, retainTokens?, fullCap?, window?, langTokens? }
 * @returns {object} 计划状态（含 data）
 */
function computePlanOnce(input) {
  const o = input || {}
  const events = o.events || []
  const marks = (o.marks instanceof Map) ? o.marks : new Map()
  const sid = String(o.sid || '')
  const mode = (o.mode === 'trunc' || o.mode === 'trunc-dynamic') ? o.mode : 'dynamic'
  // budget = 分配给座位的预算；displayBudget = 对外展示的预算（写路径会为渲染开销预留，
  // 展示仍报用户配置的 15,000）。dryRun 不传 displayBudget → 两者相同，行为不变。
  const budget = Math.max(0, num(o.budget) || 15000)
  const displayBudget = Math.max(0, num(o.displayBudget) || budget)
  // 原生全前缀模式：批次 3 的 compactNow 压 [首个可压表面节点, cutoff]（surface[0] 若是受保护的初始 system/message 则跳过），
  // 中间轮次「丢弃」不构成切洞（前缀连续性只对 append 区间控制有意义，批次 4）。
  const nativeFullRange = o.nativeFullRange === true
  const hintTokens = Math.max(0, num(o.hintTokens) || 0)
  const retainTokens = Math.max(0, num(o.retainTokens) || 0)
  const langTokens = o.langTokens
  const index = o.index || buildTurnIndex(events)

  const surface = buildSurface(events)

  // 受保护的初始 system/message 不进入压缩规划：引擎选区会跳过它，
  // 也不能在「轮次是否还在表面上」的判断里被当成旧的轮次残留。
  const headEv = surface.nodes.length ? surface.eventBySeq.get(surface.nodes[0]) : null
  const firstSurfaceIdx = headEv && headEv.type === 'system/message' ? 1 : 0
  const compactSurface = surface.nodes.slice(firstSurfaceIdx)

  // 只保留「还在表面上」的轮次：已被上一次压缩替换掉的轮次不再参与重算
  const activeTurnSeqs = []
  for (const ts of index.turnSeqs) {
    const end = Number.isFinite(ts.end) ? ts.end : Infinity
    let hit = false
    for (const s of compactSurface) {
      if (s >= ts.start && s <= end) { hit = true; break }
    }
    if (hit) activeTurnSeqs.push(ts)
  }
  const activeTurns = new Set(activeTurnSeqs.map(x => x.turn))
  const turnsMap = new Map()
  for (const [t, rec] of index.turns) if (activeTurns.has(t)) turnsMap.set(t, rec)

  const choices = collectChoices(events)
  const digestInput = { turns: turnsMap, turnSeqs: activeTurnSeqs, choices, subagents: index.subagents }
  const entries = buildTurnDigest(digestInput, marks, {
    hintTokens, langTokens, withTime: false,
    subagentTokens: o.subagentTokens,
    includeSubagents: o.includeSubagents,
    subagentSkipDone: o.subagentSkipDone,
    now: o.now,
  })
  // marks 传进分配层：fold / keep 在这里真正生效（precis 已在 buildTurnDigest 缩短 user 长度）
  const seatPlan = applyBudget(entries, budget, mode, { fullCap: o.fullCap, window: o.window, marks })

  const activeIndex = {
    turns: turnsMap,
    turnSeqs: activeTurnSeqs,
    compactions: index.compactions,
    surface: compactSurface,
    maxTurn: index.maxTurn,
  }
  const plan = planCompaction(activeIndex, seatPlan, budget)

  const measured = measureSurface({ surface: { nodes: surface.nodes }, eventBySeq: surface.eventBySeq }, { langTokens })
  let range = null
  let rangeError = ''
  try {
    range = selectCompactableRangeLocal(
      { surface: { nodes: surface.nodes }, eventBySeq: surface.eventBySeq, events },
      measured,
      retainTokens,
    )
  } catch (e) {
    rangeError = String((e && e.message) || e)
  }

  // ── 五条校验（dryRun 只报；真写入必须五条全过）──────────────────────────
  const checks = []
  const warnings = []
  const folded = seatPlan.seats.filter(s => s.level !== 'dropped').map(s => s.turn)

  // ① 待折叠轮次都存在于日志
  {
    const known = new Set(index.turnSeqs.map(x => x.turn))
    const missing = folded.filter(t => !known.has(t))
    checks.push({
      name: '轮次存在',
      ok: entries.length > 0 && missing.length === 0,
      detail: entries.length === 0
        ? '没有可折叠的活跃轮次'
        : (missing.length ? '日志里找不到轮次：' + missing.join(', ') : '待折叠 ' + folded.length + ' 轮全部在日志中'),
    })
  }

  // ② 能形成单个连续区间（轮次丢弃只能是最前面的连续段，不能在中间切洞）
  {
    const sorted = folded.slice().sort((a, b) => a - b)
    const seats = seatPlan.seats
    let prefixOk = true
    let seenKept = false
    for (const s of seats) {
      if (s.level !== 'dropped') seenKept = true
      else if (seenKept) { prefixOk = false; break }
    }
    // 轮次号跳号只可能来自「空轮」（只有 turn/start + turn/end、没有任何表面节点），属良性
    const gaps = []
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i] !== sorted[i - 1] + 1) gaps.push(sorted[i - 1] + '→' + sorted[i])
    }
    const seqOk = num(plan.startSeq) > 0 && num(plan.endSeq) > 0 && plan.startSeq <= plan.endSeq
    // 原生全前缀模式下区间恒为 [首个可压表面节点, cutoff]，覆盖全部保留轮次，
    // 中间被丢弃的轮次只是「不写进摘要」，不构成区间切洞。
    const contiguityOk = nativeFullRange || prefixOk
    checks.push({
      name: '单区间',
      ok: sorted.length > 0 && contiguityOk && seqOk,
      detail: sorted.length === 0
        ? '没有轮次'
        : (!contiguityOk ? '丢弃的轮次不在最前面，区间会切洞'
          : (!seqOk ? '区间非法：' + plan.startSeq + '..' + plan.endSeq
            : 'seq ' + plan.startSeq + '..' + plan.endSeq + ' 覆盖连续 ' + sorted.length + ' 轮'
              + (nativeFullRange ? '（原生全前缀：中间丢弃不构成切洞）' : '')
              + (gaps.length ? '（跳号 ' + gaps.join(',') + ' 为空轮，无内容）' : ''))),
    })
  }

  // ③ 折叠边界不跨孤儿 tool-call
  {
    const window = range || (plan.startSeq > 0 ? { start: plan.startSeq, end: plan.endSeq } : null)
    let ok = false
    let detail = ''
    if (!window) detail = '没有可选区间'
    else {
      const startIdx = surface.nodes.indexOf(window.start)
      const endIdx = surface.nodes.indexOf(window.end)
      if (startIdx < 0 || endIdx < 0) {
        detail = '边界不在表面上：' + (startIdx < 0 ? 'start ' + window.start + ' ' : '') + (endIdx < 0 ? 'end ' + window.end : '')
      } else {
        try {
          // 只折叠到区间起点：窗口之外的孤儿结果不该影响本次判定（引擎也是惰性的）
          const { cuts, orphans } = balanceCutsLocal({ surface: { nodes: surface.nodes }, eventBySeq: surface.eventBySeq, events }, { tolerant: true, stopAtIdx: startIdx })
          let bal = 0
          let calls = 0
          let results = 0
          let innerOrphans = 0
          // 区间内的孤儿结果同样按「无主」处理：它的 tool-call 已被早先压缩移除，
          // 随本次区间一起被替换掉，不构成切点风险（真风险是「有 call 没 result」）。
          for (let i = startIdx; i <= endIdx; i++) {
            const e = surface.eventBySeq.get(surface.nodes[i])
            const d = eventDelta(e)
            if (e && e.type === 'assistant/message') calls += d
            else if (e && e.type === 'tool/result') results++
            if (d < 0 && bal + d < 0) { innerOrphans++; continue }
            bal += d
          }
          const headOk = cuts[startIdx] === true
          ok = headOk && bal === 0
          const orphanTotal = orphans.length + innerOrphans
          const orphanNote = orphanTotal
            ? '；' + orphanTotal + ' 处孤儿 tool/result（' + (orphans.length ? '起点前 ' + orphans.length + ' 处' : '') +
              (orphans.length && innerOrphans ? '、' : '') + (innerOrphans ? '区间内 ' + innerOrphans + ' 处' : '') +
              '），其 tool-call 已被早先压缩移除，按无主处理'
            : ''
          if (orphanTotal) warnings.push('工具配对：' + orphanTotal + ' 处孤儿 tool/result（起点前 ' + orphans.length + '，区间内 ' + innerOrphans + '），不影响本次区间')
          detail = ok
            ? '切点平衡（区间内 ' + calls + ' 个 tool-call / ' + results + ' 个 tool/result 全配对）' + orphanNote
            : (!headOk
              ? '起点前存在未完成的 tool-call' + orphanNote
              : '终点处仍有 ' + bal + ' 个 tool-call 未配对' + orphanNote)
        } catch (e) {
          detail = '表面被破坏：' + String((e && e.message) || e)
        }
      }
    }
    checks.push({ name: '工具配对', ok, detail })
  }

  // ④ precis 分级校验
  {
    const precisEntries = entries.filter(e => e.marks && e.marks.op === 'precis')
    if (!precisEntries.length) {
      checks.push({ name: 'precis', ok: true, detail: '无 precis 标记' })
    } else {
      const errs = []
      for (const e of precisEntries) {
        const rec = turnsMap.get(e.turn) || {}
        const source = (rec.users || []).join('\n')
        const v = validatePrecis(source, e.marks.precis, t => tok(t, langTokens))
        for (const x of v.errors) errs.push('轮次 ' + e.turn + '：' + x)
        for (const x of v.warnings) warnings.push('轮次 ' + e.turn + '：' + x)
      }
      checks.push({
        name: 'precis',
        ok: errs.length === 0,
        detail: errs.length ? errs.join('；') : precisEntries.length + ' 条 precis 全部通过（路径保留 + 短 30%）',
      })
    }
  }

  // ⑤ 压缩后确实比压缩前小（压缩前 = 全部用户话 + 该轮所有有文本的 step）
  let rawTotal = 0
  for (const e of entries) rawTotal += entryFullTokens(e, turnsMap.get(e.turn), langTokens)
  {
    const after = seatPlan.used
    checks.push({
      name: '体积收缩',
      ok: rawTotal > 0 && after < rawTotal,
      detail: rawTotal === 0 ? '没有内容' : fmt(rawTotal) + ' tok → ' + fmt(after) + ' tok',
    })
  }

  const passed = checks.filter(c => c.ok).length
  const markCount = { fold: 0, keep: 0, precis: 0 }
  let saved = 0
  for (const e of entries) {
    if (!e.marks || !e.marks.op) continue
    if (markCount[e.marks.op] !== undefined) markCount[e.marks.op]++
    if (e.marks.op === 'precis' && e.precisFrom !== undefined) saved += Math.max(0, e.precisFrom - e.tokens.user)
  }

  const comps = index.compactions || []
  const userOnlyCount = seatPlan.seats.filter(s => s.level === 'userOnly').length
  const skeletonCount = seatPlan.seats.filter(s => s.level === 'skeleton').length
  const droppedCount = seatPlan.seats.filter(s => s.level === 'dropped').length
  const compCount = comps.length + 1

  // 模型去留判断的前置闸门：零散跟随注入时不问模型（它无从判断哪些轮次信息可丢）
  const review = judgeReview(index && index.injections)
  if (!review.needed) for (const e of entries) if (e.hint) delete e.hint

  // 标记覆盖的结果要能看见：keep 装不下（预算不足或被丢弃段挡住）不能静默降级
  const markApplied = seatPlan.markApplied || { fold: 0, foldMarked: 0, keep: 0, keepShort: [] }
  if (markApplied.keepShort && markApplied.keepShort.length) {
    warnings.push('keep 未生效 ' + markApplied.keepShort.length + ' 轮（轮次 ' + markApplied.keepShort.join(',')
      + '）：预算不足或被丢弃段挡住，仍按方案分配')
  }

  const data = {
    sid,
    mode,
    budget: displayBudget,
    hintTokens,
    review,
    retainTokens,
    entries: entries.length,
    fullCount: seatPlan.fullCount,
    userOnlyCount,
    skeletonCount,
    droppedCount,
    seatCount: seatPlan.seatCount,
    rawTokens: rawTotal,
    seats: seatPlan.seats,
    dropped: seatPlan.dropped,
    used: seatPlan.used,
    remaining: seatPlan.remaining,
    atLimit: seatPlan.atLimit,
    overBudget: seatPlan.overBudget,
    plan,
    range,
    rangeError,
    surfaceNodes: surface.nodes.length,
    marks: markCount,
    markApplied,
    savedTokens: saved,
    checks,
    passed,
    ok: passed === 5,
    warnings,
  }

  return {
    data,
    events, marks, sid, mode, budget, hintTokens, retainTokens, langTokens,
    // ⑥ 轮次标记（产物块头）：默认显示「轮次」二字，默认不带时间
    turnMarks: o.turnMarks !== false,
    turnMarksTime: o.turnMarksTime === true,
    subagentTokens: Math.max(0, num(o.subagentTokens) || 150),
    subPoolTokens: Math.max(0, num(o.subPoolTokens) || 1500),
    includeSubagents: o.includeSubagents !== false,
    index, surface, measured, entries, choices, turnsMap, seatPlan, plan,
    range, rangeError, checks, warnings, rawTotal, passed, markCount, saved,
    comps, userOnlyCount, droppedCount, compCount,
    allocBudget: budget, displayBudget, nativeFullRange,
  }
}

/**
 * 计算一次压缩计划（对外入口）。
 *
 * `fitRender:true`（真写入用）：预算先分给座位、然后渲染量体积；若渲染文本超过
 * 用户配置的预算（标题、轮次前缀、末步标签都要占 token），就按超出量缩小座位预算
 * 重算，直到产物 ≤ 预算。展示预算始终是用户配置值。
 * dryRun 不传 fitRender → 单次计算，行为与上一批一致。
 *
 * @param {object} input 同 computePlanOnce，另支持 fitRender / nativeFullRange / displayBudget
 * @returns {object} 计划状态（fitRender 时额外带 renderText / renderTokens）
 */
export function computePlan(input) {
  const o = input || {}
  if (o.fitRender !== true) return computePlanOnce(o)
  const langTokens = o.langTokens
  const budget = Math.max(0, num(o.budget) || 15000)
  // 头部「已用/预算」的数字本身会随体积变长，留 40 tok 余量再判定
  const limit = Math.max(0, budget - 40)
  // 每轮迭代都复用同一份 turn 索引（18MB 日志 buildTurnIndex 是唯一较慢的一步）
  const index = o.index || buildTurnIndex(o.events || [])
  const evalAt = (alloc) => {
    const st = computePlanOnce({ ...o, index, budget: alloc, displayBudget: budget })
    const m = measureRender(st, langTokens)
    return { st, tokens: m.tokens, text: m.text }
  }
  // 先试满额：绝大多数会话一次就装得下（不动座位，行为与旧版一致）
  const top = evalAt(budget)
  if (top.tokens <= limit) { top.st.renderTokens = top.tokens; top.st.renderText = top.text; return top.st }
  // 装不下就二分：渲染体积对分配额单调，找「最大且装得下」的那个额度。
  // 旧实现是线性回退（每次减超出量），实测会把 alloc 冲过头 —— 子代理行、块头、
  // 名录这些固定开销它估算不到，结果一超就从「9 轮全文」掉到「0 全文 + 23 轮丢弃」。
  let lo = 0
  let hi = budget
  let best = null
  for (let i = 0; i < 9 && hi - lo > 48; i++) {
    const mid = Math.floor((lo + hi) / 2)
    const r = evalAt(mid)
    if (r.tokens <= limit) { best = r; lo = mid } else hi = mid
  }
  if (!best) best = evalAt(0)   // 连全丢都超：预算本身装不下头部+名录，交给上层提示
  const fin = measureRender(best.st, langTokens)
  best.st.renderTokens = Math.min(fin.tokens, best.tokens)
  best.st.renderText = fin.text
  return best.st
}

// ── 渲染（批次 3）：把计划渲染成给模型看的检查点正文 ─────────────────────────

/** 轮次区间文案：1–7（显示用 en dash，回读参数用 ASCII 连字符） */
function spanLabel(from, to) {
  return from === to ? String(from) : from + '–' + to
}

function pad2(n) { return n < 10 ? '0' + n : String(n) }

/** 绝对时间：YYYY-MM-DD HH:MM（压缩产物里跨天很常见，同日简写由调用方裁掉日期部分） */
function fmtAt(ms) {
  const t = num(ms)
  if (!t) return ''
  const d = new Date(t)
  if (!Number.isFinite(d.getTime())) return ''
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate())
    + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes())
}

/**
 * 块头：`■ 轮次 12 · 14:32`。
 * marks=false 去掉「轮次」二字（只留编号，省 token）；time 由调用方按「同日简写」算好传进来。
 */
function blockHead(label, mk, turn) {
  const t = (mk && typeof mk.timeOf === 'function' && mk.timeOf(turn)) || ''
  return '■ ' + (mk && mk.marks === false ? '' : '轮次 ') + label + (t ? ' · ' + t : '')
}

/** 一条「用户：…」主体：首行带前缀，续行缩进 2 格（不改成 4 格，避免 markdown 变代码块）；正文一字不截断 */
function bodyLines(prefix, text) {
  const raw = String(text == null ? '' : text).replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const parts = raw.split('\n')
  const out = [prefix + parts[0]]
  for (const line of parts.slice(1)) out.push(line ? '  ' + line : '')
  return out
}

/** 末步行：同样全文保留 */
function stepLines(entry) {
  const t = String((entry && entry.lastStep) || '')
  if (!t.trim()) return ['  末步：（本步无文本输出）']
  const parts = t.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
  const out = ['  末步：' + parts[0]]
  for (const line of parts.slice(1)) out.push(line ? '  ' + line : '')
  return out
}

/** 结构化选项 → 三行文案（提问 / 选项 / 选择） */
function choiceFields(c) {
  const q = String((c && c.question) || (c && c.header) || '（提问）')
  const opts = ((c && c.options) || []).map((label, i) => String.fromCharCode(65 + i) + '. ' + label).join(' / ')
  const sel = (c && c.selected && c.selected.length)
    ? c.selected.join('、')
    : String((c && c.custom) || '（未选）')
  return { q, opts: opts || '（无）', sel }
}

/** 结构化选项缺失时的兜底：解析 buildTurnDigest 的 choiceText（问：/选项：/答：） */
function parseChoiceText(text) {
  const s = String(text || '')
  const q = (s.match(/(?:^|\n)问：([^\n]*)/) || [])[1] || ''
  const opts = (s.match(/(?:^|\n)选项：([^\n]*)/) || [])[1] || ''
  const sel = (s.match(/(?:^|\n)答：([^\n]*)/) || [])[1] || ''
  return { question: q, optionsText: opts, selectedText: sel }
}

/** 三行（提问 / 选项 / 选择）：full 块缩进 4 格，userOnly 块缩进 2 格并带轮次前缀 */
function pushChoice(out, sub, struct, indent, labelPrefix) {
  const pre = labelPrefix || ''
  let q, opts, sel
  if (struct) {
    const f = choiceFields(struct)
    q = f.q; opts = f.opts; sel = f.sel
  } else {
    const f = parseChoiceText(sub && sub.text)
    q = f.question || '（提问）'
    opts = f.optionsText || '（无）'
    sel = f.selectedText || '（未选）'
  }
  // full 块用「└ 提问 / 选项 / └ 选择」；userOnly 块带轮次前缀（「N｜提问」），不再套 └
  const joiner = pre ? '' : '└ '
  out.push(indent + pre + joiner + '提问：' + q)
  out.push(indent + '  选项：' + opts)
  out.push(indent + pre + joiner + '选择：' + sel)
}

/** full 轮：独立块，含全部子轮次 + 末步 */
function fullBlock(turn, entry, choiceList, lastTurnByChild, mk) {
  if (!entry) return blockHead(String(turn), mk, turn) + '\n  （无记录）'
  let head = blockHead(String(turn), mk, turn)
  if (entry.precisFrom !== undefined) {
    head += '（精简版，原文 ' + fmt(entry.precisFrom) + ' tok → ' + fmt(entry.tokens && entry.tokens.user) + ' tok）'
  }
  const out = [head]
  let ci = 0
  for (const s of entry.subTurns || []) {
    if (s.kind === 'choice') {
      pushChoice(out, s, choiceList[ci] || null, '    ', '')
      if (choiceList[ci]) ci++
      continue
    }
    out.push(...bodyLines('  用户 ' + s.idx + '：', s.text))
  }
  out.push(...stepLines(entry))
  // 子代理交互是主线上的一件事，拆成两行、各有准确坐标：
  //   → 发起（主会话第几步拉起谁，每行 ~10 tok，每个发起点都留）
  //   ← 汇报（closing message 注入点；同一子代理只留**最后一次**注入，避免重启激活刷屏）
  for (const sp of entry.spawns || []) {
    const lb = String(sp.label || '')
    out.push('  → ' + (sp.no || '子代理') + ' 发起 ' + coord(turn, sp.step)
      + (lb ? '｜' + (lb.length > 58 ? lb.slice(0, 58) + '…' : lb) : ''))
  }
  for (const a of entry.subagents || []) {
    if (a.childId && lastTurnByChild && lastTurnByChild.has(a.childId) && lastTurnByChild.get(a.childId) !== entry.turn) continue
    const tag = (a.no || '子代理') + ' 汇报 ' + coord(entry.turn, a.atStep)
      + (num(a.useCount) > 1 ? '｜第 ' + num(a.useCount) + ' 次激活' : '')
    const tail = a.precisFrom
      ? '（精简版，原文 ' + fmt(a.precisFrom) + ' tok）'
      : (a.rawTokens ? '（原文 ' + fmt(a.rawTokens) + ' tok，全文 @sub:' + (a.no || 'S?') + '）' : '')
    out.push('  ← ' + tag + '｜' + (a.text || '（无结论）') + tail)
  }
  return out.join('\n')
}

/** userOnly 轮：连续多轮合并在一个块里，每行「N｜用户：…」 */
function userOnlyBlock(run, byTurn, choices, mk) {
  const turns = run.map(s => s.turn)
  const head = blockHead(spanLabel(turns[0], turns[turns.length - 1]), mk, turns[0]) + '（仅保留用户输入）'
  const out = [head]
  for (const seat of run) {
    const entry = byTurn.get(seat.turn)
    const turn = seat.turn
    let ci = 0
    const subs = (entry && entry.subTurns) || []
    if (!subs.length) {
      out.push('  ' + turn + '｜（该轮无用户文本）')
      continue
    }
    const userSubs = subs.filter(s => s.kind !== 'choice')
    for (const s of subs) {
      if (s.kind === 'choice') {
        pushChoice(out, s, (choices.get(turn) || [])[ci] || null, '  ', String(turn) + '｜')
        if ((choices.get(turn) || [])[ci]) ci++
        continue
      }
      const multi = userSubs.length > 1
      let label = multi ? s.idx : String(turn)
      if (entry.precisFrom !== undefined) {
        label += '（精简版，原文 ' + fmt(entry.precisFrom) + ' tok → ' + fmt(entry.tokens && entry.tokens.user) + ' tok）'
      }
      out.push(...bodyLines('  ' + label + '｜用户：', s.text))
    }
    // 子代理：这一档只留一行极短标记 —— 预算最紧，但「哪一轮发起过谁」不能丢
    const sps = (entry && entry.spawns) || []
    if (sps.length) {
      out.push('  ' + turn + '｜→ ' + sps.map(x => (x.no || 'S?') + ' 发起 '
        + coord(turn, x.step) + (x.label ? '（' + (x.label.length > 24 ? x.label.slice(0, 24) + '…' : x.label) + '）' : '')).join('；'))
    }
  }
  return out.join('\n')
}

/** dropped 轮：合并成区间一行，带 openTurn 回读提示 */
function droppedBlock(from, to, mk) {
  return blockHead(spanLabel(from, to), mk, from) + '：未进入上下文（超出预算），需要时用 '
    + 'memory_query(openTurn="@' + from + (from === to ? '' : '-' + to) + ':last") 回读'
}

/**
 * 把 computePlan 的结果渲染成检查点正文（批次 3 的产物形态，定稿 §6）。
 * 规则：用户话与末步全文保留（不截断）；full / userOnly / dropped 分块；
 * ask_user_question 三行；precis 轮标注原长。
 * @param {object} pending computePlan 的返回值
 * @returns {string}
 */
/**
 * 按 token 上限截断文本（二分逼近，中英文混排下比按字符截准确）。
 * @param {string} text
 * @param {number} capTok
 * @param {Array} [langTokens]
 * @returns {string}
 */
function clipToTokens(text, capTok, langTokens) {
  const s = String(text == null ? '' : text).trim()
  if (!s || capTok <= 0) return ''
  if (tok(s, langTokens) <= capTok) return s
  let lo = 0
  let hi = s.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (tok(s.slice(0, mid), langTokens) <= capTok) lo = mid
    else hi = mid - 1
  }
  const head = s.slice(0, Math.max(1, lo)).replace(/\s+$/, '')
  return head + '…'
}

/** 骨架轮：连续多轮合并在一个块里，每行「N｜用户首句｜末步首句」 */
function skeletonBlock(run, byTurn, langTokens, mk) {
  const turns = run.map(s => s.turn)
  const head = blockHead(spanLabel(turns[0], turns[turns.length - 1]), mk, turns[0]) + '（骨架：各留首段，原文可回读）'
  const out = [head]
  // 骨架是概览行，必须单行：换行压成空格（full/userOnly 块不压，那里要保原文）
  const flat = (s, cap) => clipToTokens(String(s || '').replace(/\s*\n+\s*/g, ' '), cap, langTokens)
  for (const s of run) {
    const e = byTurn.get(s.turn)
    if (!e) { out.push('  ' + s.turn + '｜（无摘要数据）'); continue }
    const firstUser = (e.subTurns || []).find(x => x.kind === 'user') || (e.subTurns || [])[0]
    const u = flat(firstUser ? firstUser.text : '', SKEL_USER_CAP)
    const st = flat(e.lastStep || '', SKEL_STEP_CAP)
    const parts = [String(s.turn) + '｜' + (u || '（无用户文本）')]
    if (st) parts.push(st)
    // 子代理：发起用 `S3↑`（坐标准确、体积极小），汇报用 `S3↓`；详情在名录段。
    // 这一档最省预算，但「这条长线用过子代理」这件事不能丢。
    if (e.spawns && e.spawns.length) parts.push(e.spawns.map(x => (x.no || 'S?') + '↑').join(' '))
    if (e.subagents && e.subagents.length) parts.push(e.subagents.map(x => (x.no || 'S?') + '↓').join(' '))
    out.push('  ' + parts.join('｜'))
  }
  return out.join('\n')
}

/**
 * 渲染检查点正文（给模型看的文本）。
 * 规则：full 轮用户话与末步全文保留（不截断）；userOnly 只留用户话；
 * skeleton 各留首段（按 token 截）；dropped 只留轮次区间 + 回读提示。
 * @param {object} pending computePlan 的返回值
 * @returns {string}
 */
export function renderText(pending) {
  const p = pending || {}
  const data = p.data || {}
  const seats = (p.seatPlan && Array.isArray(p.seatPlan.seats)) ? p.seatPlan.seats : []
  const entries = p.entries || []
  const byTurn = new Map(entries.map(e => [e.turn, e]))
  const choices = (p.choices instanceof Map) ? p.choices : new Map()
  const langTokens = p.langTokens

  // ⑥ 轮次与子轮次：turnMarks=false 去掉「轮次」二字（只留编号，省 token）；
  // turnMarksTime=true 在块头补时间 —— 同日沿用「只写 HH:MM」，跨天/首轮写完整日期。
  const turnMarks = p.turnMarks !== false
  const turnMarksTime = p.turnMarksTime === true
  const timeLabels = new Map()
  if (turnMarksTime) {
    let prevAt = 0
    for (const s of seats) {
      const at = num((byTurn.get(s.turn) || {}).at)
      const full = fmtAt(at)
      if (!full) continue
      const same = prevAt > 0 && full.slice(0, 10) === fmtAt(prevAt).slice(0, 10)
      timeLabels.set(s.turn, same ? full.slice(11) : full)
      prevAt = at
    }
  }
  const mk = { marks: turnMarks, timeOf: (t) => timeLabels.get(t) || '' }

  const usedShown = num(p.renderTokens) || num(data.used)
  // 子代理总数：哪怕名额全被压成骨架 / 丢弃，「这条长线动过子代理」这件事也必须能看见
  const subTotal = new Set()
  for (const e of entries) for (const a of e.subagents || []) if (a.childId || a.no) subTotal.add(a.childId || a.no)
  const subSpawned = new Set()
  for (const e of entries) for (const sp of e.spawns || []) if (sp.childId || sp.no) subSpawned.add(sp.childId || sp.no)
  const subCount = subSpawned.size || subTotal.size
  const lines = [
    '【会话检查点 · 逐轮摘录】',
    '【预算 ' + fmt(data.budget) + '｜已用 ' + fmt(usedShown)
      + '｜全文 ' + num(data.fullCount) + ' / 用户话 ' + num(data.userOnlyCount)
      + ' / 骨架 ' + num(data.skeletonCount) + ' / 丢弃 ' + num(data.droppedCount)
      + '｜压缩第 ' + num(p.compCount) + ' 次'
      + (subCount ? '｜本会话挂载子代理 ' + subCount + ' 个' : '') + '】',
    '',
  ]

  const rv = p.data && p.data.review
  if (rv && rv.reason === 'scattered') lines.push('【去留判断 · 跳过】' + rv.detail)
  // 压缩发生说明 + 回读入口：摘录不是原文。模型要在新轮次里按用户这句话自己判断
  // 要不要回读（检查点常驻，所以这条也是「本会话被压缩过」的持久告知）。
  // 只在确实有内容不在上下文里时出现 —— 全是全文轮时没必要花这几十 token。
  const hasOutOfContext = num(data.droppedCount) > 0 || num(data.skeletonCount) > 0
    || num(data.userOnlyCount) > 0 || (Array.isArray(p.comps) && p.comps.length > 0)
  if (hasOutOfContext) {
    // 插在头部统计行之后、空行之前（lines 末尾是分隔空行）
    lines.splice(lines.length - 1, 0, '【回读】摘录不含原文细节；用户提到旧内容时用 '
      + 'memory_query(openTurn="@轮:step步") 取该轮、memory_query(q="关键词") 跨轮搜，别凭摘录猜。')
  }
  const blocks = []
  // 子代理开销统计（只给命令/预演看，不写进产物）：名录多少 token、详情池用掉多少、谁进池
  const subStats = {
    include: p.includeSubagents !== false,
    total: 0,
    rosterTokens: 0,
    detailUsed: 0,
    detailPicked: 0,
    detailOmitted: 0,
    poolTok: Math.max(400, num(p.subPoolTokens) || 1500),
    items: [],
  }
  const pickedKeys = new Set()
  // 每个子代理只在「最后一次注入」那一轮显示（跨轮去重：重启激活会再产生 closing）
  const lastTurnByChild = new Map()
  for (const e of entries) {
    for (const a of e.subagents || []) {
      if (!a.childId) continue
      const prev = lastTurnByChild.get(a.childId)
      if (prev === undefined || e.turn > prev) lastTurnByChild.set(a.childId, e.turn)
    }
  }
  // 子代理名录：编号 / 任务名 / 激活次数 / 距上次使用多久（用来看能不能复用）
  const subMap = new Map()
  for (const e of entries) {
    for (const a of e.subagents || []) {
      const k = a.childId || (a.no || a.label || String(e.turn))
      const prev = subMap.get(k)
      if (!prev || num(a.lastUsedAt) >= num(prev.lastUsedAt)) subMap.set(k, { ...a, reportTurn: e.turn })
    }
  }
  // 只有发起、还没汇报的子代理也要进名录 —— 否则头部说「挂了 3 个」而名录只有 1 个
  const nowRef = Date.now()
  for (const e of entries) {
    for (const sp of e.spawns || []) {
      const k = sp.childId || sp.no
      if (!k || subMap.has(k)) continue
      const ts = num(sp.lastUsedAt)
      subMap.set(k, {
        no: sp.no, childId: sp.childId, label: sp.label,
        useCount: num(sp.useCount) || 1, lastUsedAt: ts,
        daysAgo: ts ? Math.max(0, (nowRef - ts) / 86400000) : null,
      })
    }
  }
  // 发起坐标索引：childId → {turn, step}，名录里直接给「发起 12.5」
  const spawnAt = new Map()
  for (const e of entries) {
    for (const sp of e.spawns || []) {
      const k = sp.childId || sp.no
      if (k && !spawnAt.has(k)) spawnAt.set(k, { turn: e.turn, step: sp.step })
    }
  }
  const subRoster = [...subMap.values()].sort((x, y) => {
    const nx = parseInt(String(x.no || '').replace(/\D/g, ''), 10) || 0
    const ny = parseInt(String(y.no || '').replace(/\D/g, ''), 10) || 0
    return nx - ny
  })
  subStats.total = subRoster.length
  if (subRoster.length) {
    const totalUse = subRoster.reduce((a, x) => a + (num(x.useCount) || 1), 0)
    const named = subRoster.filter(a => a.label)
    const unnamed = subRoster.filter(a => !a.label)
    // 复用判断：1 天内用过的，续用很可能蹭到缓存；放久了重新拉起更干净（成本也差不多）
    const fresh = subRoster.filter(a => a.daysAgo != null && a.daysAgo < 1).length
    const roster = ['■ 子代理名录（共 ' + subRoster.length + ' 个，累计激活 ' + totalUse + ' 次'
      + (fresh && fresh < subRoster.length ? '；' + fresh + ' 个 1 天内用过，续用可蹭缓存' : '')
      + '；@ 坐标可直接当 openTurn，S 编号用于回读子代理自身（S1@1-40:last））']
    for (const a of named) {
      // 名录只需要「认得出是谁」：名字截 24 字，长任务名在汇报段里本来就是全文
      const nm = a.label.length > 24 ? a.label.slice(0, 24) + '…' : a.label
      const bits = [a.no || 'S?', nm]
      const sp = spawnAt.get(a.childId || a.no)
      if (sp) bits.push('发起 ' + coord(sp.turn, sp.step))
      if (num(a.reportTurn)) bits.push('末次汇报 ' + coord(a.reportTurn, a.atStep))
      if (num(a.useCount) > 1) bits.push(num(a.useCount) + ' 次激活')
      if (a.daysAgo != null) bits.push(fmtDays(a.daysAgo))
      roster.push('  ' + bits.join('｜'))
    }
    if (unnamed.length) {
      // 旧会话没有 catalog、工具结果也对不上时，至少留 childId 前 8 位 —— 与 DSH 的子代理列表能对上，
      // 也才能回答「这条汇报是哪一个子代理发回来的」。
      const nos = unnamed.map(a => (a.no || 'S?') + (a.childId ? '·' + shortSid(a.childId) : '')).join(',')
      const days = unnamed[0].daysAgo != null ? '｜' + fmtDays(unnamed[0].daysAgo) : ''
      roster.push('  ' + nos + '｜（无任务名）' + days)
    }
    subStats.rosterTokens = tok(roster.join('\n'), langTokens)
    blocks.push(roster.join('\n'))
  }
  let i = 0
  while (i < seats.length) {
    const s = seats[i]
    if (s.level === 'dropped') {
      const turns = []
      while (i < seats.length && seats[i].level === 'dropped') { turns.push(seats[i].turn); i++ }
      for (const r of dropRanges(turns)) blocks.push(droppedBlock(r.from, r.to, mk))
      continue
    }
    if (s.level === 'skeleton') {
      const run = []
      while (i < seats.length && seats[i].level === 'skeleton') { run.push(seats[i]); i++ }
      blocks.push(skeletonBlock(run, byTurn, langTokens, mk))
      continue
    }
    if (s.level === 'userOnly') {
      const run = []
      while (i < seats.length && seats[i].level === 'userOnly') { run.push(seats[i]); i++ }
      blocks.push(userOnlyBlock(run, byTurn, choices, mk))
      continue
    }
    if (s.level === 'full') {
      blocks.push(fullBlock(s.turn, byTurn.get(s.turn), choices.get(s.turn) || [], lastTurnByChild, mk))
      i++
      continue
    }
    i++
  }

  // 子代理不随档位丢弃：full 轮已在轮内渲染，其余统一收进末尾一段。
  // 理由：closing message 是「那次委派到底做成了什么」，比同轮的用户话更有信息量，
  // 不能因为那一轮被压成骨架/仅用户话/丢弃就一起丢掉。
  const leftover = []
  for (const s of seats) {
    const e = byTurn.get(s.turn)
    if (!e) continue
    for (const a of e.subagents || []) {
      // 只在该子代理**最后一次注入**的那一轮出现（重启激活会追加新的 closing）
      if (a.childId && lastTurnByChild.has(a.childId) && lastTurnByChild.get(a.childId) !== s.turn) continue
      if (s.level === 'full') continue   // 轮内已渲染
      leftover.push({ turn: s.turn, a })
    }
  }
  if (leftover.length) {
    // 详情是一个独立小预算池：越新越优先。装不下的**不渲染详情**，但名录里仍有它的
    // 「发起 / 末次汇报」坐标 —— 也就是说「知道挂过它」与「知道它结论」分两档花钱。
    // 之前不分档，21 个旧子代理的 closing 会吃掉 3k，把全文轮挤成骨架。
    const poolTok = Math.max(400, num(p.subPoolTokens) || 1500)
    let usedSub = 0
    const picked = []
    let omitted = 0
    for (let i = leftover.length - 1; i >= 0; i--) {
      const it = leftover[i]
      const cost = tok(it.a.text || '', langTokens) + 18 + tok(it.a.label || '', langTokens)
      if (usedSub + cost <= poolTok) { usedSub += cost; picked.push(it) }
      else omitted++
    }
    subStats.poolTok = poolTok
    subStats.detailUsed = usedSub
    subStats.detailPicked = picked.length
    subStats.detailOmitted = omitted
    for (const it of picked) pickedKeys.add(it.a.childId || it.a.no)
    if (picked.length) {
      const sub = ['■ 子代理汇报（' + picked.length + ' 条'
        + (omitted ? '；另 ' + omitted + ' 条只进名录、正文用 @sub:SN 回读' : '') + '）']
      for (const { turn, a } of picked.reverse()) {
        const bits = ['← ' + (a.no || 'S?') + ' 汇报 ' + coord(turn, a.atStep)]
        if (a.label) bits.push(a.label)
        sub.push('  ' + bits.join('｜') + '：' + (a.text || '（无结论）')
          + (a.precisFrom ? '（精简版，原文 ' + fmt(a.precisFrom) + ' tok）' : (a.rawTokens ? '（原文 ' + fmt(a.rawTokens) + ' tok）' : '')))
      }
      blocks.push(sub.join('\n'))
    }
  }

  // 统计明细：每个子代理「发起 / 汇报 / 详情落在哪一档」，给 /mmcompact plan 看
  const levelOf = new Map(seats.map(s => [s.turn, s.level]))
  subStats.items = subRoster.map(a => {
    const k = a.childId || a.no
    const sp = spawnAt.get(k) || {}
    const reportTurn = num(a.reportTurn)
    const inPool = pickedKeys.has(k)
    const inTurn = !inPool && reportTurn > 0 && levelOf.get(reportTurn) === 'full'
    return {
      no: a.no || 'S?',
      childId: String(a.childId || ''),
      label: a.label || '',
      spawnTurn: num(sp.turn),
      spawnStep: num(sp.step),
      reportTurn,
      reportStep: num(a.atStep),
      useCount: num(a.useCount) || 1,
      daysAgo: a.daysAgo == null ? null : a.daysAgo,
      rawTokens: num(a.rawTokens),
      detailMode: inPool ? 'pool' : (inTurn ? 'inTurn' : 'rosterOnly'),
    }
  })
  p.subStats = subStats

  return lines.concat(blocks).join('\n')
}

/**
 * 压缩后的一次性说明（下一轮 pre-step 注入，发一次即止）。
 * 目的：让模型知道「上下文已经被换成摘录」，并在新轮次里按用户这句话自己决定要不要回读旧轮次。
 * @param {{at?:number,count?:number,span?:string,raw?:number,rendered?:number}} cn
 * @returns {string[]} 两行
 */
export function compressNoticeLines(cn) {
  const c = cn || {}
  const d = new Date(Number(c.at) || Date.now())
  const p2 = (v) => String(v).padStart(2, '0')
  const hm = d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate())
    + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes())
  return [
    '会话已压缩 ' + (num(c.count) || 1) + ' 次：轮次 ' + (c.span || '—') + ' → 摘录（' + hm
      + '，原 ' + fmt(c.raw) + ' → ' + fmt(c.rendered) + ' tok）。',
    '摘录不含原文细节：用户这句话若要旧内容，先用 memory_query(openTurn="@轮:step步") 取该轮、'
      + 'memory_query(q="关键词") 跨轮搜，别凭摘录猜。',
  ]
}

/**
 * 渲染成 ContentBlock[]（单个 text block；顺序即块顺序）。
 * @param {object} pending computePlan 的返回值
 * @returns {Array<{type:'text', text:string}>}
 */
export function renderBlocks(pending) {
  return [{ type: 'text', text: renderText(pending) }]
}

/**
 * 渲染并量体积（用于「渲染文本 ≤ 预算」自检与写入回报）。
 * @param {object} pending computePlan 的返回值
 * @param {Array} [langTokens]
 * @returns {{text:string, tokens:number}}
 */
export function measureRender(pending, langTokens) {
  const text = renderText(pending)
  return { text, tokens: tok(text, langTokens) }
}

/**
 * dryRun 预演：computePlan + 报告文本。纯函数，不写任何东西。
 *
 * @param {object} input
 *   { sid, events, marks, index?, mode?, budget?, hintTokens?, retainTokens?, fullCap?, window?, langTokens? }
 * @returns {{text:string, data:object}}
 */
export function runDryRun(input) {
  // dryRun 描述的是真写入会怎么做，所以这里与真写入用**同一条**计算路径：
  // fitRender=true（产物必须 ≤ 预算，按渲染开销回缩座位）+ nativeFullRange（引擎原生全前缀）。
  const p = computePlan({ ...(input || {}), nativeFullRange: true, fitRender: true })
  const { data, entries, seatPlan, plan, range, rangeError, checks, warnings } = p
  const { sid, mode, budget, markCount, saved, userOnlyCount, droppedCount, comps, passed } = p

  const lines = [
    '【压缩预演 · dryRun】',
    '会话 ' + shortSid(sid) + '｜模式 ' + mode + '｜预算 ' + fmt(budget),
    '压缩次：第 ' + (comps.length + 1) + ' 次（历史 ' + comps.length + ' 次）｜动作 ' + plan.action
      + '｜起点 seq ' + plan.startSeq + ' → 终点 seq ' + plan.endSeq,
    '轮次：' + entries.length + ' 轮 → 全文 ' + seatPlan.fullCount
      + ' / 用户话 ' + userOnlyCount + ' / 骨架 ' + data.skeletonCount + ' / 丢弃 ' + droppedCount,
    '体积：预计 ' + fmt(seatPlan.used) + ' tok（余量 ' + fmt(seatPlan.remaining) + '）',
    '标记：fold ' + markCount.fold + ' 轮、keep ' + markCount.keep + ' 轮、precis ' + markCount.precis + ' 轮（省 ' + fmt(saved) + ' tok）',
    '校验：' + passed + '/5 通过',
  ]
  if (range) lines.push('尾锚定选区：seq ' + range.start + ' → ' + range.end + '（retainTokens=' + fmt(p.retainTokens) + '）')
  else lines.push('尾锚定选区：' + (rangeError ? '计算失败（' + rangeError + '）' : '无可选区'))
  lines.push('区间模式：原生全前缀（跳过初始 system/message）[首个可压节点, cutoff]（append / recompact 区间控制待批次 4）')
  // 只有「体积收缩」没通过时，多半是内容本来就装得下（轮次少 / 预算大），
  // 不是配置或数据出错。不说清楚，模型会以为是失败并反复重试。
  const failedChecks = (checks || []).filter(c => c && c.ok !== true)
  if (failedChecks.length && failedChecks.every(c => c.name === '体积收缩')) {
    lines.push('提示：仅「体积收缩」未通过 —— 这轮内容本来就装得下，**无需压缩**（不是错误，dryRun=false 也不会写入）。')
  }
  if (plan.startSeqResolved !== null && plan.startSeqResolved !== plan.startSeq) {
    lines.push('⚠ 起点 seq ' + plan.startSeq + ' 不在表面上，真实下一表面节点是 ' + plan.startSeqResolved + '（批次 3 必须用后者）')
  }
  if (seatPlan.atLimit) lines.push('⚠ 已到模式极限（' + (mode === 'dynamic' ? '预算不足以再升级更多轮次为全文' : '窗口截断/轮内降级已生效') + '）')
  if ((mode === 'dynamic' || mode === 'trunc-dynamic') && seatPlan.seatCount > 0 && seatPlan.fullCount === 0) {
    lines.push('⚠ 预算不足以升级任何末步（最新一轮的末步也装不下）：产物只有用户话')
  }
  if (seatPlan.overBudget) lines.push('⚠ 超预算：最新一轮单独就超过预算，已强制保留')
  for (const c of checks) if (!c.ok) lines.push('✘ ' + c.name + '：' + c.detail)
  for (const w of warnings.slice(0, 6)) lines.push('⚠ ' + w)

  // ── 统计：预演也要能看见「到底发生了什么」 ─────────────────────────
  // 实测产物：dryRun 也真渲染一遍（纯 CPU、不写盘），预算与真实产物才对得上；
  // 渲染过程顺带填 p.subStats（子代理开销）。
  let renderedTokens = num(p.renderTokens)
  let renderedHead = []
  try {
    const txt = renderText(p)   // 顺带填 p.subStats；fitRender 已算过 renderTokens 时复用它
    if (!renderedTokens) renderedTokens = tok(txt, p.langTokens)
    renderedHead = txt.split('\n').slice(0, 4).filter(x => String(x || '').trim())
  } catch (e) { renderedTokens = 0 }
  lines.push('产物：实测渲染 ' + fmt(renderedTokens) + ' tok（座位分配 ' + fmt(seatPlan.used)
    + ' + 头部/块头/回读行开销）')
  if (renderedHead.length) {
    lines.push('产物头部：')
    for (const h of renderedHead) lines.push('  ' + h)
  }

  const inj = (p.index && p.index.injections) || null
  if (inj && num(inj.total) > 0) {
    lines.push('跟随注入：' + num(inj.total) + ' 条 / ' + fmt(inj.tokens) + ' tok（单条最大 '
      + fmt(inj.maxSingle) + '、单轮最多 ' + num(inj.maxPerTurn) + ' 条）')
    const ks = Object.keys(inj.kinds || {})
    if (ks.length) {
      ks.sort((a, b) => num(inj.kinds[b]) - num(inj.kinds[a]))
      lines.push('  种类：' + ks.slice(0, 8).map(k => k + '×' + inj.kinds[k]).join('、') + (ks.length > 8 ? ' …' : ''))
    }
  } else {
    lines.push('跟随注入：无（没有 context/injection 这类跟随注入事件）')
  }
  lines.push('去留判断：' + (data.review && data.review.needed
    ? '需要模型裁决（' + (data.review.detail || '') + '）'
    : '跳过（' + ((data.review && data.review.detail) || '只有零散跟随注入，模型无从判断哪些轮可丢') + '）'))

  const ss = p.subStats || null
  if (ss && !ss.include) {
    lines.push('子代理：未收录（includeSubagents=false）—— 名录、发起行、汇报正文都不进产物')
  } else if (ss && !ss.total) {
    lines.push('子代理：无（本会话没有 subagent 记录）')
  } else if (ss) {
    lines.push('子代理：' + ss.total + ' 个｜名录 ' + fmt(ss.rosterTokens) + ' tok｜详情池 '
      + fmt(ss.detailUsed) + '/' + fmt(ss.poolTok) + ' tok（进池 ' + ss.detailPicked + ' 条'
      + (ss.detailOmitted ? '，超池未进 ' + ss.detailOmitted + ' 条' : '') + '）')
    for (const it of ss.items) {
      const lab = it.label ? (it.label.length > 24 ? it.label.slice(0, 24) + '…' : it.label) : ''
      lines.push('  ' + it.no + (it.childId ? '·' + shortSid(it.childId) : '') + (lab ? '｜' + lab : '')
        + '｜发起 ' + (it.spawnTurn ? coord(it.spawnTurn, it.spawnStep) : '—')
        + (it.reportTurn ? '｜汇报 ' + coord(it.reportTurn, it.reportStep) : '｜未汇报')
        + '｜' + it.useCount + ' 次激活'
        + (it.rawTokens ? '｜原文 ' + fmt(it.rawTokens) + ' tok' : '')
        + (it.daysAgo != null ? '｜' + fmtDays(it.daysAgo) : '')
        + '｜' + (it.detailMode === 'pool' ? '详情进池' : it.detailMode === 'inTurn' ? '详情在全文轮内' : '仅名录'))
    }
  }

  // 逐轮分配明细：压完到底每轮落在哪一档、花多少 token、有没有标记
  if (entries && entries.length) {
    lines.push('逐轮分配（' + entries.length + ' 轮）：')
    for (const s of seatPlan.seats) {
      const e = entries.find(x => x.turn === s.turn) || {}
      const mk = (e.marks && e.marks.op) ? '｜' + e.marks.op : ''
      lines.push('  ' + s.turn + '｜' + s.level + '｜' + fmt(s.tokens) + ' tok'
        + '（用户 ' + fmt((e.tokens && e.tokens.user) || 0) + ' / 末步 ' + fmt((e.tokens && e.tokens.step) || 0) + '）'
        + (e.spawns && e.spawns.length ? '｜发起 ' + e.spawns.map(x => x.no || 'S?').join(',') : '')
        + (e.subagents && e.subagents.length ? '｜汇报 ' + e.subagents.map(x => x.no || 'S?').join(',') : '')
        + mk)
    }
  }

  lines.push('（dryRun：未写入、未调用压缩引擎（compactRegion / compactNow 都不碰）、未产出 compaction 事件）')

  return { text: lines.join('\n'), data }
}
