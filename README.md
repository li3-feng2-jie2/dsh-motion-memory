# 运动记忆（Motion Memory）v0.6.6

> 适配 DSH **0.3.0-rc.2**（桌面版）——v0.6.6 修工具配对校验（压缩选区在孤儿 tool/result 上误判失败）；v0.6.5 修 `surfaceOp` 字段变更（`start/end` → `startSeq/endSeq`）；v0.6.4 起修复界面通道；同时兼容 0.2.x。
> DeepSeek Harness（DSH）插件。**两个主力功能**：同会话**上下文压缩**、**会话/轮次查询**。
> 跨会话记忆仍保留，但目前不重点维护——能用，细节不保证。

## 安装

组合包（bundle），`cordis.patch.yml` 已声明插件行；添加后**重启 DSH**：

| 输入形式 | 命令 |
|---|---|
| GitHub | `dsh plugin --profile <profile> add github:li3-feng2-jie2/dsh-motion-memory` |
| 本地目录 | `dsh plugin --profile <profile> add "D:\path\to\dsh-motion-memory"` |
| npm | `dsh plugin --profile <profile> add dsh-motion-memory` |

装好后：设置页多「运动记忆」「会话压缩」，对话页多「记忆」「用户画像」；模型侧出现 `memory` / `memory_query` / `memory_add` / `memory_turn_mark` / `memory_compress_commit` 五个工具。
升级：`dsh plugin --profile <profile> update dsh-motion-memory`。

## 一、上下文压缩（主力）

长会话一轮几十个工具调用，DSH 原生压缩按通用规则摘要，分不清“哪轮是试错、哪轮是需求原文”。本插件接管压缩的**计划层**：按轮次切分 → 按预算分配 → 交给 DSH 压缩引擎写入。

- **开启**：设置页 →「会话压缩」→ 后端切到 `digest`（默认 `native` 不走本插件）。
- **三种方案**（`compress.mode`）：`dynamic`（默认，按轮次预算分配全文/折一行/丢弃）、`trunc-dynamic`、`trunc`。
- **两步走**：`memory_turn_mark` 标 `fold`（折一行）/ `keep`（全文保留）/ `precis`（重述省预算，可跳过）→ `memory_compress_commit` 提交；**默认 `dryRun=true` 只预演**，`dryRun=false` 才写。
- **自动触发**：DSH 每步前量占用，达到 `thresholdRatio`（默认 0.8）调压缩引擎；`backend=digest` 时那次产物就是本插件的轮次摘录。
- **手动**：`/mmcompact`——留空直接压并写入，`plan` 只预演，`status` 看配置，数字＝本次临时预算。
- 产物保留「■ 轮次 a-b」索引，配合下面的查询定位。

## 二、会话查询（主力）

`memory_query` 先找会话、再看轮次；**纯结构读取，不调模型**，压缩关掉也能用。

- **会话清单**：`sessions=true`，按智能体分组、日志修改时间倒序；`days`（默认 7，`0`=全部）、`agent`、`page`、`limit`。头部给「可查范围」。
- **最近轮次**：`openTurn="会话id"` 或 `"@"`（当前会话）——24 小时内的优先、按轮次倒序、每页 30 轮（`turns` / `page` 翻页），轮次标「已压缩 a-b」；没有用户文本的轮次显示助手末步。
- **精确读取**：`openTurn="会话id@轮次:stepN|tailN|user|last"`，支持 `1,3,5-8` 多轮与 `;` 多会话。
- **血统**：`openTurn="parent"` / `"^"` 查上一级、`"root"` 查顶层（子代理回查派发它的会话）。
- **子代理只读**：`memory_add` / `memory_turn_mark` / `memory_compress_commit` 对子代理直接拒绝，结论回报给上级。

## 附：跨会话记忆（低维护）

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

## 交流与协作

交流群：1073657377（使用）· 1090687976（开发）。欢迎提 issue、改代码。