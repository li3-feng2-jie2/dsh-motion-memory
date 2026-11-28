/**
 * motion-memory 版本配对域（纯函数 + 本机版本探测）
 *
 * 配对口径（与 compat.json 同源）：
 *   stable = 这个「插件版本 ↔ DSH 版本」组合逐条复核过，可稳定使用；
 *   maybe  = 同一子版本族内的其他 DSH 版本（如 0.1.6 只复核了 alpha.2，其余 0.1.6-* 落这里），
 *            可能兼容但未验证；
 *   其他   = 未收录 / 不保证——DSH 的失败方式是 fail-closed（整棵插件树挂载失败、
 *            或整份会话历史打不开），不是"少个功能"，所以版本不同就当作不配对。
 *
 * 本模块**不联网**：远端适配表由 update.mjs 在检查更新时取回，再交给这里的纯函数判定。
 * 本机 DSH 版本从磁盘探测（装好的 dsh 包 / 源码树），可用环境变量 DSH_VERSION 覆盖。
 */

import { existsSync, readFileSync, openSync, readSync, closeSync, readdirSync } from 'node:fs'

// ── 版本号工具 ──────────────────────────────────────────────────────────
export function normVer(v) {
  return String(v == null ? '' : v).trim().replace(/^v/i, '')
}
// 子版本族：0.1.6-alpha.2 → 0.1.6（只取前三段数字）
export function familyOf(v) {
  const m = normVer(v).match(/^(\d+\.\d+\.\d+)/)
  return m ? m[1] : ''
}
// 语义化比较：a>b → 1，相等 → 0，a<b → -1（预发布后缀按字符串兜底比较）
export function cmpVer(a, b) {
  const pa = normVer(a).split(/[.\-+]/).filter(s => s !== '')
  const pb = normVer(b).split(/[.\-+]/).filter(s => s !== '')
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i], y = pb[i]
    // 段数不同：带预发布后缀的（0.1.6-alpha.2）小于同族正式版（0.1.6）
    if (x === undefined) return 1
    if (y === undefined) return -1
    const nx = Number(x), ny = Number(y)
    if (!isNaN(nx) && !isNaN(ny)) { if (nx !== ny) return nx > ny ? 1 : -1; continue }
    if (x !== y) return x > y ? 1 : -1
  }
  return 0
}
// 读 JSON（剥 BOM；失败返回 undefined，不抛）
export function readJsonIfExists(file) {
  try {
    if (!file || !existsSync(file)) return undefined
    let text = readFileSync(file, 'utf8')
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1)
    return JSON.parse(text)
  } catch (e) { return undefined }
}

// ── 适配表读取（本地）────────────────────────────────────────────────────
// 插件目录下的 compat.json：随插件发布，是"本机这一版自带的适配表"。
// ── 桌面版探测：DSH 核心被打进 Electron 的 app.asar ─────────────────────
// 桌面版磁盘上没有 node_modules/@deepseek-ai/dsh，也没有源码树，旧探测在桌面版上
// 永远返回空（表现为「未探测到 DSH 版本」+ 更新门恒不开）。这里直接按 asar 格式
// 读出包头的 package.json：header 是 pickle + JSON，文件内容区在 16 + jsonLen 之后。
function readAsarPackage(asarPath) {
  let fd = null
  try {
    if (!existsSync(asarPath)) return null
    fd = openSync(asarPath, 'r')
    const head = Buffer.alloc(16)
    readSync(fd, head, 0, 16, 0)
    const jsonLen = head.readUInt32LE(12)
    if (!jsonLen || jsonLen > 64 * 1024 * 1024) return null
    const buf = Buffer.alloc(jsonLen)
    readSync(fd, buf, 0, jsonLen, 16)
    const header = JSON.parse(buf.toString('utf8'))
    const node = header && header.files && header.files['package.json']
    if (!node) return null
    const size = Number(node.size || 0)
    if (!size || size > 4 * 1024 * 1024) return null
    const pb = Buffer.alloc(size)
    readSync(fd, pb, 0, size, 16 + jsonLen + Number(node.offset || 0))
    return JSON.parse(pb.toString('utf8'))
  } catch (e) { return null }
  finally { if (fd !== null) { try { closeSync(fd) } catch (e) {} } }
}
export function detectFromAsar(exePath) {
  const exe = String(exePath || process.execPath || '').replace(/\\/g, '/')
  if (!exe) return null
  const dir = exe.slice(0, Math.max(0, exe.lastIndexOf('/')))
  const direct = dir + '/resources/app/package.json'
  const pkgDirect = readJsonIfExists(direct)
  if (pkgDirect && pkgDirect.version) return { version: normVer(pkgDirect.version), path: direct, source: 'desktop app resources' }
  const asar = dir + '/resources/app.asar'
  const pkg = readAsarPackage(asar)
  if (!pkg || !pkg.version) return null
  const name = String(pkg.name || '')
  if (name !== '@deepseek-ai/dsh-desktop' && name !== '@deepseek-ai/dsh' && name !== '@deepseek-ai/dsh-root') return null
  return { version: normVer(pkg.version), path: asar + ':package.json', source: 'desktop app.asar (' + name + ')' }
}

export function loadCompatTable(dir) {
  const t = readJsonIfExists(String(dir || '').replace(/\\/g, '/').replace(/\/+$/, '') + '/compat.json')
  if (!t || !Array.isArray(t.entries)) return null
  return t
}
// 插件自身版本（package.json）
export function pluginVersionOf(dir) {
  const pkg = readJsonIfExists(String(dir || '').replace(/\\/g, '/').replace(/\/+$/, '') + '/package.json')
  return normVer(pkg && pkg.version)
}
export function findEntry(table, pluginVersion) {
  const v = normVer(pluginVersion)
  if (!table || !Array.isArray(table.entries) || !v) return null
  for (const e of table.entries) if (normVer(e && e.plugin) === v) return e
  return null
}
// 接口世代查表：先按精确版本命中，再按子版本族键（如 "0.1.6"）命中，都没有则返回 ''
export function ifaceOf(table, dshVersion) {
  const d = normVer(dshVersion)
  if (!d || !table || !table.iface || typeof table.iface !== 'object') return ''
  if (table.iface[d]) return String(table.iface[d])
  const fam = familyOf(d)
  if (fam && table.iface[fam]) return String(table.iface[fam])
  return ''
}

// ── 配对判定（纯函数）───────────────────────────────────────────────────
// 返回 { status, plugin, dsh, entry, label, advice }
//   status: stable | maybe | unsupported | unlisted | unknown-dsh | no-table
// ── 接口自检（能力探测）─────────────────────────────────────────────────
// 目的：让「能不能跑」由**实际探测到的接口**决定，而不是由版本号是否被逐条复核决定。
// 桌面版接口进入稳定期后，同世代的子版本之间通常只差内部实现；只要插件依赖的这些
// 服务/方法都在位，就按「可运行」处理，不再要求版本号精确命中 stable。
//
// 入参由主文件运行时收集（需要 ctx），本模块保持纯函数：
//   { checks: [{ name, ok, required? }], at?: 'ISO' }
// required !== false 的项缺失 → 判定为不可运行；required: false 的项缺失 → 只记警告
// （例如压缩引擎、workspaceChanges 属于「少了某功能」而不是「插件跑不起来」）。
export function probeSummary(probe) {
  const checks = (probe && Array.isArray(probe.checks)) ? probe.checks : []
  const hard = checks.filter(c => c && c.ok !== true && c.required !== false)
  const soft = checks.filter(c => c && c.ok !== true && c.required === false)
  const passed = checks.length - hard.length - soft.length
  return {
    total: checks.length,
    passed,
    failed: hard.map(c => (c && c.name) || '未知'),
    warned: soft.map(c => (c && c.name) || '未知'),
    ok: checks.length > 0 && hard.length === 0,
    text: checks.length ? passed + '/' + checks.length : '未探测',
  }
}

export function evaluatePairing(table, pluginVersion, dshVersion, probe) {
  const plugin = normVer(pluginVersion)
  const dsh = normVer(dshVersion)
  const base = { plugin, dsh, entry: null }
  const ps = probeSummary(probe)
  base.probe = ps
  if (!dsh) {
    return Object.assign(base, {
      status: 'unknown-dsh',
        label: '未探测到 DSH 版本',
        advice: '可用环境变量 DSH_VERSION 指定本机版本后再查。',
    })
  }
  if (!table) {
    return Object.assign(base, {
      status: 'no-table',
        label: '缺少适配表',
        advice: '插件目录里没有适配表。',
    })
  }
  const entry = findEntry(table, plugin)
  if (!entry) {
    return Object.assign(base, {
      status: 'unlisted',
        label: '版本未收录',
        advice: '适配表未收录 v' + plugin + '。',
    })
  }
  const stable = (entry.stable || []).map(normVer)
  const maybe = (entry.maybe || []).map(normVer)
  base.entry = entry
  if (stable.indexOf(dsh) >= 0) {
    return Object.assign(base, {
      status: 'stable',
        label: '精确配对' + (ps.failed.length ? '（接口自检 ' + ps.text + '）' : ''),
        advice: ps.failed.length ? '接口自检缺失：' + ps.failed.join('、') : '',
    })
  }
  // 接口自检通过 → 按可运行处理：证据比「版本号在表里」更直接，
  // 因此排在 iface 之前；不要求版本号精确命中，也不要求是最新版。
  if (ps.ok) {
    const soft = (ps.warned && ps.warned.length)
      ? '，' + ps.warned.length + ' 项功能降级'
      : ''
    return Object.assign(base, {
      status: 'tested',
        label: '接口自检通过（' + ps.text + '，可运行' + soft + '）',
        advice: (ps.warned && ps.warned.length)
          ? '以下可选项缺失，对应功能不可用（插件本体正常）：' + ps.warned.join('、')
          : '',
    })
  }
  // 接口世代相同 → 允许放宽（接口面没变，只是本机子版本没单独登记）
  const myIface = ifaceOf(table, dsh)
  const itsIface = entry.iface ? String(entry.iface) : ''
  if (myIface && itsIface && myIface === itsIface) {
    // 必需项缺失时不能因为"世代相同"就说可运行——那正是接口面变了的信号
    if (ps.failed.length) {
      return Object.assign(base, {
        status: 'broken',
          label: '同世代，但自检缺必需项',
          advice: '缺失：' + ps.failed.join('、') + '；先修接口，或回退到 '
            + (stable.join('/') || '（无）') + '。',
      })
    }
    return Object.assign(base, {
      status: 'epoch',
        label: '接口世代相同（可运行）',
        advice: '',
    })
  }
  const fam = familyOf(dsh)
  const sameFamily = maybe.some(m => m && fam && (normVer(m) === dsh || normVer(m) === fam))
  if (sameFamily) {
    return Object.assign(base, {
      status: 'maybe',
        label: '同族未验证',
        advice: '精确配对的是 ' + (stable.join('/') || '（无）') + '。',
    })
  }
  return Object.assign(base, {
    status: 'unsupported',
      label: '不在适配表',
      advice: '只对 ' + (stable.join('/') || '（无）') + ' 精确配对。',
  })
}

// 一行摘要（设置页 / memory cmd=status / 检查更新共用同一口径）
export function pairingLine(r) {
  if (!r) return '插件版本未知'
  return '插件 v' + (r.plugin || '?') + ' ↔ DSH ' + (r.dsh || '未探测到') + ' · ' + (r.label || '未知')
}

// 适配本机 DSH 的**最新可用插件版本**（在给定适配表里找 status=stable 的最大插件版本）
export function latestStableFor(table, dshVersion) {
  if (!table || !Array.isArray(table.entries)) return ''
  let best = ''
  for (const e of table.entries) {
    const v = normVer(e && e.plugin)
    if (!v) continue
    const r = evaluatePairing(table, v, dshVersion)
    if (r.status !== 'stable') continue
    if (!best || cmpVer(v, best) > 0) best = v
  }
  return best
}
// 更新范围（策略）：
//   exact  = 只认精确配对（stable）；
//   epoch  = 默认，精确配对或同接口世代（接口没大变动时放宽到同世代）；
//   family = 再放宽到同子版本族（maybe，纯"可能兼容"）。
export function normPolicy(policy) {
  return (policy === 'exact' || policy === 'family') ? policy : 'epoch'
}
export function policyLabel(policy) {
  const p = normPolicy(policy)
  return p === 'exact' ? '只认已复核版本（最严）'
    : p === 'family' ? '已复核 + 同世代 + 同族（最宽）'
      : '已复核 + 接口自检 / 同世代（默认）'
}
export function levelLabel(level) {
  return level === 'exact' ? '精确配对'
    : level === 'epoch' ? '同接口世代'
      : level === 'family' ? '同族未验证'
        : '不在可更新范围'
}
// 某版本在策略下可不可作为更新目标 → '' | 'exact' | 'epoch' | 'family'
export function pairingLevel(table, pluginVersion, dshVersion, policy, probe) {
  const pol = normPolicy(policy)
  // 接口自检只证明「本机这些接口在位」，不能替**远端**版本担保它需要的接口也在位。
  // 所以仅当远端版本的 iface 与本机 DSH 的 iface 相同（或远端/本机任一方没标 iface）时，
  // 才把自检结论当证据；明确跨世代一律回到纯版本判定（fail-closed），避免把插件树拉挂。
  let p = probe
  if (p) {
    const e = findEntry(table, pluginVersion)
    const itsIface = e && e.iface ? String(e.iface) : ''
    const myIface = ifaceOf(table, dshVersion)
    if (itsIface && myIface && itsIface !== myIface) p = null
  }
  const r = evaluatePairing(table, pluginVersion, dshVersion, p)
  // 'tested'（接口自检全通过）与 'epoch'（同接口世代）都归入 epoch 级放宽：
  // 证据强度不同，但对「能不能装」的结论一致——不要求版本号精确命中 stable。
  const level = r.status === 'stable' ? 'exact'
    : (r.status === 'epoch' || r.status === 'tested') ? 'epoch'
      : r.status === 'maybe' ? 'family' : ''
  if (!level) return ''
  if (pol === 'exact' && level !== 'exact') return ''
  if (pol === 'epoch' && level === 'family') return ''
  return level
}
// 更新目标：策略允许范围内、适配本机 DSH 的最高插件版本（无则 null）
export function updateTarget(table, dshVersion, policy) {
  if (!table || !Array.isArray(table.entries)) return null
  let best = null
  for (const e of table.entries) {
    const v = normVer(e && e.plugin)
    if (!v) continue
    const level = pairingLevel(table, v, dshVersion, policy)
    if (!level) continue
    if (!best || cmpVer(v, best.version) > 0) best = { version: v, level: level, label: levelLabel(level) }
  }
  return best
}

// ── 本机 DSH 版本探测（磁盘，不联网）─────────────────────────────────────
// 顺序：DSH_VERSION 环境变量 → 装好的 dsh 包（profile/profiles node_modules，含从插件目录
// 逐级上溯）→ 源码树根 package.json（name=@deepseek-ai/dsh）。
function parentDirs(start) {
  const out = []
  let cur = String(start || '').replace(/\\/g, '/').replace(/\/+$/, '')
  for (let i = 0; i < 12 && cur; i++) {
    out.push(cur)
    const idx = cur.lastIndexOf('/')
    if (idx <= 0) break
    cur = cur.slice(0, idx)
  }
  return out
}
// 桌面版运行时的权威版本线索：<home>/dsh-runtimes/<id>/runtime.json 的 desktopVersion。
// 桌面版把 DSH 核心压在 app.asar 里，磁盘上常常找不到 @deepseek-ai/dsh 的 package.json；
// 而 home 下可能残留旧安装形态的 profiles/node_modules（版本很老，如 0.1.2-alpha.1），
// 它会把「本机版本」冒充成几年前的版本 —— 后果是适配判定落到「不在适配表」、
// 更新目标算不出来（实测 2026-11-28：桌面实为 0.2.1-rc.5，旧树报 0.1.2-alpha.1）。
function detectFromRuntimeJson(home) {
  if (!home) return null
  const root = home + '/dsh-runtimes'
  let names = []
  try {
    names = readdirSync(root, { withFileTypes: true }).filter((d) => d && d.isDirectory()).map((d) => d.name)
  } catch (e) { return null }
  let best = null
  for (const n of names) {
    const f = root + '/' + n + '/runtime.json'
    const j = readJsonIfExists(f)
    const v = j ? normVer(j.desktopVersion) : ''
    if (!v) continue
    if (!best || cmpVer(v, best.version) > 0) best = { version: v, path: f, source: 'desktop runtime.json (' + n + ')' }
  }
  return best
}
export function detectDshVersion(opts) {
  const o = opts || {}
  const env = normVer(process.env.DSH_VERSION)
  if (env) return { version: env, path: '', source: 'env DSH_VERSION' }
  const home = String(o.home || process.env.DSH_HOME || '').replace(/\\/g, '/').replace(/\/+$/, '')
  const profile = String(o.profile || process.env.DSH_PROFILE || 'web')
  // 候选可信度重排（2026-09-25）：本机同时存在旧树 profiles/node_modules（0.1.6-alpha.2）
  // 与正在运行的源码树（D:\dsh\deepseek-harness-dsh-v0.1.7-rc.2）。旧逻辑先问 home 候选，
  // 一命中旧树就把本机版本认成 0.1.6；而源码树根的包名是 @deepseek-ai/dsh-root，
  // 旧逻辑只认 @deepseek-ai/dsh —— 两条合起来让探测永远落到旧树上。
  // 现在：运行时线索（插件目录 / cwd / argv[1] / --import 加载器路径）优先上溯，home 仅兜底。
  const runtimeStarts = []
  const pushStart = (s) => {
    const v = String(s || '').replace(/\\/g, '/').replace(/\/+$/, '')
    if (v) runtimeStarts.push(v)
  }
  pushStart(o.pluginDir)
  pushStart(o.cwd)
  const argv1 = (typeof process !== 'undefined' && process.argv && process.argv[1]) ? String(process.argv[1]).replace(/\\/g, '/') : ''
  if (argv1) pushStart(argv1.slice(0, Math.max(0, argv1.lastIndexOf('/'))))
  const execArgv = (typeof process !== 'undefined' && Array.isArray(process.execArgv)) ? process.execArgv : []
  for (const a of execArgv) {
    const m = /^file:\/\/\/(.+)$/.exec(String(a))
    if (m) {
      const f = m[1].replace(/\\/g, '/')
      pushStart(f.slice(0, Math.max(0, f.lastIndexOf('/'))))
    }
  }
  const seen = {}
  const accept = (file, source, allowSourceRoot) => {
    if (!file || seen[file]) return null
    seen[file] = 1
    const o2 = readJsonIfExists(file)
    if (!o2 || !o2.version) return null
    const name = String(o2.name || '')
    const ok = allowSourceRoot ? (name === '@deepseek-ai/dsh' || name === '@deepseek-ai/dsh-root') : (name === '@deepseek-ai/dsh')
    if (!ok) return null
    return { version: normVer(o2.version), path: file, source }
  }
  // ① 运行时线索：先找上溯路上的 node_modules/@deepseek-ai/dsh，再找源码树根 package.json
  // <home>/profiles/node_modules 是旧安装形态的共享树（多个 profile 共用一份），版本往往极老；
  // 插件正好装在 <home>/profiles/<profile>/plugins 下，上溯时必然先撞上它，所以这里跳过，
  // 交给后面的 runtime.json / home 兜底去判定，避免「本机版本」被陈旧树冒充。
  const legacyShared = home ? home + '/profiles' : ''
  for (const s of runtimeStarts) {
    for (const d of parentDirs(s)) {
      if (legacyShared && d === legacyShared) continue
      const hit = accept(d + '/node_modules/@deepseek-ai/dsh/package.json', 'node_modules @ ' + d, false)
      if (hit) return hit
    }
  }
  for (const s of runtimeStarts) {
    for (const d of parentDirs(s)) {
      const hit = accept(d + '/package.json', 'source tree ' + d, true)
      if (hit) return hit
    }
  }
  // ③ 桌面版专用：DSH 核心在 app.asar 里，磁盘探测（node_modules / 源码树）全部落空
  const desk = detectFromAsar()
  if (desk) return desk
  // ③.5 桌面版运行时清单：<home>/dsh-runtimes/*/runtime.json 的 desktopVersion。
  // 比 home 下的旧 node_modules 可信得多——那棵树可能是几年前的安装残留。
  const run = detectFromRuntimeJson(home)
  if (run) return run
  // ② home 兜底（旧安装形态：profile 级优先于 profiles 级）
  if (home) {
    const p1 = accept(home + '/profiles/' + profile + '/node_modules/@deepseek-ai/dsh/package.json', 'profile node_modules', false)
    if (p1) return p1
    const p2 = accept(home + '/profiles/node_modules/@deepseek-ai/dsh/package.json', 'profiles node_modules', false)
    if (p2) return p2
  }
  return { version: '', path: '', source: '' }
}
