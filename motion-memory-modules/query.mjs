/**
 * motion-memory 查询/回忆域模块（拆分自 motion-memory.js，C 档第十刀）
 *
 * memory_query 工具实现（memCmdQuery：开工总览/关键词/打开/轮次原文/智能体概览
 * + deepQueryEnhance 深度增强）+ 往时回忆（memCmdRecallPast）+ 捡回（memCmdRestore）
 * + 历史分页（memCmdHistory）。注册壳留在主文件。
 * 依赖经 createQuery(core, deps) 注入：core 为共享运行时；deps 提供
 * { resolveModelConfig, expandLinks, readTurnUserTextRetry, readAgentActive,
 *   activeIndexPath, touchActive, logQuery, recentQueries, readTurnRef,
 *   recordModelText, searchAllMemories, semanticHits }。
 */

import { histEntry, sanitizeFile } from './memory-objects.mjs'
import { pad } from './time-utils.mjs'
import { opLabel, deltaSummary } from './text-utils.mjs'
// 轮次标记域（第一批）：openTurn 的 `@` 当前会话简写
import { expandAtSession, expandSubRef } from './turn-marks.mjs'
import { withDefaultView } from './turn-digest.mjs'
import { eventScanMonthsOf } from './core.mjs'

export function createQuery(core, deps) {
  const {
    cfg, adminCfg, p, root, relOf, nowIso, parseIso, isEventRel,
    readJson, writeJson, listFiles, isTombstone, tombstone,
    necessaryDir, importantDir, archiveBaseDir, dailyBaseDir, noModelDir, periodBaseDir,
    queryOwnerOf, findImportant, findKeyword, findArchive, scopeOwner,
        scanDir, lastOpTime, pageSlice, isoStr, ownerOf, ownerKeyOfAsync,
        uniquePath, fileNameOf, presetOwnerLabel,
  } = core
  const {
    resolveModelConfig, expandLinks, readTurnUserTextRetry, readAgentActive,
    activeIndexPath, touchActive, logQuery, recentQueries, readTurnRef, readSubagentMap,
    recordModelText, searchAllMemories, semanticHits, appendTurnUsage,
    listSessions, listTurns, resolveAlias, readChatRef,
  } = deps || {}

  // 读取归档记录：优先用重要区 tombstone.movedTo 直接定位真实归档文件，
  // tombstone.at 是归档时间；没有墓碑时回退按标题扫描补充区。
  function resolveArchiveTarget(raw) {
    const s = String(raw || '').replace(/\\/g, '/')
    if (!s) return ''
    if (/^[A-Za-z]:\//.test(s) || s.startsWith('/')) return s
    return p(root(), s)
  }
  function archiveTimeOf(obj, tombstone) {
    const t = parseIso(tombstone && tombstone.at)
    if (t) return t
    const hist = Array.isArray(obj && obj.history) ? obj.history : []
    for (let i = hist.length - 1; i >= 0; i--) {
      const h = hist[i]
      if (h && h.op === 'move' && h.toPath) {
        const ht = parseIso(h.at)
        if (ht) return ht
      }
    }
    return parseIso(obj && obj.updatedAt) || parseIso(obj && obj.createdAt) || 0
  }
  async function locateArchive(title, owner) {
    const tbPath = p(importantDir(), sanitizeFile(String(title)) + '.json')
    let tb = null
    try { tb = await readJson(tbPath) } catch (e) {}
    if (tb && isTombstone(tb) && tb.movedTo) {
      const target = resolveArchiveTarget(tb.movedTo)
      const obj = target ? await readJson(target) : null
      if (obj && !isTombstone(obj) && obj.title === title) {
        const ow = ownerOf(obj)
        if (!owner || !ow || ow === owner || ow === 'memory-admin') {
          return { obj, path: target, name: fileNameOf(target), archiveAt: archiveTimeOf(obj, tb), tombstonePath: tbPath }
        }
      }
    }
    const hit = await findArchive(title, owner)
    if (!hit) return null
    return { obj: hit.obj, path: hit.path, name: hit.name, archiveAt: archiveTimeOf(hit.obj, null), tombstonePath: '' }
  }
  // v13 实验性：周期总结文件只读打开（按标题或相对路径；不改 history、不拉起）
  async function findPeriodByTitle(title) {
    const t = String(title || '').trim()
    if (!t) return null
    try {
      const files = await listFiles(periodBaseDir(), true)
      files.sort((a, b) => String(b.path).localeCompare(String(a.path)))
      for (const f of files) {
        const o = await readJson(f.path)
        if (!o || isTombstone(o) || o.kind !== 'period') continue
        if (String(o.title || '') === t || relOf(f.path) === t) return { obj: o, path: f.path }
      }
    } catch (e) {}
    return null
  }

  function periodReadText(o) {
    const lines = ['【周期总结】' + (o.title || ''), '时间：' + (o.createdAt || '') + ' · 触发：' + (o.trigger || '') + ' · 范围：' + (o.scopeLabel || '') + (o.clueMode ? ' · 线索模式' : '')]
    lines.push('【内容】' + (o.content || ''))
    const refs = []
    const ds = Array.isArray(o.detailRefs) ? o.detailRefs : []
    for (const d of ds) if (d && d.sid) refs.push(d.sid + '@' + (d.turns || d.lastTurn || ''))
    if (!refs.length) for (const st of (o.sessionTurns || [])) refs.push(String(st))
    if (refs.length) {
      lines.push('【详情记录（会话）】按新→旧；查回原会话：memory_query openTurn="<会话id>@<轮次>:user"（只看用户要求）/ :last（看结论），完整轮次去掉视图后缀')
      for (const r of refs.slice(0, 60)) lines.push('- ' + r)
    }
    if (Array.isArray(o.coveredEvents) && o.coveredEvents.length) lines.push('【覆盖事件】' + o.coveredEvents.length + ' 条')
    return lines.join('\n')
  }

  async function memCmdQuery(args, meta) {
  async function deepQueryEnhance(meta, baseText, titles) {
    try {
      const c = cfg()
      const mc0 = resolveModelConfig()
        const hasModel = !!(mc0.provider && mc0.model)
      const budget = Math.max(1024, Math.floor((Number(adminCfg().contextTokens) || 128000) * (Number(adminCfg().summaryPercent) || 50) / 100))
      const sid = (meta && meta.session) || ''
      const turn = (meta && meta.turn) || 0
      // ① 深度 3 展开：对命中的标题逐个展开关联（最多 3 个，避免爆炸）
      let expanded = ''
      let used = (baseText || '').length
      const seen = []
      const expandCap = Math.floor(budget * 0.6)
      for (const t of (titles || []).slice(0, 3)) {
        if (used > expandCap) break
        const e = await findKeyword(t, scopeOwner(meta))
        if (!e) continue
        const exp = await expandLinks(e.obj, 3, seen, Math.max(512, expandCap - used))
        if (exp.text) { expanded += (expanded ? '\n' : '') + '【' + t + ' 关联展开】\n' + exp.text; used += exp.text.length }
      }
      // ② 上下文填充：本轮前 N 步 + 每步引用，直到预算
      let ctx = ''
      const ctxBudget = budget - used
      for (let t = Math.max(1, turn - 4); t <= turn; t++) {
        if (ctx.length >= ctxBudget) break
        const step = await readTurnUserTextRetry(sid, t, 1024)
        if (step && step !== '（该轮次无文本内容）') ctx += (ctx ? '\n' : '') + '轮次' + t + '：' + step.slice(0, Math.max(128, ctxBudget - ctx.length))
      }
      // ③ 模型总结合并
      if (!hasModel) {
        // 无模型：拼接输出（基础 + 深度展开 + 上下文摘要），不调模型
        return { ok: true, text: baseText + (expanded ? '\n\n' + expanded : '') + (ctx ? '\n\n【本轮上下文】\n' + ctx.slice(0, 800) : ''), enhanced: true }
      }
      const prompt = [
        '你是运动记忆的查询整合器。基于以下基础查询结果、关联展开和本轮上下文，输出一个整合后的记忆查询报告：',
        '- 基础结果（必含）',
        '- 若关联展开有额外价值则整合进去（判断是否有必要）',
        '- 若上下文充足可扩展到更远历史/关联（判断必要性）',
        '- 只输出整合后的文本，不要 JSON。',
        '',
        '【基础结果】\n' + baseText.slice(0, 2000),
        expanded ? '【关联展开】\n' + expanded.slice(0, 2000) : '',
        ctx ? '【本轮上下文】\n' + ctx.slice(0, 1500) : '',
      ].join('\n')
      const text = await recordModelText(prompt)
      if (text) return { ok: true, text: text.trim(), enhanced: true }
      // 模型报错/空 → 正常返回基础（附报错说明）
      return { ok: true, text: baseText + '\n\n（查询增强模型未返回，已输出基础结果）', enhanced: false }
    } catch (e) {
      return { ok: true, text: baseText + '\n\n（查询增强失败：' + (e && e.message || String(e)) + '，已输出基础结果）', enhanced: false }
    }
  }
  // 1. 查询（普通查询 = 纯文件读取：活跃 + 必要 + 重要/周期关键词 + 最近事件。不调模型）
  // 深度增强（调模型整合）仅 enhance=true 时触发，默认关
    // ① 列出智能体记忆概览（先枚举有哪些智能体，再 ownerKey 定向查询）
    if (args.agents) {
      const own = queryOwnerOf(meta, args)
      const stat = {}
      const touch = (key) => { key = String(key || ''); if (!key) key = '（无归属）'; if (!stat[key]) stat[key] = { important: 0, events: 0, period: 0, recent: [] }; return key }
      const push = (key, kind, title) => { key = touch(key); stat[key][kind]++; if (stat[key].recent.length < 3) stat[key].recent.push(String(title || '')) }
      const inScope = (ow) => !own || ow === own
      for (const f of await listFiles(importantDir(), false)) {
        const o = await readJson(f.path)
        if (!o || isTombstone(o)) continue
        const ow = ownerOf(o)
        if (!inScope(ow)) continue
        push(ow, 'important', o.title)
      }
      for (const f of await listFiles(dailyBaseDir(), true)) {
        const rel = relOf(f.path)
        if (!isEventRel(rel)) continue
        if (rel.indexOf('周期记忆/') >= 0) continue
        const o = await readJson(f.path)
        if (!o || isTombstone(o) || o.kind !== 'event') continue
        const ow = ownerOf(o)
        if (!inScope(ow)) continue
        push(ow, 'events', o.title)
      }
      for (const f of await listFiles(periodBaseDir(), true)) {
        const o = await readJson(f.path)
        if (!o || isTombstone(o) || o.kind !== 'period') continue
        const ow = String(o.ownerKey || '')
        if (!inScope(ow)) continue
        push(ow, 'period', o.title)
      }
      const keys = Object.keys(stat).sort()
      if (!keys.length) return { ok: true, text: '【智能体记忆概览】（无记忆文件）', data: { agents: [] } }
      const lines = ['【智能体记忆概览】' + (own ? '（范围：' + own + '）' : '（全部）')]
      for (const k of keys) {
        const s = stat[k]
        const label = await presetOwnerLabel(k)
        lines.push('· ' + label + '：重要 ' + s.important + ' · 事件 ' + s.events + ' · 周期 ' + s.period + (s.recent.length ? ' · 最近：' + s.recent.join('；') : ''))
      }
      lines.push('（跨智能体查询：用 ownerKey=preset:xxx（id，显示名见上）配合 keyword=词 / open=标题 / recent=n 定向查询该智能体的关键词、周期、事件记忆；ownerKey=all 查询所有智能体）')
      await logQuery(meta.session, '智能体记忆概览', null)
      return { ok: true, text: lines.join('\n'), data: { agents: keys } }
    }
    // ①-0 最近会话（按智能体分组、时间倒序，零模型）
    if (args.sessions) {
      if (typeof listSessions !== 'function') return { ok: false, text: '会话索引不可用（session-index 未注入）' }
      const text = await listSessions({
        days: args.days === undefined ? 7 : args.days,
        agent: args.agent || '',
        page: args.page || 1,
        limit: args.limit || 20,
        caller: (meta && meta.session) || '',
      })
      await logQuery(meta.session, '最近会话', null)
      return { ok: true, text, data: { mode: 'sessions' } }
    }
    // ① 轮次定位阅读（openTurn）：支持单轮/多轮/多会话与轻量视图（:user / :last / :tailN）
    if (args.openTurn) {
      const rawInput = String(args.openTurn)
      // 多平台会话与记忆文档（wb:/qw:/wb_memory:/qw_memory:）：交给 chat-sessions 读取器
      if (/^\s*(wb|qw|wb_memory|qw_memory)\s*:/i.test(rawInput) && typeof readChatRef === 'function') {
        const r = await readChatRef(rawInput, { cap: 32768, turns: args.turns, page: args.page })
        await logQuery(meta.session, rawInput, null)
        return { ok: !!(r && r.ok !== false), text: (r && r.text) || '（无结果）', data: { mode: 'chat' } }
      }
      // dsh: 前缀 = 等价于不带前缀的 DSH 会话引用
      const rawRef = rawInput.replace(/(^|[;\n])\s*dsh\s*:/gi, '$1')
      // `@` 开头的会话段 = 当前会话简写（@12:last → <当前sid>@12:last）
      const atShort = /(^|[;\n])[ \t]*@/.test(rawRef)
      const curSid = (meta && meta.session) || ''
      if (atShort && !curSid) return { ok: false, text: '当前会话不可用' }
      let ref = atShort ? expandAtSession(rawRef, curSid) : rawRef
      // 血统别名：parent / ^ 上一级，root 顶层；可带 @轮次:视图（parent@12:full）
      const mAlias = /^\s*(parent|\^|root)(@.*)?$/i.exec(String(ref).trim())
      if (mAlias && typeof resolveAlias === 'function') {
        const tgt = resolveAlias(mAlias[1], curSid)
        if (!tgt) return { ok: false, text: '当前会话没有上级（parent/root 不可用）' }
        ref = tgt + (mAlias[2] || '')
      }
      // `S1@5:last` / `sub:S1@5`：子代理编号 → childId（编号见压缩产物的子代理名录）。
      // 子代理会话在 sessions 下的目录名就是裸 childId，替换后 readTurnRef 直接读它自己的轮次。
      if (/(^|[;\n])[ \t]*(?:sub:)?S\d+@/i.test(ref)) {
        try {
          const subMap = readSubagentMap ? await readSubagentMap(curSid) : null
          if (subMap && Object.keys(subMap).length) ref = expandSubRef(ref, subMap)
        } catch (e) {}
      }
      // 只给会话 id（或当前会话 `@`）→ 最近轮次列表：24h 内优先、倒序、分页
      const mRecent = /^\s*([^@;\s]+)@?\s*$/.exec(String(ref))
      if (mRecent && typeof listTurns === 'function') {
        const rsid = mRecent[1]
        if (/^session-/.test(rsid) || /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(rsid)) {
          const text = await listTurns(rsid, { page: args.page || 1, per: args.turns || 30 })
          await logQuery(meta.session, '最近轮次 ' + rsid, null)
          return { ok: true, text, data: { mode: 'recentTurns', sid: rsid } }
        }
      }
      // v0.5.5：默认视图 = 用户 + 末尾步（与 `:last` 同一档），不再把整轮回答全倒出来；
      // 想读原文必须显式写 `:full` / `:stepN` / `:tailN`。这一层改写只影响 openTurn。
      const effRef = withDefaultView(ref, 'last')
      const keysRaw = Array.isArray(args.keys) ? args.keys.join(',') : String(args.keys || '')
      // `only` / `只看概况`：只要概况，不要原文——省掉一次 readTurnRef（最多 32768 字符）
      const onlyMode = /(^|[\s,;，；])(only|只看概况)(?=$|[\s,;，；])/i.test(keysRaw)
      // 概况只在「摘要型视图」（全部会话段都是 :last）里自动出现；
      // 落到原文的视图（:full / :stepN / :tailN / :user）不追加，避免信息爆炸。
      const forceStats = String(effRef).split(/[;\n]+/).map(s => s.trim()).filter(Boolean)
        .every(s => /:(last|末步|末)$/i.test(s))
      const text = onlyMode ? '' : await readTurnRef(effRef, 32768)
      await logQuery(meta.session, ref, null)
      // 轻量视图与多值查询自带【会话｜轮次｜视图】表头，不再包旧的一层
        const digest = /:\s*(user|users|用户|last|末步|末|full|all|全)\s*$/i.test(effRef)
          || /[;,\n]/.test(effRef) || /@\d+\s*[-~～]\s*\d+/.test(effRef)
        // 轮次概况（v0.5.5）：默认视图自动附带；带 keys 时再叠加插件解读与内置明细。
        // 失败/超时都不影响轮次内容本身（appendTurnUsage 内部已兜底并返回空串）。
        let usage = ''
        if (typeof appendTurnUsage === 'function') {
          try { usage = (await appendTurnUsage(effRef, args.keys, { forceStats })) || '' } catch (e) { usage = '' }
        }
        const body = onlyMode
          ? (usage || '【本轮概况】\n  ·（本轮没有可总结的工具使用记录）')
          : (digest ? text : '【对话轮次 ' + ref + '】\n' + text) + (usage ? '\n' + usage : '')
        return { ok: true, text: body, data: { ref, digest, only: onlyMode, usage: !!usage } }
    }
    // ② 打开指定标题阅读（关联展开 + 历史记录）
    if (args.open) {
      const qOwnerOpen = queryOwnerOf(meta, args)
      let found = await findImportant(args.open, qOwnerOpen)
      let fromArchive = false
      let archiveInfo = null
      if (!found) {
        archiveInfo = await locateArchive(args.open, qOwnerOpen)
        if (archiveInfo) {
          found = { obj: archiveInfo.obj, path: archiveInfo.path, name: archiveInfo.name }
          fromArchive = true
        }
      }
      if (!found) {
        const pf = await findPeriodByTitle(args.open)
        if (pf) {
          await logQuery(meta.session, args.open, args.open).catch(() => {})
          return { ok: true, text: periodReadText(pf.obj), data: { title: pf.obj.title, kind: 'period', clueMode: !!pf.obj.clueMode, content: pf.obj.content || '', sessionTurns: pf.obj.sessionTurns || [], detailRefs: pf.obj.detailRefs || [] } }
        }
      }
      if (!found) return { ok: false, text: '未找到标题：' + args.open + '（重要区/补充区/周期记忆均未找到；可先 keyword 搜索，或开启 queryOtherAgents 扩大范围）' }
      found.obj.lastAccessedAt = nowIso()
      found.obj.history = found.obj.history || []
      // 防重（v5.1）：同 agent + 同会话 + 同一天 的重复阅读不新增记录，只追加时间到 times 数组
      // （评分按 times 按天去重计一次；跨天/跨会话/跨 agent 阅读才新增记录）
      const nowI = nowIso()
      const sameCtx = found.obj.history.filter(h => h.op === 'query' && h.session === meta.session && (meta.agent ? h.agent === meta.agent : true) && String(h.at || '').slice(0, 10) === nowI.slice(0, 10))
      if (sameCtx.length) {
        const rec = sameCtx[sameCtx.length - 1]
        rec.times = Array.isArray(rec.times) ? rec.times : (rec.at ? [rec.at] : [])
        rec.times.push(nowI)
      } else {
        const entry = histEntry('query', { ...meta, note: '回忆查询：' + args.open })
        entry.times = [nowI]
        found.obj.history.push(entry)
      }
      found.obj.history = found.obj.history.slice(-50)  // 防膨胀：与 update/界面保存对齐
      let activeUpdated = false
      if (fromArchive) {
        const destName = fileNameOf(found.path) || (sanitizeFile(String(args.open)) + '.json')
        const baseDest = p(importantDir(), destName)
        const atBase = await readJson(baseDest)
        const dst = (!atBase || isTombstone(atBase)) ? baseDest : await uniquePath(importantDir(), destName)
        found.obj.location = 'important'
        found.obj.history.push(histEntry('restore', {
          ...meta,
          note: 'open 自动拉起：补充 → 重要',
          fromPath: relOf(found.path),
          toPath: relOf(dst),
        }))
        found.obj.history = found.obj.history.slice(-50)
        found.obj.updatedAt = nowIso()
        await writeJson(dst, found.obj)
        await tombstone(found.path, dst)
        try {
          await touchActive(meta, relOf(dst), 'memory_open_promote', undefined, [
            { title: String(args.open), kind: 'important', ref: relOf(dst) },
          ])
          activeUpdated = !!(meta && (meta.agent || meta.session))
        } catch (e) {}
        found = { obj: found.obj, path: dst, name: fileNameOf(dst) }
      } else {
        await writeJson(found.path, found.obj)
      }
      const c = cfg()
      const qn = args.queryHistory === undefined ? (c.queryHistoryN || 0) : (args.queryHistory === -1 ? 5 : Math.max(0, args.queryHistory))
      const un = args.updateHistory === undefined ? (c.updateHistoryN || 0) : (args.updateHistory === -1 ? 5 : Math.max(0, args.updateHistory))
      const links = (found.obj.links && found.obj.links.children || []).concat(found.obj.links && found.obj.links.parents || [])
      let contentMd = String(found.obj.content || '')
      const kwLinks = links.filter(l => l.kind === 'keyword' && l.title && contentMd.indexOf(l.title) >= 0)
      for (const kl of kwLinks) {
        const href = '记忆累积/' + (kl.location === 'archive' ? '补充' : '重要') + '/' + sanitizeFile(kl.title) + '.json'
        contentMd = contentMd.split(kl.title).join('[' + kl.title + '](' + href + ')')
      }
      const lines = []
      if (fromArchive) {
        const at = archiveInfo && archiveInfo.archiveAt
        lines.push('【归档拉起】' + (at ? '归档时间 ' + isoStr(at) + '（' + isoStr(at).slice(0, 7) + '）；' : '') + (activeUpdated ? '已从补充区移回重要区并更新当前活跃关键词' : '已从补充区移回重要区'))
      }
      lines.push('【内容】' + contentMd, '【记忆理由】' + (found.obj.reason || '（无）'))
      if (qn > 0) {
        const queries = (await recentQueries(qn)).map(q => q.at + ' ' + (q.keyword || q.opened || '-'))
        lines.push('【最近查询】' + (queries.length ? queries.join('；') : '（无）'))
      }
      if (un > 0) {
        const updates = (found.obj.history || []).filter(h => h.keep && (h.op === 'update' || h.op === 'create')).slice(-un)
        lines.push('【最近增量更新】' + (updates.length ? updates.map(u => u.at + ' ' + opLabel(u.op) + (u.note ? ' ' + u.note : '')).join('；') : '（无）'))
      }
      if (links.length) lines.push('【关联】' + links.map(l => {
        if (l.kind === 'keyword') return '[' + l.title + '](记忆累积/' + (l.location === 'archive' ? '补充' : '重要') + '/' + sanitizeFile(l.title) + '.json)'
        if (l.kind === 'turn') return '[轮次 ' + l.ref + '](turn:' + l.ref + ')'
        if (l.kind === 'active') return '[智能体活跃 ' + (l.agent || '') + '](active:' + (l.agent || '') + ')'
        return l.path || l.title || ''
      }).join('；'))
      const eff = (args.expandDepth === undefined || args.expandDepth === -1) ? (c.cascadeDepth === undefined ? 1 : c.cascadeDepth) : args.expandDepth
      if (eff > 0 && links.length) {
        const exp = await expandLinks(found.obj, eff, ['k:' + (found.obj.title || '')], c.injectLimitBytes || 4096)
        if (exp.text) lines.push('【关联展开】' + exp.text + (exp.capped ? '\n（超出上限已截断）' : ''))
      }
      await logQuery(meta.session, args.keyword || args.open, args.open)
      return { ok: true, text: lines.join('\n'), data: { title: args.open, content: found.obj.content, reason: found.obj.reason } }
    }
    // ③ 开工总览（默认）+ keyword 匹配列表 + enhance 深度增强
    const myOwnerKey = (meta && meta.agent && String(meta.agent).indexOf('preset:') === 0) ? String(meta.agent) : (meta && meta.session) || ''
    const myAct = myOwnerKey ? await readAgentActive(myOwnerKey) : null
    const parts = []
    // v7：必要记忆已迁到智能体活跃 custom；旧目录 `必要/<sid>.json` 仅作兼容兜底
    const nec = await readJson(p(necessaryDir(), meta.session + '.json'))
    const necText = (nec && nec.content) ? String(nec.content) : ((myAct && myAct.obj && myAct.obj.custom) ? String(myAct.obj.custom) : '')
    parts.push('【必要记忆】' + (necText || '（无）'))
    const myKwTitles = []
    if (myAct && myAct.obj) {
      const o = myAct.obj
      const segs = ['智能体 ' + myOwnerKey]
      // v7：关键词（refs 派生）+ works；custom 已在【必要记忆】显示，不重复
      if (Array.isArray(o.refs) && o.refs.length) {
        const seen = new Set()
        for (const r of o.refs) { if (r && r.title && !seen.has(r.title)) { seen.add(r.title); myKwTitles.push(String(r.title)) } }
        if (myKwTitles.length) segs.push('【关键词】' + myKwTitles.slice(0, 10).join('、'))
      }
      const works = Array.isArray(o.works) ? o.works.slice(0, 3) : []
      if (works.length) segs.push('【会话工作】' + works.map(w => (w.sid ? '[' + String(w.sid).slice(-8) + '] ' : '') + String(w.text || '').slice(0, 100)).join('；'))
      else if (o.summary) segs.push('【会话工作】' + String(o.summary).slice(0, 200))
      parts.push('【当前活跃】' + segs.join('\n'))
    } else {
      parts.push('【当前活跃】（本智能体无活跃摘要）')
    }
    const idx = await readJson(activeIndexPath())
    const idxKw = (idx && Array.isArray(idx.refs)) ? idx.refs.filter(r => r && (r.kind === 'keyword' || r.kind === 'important' || r.kind === 'archive') && r.title).map(r => String(r.title)) : []
    const myKwSet = new Set(myKwTitles.slice(0, 10))
    const idxKwNew = idxKw.filter((x, i) => idxKw.indexOf(x) === i && !myKwSet.has(x)).slice(0, 10)
    const idxAgents = (idx && Array.isArray(idx.agents)) ? idx.agents : []
    if (idx && ((idx.refs || []).length || idxAgents.length)) {
      const lines = ['【活跃索引】']
      if ((idx.recentPeriods || []).length) lines.push('周期：' + idx.recentPeriods.map(r => r.split('/').pop()).join('、'))
      // 关键词去重：本智能体当前活跃已列出的不再重复
      if (idxKwNew.length) lines.push('其他关键词：' + idxKwNew.join('、'))
      if ((idx.refs || []).length) {
        const ev = (idx.refs || []).filter(r => r.kind === 'event').slice(0, 5)
        if (ev.length) lines.push('事件：' + ev.map(r => r.title).join('、'))
      }
      // 本智能体已在【当前活跃】展示，索引里只列其他智能体
      if (idxAgents.length) {
        const agentLabels = []
        for (const a of idxAgents.slice(0, 5)) {
          if (a.agent === myOwnerKey) continue
          agentLabels.push(await presetOwnerLabel(a.agent) + (a.summary ? '：' + a.summary.slice(0, 40) : ''))
        }
        if (agentLabels.length) lines.push('其他智能体：' + agentLabels.join('；'))
      }
      if (lines.length > 1) parts.push(lines.join('\n'))
    } else {
      parts.push('【活跃索引】（无，可在产生记忆后查看）')
    }
    const n = Math.max(1, args.recent || cfg().recentOverviewN || 3)
    const qOwner = queryOwnerOf(meta, args)
    const evs = []
    // v5 定向扫描：按 年/月 目录从新到旧翻，取最近 n 条事件（避免全量递归扫全部日期）
    const now = new Date()
    const scanMonths = eventScanMonthsOf(cfg())
    for (let i = 0; i < scanMonths && evs.length < n; i++) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1)
      const ym = String(d.getFullYear()) + '/' + pad(d.getMonth() + 1)
      const files = await listFiles(p(dailyBaseDir(), ym), false).catch(() => [])
      files.sort((a, b) => (b.name < a.name ? -1 : b.name > a.name ? 1 : 0))
      for (const f of files) {
        const rel = relOf(f.path)
        // 聚合文件（v5：年/月/session-<sid>.json）isEventRel 不认（只认 年/月/日 散事件命名），
        // 但它是 kind=event 的轮次总结载体，最近事件总览必须包含——单独放行
        const isAgg = /^session-[\w-]+\.json$/.test(f.name)
        if (!isEventRel(rel) && !isAgg) continue
        const o = await readJson(f.path)
        if (o && !isTombstone(o) && o.kind === 'event') {
          if (qOwner) {
            let ow = ownerOf(o)
            // 聚合文件 createdBy.agent 可能是模型 id（对话跟踪自动创建），归属按会话解析（preset:xxx）
            if (isAgg && o.sessionRef && o.sessionRef.sessionId) {
              try { const ok = await ownerKeyOfAsync(o.sessionRef.sessionId); if (ok) ow = ok } catch (e) {}
            }
            if (ow && ow !== qOwner && ow !== 'memory-admin') continue
          }
          evs.push(o)
          if (evs.length >= n) break
        }
      }
    }
    // 排序：聚合文件多次追加轮次（updatedAt 变化）也按最新活动排，散事件 updatedAt≈createdAt
    evs.sort((a, b) => parseIso(b.updatedAt || b.createdAt) - parseIso(a.updatedAt || a.createdAt))
    const top = evs.slice(0, n)
    parts.push('【最近' + top.length + '条事件记忆总览】' + (top.length ? top.map(o => o.title + '（' + o.createdAt + '）').join('；') : '（无）'))
    const noModelPending = []
    for (const f of await listFiles(noModelDir(), true)) {
      const o = await readJson(f.path)
      if (o && !isTombstone(o) && o.kind === 'no-model' && !o.summarizedAt) noModelPending.push(o)
    }
    if (noModelPending.length) {
      noModelPending.sort((a, b) => parseIso(b.updatedAt) - parseIso(a.updatedAt))
      parts.push('【无模型待整理】' + noModelPending.slice(0, 3).map(o => (o.title || '') + '（轮次' + (o.turn || '?') + '）').join('；') + '（可经周期总结或模型总结转正）')
    }
    let titles = []
    if (args.keyword) {
      const expOwner = queryOwnerOf(meta, args)
      const hits = await searchAllMemories(args.keyword, false, expOwner)
      // v7 曝光观测（只记不评分）：命中前 10 条更新 lastSeenAt / exposureCount（按天去重），不参与强度与闲置判定
      try {
        const today = nowIso().slice(0, 10)
        for (const h of hits.slice(0, 10)) {
          const f = await findKeyword(h.title, expOwner)
          if (!f || !f.obj) continue
          const o = f.obj
          o.lastSeenAt = nowIso()
          if (o.lastExposureDay !== today) { o.lastExposureDay = today; o.exposureCount = (Number(o.exposureCount) || 0) + 1 }
          await writeJson(f.path, o)
        }
      } catch (eExp) {}
      titles = hits.map(h => h.title)
      const zones = hits.map(h => h.zone)
      parts.push('【记忆匹配标题】' + (titles.length ? titles.map((t, i) => t + (zones[i] === 'period' ? '（周期）' : '')).join('；') : '（无）'))
      // P0-1：语义召回融合（enabled 时）——关键词未命中的语义近似条目单独列出并标注相似度
      if (cfg().semanticSearch && cfg().semanticSearch.enabled) {
        const semantic = await semanticHits(args.keyword)
        const kwSet = new Set(titles)
        const extra = []
        for (const s of semantic) {
          if (!kwSet.has(s.title) && !extra.some(x => x.title === s.title)) extra.push(s)
        }
        if (extra.length) {
          for (const s of extra) { titles.push(s.title); zones.push('') }
          parts.push('【语义匹配（关键词未命中）】' + extra.map(s => s.title + '（' + (s.zone === 'period' ? '周期·' : '') + '相似度 ' + s.sim.toFixed(2) + '）').join('；'))
        }
      }
    }
    await logQuery(meta.session, args.keyword || '', null)
    const baseText = parts.join('\n\n')
    if (args.enhance) {
      const enhanced = await deepQueryEnhance(meta, baseText, titles)
      return { ok: true, text: enhanced.text, data: { necessary: necText || '', recent: top.map(o => ({ title: o.title, createdAt: o.createdAt })), titles } }
    }
    return { ok: true, text: baseText, data: { necessary: necText || '', recent: top.map(o => ({ title: o.title, createdAt: o.createdAt })), titles } }
  }
  // 3. 往时回忆
  async function memCmdRecallPast(args, meta) {
    const now0 = new Date()
    const t = new Date(now0)
    t.setMonth(t.getMonth() - Math.max(0, args.months || 0))
    t.setDate(t.getDate() - Math.max(0, args.days || 0))
    const tMs = t.getTime()
    const list = []
    for (const e of await scanDir(archiveBaseDir(), true, scopeOwner(meta))) {
      const last = lastOpTime(e.obj)
      if (last >= tMs) list.push({ title: e.obj.title, last, path: e.path })
    }
    list.sort((a, b) => b.last - a.last)
    const pg = pageSlice(list, args.page, 10)
    await logQuery(meta.session, '往时回忆 ' + (args.months || 0) + '月' + (args.days || 0) + '日', null)
    return {
      ok: true,
      text: '【补充记忆·往时回忆 ' + (args.months || 0) + '月' + (args.days || 0) + '日→现在】共 ' + pg.total + ' 条，第 ' + pg.page + ' 页' + (pg.items.length ? '\n' + pg.items.map((x, i) => (pg.page - 1) * 10 + i + 1 + '. ' + x.title + '（最后操作 ' + isoStr(x.last) + '）').join('\n') + '\n（可用 memory（cmd=restore）捡回）' : ''),
      data: { items: pg.items.map(x => ({ title: x.title, last: isoStr(x.last) })), page: pg.page, total: pg.total },
    }
  }

  // 8. 捡回
  async function memCmdRestore(args, meta) {
      const loc = await locateArchive(args.title, scopeOwner(meta))
      if (!loc) return { ok: false, text: '补充文件夹中未找到：' + args.title + '（仅限本智能体记忆；开启 queryOtherAgents 可扩大到其他智能体）' }
      const found = { obj: loc.obj, path: loc.path, name: loc.name }
    const existing = await findImportant(args.title, scopeOwner(meta))
    if (existing) {
      existing.obj.content = (existing.obj.content ? existing.obj.content + '\n' : '') + found.obj.content
      existing.obj.links = existing.obj.links || { parents: [], children: [] }
      existing.obj.links.children.push({ kind: 'keyword', location: 'archive', title: found.obj.title })
      existing.obj.history.push(histEntry('restore', { ...meta, note: '回忆到补充记忆文件：' + relOf(found.path), fromPath: relOf(found.path), toPath: relOf(existing.path) }))
      existing.obj.updatedAt = nowIso()
      await writeJson(existing.path, existing.obj)
      await tombstone(found.path, existing.path)
        await touchActive(meta, relOf(existing.path), 'memory_restore', undefined, [{ title: args.title, kind: 'important', ref: relOf(existing.path) }])
      return { ok: true, text: '已捡回并合并到同名记忆：' + args.title + '（补充内容已追加）' }
    }
    const dst = await uniquePath(importantDir(), fileNameOf(found.path))
    found.obj.location = 'important'
    found.obj.history.push(histEntry('move', { ...meta, note: '回忆捡回：移入重要', fromPath: relOf(found.path), toPath: relOf(dst) }))
    found.obj.updatedAt = nowIso()
    await writeJson(dst, found.obj)
    await tombstone(found.path, dst)
      await touchActive(meta, relOf(dst), 'memory_restore', undefined, [{ title: args.title, kind: 'important', ref: relOf(dst) }])
    return { ok: true, text: '已捡回移入重要：' + args.title + '（' + relOf(dst) + '）' }
  }

  // 10. 历史分页
  async function memCmdHistory(args, meta) {
    const copies = []
    const hOwner = scopeOwner(meta)
    const a = await findImportant(args.title, hOwner)
    if (a) copies.push({ obj: a.obj, zone: 'important' })
    const b = await findArchive(args.title, hOwner)
    if (b) copies.push({ obj: b.obj, zone: 'archive' })
    if (!copies.length) return { ok: false, text: '未找到：' + args.title + '（仅限本智能体记忆）' }
    const all = []
    for (const c of copies) {
      ;(c.obj.history || []).forEach((h) => all.push({ at: parseIso(h.at), h, zone: c.zone }))
    }
    all.sort((x, y) => y.at - x.at)
    const size = Math.max(1, args.pageSize || cfg().historyPageSize || 20)
    const pg = pageSlice(all, args.page, size)
    const lines = ['【' + args.title + ' 历史操作记录】共 ' + pg.total + ' 条，第 ' + pg.page + ' 页（每页 ' + pg.pageSize + '）']
    for (const x of pg.items) {
      lines.push(x.h.at + ' ' + opLabel(x.h.op) + ' keep=' + (x.h.keep === false ? 'false' : 'true') + ' agent=' + (x.h.agent || '-') + ' ' + (x.h.session || '') + '@' + (x.h.turn || 0) + ' [' + x.zone + ']' + (x.h.note ? ' ' + x.h.note : '') + (x.h.delta && x.h.delta.length ? '\n  ' + deltaSummary(x.h.delta) : ''))
    }
    return { ok: true, text: lines.join('\n'), data: { total: pg.total, page: pg.page } }
  }

  return {
    memCmdQuery, memCmdRecallPast, memCmdRestore, memCmdHistory,
  }
}
