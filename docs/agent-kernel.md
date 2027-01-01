> 历史设计记录，旧接口不再维护。现行实现见 [Fold](../modules/fold/)，开发入口见[装配说明](native-handoff.md)。

# Threadfold · Agent 内核开发指南

> 历史设计记录。旧主窗已移除，其中的桌面路径和命令不再适用。当前入口见[桌面开发说明](native-handoff.md)。

> 实现指南 v0.3 · 面向运行时、桌面端和适配器开发者
>
> 本文细化[施工图 §3–§5](./blueprint.md)的实现路径。接口见[后端接口](./backend-api.md)和[聊天合同](./chat-contract.md)。已接入运行绑定、逐跳结束检查、可选资料预算、单库只读召回和旧上下文隔离。

**开发入口**　[运行绑定](#run) · [结束帧](#stream) · [上下文预算](#context) · [验收矩阵](#checks)

## 1. 从一条消息开始

用户在某个话题里选择在线模型，问「根据这份笔记，总结上次为什么构建失败」。在第一次保存期间，用户刷新了窗口，原授权被撤销。

这条消息应该留下什么？如果用户输入已经保存，就只结算一次取消，保留用户原文。上游请求数、笔记读取数和离线回声次数都应为零。若首次保存本身失败，返回存储错误，保留草稿。两条路径都不能产生成功回答。

这件事决定了内核的边界。**接收输入时确定谁可以执行，派发时检查它是否仍获准，提交时由 Session 做最后一次裁决。** 增加模型、记忆或工具时，这三个位置保持不变。

### 首版要守住的约束

- 同一话题至多一个活动 Run。不同话题可并行，同一个工具调用 ID 可以在不同 Run 中出现。
- 一次用户意图只接纳一次。一次 Run 可以向模型发出多次请求，但只产生一份最终结论。
- 磁盘历史保存用户原文、轮次状态和成功终稿。运行中的模型消息、工具结果、召回片段及协议字段只活在本轮。
- 模型能看到的内容由本轮授权和预算共同决定。用户能在窗口翻到的内容不自动获得出站许可。
- 未配置模型、VCP 或工具时，离线对话仍然可用。已选择在线执行的 Run 不能中途改走离线路径。

## 2. 每个状态只交给一个所有者

```text
主窗 ── send / stop / retry ──▶ Session ── begin / finish ──▶ History
  ▲                               │
  └── 失效通知 + snapshot ──────────┤
                                  └── ActiveRun（临时）
                                        │
                              本轮绑定的执行器
                                        │
                              Context → Pi Loop
                                         ├── 模型请求出口
                                         └── 已授权的工具
```

| 要回答的问题 | 唯一负责人 | 开发时从哪里入手 |
| --- | --- | --- |
| 输入是否已经接纳，能否取消，何时提交 | Session | session.mjs（旧路径：`runtime/session.mjs`） |
| 哪些问答已落盘，修订号是多少 | History | history.mjs（旧路径：`runtime/history.mjs`） |
| 这个话题能用哪个模型、哪些来源，哪些轮次允许出站 | 桌面宿主 | topic-model.mjs（旧路径：`desktop/topic-model.mjs`）、model-bridge.mjs（旧路径：`../desktop/model-bridge.mjs`） |
| 这次请求装入哪些信息 | Context | context.mjs（旧路径：`runtime/context.mjs`）、prompt（旧路径：`runtime/prompt/`） |
| 模型何时继续、如何配对工具消息 | Pi，由 Agent 适配 | agent.mjs（旧路径：`runtime/agent.mjs`） |
| 这一跳的原始结束信号是否可靠 | 协议适配器 | chat-provider.mjs（旧路径：`runtime/chat-provider.mjs`） |
| 这个工具是否能真正执行 | 宿主工具绑定 | run-tools.mjs（旧路径：`runtime/run-tools.mjs`） |
| 发了几次请求，用量是否已知 | 只读观察者 | request-meter.mjs（旧路径：`runtime/request-meter.mjs`） |

Run 是 Session 持有的一条临时记录。Step 表示一次模型决策及其引出的工具批次。当前关闭自动重试，一次模型请求由 `runId + hop` 即可定位。先沿用已有字段，等同一步真的出现多次请求尝试，再引入 `attemptId`。

UI 从快照渲染，模型从获准的历史与本轮数据构造输入。两者都不能直接修改历史。内核无需额外维护一份可回放的完整事件日志。

<a id="run"></a>

## 3. 一次运行怎样结束

### 3.1 在第一次异步等待前绑定执行环境

桌面桥（旧路径：`../desktop/model-bridge.mjs`） 经 topic-sessions.mjs（旧路径：`runtime/topic-sessions.mjs`） 向 Session 传入 `{ bindRun }`。Session.send（旧路径：`runtime/session.mjs`） 仅在校验和去重通过后，同步调用一次 TopicModel.bindRun（旧路径：`desktop/topic-model.mjs`）。固定执行函数仍可直接注入。以下伪代码展示顺序。

```ts
type RunBinding = Readonly<{
  mode: 'offline' | 'online'
  execute: Execute
  revoked?: AbortSignal  // 仅在线模式持有授权世代信号
}>

// 已完成输入校验、去重、忙碌及修订检查
const binding = bindRun()
const run = reserve(input, binding)
await history.begin(input, run.runId)
if (binding.revoked?.aborted || run.controller.signal.aborted) {
  run.status = 'cancelled'
  run.done = commit(run)
} else {
  run.done = drive(run, binding)
}
```

绑定只捕获执行器引用、授权世代的失效信号和必要的只读配置。在线绑定必须捕获当时的具体执行器和信号，不能只留一个会被原地更新的 grant 对象，也不能在执行时重新查询当前模式。授权句柄留在主进程，密钥不进入 Run 快照。

绑定阶段不做召回、文件读取或网络请求。用户输入成功落盘后才解析本轮提示词和读取已授权资料。新授权只能服务之后接纳的请求，旧授权失效立即阻止尚未派发的操作。撤销不能收回已经发出的内容。

保留主窗 `stop(scope, runId)` 仅匹配 `running` 的 v1 合同。主进程撤权与关闭走内部取消路径，覆盖 `starting` 和 `running`。`starting` 期间窗口尚未拿到回执，不能依赖窗口主动发出 stop。保持 `begin` 成功即确认输入的时序，`send()` 无需等待 `drive()` 完成。

### 3.2 状态和结果分开

| 阶段 | 允许的动作 | 退出条件 |
| --- | --- | --- |
| 空闲 | 校验、去重、绑定、同步占位 | 进入 `starting` |
| `starting` | 保存用户输入。停止或撤权只标记取消，保留占位 | 保存失败释放占位。保存成功后，已取消则直接提交取消，否则进入 `running` |
| `running` | 召回、请求模型、执行工具、更新临时输出 | 得到终稿、发生错误或取消，进入 `saving` |
| `saving` | 提交已经确定的结果，拒绝再次转换结论 | 成功释放占位，失败进入 `unsaved` |
| `unsaved` | 保留原提交内容，阻止同话题新发送 | `retry` 只重试同一次保存 |

`completed`、`cancelled`、`failed`、`interrupted` 是持久化结果。进程重开时，History 将孤立的 `pending` 收为 `interrupted`，不自动发包或执行工具。

从执行转入提交的代码必须同步完成最终校验、确定结果和切换到 `saving`，中间不插入新的等待点。提交前已经收到的用户停止或宿主撤权优先于迟到的成功。超时和协议错误按失败处理。开始提交后若失去写入确认，先按原修订与目标记录读回核对。

### 3.3 三种容易混淆的重试

| 用户或系统动作 | 必须发生的行为 |
| --- | --- |
| ACK 丢失，使用相同 `requestId` 重发相同正文 | 返回原回执。同 ID 异文返回 `CONFLICT` |
| 终稿保存失败，用户点重试保存 | 复用同一份结果，模型和工具调用次数都不增加 |
| 用户要模型重新回答 | 作为新的显式意图接纳，使用新的 `requestId`，重新核对授权 |

<a id="stream"></a>

## 4. 每个模型请求单独结算

Pi 负责模型与工具循环。宿主检查它收到的协议事实，决定是否接纳这一步。每次 POST 单独创建结束状态，普通聊天和工具续跳共用同一套检查。不能只在启用工具时采集结束原因。

| 同一个 POST 收到的内容 | 处理 |
| --- | --- |
| 有效正文 → `stop` → 仅含 usage 的尾帧 | 允许完成，采纳最后一份非空用量快照，非法字段记为未知。没有用量时保留未知 |
| `length` → 空 `stop` | 保留截断事实，返回 `OUTPUT_LIMIT`，禁止工具派发和成功提交 |
| 两个互相矛盾的其他结束原因，或结束后又有正文 | 拒绝该步，返回 `INVALID_STREAM` |
| 有完整调用的 `tool_calls` | 核实调用 ID、名称、原始参数与 Pi 解析结果，再允许执行工具 |
| 断流且缺少结束原因，或只有思考块 | 拒绝成功，临时内容不进入下轮 |
| VCP 结构化失败标志，即便 HTTP 为 200 | 按已有网关错误处理，不把错误体展示为正常回答 |

在 chat-provider.mjs（旧路径：`runtime/chat-provider.mjs`） 的原始流回调采集信号。必须在 Pi 触发工具执行前拒绝无效步骤，不能等整个循环返回后补判。无冲突的重复结束标记可以幂等处理。下一跳重新开始计数和判断，避免上一跳的 `tool_calls` 与这一跳的 `stop` 互相冲突。

**三个完成点必须分开。** 模型完成一步，可能还要读工具。执行器给出终稿，可能还没保存。只有 History 确认提交后，窗口才能把该轮显示为已保存的正式回答。用量计量记录的是请求及执行器结果，不能用来证明落盘成功。

<a id="context"></a>

## 5. 上下文是一次受授权的投影

### 5.1 先决定可见范围，再决定放多少

以一次在线提问为例。设 `S` 为系统提示，`H` 为本次授权可见的已完成问答，`U` 为用户原文，`M` 为只在本轮可见的参考资料，`T` 为一次工具调用，`A` 为最终回答。

```text
磁盘 begin     全部历史 | U₁ pending
首次请求        S | H | U₁[M₁]
工具续跳        S | H | U₁[M₁] | call(T) | result(T)
磁盘 finish    全部历史 | U₁ | A₁
同授权下一轮    S | H | U₁ | A₁ | U₂[M₂]
```

- 先由 TopicModel 筛选该授权见过的在线轮次，再由 Context 选择已完成问答。当前 pending 单独校验，作为本次输入只加入一次。
- 每轮最多召回一次。工具续跳复用同一份资料，不在每跳重新求值。临时资料只追加到当前用户消息的副本，保留数据边界，禁止再次解释模板。
- 同一在线授权下暂切离线再切回，可以延续原在线问答，跳过离线问答。重新授权模型后，可见集合重新开始。
- 普通撤权阻止未来使用来源。已完成的回答可能引用过资料。强遗忘需要来源追踪、依赖隔离及单独验收，不能仅凭删除注入片段宣告完成。

### 5.2 预算策略

project()（旧路径：`runtime/context.mjs`） 接收独立的 `snapshot.tail` 和 `snapshot.optional`。前者是强制模板托盘，超窗时拒绝发送（旧路径：`test/chat-provider.test.mjs#L277`）。后者是宿主标为可选的单轮资料，超窗时整块舍弃。两者均只进入本轮出站副本。Pi 的初始输入、事件和返回值始终保留原文；同文不代表同一个输入。锚点缺失或重复时停止，不回退发送未筛选历史。

普通模式按 JSON 消息和请求封装（至少 64 字节）估算，发包前复核实际字节。工具模式另留 64 字节余量，按 JSON 字节估算消息、工具声明与模型名，另预留 128 字节请求封装和 256 字节续跳空间。实际工具结果可能更长，每跳仍按序列化后的请求体复核。仅在发生裁剪时向首跳观察者附上 `cuts`。

1. 宿主把原始输入、必须保留的系统指令和可选资料分开传给投影函数。来源只返回数据，角色与优先级由宿主指定。
2. 核算固定部分、工具声明、安全余量和为工具续跳保留的空间。固定部分本身超窗即返回 `CONTEXT_LIMIT`，不静默截断用户原话。
3. 总量超出时先裁可选资料，再从最旧的完整问答组开始移除。工具调用与结果不可拆开。续跳若因声明或回执增大而超窗，可整块撤下可选召回并记录裁剪；仍超窗就明确停止。
4. 只记录来源类别、估算量和裁剪原因，避免记录资料正文。字节估算用于本地保护，供应商 usage 用于请求计量，二者分开报告。

验收时让同一条问题分别携带空资料、超大可选资料和超大必需输入。前两种都应保留原问题并正常发送，最后一种应零发包。历史原文三次都不被改写。

## 6. 新增能力时改哪里

| 需求 | 最小接入点 | 保持不变 |
| --- | --- | --- |
| 接入另一种日记检索 | 经授权的本轮 snapshot，返回可选资料 | 历史结构、Pi 循环、聊天 IPC |
| 增加只读工具 | 主进程将 reader 注册到获准的 VAbility 包，提供版本、手册、参数声明和读取函数 | 窗口不持有执行函数，不开放任意路径 |
| 增加模型协议 | 独立适配器处理流事件、用量、结束语义和同轮续接 | Session 的接纳、取消和提交规则 |
| 统计首字延迟 | 在请求出口与首个可见增量处采样 | 观察者失败不改变运行结果 |

### 6.1 本机 VCP 日记和出站隔离

TopicModel（旧路径：`desktop/topic-model.mjs`） 只绑定一个记忆来源。本地关键词（旧路径：`desktop/local-memory.mjs`） 与 VCP 检索（旧路径：`runtime/vcp-memory.mjs`） 共用 `recall(user, signal)` 和本轮 `optional`。前者同步，后者异步。Session 无需了解日记库和检索算法。

1. 隔离设置页确认当前话题、模型、回环端口和单个库。专用令牌只给本机查询使用。全文笔记工具独立授权。
2. 写入 pending 后只查询一次，等待结束时复核授权。只接收同库直接命中，合计最多 3 条、8192 字节。命中数与最终进入请求的条数可能不同。故障分类与大小限制见[后端接口](./backend-api.md)。
3. 普通撤权换掉执行器并取消旧世代，保留可出站的已完成问答。若终稿引用了资料，撤权之后仍可能带出这段引用。
4. 选择「隔离旧上下文」时，`forget(identity)` 校验当前世代，重新绑定不带来源的执行器，清空允许出站的 runId 集合、用量和当前统计。重启后没有活动授权，历史不会自动加入新授权。保留本地历史、原始文件和角色模板，无法撤回已经发送的内容。

### 6.2 工具的真实执行边界

[Pi 1.12.0 的串行循环](https://github.com/earendil-works/pi/blob/v1.12.0/packages/agent/src/agent-loop.ts#L548-L565) 在准备调用前就发出 `tool_execution_start`。界面可以显示计划，实际调用次数只能在宿主调用 reader 的位置统计。

`vability` 只解析绑定期注册的引用。Pi 逐个校验且可转换类型，宿主则在首个执行之前按原始类型核对整批、拒绝冲突签名。同批不能提前使用加载目标。结果齐备后由 `prepareNextTurn` 切换声明与执行表，不申请额外续跳。首跳按当前集估算，续跳按还原签名后的真实包校验。手册、版本和装载状态不跨授权复活。

沿用串行只读工具、最多 8 批、16 次调用、9 个 POST 的现有边界。每次读取和每次出站都检查撤权与取消。调用 ID 重复、参数截断或未声明的工具不得触发对应读取。保持原始参数与签名仅供同轮续接，禁止把内部异常或协议私有内容写入对话。

未来允许写操作前，需要持久化操作意图、审批、服务侧幂等或可核对的操作标识。区分「未开始」「结果已知」「结果未知」。进程在外部生效与本地写回之间崩溃时，先核对外部状态。现有只读版的 `interrupted` 无法证明外部操作没有发生。

## 7. 按三个独立 PR 交付

三个改动各自先用回归测试复现问题。下面列出代码边界和复验入口。

| 顺序 | 改动范围 | 保持兼容的边界 |
| --- | --- | --- |
| PR 1 · 绑定运行 | Session、TopicModel、ModelBridge、必要的装配代码 | 保持主窗 IPC、离线注入与历史 v1 不变 |
| PR 2 · 校验结束帧 | ChatProvider、工具原始帧采集、Agent 接纳逻辑 | 保留无自动重试、只采用终稿、同轮工具配对 |
| PR 3 · 可选资料预算 | Context、来源装配、请求出口的预算核对 | 保留强制模板语义、用户原文与授权隔离 |

<a id="checks"></a>

### 7.1 验收矩阵

| 编号 | 操作 | 断言 |
| --- | --- | --- |
| 1A | 用可控 Promise 暂停 begin，模拟主窗刷新撤权，再释放写入 | 只留下一个 cancelled 轮次，无 assistant，网络、召回、工具、离线执行次数全为 0 |
| 1B | 同上，随后让 begin 抛出磁盘满错误 | 回执为 FULL，无新增历史、无派发、保留草稿，允许之后再次发送 |
| 1C | 终稿已生成，令首次 finish 失败，再点 retry | unsaved 期间同话题新请求被拒，恢复后只多一份终稿，模型和工具调用次数不变 |
| 1D | 在线 A → 暂切离线 B → 原授权在线 C → 重新授权 D | C 的请求可见 A、不可见 B。D 的请求不带 A、B、C |
| 2A | 回环服务依次发正文、length、空 stop、结束标志，然后发起下一轮 | 前轮 failed，下一轮实收请求中没有截断稿和失败组 |
| 2B | 第一步返回完整工具调用，第二步返回正文、stop 和纯 usage 尾帧 | 两个 POST、一次读取、一次成功提交。计量按跳记录，最后一帧用量有效 |
| 2C | 分别模拟同批重复 ID、截断参数、读取前撤权 | 无效批次零读取，无后续 POST，错误详情不外泄 |
| 3A | 注入带唯一标记的可选资料，连续两批工具续跳 | 本轮只召回一次，每跳都只有一份当前输入。下一轮与磁盘不含临时标记 |
| 3B | 使用相同大小的可选资料和强制模板分别触发超窗 | 前者先裁资料，后者返回 CONTEXT_LIMIT 且不发包 |

### 7.2 本地验证入口

从工程根目录执行。使用临时历史、合成文本和本地 HTTP 回环服务。撤权竞态用显式屏障控制先后，不靠固定延时碰运气。

```bash
# PR 1
node --test test/session.test.mjs test/topic-model.test.mjs test/topic-sessions.test.mjs test/history-crash.test.mjs test/send.test.mjs

# PR 2
node --test test/chat-provider.test.mjs test/request-meter.test.mjs test/note-tool.test.mjs

# PR 3
node --test test/prompt.test.mjs test/local-memory.test.mjs test/vcp-memory.test.mjs test/vcp-resources.test.mjs test/chat-provider.test.mjs test/topic-model.test.mjs

# Electron 主窗，分别检查刷新撤权、停止和保存重试
node scripts/model-smoke.cjs
node scripts/smoke.cjs

# Windows 一次运行全部桌面检查，并保存主窗与正式入口截图
node scripts/desktop-check.cjs --shots
```

导航撤权测试（旧路径：`test/topic-model.test.mjs#L136`） 在 `begin` 阻塞时触发桥接处理函数。十轮召回与隔离（旧路径：`test/topic-model.test.mjs#L172`） 检查终稿引用、撤权、迟到响应和重启。两批工具测试（旧路径：`test/topic-model.test.mjs#L328`） 覆盖 1C 和 3A。来源变更测试（旧路径：`test/topic-model.test.mjs#L368`） 检查异步召回与旧授权。

## 8. 什么情况下才扩大内核

| 出现的实际问题 | 先做的最小改动 | 扩展前提 |
| --- | --- | --- |
| 工具在相同输入与结果间空转 | 在本轮观察重复结果和实际进展 | 用同一工具持续产出新结果作对照，避免误停 |
| 用户需要工作中补充指令 | 区分当前轮纠偏与下一轮新意图 | 普通新任务仍 BUSY；宿主按 Run 明确授权补充。Pi 在 finishTurn 合并同批工具、steering 与继续意图，换跳替换草稿；未确认的输入退还宿主并标明是否已尝试出站。未启用自动续跑、桌面补充或历史扩展 |
| 长话题裁掉关键约束 | 明确保留已授权的用户约束，按完整组裁剪 | 摘要必须服从授权、来源撤销与遗忘规则 |
| 整份历史读写拖慢操作 | 用固定样本测接纳与提交延迟、写入量 | 再决定是否更换 History 存储，保持回执和恢复语义 |
| 确需子任务 | 子任务复用现有执行器，缩小可见历史和能力 | 明确父级取消传播、总预算和结果如何回到主任务 |

当前继续使用一个 Pi 循环、同话题忙时拒绝、只读串行工具。先通过函数参数和已有接口组合能力。提出新模块时，写清它拥有哪份独立状态、从哪里删除了重复逻辑，以及哪个反例能证明它必需。

### 参考实现

- [MiniMax Code · PiTurnRunner](https://github.com/MiniMax-AI/minimax-code/blob/83d6ef829e74471eef2ab0adfac9fad361c71967/packages/agent-core/src/pi-turn-runner/index.ts#L1-L16) 把模型、工具和事件装配在 Pi 循环外。
- [DeepSeek Harness · 会话日志](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/architecture.zh.md#L125-L131) 区分展示流、失败尝试与模型可见消息。本文仅借用这种区分。
- [Kimi Code · 消息分组](https://github.com/MoonshotAI/kimi-code/blob/f7f4e2fccf0acfaa25c5ac68142e80d35e13e74f/packages/agent-core-v2/src/agent/contextMemory/compactionRetention.ts#L383-L410) 将调用及对应结果作为一个裁剪单位。
- [ZCode · 中途输入](https://github.com/zai-org/ZCode/blob/82a618d43999f50b22115cfba5d602ec2c6b9e8b/apps/zcode-cli/packages/core/src/runtime/methods/steering.ts#L506-L573) 分开处理当前轮指令与未来任务。
