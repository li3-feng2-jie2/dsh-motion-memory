# 运动记忆（Motion Memory）v0.7.2

> 适配 DSH **0.4.0-rc.1**（桌面版）；同时兼容 0.3.x / 0.2.x。
> DeepSeek Harness（DSH）插件。**两个主力功能**：同会话**上下文压缩**、**会话/轮次查询**。
> 跨会话记忆仍保留，但属于**初版 / 实验性**方案，不重点维护——**部分功能可用、效果尚可（关键词/事件/记忆面板/会话查询）**，周期总结与自动整理依赖模型质量、无法保证结果，建议当辅助，不要当唯一记忆源。
>
> **v0.7.2 更新**：
> - **模型预选改在会话中执行**：`/mmcompact model` 不再后台旁路调用，而是向当前会话投一条指令，由会话主模型用 `memory_turn_mark` + `memory_compress_commit` 完成取舍；旧版 DSH 没有 `followup` 时仍回退旁路调用。
> - **预选参数修正**：模型取当前会话正在用的（不再用全局默认）；DeepSeek 系关闭思考（`reasoningEffort: 'off'`）避免思考 token 吃掉 JSON 额度，输出上限按候选量留余量；缓存键补上模型 / 预算 / 窗口 / 事件指纹，「预演 → 执行」仍可命中缓存。
> - **设置页「会话压缩」**：触发规则列表显示**官方自动档百分比**（读 DSH 当前阈值，默认 90%；已被规则里的「自动」档取代时灰显，没有自动档时恢复生效并回落到官方阈值）；授权模型区改为**按提供商折叠的列表**（默认全部折叠），提供商复选框可一键全选该提供商内的模型。

## 安装

组合包（bundle），`cordis.patch.yml` 已声明插件行；添加后**重启 DSH**：

| 输入形式 | 命令 |
|---|---|
| GitHub | `dsh plugin --profile <profile> add github:li3-feng2-jie2/dsh-motion-memory` |
| 本地目录 | `dsh plugin --profile <profile> add "D:\path\to\dsh-motion-memory"` |
| npm | `dsh plugin --profile <profile> add dsh-motion-memory` |

装好后：设置页多「运动记忆」「会话压缩」，对话页多「记忆」「用户画像」；模型侧出现 `memory` / `memory_query` / `memory_add` / `memory_turn_mark` / `memory_compress_commit` / `memory_chat` / `memory_organize` 等工具。
升级：`dsh plugin --profile <profile> update dsh-motion-memory`。

## 一、上下文压缩（主力）

长会话一轮几十个工具调用，DSH 原生压缩按通用规则摘要，分不清“哪轮是试错、哪轮是需求原文”。本插件接管压缩的**计划层**：按轮次切分 → 按预算分配 → 交给 DSH 压缩引擎写入。

- **开启**：设置页 →「会话压缩」→ 后端切到 `digest`（默认 `native` 不走本插件）。
- **三种方案**（`compress.mode`）：`dynamic`（默认，按轮次预算分配全文/折一行/丢弃）、`trunc-dynamic`、`trunc`。
- **两步走**：`memory_turn_mark` 标 `fold`（折一行）/ `keep`（全文保留）/ `precis`（重述省预算，可跳过）→ `memory_compress_commit` 提交；**默认 `dryRun=true` 只预演**，`dryRun=false` 才写。
- **自动触发**：DSH 每步前量占用，达到 `thresholdRatio`（DSH 0.4.0 官方默认 0.9）调压缩引擎（0.3.0 起 compaction 按 preset 隔离、每 preset 一个实例，插件全部接管并在每步前节流补装新挂载实例）；`backend=digest` 时那次产物就是本插件的轮次摘录。
- **手动**：`/mmcompact`——留空直接压并写入，`plan` 只预演，`status` 看配置，`model` 让会话模型先做轮次取舍，数字＝本次临时预算。
- 产物保留「■ 轮次 a-b」索引，配合下面的查询定位。

## 二、会话查询（主力）

`memory_query` 先找会话、再看轮次；**纯结构读取，不调模型**，压缩关掉也能用。

- **会话清单**：`sessions=true`，按智能体分组、日志修改时间倒序；`days`（默认 7，`0`=全部）、`agent`、`page`、`limit`。头部给「可查范围」。
- **最近轮次**：`openTurn="会话id"` 或 `"@"`（当前会话）——24 小时内的优先、按轮次倒序、每页 30 轮（`turns` / `page` 翻页），轮次标「已压缩 a-b」；没有用户文本的轮次显示助手末步。
- **精确读取**：`openTurn="会话id@轮次:stepN|tailN|user|last"`，支持 `1,3,5-8` 多轮与 `;` 多会话。
- **血统**：`openTurn="parent"` / `"^"` 查上一级、`"root"` 查顶层（子代理回查派发它的会话）。
- **子代理只读**：`memory_add` / `memory_turn_mark` / `memory_compress_commit` 对子代理直接拒绝，结论回报给上级。

## 三、周期整理 · 线索模式（v13，实验性）

> ⚠ **实验性内容**：整理/总结结果由模型生成，**无法保证准确性**；重要结论请自行用 `openTurn` 核对。该记忆管理方案本身是初版设计，只有一部分功能比较可用。

- **线索模式（`admin.period.clueMode`：`auto`/`clue`/`legacy`）**：不再把周期内会话原文塞进素材，只收集**确定性线索**——会话（末轮线索/轮次范围）、关键词（周期窗口内的创建/更新/查询/挂回 + 触发坐标 `会话@轮次:步`）、事件/无模型/补充区条目；模型只基于线索写「整理情况」并挑关键坐标。
- **预算与分批**：单批默认 `batchBudgetTokens=100000`（100k tokens），按新→旧排序，超出分批发，完成一批再下一批。`auto` 模式按总结模型上下文窗口判断：`≥ minWindowTokens`（默认 1,000,000 / 1M）才走线索批；不满足（如小模型）走旧素材分块方案，也可强制 `clue` / `legacy`。
- **详情记录（会话）**：周期文件正文尾部由插件确定性追加 `【详情记录（会话）】`（`会话id@轮次范围`）与 `【关键词溯源】`，并写 `detailRefs` / `sessionTurns` / `links.children` turn 引用。之后 `memory_query open=周期标题` 可只读打开周期总结，再 `openTurn="<会话id>@<轮次>:user|last"` 查回原会话找线索——插件不复制会话正文。
- **关键词指向会话**：`memory_add kind=keyword` 创建时自动记 `会话@轮次:步`（`sourceChain` + 关联 turn 引用）；`kind=update` 时也会把本轮坐标累积进去（去重）。正文建议附 `[短标题](会话id@轮次[:step])` 链接。
- **申请整理**：`memory_organize` 申请一次整理授权（设置开启「自动允许整理申请」或当前模型在会话压缩授权列表时直接通过；否则弹用户审批，仅本次允许）；通过后可在会话内 `memory cmd=period_run useSessionModel=true`。后台定时周期无需审批。

## 附：跨会话记忆（初版 / 低维护）

把会话里值得保留的内容沉淀成本地文档，四层结构：

```
当前活跃 → 周期 → 事件 → 原始对话
```

每一层都能溯源到 `会话@轮次[:stepN]`。

- **对话跟踪**：每轮结束把本轮压成记忆（可接本地模型；不配模型时退化为用户消息引用累积）。
- **周期总结**：定时把未总结的活跃 / 重要 / 事件收拢压缩，防止记忆越积越多。
- **关键词记忆**：写入前查同名 / 近似标题——同一实体更新，不同实体新建并关联。
- **用户画像**：全局「用户画像」与「用户要求」，跨会话、跨智能体共享，随首轮总览注入；对话页「用户画像」页签可直接查看和编辑。
- **记忆面板**：轮次总结 / 关键词 / 周期总结分栏，可点击溯源；事件与周期默认只读，防误改。

**初版说明（重要）**：这套跨会话记忆是**初版设计，且带实验性**——其中**关键词 / 事件记忆 / 记忆面板 / 会话轮次查询**等部分比较可用；**周期总结、自动整理、模型总结/消歧、自动归档**等依赖模型质量与新流程的部分**结果无法保证**，可能漏记、错并或空转，请当辅助手段，重要信息自行核对原会话。

**目前不重点维护**：功能可用，但总结质量与细节不保证；建议当辅助，不要当唯一记忆源。

## 版本适配

启动与 `memory cmd=status` 会自检依赖接口（`tools.register`、会话事件读取、compaction 引擎等），**不要求版本号精确命中**：必需项都在即可运行，缺可选项则对应功能降级。详见 [COMPAT.md](COMPAT.md)。

## 文档与工具

- 设置与使用说明：[SETTINGS.md](SETTINGS.md)
- 版本适配表：[COMPAT.md](COMPAT.md)

| 工具 | 用途 |
|---|---|
| `memory` | status / config / recent / history / track_run / period_run / update 等 |
| `memory_query` | sessions / openTurn / keyword / open / recent / enhance |
| `memory_add` | keyword / event / necessary / user_profile / update / edit / forget |
| `memory_turn_mark` | 压缩意图：fold / keep / precis |
| `memory_compress_commit` | 压缩预演 / 提交 |
| `memory_chat` | 外部平台（WorkBuddy / 千问办公）会话与记忆文档只读查询 |
| `memory_organize` | **实验性**：申请整理/周期总结授权（自动允许或用户审批） |

## 交流与协作

交流群：1073657377（使用）· 1090687976（开发）。欢迎提 issue、改代码。