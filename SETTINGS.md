# 设置与使用说明（运动记忆）

> 本文是 [README.md](README.md) 的配套文档：全部配置项、各功能工作原理、引用格式与工具详解。

设置界面入口：DSH 设置页 →「运动记忆」（记忆面板在对话页的「记忆」页签）。
> 所有改动自动保存：文本框/数字框**失焦即保存**，复选框/下拉**改动即保存**，右上角浮窗提示结果。

---

## 一、基础配置

| 配置 | 说明 | 默认 |
|---|---|---|
| **记忆根目录** | 所有记忆文件存放的文件夹路径。换路径 = 换一套记忆，历史记忆留在旧目录 | 自动生成 |
| **总结摘要字数（k token）** | works 记录链总量预算（k token，按语言 token 表换算：中文约 1.5 字/token）；超出后把最旧记录压缩为"指向+短摘要" | 2 |
| **提示词注入**（折叠） | 会话启动时自动加载记忆总览，让模型"带着记忆开工" | 开 |
| └ 启用提示词注入 | 开=注入；关=完全不注入，模型需要时自行 `memory_query`（省 token） | 开 |
| └ 最近会话线索条数 | 首轮总览「最近会话线索」条数（各智能体 works，每会话最后轮次线索，按更新时间取最近 n 条）；也是 memory_query 默认总览的事件条数 | 3 |
| └ 注入用户画像 | 全局用户级画像（记忆根/记忆累积/用户画像/用户画像.json）随首轮总览注入，跨会话跨智能体共享。**不设长度上限**，精简由维护侧保证；关=不注入（仍可 `memory_add` 或「用户画像」页签编辑） | 开 |
| └ 注入用户要求 | 同上（用户要求.json）：用户反复强调的通用要求 | 开 |
| **阅读与查询设置**（折叠） | 工具读取记忆时的行为 | — |
| └ 关联记忆展开（层数） | 阅读一条记忆时，按关联引用展开子记忆 n 层（0=不展开）。层数越多上下文越全也越费 token | 3 |
| └ 关联展开上限（字节） | 读取记忆时【关联展开】文本的字节上限（超出截断）；首轮总览注入不受此限 | 4096 |
| └ 查询/增量历史显示条数 | 阅读记忆时附带最近 n 条查询/更新记录（0=不附带），用于理解记忆演变 | 5/5 |
| └ 历史分页条数 | 查看全部历史时每页加载 n 条 | 20 |
| └ 读取截断字符（每侧） | 读长文本时只保留开头+结尾各 N 字符，中间省略 | 500 |
| └ 跨智能体查询 | 开=可查询其他智能体的记忆；关（默认）=只查本智能体 | 关 |
| **活跃索引（容量 / 扫描）**（折叠） | 当前活跃 refs 的容量与事件扫描窗口（配置键 `activeMaxRefs` / `eventScanMonths`；得分/衰减/归档已改用 `decay` 半衰期模型与 `archivePolicy`，用 `memory cmd=config patch` 设置） | — |
| └ 索引最大条数 | 当前活跃 refs 最多保留条数 | 50 |
| └ 事件扫描月份 | 事件区按年月目录定向扫描的窗口（新→旧，最近 N 个月） | 3 |
| **活跃变更通知** | 对话跟踪每轮总结后，向其他会话注入"记忆有更新"的通知（关掉后各会话不再收到跨会话变更提示） | 开 |
| **自动检查更新** | 启动后 8 秒 + 每 12 小时检查一次新版本（只检查不下载）；结果按「插件版本 ↔ 本机 DSH 版本」的配对口径给出 | 开 |
| **更新范围** | 只把「适配本机 DSH」的版本当作可更新目标：最新版适配别的 DSH 时不提示升级。`只认精确配对` / `精确配对 + 同接口世代` / `再放宽到同子版本族`；放宽依据 compat.json 的 `iface` | 精确配对 + 同接口世代 |
| **更新方式（两阶段）** | v0.5.0 起：点「下载更新」只把新版文件下到插件目录的暂存区 `.motion-memory-pending/`（逐个校验 sha256，**不动正在运行的插件**）；**重启 DSH** 后插件启动自检激活（旧文件备份到 `.motion-memory-bak/`），再重启一次加载新代码。命令入口：`memory cmd=update action=download\|activate\|status`。由包管理器安装（目录在 `node_modules` 内）的插件不支持就地激活，请用 DSH 插件页 / `dsh plugin update` 升级 | — |

## 二、记忆管理员（全局模型参数）

管理员是所有自动总结（对话跟踪 / 周期 / 强化）的**默认模型**。**管理员模型留空 = 管理员功能全部关闭**。

| 配置 | 说明 | 默认 |
|---|---|---|
| **管理员模型** | 指定 provider/model 后自动启用管理员功能。**建议用本地模型**（LM Studio / Ollama 等），模型越稳越好 | 空（关闭） |
| **上下文 token 上限** | 管理员模型的最大上下文长度（k token）。**要和模型实际支持的长度匹配**，设大了模型会溢出报错 | 128k |
| **总结占用百分比** | 总结内容最多占上下文的百分比（总结预算 ≈ 上下文 × 百分比）。内容超过预算会自动分块、逐块总结再合并 | 50% |
| **并发（段裁剪并行）** | 内容切块后同时发起多少个总结请求；0=串行（一块处理完再下一块），N=同时最多 N 块并行。**本地小模型建议 0** | 0 |
| **输出上限** | 管理员模型单次输出的最大长度（k token） | 1024k |
| **自定义 JSON** | 给模型调用附加参数（如 `{"temperature": 0.3}`、`{"enable_thinking": false}`），可控制采样/思考开关 | 无 |
| **token 估算语言表**（折叠） | 估算 token 用量用的每字(词)值：中文按字、英文按词、日/韩按字、其他按字符 | 1.5 / 1 / 1.5 / 1.5 / 1 |

> 提示：`上下文 × 百分比 − 输出上限` 需 ≥ 一定余量，否则总结预算会非常小；设百分比/输出时留意。

## 三、对话跟踪（轮次自动总结）★ 核心功能

每个会话每轮对话结束时，自动把本轮内容压成一条记忆（含经验教训），累积进该会话的聚合文件。

| 配置 | 说明 | 默认 |
|---|---|---|
| **启用对话跟踪** | 主开关 | 关 |
| **模型配置** | 独立模型（留空继承管理员）；选「**无模型**」则不调模型，只把用户消息以引用形式累积到"无模型记忆整理"区，可经周期总结转正 | 继承 |
| **触发间隔** | 0=每轮总结；N=每 N 轮总结一次。**首次总结时把间隔记录到该会话的记忆文件里（trackMeta）**，之后该会话按自己的记录判断；改配置后换回继续对话，会新增一条记录，跨重启不丢 | 0 |
| **精确到步骤** | 勾=溯源精确到 `会话@轮次:stepN`（高精度，适合强模型）；不勾=整轮指向 `会话@轮次`（一般模型即可） | 关 |
| **节约控制** | 读取轮次内容时的裁剪方式，省 token：`不看工具使用和输出` = 只留用户+assistant 文本；`只保留用户消息+末尾 k` = 最省（用户消息 + 末尾 k token） | 都关 |
| └ 截断保留量 | 「只保留末尾 k」的 k 值 | 2k |

工作原理：
- 同一会话的多轮总结**累积进一个聚合文件**（`记忆累积/年/月/session-<id>.json` 的 `turns[]`）；
- 每会话独立记录 `trackMeta`（起始轮次 + 触发间隔），换配置 / 换回继续对话都能正确识别轮次间隔；
- **程序保证每个会话的 works 工作段存在**：新会话首次总结前程序自动建空白段（不依赖模型输出 prepend），模型只负责更新编写内容；总结失败/无内容时空白段保留，总览注入会提醒待总结；
- 空白段 + 无模型整理区有该会话内容时，对话跟踪读取无模型内容推断总结，成功后填充工作段并移除无模型文件；
- 总结时模型维护本会话的 works 段（增量/整合/覆盖，超字数预算自动转"指向+短摘要"），被覆盖的旧内容进历史；works 段被压缩/周期下沉删除前**归档到 补充/YYYY/MM/<sid>.json**（按年月分散，同名文件 entries 按天合并，含查询记录）；
- 历史记录按 **agent + 会话 + 天** 合并（times 内部记准确时间，delta 留当天最终版）；查询计分按天去重（同一天重复阅读只计一次）；
- **未跟踪的会话**：轮次页仍按"1 到当前轮次"显示空白区间，可手动「补充」创建事件记忆。

## 四、强化记忆搜索

| 配置 | 说明 | 默认 |
|---|---|---|
| **启用强化记忆搜索** | 手动调用 `memory_enhance` 时生效，帮 agent 做更广的检索，避免只按字面词漏掉相关内容 | 关 |
| **模型配置** | 独立模型（留空继承管理员） | 继承 |
| **查阅深度** | 展开命中记忆的关联层数（越深上下文越全，也越费 token） | 3 |

工作原理：模型读取「真实命中记忆 + 引用记忆展开 + 对话上下文」后，输出扩展检索词和相关记忆；扩展词二次召回，相关项逐条做真实性校验，模型编造的直接忽略。

## 五、周期总结记忆 ★ 核心功能

定时把"**未周期总结过的**当前活跃 + 重要 + 事件记忆"批量收拢，压缩成一份周期摘要，防止记忆越积越多。

| 配置 | 说明 | 默认 |
|---|---|---|
| **启用周期总结** | 主开关 | 关 |
| **模型配置** | 独立模型（留空继承管理员） | 继承 |
| **周期定时** | 间隔天数 + 小时，距上次周期总结达到即自动触发（后台每分钟检查一次） | 1 日 |
| **最近素材跳过天数** | 最近 N 天的事件素材不参与周期总结（默认 14，最小 7）——近期记忆保持"热"状态不被过早压缩；会话工作段仅被 N 天前的周期总结下沉 | 14 |
| **周期影响度** | 按影响度（查询次数权重 + 时间衰减，30 天线性 100%→20%）排序取前 N% 或前 N 个 | 100% |
| **总结方案** | 决定素材范围（见下） | 方案1 |
| **方案3 运行参数** | 「跳过工具输出」「只保留末尾 k token」（+ k 值）：读取**未总结轮次**原文时的节约参数，**持久生效**（不只是本次） | 都关 |
| **自动允许整理申请**（v13 实验性） | 开=模型调用 `memory_organize` / 会话内 `period_run` 时不再弹用户审批；关=未授权模型发起时弹一次（allowed-once）。主动/自动一致；后台定时无需审批 | 关 |
| **整理模式**（v13 实验性） | `auto`=总结模型窗口 ≥ 门槛才走线索批；`clue`=强制线索批；`legacy`=旧会话原文素材 | auto |
| **单批线索预算**（v13 实验性） | 线索模式单批 tokens 上限，超出按新→旧分批发，完成一批再下一批 | 100000 |
| **模型窗口门槛**（v13 实验性） | auto 模式判断阈值；≥该值（1M）走线索批，否则旧方案（如小模型） | 1000000 |

三种方案：
- **方案1（省 token）**：仅收拢事件记忆（+无模型整理区 + **补充区关键词**——被遗忘/移补充到补充区的关键词也纳入素材，防止遗忘导致信息彻底丢失），适合记忆量小、求快的场景；
- **方案2（推荐）**：事件 + 每个会话的**首轮 + 尾轮**，兼顾事件与对话脉络；
- **方案3（最准最贵）**：**全部轮次**都纳入——**对话跟踪已总结的轮次直接合并其总结内容**，**未总结的轮次读取原文**（按方案3运行参数节约）触发总结。适合对会话完整性要求高的场景。

产物：一份周期记忆文件（`记忆累积/周期记忆/年/月/`），记录被覆盖的事件/关键词溯源；被覆盖的素材打上"已周期总结"标记，后续周期不再重复处理。

**B 下沉 + 会话复活复原**：
- 周期总结完成后，被覆盖会话的 works 工作段**先归档到 补充/YYYY/MM/<sid>.json，再移除**（只保留周期指向段）——避免工作段无限膨胀；
- 旧会话重新激活时，对话跟踪在"建空白段前"先尝试**复原**：从补充区同名文件取最近历史 → 写回 works（refs 带 period-restore 标记，history 记一条"复原"），复原成功则不建空段；
- 定位依据是周期文件 `range`/`sessionTurns` 事实 + 进程内 `sid→周期文件` 高缓存（周期完成时登记，不按配置天数计算），复杂度 O(1)。

## 六、记忆污染隔离

| 配置 | 说明 |
|---|---|
| 回溯到（年月日时间） | 指定一个过去时间点，触发隔离：把该时间之后被改动过的记忆快照到隔离文件夹 |
| 回滚 / 解除 | 回滚 = 恢复该时间点的内容；解除 = 保留隔离文件夹但解除通知（防止模型写入错误内容污染长期记忆的最后防线） |

---

## 七、引用转跳（记忆内容可点击溯源）

记忆正文中支持以下链接写法，页面点击即可转跳 / 读取对应记忆：

| 指向 | 写法 | 点击行为 |
|---|---|---|
| 会话轮次 | `[文字](会话id@轮次)` 或 `[文字](turn:会话id@轮次)` | 弹窗读该轮次内容 |
| 轮次步骤 | `[文字](会话id@轮次:stepN)` | 弹窗读该步内容 |
| 关键词/多词 | `[文字](记忆累积/重要/标题.json)` | 跳关键词页 |
| 补充记忆 | `[文字](记忆累积/补充/YYYY/MM/标题.json)` | 跳关键词页（归档） |
| 周期总结 | `[文字](记忆累积/周期记忆/YYYY/MM/...json)` | 跳周期页 |
| 事件记忆 | `[文字](记忆累积/YYYY/MM/DD_...json)` | 弹窗读该事件 |

弹窗内容同样支持内部引用：点击进入下一层，`← 返回` 逐级回退（引用翻页）。模型生成 / 创建记忆时按此格式输出引用，页面即获得"生成即引用、点击即溯源"的体验。

## 八、记忆页使用要点

- **会话记忆**：列表显示会话短标题（来自会话日志）+ 摘要副标题 + 完整会话 id（可复制）；支持按 标题/会话id/摘要 搜索。**默认不设时间窗、直接加载全部未归档**（时间条保留，需要收窄时手动选起止日期；"含归档"开关才会扫补充区）。
- **轮次总结**：固定只看**当前会话**（由会话视图传入；从会话记忆页点进某会话时聚焦该会话），每条轮次可「修改」「原文」（弹窗读原始对话记录）、重新总结（当前活跃 / 当时活跃双模式）；未总结的空白轮次按"轮次 1 ~ 当前轮次"逐段列出，可「补充」。
- **活跃记忆**：自定义设定 / 关键词 / 会话工作段 / **历史记录** 分块管理。**自定义设定**=本智能体必要记忆（agent.md 语义，手动维护、对话跟踪不覆盖）。**关键词区每个词是独立词条**：点击词条跳转对应记忆、`×` 直接移除（可随时再加回）；`+ 增加` 弹窗从关键词库挑选（时间范围 / 含归档 / 多智能体筛选与关键词页一致；点词条展开内容，`-`/`+` 选择并自动置顶，滚动位置保持），确认后去重合并进当前活跃。**历史记录区**：按设置条数显示、加载更早直到创建位置、分类过滤（默认只显示"增量更新+遗忘更新"）。
- **关键词**：顶部**智能体筛选**行默认只显示当前会话智能体的关键词（跟随当前窗口会话变化），点 `×` 移除某智能体、空白=显示全部、`+` 弹窗多选；每个词条显示归属智能体（预设显示名）与得分；新增 / 修改 / 删除（归档到补充区）；写入时自动查重分流（同名返回内容，近似候选提示，消歧自动关联）；内容区点击展开/折叠全文。
- **周期总结**：内容可编辑，「重新总结」可选「当前活跃」或「当时活跃」双模式，「升级方案」换素材范围重跑。

### 首轮总览注入（提示词注入）

会话首轮自动注入 `<system-reminder>运动记忆·会话总览</system-reminder>`，分三块（v10 整理）：

**① 【记忆状态】**
- **必要记忆**：本智能体活跃文件的「自定义设定」（agent.md 语义，手动维护、对话跟踪不覆盖）；为空不显示；
- **用户画像 / 用户要求**：全局用户级文件（跨智能体共享），按注入开关显示；
- **活跃关键词**：本智能体活跃 refs 派生的关键词指针（不设数量上限）；
- **归档关键词**：只报「有 / 无」（有则附 `memory(cmd=recall_past)` 入口），避免活跃关键词为空时模型不去翻归档区；
- **最近会话线索**：各智能体活跃文件 works 的最近 n 条（每会话仅最后轮次信息，条数用「最近会话线索条数」配置），一条一行 `- [sid8] 标题 · 文本`；标题直接从 DSH 会话日志 `session/title` 读取（进程内缓存 10 分钟，只对最近 n 条取），读不到时回退 works.title，再没有则省略标题。
- **隔离通知**（仅发生隔离事件时）。

**② 【使用约定】**：「场景 → 调用」短句（继续旧工作/关键词指针/写入/更新/长期要求/事件/遗忘/挂回/程序自动维护），只写场景与工具名，参数细节留给工具描述，不重复。

**③ 上下文管理**：按当前模型是否在压缩授权列表，给授权/未授权两种写法之一；压缩后重注时末尾附一次性压缩说明。

> 已删除：对话跟踪状态分支（未开启/已开启两句）、⚠ 待总结提醒（空白工作段，程序已不再预建空段）。

> 重要记忆标题列表不再注入（v6）：本体用 `memory_query` 按需查询；模型看到活跃关键词指针后，判断与当前聊天相关时用 `memory_query open`（带关联展开，默认 3 层）主动挂载详情。

## 九、工具详解

### memory（综合入口）

`status`（状态）· `config`（配置读写）· `notify`（变更通知开关）· `recent`（最近活动）· `history`（历史记录）· `recall_past`（往时回忆）· `restore`（捡回补充记忆）· `track_run`（对话跟踪手动）· `period_run` / `period_status`（周期总结）· `enhance`（查询强化）· `admin_view` / `admin_summarize`（记忆管理员）· `isolation` / `isolation_restore` / `isolation_clear`（隔离）

### memory_query（查询/回忆）

`keyword`（匹配记忆标题列表）· `open`（阅读指定标题：关联展开 + 历史记录）· `openTurn`（读会话轮次，`@轮次` = 当前会话 / `会话id@轮次[:stepN]`；会话段可写 `parent` / `^` / `root` 查上级；默认视图为「用户 + 末尾步 + 本轮概况」；只给会话 id 或 `@` 时列最近轮次）· `sessions`（最近会话：按智能体分组、日志时间倒序，`days` / `agent` / `page` / `limit`）· `recent`（最近事件）· `enhance`（深度增强：基础结果 + 关联展开 + 上下文整合，调模型）

**`openTurn` 的 `keys` 参数**（可选，逗号分隔，可叠加）：

| key | 作用 |
|---|---|
| `stats` / `概况` | 在原文视图里也追加【本轮概况】（默认视图已自带） |
| `only` / `只看概况` | 只要概况，不读原文（最省 token） |
| `steps` / `步时间` | 追加每步的开始时间 |
| `detail` / `明细` | 展开原生与未认领工具的**指令**（文件+行范围 / 搜索词 / 命令），不读结果 |
| `all` / `全部` | 所有已注册插件的解读 + 明细 |
| 插件自定义（如 `ci.symbols`） | 由插件自己重新归纳本轮，返回一段结论 |

**概况段**按归属四分：插件注册（插件解读）、MCP（跨进程，需伴生插件代注册）、原生（本插件直接解析）、未认领（无人适配，只报次数与指令）。原文视图（`:user` / `:full` / `:stepN` / `:stepN-M`）**不附**概况——此时模型已定位到精确内容。

### memory_add（写入）

- `kind=keyword`（默认）：创建关键词记忆；**同名返回已有内容，近似标题列出候选**（同一实体 → `kind=update` 更新；不同实体 → 用更具体标题新建并自动关联）；**默认自动挂载到当前活跃 keywords 成为指针**；同步维护活跃 keywords（对照近期会话工作，移除无关旧词，数量不设上限）
- `kind=necessary`：写入**本智能体**必要记忆（agent.md 语义：写入当前活跃「自定义设定」，随总览注入；`clear=true` 清空）
- `kind=event`：创建事件记忆（直接写入；带会话@轮次自动并入该会话聚合文件）
- `kind=update`：更新已有关键词记忆（diff + **mergeDated 默认自动合并日期变体** + forgetIndexes 遗忘历史）
- `kind=edit`：**用户明确确认后**修改任意记忆文件（含事件/周期等只读文件，必须 `force=true`）
- `kind=forget`：主动遗忘移入补充区（可 `restore` 捡回）
- `kind=reattach`：模型通过上下文判断后挂回/晋升——补充区记忆与会话工作强相关时挂回当前活跃（或 `promote=true` 移动回重要），触发强度提升（reattach 历史事件；系数 decay.reattachBoost；需在设置页开启「挂回/晋升记录强度事件」activeUsageScore.enabled，关=只挂载不计分）

规则：重要内容先落关键词，当前活跃里再指向它；更新活跃时同步整理 keywords 块（移除过时/重复，保持与近期工作相关）；引用必须真实溯源，禁止编造。

### memory_turn_mark（压缩意图标记）

只记录意图、**不触发压缩**；真正的压缩由 `memory_compress_commit`、`/mmcompact` 手动执行，或由 **DSH 自己的占用率自动压缩**发起（那一次也会走本插件的轮次方案，见第十节的说明）。

| 参数 | 说明 |
|---|---|
| `op` | `fold` 折成一行（已废弃的试错、被推翻的方案，`reason` 必填且 ≥10 字）· `keep` 全文保留（原始设计、需求原文）· `precis` 重述用户发言以省预算（长日志、大段粘贴、报错堆栈；文件路径与全大写报错码必须保留） |
| `turns` | `38` / `38,41` / `38-42` / `38,41-43`；子轮次写 `12.2`；子代理写 `S3` / `sub:S3` / `S1,S3` |
| `reason` | 标记理由，写入压缩产物供复审 |

优先级 `keep > precis > fold`；同一轮多次标记，后写覆盖先写。轮次编号来自每轮开头注入的「运动记忆·轮次 #N」。

### memory_compress_commit（会话压缩）

| 参数 | 说明 |
|---|---|
| `dryRun` | **默认 `true`**：只算计划并逐条对账，返回轮次分配、体积、标记统计与 5 条校验，不写表层 |
| `model` | `true` 时压缩前先让模型对较早轮次给出 fold/keep/precis 取舍（`allowModelCompress` 打开时自动做，不必传）；失败回退自动分配，不阻断压缩 |
| `mode` | 本次临时方案：`dynamic` / `trunc-dynamic` / `trunc` |
| `budget` | 本次临时预算（token），不改配置 |

真写入（`dryRun=false`）需 `compress.enabled=true` 且 `compress.backend=digest`、5 条校验全过；`writePath` 会回报实际走的路径（轮次内 open turn → `compactRegion`，命令入口 → `compactNow`）。

### memory_noop

无更新占位：本次总结/整理判定无有效记忆更新时触发，不写任何记忆文件。

## 十、会话压缩（同会话上下文）

设置页「会话压缩」写的就是配置里的 `compress` 段。

> **默认 `backend=native`（走 DSH 自带摘要）；要让本插件的轮次方案生效，必须把后端切到 `digest`。**

> **占用率自动压缩是谁做的**：DSH 在**每一步之前**用 `tokenMeter` 量一次会话占用，达到模型窗口的 `thresholdRatio`（`dsh-super-code` 的 budgets，默认 `0.8`，保留尾部 `retainRatio` 默认 `0.16`）就调压缩引擎的 `compactRegion`。本插件接管了引擎的 `compactRegion` / `compactIfNeeded` / `summarize`（**0.3.0 起每个 preset 各有一个隔离的 compaction 实例，插件会找出全部实例逐个接管，并在每个 pre-step 节流补装新挂载 preset 的实例**），所以 `backend=digest` 时**那次自动压缩的产物就是本插件的轮次摘录**，不需要额外开关；配置里的 `autoTrigger` 只是同值预留项，当前不参与判断（要改比例请调 DSH 侧的 `thresholdRatio`）。

| 配置项 | 默认 | 说明 |
|---|---|---|
| 主开关 `enabled` | 开 | 关掉则完全不接管压缩 |
| 后端 `backend` | `native` | `digest` = 本插件的轮次摘录方案；`native` = DSH 原生摘要 |
| 自动触发 `autoTrigger` | `0.8` | **预留项，当前不参与判断**：占用率触发由 DSH 在每一步前按 `tokenMeter` 与 `thresholdRatio`（默认同为 0.8）执行；本项只被保存和显示，改它不会改变触发时机 |
| 手动命令 `manualCommand` | 开 | 是否允许 `/mmcompact` 手动压一次（模型调 `memory_compress_commit` 不受它限制） |
| 预算 `budget` | `15000` | 压缩产物的 token 预算 |
| 提示预算 `hintTokens` | `1200` | 产物里保留提示性内容的额度 |
| 方案 `mode` | `dynamic` | `dynamic` 按轮次分配 / `trunc-dynamic` 先截断再分配 / `trunc` 只留末尾 |
| 尾部保留 `retainTokens` | `0` | 强制保留的末尾原始 token（0 = 交给方案） |
| 全文上限 `fullCap` | `5` | 最多允许几轮保留全文 |
| 窗口 `window` | `0` | 只压缩最近 N 轮（0 = 全部） |
| 轮次标记 `turnMarks` | 开 | 产物里写「■ 轮次 a-b」索引，供 `openTurn` 回读定位 |
| 标记时间 `turnMarksTime` | 关 | 轮次标记里是否附时间 |
| 到上限 `onLimit` | `ask` | 达到预算时的策略：询问 / 丢弃 / 换截断方案 |
| 子代理 `includeSubagents` | 开 | 是否把子代理会话纳入压缩池 |
| 子代理额度 `subagentTokens` / `subPoolTokens` | `150` / `1500` | 单条子代理注入额度 / 子代理池总额度 |
| 跳过已完成 `subagentSkipDone` | 关 | 已完成任务的子代理不再进入 |
| 允许模型预选 `allowModelCompress` | 关 | 打开后每次压缩前自动让模型做一次取舍（多一次模型调用） |

**与跨会话记忆的分工**：压缩只处理"当前会话的上下文窗口"，不写记忆文件、不进 `sourceChain`；想让某轮内容长期留下，仍然走对话跟踪 / 周期总结（第一章那套）。

## 十一、更新链路（npm 优先，GitHub 兜底）

检查更新按 **npm 官方 → npm 国内镜像 → GitHub raw** 顺序尝试（各 8 秒超时，命中即停）；三个都不通就报「检查更新失败：联网不可用」并停止，后续请求一个不发。

| 步骤 | 松目录 / git 副本 | node_modules 副本（插件页装的） |
|---|---|---|
| 检查 | 三源取版本号，来源写进结果（`来源 npm` / `npm 镜像` / `GitHub`） | 同左 |
| 下载 | 先拉 npm 包（`dist.tarball`，≈370KB）→ 内置解压 → 包内 `MANIFEST.json` 逐文件 sha256 → 包内 `compat.json` 过范围门；npm 不可用才降级 GitHub 清单 | 不下载：按钮变「交给 DSH 更新」 |
| 执行 | 写 `.motion-memory-pending/`，重启 DSH 后自检激活 | `pluginManager.installBundle(<包名>)` → pnpm add（写 lock、失败回滚），重启生效 |
| 失败 | 两个源都失败 → 报错，零写入 | pnpm 报错原样回报（含 `pendingBuilds` 待放行清单） |

命令入口：`memory cmd=update action=manager` 等同于设置页的「交给 DSH 更新」；`action=download` 走自己的下载路径。

`updatePolicy` 门在两处生效：GitHub 源在**检查阶段**用远端 `compat.json` 判定；npm 源在**下载阶段**用包内 `compat.json` 判定。npm 源连适配表都拿不到时标注「未复核适配表」，仅按版本号提示。

> 自 **v0.6.1** 起 npm 包内随包携带 `MANIFEST.json`（`files` 字段已列入）—— 「只有 npm 可达」的环境也能拿到带逐文件哈希校验的更新；若某次打包漏了它，代码会自动降级到 GitHub 清单，不会卡死。

**本机 DSH 版本从哪来**（决定「可更新至」算不算得出来）：`DSH_VERSION` 环境变量 → 插件目录逐级上溯的 `node_modules/@deepseek-ai/dsh` → 源码树根 `package.json` → 桌面版 `app.asar` → `<home>/dsh-runtimes/*/runtime.json` 的 `desktopVersion` → `<home>/profiles/<profile>/node_modules` → `<home>/profiles/node_modules`。

最后两级是旧安装形态的兜底，其中 `<home>/profiles/node_modules` 是多个 profile 共用的老树，版本可能极旧（本机实测残留 0.1.2-alpha.1，而桌面实为 0.2.1-rc.5）—— 上溯时**主动跳过**它，改由 `runtime.json` 判定，否则适配门会一直显示「不在适配表」、更新目标算不出来。自 v0.6.2 起生效。

## 十二、记忆强度与衰减归档（v7）

跨会话记忆（重要关键词池）改用「稳定度 S（半衰期，天）+ 保持率 R」模型：`R = 0.5^(闲置天数 / S)`。配置在 `decay` / `archivePolicy` 两个对象，用 `memory cmd=config patch` 设置（设置页暂无逐项 UI；旧 `indexScore` 已移除，其中 maxRefs / scanMonths 迁到顶层 `activeMaxRefs` / `eventScanMonths`，旧配置仍回退读取）。

| 配置 | 默认 | 说明 |
|---|---|---|
| `decay.s0` / `decay.sMax` | 7 / 180 | 默认初始半衰期 / 上限（天） |
| `decay.s0ByKind` | keyword 14 · event 7 · period 7 · works 5 · no-model 3 | 按 kind 的初始半衰期 |
| `decay.alpha` | 0.3 | 提取增益：每次打开 `S ← S·(1 + alpha·ln(1+Δ天))`（间隔重复，封顶 sMax） |
| `decay.beta` | 2 | 扩充系数：extend `S += min(14, beta·ln(1+净增字符))`；refine 减半 |
| `decay.correctPenalty` | 0 | correct 扣减（天）；默认 0 不加分 |
| `decay.restoreFloor/restoreBoost/reattachBoost/cooldownDays` | 14 / 1.2 / 1.1 / 7 | 拉回加成与冷却窗 |
| `archivePolicy.enabled` | true | 关 = 不做容量归档 |
| `archivePolicy.maxItems` | 200 | 重要池容量上限（条，pinned/protected 也计入容量） |
| `archivePolicy.idleDays` | 30 | 闲置下限（自最后有效活动起算，不含曝光） |
| `archivePolicy.keepRatio` | 0.25 | 保持率 R 低于此值才可归档 |
| `archivePolicy.batchMax` | 20 | 单次最多归档条数 |

归档行为：池内条数超过 `maxItems` 时，按 `R` 升序（同 R 更旧优先）挑出满足 `闲置 ≥ idleDays 且 R < keepRatio` 的条目，最多 `batchMax` 条移入 `补充/`，写 `location: archive` 与 history（含 S/R/闲置天数）。对象带 `lock: 'pinned'`（永不淘汰）或 `lock: 'protected'`（不参与容量归档）时跳过。

`updateKind`：`kind=update` 的 history 现在记录更新语义类型（`extend / refine / correct / merge / reinforce / trim / link / unknown`）。模型可用 `memory_add(kind='update', updateType='correct')` 显式指定；不传则程序按前后内容自动判定（append/前缀→extend，有增有删→refine，净减→trim，净 0 替换→correct，内容未变→reinforce，合并变体→merge）。

曝光观测：`memory_query(keyword=...)` 命中的前 10 条会写 `lastSeenAt` / `exposureCount`（按天去重），**不参与**强度评分与闲置判定。


## 十三、会话工作线索与压缩记录（v8/v9）

- **会话工作（works）**：每会话只保留一条「最后轮次线索」，按 sid 覆盖；不再做多轮整合，也不再由模型用 op 维护。
  - 对话跟踪总结成功时，`track.mjs` 取 `res.content` 首条非空行（≤160 字）+ `sid@turn` 来源链接写入 works。
  - 无记忆插件工具使用的轮次（turn/end 事件流未见到 `memory / memory_query / memory_add / memory_turn_mark / memory_compress_commit` 调用），由 `fillTurnClue` 从会话记忆文件聚合生成一行线索写入 works。
- **线索生成顺序**（`fillTurnClue`）：
  1. 读会话记忆文件 `记忆累积/YYYY/MM/<sid>.json`：按时间直拼路径（当月 → works 更新月 → 上月），拿 `turns[]` 与 `compressions[]`；
  2. 若有压缩记录 → 前缀提醒 `压缩N次(至#M)`；正文取 `turns[]` 最新一条的首句（来源链接指向该总结轮次）；
  3. 无 `turns[]` → 关键词溯源条件：`sourceChain / links.children` 含 `sid@` 的关键词标题作为「主题：…」线索；
  4. 再无 → 轮次查询 `last` 视图（用户 + 末步）兜底（仅在无总结/无关键词时读会话日志）；
  5. 若该会话本轮已有线索（文本含 `sid@turn`）则不覆盖。
- **压缩记录**：`memory_compress_commit` 成功（tool 与 `/mmcompact` 共用）时，`recordSessionCompression` 把最小定位信息写入会话记忆文件：`compressions[]` 追加 `{ n, at, turnFrom, turnTo }`（保留最近 50 条），并更新 `compressCount`、`lastCompressTurn`、`history`。不存压缩正文（正文靠 `memory_query(openTurn="sid@turn[:step]")` 回看，避免占用上下文预算）。`.cache/压缩记录` 原审计账本继续写入供记忆页/设置页调阅。
- 会话记忆文件尚无（未开跟踪/从未总结）时，写压缩记录会建最小聚合文件（`turns: []`，`hasTrackSummary` 仍判未总结）。


## 十四、外部会话与记忆文档（v11）：memory_chat

新增 `memory_chat` 工具（`memory_query(openTurn="wb:…"/"qw:…")` 同套路由）：只读访问 WorkBuddy（wb）与千问办公（qw）的会话记录与两平台记忆文档，不建索引、不改平台库、不进首轮注入。

### 配置（`chat`，可用 `memory cmd=config patch` 覆盖；子字段按字段合并，不会覆盖其他平台/文档路径）

| 字段 | 默认 | 说明 |
|---|---|---|
| `chat.wb.root` | `~/.workbuddy` | WorkBuddy 根（`workbuddy.db` + `projects/<slug>/*.jsonl`） |
| `chat.qw.root` | `%APPDATA%/QwenWorkCN` | 千问办公 desktop 根（`data/agents.db`） |
| `chat.qw.profile` | `~/.qwenworkcn` | 千问办公 profile（`awareness/main/`、`.harness/flash-cli/qwenwork/qwenwork.db`） |
| `chat.wbMemory.paths` | `[]` | 追加的 WB 文档文件/目录 |
| `chat.qwMemory.paths` | `[]` | 追加的 QW 文档文件/目录 |

### 会话 ref（与 ci chat 同形，视图对齐 openTurn）

`wb:<会话id>@轮次:视图` / `qw:<会话id>@轮次:视图`（`dsh:<id>@…` 前缀等价于不带前缀；会话 id 可写前缀）。
- 视图：`last`（缺省）/ `user` / `full` / `tailN` / `stepN[-M]`
- 多轮 `wb:<id>@1,3,5-8:last`；多会话 `wb:<id1>@3:last; qw:<id2>@last`；`@last` = 最后一轮；只给 `wb:<id>`（无 `@`）= 最近 30 轮只看用户（倒序输出，新→旧）
- 输出复用 turn-digest 的 `formatTurnSpec`：`轮次 3 [18:49:15 → 18:49:39]｜用户：…` / `末步 1：…`
- 平台数据：WB = `workbuddy.db`（sessions 元数据）+ `projects/<slug>/<id>.jsonl`（message/ai-title 事件）；QW = `agents.db`（chats/messages 列表与回退）+ `qwenwork.db`（engine 步级，按 cwd==directory 匹配同目录全部顶层 session（按 time_created 升序合并、轮次统一重编号；单轮用满上下文时 QW 会另起顶层 session 接着聊，只取最新会丢旧轮次），user 文本用 desktop 投影 `searchable_text` 按 ±60s 校正）
- 设置页「外部平台路径」：显示 WB 根目录 / QW 根目录 / QW profile 的生效路径与存在性（workbuddy.db、projects/、data/agents.db、engine qwenwork.db），可手动覆盖 `chat.wb.root` / `chat.qw.root` / `chat.qw.profile`（留空=自动发现）并一键「打开文件夹」。


### 记忆文档 ref（两平台分开）

- `wb_memory:<文档>@<节号或标题片段>`：`~/.workbuddy/{MEMORY.md,SOUL.md,IDENTITY.md,USER.md,BOOTSTRAP.md}`、`memory/*.md`、`personal/MEMORY.md`（`user-*-personal/MEMORY.md`）、`ws/*.md`（当前会话工作区 `.workbuddy/memory/`）；按 `##` 分节。
- `qw_memory:<文档>@<节号>`：`~/.qwenworkcn/awareness/main/{MEMORY.md,USER.md,AGENTS.md}`（`§` 分节）与 `memory/YYYY-MM-DD.md`（按 `<!-- memory-chat:<chatId> -->` … `<!-- /memory-chat:<chatId> -->` 切块，块带 chatId + `## Session: 标题`）。
- 不给 `@` 列章节目录；正文输出形如 `【wb_memory MEMORY.md § 2/9 · 标题】`。

### op

- `list`（默认）：列会话（`app=wb|qw|all`、`days` 默认 7 / 0=全部、`limit`、`page`；`app=wb_memory|qw_memory` 时等价 `docs`）
- `read`：`ref=…`（上两节语法）
- `docs`：列记忆文档（文件、节数、大小、时间）
- `search`：`q=关键词` 搜两平台文档的节（返回节号、片段；QW memory-chat 块标 `chat=<chatId>`）
- `status`：各平台路径/可用性（sqlite 可用性、会话数、jsonl 数、engine 是否在）

> 降级：`node:sqlite` 不可用时 WB 列表走 `projects/*.jsonl` 扫描、QW 报不可用；WB/QW 记忆文档只读文件不依赖 sqlite。
> 只读：SQLite 用 `readOnly` 打开，不 checkpoint、不写平台库；不进入首轮注入（按需查询）。

## 十五、周期线索模式与整理申请（v13，实验性）

> ⚠ 实验性内容：整理/总结结果由模型生成，**无法保证准确性**。跨会话记忆体系为初版设计，其中关键词/事件/记忆面板/会话查询较可用，周期总结与自动整理请当辅助并自行核对原会话。

- **线索模式**（`admin.period.clueMode = auto|clue|legacy`，默认 auto）：
  - 输入只有确定性线索，不读会话原文：① 周期内会话（末轮线索来自 works + 轮次范围）② 关键词（周期窗口内 history 的 create/update/query/reattach/restore 与触发坐标 `会话@轮次:步`）③ 未总结事件/无模型/补充区条目；
  - 线索按**新→旧**排序，按 `batchBudgetTokens`（默认 100k）分批，顺序处理完一批再下一批（避免一次塞爆/触发上下文压缩）；
  - auto 模式按总结模型 `contextWindow ≥ minWindowTokens`（默认 1M）判定走线索批；不满足走旧素材分块（legacy），也可在设置页强制；
  - 产物正文尾部由插件确定性地追加 `【详情记录（会话）】`（`会话id@轮次范围`）与 `【关键词溯源】`；周期文件新增 `detailRefs / clueMode`，并写 `links.children` turn 引用；`memory_query open=周期标题` 只读打开，再用 `openTurn="会话id@轮次:user|last"` 查回原会话；
  - `memory_organize`（实验性）= 申请一次整理授权：设置「自动允许整理申请」开启、或当前模型已在 `compress.authorizedModels`（deepseek-account 隐式授权）/管理员 → 直接通过；否则 `approval.request`（仅 `allowed-once`）。通过后 10 分钟内同会话 `memory cmd=period_run useSessionModel=true` 免重复审批；
  - 关键词：`memory_add kind=keyword` 自动写 `会话@轮次:步`（sourceChain + 关联 turn）；`kind=update` 自动把本轮坐标累积进 `sourceChain / links.children`（去重）。
