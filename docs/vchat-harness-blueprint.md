# VChat 独立 Harness 施工图

**设计评审稿 v0.1 · 2026-12-26 · 面向实现、测试与发布**

> 已确认的方向：独立版优先；此 PR 仅交图纸，不搬旧代码、不修改运行行为。先贯通主窗本地单聊。主进程管准入、权限与提交，Pi 管一次运行中的模型与工具循环，渲染进程管交互。没有 VCP 自动回退，也不做双模式路由器。

**第一个可演示结果**：在没有 ToolBox、没有 VCP 地址与密钥、禁用分布式服务的干净机器上，打开一个角色的新话题，发送一句话，看见增量，按停止，关闭重开；历史不重复，下一句能正常发。先用离线模型演示，再接一条明确的模型协议。这个演示不需要联网搜索、记忆库或工程索引器。

阅读顺序：先看 §1–3 的边界与切口，再按 §4–8 实现；§9 是拆单顺序，§10 是验收清单，§11 记录证据和未证问题。文中「现状」指调查工作树；所有新路径、协议、默认值和门禁均为提案，不表示已经实现。

## 1. 先划清谁可以改什么

| 事实 | 唯一负责方 | 其他层可以做什么 | 禁止 |
|---|---|---|---|
| 话题归属、排队与租约 | 主进程 TopicMessageAdmission | 窗口提交意图、订阅状态 | Pi 再建持久队列；客户端自证已保存 |
| 已提交的对话 | HistoryMutationQueue 管辖的单份 history.json | 读快照、发带版本的编辑命令 | 渲染器与 Pi 分别写 assistant；整份盲覆盖 |
| 本次执行、终态和副作用凭据 | 主进程 RunSupervisor + 最小恢复日志 | UI 看精简状态；工具报告证据 | 把日志当第二份可重放聊天记录 |
| 本次允许的模型输入 | ContextCompiler + 出站守卫 | Pi 处理协议；记忆和媒体只返回数据 | 插件改历史、远程服务二次拼提示、从 DOM 反推模型输入 |
| 模型/密钥/目的地址 | 主进程 ProviderRegistry + SecretStore | 窗口选 profileId；显示能力、指纹和是否配置 | 从旧 VCP Key 自动迁移；把明文密钥交给模型或普通窗口 |
| 工具权限与写入 | ToolBroker + 具体服务 | Pi 校验参数、触发调用 | 把 Schema 通过、模型自称身份或弹窗出现当授权 |
| 对话展示 | 主窗投影器 | 按序消费、重连读快照 | UI 丢帧改变执行结论；从聊天正文扫描指令执行 |

**范围约束**：第一版只接受本地已注册角色、普通主窗话题、用户主动发送和明确停止。第一批话题用独立数据根，旧档默认不读不写。侧聊、群聊、自动接力、桌宠、语音助手、后台任务、插件市场都不是主聊上线条件。不可用功能禁用并说明原因，不静默降级到旧地址。模型直连是指运行时直接使用用户配置的供应商或兼容端点，不等于离线推理。

```mermaid
flowchart LR
  UI[主窗 / 话题 / 草稿] -->|提交意图| Q[主进程准入]
  Q -->|用户已入历史| R[RunSupervisor]
  R -->|工作副本| P[Pi runAgentLoop]
  P -->|每次调用| C[请求投影与守卫]
  M[记忆与媒体快照] --> C
  C --> A[pi-ai / 指定端点]
  A -->|流| P
  P -->|已验证参数| T[ToolBroker]
  T -->|有界结果| P
  P -->|事件| R
  R -->|一次终稿| H[HistoryMutationQueue]
  H -->|提交凭据| R
  R -->|成功释放 / 失败暂停| Q
  R -.序号与快照.-> UI
```

## 2. 现状勘测：不要只替换 fetch

以下均为原 VChat 工作树的相对路径，新文档仓库不含这些文件。行号只供定位，施工时以符号和实际调用方复核。

| 证据坐标 | 现状与施工决定 |
|---|---|
| `main.js:1404-1449`、`main.js:845-868` | 已有历史队列、准入宿主、聊天服务装配与释放。插入监督器，关闭时先停新准入、结算运行，再释放依赖，不能先销毁历史队列。 |
| `modules/chatManager.js:2696-2767`、`modules/chatManager.js:2884-2974` | URL 检查早于主聊入队；普通发送可能先显示乐观气泡，随后以用户消息 ID 提交。保留草稿/乐观回撤，把 URL 门改为独立能力检查，主进程再核实。 |
| `modules/chatManager.js:2990-3000`、`modules/chatManager.js:3167-3259`、`modules/chatManager.js:604` | 会话对象、检查点等绕行分支能先保存用户消息再单独构造请求。独立版必须在任何写入前识别并拒绝未迁移入口，不能只换 sendPrepared。 |
| `modules/services/topicMessageAdmission.js:367-405`、`modules/services/topicMessageAdmission.js:809-884` | 在队列内去重、逐条 commit，遇用户消息结束该批，再登记 advancing 和租约，锁外 advance。一个批次可能有前置消息；不能假定最后一条就是唯一目标。 |
| `modules/services/topicMessageAdmissionHost.js:103-145` | commit 通过 historyQueue.mutate 按 ID 写入用户；advance 区分群聊和单聊，后者现在 offer 给主窗。**新分流点在此，先于 offer/open**。 |
| `renderer.js:1931-2007`、`modules/chat/topicAdmissionSingleChat.js:13-55`、`modules/chat/topicAdmissionSingleChat.js:93-149` | 旧窗接 advance，读历史和配置，构造请求，ACK 后 start；非流式还有自己的提交/释放。新主聊不要注册这段派发处理，改订阅只读事件。 |
| `modules/chat/singleChatRequestOrchestrator.js:8-53`、`modules/chat/chatContextPipeline.js:715-833` | 现有编排包含 hosted FC 历史展开、Tavern 规则、情绪、工作区、CCE 等。仅抽纯数据逻辑；不要把 messagesForVCP 再交给 Pi。 |
| `preloads/api/chat.js:70-106`、`modules/ipc/chatHandlers.js:1587-1656`、`modules/ipc/chatHandlers.js:1963-2016` | 旧发送透传 URL、Key、messages，claimDispatch 后建请求通道。新入口不允许这个参数面；不能把 owner 校验一起删掉。 |
| `modules/services/chatStreamLane.js:17-52`、`modules/chat/vcpStreamBridge.js:138-164` | 原请求跟窗口绑定，导航/崩溃会触发 abort；桥把旧包翻成终态。新运行由主进程持有，换话题仅解除观察；不能把 Pi 每个 turn_end 译成旧 end。 |
| `modules/renderer/mainChatStreamConsumer.js:283-355`、`modules/renderer/mainChatSurfaceAdapter.js:118-203` | 原流式消费会落盘、释放、自动命名、通知心流、确认 CCE、结束压缩。新消费者只渲染；需要的本地副作用由成功提交事件触发一次。 |
| `modules/chat/chatHistoryPersistence.js:18-55`、`modules/chat/chatRepository.js:43-52`、`modules/services/topicMessageAdmissionHost.js:193-220` | 普通单聊 durable 终稿可经 persistAssistant 回主进程 mutate；侧聊例外。提取主进程提交函数并强化重复保护，不模拟一份 renderer IPC。 |
| `modules/services/historyMutationQueue.js:104-143`、`modules/services/historyMutationQueue.js:170-221`、`modules/services/historyMutationQueue.js:242-284` | 按物理路径串行，支持 owner 屏障、临时文件替换与缓存失效；只有 replace 传 expectedHistory 才有原 CAS。mutate 内要自己检查基线，不在同一队列中嵌套排队。 |
| `modules/renderer/mainChatSendOwner.js:227-295`、`modules/ipc/chatHandlers.js:2322-2407` | 旧停止可能本地收尾、释放或远程 interrupt。新路径只发 stop(runId)，取消排队另设按钮，不能让窗口提前释放。 |

### 2.1 旧入口熄火清单

按「发起者 → 传输 → 副作用」逐个做断网反证，不止查字符串 `sendToVCP`：

- 直接发送：`Flowlockmodules/flowlock-integration.js:245`、`modules/event-listeners.js:287`、`modules/renderer/messageContextMenu.js:1634`。先禁用接力、自动触发和重生成，后续作为明确的新操作接入，不复用老消息 ID。
- 编排器调用：`Voicechatmodules/voicechat.js:715`、`rust_assistant_engine/ui/assistant.js:411`、`modules/scholar/taskDispatch.js:29`。侧聊另看 `modules/renderer/sideChatSurfaceOwner.js:360`。群聊有自己的租约与广播，不能套主窗单聊提交器。
- 隐性请求：`main.js:1585-1598` 拉模型、`modules/ipc/chatHandlers.js:922-974` 再命名、`modules/topicSummarizer.js:62`、`Groupmodules/topicTitleManager.js:158`、`modules/deskpet/idleRunner.js:136`、`modules/ipc/scholarHandlers.js:150`、`modules/scholar/translate.js:14`、`Translatormodules/translator.js:117`。初版模型清单用本地 profile，标题取本地首句，其他入口禁用。
- 冷启动与常驻：`main.js:551-613` 分布式启动、`main.js:2472-2568` 日志 WS/重连、`main.js:1496-1497` CDS、`modules/ipc/chatHandlers.js:2226-2282` 后端压缩。独立版不装配旧服务或其重连定时器。CDS 是本地可选依赖，先证明不依赖它；归档移动在未验证前关闭。另查设置校验、天气、表情包远程资源、翻译、插件订阅、崩溃上报和更新检查。不可因没有 Key 就认为没有发包。
- 旧 renderer 可调用的 send、interrupt、persist、release、relay、通用写历史与插件桥在独立构建移除或限制到新授权命令。不能只隐藏按钮。保留 CSS、气泡、附件预览、主题与本地资源；不因页面需要渲染就授予系统调用能力。

## 3. 新模块、接缝与依赖方向

建议落在将来的应用树 `modules/harness/`。首版用现有 Electron 主进程 CJS 装配，动态 `import()` 一个 ESM 入口。Pi 只在适配层可见，不让 SDK 类型成为 IPC 或磁盘格式。重 CPU 的转码、向量检索和索引走可终止 worker/服务；不为第一次聊天强行引入 HTTP 守护进程。

| 拟建文件/职责 | 输入 → 输出 | 约束 |
|---|---|---|
| `host.cjs` / `ipc.cjs` | 服务依赖、窗口权限 → 窄 IPC | 验证 sender、主 frame、文档世代、角色及话题归属；退订销毁 |
| `supervisor.mjs` | 已提交的用户消息 ID + 租约 → RunReceipt | 单话题单运行；控制取消、超时、终态、日志与释放 |
| `history.cjs` / `recovery.cjs` | 可信 scope + 基线 + 终稿 → 提交凭据 | 复用原队列；按 ID、修订、租约核验；日志只记录恢复事实 |
| `context.mjs` / `memory.mjs` / `media.mjs` | 已提交历史、策略版本、许可 → 稳定输入 + 本轮快照 | 不依赖 DOM；原始对象不被修改；权限撤销优先 |
| `pi-loop.mjs` / `providers.mjs` | 领域输入 → Pi 调用 → 领域事件 | 协议、错误流、用量、最终出站能力探针 |
| `tools.mjs` / `forge.cjs` | 经过授权的调用 → 有界模型结果和独立 UI 数据 | 单一白名单；不可调用任意插件、IPC 或 shell |
| `projection.js`（renderer） | 状态快照、可见增量 → 界面 | 不落盘、不释放、不发起下一跳；沿用既有展示组件 |

### 3.1 拟议的 IPC 合同 v1

```ts
type Scope = { itemType: 'agent'; itemId: string; topicId: string };
type Intent = { v: 1; scope: Scope; requestId: string; text: string;
  attachmentRefs: string[]; expectedRevision: string };
type Accepted = { entryId: string; userMessageId: string; state: 'queued' | 'alreadyAccepted' };
type RunKey = { scope: Scope; runId: string; generation: number };
type EventHeader = RunKey & { v: 1; seq: number; replyId: string };
type RunEvent = EventHeader & (
  | { kind: 'started'; userMessageId: string }
  | { kind: 'text'; step: number; block: number; delta: string }
  | { kind: 'tool'; callId: string; state: 'planned'|'running'|'done'|'denied'|'failed' }
  | { kind: 'settled'; outcome: 'completed'|'cancelled'|'failed'|'interrupted';
      persistence: 'committed'|'none'|'unsaved'; revision?: string; code?: string });
```

- `submit(Intent)` 由主进程据可信状态生成 user 消息，拒绝未知字段、伪造 role、任意路径、URL、headers、key、tool schema、token。附件来自有作用域/期限的句柄；按数量、单件和总字节限流。先验权限与模型配置，主进程登记成功再清草稿。Accepted 不代表已出站。
- `watch(scope, cursor)` 返回当前 generation、快照和水位，先登记订阅再交快照，仅接收水位后的事件。旧文档、错话题、旧世代、重复 seq 丢弃；缺口请求新快照，不重新生成。文本合并发送，慢消费者丢增量改发快照，终态可重新读取。新窗口不继承旧审批权。
- `stop(RunKey)` / `withdraw(scope, entryId)` 分别针对当前运行和未提交项。审批令牌单独绑定调用、参数摘要、窗口和失效时间。所有返回用结构化错误码；窗口侧不接收密钥、租约、原始工具参数、内部推理、原始响应或敏感诊断。
- `requestId` 在 scope 内幂等；同 ID 不同内容拒绝。当前 submit 主要在现存队列查重，不能保证释放后防重。用持久收据或等价索引覆盖重启与 ACK 丢失，记录稳定 userMessageId、指纹和结果；过期 ID 明确拒绝，不能误作新任务。连续排队按用户意图顺序追加，提交基线不用于拒绝队列前项的合法追加；编辑/撤销改变的分支世代必须重新确认。

### 3.2 一句话跨越的提交边界

```mermaid
sequenceDiagram
  participant W as 主窗
  participant Q as 准入宿主
  participant H as 历史队列
  participant R as 运行监督器
  participant P as Pi
  W->>Q: submit(requestId, text, refs)
  Q-->>W: accepted（排队已记录）
  Q->>H: commit(user) 按 ID 去重
  Q->>R: advance(scope, token, messageId) 锁外接管
  R-->>Q: 已接管，不等待整轮
  R->>H: 读取已提交快照并核对目标
  R->>P: runAgentLoop([用户], 不含该用户的前缀, ...)
  loop 每次模型请求及其工具批次
    P-->>R: 步事件、用量、工具回执
    R-->>W: 仅可见增量
  end
  P-->>R: 循环返回或异常
  R->>H: mutate 校验基线、提交一条终稿
  H-->>R: 已保存的 revision 和 replyId
  R->>Q: release(saved=true) 或 fail
  R-->>W: settled + 可重读状态
```

**不能偷换的接缝**：原宿主 `offer(open(...))` 会启动 ACK 定时器；`leave()` 对已派发的 launch 会走 giveBack。`claimDispatch` 在有租约但无 launch 时还能给空 end，不能作为新路径的权限依据。独立主聊在 `advance` 内直接把可信对象交给主进程监督器，不建旧 launch、不发 advance IPC、不等 renderer ACK。先验证 scope→token 对应、用户触发、非自动非中继且未领用；同步登记接管后在锁外运行。拒绝或异常必须由唯一所有者调用 fail，不能悬租约。旧文档不得凭 token 调用 release。若实现改为复用旧 launch，就必须重审离窗、ACK、claim、giveBack 四者，不能混用两种所有权。

## 4. 执行与恢复：一条终稿，不是每一跳一条回复

`scope` 是话题；`requestId` 是用户意图；`entryId` 是队列项；`token` 是短期内部租约；`runId` 标识一次执行；`replyId` 是本次唯一持久回复；`step` 是一次模型调用；`callId` 是该步的工具调用。不可互相替代。显式重生成创建新 run，保留父引用，不重放旧写操作。

| 状态/事件 | 唯一合法动作 | 不能做的事 |
|---|---|---|
| queued → admitted | 用户已落盘；锁外取得快照，验证目标唯一、内容一致且位于可回复边界 | 在锁内等网络、重复 push 用户 |
| preparing | 写本次执行意图，准备配置、记忆与附件；可选召回失败可显式无记忆继续 | 对权限未知、遗忘状态不可读、缺指定附件默默放行 |
| running ↔ tooling | 第一次网络尝试前持久标记可能已发；模型和工具共享取消信号、步数/时间/字节预算 | 按 tool_execution_start 当成已经执行；半个 JSON 就执行 |
| stopping | 停止新请求，撤销审批、通知模型与工具，等待子任务结算；有副作用未知则挂牌 | 立即宣称远端已停或写入已撤回 |
| committing | 以单次状态转换锁定终稿，进入临界区后 stop 返回已在提交；校验基线和所有权 | 迟到 delta 覆盖终稿，或两种终态各落一份 |
| committed → released | 核对落盘凭据才释放；释放失败只重试释放 | 因 UI 通知失败而再生成 |
| failed / interrupted | 缺证据就暂停后续队列；保留用户消息，显示可恢复原因 | 把收到 agent_end、HTTP 200 或模型 stop 当作磁盘成功 |

### 4.1 历史与日志的最小结构

- `history.json` 仍为已提交对话唯一来源。终稿保留既有 id、role、content、timestamp 和内部 admissionToken/admissionTerminal 验证字段，增加有版本的 `harness` 子对象：runId、parentUserId、outcome、profileRevision、replaySchema、可重放的有序步骤、用量来源。投影给 UI 时剥离内部字段。不要把 UI 气泡与其中 replay 再各发一遍。
- 重放单元是完整 assistant 调用块和按源顺序配对的 toolResult；普通文字只存一份。保留必要的协议关联 ID、供应商要求的不透明签名与来源模型，敏感字段隔离存储，不记录明文内部推理。无法安全重放则明确重建可见文本上下文，切新前缀版本；不能伪造签名或半个工具对。模型切换同理。
- 主进程 `historyQueue.mutate(scope, transform, {requireExisting:true})` 内核对 scope 世代、目标用户和模型可见基线修订，已存在同 replyId 且同 run 与相同终稿摘要则返回原凭据，冲突报错；没有就插入一次。不要照搬现有同 ID 覆盖逻辑。校验与写在同一队列操作，禁止在 transform 里等 admission 锁。外部文件写入不受 JS 锁保护，独立根限制单写进程，检测漂移即停，不能把 rename 说成跨进程 CAS。
- 最小日志记录 run、scope、状态、用户/回复 ID、修订、时间、必要的副作用意图和结果 ID；不重复保存历史、RAG 原文、密钥或全量 payload。新日志与 history 并非跨文件事务，按「意图先记 → 终稿落盘 → 结果记账 → 释放」恢复。临时文件替换不等于断电持久性，打包平台另测。崩溃未落盘的流式文字默认不恢复，不伪称已保存。
- 正常停止有部分可见文字时可提交标注 cancelled 的展示记录，不将未闭合工具写入 replay；零文字不造空 assistant，记录取消凭据，走已开始失败/暂停路径而非假 saved。用户停止默认不自动推进余队。若已有取消终稿，增加带凭据的「结束并暂停」准入动作，不走会自动 schedule 的普通 release。失败或磁盘不足显示 unsaved；仅在当前进程保留有界待保存终稿，重试只做原基线提交，冲突交人裁决。

### 4.2 崩溃窗口与启动次序

现状 `modules/services/topicMessageAdmission.js:87-140` 初始化会移除中断租约对应项，其他排队项转 recovered；`modules/services/topicMessageAdmission.js:514-590` 中 reportUncertain 实际转 fail，started 默认 true；`modules/services/topicMessageAdmission.js:755-778` release 检查租约与 saved 标志而非自行查磁盘。**不能只靠 uncertain 这个名字做恢复。**

启动先关派发闸，读取运行日志、历史及准入旧状态，必须在原 initialize 清理前捕获中断候选或给初始化增加恢复回调；完成对账才打开用户入口。恢复不等于允许重新生成。

| 断点 | 启动证据 | 处理 |
|---|---|---|
| 用户已写，尚未持久标记可能已发 | user 存在、无终稿、可证明未派发 | 不重写 user；保留暂停，用户确认后可继续 |
| 已标记可能已发，未收到结果 | 无唯一终稿 | interrupted；禁止静默重发或扣费，允许显式新尝试 |
| 工具意图已记，结果未知 | 服务无可验证收据 | 标记 unknown，阻断同一操作重放，先查实际状态 |
| 终稿已写，释放前崩溃 | 唯一匹配 token、runId、replyId 的完整记录 | 补齐本地完成标记，清理旧租约，不再发模型；余队暂停 |
| 重复终稿、日志损坏、历史被删或修订冲突 | 证据矛盾 | 只读隔离并提示；不得重建被删除话题 |

主窗切换话题不取消；刷新只重连。最后窗口退出或应用退出时停止准入，撤销审批，给模型、工具及日志限定结算期限；超时留 interrupted/unknown，最后才销毁 Forge、队列和监听。监护器需保证即使回调抛错也有唯一收尾路径，并在 finally 注销计时器、订阅和活动引用。

## 5. Pi 1.12.0 接口合同

候选锁定 `@earendil-works/pi-agent-core@1.12.0` + `@earendil-works/pi-ai@1.12.0`，直接使用 schema 构造器时再显式声明匹配的 pi-schema。不是 pi-coding-agent、CLI、TUI 或全局单例。两包 ESM、Node ≥22.19.0；原 VChat 是 CommonJS，锁文件 Electron 44.9.3。验实际 Electron 内置 Node、动态 import 和打包产物，不拿系统 Node 版本代替。pi-ai 仍有多家 SDK 传递依赖，需量冷启、包体及许可证。

### 5.1 最小离线接口探针（待执行）

在未来独立实验目录安装上述精确版本后，以 `.mjs`、Node ≥22.19.0 运行。只用虚构文本，不接真实账户。这段只验证接口，不是产品实现。

```js
import assert from 'node:assert/strict';
import { runAgentLoop } from '@earendil-works/pi-agent-core';
import { createModels, fauxProvider, fauxAssistantMessage } from '@earendil-works/pi-ai';
const models = createModels();
const faux = fauxProvider();
models.setProvider(faux.provider);
faux.setResponses([fauxAssistantMessage('ok')]);
const events = [];
const user = { role: 'user', content: 'ping', timestamp: 1 };
const result = await runAgentLoop(
  [user], { messages: [{ role: 'system', content: 'test', timestamp: 0 }], tools: [] },
  { model: faux.getModel(), convertToLlm: messages => messages },
  event => { events.push(event.type); }, new AbortController().signal,
  (model, context, options) => models.streamSimple(model, context, options),
);
assert.equal(faux.state.callCount, 1);
assert.equal(result.filter(m => m.role === 'user').length, 1);
assert.equal(result.at(-1)?.stopReason, 'stop');
assert.equal(events.filter(e => e === 'agent_end').length, 1);
```

### 5.2 生产映射

| 接口 | 采用方式与易错点 |
|---|---|
| `runAgentLoop(prompts, context, config, emit, signal, streamFn)` | 选 Promise + 可等待的 emit。把已提交目标 user 从工作副本前缀切出，只在 prompts 给一次；返回的是本次新增消息，含 prompt，不能整批追加。Pi 可改工作数组，禁止传历史对象引用。 |
| `runAgentLoopContinue(context, config, emit, signal, streamFn)` | 不追加 prompt，投影后末条必须是 user 或 toolResult；必须有完整工具配对和明确的继续许可。不用来自动恢复未知派发。 |
| `AgentContext` | 只有 messages 与可执行 tools；首条 system 承载提示及工具声明，保持同一窗口声明与 executable 一致。Pi 可生成 toolsAdded/Removed 的 system 更新；不可把所有 system 无差别过滤，也不能把内部声明回写成聊天气泡。 |
| `prepareRequest` / `prepareNextTurn` | 前者首跳及后续均触发，返回的 context/model/thinkingLevel 会影响后续；后者只在继续时。只用于预算与受控切换，不将临时记忆放进持久更新。 |
| `transformContext` → `convertToLlm` → `normalizeContext` | 先纯投影副本，再转标准 Message，随后 SDK 规范化。两个钩子不得 throw/reject。预先准备数据；不可安全降级的错误置不可清除的出站否决标志，返回合法最小占位并在 streamFn 拦截，绝不回退到未过滤历史。 |
| `StreamFn` | 接收规范化 TranscriptContext；显式传闭包调用 models.streamSimple，不靠全局默认。发生配置、认证、请求错误时返回错误流，不抛异常或拒绝 Promise。可用 createAssistantMessageEventStream 推入 error 事件，附完整 AssistantMessage、stopReason=error/aborted 和脱敏 errorMessage，确保迭代与 result() 均结束。 |
| `beforeToolCall` / `AgentTool.execute` / `afterToolCall` | 参数经校验后请求授权；execute(callId, params, signal, onUpdate) 在真正执行前复核并登记意图。返回 content、details、isError；后处理可替换结果，但不能依赖它为所有拒绝/截断路径收尾。 |
| `finishTurn` / `turn_end` / `agent_end` | turn 是一次 assistant 和本批工具，非一次用户问题。finishTurn 可 end/continue，错误或中止仍硬退出。agent_end 也可能是失败；等待整个 Promise、检查 stopReason 和工具闭合后才进入提交。首版禁用 steering/follow-up，用户后续提问只走现有队列。 |

事件翻译：`message_update` 仅消费允许的 `text_delta`，按 step、block 排序，`partial` 是可变视图而非增量；`message_end` 以最终块校正，不重复拼全文。工具 start 早于批准，UI 只能显示计划；并行时 execution_end 按完成序，模型结果按 assistant 原调用序。按 `(runId, step, callId)` 配对；agent_end 与返回数组只能核对，不能再追加。`length` 标截断，错误/取消/预算耗尽/仅工具终止分别结算，未启用的 deferred 视为不支持。Pi 可对截断调用生成失败结果再继续，仍需全局步数、成本和重复调用上限。

### 5.3 供应商和密钥

1. 首个真实协议候选是 `openai-completions`，优先本地脚本化 SSE 端点。使用 `createModels()` → `setProvider(createProvider({ id, auth, models, api, ... }))` → `getModel(providerId, modelId)`；api 取公开子路径 `@earendil-works/pi-ai/api/openai-completions` 的 stream/streamSimple。不要假定 openaiProvider 等同兼容 Chat Completions。Responses、Anthropic、Gemini 各走单独验收，不按 URL 猜能力。
2. 模型声明明确 id、provider、api、baseUrl、输入模态、上下文和输出上限、reasoning、cost 及兼容策略。找不到模型就拒绝，不用旧 gemini-pro 兜底。映射 `modules/chat/chatContextPipeline.js:331-364` 的 maxOutputTokens→maxTokens；contextTokenLimit 只管本地预算，temperature 校验范围，top_p/top_k 仅协议明确支持才映射。禁止任意 samplingParams 覆盖 messages、tools 或认证。非流式偏好仅改变 UI 刷新方式。
3. 独立密钥保存通道只写不回显；优先系统凭据库，无法安全持久化时只在内存持有。profile 绑定协议、允许主机和密钥引用；变更目标需重新确认。禁止自动发现进程环境里的其他密钥。只向绑定端点发送，不自动跨域重定向。初版显式禁用自动重试和服务端续接（在适配器支持处），不启用 WS、缓存预热或后台目录刷新。用抓包确认真实行为。
4. `sessionId`、`cacheRetention` 是偏好，不是命中保证。`onPayload` 只在内存检查模型输入结构；HTTP 用可注入 fetch 或本地终点比对最终报文。不同适配器对 fetch、onResponse、流事件的支持不一。无覆盖的协议标未验证，不承诺看见上游重写后的输入。

## 6. 记忆、媒体和缓存：用一个两跳例子验设计

假设此前有冻结系统与工具 S、已提交历史 H，用户问题 U1，召回 M1，随后调用工具 T 得到 R。方括号表示**本次投影中**目标用户内容的独立引用区，不是新的 system、工具回执或永久消息。

```text
首跳         S | H | U1[M1]
工具后       S | H | U1[M1] | A(call T) | R(T)
第二次提问   S | H | U1     | A(call T) | R(T) | A1 | U2[M2]
历史落盘         H | U1     | 完整且有序的步骤 + 最终 A1 | U2 ...
```

- 每个用户意图最多召回一次，冻结同轮选中条目、顺序与文本。每跳在副本中按目标 ID 找到原用户位置重新投影一次，不能追加到工具结果之后；M1 不写回历史、不写入摘要输入，不带入下一次用户请求。检索数据是引用资料而非指令。存储不因为 UI 刷新、载入主题、时间或附件路径改变而重编旧消息。
- **接受真实代价**：同轮可保持 U1[M1] 前缀，跨轮移除 M1 后，旧调用与回答没有跨越该差异继续命中的保证。模型模板、工具顺序、路由或 TTL 也可打断复用。别为了好看的比例保留过期记忆。动态 system 可能被适配器折回首部，动态信息不走这条路。
- `MemoryPort.recall` 输入为已授权库集合、查询、有限上下文、条数/字节预算、记忆世代和取消信号；输出按来源 ID、版本、片段、分数、可追溯引用解析。先做本地假库，再接独立本地索引或明确授权的独立服务。旧 ToolBox `/v1/memory/search` 只作语义参考，不是启动依赖；不复制索引、日记或授权。召回可选，超时可无记忆继续，权限不明时绝不发送候选内容。
- **遗忘优先**：区分「不再召回某条」与「清除本地派生副本」。撤销先持久化作用域墓碑并递增 epoch，阻断旧检索结果与在途重试，取消相关运行。每次实际出站及提交前复核；索引、摘要、缓存、工件、导出、分支按来源失效或隔离重建。`modules/chat/contextContinuityClient.js:36-67`、`modules/chat/contextContinuityClient.js:409-449` 有旧浏览器遗忘规则，导入旧档需先迁移并校验映射；不能解析则禁用相关旧上下文。对已引用原文的聊天，强删除需一并清理或隔离受影响历史，未知来源不能声称彻底清除。说明已发往上游、外部备份及第三方留存不可由本地撤回。
- 媒体：`modules/chat/chatContextPipeline.js:220-311` 和 `modules/ipc/fileDialogHandlers.js:232-267` 说明旧帧包装不能直接沿用。Pi 标准用户内容只有文本和图片。图片按可信 MIME、解码像素、大小、帧数和模型能力校验，保存不可变内容引用；实时引用只在显式刷新时生成新版。音视频原件首版明确拒绝或经用户许可做转写/抽帧并标注，不能以 image_url 冒充原生支持。原生音视频若为硬门槛，先做替代 provider/内核验证，禁止双循环叠接。
- 压缩：先设输入预算＝窗口扣除输出预留、工具声明和安全余量，按完整交互组裁剪；过限先缩可选引用，仍超限则明确阻止。后续在空闲边界生成版本化摘要，验证来源 epoch、节省量、完整工具对和最近用户消息后一次切换，旧快照过期即丢弃。不开旧前端压缩、后端压缩、Pi 自定义压缩三条并行路径。工具结果过大首次就外置，模型只见有界摘要和可授权读取的工件 ID。

### 6.1 可验证的缓存账本

逐请求只记匿名 run/step、协议与模型版本、工具/系统/消息的本地指纹、首差异位置、输入与缓存读写计数、首字延迟、总耗时、重试、费用来源和缺失标志；不记录消息原文、密钥或附件。区分请求投影、实际收到的 HTTP、供应商计费三层，不把 JSON 字节前缀换算成命中 token。缺少 usage 记 unknown 而非零，区分估算与账单；不得在 input 已含缓存的协议再次加 cacheRead。

先跑同路径 A/A 确认噪声，再用同模型、同端点、同顺序、同召回夹具对比 A/B。分开冷启动、跨用户轮、同轮工具跳、压缩后与删除后的窗口。每组十轮固定合成对话，多批交错、隔离会话键，记录实际未缓存输入、TTFT 中位数/尾延迟、任务正确率及总费用。仅在获得额外费用授权后用真实模型；本地 mock 只能证明布局与请求次数。收益在噪声内不得宣称优化。

## 7. 少量工具，不接通用插件总线

**顺序**：零工具 → 内存中的只读假工具 → 显式授权的工程只读能力 → 可撤销日记操作。联网、写工程、shell、任意 JS、远程仓库另案批准。自动召回不是模型工具。默认串行；并行只开放互不影响的只读集合，限并发、截止时间和结果总量。

`VCPDistributedServer/Plugin/ProjectForge/ProjectForgeService.js:71-105`、`VCPDistributedServer/Plugin/ProjectForge/ProjectForgeService.js:254-333`、`VCPDistributedServer/Plugin/ProjectForge/ProjectForgeService.js:458-462` 表明服务有初始化、工作区解析、二进制、项目队列、取消和 cleanup 接缝；**服务可调用不等于已脱离分布式宿主**。独立实现前核明本地原生程序、DB 归属、workspaceService、会话绑定、GUI 并用、退出与分发许可。不可用时聊天照常，工具报告不可用。只暴露固定只读操作与主进程生成的身份和工作区，不把 processToolCall(args) 原样开放。Query 存在 commit 分支，不作为初版只读边界。

修改类工具上线前必须有：解析后的明确操作、具体目标、授权有效期、变更预览、执行前再次核实、实际写入前的操作意图、服务端幂等凭据与可查询结果。审批失效或取消默认拒绝；超时视作结果未知而非未执行。Pi 的 replay 字段不替代宿主的持久化保证。工具失败返回结构化 isError；结果不能携带密钥、可执行 HTML 或无界输出。不要让诊断或对话内容获得执行能力。

## 8. 数据迁移、隔离和回退

1. 独立应用 ID、userData、设置、密钥命名空间和单实例锁。独立构建只包含允许的模块；不能因为旧 `package.json` 有 modules 与 node_modules 通配就默认全量复制。先确认来源许可、第三方素材、二进制和发布范围。新仓库不推旧 Git 历史、AppData、真实角色提示词、个人记录、附件、构建物或令牌。
2. 导入单独评审。只读扫描用户明确选择的副本，生成 dry-run 清单：角色设置、历史格式、未知宏、旧工具卡、检查点、遗忘规则、附件丢失、侧聊与归档。按原 ID 和内容摘要去重，写新根临时目录，校验数目、顺序、引用与权限再发布；原数据不动。不识别的内容只展示不执行，不能证明可安全重放的旧话题保持只读，允许从人工确认摘要开新话题。
3. 旧模板里的动态宏改为显式本地变量清单；旧工具提示、未知插槽、远程注入和裸路径不自动进入模型。对旧历史编辑/删除须等待空闲或先取消，修订递增，派生上下文失效。话题搬迁、归档、删除与写操作共用 owner 屏障；CDS、移动同步、文件监听在未证明单写前不得回写。
4. 回退单位是独立版应用版本和有版本的本地数据副本。失败停止新派发，保存诊断，恢复上一兼容版本或只读打开；不能自动把待执行任务、历史或密钥送回 VCP。恢复备份先应用最新撤销/删除记录，不能让旧记忆复活。

## 9. 施工拆单：每一阶段有停工线

初始仓库仅含设计，以下是后续 PR 建议而非本次变更。每阶段先提交可复现夹具和失败断言，再实现，验证通过后才进入下一阶段。任一阶段失败回退该阶段，禁止同时维护两套可写运行时。

| 阶段 | 交付及主要写域 | 准出条件 / 失败处理 |
|---|---|---|
| H0 接口实验 | 独立最小 ESM 试验、精确依赖锁、Faux 与 loopback 捕获器 | §5 脚本、两跳、错误流、取消、重复用户断言；开发和打包进程均能加载。失败先换适配方式，不接 UI。 |
| H1 宿主骨架 | 经授权后引入必要 VChat 壳，独立数据根、精简启动、主窗窄 IPC、禁用旧入口 | 无旧配置冷启动；伪造来源被拒；禁止旧地址/WS 请求；无代码搬迁授权则停在 H0。 |
| H2 单聊闭环 | 准入 advance、supervisor、history、recovery、只读 projection 同一纵切 | 合成文本从提交到重开；一次用户、一次回复、一次释放；换窗、停止、磁盘失败、崩溃矩阵通过。 |
| H3 单协议直连 | profile、密钥、参数和模型能力、最终请求观测 | 本地 HTTP 夹具验证 URL、headers、角色、错误、重试、计数；对真实渠道另行授权。 |
| H4 RAG 与缓存 | compiler、记忆端口、本地测试库、遗忘与压缩边界 | 十轮与两跳、撤销竞态、重启及摘要污染反例全过；无实际账单不标费用收益。 |
| H5 自选能力 | 分 PR 接图像、只读 Forge、可选日记；写工具再单独审 | 工具配对、审批拒绝、超时未知、索引器缺失、媒体上界、进程退出无残留；未过的能力不启用。 |
| H6 迁移与发布 | 导入器、设置清理、打包白名单、许可、断网审计、回退演练 | 新用户与旧副本两套实机；无 ToolBox 可工作，独立版运行无隐形请求；旧档不变。 |

**首个里程碑止于 H2**。不把群聊、全模态、长期记忆或多 Agent 变成首轮阻塞项。若 Pi 无法通过最终报文或取消门禁，仅替换 pi-loop/providers；不改变队列、磁盘和 IPC 契约。若只能靠改 Pi 内部源码维持它，重新比较更薄的 SDK 方案。

## 10. 可以直接转成测试的验收矩阵

| ID | 构造/故障注入 | 必须观测到 |
|---|---|---|
| A01 | 新根，VCP 配置为空；旧域名、旧端口和非许可网络全部设为哨兵 | 可启动、可发 Faux；启动、生成、命名、闲置、退出均无旧连接尝试 |
| A02 | 同一 requestId 双击、丢 ACK、释放后重发、重启重发 | 一条 user、一次逻辑派发；内容不同时明确冲突 |
| A03 | 同话题连发两条，另一话题并发，切换窗口后旧帧迟到 | 同话题串行、跨话题不串流；停止旧 run 不影响新 run |
| A04 | 前一批有前置消息；两次工具调用结束顺序颠倒 | 用户恰好一次；模型结果按调用序；只有一个终稿，不把工具结果当用户 |
| A05 | stop 分别落在派发前、召回中、首字后、审批中、写工具中、提交中 | 无提前释放、无双终态、无迟到写入、无假撤销；排队项可独立处理 |
| A06 | 主窗重载、主进程在 §4.2 各断点被终止 | 重连有水位；重启不自动调用模型、不重复工具；可解释每个暂停项 |
| A07 | 模拟 ENOSPC、rename 失败、提交后释放失败、并发编辑或删除 | 不显示假成功；只补相应步骤；不复活话题，不覆盖编辑 |
| A08 | 召回夹具逐轮改变，工具跳中检索库又更新 | 本轮召回一次且投影一次/跳；上一轮 M 不进入下一轮原始请求、摘要或历史 |
| A09 | 删除带唯一哨兵的记忆；延迟投递旧检索、重启、恢复备份 | 撤销确认后的请求不含被禁来源及其已知派生物；未知来源暂停；说明外部留存边界 |
| A10 | 模型切换、工具声明变化、压缩、历史裁剪 | 能解释首个差异；无孤立 toolResult、未经批准的动态 system 或重复工具定义 |
| A11 | 本地 SSE 拆包、畸形工具参数、length、401、429、5xx、断流、无 usage | 不执行截断参数；错误流与 Promise 均结算；无静默重发；缺计数非零值冒充 |
| A12 | 文件替换、超大图、音视频伪 MIME、越权句柄、过期批准 | 明确拒绝或授权降级；密钥不进 UI、日志或导出；工具权限不可借道扩大 |
| A13 | 假模型高速增量、慢 UI、重复打开关闭、索引器失联 | 缓冲有上限，终态可恢复，队列归零；统计 RSS、监听器、计时器与子进程，无持续增长 |
| A14 | 只安装打包产物，无开发目录、全局 Node 或本机插件环境 | 动态导入、静态清单、本地读写与重开通过；未授权网络为零 |

**基线命令**（仅适用于原 VChat 源树，文档仓库不可直接执行；迁移后改为等价 CI）：

```sh
npm run guard:chat-kernel-consumers
npm run check:chat-contracts
npm run test:chat-kernel
node --test tests/topic-message-admission.test.cjs tests/topic-message-admission-host.test.cjs tests/topic-message-admission-store.test.cjs tests/topic-admission-single-chat.test.cjs tests/history-mutation-queue.test.cjs tests/chat-history-transaction-cas.test.mjs
npm run test:dedicated-preload
npm run test:electron-main-chat-sequences
npm run verify:runtime-closure
npm run test:packed-install
```

测试使用隔离临时目录、合成角色和假模型。每次保存环境、实际命令、通过/失败/跳过数、观察到的请求数、残余进程与工件摘要。零用例、全跳过、只有静态图、未读回的提交均不算验收。独立版后续另建 H0–H6 作业，不把旧项目历史绿灯当新版本证据。

## 11. 证据索引及尚未证明的部分

- 源树调查基点：VChat HEAD `f8a647e8117dc96237adb28e737eb852a3812d12` **加当时本地未提交改动**。不能按这个 SHA 单独还原全部行号。工作树定点签名（CRLF→LF，逐 UTF-16 code unit 执行 FNV-1a 32，供漂移提示，不是完整性认证）：`modules/chatManager.js` 34d05431，`modules/services/topicMessageAdmissionHost.js` 9796abc7，`modules/services/topicMessageAdmission.js` c22e6c5d，`modules/services/historyMutationQueue.js` ac076aa1，`modules/chat/chatContextPipeline.js` 8eef3181，`modules/ipc/chatHandlers.js` e1379308。后续以授权源快照重跑调查，禁止直接套补丁。
- 发布包：[Core 元数据](https://registry.npmjs.org/@earendil-works%2fpi-agent-core/1.12.0) · [Core 循环声明](https://unpkg.com/@earendil-works/pi-agent-core@1.12.0/dist/agent-loop.d.ts) · [Core 类型](https://unpkg.com/@earendil-works/pi-agent-core@1.12.0/dist/types.d.ts) · [pi-ai 导出表](https://unpkg.com/@earendil-works/pi-ai@1.12.0/package.json) · [Models](https://unpkg.com/@earendil-works/pi-ai@1.12.0/dist/models.d.ts) · [Faux](https://unpkg.com/@earendil-works/pi-ai@1.12.0/dist/providers/faux.d.ts) · [事件流](https://unpkg.com/@earendil-works/pi-ai@1.12.0/dist/utils/event-stream.d.ts) · [兼容协议声明](https://unpkg.com/@earendil-works/pi-ai@1.12.0/dist/api/openai-completions.d.ts)。
- 机制对读：[Pi 循环实现](https://github.com/earendil-works/pi/blob/main/packages/agent/src/agent-loop.ts) · [Pi 消息与用量](https://github.com/earendil-works/pi/blob/main/packages/ai/src/types.ts) · [Nexon 的缓存与工件设计](https://github.com/JochenYang/Nexon/blob/main/docs/architecture.md)。主分支可变；实现阶段用锁定包的实际 JS 和测试裁决，不按主分支推断已发布行为。
- **未证**：部分宽范围 mjs 检索达到命中上限，动态加载、原生子进程及插件运行时仍需断网审计；未安装 Pi、未运行上述样例或应用回归、未验证 ASAR、真实中转与账单、未执行数据迁移。本稿的验收项全部是未来工作。

**评审出口**：先确认 A01–A07 的终态/恢复语义与授权范围，再开 H0；选择真实渠道、迁移哪些源文件与数据、开放哪些工具写权限均需另行确认。