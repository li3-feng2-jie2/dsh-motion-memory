# 运动记忆（Motion Memory）v0.6.2

> 适配 DeepSeek Harness（DSH）的记忆管理插件。**两类能力**：把会话沉淀成**跨会话**的长期记忆，以及在同一会话内做**上下文压缩与回溯查询**。全程**本地存储、本地模型、可控可查**。

## 安装

本仓库是标准 DSH **组合包（bundle）**：包内 `cordis.patch.yml` 声明四条插件行，安装器把包加进 profile 的 `dsh.profile.bundles` 后配置层自动生效 —— **不需要手工编辑 profile 的 `cordis.patch.yml`，也不需要手工建 `node_modules` 链接**。

「添加插件」（插件页）或 `dsh plugin` 支持三种输入，本包都适用：

| 输入形式 | 命令示例 |
|---|---|
| **GitHub 仓库**（推荐） | `dsh plugin --profile <profile> add github:li3-feng2-jie2/dsh-motion-memory` |
| **本地目录** | `dsh plugin --profile <profile> add "D:\path\to\dsh-motion-memory"`（绝对路径，适用于 clone 下来自行查看/改动） |
| **包名（npm）** | `dsh plugin --profile <profile> add dsh-motion-memory` —— v0.6.0 起已发布到 npm；**走 `dsh plugin add` 让它登记 bundle**，只跑 `npm i` 不会进 `dsh.profile.bundles` |

安装后**重启 DSH**；升级用 `dsh plugin --profile <profile> update dsh-motion-memory`（或在插件页里操作）。装好后设置页多出「运动记忆」「会话压缩」两页，对话页多出「记忆」「用户画像」两个页签，「记忆」面板里可翻轮次总结 / 关键词 / 周期总结，模型侧出现 `memory` / `memory_query` / `memory_add` / `memory_turn_mark` / `memory_compress_commit` 五个工具。

**安装排错两条**：

1. 包必须声明 `dsh.bundle.patch` —— 否则安装器第一道门就按 `not-a-bundle` 拒绝（本包已声明）；
2. 插件行名（DSH 0.2.0-rc.2 实测）：**主行用包根裸包名**，**包内子包用相对本 patch 的路径**（`./mm-settings/index.js`）—— 相对路径会被锚定到 patch 所在目录，再由 `nearestPackage()` 向上命中子包自己的 `package.json`（`dsh.client.platform=web` + `exports["./client"]`），因此**不需要在 profile 的 `node_modules` 里建任何链接**；写成 `<包名>/<子路径>` 会被判为无效、界面插件的浏览器半收不到，表现为"工具和注入都在、界面整片消失"。改动前请先读 `cordis.patch.yml` 顶部注释（代价：相对路径行没有中文显示名）。

> **旧版安装方式（v0.4.9 及更早，已废弃）**：手工编辑 profile 的 `cordis.patch.yml` + 用 junction 把 `mm-settings` / `mm-profile` 挂进 `profile/node_modules`。那套方式安装器无法管理；自 v0.5.0 起发布面已改为相对路径写法，**链接不再需要**。

## 版本适配：看接口，不看版本号

插件启动和 `memory cmd=status` 时会**自检自己依赖的接口**（`tools.register`、`tools.schemas`、`ctx.effect`、session 事件读取、compaction 引擎、`workspaceChanges.summary`）：

- **必需项都在** → 判「接口自检通过（可运行）」，**即使这个 DSH 版本没在适配表里**；
- 缺必需项 → 判不可用，并列出缺了哪条；
- 只缺可选项（压缩引擎、`workspaceChanges`）→ 可运行，对应功能降级。

所以**不要求版本号精确命中，也不要求跟到最新**——官方桌面版接口已进入稳定期，同世代的子版本之间通常只差内部实现。（DSH 0.1.x 时期确实是硬配对、版本不对会整棵挂载失败，那段历史记在 [COMPAT.md](COMPAT.md)。）

插件会自己报结果：设置页 →「运动记忆」→「版本与更新」、`memory cmd=status`（【版本配对】段，有缺项才展开明细）、`memory cmd=update`。

## 两类能力，各管一段

| 能力 | 解决什么 | 典型入口 |
|---|---|---|
| **跨会话记忆** | 换个会话、隔几天回来，仍然记得你的偏好、做过的决定与踩过的坑 | `memory` / `memory_add`、对话页「记忆」面板、首轮总览注入 |
| **同会话上下文压缩** | 一轮跑几十步、上下文快满，需要把前面的内容收拢成检查点又不丢关键细节 | `memory_turn_mark` + `memory_compress_commit`、`/mmcompact`、占用率自动触发 |
| **同会话回溯查询** | 压缩后想重新知道「那几轮到底做了什么」，不必逐步回放 | `memory_query openTurn=` |

下面两块分开讲。

---

# 一、跨会话记忆（沉淀）

把一场会话里值得保留的内容自动落成文档，按四层结构管理，通过关键词与周期总结维持"越用越懂你"的长期记忆。

## 特性

- **四层记忆结构**：当前活跃 → 周期 → 事件 → 原始对话，层层可溯源（`sourceChain` 一路落到会话@轮次[:stepN]）
- **对话跟踪**：每轮结束自动把本轮内容压成记忆（含经验教训），累积进该会话聚合文件
- **周期总结**：定时把未总结的活跃/重要/事件收拢压缩，防止记忆越积越多
- **关键词查重分流**：写入前自动查同名/近似标题，同一实体更新、不同实体消歧新建并关联
- **引用转跳 + 只读保护**：正文链接点开即溯源；事件/周期默认只读，记忆污染可隔离回滚
- **记忆面板增强**：关键词页按智能体筛选 + 归属标签；活跃页关键词独立词条维护、从关键词库挑选增加
- **首轮总览注入**：用户画像/用户要求全文、最近会话工作摘要、当前活跃关键词、隔离通知并入必要记忆区
- **无模型降级**：不配模型也能用（用户消息引用累积 + 周期转正）
- 多智能体归属、自动归档、CAS 并发、失败续跑等工程细节齐全

## 记忆结构（四层）

```
原始对话（DSH 会话日志，不可变）  ← sourceChain：会话@轮次[:stepN]
   ↑
事件记忆（每会话一个聚合文件）    ← links：kind=turn 指向事件
   ↑
关键词记忆（重要/，跨会话知识点，可遗忘入补充区）  ← 周期 coveredEvents
   ↑
周期记忆（中长期摘要）→ 当前活跃（每会话一个工作段，贯穿始终，可指向上面任意一层）
```

---

# 二、同会话上下文处理

## 2.1 上下文压缩

长会话的真实状况是"一轮几十个工具调用"，原文很快撑满窗口。DSH 自带压缩按通用规则摘要，看不出"哪几轮是试错、哪几轮是需求原文"。本插件接管压缩的**计划层**：先按轮次切分，再按预算分配，最后交给 DSH 的压缩引擎写入。

**接管方式**：给压缩引擎打补丁，`compress.backend=digest` 时才走本插件方案；补丁幂等，渲染失败自动回落原生摘要（宁可走原生，也不让压缩整体失败）。写入有两条互补路径 —— 轮次内有 open turn 走 `compactRegion`，命令入口走 `compactNow`，实际走了哪条会回报在 `writePath` 字段。

**三种方案**（`compress.mode`）：

| 方案 | 分配方式 |
|---|---|
| `dynamic`（默认） | 按轮次预算分配：全文 / 折成一行 / 丢弃，尽量保住关键轮次 |
| `trunc-dynamic` | 先截断再按预算分配 |
| `trunc` | 只保留末尾若干 token，最省 |

**两步走，先预演后写入**：

1. `memory_turn_mark` 标注意图（可跳过，不标就按默认规则分配）：
   - `op=fold` —— 这轮不必再回顾，折成一行（已废弃的试错、被后续推翻的方案）
   - `op=keep` —— 必须全文保留（原始设计、需求原文、用户明确要求保留的）
   - `op=precis` —— 重述本轮用户发言以省预算（长日志、大段粘贴、报错堆栈）；文件路径与全大写报错码必须保留
   - 优先级 `keep > precis > fold`；子代理用 `S3` 这类编号标注
2. `memory_compress_commit` 提交：**默认 `dryRun=true` 只预演**，返回轮次分配、体积、标记统计与 5 条校验结果，不写表层；`dryRun=false` 才真正写入（需 `compress.enabled=true` 且 `backend=digest`、5 条校验全过）。

**自动与半自动**：

- **占用率自动触发**（由 DSH 执行、本插件接手产物）：DSH 在**每一步之前**量一次会话占用，达到模型窗口的 `thresholdRatio`（默认 0.8）就调压缩引擎；本插件接管了引擎的 `compactRegion` / `summarize`，所以 `backend=digest` 时**那次自动压缩的产物就是本插件的轮次摘录**，不需要额外开关；
- **`compress.autoTrigger` 是预留项**：它与 DSH 的阈值同值（0.8），当前不参与任何判断，改它不会改变触发时机 —— 要调触发比例请改 DSH 侧的 `thresholdRatio`（`dsh-super-code` 的 budgets）；
- **手动命令** `/mmcompact`：**留空＝直接压缩并写入**，`plan` 只预演，`status` 看配置，`model` 让模型先重排，`trunc` 换截断方案，数字＝本次临时预算（如 `/mmcompact 20000`）—— 临时项只影响本次、不改配置（注意：与工具不同，命令留空不会先预演）；
- **模型预选**：`model=true` 时先让模型对较早轮次给出 fold/keep/precis 取舍，没被列到的轮次仍按方案分配；模型调用失败回退自动分配，不阻断压缩；
- **子代理纳入**：`includeSubagents` 决定子代理会话是否进池，`subagentTokens` / `subPoolTokens` 控制它在预算里的份额。

**产物带轮次标记**：压缩产物里保留「■ 轮次 a-b」索引（只给编号不给摘要正文），配合下一节的回溯查询，模型重读时能定位"第几次压缩覆盖了哪几轮"。

配置都在设置页「会话压缩」（主开关 / 后端 / 触发 / 预算 / 模型档案 / 提示 / 轮次标记 / 降级与诊断）。

## 2.2 回溯查询强化

压缩之后，模型想知道"某轮到底做了什么"，不必逐步回放。`memory_query openTurn=` 一次扫描建轮次索引，再按需切片。

**引用语法**：`会话id@轮次[:视图]`，`@` 开头表示**当前会话**（`@12` = 本会话第 12 轮）；多轮用 `,`（`@1,3,5-8`），多会话用 `;`（`a@1-3; b@7`）。

| 视图 | 输出 |
|---|---|
| `:last`（默认） | 用户消息 + 末尾步 —— 最平衡，绝大多数场景够用 |
| `:user` | 只看用户本人发言，最省 |
| `:full` / `:all` | 用户 + 每一步的回答全文 |
| `:tailN` | 末尾 N 步原文 |
| `:step3` / `:step3-8` | 精确定位到步 |

**本轮概况**：轮级视图会附带【本轮概况】——步数、工具调用次数、文件改动（`+A/-D`），并把工具调用按四类分开计数：

| 类别 | 判定 | 谁来解读 |
|---|---|---|
| **插件注册** | 工具名命中插件注册表（全字匹配） | 该插件自己重新归纳本轮 |
| **MCP** | `mcp__<server>__<tool>` 且无人注册 | 跨进程，需伴生插件代注册 |
| **原生** | `read` / `edit` / `grep` / `pwsh` / `subagent` / `send_message` 等 | 本插件直接解析 |
| **未认领** | 以上都不是 | 只报次数与指令 |

**`keys` 参数**（可选，逗号分隔，可叠加）：`stats` 在原文视图里也追加概况 · `only` 只要概况不读原文 · `steps` 每步开始时间 · `detail` 展开原生/未认领工具的指令（文件+行范围 / 搜索词 / 命令） · `all` 所有已注册插件的解读 + 明细 · 插件自定义 key（如 `ci.symbols`）由插件返回一段结论。

原文视图（`:user` / `:full` / `:stepN` / `:stepN-M`）默认**不附**概况 —— 模型已经定位到精确内容，再叠一层是重复。

---

## 版本与更新

**npm 优先、GitHub 兜底**：检查更新按 `registry.npmjs.org` → `registry.npmmirror.com`（国内镜像）→ `raw.githubusercontent.com` 依次尝试，各 8 秒超时，命中即停；**三个都不通才报「联网不可用」并停止**（不会误报"已是最新"）。

- **检查**：启动 8 秒后 + 每 12 小时一次（设置页可关）；手动入口：设置页「版本与更新」或 `memory cmd=update`（只读，不改任何文件）。结果里会标出**来源**（`来源 npm` / `npm 镜像` / `GitHub`）。
- **下载分两种走法，看副本装在哪**：
  - **松目录 / git 副本** → 按钮「下载更新」：先拉 **npm 包**（≈370KB，一次请求，内置解压后用包内 `MANIFEST.json` 逐文件校验 sha256，并用包内 `compat.json` 再过一次更新范围门）；npm 不可用才降级为按 GitHub `MANIFEST.json` 逐文件下载。两者都**只写暂存区** `.motion-memory-pending/`，不触碰当前插件文件；git 工作副本形态只执行 `git fetch`（不动工作区）。
  - **包管理器安装的副本**（`node_modules` 内）→ 按钮自动变成 **「交给 DSH 更新」**：调 DSH 自己的插件管理器 `installBundle`（内部 `pnpm add`，已装过再装一次即升级，写 lock、失败回滚），重启生效。插件**不会**自己往 pnpm 缓存里写文件。
- **激活**：重启 DSH 后插件启动自检发现完整暂存 → 备份旧文件到 `.motion-memory-bak/` → 原子替换 → 同步版本号。**本次仍由旧代码运行**，控制台会提示"请再重启一次加载新代码"。
- 命令入口：`action=check`（默认）· `download`（下载）· `manager`（交给 DSH 升级）· `activate`（立即激活）· `status`（待激活状态）。
- **更新范围门**（配置项 `updatePolicy`：`exact` / `epoch`（默认）/ `family`）：只把"适配本机 DSH"的远端版本当更新目标，放宽依据是 `compat.json` 的 `iface`——最新版适配别的 DSH 时不提示升级。npm 源拿不到适配表时会标注「未复核适配表」，把判断权交给你。
- **由包管理器安装**的副本也可以直接用 `dsh plugin --profile <profile> add dsh-motion-memory@latest` 升级（CLI 把参数转发给 pnpm）；插件自身拒绝就地写。自 **v0.6.1** 起 npm 包里随包携带 `MANIFEST.json`，所以"只有 npm 可达"的环境也能装到带哈希校验的更新。

## 快速上手

1. 按上面安装并重启 DSH；
2. 设置页 →「运动记忆」→「记忆管理员（全局参数）」→ 选一个**本地模型**（LM Studio / Ollama 加载的 7B~9B 足够）；
3. 设置页 →「对话跟踪」→ 启用、间隔设 0（每轮）；正常聊天即可自动沉淀，之后去对话页「记忆」面板看轮次总结 / 关键词 / 周期总结；
4. 长会话想省上下文：设置页 →「会话压缩」→ 主开关打开、**后端切到 `digest`**（默认 `native` 走 DSH 自带摘要，不会用本插件的轮次方案）；需要精细控制时先 `memory_turn_mark` 再 `memory_compress_commit`。

> **为什么不建议用付费模型**：本工具是"组装上下文 + 提示模型处理"，每次调用都带着记忆上下文去提问，缓存几乎必定未命中，用付费大模型成本很高。提示词与模型能力也会明显影响总结质量——同一套提示词在不同模型上效果差异很大。

## 文档与工具

- **设置与使用说明**（全部配置项、各功能工作原理、引用格式）→ [SETTINGS.md](SETTINGS.md)
- **版本适配表**（哪些 DSH 版本能用、`compat.json` 字段、更新范围策略）→ [COMPAT.md](COMPAT.md)

| 工具 | 用途 |
|---|---|
| `memory` | 综合入口：status / config / notify / recent / history / recall_past / restore / track_run / period_run / period_status / enhance / admin_view / admin_summarize / isolation / update 等 |
| `memory_query` | 查询/回忆：开工总览 / keyword 搜索 / open 阅读（关联展开）/ openTurn 读轮次（多轮多会话 + 视图档位 + 工具使用概况）/ recent / enhance |
| `memory_add` | 写入：keyword / necessary / event / update / edit（用户确认强改）/ forget |
| `memory_turn_mark` | 为压缩标注轮次意图：`fold` 折一行 / `keep` 全文保留 / `precis` 重述省预算（只记录，不触发压缩） |
| `memory_compress_commit` | 会话压缩：默认 `dryRun` 只预演（分配 + 体积 + 5 条校验），`dryRun=false` 才写入 |

> `memory_noop` 是内部占位（管理员 LLM 输出"无更新"时的降级通道），不注册为会话工具。

## 交流群

- 运动记忆 · 聊天交流群：**1073657377**
- 运动记忆 · 开发交流群：**1090687976**

欢迎反馈使用问题、参与功能设计与代码共建。

---

## 项目状态与协作（请先读）

> 开发模式：**个人提供想法，DeepSeek v4 Flash 负责代码编辑与审阅**——功能设计与迭代方向由作者主导，代码实现与审查由 AI 协助完成。

**完善度说明**：作者未系统学习 TypeScript，也没有做过长期数据累积的正式测试，纯粹靠以往其他语言的代码经验设计管理流程，并在 DSH 的高自定义环境下反复打磨。功能可用、结构清晰，但**请把它当作一个"能跑、可改、欢迎一起完善"的版本**——部分细节和 bug 可能修得不够好，改动未经充分回归测试。压缩接管依赖 DSH 内部引擎接口，DSH 升级后可能失效，请先看 [COMPAT.md](COMPAT.md)。

**寻求合作**：主要作者现在还有其他工作，可能没那么多精力做细节开发。欢迎懂一些的朋友参与——提 issue、改代码，一起把记忆流程打磨得更稳。
