> 历史设计记录，旧接口不再维护。现行实现见 [Fold](../modules/fold/)，开发入口见[装配说明](native-handoff.md)。

# Threadfold · 折页｜通用 Agent Harness 总施工图

> 历史设计记录。旧主窗已移除，其中的桌面路径和命令不再适用。当前入口见[桌面开发说明](native-handoff.md)。

**设计稿 v1.0 · 2026-12-28**　[首页](../README.md) · [首版桌面施工图](blueprint.md) · [后端接口](backend-api.md) · [聊天合同](chat-contract.md)

**目标：一次工作可以持续很久，活跃上下文不必保存这期间发生的一切。一次执行可以彻底结束，角色、对话和获准保留的经验仍能延续。**

本图指导下一阶段内核施工，不是发布说明。v0.4 继续负责桌面迁移及 H/U/A 验收；v0.3 内核指南解释当前实现；这里给出面向未来的决定、迁移顺序和可证伪的验收条件。没有变更现行 IPC、历史格式、权限和默认行为。不能把下文的目标当成今天已开放的 API。

**读图路线**：先读 §2 的所有权和 §5 的消息排列；接 Pi 看 §3、§6、§10；实施与拆 PR 看 §7–9。工作树另有 `docs/agent-kernel.md`（v0.3 指南）及 `docs/agent-loop.html`（工程交互提案），两者在本图取证时尚未纳入 Git，本文可单独阅读。

## 1. 先确定不做什么

折页是通用宿主。写小说、日常陪伴、研究、编程走同一条执行路径。最小配置是一条用户消息；不装 VCP、不挂项目、不接记忆、不启用预设也能工作。关闭能力时不生成它的提示词、不取它的数据、不发它的请求。

- **一个 Pi 循环。** 不在 Pi 外再套自动续跑的模型循环。压缩不创建 Page、Run 或新用户轮，不自动改变目标。模型不是 Todo 清零器。
- **两个提示词编辑入口。** System 由用户创作；Runtime 按生命周期触发。全部工具说明归 VAbility，不叠一份通用工具提示词。用户原话是输入事实，不是供宿主重写的模板。
- **一份真实会话历史，多种临时投影。** 展示、模型请求与归档可以不同，不再维护一套可独立推进的 SDK 聊天史。不从最后一条 `role:user`、文本标签或时间戳猜用户边界。
- **执行权限由程序兑现。** 角色、手册、运行时预设、网页、记忆和模型生成的计划都不能发放权限。普通聊天不背负工程规章；工作方式由使用者决定。

### 当前起点与差距

核对基线：本地 HEAD `34e52e9` **加未提交工作树**，含 b1788 的工程示意。这里的“当前”不是对远端 main 的断言。安装包与锁文件中的 Pi Core / AI 均为 `1.12.0`，另显式依赖同版 pi-schema。使用底层 `runAgentLoop`，不引入 pi-coding-agent、常驻 Agent 历史或新 SDK。

| 现有入口 | 当前行为 | 本图要替换或补齐的部分 |
|---|---|---|
| Session（旧路径：`runtime/session.mjs`） / History（旧路径：`runtime/history.mjs`） | 单活动轮，先绑定再落盘；v1 保存原文、状态、成功终稿 | 保持裁决权；按需增加有身份的纠偏、留存与忘却，不复制消息史 |
| TopicModel（旧路径：`desktop/topic-model.mjs`） | 模型授权世代、可见 runId、可撤权的只读笔记和单一记忆来源 | 把能力、被动求值及出站资格分开；保留旧上下文隔离 |
| 角色文件（旧路径：`runtime/prompt/agent.mjs`） / 模板（旧路径：`runtime/prompt/template.mjs`） | 每轮读非空 system.md；变量、时钟、资源、记忆思维区；桌面未接满全部提供者 | 允许明确空白配置，区分读取失败；建立数据与指令来源边界 |
| Context（旧路径：`runtime/context.mjs`） / Agent（旧路径：`runtime/agent.mjs`） | `tail`、`optional` 追加到用户副本；首跳选历史；`convertToLlm` 原样返回 | 保留真实 U，改成一次取材、逐跳纯投影；不再拼第二遍 |
| RunTools（旧路径：`runtime/run-tools.mjs`） / Transport（旧路径：`runtime/chat-provider.mjs`） | 受信 readers 固定绑定，串行工具，原始续接字段按 ID 还原；出站检查 | 动态能力集合、可保留的 FC 子集、非工具续跳均需显式适配 |
| Meter（旧路径：`runtime/request-meter.mjs`） | 每跳 usage、完整消息公共前缀和首跳裁剪观测 | 补实际工具声明变更、折叠收益和峰值；不依据前缀猜账单 |

## 2. 一次回车，三个时间尺度

```text
Session ─────────────────────────────────────────────────────────→
  输入 U₁  → begin → Run 1                          → finish       输入 U₂
                    ┌───── Pi 同一次执行 ──────┐                      │
                    │ Turn 1      │ Turn 2     │                 新 Run
                    │ 请求 → 调用 → 结果 → 请求 → 候选回答 │
                    └──────────────────────────┘
  Context   选历史 + 取一次 M → 每跳投影 → 轮外只留下获准的派生项
  History   U₁ pending ───────────────────────→ U₁ + A₁ 或无终稿的终态
```

| 边界 | 谁掌握 | 能做什么、何时结束 |
|---|---|---|
| Session / 用户轮 | 折页主进程 | 接纳与去重、授权世代、提交与恢复。只有真实输入建立用户轮；一个话题最多一个活动 Run |
| Run / 流内 | 一次执行绑定和 Pi | 正常一次调用 `runAgentLoop`；可含多个 Turn。处理工具、纠偏、预算、停止和候选终稿；结束后释放所有短期状态 |
| Turn / Hop | Pi / 传输层 | Pi Turn 是一次助手响应及其工具结果；Hop 是一次实际模型请求。正常路径常为一对一，准备失败可能没有 POST；SSE chunk 不是一跳 |
| Message / Block | Pi / 协议适配器 | 消息是对象，工具调用是 assistant.content 内的块；一个响应可含多个调用，每个结果按 ID 配对。消息结束不是用户轮结束 |

**接纳**：继承 `requestId + revision` 合同。同 ID 同文返回原回执，异文冲突；忙时普通发送仍 `BUSY`，保留草稿。第一次异步等待前绑定模型、执行器及授权世代；`begin` 成功前不读取动态源、不调用模型或工具。ACK 不等终稿。离线输入不混入在线历史。

**执行**：模型提出动作，宿主检查后才派发。UI 只显示投影。中间文字即使看起来像终稿也只是草稿；继续推理时按代次替换，不能把两段候选回答连成最终正文。

**中途输入（目标合同）**：明确区分停止、收窄权限、本轮补充和下一项任务。前两者由宿主即时阻断，不能只排入 steering。补充绑定话题、runId、唯一输入 ID 和原文，宿主保留真实作者；同批结果配齐后再投递，不能夹进调用与结果之间。接纳与实际投递分别确认；已结束、改世代或被取消时退还未投递原文，不静默丢弃或自动顺延。普通新任务仍按 v1 等待另一次发送。需要重开可见的补充先评审历史兼容，不能偷拼进 U。

**结算**：`agent_end` 仅是 Pi 的信号。执行器仍检查信号、协议、非空终稿及结束原因，Session 决定 `completed / cancelled / failed`；重启遗留 pending 标 `interrupted`，不重发。`unsaved` 只重试原提交，不二次运行、召回、执行、计费或记墨。异常可能提前跳出循环，清理必须在宿主 `finally`，不能仅靠事件。

**轮间**：归档、派生摘要、记忆更新和下轮准备可以继续，上一轮 Loop 不常驻。获明确授权的长期任务以后可经正常准入创建独立 Run，继承总预算和停止条件；不得把一段系统反馈冒充用户输入。无独立触发合同就等待用户。工程待验与本轮回答成功可以同时成立。

```mermaid
flowchart LR
  U[用户原文] --> S[Session]
  S -->|begin / finish| H[(History)]
  S -->|一次 Run| P[Pi Loop]
  P -->|每跳| C[Context 投影]
  H -->|已授权的问答| C
  M[动态快照与折叠结果] --> C
  C --> W[受控模型出口]
  W -->|响应| P
  P -->|合法调用| T[VAbility 已装载的工具]
  T -->|配对结果| P
  P -->|候选终稿| S
```

图中的 History 箭头表示按授权读取的快照，不表示每跳重读磁盘。Runtime 是上述边界的可选事件订阅者，不另开循环。

## 3. Pi 1.12.0 接线依据

锁定版本原文：[agent-loop.ts](https://github.com/earendil-works/pi/blob/v1.12.0/packages/agent/src/agent-loop.ts) · [Agent 类型](https://github.com/earendil-works/pi/blob/v1.12.0/packages/agent/src/types.ts) · [transcript.ts](https://github.com/earendil-works/pi/blob/v1.12.0/packages/ai/src/utils/transcript.ts) · [Chat Completions](https://github.com/earendil-works/pi/blob/v1.12.0/packages/ai/src/api/openai-completions.ts)。本地复查 `node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js:48–62,90–209,224–249,265–273`、`types.d.ts:167–261` 和 `pi-ai/dist/utils/transcript.js`。升级依赖先重跑 §10，不把最新版文档当锁版事实。

```text
初始：declareToolChanges → agent_start → turn_start → initialMessages 事件
每跳：追加准备消息和插话（含工具差分） → prepareRequest
      → transformContext → convertToLlm → normalizeContext → Provider
      → assistant message_end → [工具准备 / 执行 / 结果配对]
      → finishTurn → turn_end
续跳：调度检查 → prepareNextTurn → turn_start → 下一跳
结束：agent_end → 折页验证 → Session 提交
```

- **两种消息序列**：`AgentMessage` 可扩展，`Message` 才是模型协议输入。`prompts` 数组中每个初始消息都有事件并进入 `newMessages`；两条 prompt 不等于两个 Turn。初次工具变化也能产生空正文的 system 事件，不能当作新增角色提示词。
- **三种修改效果**：`prepareNextTurn` 在已决定继续时替换下跳上下文或追加消息；`prepareRequest` 在首跳及每次出站前运行，返回的 context 会延续到后续请求；`transformContext` 返回新数组才适合瞬态投影，勿原地改共享消息、块或工具声明。`convertToLlm` 只翻译与过滤，不做检索。
- **不可把回调当异常闸门**：转换回调及队列读取按类型契约不抛错。可选资料不可用可省略；必须中止时在 Run 内锁定失败、取消派发、返回安全值，并在受控传输口拒发。必须输入缺失绝不能回退成未过滤消息。
- **续跳只有一个调度者**：`finishTurn` 在每个 Turn 的 `turn_end` 前调用；正常 `end` 跳过队列，`continue` 要求一次后续请求，工具、steering、follow-up 可满足它，不再加一次。error / aborted 硬退出。检查 steering 也发生在启动时，准备期间可能再轮询；队列按 ID 消费一次。follow-up 只在自然将停时取。`prepareNextTurn` 不能凭空启动下一跳。
- **执行开始不等于执行发生**：`tool_execution_start` 早于准备、校验、阻断，截断调用也可能有事件。真实派发只在工具适配器记账。`afterToolCall` 不是所有拒绝的统一出口；最终结果还要看批次、错误和配对。折页现有 `message_end` 防线会比 Pi 默认错误回填更早停止，不得为接 Hook 而删除。
- **工具声明是状态差分**：Pi 按 system 的 `toolsAdded / toolsRemoved` 回放当前集合。同名换定义是先移后加。适配器可能合并 system、上提 tools 或插入兼容消息。压缩后仍要能还原当前声明；最终检查以目标协议实际序列化结果为准。

## 4. Prompt 与 Runtime：让使用者决定行为

**System**：保留自由文本、预设、受信变量、递归资源和记忆思维区。角色、世界观、用户关系、工作习惯均是内容，不做强制字段。没有隐藏的 Coding 人格、规划流程或工程协议。可提供可替换初始模板。迁移时区分用户明确留空、文件缺失和损坏；后两者不能伪装成空卡。模板只解释可信模板源，不重新解释用户正文、工具输出或召回里的变量。

**工具说明**：统一经 VAbility 发现和装载，详见 §6。工具声明仍是模型协议所需的结构化输入，不是第三份常驻提示词。

**Runtime**：预设最小形态是“事件 + 一段文字”，可选条件及动作。事件与数据提供者复用同一生命周期。下面是语义示例，不承诺配置语法：

```text
用户回来 且 间隔超过两天 → 下一跳提示「距上次见面已过去…」
进入小说回忆章节 → 使用当前章节叙事提示，离开场景即失效
能力手册成功返回 且 未显式设 ink → 按预设申请保留这份手册
候选终稿 且 有授权、预算和未通过的验收项 → 附具体缺口，请求再推理一次
```

| 宿主时机（拟议） | 接点及允许的动作 |
|---|---|
| 打开话题、接纳输入、开始运行 | Session；选择场景、登记约束。接纳前不触发有副作用的外部调用 |
| 取材前后、每跳组装前 | 快照、`prepareRequest` 和临时投影；选择资料与注入位置，换装另走 §6 |
| 模型响应、工具执行前后 | 事件观察、`beforeToolCall` 阻断或审批、执行适配器、`afterToolCall` 反馈；观察者拿不到凭据和私有协议字段 |
| 纠偏、压缩准备与提交、分身回执 | 排入安全边界，或只更新受限状态；停止、撤权立即生效，不等下一跳 |
| 候选停止、失败、取消、保存后、轮间 | `finishTurn` 加宿主候选判断；归档在提交成功后按 runId 去重。失败清理不能唤醒新执行 |

**规则组合**：给定同一版本的只读事件快照，按已声明顺序合并。可选择作用域、位置、存活期、一次性与冷却。默认仅下一次合法投影；不改用户原文或拆开调用组。临时指令与不可信资料分开。最终撤权、取消、拒发优先于继续；互斥硬动作冲突时停止并说明。消息片段只能影响将来的请求，不能修改已经送出的输入。

**可编排不等于可任意执行**：提示、阻断、等待审批、调整已授权工具集合或有限续跳由宿主分别解释。需要调整工具参数时须在执行边界重新解析、验证和审批，保留原始模型调用不变，不假定 Pi 的 before Hook 能直接改参。未启用预设不订阅、不取额外数据；启用时限时、可取消、限制递归，旁观失败不破坏本轮，必要审批失败拒绝执行。先验证声明式最小接口；是否开放隔离脚本另议，不在主进程执行任意预设 JS。

## 5. Context：一条主干，按 Run 附着叶子

`S` 系统，`H` 当前授权可见的已完成问答，`U` 用户原文，`M` 动态资料，`C/R` 一组原生调用与结果，`A` 唯一终稿，`K` 可选的已获准跨轮派生项（FC 摘要或墨水）。工具声明与运行引导省略。

```text
真实历史 begin       H | U₁ pending
Pi 初始输入          context.messages = S,H      prompts = [U₁]
首跳模型投影         S | H | U₁ | M₁
工具续跳投影         S | H | U₁ | M₁ | C₁ R₁ | …
真实历史 finish      H | U₁ A₁                    无 M₁、无原生 FC
下一轮模型投影       S | H | U₁ A₁ [K₁] | U₂ | M₂
```

**谁说、挂哪、活多久**：U 由用户创作，History 持有；M 由宿主从提供者取得，锚定本 Run 的真实 U 之后、首个执行交换之前。M 仅在投影中存在，不增加 Pi 用户事件、不进入 `newMessages`、用户气泡、真实用户计数或下次召回查询。用 Run 绑定的输入身份定位，压缩换对象时保留锚点映射；不能匹配就拒绝错误拼接。重生成若获准是新执行，可重新求值；重试保存不是。

**协议**：以独立逻辑片段保留来源。相同位置、生命周期和信任级别可合并。允许相邻 user 的适配器可将 M 编成明确标注的宿主资料消息；不支持时降级为 U 后的独立内容块或带边界的请求副本，不能改 History。不得冒充 assistant、伪造工具调用或把检索原文升成高权限指令。标签只帮助理解，不是安全边界。真正可信的 Runtime 指令另行适配。后置有望扩大公共前缀，但协议合并、工具声明和分词会改变缓存结果。

**一套取材能力**：时钟、天气、世界书、论坛、项目快照、RiverMemo 都可作为动态来源。按需取用，分别授权、超时和计费。被动感知与主动工具可以来自同一能力包；允许手动查询不等于允许自动上传。当前 单库 VCP（旧路径：`runtime/vcp-memory.mjs`） 默认只查询当前原文，最多三条、合计 8 KiB；扩展历史、角色或工具线索作查询须单独同意，检索算法留给提供者。未绑定不查；跨库、越权或畸形响应不得降级为成功。

**一次取材，逐跳投影**：自动召回按 Run 冻结，连续调用不重查；主动查找沿真实工具链追加。事件更新从下个合法位置追加或替换失效片段，不为刷新时钟反复重建前缀。主动停用、撤权和过期优先于缓存。动态变量若写在稳定区会影响前缀，给出可见诊断，不擅自挪动用户要求的位置。

**选择顺序**：先筛授权再算预算，确保真实输入、必需资料、当前约束和未闭合交换；可选资料放不下整块舍弃，旧问答以完整组处理；无法容纳必需项则零新增 POST。现有字节估算与实际 token usage 不是同一单位。每跳结合工具声明、协议还原后的实际序列化成本复核，不能靠截断 JSON 或默删用户文字过关。

## 6. VAbility：工具从发现到退休

1. **最小入口。** 未启用工具时零声明。启用后只暴露已获准的 VAbility 入口和显式装载的包，不把整本目录与全量 Schema 常驻。手册可独立存在；能力可以只有知识、只有数据提供者，或同时有多个工具。现有只读笔记迁为内置能力，同一绑定和取消链，不保留第二条旁路；本地能力不依赖远端服务在线。
2. **发现与装载。** 目录只列当前可见项。`get` 返回手册及受信注册表能识别的能力引用，宿主按授权解析到实际实现和版本；不能从模型输出、IPC 或手册正文反序列化执行器。一次载入只影响后续请求；同批先 load 再调用尚未声明的工具，不能越过整批预检。
3. **声明与执行同步。** 首跳在 `runAgentLoop` 之前构造 `context.tools`。后续装载意图在本批结果配齐后形成，`prepareNextTurn` 交付新 context，复用同一份能力快照更新宿主接纳集合。不能只在 `prepareRequest` 换工具，详见 §10。若没有自然续跳，不为装载偷偷发请求。撤权立即中止旧世代；正常卸载按下一跳更新。
4. **四处同源。** Pi 可执行表、`createToolRun.accept` 的允许集合、投影预算和 Provider 有效声明必须对应同一版本。现有闭包捕获固定 tools，不能只改 Pi 一处。每批按发出该请求时的快照核对，实际执行前再查当前许可。未知、截断、重复 ID、参数或签名不匹配不能派发；不支持中途换装的协议改用经验证的全量当前集或推迟到下一 Run。
5. **留存不是授权。** 记录获准的手册引用、版本和必要正文；手册更新后不依赖陈旧说明。重开、切模型、分身接力重新确认范围，ink 不自动复活可执行能力。能力目录、工具实现和提示词不重复维护一份规则。

## 7. 连续执行：流内两种压缩，流外 FC 全压缩，ink 贯穿

| 机制 | 触发与输入 | 允许改变的内容 |
|---|---|---|
| 流内 Todo 压缩 | 经核对的任务结算事件及其关联交换，不能靠正文里一个勾 | 已闭合的该任务施工过程；提取目标、决策、失败反例、工程坐标与验收范围，不卷入并行任务 |
| 流内阈值压缩 | 预算水位、增长速度和下一跳估计；没有 Todo 也要工作 | 较旧且已闭合的交互区间。保护当前原话、有效纠偏、必要证据、近期工作面和未决操作 |
| 流外 FC 全压缩 | Run 收束时提取可留存项，成功提交后供下一轮投影 | 普通工具轨迹全部退出跨轮原生交换；需要时留短摘要或坐标。无价值时可为空。不是把原生调用拍扁后再伪造成工具历史 |
| `ink:mark_history` | 调用方显式指定，或用户配置的精确规则申请 | 在授权、保留策略与容量允许时保留该回执正文；独立标来源，不复制进用户消息或把整批都染上 ink |

**同一份覆盖关系。** Todo 和阈值是两种选区信号，共用一套折叠提交。最小原子组是一个 assistant 及其全部 `toolCallId` 对应结果，不能按单条消息、字符位置或最后一个 user 截断。正文混合调用、多结果、工具声明变化都要计入。未配对、待审批、外部结果未知时保留相关信息；保护 ink 的语义，不把孤立 toolResult 送上网。

**先算后换。** 按话题、Run、来源身份、输入版本及覆盖区间生成候选。以可重查坐标和确定性事实先收束；需要语义摘要时后台补充，模型只补动机、反例和未决事项。前台可继续用合法旧投影。在完整批次结束后的安全点，复核覆盖、版本、授权、删除标记和新纠偏；只追加在区间外的内容须原样保留，区间内漂移、重叠或撤权则丢弃重算。唯一提交者替换一次；L1→L2→L3 的递归归并只合并不重叠来源，禁止摘要与其原文双算。来不及且旧投影超窗，有限等待、确定性收缩或显式停止，不能硬发。摘要服务失败不丢已保存终稿。

**Pi 的投影不等于内存回收。** `transformContext` 只改变这次出站；Pi 的 `currentContext.messages`、`newMessages` 和折页的协议还原表仍可能持有原对象。不得每跳复制整页正文、在事件监听器长期捕获大回执，或直接清空 Pi 共享数组。先测可见 token 和进程峰值两条曲线；长程启用前验证大结果受控分页/引用、已退休协议材料释放与循环结束回收。若锁版仍保留不可接受的原始载荷，先限制载荷并单独评审，不宣称已有常量内存。

**现有守卫必须同步迁移，不能简单放宽：**

- `run-tools.mjs#restore` 目前要求所有历史调用 ID 全部重现。折叠后改用本跳已批准的投影清单：严格校验仍需回放的完整调用组、顺序、唯一 ID、结果对应及保真字段；只有正式退休的完整组可以缺席。原始参数、推理字段和签名仅供同 Run 内所需的协议续接，不入摘要、ink、普通诊断或跨轮历史。若某协议必须保留整链，则该链不可折。保留已见 ID 去重与累计成本，不靠剩余映射大小算次数。
- `allowedPosts = batches + 1`，无工具默认一 POST。`finishTurn.continue`、steering、follow-up 不能自行解锁请求。先在宿主生成一次性续跳许可，列明原因、Run、世代及剩余额度，多种原因同时满足只消费一次。无许可零发包。当前 8 批、16 调用、最多 9 POST 是防线，不是长程验收结果；长程模式另授权总预算，未开启仍保持旧上限。压缩、换装、分身和重试不得重置累计预算，不重新引入全局生成长度上限。

**跨轮提交与遗忘。** 现行 History v1 只存对话。先做内存影子投影，再评审持久化版本；稳定键至少能区分话题、Run 和调用 ID。需留存的材料在 `toolRun.clear()` 前提取白名单字段，提交以 `finish` 成功为可见条件，按键幂等；临时材料失败或中断不对下轮可见，不依赖落盘整段私有 FC 来重算。持久化迁移须能读旧档，旧客户端不可静默丢弃新数据，写失败可恢复或显式报告未保留。派生索引不能成为第二套聊天事实。

- 可分级保留短摘要、原始获准回执、可过期的回查坐标。无 ink 不默认存全部回执；超预算或过期说明缺口，不把“仍有坐标”说成“正文已保存”。按需归档须有授权和清理路径。正文保留、再次显示、再次发送是不同权限。
- 普通撤权阻止后续访问，不承诺删除终稿里的旧引用；现有“隔离旧上下文”保留本地聊天，阻止旧问答继续出站。真正删除须追踪到关联 ink、摘要、回查副本及缓存；旧异步结果不得复活。无法判明衍生关系时先隔离受影响的出站范围。外部记忆库删除需独立确认，不能承诺收回已发送数据。**遗忘优先于缓存。**

## 8. 工程是可选能力：把连续性交给 V 工程

让工程能力回答“现在还有什么需要证明”，而不是以是否产生新文件衡量工作。普通话题无工程绑定，不轮询项目。工程 Run 仅绑定获准项目、可选 Todo、本次目标与约束、验收条件和授权引用。Agent 保留用户原话与关键判断；项目事实按需查询，经验用 RAG，三者互不替代。

```text
目标 / 最新纠偏 → 读取相关 Todo、批次、差分及工作树 → 哪个条件还没成立？
  能验证 → 做最小检查 → 更新证据 → 交付或继续
  需修改 → 预演与审批 → 记录意图 → 执行 → 对账 → 重新验证
  缺资料 / 需人工 / 结果未知 / 预算耗尽 → 说明缺口并停下
```

**读**：通过 VAbility 暴露受限的项目概况、符号与差分查询，优先返回坐标、版本、覆盖度和反例。整本首页不是常驻提示词。Query 允许提交，不能把任意 Query 直接当只读；执行测试、Bash、EvalSymbol 也不是沙箱。只读适配不能证明边界时拒绝暴露。

**写**：批准时锁定目标、动作、基线和范围。派发前持久化操作标识与计划摘要，派发后记录服务回执、批次及节点。未开始、结果已知、结果未知分别处理。崩溃或超时后先以服务侧幂等键或可核对标识、账本和实际文件对账；无法证明则挂起，不重发。没有可靠对账路径不开放写。撤权阻止后续派发，不能撤回已经生效的操作。胶囊过期或基线漂移需重新预演。

**验收**：Todo 是声明，批次说明发生过变化，测试只证明指定输入和环境。记录命令、相关输入版本、范围、实际执行/通过/跳过数、退出码及截断。零通过、失败被管道遮蔽、关键输出缺失不算绿。验证前后输入漂移则标待复验；相关性不明时扩大复验。证伪一个假设也是进展；既无新证据也无新假设，不靠反复改文件或刷 Todo 续跑。

**真实反例**：`pvgu9` 的 #55 在 b1743/b1746 修改后，经历 b1774/b1775 回退及 b1780/b1781 恢复。完成勾不能证明某时刻的代码仍在，恢复差分也不能替代性能复测。“回到后端”约束将来的工作，不等于授权回退；“先别写”应拦截尚未派发的写，复核在途结果。#22 缺原版对照、#23 依赖评审，即使尚有预算也应等人。

**交接**：分身重绑定其自身许可与写域，携带目标、约束、坐标、未决判断和证据范围；不复制整段聊天、私有日记、令牌和审批权。主线核对基线、冲突和合流后的真实结果。分身继承剩余总预算与取消，不共用可变工具状态。先跑只读接力，再验不相交写域；多 Agent 调度不是通用内核的启动条件。

## 9. 施工顺序与合并门槛

按纵向行为拆 PR，不按新类数拆。每步先用合成数据写失败断言，再改权威入口、迁移调用方、清掉被替代的路径。甲主写运行时，乙用独立夹具检验出站、授权与重启；谁写同一入口谁串行合流。各 PR 对 `main`，不捎带桌面改版、打包或现存未提交工作。下表是计划，不是已完成 Todo。

| 里程 | 改动位置与前置 | 交付即可否决的验收例 |
|---|---|---|
| F0 固定基线 | [Pi 探针](../scripts/pi-probe.mjs) 与 本地 HTTP 夹具（旧路径：`test/chat-provider.test.mjs`） | 锁版复现 §10，保存事件、Pi 投影、最终包、磁盘四份合成断言；无能力时仍能聊天 |
| F1 叶子 | F0 → `context.mjs`、`agent.mjs`、`prompt/`、TopicModel | 同文跨两轮，首轮两批工具三跳仅一次召回；每跳 M 一份，Pi 一条真实 U；下轮无旧 M。去除旧字符串追加；单条降级、超窗、撤权与并发同文均验 |
| F2 生命周期 | F1 → Session、Pi 配置、传输许可 | steering 在工具配齐后只交付一次；普通新问题仍 BUSY；取消优先，未启用无注入。工具续跳与 continue 同时出现只发一次；无工具自续受限，`unsaved` 重试不重复触发 |
| F3 VAbility | F2 → RunTools、能力适配、预算、出站 | 先迁只读笔记。加载、卸载、改名或换定义、撤权和并发隔离；核对真实包的有效声明与实际派发，加载同批不可偷用。被动来源单独授权 |
| F4 ink 与流外 FC | F3 → 结算前提取、History 兼容、跨轮投影 | 普通 FC 不跨轮；指定正文恰好一次，不泄漏同批其余回执。模拟写失败、重启、隔离、删除和迟到摘要。通过迁移与恢复评审才启用持久化 |
| F5 流内折叠 | F4 → `transformContext`、还原清单、请求计量 | 先接阈值和合成 Todo，后接只读工程事件；重叠只提交一次、无 Todo 也折、签名链不拆、旧 ID 不重用、最新纠偏不丢，未胜过基线不开默认 |
| F6 工程与长程 | F3 可并做只读取证；写入须 F4/F5 与对账门 | 复现 §8 三种停机；进程死在外部生效和本地提交之间不得二次写。换模型、清空旧上下文后凭授权项目接手。日常和创作回归不触发工程 |

**回退**：优先关闭新增投影或预设，保留原文和现有授权边界；不能因新引擎失败改发未经筛选的全文。已迁移数据先验证读写兼容，不覆盖新档。每一阶段严格区分“实现回退”和“撤销用户成果”。

**停工评审点**：空卡如何与旧模板失效区分、运行预设是否支持隔离代码、跨轮材料保存/删除格式、真实后端的相邻 user 与动态工具能力、长期预算与自动续跑授权、外部操作对账保证。未决项不阻塞 F0，但不得假定已获授权。

## 10. 可复验的 Pi 对照与验收账本

环境：仓根、已按锁文件安装依赖、Node 24。现有入口 [scripts/pi-probe.mjs](../scripts/pi-probe.mjs) 与 test/probe.test.mjs（旧路径：`test/probe.test.mjs`）。在 Git Bash 运行下面的内存对照；无网络、无账号、无文件写入。两组只改变换装时机。第二组故意断言落后一跳，作为负对照。

```sh
node --input-type=module <<'NODE'
import assert from 'node:assert/strict';
import { runAgentLoop } from '@earendil-works/pi-agent-core';
import { createModels, fauxProvider, fauxAssistantMessage as answer, fauxToolCall, getCurrentTools } from '@earendil-works/pi-ai';
import { obj } from '@earendil-works/pi-schema';
for (const phase of ['prepareNextTurn', 'prepareRequest']) {
  const fx = fauxProvider(), models = createModels(); models.setProvider(fx.provider);
  const actual = [], seen = [], events = [], exec = [];
  const tool = name => ({ name, label: name, description: name, parameters: obj({}),
    async execute() { exec.push(name); return { content: [{ type: 'text', text: 'ok' }], details: {} }; } });
  const a = tool('load'), b = tool('read'), U = { role: 'user', content: 'U', timestamp: 1 };
  const context = { messages: [{ role: 'system', content: 'S', timestamp: 0 }], tools: [a] };
  fx.setResponses([answer(fauxToolCall('load', {}, { id: 't1' }), { stopReason: 'toolUse' }), answer('ok')]
    .map(step => c => {
      seen.push(getCurrentTools(c.messages).map(t => t.name));
      assert.deepEqual(c.messages.filter(m => m.role === 'user').map(m => m.content), ['U', 'M']);
      return step;
    }));
  const result = await runAgentLoop([U], context, {
    model: fx.getModel(), toolExecution: 'sequential',
    prepareNextTurn: ({ context: c }) => phase === 'prepareNextTurn' ? { context: { ...c, tools: [a,b] } } : undefined,
    prepareRequest: ({ context: c }) => {
      const next = phase === 'prepareRequest' && actual.length === 1 ? { ...c, tools: [a,b] } : c;
      actual.push(next.tools.map(t => t.name)); return { context: next };
    },
    transformContext: async ms => ms.flatMap(m => m === U ? [m, { role: 'leaf', content: 'M', timestamp: 2 }] : [m]),
    convertToLlm: ms => ms.map(m => m.role === 'leaf' ? { ...m, role: 'user' } : m),
  }, e => { if (e.type === 'message_end') events.push(e.message.role); }, new AbortController().signal,
  (m,c,o) => models.streamSimple(m,c,o));
  assert.deepEqual(exec, ['load']); assert.equal(events.filter(r => r === 'user').length, 1);
  assert.ok(!result.some(m => m.role === 'leaf' || m.content === 'M'));
  assert.deepEqual(actual, [['load'], ['load','read']]);
  assert.deepEqual(seen, [['load'], phase === 'prepareNextTurn' ? ['load','read'] : ['load']]);
  assert.equal(result.at(-1).content[0].text, 'ok'); console.log('PASS', phase, { actual, seen, events });
}
NODE
```

`actual` 是交给 Pi 的执行表，`seen` 是从 Faux 收到的 transcript 回放的有效声明。两例都只执行 load；不以看见声明冒充 read 已执行。示例用同一对象引用在受控夹具里定位 U，生产代码须保留真实输入锚点。此探针不验证公网模型、计费、缓存或工具写入。

```sh
node --test test/agent-files.test.mjs test/probe.test.mjs test/session.test.mjs test/history-crash.test.mjs test/chat-provider.test.mjs test/prompt.test.mjs test/request-meter.test.mjs test/topic-model.test.mjs test/vcp-memory.test.mjs test/topic-sessions.test.mjs
```

**每次验收分别看**：① Pi 事件及实际执行次数；② 每跳投影；③ 本地 HTTP 收到的真实序列化包，包括工具声明、配对、取消后零新增请求；④ 磁盘、重开后首包和删除后的出站。用各不相同的合成标记检查污染。只验 UI 截图或助手自述均不够。终态含空回复、长度截断、冲突结束帧、仅 usage 尾帧、取消、超时、撤权与保存失败；既有测试为基线，不是 F1–F6 的结果。

**性能与质量**：固定依赖、模型版本、授权、请求序列和工具夹具。先 A/A 量噪声，再一次只变一项，比较无工具对话、章节创作、同 Todo 大量调查、连续结项、插话及跨轮重开。记录峰值输入与进程内存、总输入/输出（含摘要开销）、真实缓存读写、首字与续跳延迟、重复取材、任务正确率和约束保真度。未知用量留空。约 200K 是既有 VCP 开发负载的经验水位，不是折页上限或达标证据。优先保正确与可遗忘；收益未超噪声或关键约束回退，不切默认。
