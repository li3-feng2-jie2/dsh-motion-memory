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
import { estimateTokens } from './chunker.mjs'

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0 }
/**
 * 工具调用参数摘要：压成一行、限长，中间省略。
 * 目的不是还原调用，而是让适配插件认出「这次调用大概干了什么」；完整内容由插件按需另取。
 * @param args - 原始 arguments（对象或 JSON 字符串）
 * @param cap - 上限字数，缺省 200
 * @returns 单行摘要；无参数返回空串
 */
export function briefArgs(args, cap) {
  const n = Math.max(40, Math.floor(Number(cap) || 200))
  if (args === undefined || args === null) return ''
  let s
  if (typeof args === 'string') s = args
  else { try { s = JSON.stringify(args) } catch { s = String(args) } }
  s = String(s || '').replace(/\s+/g, ' ').trim()
  if (s.length <= n) return s
  const head = Math.ceil((n - 3) * 0.6)
  const tail = Math.max(0, n - 3 - head)
  return s.slice(0, head) + ' … ' + (tail ? s.slice(-tail) : '')
}

/**
 * 结构化参数摘要（v0.5.5）：`arguments` 在会话日志里是 **JSON 字符串**，`briefArgs` 截 200 字
 * 会把 JSON 从中间切断，内置解析器（read 的行范围 / grep 的 pattern / pwsh 的命令）就没法用。
 * 这里在入索引时就解析一次，只留标量与短数组，对象一律丢弃（write 的 content、edit 的 old_string 不需要）。
 * @param args - 原始 arguments（JSON 字符串或对象）
 * @param capItem - 单个字符串值上限，缺省 120 字
 * @param capArr - 数组保留前几项，缺省 3
 * @returns 结构化摘要对象；解析失败返回 null
 */
export function briefObj(args, capItem, capArr) {
  const ci = Math.max(20, Math.floor(Number(capItem) || 120))
  const ca = Math.max(1, Math.floor(Number(capArr) || 3))
  let o = args
  if (typeof o === 'string') { try { o = JSON.parse(o) } catch { return null } }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null
  const clipStr = (s) => (s.length > ci ? s.slice(0, ci) + '…' : s)
  const out = {}
  for (const k of Object.keys(o)) {
    const v = o[k]
    if (v === null || v === undefined) continue
    if (typeof v === 'string') out[k] = clipStr(v)
    else if (typeof v === 'number' || typeof v === 'boolean') out[k] = v
    else if (Array.isArray(v)) {
      const head = v.slice(0, ca).filter(x => typeof x === 'string').map(clipStr)
      out[k] = { n: v.length, v: head }
    }
    // 嵌套对象整体丢弃：参数里的大块内容（content / old_string 的容器）都不在这里
  }
  return Object.keys(out).length ? out : null
}

/**
 * 给没有显式视图后缀的会话段补上默认视图。
 * `A@1;B@2:full` → `A@1:last;B@2:full`（已带后缀的段原样保留）。
 * @param spec - openTurn 引用
 * @param mode - 默认视图，缺省 last（用户 + 末尾步）
 * @returns 补好默认视图的等价引用
 */
export function withDefaultView(spec, mode) {
  const fallback = String(mode || 'last')
  const viewRe = /:(user|users|用户|last|末步|末|full|all|全|tail\d+|step\d+(-\d+)?)$/i
  return String(spec || '').split(/[;\n]+/).map(term => {
    const t = term.trim()
    if (!t) return ''
    if (viewRe.test(t)) return t
    return t + ':' + fallback
  }).filter(Boolean).join(';')
}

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
  let curStep = 0
  let latestTurn = 0
  let pendingUsers = []
  /**
   * 子代理登记表。全部事件都在**本会话**日志里，不用扫别的会话目录。
   *
   *   subagent/catalog       {childId, childCreatedAt, mode, label}      每人一次 → 按序编号 S1..Sn
   *   subagent/descriptor    {mode, provider, label, agentProvider, agentModel}  无 childId，按 label 回填
   *   tool/call send_message {target|agent_id|subagent_id, message}      **重启激活**（continuable 模式）
   *   agent/inbox/spliced    closing message = 一次注入的终态结论
   *
   * 一个子代理可以被**多次激活**：首次 spawn 后 settle，再用 send_message 唤回，
   * 每次激活都可能产生一条新的 closing message。压缩时只保留最后一次注入。
   */
  const subs = new Map()
  let subSeq = 0
  const ensureSub = (cid) => {
    let rec = subs.get(cid)
    if (!rec) {
      rec = {
        no: ++subSeq, childId: cid, label: '', mode: '', provider: '', model: '',
        // atTurn/atStep = 主会话「发起」这一刻的坐标（轮.步）。子代理的交互在压缩产物里
        // 与「用户发言 / 模型末步汇报」同级，都带准确坐标，才说得清「谁在第几步拉起了谁」。
        createdAt: 0, atTurn: null, atStep: null, atSeq: 0,
        activations: [], reports: [],
      }
      subs.set(cid, rec)
    }
    return rec
  }
  const UUID_RE = /^[0-9a-fA-F][0-9a-fA-F-]{15,39}$/
  const pickChildId = (a) => {
    const v = a && (a.target || a.agent_id || a.subagent_id || a.childId || a.child_id)
    const s = v == null ? '' : String(v)
    return UUID_RE.test(s) ? s : ''
  }
  // 按 label 回填 descriptor（它没有 childId，只能靠 label 对上 catalog）
  const descByLabel = new Map()
  /**
   * 「发起」坐标队列：`subagent` 工具调用**本身**带 turn + step（实测 43/43 都有），
   * 而 `subagent/catalog` 只有 seq 没有 step。所以先把 spawn 调用压进队列，
   * catalog 到来时按 label（= 调用参数的 description）配对，配不上就 FIFO 兜底。
   * 配对成功后 S3 就有准确的「12.5」这种坐标，压缩产物里可以和用户发言并列输出。
   */
  const pendingSpawns = []
  /**
   * 老会话没有 `subagent/catalog`（实测 102 天前的会话 0 条），此时唯一能确认
   * 「哪个子代理是这次拉起的」的线索是 `subagent` 工具的返回值：
   *   `started subagent f11bda68-5319-4c1c-bf09-568ffbf7c911`
   * 用 callId 把 result 对回发起调用，就能把「description（任务名）」和 childId 绑上，
   * 否则产物里只剩 S1/S2，认不出是哪一个发回来的。
   */
  const spawnByCall = new Map()
  const UUID_ANY = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/
  /** 工具结果的内容是**嵌套**的：content[] → {type:'tool-result', content:[{type:'text'}]} */
  const deepText = (blocks, depth) => {
    if ((depth || 0) > 3 || !Array.isArray(blocks)) return ''
    let out = ''
    for (const b of blocks) {
      if (!b) continue
      if (typeof b.text === 'string') out += b.text
      else if (Array.isArray(b.content)) out += deepText(b.content, (depth || 0) + 1)
    }
    return out
  }
  const takeSpawn = (label) => {
    const lb = String(label || '')
    let hit = -1
    if (lb) hit = pendingSpawns.findIndex(x => !x.taken && x.label === lb)
    if (hit < 0) hit = pendingSpawns.findIndex(x => !x.taken)
    if (hit < 0) return null
    const s = pendingSpawns[hit]
    s.taken = true
    return s
  }
  /**
   * DSH 把同一条真人消息**双写**：一次 `user/message`、一次 `agent/inbox/spliced`。
   * 实测三个大会话里 inbox-user 与 user/message 是 **100% 重复**（id / rpcId 完全一致）。
   * 所以必须按消息 id 去重，否则用户话会翻倍。
   * 用 id 而不是文本：同一用户完全可能在不同轮次说同一句「继续」。
   */
  const seenMsgId = new Set()
  const addUserMessage = (txt, msgId) => {
    const key = String(msgId || '')
    if (key) {
      if (seenMsgId.has(key)) return
      seenMsgId.add(key)
    }
    if (cur === null) pendingUsers.push(txt)
    else ensure(cur).users.push(txt)
  }
  const ensure = (t) => {
    let rec = turns.get(t)
    if (!rec) {
      rec = {
        users: [], steps: [], assistants: [], usage: null, injected: 0,
        // 工具调用流水（v0.5.4）：{ step, name, callId, args }，供轮次查询时按功能 key 分发
        calls: [],
        // 时间坐标（v0.5.4）：轮次起止 + 每步起止（毫秒时间戳）。
        // 轮次查询默认只带首尾两个时间；逐工具不再打时间，用步号定位即可。
        atStart: 0, atEnd: 0, stepAt: null,
        // 注入画像：按 kind 分类计数 + token 量 + 单条最大（判「零散跟随注入」用）
        injectKinds: {}, injectTokens: 0, injectMaxOne: 0,
      }
      turns.set(t, rec)
    }
    return rec
  }
  for (const e of events || []) {
    if (!e || typeof e !== 'object') continue
    const d = e.data || {}
        if (e.type === 'turn/start') {
          const t = Number(d.turn)
          if (!Number.isFinite(t)) continue
          cur = t
          curStep = 0
          latestTurn = t
          turnSeqs.push({ turn: t, start: Number(e.seq) || 0, end: undefined, at: Number(e.time) || 0 })
          ensure(t).atStart = Number(e.time) || 0
          if (pendingUsers.length) { ensure(t).users.push(...pendingUsers); pendingUsers = [] }
          continue
        }
        if (e.type === 'turn/end') {
          const t = Number(d.turn)
          for (let i = turnSeqs.length - 1; i >= 0; i--) {
            if (turnSeqs[i].turn === t && turnSeqs[i].end === undefined) { turnSeqs[i].end = Number(e.seq) || 0; break }
          }
          const rec = turns.get(t)
          if (rec) rec.atEnd = Number(e.time) || 0
          cur = null
          continue
        }
        /**
         * 步级时间（v0.5.4）：只记起止，供「步时间」查询。
         * 工具统计里不再逐条打时间——一轮几十个调用全带时间会淹掉信息，用步号定位就够。
         */
        if (e.type === 'step/start' || e.type === 'step/end') {
          const t = Number(d.turn) || (cur !== null ? cur : 0)
          const st = num(d.step)
          if (t && st) {
            const rec = ensure(t)
            if (!rec.stepAt) rec.stepAt = {}
            const slot = rec.stepAt[st] || (rec.stepAt[st] = { start: 0, end: 0 })
            const at = Number(e.time) || 0
            if (e.type === 'step/start') { if (!slot.start) slot.start = at } else if (at) slot.end = at
          }
          continue
        }
    if (e.type === 'user/message') {
      const txt = textOfContent(d.content)
      if (!txt) continue
      if (!isRealUserMessage(d)) {
        // 非真人消息（系统注入）：只记账，不进主线
        if (cur !== null) {
          const rec = ensure(cur)
          rec.injected = num(rec.injected) + 1
          const kind = String((d.source && d.source.kind) || 'unknown')
          // 关键：plugin/* 下面还分 dsh-system-prompt（沙箱快照）/ user-approval / compact（历史压缩点），
          // 只看 kind 会把「历史压缩点」当成普通模板注入（实测 plugin 占 359 条）
          const sub = String((d.source && (d.source.plugin || d.source.name)) || '')
          const key = sub ? kind + '/' + sub : kind
          rec.injectKinds[key] = num(rec.injectKinds && rec.injectKinds[key]) + 1
          const tk = estimateTokens(txt)
          rec.injectTokens = num(rec.injectTokens) + tk
          if (tk > num(rec.injectMaxOne)) rec.injectMaxOne = tk
        }
        continue
      }
      addUserMessage(txt, d.id)
      continue
    }
    if (e.type === 'assistant/message') {
      const t = Number(d.turn) || cur
      if (!t) continue
      const txt = textOfContent(d.message && d.message.content)
      const step = Number(d.step) || 0
      const rec = ensure(t)
      if (txt) { rec.steps.push({ step, text: txt }); rec.assistants.push(txt) }
      if (step) curStep = step
      const u = usageOf(e)
      if (u) rec.usage = u
      continue
    }
        /**
         * 工具调用流水（v0.5.4）：轮次查询要做「工具使用情况」时，
         * 需要把该轮每一步调了哪些工具记下来，按工具名分发给注册了功能 key 的插件。
         * 这里**不 continue**——下面 send_message / subagent 的特例分支仍要照常跑。
         * 参数只留摘要（briefArgs），完整内容留给插件按需读取，避免把日志灌进上下文。
         */
        if (e.type === 'tool/call') {
          const t = Number(d.turn) || (cur !== null ? cur : latestTurn)
          if (t) {
            const rec = ensure(t)
            if (!rec.calls) rec.calls = []
            rec.calls.push({
              step: num(d.step),
              name: String(d.name || ''),
              callId: String(d.callId || ''),
              args: briefArgs(d.arguments),
              // 结构化摘要：内置解析器（原生/未认领工具的明细）只认这个，不碰被截断的 args
              a: briefObj(d.arguments),
            })
          }
        }
        /**
         * 文件改动宣告（DSH 内置 @deepseek-ai/dsh-workspace-changes）：
         * 事件只带轮号，摘要留在 Host 上，必须用**这条事件的 seq** 去
         * ctx.workspaceChanges.summary(sessionId, seq) 取。
         * 同一轮可能宣告多次，后者覆盖（与插件「latest replaces earlier」一致）。
         */
        if (e.type === 'workspace/changes') {
          const t = Number(d.turn) || (cur !== null ? cur : latestTurn)
          if (t) ensure(t).changesSeq = Number(e.seq) || 0
          continue
        }
        /**
         * agent/inbox/spliced 有两种负载，以前只认 user/message 会漏掉一大半：
     *   ① source.kind === 'user' → **真人用户消息**（实测 720 条 / 134k tok）。
     *      DSH 把轮次之间插入的用户输入走这个通道，而不是 user/message。
     *   ② 子代理发回的消息；`…finished…Its closing message:…` 是它的最终结论，
     *      这是「子代理完成了什么」最直接的来源，不需要去扫别的会话目录。
     */
    if (e.type === 'agent/inbox/spliced') {
      const ins = Array.isArray(d.inserted) ? d.inserted : []
      for (const item of ins) {
        if (!item) continue
        const txt = textOfContent(item.content)
        if (!txt) continue
        const src = item.source || {}
        if (src.kind === 'user') {
          addUserMessage(txt, item.id)
          continue
        }
        // 子代理：只采「closing message」（中途 send a message 是进度，不是结论）
        if (!/closing message/i.test(txt)) continue
        const t = cur !== null ? cur : latestTurn
        if (!t) continue
        const m = /subagent\s+([0-9a-fA-F][0-9a-fA-F-]{7,35})/i.exec(txt)
        const childId = m ? m[1] : ''
        const cut = txt.search(/closing message\s*[:：]/i)
        const body = cut >= 0 ? txt.slice(cut).replace(/^closing message\s*[:：]\s*/i, '') : txt
        const rec = ensure(t)
        if (!rec.subagents) rec.subagents = []
        const tgt = String(d.target || '')
        const atStep = tgt === 'next-turn' ? 1 : (curStep ? curStep + 1 : 0)
        let no = ''
        if (childId) {
          const sr = ensureSub(childId)
          // 既没有 catalog、tool/result 也配不上时，最后的线索只剩「发起队列」。
          // 只在**恰好剩一个**未认领的发起时才回填：并发拉起两个时宁可留空，也别张冠李戴。
          if (!sr.label) {
            const rest = pendingSpawns.filter(x => !x.taken)
            if (rest.length === 1) {
              const sp1 = rest[0]
              sp1.taken = true
              if (sp1.label) sr.label = sp1.label
              if (sr.atTurn === null) { sr.atTurn = sp1.turn; sr.atStep = sp1.step }
            }
          }
        // 注入点坐标：`target: next-step` 落在当前步之后，`next-turn` 则在新一轮第 1 步。
          sr.reports.push({ atTurn: t, atStep, atSeq: Number(e.seq) || 0, time: Number(e.time) || 0, closing: body })
          no = 'S' + sr.no
        }
        rec.subagents.push({
          no,
          childId,
          label: childId ? ((subs.get(childId) || {}).label || '') : '',
          mode: childId ? ((subs.get(childId) || {}).mode || '') : '',
          atTurn: childId ? (subs.get(childId) || {}).atTurn : null,
          atStep: Number.isFinite(atStep) ? atStep : 0,
          closing: body,
        })
      }
      continue
    }
    /**
     * send_message 是**重启激活**已 settle 子代理的通道（continuable 模式）。
     * 参数三种写法（实测都出现）：`target` 21 次 / `agent_id` 21 / `subagent_id` 3，值都是 childId。
     * 它自己是一条 tool/call，所以「激活了几次」可以直接数出来。
     */
    if (e.type === 'tool/call' && d.name === 'send_message') {
      let a = d.arguments
      if (typeof a === 'string') { try { a = JSON.parse(a) } catch { a = null } }
      const cid = pickChildId(a)
      if (cid) {
        const sr = ensureSub(cid)
        const t = cur !== null ? cur : latestTurn
        sr.activations.push({
          atTurn: t, atSeq: Number(e.seq) || 0, time: Number(e.time) || 0,
          message: String((a && a.message) || ''),
        })
        if (sr.atTurn === null) sr.atTurn = t
      }
      continue
    }
    /**
     * `subagent` 是**首次拉起**子代理的调用（continuable 模式下一次调用可以并发拉起多个，
     * 实测同 turn/step 连发两条 seq）。它的 data 自带 turn + step，是唯一能拿到
     * 「主会话在第几轮第几步发起」的地方 —— 先入队，等 catalog 来认领。
     * 参数只有 {description, prompt}，description 就是后来 catalog 的 label。
     */
    if (e.type === 'tool/call' && d.name === 'subagent') {
      let a = d.arguments
      if (typeof a === 'string') { try { a = JSON.parse(a) } catch { a = null } }
      const turn = Number(d.turn) || (cur !== null ? cur : latestTurn)
      const step = num(d.step)
      if (turn) {
        const sp = {
          turn, step, seq: Number(e.seq) || 0, time: Number(e.time) || 0,
          label: String((a && (a.description || a.label || a.name)) || '').trim(),
          callId: String(d.callId || ''),
          taken: false,
        }
        pendingSpawns.push(sp)
        if (sp.callId) spawnByCall.set(sp.callId, sp)
      }
      continue
    }
    /**
     * `subagent` 调用的结果 → 拿到 childId，把发起坐标与任务名直接挂上去。
     * 这条在**没有 catalog 的旧会话**里是唯一的身份来源。
     */
    if (e.type === 'tool/result') {
      const msg = d.message || {}
      const ids = []
      const sc = String((msg.source && msg.source.callId) || '')
      if (sc) ids.push(sc)
      for (const c of (Array.isArray(msg.content) ? msg.content : [])) {
        if (c && c.toolCallId) ids.push(String(c.toolCallId))
      }
      let sp = null
      for (const id of ids) {
        const hit = spawnByCall.get(id)
        if (hit && !hit.taken) { sp = hit; break }
      }
      if (sp) {
        const m = UUID_ANY.exec(deepText(msg.content))
        const cid = m ? m[0] : ''
        if (cid) {
          const sr = ensureSub(cid)
          if (!sr.label) sr.label = sp.label || ''
          if (sr.atTurn === null) { sr.atTurn = sp.turn; sr.atStep = sp.step }
          if (!sr.createdAt) sr.createdAt = sp.time
          if (!sr.atSeq) sr.atSeq = sp.seq
          sp.taken = true
        }
      }
      continue
    }
    if (e.type === 'subagent/catalog') {
      const cid = String(d.childId || '')
      if (cid) {
        const sr = ensureSub(cid)
        sr.label = String(d.label || sr.label || '')
        sr.mode = String(d.mode || sr.mode || '')
        sr.createdAt = Number(d.childCreatedAt) || sr.createdAt
        sr.atSeq = Number(e.seq) || sr.atSeq
        if (sr.atTurn === null && cur !== null) sr.atTurn = cur
        // 发起坐标：优先用配对的 `subagent` 调用（轮 + 步都准）。
        // 若已经从工具结果拿到坐标（atTurn 非空），不要再抢队列里的下一条 —— 会张冠李戴。
        const sp = sr.atTurn === null ? takeSpawn(sr.label) : null
        if (sp) {
          sr.atTurn = sp.turn
          sr.atStep = sp.step
          if (!sr.label) sr.label = sp.label || ''
        } else if (sr.atStep === null) {
          sr.atStep = 0
        }
        const dsc = descByLabel.get(sr.label)
        if (dsc) {
          sr.provider = dsc.provider || sr.provider
          sr.model = dsc.agentModel || sr.model
        }
      }
      continue
    }
    // 启动声明：无 childId，只有 label/mode/模型 —— 存起来等 catalog 来配对
    if (e.type === 'subagent/descriptor') {
      const lb = String(d.label || '')
      if (lb) descByLabel.set(lb, {
        mode: String(d.mode || ''), provider: String(d.agentProvider || d.provider || ''),
        agentModel: String(d.agentModel || ''),
      })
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
  // 收尾：会话末尾还有没被任何 turn/start 接纳的用户输入（实测大会话里能到 47 条）。
  // 不 flush 就直接丢 —— 那是用户最后一句话，最不能丢。归到最后一个已知轮次末尾。
  if (pendingUsers.length && latestTurn) {
    const rec = ensure(latestTurn)
    rec.users.push(...pendingUsers)
    rec.orphanUsers = (rec.orphanUsers || 0) + pendingUsers.length
    pendingUsers = []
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
  // 子代理派生字段：压缩只保留「最后一次注入」，并给出「距上次使用多久」
  const subagents = [...subs.values()].sort((a, b) => a.no - b.no)
  for (const s of subagents) {
    s.lastReport = s.reports.length ? s.reports[s.reports.length - 1] : null
    s.lastActivation = s.activations.length ? s.activations[s.activations.length - 1] : null
    s.lastUsedAt = Math.max(
      (s.lastReport && s.lastReport.time) || 0,
      (s.lastActivation && s.lastActivation.time) || 0,
      s.createdAt || 0,
    )
    s.useCount = s.activations.length + (s.reports.length ? 1 : 0)
  }
  // 注入画像：压缩前要判「有没有值得让模型裁决的内容」。
  // 只有零散的跟随型注入时（runtime-context / skill-catalog / user-approval /
  // motion-memory / subagent-settled），模型并不知道哪些轮次信息可以丢，不该去问它。
  const injections = { total: 0, tokens: 0, maxSingle: 0, maxPerTurn: 0, kinds: {} }
  // 分类（哪些注入算「实质内容」）交给 compress-plan 的 judgeReview —— 那里才知道业务含义
  for (const rec of turns.values()) {
    injections.total += num(rec.injected)
    injections.tokens += num(rec.injectTokens)
    if (num(rec.injectMaxOne) > injections.maxSingle) injections.maxSingle = num(rec.injectMaxOne)
    if (num(rec.injected) > injections.maxPerTurn) injections.maxPerTurn = num(rec.injected)
    for (const k of Object.keys(rec.injectKinds || {})) {
      const n = num(rec.injectKinds[k])
      injections.kinds[k] = num(injections.kinds[k]) + n
    }
  }
  return { maxTurn, turns, compactions, turnSeqs, subagents, injections }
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

/**
 * 时钟文案：与参照时间同日只给 HH:MM:SS，跨日补 MM-DD；缺值返回空串。
 * 轮次查询只需要首尾两个时间点，逐工具不打时间（用步号定位）。
 */
export function clockOf(ms, refMs) {
  const t = Number(ms)
  if (!t) return ''
  const d = new Date(t)
  if (Number.isNaN(d.getTime())) return ''
  const p2 = (n) => String(n).padStart(2, '0')
  const hms = p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds())
  const ref = Number(refMs) ? new Date(Number(refMs)) : null
  const sameDay = !!ref && ref.getFullYear() === d.getFullYear() && ref.getMonth() === d.getMonth() && ref.getDate() === d.getDate()
  if (!ref || sameDay) return hms
  return p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + hms
}

/** 轮次时间范围文案：`12:03:11 → 12:09:45`；只有一侧就只给那一侧，都没有返回空串 */
export function spanLabel(rec) {
  const a = Number(rec && rec.atStart) || 0
  const b = Number(rec && rec.atEnd) || 0
  const sa = clockOf(a, a)
  const sb = clockOf(b, a)
  if (sa && sb) return sa + ' → ' + sb
  return sa || sb || ''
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
    // 每轮首行带起止时间（v0.5.4）：跨日补日期，缺时间就省略方括号。
    // spanLabel 对 undefined 安全，所以放在 rec 判空之前。
    const span = spanLabel(rec)
    const tHead = '轮次 ' + t + (span ? ' [' + span + ']' : '')
    if (!rec) { lines.push(tHead + '｜（无记录）'); continue }
    const users = rec.users || []
    const steps = rec.steps || []
    if (mode === 'user') {
      const body = users.length
        ? (users.length > 1 ? '（' + users.length + ' 条）' : '') + users.map(u => oneLine(u, capUser)).join(' ／ ')
        : '（无用户消息）'
      lines.push(tHead + '｜' + body)
      continue
    }
    if (mode === 'last') {
      const head = users.length ? oneLine(users[users.length - 1], capUser) : '（无用户消息）'
      lines.push(tHead + '｜用户：' + head)
      const last = pickLastTextStep(steps)
      lines.push('        末步' + (last ? ' ' + last.step : '') + '：' + (last ? oneLine(last.text, capStep) : '（本步无文本输出）'))
      continue
    }
    if (mode === 'tail') {
      const n = Math.max(1, Math.floor(Number(o.tailN) || 1))
      const head = users.length ? users.map(u => oneLine(u, capUser)).join(' ／ ') : '（无用户消息）'
      lines.push(tHead + '｜用户：' + head)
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
      lines.push(tHead + '｜用户：' + head)
      if (!seg.length) { lines.push('        （step ' + from + '-' + to + ' 无文本）'); continue }
      for (const s of seg) lines.push('  [step ' + s.step + '] ' + oneLine(s.text, capStep))
      continue
    }
    // full
    lines.push(tHead + '｜用户：' + (users.length ? users.map(u => clip(u, capUser)).join(' ／ ') : '（无用户消息）'))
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
    const asc = expandTurns(sc.turns, index.maxTurn)
    if (!asc.length) {
      out.push('【' + sc.sid + '】（请求轮次 ' + turnRangesLabel(sc.turns) + ' 超出范围：会话共 ' + (index.maxTurn || 0) + ' 轮）')
      continue
    }
    const turnNums = sc.desc ? asc.slice().reverse() : asc
    const modeLabel = sc.mode === 'user' ? '只看用户'
      : sc.mode === 'last' ? '用户 + 末步输出'
        : sc.mode === 'tail' ? '用户 + 末尾 ' + (sc.tailN || 1) + ' 步'
          : sc.mode === 'step' ? '步骤 ' + sc.stepFrom + (sc.stepTo !== sc.stepFrom ? '-' + sc.stepTo : '')
            : '整轮'
    const span = asc.length === 1 ? String(asc[0])
      : (asc.length ? asc[0] + '-' + asc[asc.length - 1] + '（' + asc.length + ' 轮）' : '（空）')
    const head = '【' + sc.sid + '｜轮次 ' + span + '｜' + modeLabel + '｜会话共 ' + (index.maxTurn || 0) + ' 轮' + (sc.desc ? '｜倒序' : '') + '】'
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
