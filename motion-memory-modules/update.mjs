/**
 * motion-memory 版本更新域模块（拆分自 motion-memory.js，C 档）
 *
 * 版本检查/更新：git 分支（fetch/pull）与非 git 分支（清单驱动增量下载覆盖）。
 * 依赖经 createUpdate(core, deps) 注入：core 为共享运行时，deps 提供
 *   { execFileCb, createHash }（node 模块，由主文件顶层 import 传入）。
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync, statSync, readdirSync, rmSync, rmdirSync, unlinkSync } from 'node:fs'
// npm 包是 .tgz（gzip + tar）：只解 gzip，tar 用本模块的最小解析器（不引第三方依赖）
import { gunzipSync } from 'node:zlib'
// 版本配对域（纯函数 + 本机 DSH 版本探测）：检查更新的提示按"插件版本 ↔ DSH 版本"口径给出
import { loadCompatTable, pluginVersionOf, detectDshVersion, evaluatePairing, pairingLine, cmpVer, normPolicy, policyLabel, pairingLevel, levelLabel, updateTarget } from './compat.mjs'
import { normAbs } from './core.mjs'

/**
 * 清单里的相对路径校验（导出以便自测）：拒给绝对路径 / 盘符 / 任何 .. 与空段，
 * 并再验一次归一化后仍落在 base 内。
 * 旧实现直接把清单 key 拼进 p(base, key) 就下载、激活时再写出去 —— 一个 "../.."
 * 就能写到插件目录外，而激活发生在重启自检里，等于「远端清单可控 = 本机任意文件写入」。
 */
export function safeRel(base, rel) {
  const r = String(rel == null ? '' : rel).replace(/\\/g, '/').trim()
  if (!r) return ''
  if (r.startsWith('/') || /^[A-Za-z]:/.test(r)) return ''
  const segs = r.split('/')
  if (segs.some((s) => s === '' || s === '.')) return ''
  if (segs.some((s) => s === '..')) return ''
  const nb = normAbs(base)
  const na = normAbs(String(base || '').replace(/[\\/]+$/, '') + '/' + r)
  if (!nb || !na) return ''
  if (!(na === nb || na.startsWith(nb + '/'))) return ''
  return r
}

/**
 * 最小 tar 解析（导出以便自测）：把 npm 的 `.tgz` 解成 [{ path, buf }]。
 *
 * 只认 regular file，跳过目录 / 链接 / 设备节点；支持 GNU 长名（typeflag 'L'）与
 * pax 头（'x'/'g' 里的 `path=`），因为 npm 打出来的包偶尔会带 pax 头。
 * 不校验头部 checksum —— 每个文件最终都要过 MANIFEST 的 sha256，那是更强的校验。
 * 路径**保持包内原样**（带 `package/` 前缀），由调用方决定剥不剥。
 *
 * @param {Buffer} gz .tgz 原始字节
 * @returns {{path:string, buf:Buffer}[]}
 */
export function gunzipUntar(gz) {
  const raw = gunzipSync(Buffer.from(gz))
  const out = []
  let off = 0
  let pendingName = ''
  const cstr = (b, s, e) => { let i = s; while (i < e && b[i] !== 0) i++; return b.slice(s, i).toString('utf8') }
  while (off + 512 <= raw.length) {
    const h = raw.subarray(off, off + 512)
    let zero = true
    for (let i = 0; i < 512; i++) { if (h[i] !== 0) { zero = false; break } }
    if (zero) break                                   // 全零块 = 归档结束
    const name = cstr(h, 0, 100)
    const prefix = cstr(h, 345, 500)
    const size = parseInt(cstr(h, 124, 136).trim() || '0', 8) || 0
    const type = h[156] === 0 ? '0' : String.fromCharCode(h[156])
    const dataStart = off + 512
    const dataEnd = Math.min(dataStart + size, raw.length)
    off = dataStart + Math.ceil(size / 512) * 512      // 数据区按 512 对齐
    let full = prefix ? prefix + '/' + name : name
    if (pendingName) { full = pendingName; pendingName = '' }
    if (type === 'L') { pendingName = raw.slice(dataStart, dataEnd).toString('utf8').replace(/\0+$/, ''); continue }
    if (type === 'x' || type === 'g') {
      const pax = raw.slice(dataStart, dataEnd).toString('utf8')
      const m = pax.match(/(?:^|\n)\d+ path=([^\n]+)/)
      if (m) pendingName = m[1]
      continue
    }
    if (type !== '0' && type !== '7') continue          // 目录(5)/符号链接(2)/硬链接(1) 一律跳过
    out.push({ path: full, buf: raw.slice(dataStart, dataEnd) })
  }
  return out
}

export function createUpdate(core, deps) {
  const { execFileCb, createHash, probeIface } = deps || {}
  const {
    state, ctx, p, pluginGitDir, pluginDir, readJsonFileNative, parseRemoteJson,
    nativeWriteAllowed, cfg, nowIso, dshHome, dshProfile,
  } = core

  const UPDATE_PROJECT_URL = 'https://github.com/li3-feng2-jie2/dsh-motion-memory'
  // npm 上的正式包名（本机合并包变体 dsh-motion-memory-bundle 不参与更新，更新只认它）
  const NPM_PACKAGE = 'dsh-motion-memory'
  /**
   * 三源版本探测：**npm 官方 → npm 国内镜像 → GitHub raw**，顺序尝试、命中即停。
   * 前两个是 registry 的 latest 文档，自带 dist.tarball，下载路径可直接用；GitHub 只给版本号。
   * 三个都失败才判「联网不可用」——按用户要求，此时停止检查，不再发任何请求。
   */
  const REMOTE_SOURCES = [
    { id: 'npmjs', label: 'npm', registry: true, url: () => 'https://registry.npmjs.org/' + NPM_PACKAGE + '/latest' },
    { id: 'npmmirror', label: 'npm 镜像', registry: true, url: () => 'https://registry.npmmirror.com/' + NPM_PACKAGE + '/latest' },
    { id: 'github', label: 'GitHub', registry: false, url: () => 'https://raw.githubusercontent.com/li3-feng2-jie2/dsh-motion-memory/main/package.json' },
  ]
  /**
   * 依次问三个源要版本号。
   * @returns {Promise<{ok:boolean, version:string, source:string, sourceLabel:string, registry:boolean, tarball:string, tried:object[]}>}
   */
  async function remoteVersions() {
    const tried = []
    for (const s of REMOTE_SOURCES) {
      try {
        const resp = await fetch(s.url(), { signal: AbortSignal.timeout(8000), headers: { accept: 'application/json' } })
        if (!resp || !resp.ok) { tried.push({ id: s.id, ok: false, why: 'HTTP ' + (resp && resp.status) }); continue }
        const j = await parseRemoteJson(resp)
        const version = String((j && j.version) || '')
        if (!version) { tried.push({ id: s.id, ok: false, why: '响应里没有 version' }); continue }
        tried.push({ id: s.id, ok: true, why: '' })
        return {
          ok: true, version, source: s.id, sourceLabel: s.label, registry: !!s.registry,
          tarball: (j && j.dist && j.dist.tarball) ? String(j.dist.tarball) : '', tried,
        }
      } catch (e) { tried.push({ id: s.id, ok: false, why: String((e && e.message) || e) }) }
    }
    return { ok: false, version: '', source: '', sourceLabel: '', registry: false, tarball: '', tried }
  }
  // 三源全失败时的提示（逐源写原因，便于区分「网络不通」与「包名/文档异常」）
  function sourcesTriedText(tried) {
    const list = (tried || []).map(t => t.id + '：' + (t.why || '失败')).join('；')
    return '检查更新失败：联网不可用（npm / 镜像 / GitHub 均不可达）' + (list ? '\n' + list : '')
  }

  // 只对「确实是本插件仓库」的工作副本做 fetch/merge。插件常被 clone 进用户自己的仓库目录，
  // 旧实现只看「上溯能找到 .git」就动手，于是每次启动都会 fast-forward 那个仓库。
  const ALLOWED_REMOTES = [
    /[/\\]li3-feng2-jie2[/\\]dsh-motion-memory(-bundle)?(\.git)?$/i,
  ]
  async function gitOriginAllowed(dir) {
    const r = await execGit(['remote', 'get-url', 'origin'], { cwd: dir })
    if (!r.ok || !r.out) return false
    const u = String(r.out).trim().replace(/\.git$/i, '')
    return ALLOWED_REMOTES.some((re) => re.test(u))
  }
  // 清单路径校验见模块级 safeRel（导出供自测）

  function execGit(args, opts) {
    return new Promise((resolve) => {
      try {
        execFileCb('git', args, Object.assign({ timeout: 20000, windowsHide: true, encoding: 'utf8' }, opts || {}), (err, stdout, stderr) => {
          if (err) resolve({ ok: false, error: String(stderr || err.message || '').trim() || String(err.message || '') })
          else resolve({ ok: true, out: String(stdout || '').trim() })
        })
      } catch (e) { resolve({ ok: false, error: String((e && e.message) || e) }) }
    })
  }
  async function pluginVersionInfo() {
    const dir = pluginGitDir()
    if (!dir) return { git: false, version: '0.1.0', projectUrl: UPDATE_PROJECT_URL }
    const tag = await execGit(['describe', '--tags', '--always'], { cwd: dir })
    const head = await execGit(['rev-parse', '--short', 'HEAD'], { cwd: dir })
    const remote = await execGit(['remote', 'get-url', 'origin'], { cwd: dir })
    const pkg = readJsonFileNative(p(dir, 'package.json'))
    return {
      git: true, dir, version: (pkg && pkg.version) || '0.1.0',
      tag: tag.ok ? tag.out : '', head: head.ok ? head.out : '',
      remote: remote.ok ? remote.out : '',
      projectUrl: (pkg && pkg.repository && pkg.repository.url) ? String(pkg.repository.url).replace(/^git\+/, '').replace(/\.git$/, '') : UPDATE_PROJECT_URL,
    }
  }
  // 更新范围策略（配置项 updatePolicy）：exact=只认精确配对 / epoch=默认，精确配对+同接口世代 / family=再放宽到同子版本族
  function curPolicy() {
    try { return normPolicy(cfg() && cfg().updatePolicy) } catch (e) { return 'epoch' }
  }
  function curDsh() {
    return detectDshVersion({ pluginDir: pluginDir(), home: dshHome ? dshHome() : '', profile: dshProfile ? dshProfile() : '' })
  }
  // ── 版本配对（插件版本 ↔ DSH 版本）────────────────────────────────────
  // 本机信息：插件版本（自身 package.json）+ 本机 DSH 版本（磁盘探测）+ 本机自带适配表（compat.json）的判定，
  // 以及"在更新范围策略下，本机能升到的最新插件版本"。纯本地读取、不联网。
  function localPairing() {
    const dir = pluginDir()
    const table = loadCompatTable(dir)
    const plugin = pluginVersionOf(dir) || '?'
    const dsh = curDsh()
    // 接口自检：把「实际探测到的能力」作为判定依据，版本号只用于显示。
    // 探测失败（非插件 ctx 环境，如脚本里调用）就退回纯版本判定，不影响可用性。
    let probe = null
    try { if (typeof probeIface === 'function') probe = probeIface() } catch (e) { probe = null }
    const r = evaluatePairing(table, plugin, dsh.version, probe)
    const policy = curPolicy()
    // 更新目标 = 策略允许范围内、适配本机 DSH 的最高插件版本
    const target = updateTarget(table, dsh.version, policy)
    const lines = [pairingLine(r)]
    if (target && target.version === plugin) lines[0] += ' · 已是最新'
    else if (target && cmpVer(target.version, plugin) > 0) lines[0] += ' · 可更新至 v' + target.version + (target.level === 'exact' ? '' : '（' + target.label + '）')
    else lines[0] += ' · 无适配本机的可更新版本'
    // 自检明细只在有缺项时展开：全通过时一行不占地方
    const ps = r.probe
    if (ps) {
      if (ps.failed && ps.failed.length) lines.push('接口自检 ' + ps.text + ' · 缺失（必需）：' + ps.failed.join('、'))
      else if (ps.warned && ps.warned.length) lines.push('接口自检 ' + ps.text + ' · 缺项（可选，对应功能会降级）：' + ps.warned.join('、'))
    }
    return {
      plugin, dsh: dsh.version, dshVersion: dsh.version, dshSource: dsh.source || '', status: r.status, label: r.label,
      probe: ps || null,
      // 原始探测结果（{checks:[...]}），供更新门复用：只有它能表达「接口在位 ⇒ 可运行」，
      // probe 字段是给人看的摘要（failed/warned/text），喂给 pairingLevel 无效。
      probeRaw: probe,
      policy, policyLabel: policyLabel(policy),
      latestStable: target ? target.version : '', target,
      text: lines.join('\n'),
    }
  }
  // 远端适配表：git 安装读远端分支里的 compat.json；手动安装取 GitHub raw（都失败返回 null，不影响检查结果）
  async function remoteCompatTable(dir) {
    try {
      if (dir) {
        const r = await execGit(['show', '@{u}:compat.json'], { cwd: dir, timeout: 15000 })
        if (r.ok && r.out) {
          const t = JSON.parse(r.out.charCodeAt(0) === 0xFEFF ? r.out.slice(1) : r.out)
          if (t && Array.isArray(t.entries)) return t
        }
        return null
      }
      const resp = await fetch('https://raw.githubusercontent.com/li3-feng2-jie2/dsh-motion-memory/main/compat.json', { signal: AbortSignal.timeout(15000) })
      if (!resp || !resp.ok) return null
      const t = await parseRemoteJson(resp)
      return (t && Array.isArray(t.entries)) ? t : null
    } catch (e) { return null }
  }
  // 远端版本"为什么不能升"的一句话（适配表里它写给哪些 DSH 用）
  function notEligibleReason(table, remoteVersion, dshVersion) {
    const r = evaluatePairing(table, remoteVersion, dshVersion)
    const list = (r.entry && Array.isArray(r.entry.stable)) ? r.entry.stable.join('/') : ''
    return list ? ('远端 v' + remoteVersion + ' 适配 DSH ' + list + '，不在更新范围') : ('远端 v' + remoteVersion + ' 不在更新范围（' + r.label + '）')
  }
  // 远端最新版本号（git 模式读 @{u} 的 package.json）
  async function remoteVersionOf(dir) {
    if (!dir) return ''
    try {
      const r = await execGit(['show', '@{u}:package.json'], { cwd: dir, timeout: 15000 })
      if (!r.ok || !r.out) return ''
      const pkg = JSON.parse(r.out.charCodeAt(0) === 0xFEFF ? r.out.slice(1) : r.out)
      return String((pkg && pkg.version) || '')
    } catch (e) { return '' }
  }
  // 版本号比较（语义化 vX.Y.Z）：a>b 返回 1，相等 0，a<b 返回 -1
  function compareVersions(a, b) {
    const pa = String(a || '0').replace(/^v/i, '').split('.').map(n => Number(n) || 0)
    const pb = String(b || '0').replace(/^v/i, '').split('.').map(n => Number(n) || 0)
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const x = pa[i] || 0, y = pb[i] || 0
      if (x > y) return 1
      if (x < y) return -1
    }
    return 0
  }
  // MANIFEST 哈希值归一化：清单存 "sha256:<hex>"，digest('hex') 产出纯 hex，统一去掉前缀再比较
  function normHash(v) {
    return String(v || '').replace(/^sha256:/i, '').trim()
  }
  // MANIFEST 哈希的行尾归一化比较：MANIFEST 历史上是按 Windows 检出的 CRLF 工作区算哈希，
  // 而 GitHub raw / git archive 给的是 LF 字节 → 直接比 sha256 会恒不匹配（非 git 安装的更新从来没成功过）。
  // 两种字节形态都算一遍，命中任一即视为一致；将来改成按 LF 重建 MANIFEST 也照样兼容。
  function hashMatches(buf, expected) {
    const want = normHash(expected)
    if (!want) return false
    if (createHash('sha256').update(buf).digest('hex') === want) return true
    // 行尾形态可能不同：清单可能按 CRLF（Windows 检出）或 LF（仓库/raw）算过哈希，
    // 两个方向都归一化后再比，命中任一即视为一致。
    const s = String(buf)
    const lf = s.replace(/\r\n/g, '\n')
    const variants = [lf, lf.replace(/\n/g, '\r\n')]
    const seen = {}
    for (const v of variants) {
      if (v === s || seen[v]) continue
      seen[v] = 1
      if (createHash('sha256').update(Buffer.from(v, 'utf8')).digest('hex') === want) return true
    }
    return false
  }
  // 检查更新（git 分支：fetch 对比提交；非 git 分支：版本号对比）
  async function checkUpdate() {
    const dir = pluginGitDir()
    const lp = localPairing()
    // 先问三源（npm → 镜像 → GitHub）：全失败就到此为止，后面的请求一个都不发
    const rv = await remoteVersions()
    const srcNote = rv.ok ? '\n版本来源：' + rv.sourceLabel : ''
    const kind = installKind()
    if (dir) {
      const info = await pluginVersionInfo()
      const fet = await execGit(['fetch', 'origin'], { cwd: dir, timeout: 30000 })
      if (!fet.ok) {
        // GitHub 不可达但 npm 可用：仍能告诉用户「有新版」，只是 git 副本必须等 GitHub 才能合并
        if (rv.ok && cmpVer(rv.version, lp.plugin) > 0) {
          return {
            ok: true, hasUpdate: false, behind: 0, mode: 'git', eligible: false, remoteVersion: rv.version, kind,
            info, pairing: lp, projectUrl: info.projectUrl,
            text: '本机 v' + lp.plugin + ' · 远端已有 v' + rv.version + '（' + rv.sourceLabel + '），但 git 副本更新需要 GitHub 可达：' + fet.error +
              '\n' + pairingLine(lp) + pendingLine(),
          }
        }
        if (!rv.ok) return { ok: false, text: sourcesTriedText(rv.tried) + '\n' + lp.text + '\n项目地址：' + info.projectUrl, info, pairing: lp, projectUrl: info.projectUrl, mode: 'git', kind }
        return { ok: false, text: '检查更新失败：' + fet.error + '（请确认 git 与网络可用）\n' + lp.text + '\n项目地址：' + info.projectUrl, info, pairing: lp, projectUrl: info.projectUrl, kind }
      }
      const behind = await execGit(['rev-list', '--count', 'HEAD..@{u}'], { cwd: dir })
      const latest = await execGit(['log', '-1', '--format=%h %s', '@{u}'], { cwd: dir })
      const behindN = behind.ok ? (Number(behind.out) || 0) : 0
      // ── 更新范围门（用户 2026-09-19 要求）：只把"与本机 DSH 配对（按 updatePolicy 放宽）"的远端版本当作可更新目标 ──
      // 版本号取仓库 @{u}（最具权威）；仓库读不到时退回三源的结果
      const remoteVer = (await remoteVersionOf(dir)) || (rv.ok ? rv.version : '')
      const remoteTable = (behindN > 0 || remoteVer) ? await remoteCompatTable(dir) : null
      const level = remoteVer ? pairingLevel(remoteTable || loadCompatTable(pluginDir()), remoteVer, lp.dshVersion, lp.policy, lp.probeRaw) : ''
      const newer = !!remoteVer && cmpVer(remoteVer, lp.plugin) > 0
      const canUpdate = newer && !!level
      return {
        ok: true, hasUpdate: canUpdate, behind: behindN, mode: 'git', eligible: !!level, remoteVersion: remoteVer, kind,
        info: Object.assign({}, info, { latest: latest.ok ? latest.out : '' }),
        pairing: lp,
        projectUrl: info.projectUrl,
        text: '本机 v' + lp.plugin +
          (canUpdate
            ? ' · 可更新至 v' + remoteVer + '（' + levelLabel(level) + '）\n点"更新"拉取，重启 DSH 生效'
            : newer
              ? ' · ' + (remoteTable ? notEligibleReason(remoteTable, remoteVer, lp.dshVersion) : '远端适配表取不到，按 fail-closed 不提示更新')
              : ' · 已是最新') +
          '\n' + pairingLine(lp) + pendingLine(),
      }
    }
    // 非 git 分支（手动复制 / 包管理器安装）：版本号来自三源，npm 命中时还能拿到 tarball
    const localPkg = readJsonFileNative(p(pluginDir(), 'package.json'))
    const localVer = (localPkg && localPkg.version) || '0.1.0'
    if (!rv.ok) return { ok: false, text: sourcesTriedText(rv.tried) + '\n' + lp.text + '\n项目地址：' + UPDATE_PROJECT_URL, info: null, pairing: lp, projectUrl: UPDATE_PROJECT_URL, mode: 'version', kind }
    const remoteVer = rv.version
    const remoteUrl = UPDATE_PROJECT_URL
    const cmp = compareVersions(remoteVer, localVer)
    // 更新范围门：远端最新版本必须落在本机 DSH 允许的范围内（否则不提示更新——更新会把人拖到不配对的版本）
    // 适配表只有 GitHub 那张能给：npm 源命中而 GitHub 不可达时拿不到表 → 按版本号放行，但文案里明确标注「未复核」
    const remoteTable = cmp > 0 ? await remoteCompatTable('') : null
    const level = cmp > 0 ? pairingLevel(remoteTable || loadCompatTable(pluginDir()), remoteVer, lp.dshVersion, lp.policy, lp.probeRaw) : ''
    const unchecked = cmp > 0 && !remoteTable
    const canUpdate = cmp > 0 && (!!level || unchecked)
    // 版本不一致且在范围内 → 再拉 MANIFEST 做结构/哈希对比，检查阶段就给出差异清单
    // （包管理器安装的副本不能就地覆盖，差异清单没意义，跳过省一次请求）
    let diffText = ''
    let diffCount = 0
    if (canUpdate && kind !== 'node_modules') {
      try {
        const mf = await fetch('https://raw.githubusercontent.com/li3-feng2-jie2/dsh-motion-memory/main/MANIFEST.json', { signal: AbortSignal.timeout(20000) })
        if (mf && mf.ok) {
          const manifest = await parseRemoteJson(mf)
          if (manifest && manifest.files && typeof manifest.files === 'object') {
            const base = pluginDir()
            const missing = [], changed = [], extra = []
            const localSeen = {}
            const walkL = (dirAbs) => { try { for (const en of readdirSync(dirAbs, { withFileTypes: true })) { if (en.name === '.git') continue; const full = p(dirAbs, en.name); if (en.isDirectory()) walkL(full); else if (en.isFile()) localSeen[full] = true } } catch (e) {} }
            if (base) walkL(base)
            for (const rel of Object.keys(manifest.files)) {
              const normRel = String(rel).replace(/\//g, '\\')
              const abs = base ? p(base, normRel) : ''
              const localBytes = abs && existsSync(abs) ? readFileSync(abs) : null
              if (!localBytes) { missing.push(rel); continue }
              if (!hashMatches(localBytes, manifest.files[rel])) changed.push(rel)
              if (abs) delete localSeen[abs]
            }
            if (base) extra = Object.keys(localSeen)
            diffCount = missing.length + changed.length
            diffText = '\n差异：' + (missing.length ? '缺失 ' + missing.length + '（' + missing.slice(0, 3).join('、') + (missing.length > 3 ? '…' : '') + '）' : '') +
              (changed.length ? (missing.length ? '；' : '') + '变更 ' + changed.length + '（' + changed.slice(0, 3).join('、') + (changed.length > 3 ? '…' : '') + '）' : '') +
              (extra.length ? '；本地额外 ' + extra.length + '（不删除）' : '') +
              '\n点"更新"增量覆盖（校验哈希后原子替换）'
          }
        }
      } catch (e) {}
    }
    return {
      ok: true, hasUpdate: canUpdate, behind: canUpdate ? 1 : 0, mode: 'version', diffCount, eligible: !!level || unchecked, remoteVersion: remoteVer,
      kind, source: rv.source, sourceLabel: rv.sourceLabel, uncheckedTable: unchecked,
      info: { git: false, version: localVer, remoteVersion: remoteVer, projectUrl: remoteUrl || UPDATE_PROJECT_URL, source: rv.source },
      pairing: lp,
      projectUrl: remoteUrl || UPDATE_PROJECT_URL,
      text: '本机 v' + localVer +
        (canUpdate
          ? ' · 可更新至 v' + remoteVer + '（' + (level ? levelLabel(level) : '未复核适配表') + '，来源 ' + rv.sourceLabel + '）' +
            (kind === 'node_modules'
              ? '\n点"交给 DSH 更新"由插件管理器升级（pnpm 安装，重启生效）'
              : diffText)
          : cmp > 0
            ? ' · ' + (remoteTable ? notEligibleReason(remoteTable, remoteVer, lp.dshVersion) : '远端 v' + remoteVer + ' 有新版但适配表读不到，按 fail-closed 不提示更新')
            : ' · 已是最新') +
        '\n' + pairingLine(lp) + pendingLine(),
    }
  }
  // 执行更新前的最后一道门（更新范围）：界面按钮已被 hasUpdate 挡住，这里再挡一次，
  // 免得 `memory cmd=update action=apply` 被直接调用时把插件拖到与本机 DSH 不配对的版本上。
  async function updateEligibility() {
    const dir = pluginGitDir()
    const lp = localPairing()
    let remoteVer = ''
    let remoteTable = null
    let unchecked = false
    if (dir) {
      await execGit(['fetch', 'origin'], { cwd: dir, timeout: 30000 })
      remoteVer = await remoteVersionOf(dir)
      remoteTable = await remoteCompatTable(dir)
    } else {
      // 三源探测：npm 官方 → 镜像 → GitHub；全失败即中断（用户要求：都失败就当联网失败停止）
      const rv = await remoteVersions()
      if (!rv.ok) return { ok: false, updateBlocked: true, text: sourcesTriedText(rv.tried) }
      remoteVer = rv.version
      // 适配表只有 GitHub 那张能给：拿不到时，若版本来自 npm registry 就按「未复核」放行，
      // 否则国内网络环境（GitHub 常不可达）永远无法更新。
      remoteTable = await remoteCompatTable('')
      unchecked = !remoteTable && rv.registry
    }
      if (!remoteVer) return { ok: false, updateBlocked: true, text: '更新已阻止：拿不到远端版本号' }
            if (cmpVer(remoteVer, lp.plugin) <= 0) return { ok: true, noop: true, pairing: lp, text: '已是最新（v' + lp.plugin + '）' }
      if (!remoteTable && !unchecked) return { ok: false, updateBlocked: true, text: '更新已阻止：拿不到远端适配表，按 fail-closed 不更新\n' + lp.text }
    const level = remoteTable ? pairingLevel(remoteTable, remoteVer, lp.dshVersion, lp.policy, lp.probeRaw) : ''
    if (remoteTable && !level) {
      const r = evaluatePairing(remoteTable, remoteVer, lp.dshVersion)
      return {
        ok: false, updateBlocked: true, remoteVersion: remoteVer,
          text: '更新已阻止：远端 v' + remoteVer + ' 不在更新范围（' + r.label + '）\n' + lp.text +
            '\n要装的话：换配对的版本，或在设置页调整更新范围。',
      }
    }
    return { ok: true, remoteVersion: remoteVer, level, unchecked, pairing: lp }
  }
  // ── 两阶段更新（用户定调 2026-09-25）──────────────────────────────────────
  // ① 下载：只把新版文件放进插件目录旁的暂存区（.motion-memory-pending/），
  //    绝不改动正在运行的插件文件；② 激活：重启后插件启动自检发现完整暂存，
  //    备份旧文件后原子替换；本次仍由旧代码运行（再重启一次加载新代码）。
  // 包管理器安装（目录位于 node_modules 内）不支持就地激活：写它会污染 pnpm store，
  // 应改用 DSH 插件页 / dsh plugin update。
  function pendingRoot() { const b = pluginDir(); return b ? p(b, '.motion-memory-pending') : '' }
  function pendingMetaPath() { const r = pendingRoot(); return r ? p(r, 'pending.json') : '' }
  function readPending() {
    try {
      const m = readJsonFileNative(pendingMetaPath())
      if (m.mode === 'git') return m
      return (m.version && Array.isArray(m.files)) ? m : null
    } catch (e) { return null }
  }
  function insideNodeModules(dir) { return /[\\/]node_modules[\\/]/i.test(String(dir || '')) }
  /**
   * 副本形态决定「谁来更新」：
   *   node_modules → pnpm/DSH 托管，只能交给插件管理器（installBundle）升级，插件自己不写
   *   git          → 自己的 ff-only 合并流程
   *   dir          → 松目录：自己的清单/压缩包覆盖流程
   */
  function installKind() {
    const dir = pluginDir()
    if (!dir) return 'unknown'
    if (insideNodeModules(dir)) return 'node_modules'
    if (pluginGitDir()) return 'git'
    return 'dir'
  }
  function pendingLine() {
    const m = readPending()
    if (!m) return ''
    if (m.mode === 'git') return '\n已拉取远端引用（' + (m.at || '') + '）：重启 DSH 后由插件自检执行 ff-only 合并。'
    return '\n已下载 v' + m.version + '（' + (Array.isArray(m.files) ? m.files.length : 0) + ' 个文件，下载于 ' + (m.at || '') + '）：重启 DSH 后由插件自检激活。'
  }
  // 执行更新 = 【只下载】：不改动正在运行的插件文件；替换发生在重启后的启动自检。
  async function applyUpdate() {
    const existing = readPending()
    if (existing) return existing.mode === 'git'
      ? { ok: true, downloaded: true, pending: existing.version, text: '已拉取远端引用，请重启 DSH 后由插件自检执行 ff-only 合并。' }
      : { ok: true, downloaded: true, pending: existing.version, text: '已下载 v' + existing.version + '，请重启 DSH 后由插件自检激活。' }
    const gate = await updateEligibility()
          if (gate && gate.noop) return { ok: true, text: gate.text, pairing: gate.pairing || null }
    if (!gate || !gate.ok) return gate || { ok: false, text: '更新已阻止：更新范围检查失败' }
    const dir = pluginGitDir()
    if (dir) {
      // origin 不是本项目就不得自动 merge：插件可能就在用户自己的仓库里
      if (!(await gitOriginAllowed(dir))) return { ok: false, text: '下载已阻止：插件所在 git 仓库的 origin 不是本项目，不自作主张合并' }
      const fet = await execGit(['fetch', 'origin'], { cwd: dir, timeout: 30000 })
      if (!fet.ok) return { ok: false, text: '下载失败：' + fet.error + '（请确认 git 与网络可用）' }
      const behind = await execGit(['rev-list', '--count', 'HEAD..@{u}'], { cwd: dir })
      // 写下 git 模式的待激活标记：没有它 activatePendingUpdate 不会动手（旧实现每次启动都合并）
      try {
        const rv = await remoteVersionOf(dir)
        const relDir = pendingRoot()
        if (relDir) mkdirSync(relDir, { recursive: true })
        writeFileSync(pendingMetaPath(), JSON.stringify({ mode: 'git', version: rv || String(behind.ok ? behind.out : ''), at: nowIso(), files: [] }, null, 2) + '\n', 'utf8')
      } catch (e) {}
      return { ok: true, downloaded: true, text: '已下载远端引用（落后 ' + (behind.ok ? behind.out : '?') + ' 个提交），未改动工作区文件。请重启 DSH，重启后自检执行 ff-only 合并激活。' }
    }
    // 非 git：先试 npm 包（单请求 + 包内自带清单），不可用再降级 GitHub 清单
    const kind = installKind()
    if (kind === 'node_modules') {
      return { ok: false, text: '当前插件由包管理器安装（目录在 node_modules 内），就地写会污染包缓存。请点"交给 DSH 更新"，或执行 dsh plugin --profile <profile> add ' + NPM_PACKAGE + '@latest。' }
    }
    const rv = await remoteVersions()
    if (rv.ok && rv.tarball) {
      const rn = await downloadUpdateFromNpm(rv)
      if (rn && rn.ok) return rn
      if (rn && !rn.fallback) return rn                 // 硬失败（哈希不符/适配门拒绝）：不降级，直接报
      const g = await downloadUpdateFromManifest()
      if (g && g.ok) return g
      return { ok: false, text: ((g && g.text) || '下载失败') + '\n（npm 路径：' + ((rn && rn.text) || '不可用') + '）' }
    }
    return downloadUpdateFromManifest()
  }
  // 清单驱动的下载（非 git 安装）：只把缺失/变化文件下载到暂存区并校验哈希，
  // 写 pending.json 供重启后激活；不触碰当前插件文件。
  async function downloadUpdateFromManifest() {
    const base = pluginDir()
    if (!base) return { ok: false, text: '无法定位插件目录，下载中止' }
    if (insideNodeModules(base)) return { ok: false, text: '当前插件由包管理器安装（目录在 node_modules 内），就地写会污染包缓存；请用 DSH 插件页 / dsh plugin 更新。' }
    try {
      const mf = await fetch('https://raw.githubusercontent.com/li3-feng2-jie2/dsh-motion-memory/main/MANIFEST.json', { signal: AbortSignal.timeout(20000) })
      if (!mf || !mf.ok) return { ok: false, text: '无法获取远端文件清单（MANIFEST.json），请检查网络' }
      const manifest = await parseRemoteJson(mf)
      const remoteVer = String((manifest && manifest.version) || '')
      if (!remoteVer || !manifest.files || typeof manifest.files !== 'object') return { ok: false, text: '远端文件清单格式无效' }
      const localPkg = readJsonFileNative(p(base, 'package.json'))
      const localVer = (localPkg && localPkg.version) || '0.1.0'
      if (compareVersions(remoteVer, localVer) <= 0) return { ok: true, text: '已是最新版本（v' + localVer + '），无需下载' }
      const root = pendingRoot()
      const filesDir = p(root, 'files')
      rmSyncSafe(root)
      mkdirSync(filesDir, { recursive: true })
      const entries = []
      for (const rawRel of Object.keys(manifest.files)) {
        const expected = manifest.files[rawRel]
        // 清单里的相对路径不可信：绝对路径 / 盘符 / .. 一律拒络（写盘白名单只看前缀，不解析 ..）
        const normRel = safeRel(base, rawRel)
        if (!normRel) { rmSyncSafe(root); return { ok: false, text: '清单里出现非法路径（' + String(rawRel).slice(0, 80) + '），已中止下载，未改动插件' } }
        const localAbs = p(base, normRel)
        const localBytes = existsSync(localAbs) ? readFileSync(localAbs) : null
        if (localBytes && hashMatches(localBytes, expected)) continue
        const rawUrl = 'https://raw.githubusercontent.com/li3-feng2-jie2/dsh-motion-memory/main/' + normRel
        const resp = await fetch(rawUrl, { signal: AbortSignal.timeout(30000) })
        if (!resp || !resp.ok) { rmSyncSafe(root); return { ok: false, text: '下载失败：' + normRel + '（HTTP ' + (resp && resp.status) + '），已清理暂存，未改动插件' } }
        const buf = Buffer.from(await resp.arrayBuffer())
        if (!hashMatches(buf, expected)) { rmSyncSafe(root); return { ok: false, text: '校验失败：' + normRel + '（哈希不匹配），已清理暂存，未改动插件' } }
        const stagingAbs = p(filesDir, normRel)
        mkdirSync(stagingAbs.slice(0, stagingAbs.lastIndexOf('/')), { recursive: true })
        writeFileSync(stagingAbs, buf)
        entries.push({ rel: normRel, hash: normHash(expected) })
      }
      writeFileSync(pendingMetaPath(), JSON.stringify({ mode: 'manifest', version: remoteVer, from: localVer, at: nowIso(), files: entries }, null, 2) + '\n', 'utf8')
      if (!entries.length) return { ok: true, downloaded: true, pending: remoteVer, text: '远端 v' + remoteVer + ' 的文件与本地一致（仅版本号差异），已记录；重启 DSH 后同步版本号。' }
      return { ok: true, downloaded: true, pending: remoteVer, text: '已下载 v' + remoteVer + '（' + entries.length + ' 个文件）到暂存区，未改动当前插件。请重启 DSH，重启后由插件自检激活。' }
    } catch (e) {
      return { ok: false, text: '下载失败：' + ((e && e.message) || e) + '（未改动插件）' }
    }
  }
  /**
   * npm 包驱动的下载（松目录副本）：拉 registry 的 .tgz → 解压 → 用**包内** MANIFEST 逐文件校验 → 写暂存区。
   * 相比逐文件拉 raw：一次请求、体积更小（≈370KB vs 1.3MB）、国内镜像更快；哈希仍以 MANIFEST 为准。
   * 任何一环不可用就返回 `fallback:true`，由调用方降级走 GitHub 清单路径。
   */
  async function downloadUpdateFromNpm(rv) {
    const base = pluginDir()
    if (!base) return { ok: false, text: '无法定位插件目录，下载中止' }
    if (insideNodeModules(base)) return { ok: false, fallback: true, text: '当前插件由包管理器安装（node_modules 内），不能用就地覆盖' }
    if (!rv || !rv.tarball) return { ok: false, fallback: true, text: 'npm 元数据里没有 tarball 地址' }
    let entries
    try {
      const resp = await fetch(rv.tarball, { signal: AbortSignal.timeout(60000) })
      if (!resp || !resp.ok) return { ok: false, fallback: true, text: 'npm 包下载失败（HTTP ' + (resp && resp.status) + '）' }
      entries = gunzipUntar(Buffer.from(await resp.arrayBuffer()))
    } catch (e) {
      return { ok: false, fallback: true, text: 'npm 包下载/解压失败：' + ((e && e.message) || e) }
    }
    // npm 包内路径统一剥掉 "package/" 前缀
    const files = new Map()
    for (const it of entries) {
      const rel = String(it.path || '').replace(/^package\//, '')
      if (!rel || rel.endsWith('/')) continue
      files.set(rel, it.buf)
    }
    const mfBuf = files.get('MANIFEST.json')
    if (!mfBuf) return { ok: false, fallback: true, text: 'npm 包内没有 MANIFEST.json（该版本打包未包含清单）' }
    let manifest
    try { manifest = JSON.parse(mfBuf.toString('utf8')) } catch (e) { return { ok: false, fallback: true, text: 'npm 包内的 MANIFEST.json 无法解析' } }
    const remoteVer = String((manifest && manifest.version) || rv.version || '')
    if (!remoteVer || !manifest.files || typeof manifest.files !== 'object') return { ok: false, fallback: true, text: 'npm 包内的清单格式无效' }
    const localPkg = readJsonFileNative(p(base, 'package.json'))
    const localVer = (localPkg && localPkg.version) || '0.1.0'
    if (compareVersions(remoteVer, localVer) <= 0) return { ok: true, text: '已是最新版本（v' + localVer + '），无需下载' }
    // 适配门：包内自带 compat.json（npm 包里就有一份），比"拿不到表就放行"稳
    try {
      const cBuf = files.get('compat.json')
      if (cBuf) {
        const table = JSON.parse(cBuf.toString('utf8'))
        const lp = localPairing()
        // 本机 DSH 版本探测不到时（脚本/非插件环境）不做范围判定，兜底交给上层 updateEligibility
        if (lp.dshVersion && !pairingLevel(table, remoteVer, lp.dshVersion, lp.policy, lp.probeRaw)) {
          const r = evaluatePairing(table, remoteVer, lp.dshVersion)
          return { ok: false, text: '已中止：v' + remoteVer + ' 不在本机更新范围（' + r.label + '）\n' + lp.text + '\n要装的话：在设置页调整更新范围。' }
        }
      }
    } catch (e) {}
    // 逐文件校验后写暂存区（不改动正在运行的插件文件）
    const root = pendingRoot()
    const filesDir = p(root, 'files')
    rmSyncSafe(root)
    mkdirSync(filesDir, { recursive: true })
    const staged = []
    for (const rawRel of Object.keys(manifest.files)) {
      const normRel = safeRel(base, rawRel)
      if (!normRel) { rmSyncSafe(root); return { ok: false, text: '清单里出现非法路径（' + String(rawRel).slice(0, 80) + '），已中止，未改动插件' } }
      const buf = files.get(normRel)
      if (!buf) { rmSyncSafe(root); return { ok: false, text: 'npm 包内缺少文件：' + normRel + '，已清理暂存' } }
      if (!hashMatches(buf, manifest.files[rawRel])) { rmSyncSafe(root); return { ok: false, text: '校验失败：' + normRel + '（哈希不匹配），已清理暂存' } }
      const localAbs = p(base, normRel)
      const localBytes = existsSync(localAbs) ? readFileSync(localAbs) : null
      if (localBytes && hashMatches(localBytes, manifest.files[rawRel])) continue
      const stagingAbs = p(filesDir, normRel)
      mkdirSync(stagingAbs.slice(0, stagingAbs.lastIndexOf('/')), { recursive: true })
      writeFileSync(stagingAbs, buf)
      staged.push({ rel: normRel, hash: normHash(manifest.files[rawRel]) })
    }
    writeFileSync(pendingMetaPath(), JSON.stringify({ mode: 'manifest', version: remoteVer, from: localVer, at: nowIso(), source: 'npm', files: staged }, null, 2) + '\n', 'utf8')
    if (!staged.length) return { ok: true, downloaded: true, pending: remoteVer, text: '远端 v' + remoteVer + ' 的文件与本地一致（仅版本号差异），已记录；重启 DSH 后同步版本号。' }
    return { ok: true, downloaded: true, pending: remoteVer, source: 'npm', text: '已从 ' + (rv.sourceLabel || 'npm') + ' 下载 v' + remoteVer + '（' + staged.length + ' 个文件，含清单哈希校验）到暂存区，未改动当前插件。请重启 DSH，重启后由插件自检激活。' }
  }
  /**
   * 交给 DSH 插件管理器升级（副本在 node_modules 里时唯一正确的做法）：
   * 调 pluginManager.installBundle(包名) —— 内部是 pnpm add，已装过即升级，写 lock，失败自动回滚。
   * 不做静默后台升级：只能由设置页按钮 / 命令入口显式触发。
   */
  async function updateViaManager() {
    const kind = installKind()
    if (kind !== 'node_modules') {
      return { ok: false, text: '当前副本不是包管理器安装的（' + kind + '），请用"下载更新"走插件自己的覆盖流程' }
    }
    const mgr = deps && typeof deps.getPluginManager === 'function' ? deps.getPluginManager() : null
    if (!mgr || typeof mgr.installBundle !== 'function') {
      return { ok: false, text: 'DSH 插件管理服务（pluginManager）不可用，无法代升级。\n请改用：dsh plugin --profile <profile> add ' + NPM_PACKAGE + '@latest（或插件页重新安装同名包）' }
    }
    const localPkg = readJsonFileNative(p(pluginDir(), 'package.json'))
    const spec = String((localPkg && localPkg.name) || NPM_PACKAGE)
    let r
    try {
      r = await mgr.installBundle(spec, { enabled: true })
    } catch (e) {
      return { ok: false, text: '交给 DSH 升级失败：' + ((e && e.message) || e) + '\n可手动执行：dsh plugin --profile <profile> add ' + spec + '@latest' }
    }
    const out = (r && (r.packageResult && r.packageResult.output)) ? String(r.packageResult.output) : ''
    const pending = (r && Array.isArray(r.pendingBuilds) && r.pendingBuilds.length) ? '\n有构建脚本待放行：' + r.pendingBuilds.join('、') + '（在插件页确认后再升级一次）' : ''
    const restart = (r && (r.stage === 'restart-required' || r.restartRequired)) ? '\n已升级到最新版：重启 DSH 生效。' : '\n升级已提交：按提示重启 DSH 生效。'
    return { ok: true, via: 'pluginManager', bundle: (r && r.bundle) || spec, text: 'DSH 插件管理器已执行升级（pnpm add ' + spec + '）。' + restart + pending + (out ? '\n' + out.trim().slice(0, 800) : '') }
  }
  // 启动自检激活（重启后执行）：暂存完整 → 备份旧文件并原子替换；git 工作副本则 ff-only 合并。
  async function activatePendingUpdate() {
    const base = pluginDir()
    if (!base) return { ok: false, skipped: true, text: '无法定位插件目录，跳过激活' }
    const dir = pluginGitDir()
    if (dir) {
      // 两道门，缺一不可：
      //   ① 必须存在 applyUpdate 写下的 git 待激活标记 —— 旧实现这里没有 pending 门，
      //      于是每次启动都会 fetch + ff-merge，与「两阶段更新」的承诺不符；
      //   ② origin 必须指向本插件仓库 —— 插件常被 clone 进用户自己的仓库目录，
      //      不校验就会在启动时对那个仓库 fast-forward。
      const pend = readPending()
      if (!pend || pend.mode !== 'git') return { ok: false, skipped: true, text: '没有待激活的 git 更新，跳过（只在下过更新后合并一次）' }
      if (!(await gitOriginAllowed(dir))) return { ok: false, skipped: true, text: '插件所在 git 仓库的 origin 不是本项目，跳过自动合并（避免误改其它仓库）' }
      try {
        const fet = await execGit(['fetch', 'origin'], { cwd: dir, timeout: 30000 })
        if (!fet.ok) return { ok: false, skipped: true, text: 'git 激活失败：' + fet.error }
        const behind = await execGit(['rev-list', '--count', 'HEAD..@{u}'], { cwd: dir })
        const n = behind.ok ? (Number(behind.out) || 0) : 0
        if (!n) { rmSyncSafe(pendingMetaPath()); return { ok: false, skipped: true, text: 'git 工作副本已是最新，无需激活' } }
        const merge = await execGit(['merge', '--ff-only', '@{u}'], { cwd: dir, timeout: 60000 })
        if (!merge.ok) return { ok: false, text: 'git 激活失败（ff-only 合并被拒）：' + merge.error }
        const v = await remoteVersionOf(dir)
        rmSyncSafe(pendingMetaPath())
        state.lastActivation = { version: v, at: nowIso(), files: n, mode: 'git' }
        return { ok: true, version: v, files: n, text: '已激活 git 工作副本（合并 ' + n + ' 个提交）。本次仍由旧代码运行，请再重启一次 DSH 让它生效。' }
      } catch (e) { return { ok: false, text: 'git 激活异常：' + ((e && e.message) || e) } }
    }
    const pending = readPending()
    if (!pending) return { ok: false, skipped: true, text: '没有待激活的更新' }
    if (insideNodeModules(base)) return { ok: false, text: '当前插件由包管理器安装（node_modules 内），不支持就地激活；请用 DSH 插件页 / dsh plugin 更新。' }
    const root = pendingRoot()
    const filesDir = p(root, 'files')
    const files = Array.isArray(pending.files) ? pending.files : []
    if (files.length) {
      const missing = [], bad = []
      for (const f of files) {
        const rel = safeRel(base, (f && f.rel) || '')
        const src = rel ? p(filesDir, rel) : ''
        if (!src || !existsSync(src)) { missing.push(rel || '(空)'); continue }
        if (!hashMatches(readFileSync(src), f.hash)) bad.push(rel)
      }
      if (missing.length || bad.length) return { ok: false, text: '待激活文件不完整（缺失 ' + missing.length + '、校验失败 ' + bad.length + '），暂存保留，下次重启重试。' }
      const bak = p(base, '.motion-memory-bak')
      try { mkdirSync(bak, { recursive: true }) } catch (e) {}
      for (const f of files) {
        const rel = safeRel(base, (f && f.rel) || '')
        const abs = p(base, rel)
        const src = p(filesDir, rel)
        if (!nativeWriteAllowed(abs)) return { ok: false, text: '激活被拒绝：目标不在插件目录内（' + rel + '）' }
        try {
          if (existsSync(abs)) {
            const bakAbs = p(bak, rel)
            mkdirSync(bakAbs.slice(0, bakAbs.lastIndexOf('/')), { recursive: true })
            writeFileSync(bakAbs, readFileSync(abs))
          }
          mkdirSync(abs.slice(0, abs.lastIndexOf('/')), { recursive: true })
          writeFileSync(abs, readFileSync(src))
        } catch (e) { return { ok: false, text: '激活失败于 ' + rel + '：' + ((e && e.message) || e) } }
      }
    }
    try {
      const pkgAbs = p(base, 'package.json')
      const pkg = readJsonFileNative(pkgAbs)
      if (pkg && pending.version && pkg.version !== pending.version && nativeWriteAllowed(pkgAbs)) {
        pkg.version = pending.version
        writeFileSync(pkgAbs, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
      }
    } catch (e) {}
    rmSyncSafe(root)
    state.lastActivation = { version: pending.version, at: nowIso(), files: files.length }
    return { ok: true, version: pending.version, files: files.length, text: '已激活 v' + pending.version + '（替换 ' + files.length + ' 个文件，旧文件备份在 .motion-memory-bak）。本次仍由旧代码运行，请再重启一次 DSH 让它生效。' }
  }
  // 更新缓存清理：删除临时目录内容；备份目录由下次更新重建（只留最近一份）
  function cleanupUpdateCache(tmpDir) {
    try { rmSyncSafe(tmpDir) } catch (e) {}
  }
  // 递归删除（ESM 下直接用 node:fs rmSync，失败降级手动递归）
  function rmSyncSafe(target) {
    try { rmSync(target, { recursive: true, force: true }) }
    catch (e) { try { rmRecursiveSafe(target) } catch (e2) {} }
  }
  function rmRecursiveSafe(target) {
    if (!existsSync(target)) return
    const st = statSync(target)
    if (st.isDirectory()) {
      for (const en of readdirSync(target)) rmRecursiveSafe(p(target, en))
      try { rmdirSync(target) } catch (e) {}
    } else { try { unlinkSync(target) } catch (e) {} }
  }
  // memory cmd=update（action=check 检查 / download|apply 下载到暂存 / activate 立即激活 / status 待激活状态）
  async function memCmdUpdate(args, meta) {
    const action = (args && args.action) || 'check'
    if (action === 'activate') return activatePendingUpdate()
    if (action === 'status') {
      const m = readPending()
      return { ok: true, pending: m ? m.version : '', text: m ? ('已下载 v' + m.version + '，重启 DSH 后由插件自检激活') : '没有待激活的更新' }
    }
    if (action === 'apply' || action === 'download') return applyUpdate()
    if (action === 'manager') return updateViaManager()
    return checkUpdate()
  }
  // 自动更新检查：结果缓存到 state.lastUpdateCheck（设置页/命令可读，避免频繁 fetch）
  async function autoUpdateCheck() {
    const r = await checkUpdate().catch(() => ({ ok: false, text: '更新检查失败' }))
    state.lastUpdateCheck = Object.assign({ at: nowIso() }, r)
    if (r && r.ok && r.hasUpdate) console.log('[motion-memory] 检测到新版本（落后 ' + r.behind + ' 个提交），可在设置页"版本与更新"执行更新')
    return state.lastUpdateCheck
  }
  // 启动后 8 秒检查一次，之后每 12 小时一次（生命周期自动清理）
  let autoTimerId = null
  function startAutoUpdateCheck() {
    try {
      // 自动检查开关（默认开）：关 = 不启动定时器，仅手动检查
      if (cfg().autoUpdateCheck === false) return
      const bootTimer = setTimeout(() => {
        autoUpdateCheck().catch(() => {})
        scheduleLoop()
      }, 8000)
      function scheduleLoop() {
        autoTimerId = setTimeout(() => { autoUpdateCheck().catch(() => {}); scheduleLoop() }, 12 * 3600 * 1000)
      }
      const disposer = () => {
        try { if (bootTimer) clearTimeout(bootTimer) } catch (e) {}
        try { if (autoTimerId) clearTimeout(autoTimerId) } catch (e) {}
      }
      try { if (ctx && typeof ctx.effect === 'function') ctx.effect(disposer) } catch (e) {}
    } catch (e) {}
  }

  return {
    UPDATE_PROJECT_URL, execGit, pluginVersionInfo, compareVersions, checkUpdate,
    applyUpdate, downloadUpdateFromManifest, cleanupUpdateCache, rmSyncSafe, rmRecursiveSafe,
    memCmdUpdate, autoUpdateCheck, startAutoUpdateCheck, localPairing, updateEligibility, hashMatches,
    activatePendingUpdate, readPending, pendingRoot,
    // v0.6.1：npm 优先的更新链路（三源探测 / 压缩包下载 / 交给 DSH 插件管理器）
    remoteVersions, downloadUpdateFromNpm, updateViaManager, installKind,
  }
}
