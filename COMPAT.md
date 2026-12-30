# 版本适配表（Motion Memory ↔ DeepSeek Harness）

> 从 README 剥离独立成文（v0.5.0 起）。机器可读的同一份表是仓库根目录的 **`compat.json`** —— 插件随版本发布它、并读它做配对判定与更新范围判定。

## 判定口径（v0.6.0 起）：接口自检优先，不看版本号对不对得上

**能不能跑，看接口在不在。**

插件在启动和 `memory cmd=status` 时会探测自己依赖的接口（`tools.register`、`tools.schemas` / `tools.getAll`、`ctx.effect`、session 事件读取、compaction 引擎、`workspaceChanges.summary`）：

| 探测结果 | 判定 | 后果 |
|---|---|---|
| 必需项全在位 | **接口自检通过（可运行）** | 正常使用，**即使这个 DSH 版本没在适配表里** |
| 缺必需项 | 不可用 | `status` 列出缺了哪条，先别装/先修 |
| 只缺可选项（压缩引擎、`workspaceChanges`） | 可运行 + 警告 | 对应功能降级，插件本体不受影响 |

版本号从此**只用于显示和回退参考**。官方桌面版接口已进入稳定期，同世代的子版本之间通常只差内部实现，没必要逐版本复核，也不要求用户跟到最新。

> 历史背景：DSH 0.1.x 时期确实是**硬配对**——版本不匹配不是"少个功能"，而是整棵插件树挂载失败或整份会话历史打不开（fail-closed）。那也是这套适配表存在的原因。0.2.x 之后接口面稳定下来，判定主据才从"版本号"换成"接口在不在"。

## 适配表（回退参考，不再是准入条件）

| 插件版本 | 曾经逐条复核过（stable） | 同族其他版本（maybe） |
|---|---|---|
| **v0.7.2** | **DSH 0.4.0-rc.1**（桌面版；无新版 DSH 接口变更） | DSH 0.3.0-rc.5、DSH 0.3.0-rc.4、DSH 0.3.0-rc.2、DSH 0.3.0-rc.1、DSH 0.3.0、其他 0.2.2-* / 0.2.1-* / 0.2.0-* |
| **v0.7.1** | **DSH 0.4.0-rc.1**（桌面版） | DSH 0.3.0-rc.5、DSH 0.3.0-rc.4、DSH 0.3.0-rc.2、DSH 0.3.0-rc.1、DSH 0.3.0、其他 0.2.2-* / 0.2.1-* / 0.2.0-* |
| **v0.7.0** | **DSH 0.3.0-rc.5**（桌面版；接口面同 0.3.0 系列，跨会话记忆重整 + 设置页清理） | DSH 0.3.0-rc.4、DSH 0.3.0-rc.2、DSH 0.3.0-rc.1、DSH 0.3.0、其他 0.2.2-* / 0.2.1-* / 0.2.0-* |
| **v0.6.6** | **DSH 0.3.0-rc.2**（桌面版，工具配对校验修正） | DSH 0.3.0-rc.1、DSH 0.3.0、其他 0.2.2-* / 0.2.1-* / 0.2.0-* |
| **v0.6.5** | **DSH 0.3.0-rc.2**（桌面版，`surfaceOp` 字段变更修复 + 压缩授权/提醒） | DSH 0.3.0-rc.1、DSH 0.3.0、其他 0.2.2-* / 0.2.1-* / 0.2.0-* |
| **v0.6.4** | **DSH 0.3.0-rc.1**（桌面版，界面通道修复） | DSH 0.3.0、其他 0.2.2-* / 0.2.1-* / 0.2.0-* |
| **v0.6.0** | **DSH 0.2.1-rc.5**（沿用 v0.5.3 基准） | DSH 0.2.2-rc.5、其他 0.2.1-* / 0.2.0-* |
| **v0.5.3** | **DSH 0.2.1-rc.5**（桌面版） | 其他 0.2.1-*、0.2.0-* |
| v0.5.1 | DSH 0.2.0-rc.2 | 其他 0.2.0-* |
| v0.5.0 | DSH 0.1.6-alpha.2、DSH 0.1.5-rc.1 | 其他 0.1.6-*、其他 0.1.5-* |
| v0.4.9 / v0.4.8 | DSH 0.1.6-alpha.2、DSH 0.1.5-rc.1 | 其他 0.1.6-*、其他 0.1.5-* |
| v0.4.7 | DSH 0.1.5-rc.1 | 其他 0.1.5-* |
| v0.4.4 ~ v0.4.6 | DSH 0.1.2-rc.1 | 其他 0.1.2-* |
| ≤ v0.3.3 | DSH 0.1.0 ~ 0.1.1 | —— |

**关于 DSH 0.1.7 / 0.2.0 系列**：v0.5.0 起发布面已包含 0.1.7 适配层（`defineTool` / `createUserMessage` 改本地实现、`tools.register` 包进 `ctx.effect`），并把插件行名改为「**主行包根裸包名 + 包内子包相对路径**」；v0.5.1 在 **DSH 0.2.0-rc.2** 上逐项实测通过（`memory` / `memory_query` / `memory_add` 可用、界面半正常进客户端插件表、设置页「运动记忆」与会话「用户画像」页签可见）。

- **DSH 0.4.0-rc.1**：v0.7.1 基准（桌面版，cordis 4.2→4.3）。核对结果：compaction 引擎的 `compactIfNeeded` / `compactRegion` / `compactNow` / `summarize` 签名、`engine.config` 可写性、`SummaryResult` 无标记分支、preset 隔离多实例结构、`session/event`、`agent/pre-step`（仍带 turn/step）、`agent-preset/selected`、会话日志 v4 格式、工具/命令注册、`connection.rpc.handle` 与响应协议、客户端 slots（`settings.section` / `conversation.view` / `conversation.chat.assistant-actions`）均兼容。变化三处：① `Workspace.path` 移除，改读 `workspaceRegistry.environments.mainDirectory(ws.defaultEnvironmentId)`；② `settings` 服务改 SettingsForms（无 `get`），默认模型改 `agentDefaultModel.currentSelection()`、`llm-pi-ai` 模型目录改 `configEditor.configuration()`；③ 压缩阈值默认 0.8/65536 → 0.9/32768 且不再扣输出上限，并新增 `minSummaryTokens` 校验（插件 auto 档按窗口钳制）。另 `approval.request` 要求必须在 open turn 内（插件三处调用均在工具内）。
- **DSH 0.3.0-rc.5**：v0.7.0 的基准（桌面版）。接口面与 0.3.0 系列一致（dsh5），本插件未新增 DSH 接口依赖；rc.4 为升级前实测点。
- **DSH 0.3.0-rc.2**：v0.6.5 的实测基准（桌面版）。关键变化：tool-result pruner 落盘的 `surfaceOp` 从 `{op:'replace', start, end}` 改成 `{op:'replace', startSeq, endSeq}`；只认旧字段时本地重建的会话表面漏删旧区间（表现为 `compactRegion` 报 `tool/result ... has no matching tool-call`、手动压缩被 5 条校验拦住；自动压缩走引擎不受影响）。v0.6.5 两种字段都识别；
- **DSH 0.3.0-rc.1**：v0.6.4 的实测基准（桌面版）。0.3.0 的关键变化：`webserver` 的激活晚于插件 `apply`，界面半必须在 `inject` 里声明 `webServer`，否则 RPC 通道注册报 `RPC channels require a WebServer`（现象：设置页/记忆/画像/压缩四处页面全空）；通道统一走 `ctx.connection.rpc.handle(channel, handler)`，`tools.schemas` 换 `tools.getAll`，`connection.requestRejection` 换 `admit`，`dshHomePath` 换 `profileContext`。已用 `.mmtest/check-rpc.mjs` 端到端验证（无 cookie 401、带 cookie 200、config 与 profile-read 正常）；
- **DSH 0.2.2-rc.5**：上一代桌面版（`D:\桌面版dsh\resources\runtime\primary-runtime\runtime.json` 的 `desktopVersion`）。已登记进 `compat.json` 的 `iface`（`dsh4`，与 0.2.1 同世代），判定走「接口自检 / 同世代」，不再要求逐条复核；
- **DSH 0.2.1-rc.5**：v0.5.3 / v0.6.0 的实测基准（`memory` / `memory_query` / `memory_add` 可用，设置页「运动记忆」与会话「用户画像」页签正常）；
- **DSH 0.2.0-rc.2**：v0.5.1 的实测基准；与 0.2.1 同世代（`dsh4`）；
- **DSH 0.1.7 系列**：行名形态与 v0.5.0 相同；属于旧世代，装前建议先跑 `memory cmd=status` 看接口自检结果；
- **DSH 0.1.6 及更早**：接口已换代（`dsh3` / `dsh2`），与 0.6.0 不同世代，自检会缺项，请按 v0.5.0 行的基准处理。

## 什么时候才需要发新版

只有三类变动值得占用一个版本号：

1. **DSH 新版本适配修复** —— 接口面变了（自检从通过变缺失）；
2. **新功能**；
3. **性能优化 / 行为变更**。

接口没变、只改了措辞或内部重构，不必发版；也不要求用户跟到最新——**只要自检通过，用旧版同样算可用**。

## compat.json 字段

| 字段 | 含义 |
|---|---|
| `current` | 当前插件版本 |
| `iface` | **接口世代**：DSH 版本 → 世代标签（如 `"0.1.6-alpha.2": "dsh3"`）。只有登记在案的 DSH 版本才参与"放宽更新" |
| `entries[].stable` | 逐条复核过、可稳定使用 |
| `entries[].maybe` | 同子版本族、可能兼容但未验证 |
| `entries[].iface` | 该插件版本所属接口世代 |
| `entries[].note` | 该版本相对上一版改了什么（便于判断是否要升） |

## 更新范围（设置页可调，配置项 `updatePolicy`）

| 取值 | 含义 |
|---|---|
| `exact` | 只认已复核版本（最严，自检通过也不算） |
| `epoch`（默认） | 已复核 + 接口自检通过 / 同接口世代 |
| `family` | 再加同子版本族（最宽） |

放宽只改 `compat.json`（往 `iface` 补一个键即可），**不用改代码**。

## 插件会自己报判定结果

- 设置页 →「运动记忆」→「版本与更新」
- `memory cmd=status`（【版本配对】段；有缺项时才展开「接口自检」明细，全通过不占行）
- `memory cmd=update`（检查更新时一并给出"新版本为什么可用/不可用"）

## 怎么确认本机 DSH 版本

插件内的 `detectDshVersion()` 按可信度探测（v0.5.0 起）：

1. 环境变量 `DSH_VERSION`（最高优先，可手工指定）；
2. **运行时线索**：插件目录、`cwd`、`process.argv[1]`、`process.execArgv` 里的 `--import file://…`（tsx 等加载器路径）逐级上溯 —— 先找 `<dir>/node_modules/@deepseek-ai/dsh/package.json`，再找源码树根 `<dir>/package.json`（包名接受 `@deepseek-ai/dsh` **或** `@deepseek-ai/dsh-root`）；
3. 兜底：`<DSH_HOME>/profiles/<profile>/node_modules/@deepseek-ai/dsh`，其次 `<DSH_HOME>/profiles/node_modules/@deepseek-ai/dsh`；
4. **桌面版（Electron）**：DSH 核心在 `resources/app.asar` 里 —— 磁盘上既没有 `node_modules/@deepseek-ai/dsh`、也没有源码树，v0.5.2 起直接解析 asar 包头，读出 `@deepseek-ai/dsh-desktop` 的 `version`。旧版在桌面版上会一直报「未探测到 DSH 版本」，连带更新范围门永远不开。

> **桌面版版本的两个来源，别读错**：安装目录 `<安装路径>\resources\runtime\primary-runtime\runtime.json` 的 `desktopVersion` 是当前值（本次实测 `0.2.2-rc.5`）；`<DSH_HOME>\dsh-runtimes\dsh-primary-runtime\runtime.json` 可能还是**升级前**的旧值（本次是 `0.2.1-rc.5`），不能拿它判版本。

> **为什么强调这一点**：升级 DSH 后常常残留旧依赖树（例如 `profiles/node_modules` 还指向上一代的 0.1.6）。v0.5.0 之前，探测会先命中那棵旧树，把本机版本认成旧版（于是显示"精确配对"却是错的）。现在运行时线索优先，并且把源码树根的 `@deepseek-ai/dsh-root` 包名纳入判定。升级 DSH 后建议顺手清理这类残留树。

## 升级 DSH 前的检查清单

1. 备份：`~/.dsh/运动记忆`、`~/.dsh/sessions`、profile 的 `motion-memory.config.json`；
2. **升级后第一件事**：跑 `memory cmd=status` 看接口自检结果 —— 必需项都在就不用管版本号；
3. 再跑一遍 `memory cmd=update`、看设置页三个页签（运动记忆 / 用户画像 / 会话压缩）是否正常；
4. 出问题先按本表把 DSH 退回到曾经实测过的版本；插件侧问题请带 `memory cmd=status` 输出提 issue。

> 自检缺项说明接口面变了（换世代），这时才需要等插件发适配修复，而不是换 DSH 版本号去凑。
