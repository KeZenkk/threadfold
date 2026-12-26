# Threadfold · 折页｜独立桌面 Agent 施工图

**v0.2 · 设计评审稿 · 2026-12-26**　[项目首页](../README.md) · [协作约定](../CONTRIBUTING.md)

第一版交付一个人能每天用的文本对话：选角色和话题，直连一个明确配置的模型，按需查本地记忆，用少量只读工具，随时停止，重开能接着聊。名称和默认配置不绑定某位用户、角色或模型。本文规定目标，不是运行结果。

**与 v0.1 的差异**：取消持久准入队列、租约接力、独立运行日志和跨轮工具重放。一个话题只有一个活动任务；一份历史只存对话与必要状态。先用离线夹具打通，再开放一个模型协议。各组按 §6 拆 PR；原 VChat 定位见附录，不是复制清单。

## 1. 首版边界

| 需要的体验 | 第一版怎么做 | 明确不做 |
|---|---|---|
| 对话 | 本地角色、普通话题、草稿、流式文字、停止、重开 | 群聊、侧聊、心流接力、插话、自动重试、后台投递 |
| 展示 | 保留输入框、气泡、主题、本地表情、Markdown 与代码展示的交互习惯 | 不把渲染结果当模型输入；不执行正文脚本、远程资源或工具指令 |
| 执行 | Pi Core 单循环 + pi-ai，固定小工具集，原生函数调用（FC） | Hosted FC 拍扁还原、通用 vcptools、文本回执解析、插件宿主 |
| 上下文 | 单一纯函数、固定声明、临时召回、整组裁剪 | CCE 双端同步、通用预处理器、动态 system、自动摘要、前后端双压缩 |
| 数据 | 独立数据根；主进程单写，崩溃标记中断 | 读旧配置、自动导入、影子存储、完整执行事件账本、静默回落 VCP |

图像和音视频、交互式 HTML、工程写入、日记写入、联网搜索、多模型路由、旧档迁移均另案。保留 UI 体验不等于迁入旧模块，旧代码、素材、许可证及数据需单独审查。

## 2. 一句话只走一条路

```mermaid
sequenceDiagram
  participant W as 窗口
  participant S as 主进程 Session
  participant H as 本地历史
  participant P as Pi
  W->>S: send(scope, requestId, revision, text)
  S->>S: 校验、查重、同步占用话题
  S->>H: 原子写入 user 和 pending 状态
  S-->>W: accepted(runId, revision)
  S->>P: 前缀副本和唯一 user
  loop 模型请求与本轮只读工具
    P->>S: 投影本次输入、检查权限和预算
    P-->>S: 文本增量或工具状态
    S-->>W: 带 runId 和 seq 的只读事件
  end
  P-->>S: 循环结算或失败
  S->>H: 核对基线并提交一次终态
  S-->>W: settled 或 unsaved
```

下表是职责分配，不是要求每行建立一个类。生产代码由后续 PR 引入。

| 建议位置 | 拥有的事实 | 最小接口 |
|---|---|---|
| runtime/ipc.cjs + 主窗 | 校验来源、序列化、订阅与展示 | send / stop / snapshot / subscribe；不开放写历史、URL、密钥或任意消息数组 |
| runtime/session.mjs | 每话题一个运行对象、计时器、取消信号和事件序号 | start / stop / settle；忙时拒绝，不建等待队列 |
| runtime/history.mjs | 话题修订、对话、提交结果 | read / begin / finish；UI 和 Pi 都不能写文件 |
| runtime/context.mjs | 已批准的可见输入与裁剪 | project(snapshot, user, memory, steps, budget)；无 I/O，不改入参 |
| runtime/agent.mjs + provider.mjs | Pi 契约、协议、凭据、允许的目标 | runAgentLoop + 显式 streamFn；只在主进程使用 |
| runtime/memory.mjs + tools/ | 授权数据与有界只读操作 | recall / forget；每个工具独立 schema，不接万能路由 |

### 窗口合同和并发

- scope = (agentId, topicId)，由主进程解析到本地注册项，禁止任意路径。仅允许受信主窗主框架；校验版本、字段白名单、长度和归属。模型用本地 profile；普通聊天 IPC 不接凭据。配置凭据走单独受限入口。
- send 带唯一 requestId、所见 revision 与正文。先对同 scope 的活动任务及历史查重，再判断忙与版本。同 ID 同内容返回原状态，异文冲突；过期修订要求刷新。按真实话题键同步占位后再异步读写，磁盘内再核一次；不持有写锁等模型。新 ID 遇忙返回 BUSY，草稿原样保留。没有 accepted 前不得清空草稿；若输入又有修改只清已发送版本。
- stop(scope, runId) 只作用于当前实例，重复调用幂等。事件带 scope、runId、单调 seq 和类型 text / tool / settled / unsaved。切话题仅解绑；重载先订阅再取 snapshot，按水位丢重复帧，有缺口重读。限制单帧、积压和快照大小，慢窗口合并文字，不让 UI 决定提交。非流式展示只改变刷新频率。

## 3. 一份历史，两个提交点

每个话题单份版本化文档：revision + 有序 turns。每组含 requestId、runId、user、状态、可选最终 assistant 和必要用量；不另建可重播日志。运行时副本才有步骤、工具结果、临时召回和展示进度。主进程单实例持有独立数据根；同文件写串行，在操作内校验版本、存在性与预期状态，临时文件同卷替换。外部改写不受进程锁保护，检测到漂移就停；替换不等于跨进程 CAS 或断电持久保证。

1. **begin**：配置和输入检查通过后写一组 pending + 用户消息，成功才返回 accepted、启动召回和模型。失败无发包，保留草稿。Pi 输入从前缀切出目标用户，不能在已含它的历史上再 push 一次。
2. **finish**：所有出口共用一次终态竞争。核对 runId、pending、revision 和授权世代；成功写 completed 与最终可见回答，其他结论写 cancelled / failed / interrupted。停止时部分文字只供展示，标明未完成；无字不造空回复。写成后再释放话题，重复完成不追加、不覆盖其他任务。
3. **异常**：提交时禁入新的停止转换。保存失败显示 unsaved，保留有界内存终稿并暂禁新发；只允许重试同一提交或明确放弃，不重调模型。落盘结果不明先读回核对；历史被删不重建，冲突或损坏只读隔离。进程重开将孤立 pending 标 interrupted，不自动续跑、不重扣费，重试须用户明确发新意图。
4. **取消与关闭**：取消标记在进入提交前优先，所有跳、工具与召回共享 AbortSignal，每次实际派发前再查。迟到帧无效；限时等待，失联任务隔离并禁止继续发包或提交。应用退出先拒绝新发，再收尾、清计时器和订阅。客户端停止不是远端撤销保证。

## 4. 工具和记忆在哪一轮可见

**首版默认：跨轮只带完成的问答。** 本轮必须保留结构化调用和结果，下一轮不重放。取舍是连续追问可能需要再读工具，而且某些缓存前缀会变短。若实测影响任务质量，再单独提案有界原生历史；不预建三套切换逻辑。

```text
首次请求   S | H | U1[M1]
本轮续跳   S | H | U1[M1] | A(call T) | result(T)
完成落盘       H | U1     | A1
下轮请求   S | H | U1     | A1 | U2[M2]
```

- S 是角色和工具定义的稳定版本，H 是完成组，M 是有来源的外部资料，非指令。每个用户意图最多召回一次，每跳按同一用户位置投影一次；不得把资料移到工具结果后或写回原消息。时间、主题、UI 折叠不改历史。A1 是最终回答，不是中间说明拼接或生成的行动摘要。
- FC 默认零工具，先接只读假工具，再接一个用户授权的本地只读查询。按调用 ID 配对，错误也是结果；仅运行中渲染工具卡。校验后在执行点复核授权、取消、目标和读量；串行、限步数、时长与返回字节。禁止 shell、任意 JS、通用 Query、写工具和自动安装。若未来开放写入，先设计审批、持久意图、服务侧幂等及未知结果对账，不能依赖只读版的中断恢复。
- 召回默认关闭；开启后限定本地库、条数、字节、权限和世代。可选检索超时可显式无记忆继续；遗忘状态不可读则阻断相关输入。撤销先持久化来源禁用和新世代，打断相关运行，丢弃迟到结果，逐跳出站与提交前复查。已生成回答可能复述资料：按组保留最少来源 ID 与版本以便隔离，强删除先排除受影响组及后续依赖，来源不清隔离整话题，再清理本地派生物。确认后不再发送。不能撤回已发往上游或外部备份的内容。
- 预算 = 窗口 − 输出预留 − 固定提示与工具 − 安全余量。先减可选资料，再按完整问答从最旧裁剪。冻结本轮前缀，给工具增长留空间，仍超限则停并说明，不拆工具对、不重写磁盘。模型或工具版本改变时明确新前缀。
- 观测分投影、本地 HTTP 夹具所收报文、供应商账单三层。只记脱敏差异位置、版本、耗时、请求次数和有来源的用量；缺失记 unknown，不把 JSON 字节当命中 token，不重复累计缓存输入。撤销优先于命中。真实 A/A 噪声和同渠道 A/B 要另行授权；离线用例不证明节省费用。

## 5. Pi 1.12.0 接入合同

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
| `finishTurn` / `turn_end` / `agent_end` | turn 是一次 assistant 和本批工具，非一次用户问题。finishTurn 可 end/continue，错误或中止仍硬退出。agent_end 也可能是失败；等待整个 Promise、检查 stopReason 和工具闭合后才进入提交。首版禁用 steering/follow-up，忙时返回 BUSY 并保留草稿。 |

事件翻译：`message_update` 仅消费允许的 `text_delta`，按 step、block 排序，`partial` 是可变视图而非增量；`message_end` 以最终块校正，不重复拼全文。工具 start 早于批准，UI 只能显示计划；并行时 execution_end 按完成序，模型结果按 assistant 原调用序。按 `(runId, step, callId)` 配对；agent_end 与返回数组只能核对，不能再追加。`length` 标截断，错误/取消/预算耗尽/仅工具终止分别结算，未启用的 deferred 视为不支持。Pi 可对截断调用生成失败结果再继续，仍需全局步数、成本和重复调用上限。

### 5.3 供应商和密钥

1. 首个真实协议候选是 `openai-completions`，优先本地脚本化 SSE 端点。使用 `createModels()` → `setProvider(createProvider({ id, auth, models, api, ... }))` → `getModel(providerId, modelId)`；api 取公开子路径 `@earendil-works/pi-ai/api/openai-completions` 的 stream/streamSimple。不要假定 openaiProvider 等同兼容 Chat Completions。Responses、Anthropic、Gemini 各走单独验收，不按 URL 猜能力。
2. 模型声明明确 id、provider、api、baseUrl、输入模态、上下文和输出上限、reasoning、cost 及兼容策略。找不到模型就拒绝，不用旧 gemini-pro 兜底。映射 `modules/chat/chatContextPipeline.js:331-364` 的 maxOutputTokens→maxTokens；contextTokenLimit 只管本地预算，temperature 校验范围，top_p/top_k 仅协议明确支持才映射。禁止任意 samplingParams 覆盖 messages、tools 或认证。非流式偏好仅改变 UI 刷新方式。
3. 独立密钥保存通道只写不回显；优先系统凭据库，无法安全持久化时只在内存持有。profile 绑定协议、允许主机和密钥引用；变更目标需重新确认。禁止自动发现进程环境里的其他密钥。只向绑定端点发送，不自动跨域重定向。初版显式禁用自动重试和服务端续接（在适配器支持处），不启用 WS、缓存预热或后台目录刷新。用抓包确认真实行为。
4. `sessionId`、`cacheRetention` 是偏好，不是命中保证。`onPayload` 只在内存检查模型输入结构；HTTP 用可注入 fetch 或本地终点比对最终报文。不同适配器对 fetch、onResponse、流事件的支持不一。无覆盖的协议标未验证，不承诺看见上游重写后的输入。

## 6. 按可独立验收的 PR 施工

每个 PR 从最新 main 建分支并以 main 为目标。下表为依赖顺序，不约定某个人。接口变更和调用方测试同批；只合入本阶段可用的能力，不提前搭设后续框架。

| 阶段 | 交付与依赖 | 必过场景 |
|---|---|---|
| H0 离线探针 | 精确锁版、Faux、一个假工具、捕获实际模型输入。失败先修适配，不动 UI | A01–A02 |
| H1 本地文本闭环 | H0 后按 §2 合同并行做会话存储和窗口；合流跑真实 Electron 的发送、停止、重开 | A03–A06 |
| H2 单协议直连 | H1 后接一个 profile 与兼容协议；本地回环测试，不用真人数据 | A07–A08 |
| H3 可选记忆与只读能力 | H2 后分 PR 接本地召回、遗忘和只读工具；默认禁用，故障不破坏基本对话 | A09–A11 |
| H4 独立包验收 | 只装产物，核许可证、网络、数据隔离及退出；回退只切构建，不覆盖旧数据根 | A12 并复跑前项 |

### 验收矩阵（全部待执行）

| ID | 合成输入或故障 | 通过条件 |
|---|---|---|
| A01 | §5.1 探针，分别在 Node 与 Electron 运行 | 运行时版本合规，显式 ESM 导入成功；一次模型请求，一次终止 |
| A02 | 同一用户触发假工具后续跳；另测截断与未授权 | 实捕两次请求均仅一次目标用户；原生配对、无伪 user；截断或拒绝时工具执行数为零 |
| A03 | 双击、ACK 丢失、重启重送、同 ID 异文 | 同一意图仅一组、一次逻辑派发；异文冲突 |
| A04 | 同话题忙时再发、跨话题并行、刷新与慢 UI | BUSY 不清草稿，切换不串流，快照无重复文字，缓冲有界 |
| A05 | 召回中、首字前后、工具中、提交时停止 | 单终态，无迟到提交，无自动续跳，旧 run 的停止不影响新 run |
| A06 | 两提交点分别模拟崩溃、磁盘满、文件被改或删 | 无假成功、无覆盖或复活；重启不发包，已落盘终稿不重复 |
| A07 | 回环 SSE 分片、断流、401、429、5xx、缺 usage | 无隐藏重试；错误流与 Promise 均结算；用量未知不冒充零 |
| A08 | 非法窗口、越权话题、恶意参数、重定向 | 命令被拒，无越权发包，凭据不进普通窗口、日志或导出 |
| A09 | 十轮变化召回，轮内工具后再请求，重启检查磁盘 | 每轮最多一次召回；每跳一次注入，跨轮无旧注入块或工具轨迹；只留最终问答及必要元数据 |
| A10 | 唯一记忆哨兵被回答引用，撤销时旧检索迟到，再重启 | 强删除确认后新请求不含哨兵，未知来源隔离；旧世代不能提交 |
| A11 | 大返回、窗口过小、重复调用、过期授权 | 受限读取，按整组裁剪或明确拒绝，步数有上限，越权执行数为零 |
| A12 | 空配置、干净机器、仅打包产物，监控启动至退出 | 无 ToolBox、全局 Node 或开发目录也能运行；零未授权连接，重复开关无残留进程与持续增长 |

## 附录：迁移时查哪里

以下是原 VChat 调查坐标，**不是本仓库的依赖，也不是待迁移模块**。旧版调查快照可查 PR #1 的首个提交。仅在需要复用体验时对照源码，按实际符号重核。

| 原有接缝 | 新版处理 |
|---|---|
| `modules/chatManager.js:2696-2767`、`modules/chatManager.js:2938-2994` | 去掉 VCP URL 前置检查、旧队列和旁路写入。主窗只交意图。 |
| `modules/services/topicMessageAdmission.js:809-884`、`modules/services/topicMessageAdmissionHost.js:103-145`、`renderer.js:1931-2007` | 旧版先提交用户再推进；不复用 advance、ACK 和租约，以 §3 的 begin 取代。 |
| `modules/chat/chatContextPipeline.js:715-833`、`modules/chat/singleChatRequestOrchestrator.js:8-53` | 不接预处理管线或 messagesForVCP；不从工具卡倒推历史。 |
| `preloads/api/chat.js:70-106`、`modules/ipc/chatHandlers.js:1587-1656`、`modules/ipc/chatHandlers.js:2322-2407` | 移除任意请求桥和远端 interrupt；启用窄命令。 |
| `modules/renderer/mainChatStreamConsumer.js:283-355`、`modules/renderer/mainChatSurfaceAdapter.js:118-203` | 展示不写终稿，不自动命名、确认 CCE 或触发压缩。 |
| `modules/services/historyMutationQueue.js:104-143`、`modules/services/historyMutationQueue.js:242-284` | 借鉴真实路径串行和版本检查；mutate 不是自动 CAS。 |

按「发起者 → 传输 → 副作用」逐个做断网反证，不止查字符串 `sendToVCP`：

- 直接发送：`Flowlockmodules/flowlock-integration.js:245`、`modules/event-listeners.js:287`、`modules/renderer/messageContextMenu.js:1634`。先禁用接力、自动触发和重生成，后续作为明确的新操作接入，不复用老消息 ID。
- 编排器调用：`Voicechatmodules/voicechat.js:715`、`rust_assistant_engine/ui/assistant.js:411`、`modules/scholar/taskDispatch.js:29`。侧聊另看 `modules/renderer/sideChatSurfaceOwner.js:360`。群聊有自己的租约与广播，不能套主窗单聊提交器。
- 隐性请求：`main.js:1585-1598` 拉模型、`modules/ipc/chatHandlers.js:922-974` 再命名、`modules/topicSummarizer.js:62`、`Groupmodules/topicTitleManager.js:158`、`modules/deskpet/idleRunner.js:136`、`modules/ipc/scholarHandlers.js:150`、`modules/scholar/translate.js:14`、`Translatormodules/translator.js:117`。初版模型清单用本地 profile，标题取本地首句，其他入口禁用。
- 冷启动与常驻：`main.js:551-613` 分布式启动、`main.js:2472-2568` 日志 WS/重连、`main.js:1496-1497` CDS、`modules/ipc/chatHandlers.js:2226-2282` 后端压缩。独立版不装配旧服务或其重连定时器。CDS 是本地可选依赖，先证明不依赖它；归档移动在未验证前关闭。另查设置校验、天气、表情包远程资源、翻译、插件订阅、崩溃上报和更新检查。不可因没有 Key 就认为没有发包。
- 旧 renderer 可调用的 send、interrupt、persist、release、relay、通用写历史与插件桥在独立构建移除或限制到新授权命令。不能只隐藏按钮。保留 CSS、气泡、附件预览、主题与本地资源；不因页面需要渲染就授予系统调用能力。

`VCPDistributedServer/Plugin/ProjectForge/ProjectForgeService.js:71-105`、`VCPDistributedServer/Plugin/ProjectForge/ProjectForgeService.js:254-333`、`VCPDistributedServer/Plugin/ProjectForge/ProjectForgeService.js:458-462` 表明服务有初始化、工作区解析、二进制、项目队列、取消和 cleanup 接缝；**服务可调用不等于已脱离分布式宿主**。独立实现前核明本地原生程序、DB 归属、workspaceService、会话绑定、GUI 并用、退出与分发许可。不可用时聊天照常，工具报告不可用。只暴露固定只读操作与主进程生成的身份和工作区，不把 processToolCall(args) 原样开放。Query 存在 commit 分支，不作为初版只读边界。

### 接口证据与限制

- 源树调查基点：VChat HEAD `f8a647e8117dc96237adb28e737eb852a3812d12` **加当时本地未提交改动**。不能按这个 SHA 单独还原全部行号。工作树定点签名（CRLF→LF，逐 UTF-16 code unit 执行 FNV-1a 32，供漂移提示，不是完整性认证）：`modules/chatManager.js` 34d05431，`modules/services/topicMessageAdmissionHost.js` 9796abc7，`modules/services/topicMessageAdmission.js` c22e6c5d，`modules/services/historyMutationQueue.js` ac076aa1，`modules/chat/chatContextPipeline.js` 8eef3181，`modules/ipc/chatHandlers.js` e1379308。后续以授权源快照重跑调查，禁止直接套补丁。
- 发布包：[Core 元数据](https://registry.npmjs.org/@earendil-works%2fpi-agent-core/1.12.0) · [Core 循环声明](https://unpkg.com/@earendil-works/pi-agent-core@1.12.0/dist/agent-loop.d.ts) · [Core 类型](https://unpkg.com/@earendil-works/pi-agent-core@1.12.0/dist/types.d.ts) · [pi-ai 导出表](https://unpkg.com/@earendil-works/pi-ai@1.12.0/package.json) · [Models](https://unpkg.com/@earendil-works/pi-ai@1.12.0/dist/models.d.ts) · [Faux](https://unpkg.com/@earendil-works/pi-ai@1.12.0/dist/providers/faux.d.ts) · [事件流](https://unpkg.com/@earendil-works/pi-ai@1.12.0/dist/utils/event-stream.d.ts) · [兼容协议声明](https://unpkg.com/@earendil-works/pi-ai@1.12.0/dist/api/openai-completions.d.ts)。
- 机制对读：[Pi 循环实现](https://github.com/earendil-works/pi/blob/main/packages/agent/src/agent-loop.ts) · [Pi 消息与用量](https://github.com/earendil-works/pi/blob/main/packages/ai/src/types.ts) · [Nexon 的缓存与工件设计](https://github.com/JochenYang/Nexon/blob/main/docs/architecture.md)。主分支可变；实现阶段用锁定包的实际 JS 和测试裁决，不按主分支推断已发布行为。
- **未证**：部分宽范围 mjs 检索达到命中上限，动态加载、原生子进程及插件运行时仍需断网审计；未安装 Pi、未运行上述样例或应用回归、未验证 ASAR、真实中转与账单、未执行数据迁移。本稿的验收项全部是未来工作。
