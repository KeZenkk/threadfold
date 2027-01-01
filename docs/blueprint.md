> 历史设计记录，旧接口不再维护。现行实现见 [Fold](../modules/fold/)，开发入口见[装配说明](native-handoff.md)。

# Threadfold · 折页｜独立桌面 Agent 施工图

> 历史设计记录。旧主窗已移除，其中的桌面路径和命令不再适用。当前入口见[桌面开发说明](native-handoff.md)。

**v0.4 · 2026-12-27**　[项目首页](../README.md) · [协作约定](../CONTRIBUTING.md)

**交付的是换用独立内核的 VChat 主窗。** 从原有 HTML、样式和组件迁移，不从纯文本演示页重画。用户在熟悉的角色栏、话题列表和消息区里聊天，能预览附件、打开工作区侧栏。主进程持有历史，Pi 只跑本轮；一个话题一个活动任务，不恢复旧队列、租约接力或跨轮工具重放。

**当前进度**　默认入口已切到迁入主窗，按话题授权的在线模型、关键词或 VCP 单库召回、只读笔记和旧上下文隔离均已接入。实现见[内核指南](agent-kernel.md)。[主窗验收](u01-review.md)仍缺迁移时同源原版对照，H4 尚缺干净机器实测。下文保留施工顺序与验收标准。

## 1. 首版边界

| 需要的体验 | 第一版怎么做 | 明确不做 |
|---|---|---|
| 对话 | 本地角色、普通话题、草稿、流式文字、停止、重开 | 群聊、侧聊、心流接力、插话、自动重试、后台投递 |
| 展示 | 迁入 VChat 布局、主题、本地表情、输入框、消息气泡、Markdown、高亮、公式与净化后的静态 HTML | 不把 DOM 当模型输入；不执行正文脚本、远程资源或工具指令 |
| 本地预览 | 附件预览、工作区选择与侧栏只读展示 | 不自动读入上下文、上传文件、启动终端或接入工程写操作 |
| 执行 | Pi Core 单循环 + pi-ai，固定小工具集，原生函数调用（FC） | Hosted FC 拍扁还原、通用 vcptools、文本回执解析、插件宿主 |
| 上下文 | 单一纯函数、固定声明、临时召回、整组裁剪 | CCE 双端同步、通用预处理器、动态 system、自动摘要、前后端双压缩 |
| 数据 | 独立数据根；主进程单写，崩溃标记中断 | 读旧配置、自动导入、影子存储、完整执行事件账本、静默回落 VCP |

模型输入首版仍是文本。图像和音视频传给模型、交互式 HTML、工程写入、日记写入、联网搜索、多模型路由、旧档迁移另案。预览不等于发送。

## 2. 一句话只走一条路

```mermaid
sequenceDiagram
  participant W as 窗口
  participant S as 主进程 Session
  participant H as 本地历史
  participant P as Pi
  W->>S: send(scope, requestId, revision, user)
  S->>S: 校验、查重、同步占用话题
  S->>H: 原子写入 user 和 pending 状态
  S-->>W: accepted(runId, revision)
  S->>P: 前缀副本和唯一 user
  loop 模型请求与本轮只读工具
    P->>S: 投影本次输入、检查权限和预算
    P-->>S: 文本增量或工具状态
    S-->>W: 通知状态变化，窗口按修订号取快照
  end
  P-->>S: 循环结算或失败
  S->>H: 核对基线并提交一次终态
  S-->>W: 通知结算或未保存，窗口重读快照
```

下表是职责分配，不是要求每行建立一个类。现有骨架与目标接口的差异由对应阶段补齐。

| 建议位置 | 拥有的事实 | 最小接口 |
|---|---|---|
| runtime/ipc.cjs + 主窗 | 校验来源、序列化、订阅与展示 | send / stop / retry / snapshot / subscribe；不开放写历史、URL、密钥或任意消息数组 |
| runtime/session.mjs | 每话题一个运行对象、计时器、取消信号和事件序号 | send / stop / retry / snapshot；忙时拒绝，不建等待队列 |
| runtime/history.mjs | 话题修订、对话、提交结果 | read / begin / finish；UI 和 Pi 都不能写文件 |
| runtime/context.mjs | 已批准的可见输入与裁剪 | project(snapshot, user, memory, steps, budget)；无 I/O，不改入参 |
| runtime/agent.mjs + provider.mjs | Pi 契约、协议、凭据、允许的目标 | runAgentLoop + 显式 streamFn；只在主进程使用 |
| runtime/memory.mjs + tools/ | 授权数据与有界只读操作 | recall / forget；每个工具独立 schema，不接万能路由 |

### 窗口合同和并发

- scope = (agentId, topicId)，由主进程解析到本地注册项，禁止任意路径。仅允许受信主窗主框架；校验版本、字段白名单、长度和归属。模型用本地 profile；普通聊天 IPC 不接凭据。配置凭据走单独受限入口。
- send 带唯一 requestId、所见 revision 与正文。先对同 scope 的活动任务及历史查重，再判断忙与版本。同 ID 同内容返回原状态，异文冲突；过期修订要求刷新。按真实话题键同步占位后再异步读写，磁盘内再核一次；不持有写锁等模型。新 ID 遇忙返回 BUSY，草稿原样保留。没有 accepted 前不得清空草稿；若输入又有修改只清已发送版本。
- 主窗聊天只用 `desktop/preload.cjs` 的 `window.fold`：`send(scope, requestId, revision, user)`、`stop(scope, runId)`、`retry(scope, runId)`、`subscribe(fn)` 和 `snapshot(scope, revision)`。stop 只中止当前运行，retry 只重试保存，均不得再次派发。
- `fold:changed` 是可合并的失效通知，不是逐字流。先订阅再取快照，每个 scope 同时最多读一次，读取中又收到通知则再读。按 scope 隔离，切回主动刷新，销毁时退订。相同 revision 可省略 turns，但仍要用最新 live 替换活动气泡；live 为 null 时移除，终稿只读 turns，不拼接两份。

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
- 当前版本只在内存中授权，重启不恢复。召回默认关闭，每轮限一个来源，撤权使旧世代失效，迟到结果丢弃。普通撤权保留历史前缀。隔离旧上下文会排除本话题全部旧问答，保留本机记录。若将来允许跨重启恢复授权或选择性删除，需要持久化来源世代、追踪回答引用和后续依赖，来源不清时隔离整话题。无法撤回已发往上游或外部备份的内容。
- 输入预算 = 窗口 − 固定提示与工具 − 安全余量。先减可选资料，再按完整问答从最旧裁剪。冻结本轮前缀，给工具增长留空间，仍超限则停并说明，不拆工具对、不重写磁盘。模型或工具版本改变时明确新前缀。
- 观测分投影、本地 HTTP 夹具所收报文、供应商账单三层。只记脱敏差异位置、版本、耗时、请求次数和有来源的用量；缺失记 unknown，不把 JSON 字节当命中 token，不重复累计缓存输入。撤销优先于命中。真实 A/A 噪声和同渠道 A/B 要另行授权；离线用例不证明节省费用。

## 5. Pi 1.12.0 接入合同

骨架锁定 `@earendil-works/pi-agent-core@1.12.0` + `@earendil-works/pi-ai@1.12.0`，直接使用 schema 构造器时再显式声明匹配的 pi-schema。不是 pi-coding-agent、CLI、TUI 或全局单例。两包 ESM、Node ≥22.19.0；原 VChat 是 CommonJS，锁文件 Electron 44.9.3。验实际 Electron 内置 Node、动态 import 和打包产物，不拿系统 Node 版本代替。pi-ai 仍有多家 SDK 传递依赖，需量冷启、包体及许可证。

### 5.1 最小离线接口探针（接口示例）

仓内回归见 `scripts/pi-probe.mjs` 与 `npm run probe`。下面的示例安装上述精确版本后，以 `.mjs`、Node ≥22.19.0 运行。只用虚构文本，不接真实账户。这段只验证接口，不是产品实现。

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
2. 模型声明明确 id、provider、api、baseUrl、输入模态、上下文、reasoning、cost 及兼容策略。找不到模型就拒绝，不用旧 gemini-pro 兜底。不沿用 VChat 的输出额度，不向服务端传生成上限；contextTokenLimit 只管本地预算，temperature 校验范围，top_p/top_k 仅协议明确支持才映射。禁止任意 samplingParams 覆盖 messages、tools 或认证。非流式偏好仅改变 UI 刷新方式。
3. 独立密钥保存通道只写不回显；优先系统凭据库，无法安全持久化时只在内存持有。profile 绑定协议、允许主机和密钥引用；变更目标需重新确认。禁止自动发现进程环境里的其他密钥。只向绑定端点发送，不自动跨域重定向。初版显式禁用自动重试和服务端续接（在适配器支持处），不启用 WS、缓存预热或后台目录刷新。用抓包确认真实行为。
4. `sessionId`、`cacheRetention` 是偏好，不是命中保证。`onPayload` 只在内存检查模型输入结构；HTTP 用可注入 fetch 或本地终点比对最终报文。不同适配器对 fetch、onResponse、流事件的支持不一。无覆盖的协议标未验证，不承诺看见上游重写后的输入。

## 6. 按可独立验收的 PR 施工

**两人从 SHELL 和 REG 同时开工，第三人可直接认领 RENDER。** 分工与接口见 §6.4，认领示例见[协作约定](../CONTRIBUTING.md)。下表约束的是合入顺序，不要求下一位开发者等前一张 PR 合并才写代码。每个 PR 从最新 `main` 建短分支，目标均为 `main`。

| 阶段 | 交付与依赖 | 必过场景 |
|---|---|---|
| H0 离线探针 | 精确锁版、Faux、一个假工具、捕获实际模型输入。失败先修适配，不动 UI | A01–A02 |
| H1a 离线骨架 | H0 后用临时纯文本窗口验证会话、存储与受限 IPC。保留回归，不在这里扩建产品 UI | A03–A06 的离线用例，记录未覆盖项 |
| H1b 迁入主窗 | 沿用 H1a 的会话与 IPC，迁入原布局、样式、主题、角色与话题。第一批 PR 就包含原前端文件和来源表 | U01–U02 |
| H1c 接管交互 | H1b 后接草稿、流式气泡、富文本、附件预览与工作区侧栏，切换默认入口 | U03–U06；产品主窗复跑 A03–A06 |
| H2 单协议直连 | 仅在 H1c 通过后接一个 profile 与兼容协议；本地回环测试，不用真人数据 | A07–A08 |
| H3 可选记忆与只读能力 | H2 后分 PR 接本地召回、遗忘和只读工具；默认禁用，故障不破坏基本对话 | A09–A11 |
| H4 独立包验收 | 只装产物，核许可证、网络、数据隔离及退出；回退只切构建，不覆盖旧数据根 | A01–A12、U01–U06 |

### 6.1 VChat 前端迁移清单

下表左栏是原仓路径，`R/` 指 `modules/renderer/`，右栏目标均为规划。第一批从可复现的源提交提取文件，工作树增量单列，不复制用户数据。优先保留原 DOM、CSS 和纯展示逻辑；只在旧服务边界换实现。每批 PR 附源版本、原路径 → 目标路径、复用方式、改动说明和验证证据。不能复用某项时写明具体原因、替代及差异，不得默默删项。

| VChat 源文件和依赖 | 处置与目标 |
|---|---|
| H1b · `main.html`、`style.css`、`styles/ui-system/index.css`、`styles/compact-sidebar.css`、`styles/themes.css` 与 `styles/themes/` | **直接迁移**主窗结构到 `desktop/vchat/main.html`，样式按相对结构迁入。保留层叠顺序、主题变量、原选择器和本地图标；沿 link、@import、url() 补齐依赖，剔除无关插件与旧脚本入口。 |
| H1b · `modules/ui-system/theme-runtime.js`、`R/mainChatThemeOwner.js`、`modules/itemListManager.js`、`modules/topicListManager.js` | **改造复用**主题、角色和话题列表到 `desktop/vchat/`。去掉旧 electronAPI、自动未读和活动订阅。将 `desktop/main.cjs` 两个写死话题换成本地注册表；主进程提供受限的列表、新建和改名操作，按稳定 ID 校验归属，不以显示名拼路径。 |
| H1c · `R/mainChatDraftOwner.js`、`R/mainChatSendOwner.js`、`R/mainChatComposition.js`、`R/mainChatSurfaceAdapter.js` | **复用输入交互，替换发送与流桥**。从 `desktop/page.js` 提取 §2 的快照和草稿逻辑到 `desktop/vchat/`；不引入 chatOperation、vcpStreamBridge、侧聊分派或第二个发送监听。 |
| H1c · `modules/messageRenderer.js`、`R/contentPipeline.js`、`R/domBuilder.js`、`R/markdownPolicy.js`、`R/mathRenderer.js` | **拆出展示层**到 `desktop/vchat/render/`。保留 createMessageSkeleton、本地 marked、highlight、KaTeX 对应展示；不装配 hostedToolHistory、VCP 解析器与工具扫描。流中不执行不完整标记，最终 HTML 经允许列表净化后展示，禁用脚本、事件属性、嵌入文档和外部加载。 |
| H1c · `R/mainChatAttachmentOwner.js`、`R/attachmentSortable.js`、`R/sidePaneWiring.js`、`modules/ui-system/side-pane/side-pane-controller.js`、`styles/ui-system/side-pane-*.css` | **复用预览、排序、侧栏与标签**到 `desktop/vchat/`。剥离 sideChatWiring 和 sidePaneWorkspaceServices 的 Git、终端与后台服务。仅展示用户所选对象；主进程按授权句柄限制范围、类型与大小，撤销时释放预览，不接任意路径读取。 |
| H1c · `renderer.js`、`preload.js`、`modules/ipc/chatHandlers.js` | **不迁旧启动链**。由 Threadfold 主进程加载新主页，沿用沙箱和来源校验；目录与预览分别用专用受限接口，不给聊天命令扩权。原演示页 `desktop/index.html`、`desktop/page.js`、`desktop/page.css` 移入测试夹具或删除；同步切换 `scripts/smoke.cjs`。 |

**切换顺序**：H1b 用独立 Electron 测试入口打开迁入主窗，以合成消息展示气泡和输入区布局，角色与话题走真实本地注册表。生产入口不接受外部传入的页面路径。H1c 同一 PR 切换默认加载页、可信页校验和烟测入口，移除旧演示页的生产引用；回退只切版本，不改写数据根。

**随迁移保留许可信息**：VChat 根 LICENSE 为 [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/)。在许可覆盖的非商业用途中可直接复制和改编，随迁入内容保留上游署名、来源、许可链接和已有声明，标注修改，共享改编内容沿用相同许可。第三方字体、图标、库与素材按各自许可处理；不明确的单项先替换或隔离，不阻塞其他模块。

### 6.2 主窗验收（H2 前置）

| ID | 操作 | 通过条件 |
|---|---|---|
| U01 | 对照来源表，用同一组合成数据、窗口尺寸和缩放分别截取原版及迁入版，切换两套主题、收窄窗口 | 可追溯到原 HTML、CSS 与组件；角色栏、话题栏、气泡、输入区布局和主题切换可对照，差异逐项说明。仅相似截图不算迁移 |
| U02 | 两个角色下新建同名话题，改名、切换、重开，尝试访问不属于该角色的话题（用隔离测试目录） | 原 `#agentList`、`#topicList` 使用真实本地列表，名称持久，历史隔离，越权拒绝；固定两页不算通过 |
| U03 | 在 `#messageInput` 输入法选字、换行、发送、切页、停止、模拟保存失败后重试 | 不误发，忙时保留草稿；`#chatMessages` 只有一条对应终稿，重试只保存；重开与 history.json 一致 |
| U04 | 同一消息含 Markdown、代码、公式、静态 HTML、本地表情、脚本、远程图和伪工具标记；比较流中、结束和重开 | 安全内容正常显示，脚本、网络、工具调用均为零；历史与下一轮输入保持原文，不含渲染产物 |
| U05 | 在 `#attachmentPreviewArea` 预览、排序、移除本地图片；用 `#workspacePickerBtn` 切换只读工作区、打开标签再撤权 | 预览及侧栏可操作，撤权后旧句柄失效；无工程写入，捕获模型请求不含附件内容、路径或目录树 |
| U06 | 离线运行 `npm start` 与 Electron 烟测，记录实际加载页、网络和 IPC；复跑 A03–A06，尚无的外部阶段用合成故障夹具 | 两个入口均加载迁入主窗，旧桥不可调用，不启动旧服务，无外连或重复写入。附截图、请求捕获和测试结果，临时窗口通过不能替代 |

### 6.3 内核验收矩阵（按 PR 记录实测覆盖）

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

### 6.4 两到三人怎么并行

甲负责 VChat 主窗，乙负责主进程并兼集成，不另设协调岗。两人时甲做渲染、乙做预览；丙加入时优先接走 RENDER，再接尚未开工的 PREVIEW 界面。一次只认领一个在写的包，交接按包而不是按人重新切目录。

下表是工作包，不是六个岗位。`V/` 代表目标目录 `desktop/vchat/`，新目录和测试都是计划。源文件按 §6.1 迁入，来源表随各包提交，不集中争改同一张表。

| 包 / 合入阶段 | 主写人和文件 | 不等其他包时怎么测 | 合流条件 |
|---|---|---|---|
| SHELL / H1b | 甲：`V/main.html`、`V/style.css`、`V/styles/`、主题、`V/sidebar/` 和页面装配 | 从原主窗提取结构，用两角色同名话题和合成消息测布局、两套主题、窄窗；附来源对照 | 首个迁移 PR，U01；接 REG 后联验 U02 |
| REG / H1b | 乙：`runtime/registry.mjs`、目录专用 IPC、本地注册表测试 | 用临时数据根测新建、改名、重开、错归属拒绝，不依赖 DOM | SHELL 后接真实列表，同一 PR 跑 U02，复核 U01 |
| SEND / H1c | 甲：`V/composer/`、快照投影和页面绑定 | 替身模拟通知合并、切页迟到、忙碌、确认丢失及保存失败；检查草稿与输出消息序列 | 消费 REG 的 scope，联调 RENDER 后验 U03 |
| RENDER / H1c | 丙或甲：`V/render/` 及局部样式 | 独立 DOM 挂载点，输入相同键的活动稿、终稿和恶意标记，检查替换、净化和销毁 | 不依赖 SEND 即可测；接真实快照后验 U04 |
| PREVIEW / H1c | 乙：句柄、撤权及受限 IPC；`V/attachments/`、`V/workspace/` 由丙或乙独占 | 临时图片与目录；界面用假句柄测排序、关闭和撤权，主进程测越界与过期拒绝 | 同一 PR 换真实句柄，核对模型输入，验 U05 |
| JOIN / H1c | 乙：默认页、可信来源、旧演示页清理和 `scripts/smoke.cjs` | 保留旧烟测作基线，迁入页用独立测试入口；核对实际加载 URL | U01–U05 后按 §6.1 同批切换，验 U06 和 A03–A06 |

**公共文件只由一人改。** 甲维护主 HTML、全局样式和页面装配；乙维护 `index.cjs`、`desktop/main.cjs`、`desktop/preload.cjs`、`runtime/ipc.cjs`、`desktop/page.*`、依赖清单与锁文件、CI 和共享测试入口。其他人从公共文件提取逻辑时只读原件。需跨界联调时，文件负责人在同一 PR 补接线提交，连同调用方和测试一起审；不复制一份 preload，也不把临时替身挂到生产入口。测试与来源记录按包分文件。

#### 并行开发用的最小约定

先在认领记录里对齐下面的输入、返回值和失败样例，不等一个独立的框架 PR。用现有 JS、JSDoc 和合成数据即可。除 §2 的现有聊天桥外，以下是拟议的模块边界，不是已发布 API。

- **REG → SHELL**：列表返回角色 `{id, name}` 和话题 `{id, agentId, name, scope}`。`scope` 是主进程发放的非路径键，指向 §2 的角色与话题组合；改名不换键。同名可跨角色，错归属返回 `{error: 'FORBIDDEN'}`。界面只提交选择、新建或改名意图，不拼路径。
- **SEND → RENDER**：甲独占订阅和草稿，将快照投影为只读行 `{scope, runId, role, text, state}`。按 `(scope, runId, role)` 更新，`role` 为 user 或 assistant；用户行的 `state` 取该组 `status`；活动回答取 `live.phase`，已提交回答取 `completed`。取消、失败、中断在用户行旁显示状态说明，不伪造回答。渲染模块只接收挂载点和行列表，替换同键、移除缺失行，卸载时释放资源；不读 IPC、不写历史。
- **PREVIEW → 界面**：只交授权句柄、显示名和有界预览。撤权后拒绝旧句柄，丢弃迟到结果。预览不进 SEND 的 `user` 或 RENDER 的正文。

**共用一条快照样例**：同一 scope，`revision=1` 有一组 pending 和 `live.text='甲'` → 同修订省略 turns、`live.text='甲乙'` → `revision=2` 返回 completed、`assistant='甲乙'`、`live=null`。甲检查投影，渲染负责人检查 DOM，乙用真实 Session 核对快照。终态必须是一问一答，不能出现「甲甲乙」或第二个回答。另测切页后旧结果迟到。首个使用样例的 PR 由乙将共享数据放入 `test/fixtures/`，不连模型服务。

#### 合流与后续分工

```text
H1b  SHELL + REG → U01、U02
                      ↓
H1c  RENDER → SEND → U03、U04 ─┐
     PREVIEW ──────→ U05 ─────┴→ JOIN → U06、A03–A06 → H2
```

箭头表示验收依赖。PREVIEW 的界面和授权可以单测；U05 的请求捕获须等 SEND 接通。两人时先评审对方已就绪的 PR，再开始下一个包，避免各自等对方合并。

- **H1b**：SHELL 与 REG 并行开发，先合原主窗与来源表；REG 同批接上真实目录。独立测试入口由乙随 SHELL 提供，测试数据不算 U02。RENDER 可在独立挂载点同时开发，等 H1b 通过再合入。
- **H1c**：先合可独测的 RENDER，再接 SEND；PREVIEW 可独立准备。涉及同一入口的提交串行合入，每次基于最新主线重跑受影响用例。JOIN 之前默认页不变。**只有迁入主窗通过 U01–U06 和 A03–A06，才进入 H2。**
- **H2–H4**：空闲时可在本地用回环响应、合成记忆或假工具预研，不提前向主线接入服务或增加权限。H2 乙接协议、甲测失败交互；H3 甲做记忆撤销、乙做只读工具，分 PR；有丙时由丙补跨模块回归。H4 乙打包，另一人在干净环境复测。

## 附录：迁移时查哪里

§6.1 是必须落实的前端清单。以下坐标用于排除旧运行时依赖和旁路写入；按实际符号重核，旧版调查快照见 PR #1 首个提交。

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
- **证据边界**：#2 验证了离线探针与临时窗口，不是 U01–U06 的凭据。部分宽搜达到上限，动态加载和子进程仍需断网审计；打包、真实中转、账单与缓存命中尚未验证。
