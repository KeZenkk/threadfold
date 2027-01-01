> 历史设计记录，旧接口不再维护。现行实现见 [Fold](../modules/fold/)，开发入口见[装配说明](native-handoff.md)。

# H2 后端接口 · v1

> 历史设计记录。旧主窗已移除，其中的桌面路径和命令不再适用。当前入口见[桌面开发说明](native-handoff.md)。

[施工图 §5.3、A07–A08](blueprint.md) ｜ 桌面通过[隔离设置视图](chat-contract.md)启用共享服务，资料另按话题授权，不自动外发已保存的离线历史。应用默认仍走 Faux。自动化测试只用合成数据和本机回环；真实通道仅在使用者另行指定并授权后手动验证，禁止使用私人历史。

## 配置与凭据（Codex Astra · H2-A）

唯一写域 `runtime/model-profile.mjs`、`test/model-profile.test.mjs`。ESM，导出同步工厂 `createModelProfile(config, apiKey)`。输入是**可信主进程已明确批准**的目标，不接收 renderer 参数。精确字段如下，示例仅用于回环：

```js
const profile = createModelProfile({
  baseUrl: 'http://127.0.0.1:18080/v1', modelId: 'fixture-chat',
  contextWindow: 32768, temperature: 0
}, 'local-fixture-only');
```

- 仅普通数据对象。必需字段为 baseUrl、modelId、contextWindow；可选 temperature、modelIds（不重复且包含 modelId）、reasoningEffort（low / medium / high）。拒绝多余字段、访问器、非有限数。baseUrl 仅 HTTPS 或明确的 `http://127.0.0.1:端口/v1`（兼容输入 `http://localhost:端口/v1`，发现、授权与存储统一为 IPv4 回环地址，不解析该别名），路径固定 `/v1`（可有一个尾斜杠，输出去掉）；不含用户信息、转义、查询、片段、反斜杠和路径回退。modelId 为 1–128 位 ASCII 字母数字及 `._:/-`，首位字母数字。contextWindow 为至少 256 的安全整数，仅用于估算输入。旧版 `maxTokens` 仍按正安全整数且小于窗口校验，随后丢弃，不回写。首包与续跳均不传 `max_tokens` 或 `max_completion_tokens`，服务端决定输出长度；temperature 为 0–2。apiKey 为 1–4096 可见 ASCII 非空白字符，不读环境、不写盘。
- 返回冻结对象 `{ config, authorize, revoke }`，config 是上述规范化字段的冻结副本。`authorize(url)` 仅对字符串 `config.baseUrl + '/chat/completions'` 精确匹配返回 `Bearer <key>`，仅供请求出口调用，禁止打印/回显。`revoke()` 同步幂等，释放密钥引用，之后拒绝新授权；已发出的请求由调用方另用 AbortSignal 停止。配置变更必须重新授权，不复用旧凭据。
- 输入无效抛 `Error('INVALID_PROFILE')`，目标错或已撤销抛 `Error('FORBIDDEN')`。错误和可序列化对象不得带密钥。单测覆盖变异、错误目标、撤销、脱敏和无效参数。

## 执行与传输（溟月 · H2-B/C）

`runtime/agent.mjs` 导出 `createResponder(profile)`，返回可传给 `createSession(history, notify, execute)` 的执行器。原 `respond` 继续离线。一次运行输入 `{ history, runId, signal, delta }`，history 为已落盘 pending 的快照，delta 接收新增文本；成功返回 `Promise<string>` 完整终稿。Session 负责截止、取消、唯一提交和重试保存。只投影已完成问答和当前用户，不带草稿、预览及失败组。

模型出口仅支持 `openai-completions`，文本 SSE，固定 POST 到 `<baseUrl>/chat/completions`。默认无工具。禁用 SDK 重试、重定向、服务端续接和凭据回退。仅首跳收到明确 HTTP 503 时允许原包重试一次，重新授权，不重跑工具或快照。默认等 750 ms；Retry-After 支持整数秒和标准 HTTP 日期，至少等 250 ms，超过 10 秒、无效值或 x-should-retry: false 均不重发。只计一跳，重发时报告 attempts: 2，用量只取实收帧。断流或代理 200 错误帧不重发。禁止把上游响应体、原始异常、认证头放进历史或日志。缺失用量不得视为免费或缓存命中。A07/A08 使用本机 HTTP 服务核对最终报文与失败路径，不测试真实账单。

### 主进程接线与边界

以下为 H2-A 与 H2-B/C 合流后的调用示例，不是桌面默认启动代码。`profile` 来自上面的工厂，`history` 是独立的、已明确允许发送的测试话题，`notify` 是主进程通知函数。不要用已有离线话题做网络测试。

```js
import { createResponder } from '../runtime/agent.mjs';
import { createSession } from '../runtime/session.mjs';

const execute = createResponder(profile);
const session = createSession(history, notify, execute);
// 结束授权时先 profile.revoke() 阻止后续请求，另调 session.stop(runId) 停止在途运行。
```

- 桌面主进程可把 `{ bindRun }` 作为 `createSession` 的第三个参数。每轮在 `history.begin()` 前捕获具体执行器及在线授权世代。撤权覆盖 `starting` 和 `running`，同一份结果开始保存后只允许重试写入。公开 `stop` 只接受 `running`。
- F4 仅可信宿主可在 `bindRun()` 绑定同一世代的 `revoked: AbortSignal` 与 `ink: { capacity, mark_history, resend, adjacentUser }`，默认不绑定。`capacity` 为本话题保留的编码字节预算；两个同步策略分别收到 `{ runId, callId, tool }`，仅显式 `true` 允许保留或再次发送。只对确认支持相邻 user 的协议启用 `adjacentUser: true`，在可见的原问答后单列具名 `threadfold_ink` 资料，不并入用户原话。容量或窗口不足整条舍弃并计量。切授权/删除前撤销原世代，清掉已提交和待保存内容；`finish` 成功才生效，重试不执行工具。History v1 不变，关闭即清空，不支持持久化或 UI 读取。
- F2 仅可信宿主可为 `bindRun()` 返回值指定正安全整数 `continuations`（允许有补充或明确继续请求的批次数，默认关；不增加总预算）。`session.steer({runId,inputId,user})` 仅作用于该 Session 的 running Run，补充 ID 为 UUID。同 ID 同文复用 `{accepted:true,delivery}`，异文 `CONFLICT`；未授权或额度不足 `FORBIDDEN`，错轮 `STALE`。`await delivery` 得到 `{delivered:true}` 表示收到有效 SSE 响应头，不保证生成成功；未发为 `{delivered:false,user}`，已尝试出站但未确认则为 `{delivered:null,user}`。不自动重投。`session.requestContinuation(runId)` 仅请求合并到下一跳，布尔值不表示已发送。均不经 IPC 暴露，不写入历史或原始用户输入。
- `project(history, runId, config, snapshot?, tools = [], ink?)` 返回 `{ messages, prompt, cuts, transformContext?, dropOptional?, attachInk? }`。`prompt` 是原文；有资料时只在 Pi 的逐跳投影中替换本 Run 的输入对象，兼容单条 user。锚点缺失或重复时锁定 `failure: INVALID_PREFIX` 并禁止 POST。固定部分含 system、本轮原文（显式图片单独估算）与强制 `tail`。本地软预算按约四个 ASCII 或一个非 ASCII 码元计一单位，图片每张暂估 1600，另留协议及声明开销；不是分词或用量。窗口只影响整轮历史、可选召回和 ink 选择，裁剪记录的 bytes 不是 token。本轮原文、图片、角色、必带托盘和工具交换不因估算超窗拒发，实际限制取决于服务。超窗先整块舍弃 `optional`，再按时间从早到晚移除完整问答。跳过未完成组。无 config 时沿用 Faux 投影。
- 每次 POST 单独校验原始 `finish_reason`。终稿要求 `stop`，工具批次要求 `tool_calls`。`length` 对应 `OUTPUT_LIMIT`，后续 `stop` 不能覆盖。未知或冲突原因、结束后新增内容返回 `INVALID_STREAM`。允许相同的空结束帧及纯用量尾帧。
- `INVALID_PREFIX` 拒发。聊天 POST 交接本地流，独立 dispatcher 关闭等头和流空闲计时，保留连接限制、显式期限、手停和撤权。模型发现和工具超时不变。活动提示只显示等待、退避与实际思考事件的固定标签，首个可见正文或结束时清除。拒绝授权为 `FORBIDDEN`，非 200 为 `HTTP_<状态码>`，错误类型或无正文为 `INVALID_STREAM`。VCP 若以 HTTP 200 包装上游失败，按流事件 `vcp_incomplete: true` 或已知 VCP 错误帧 ID 拒绝为 `GATEWAY_ERROR`，不将该帧正文交给窗口，不匹配普通回答中的错误字样。无结构标志的代理改写不能据此识别。只接收 `stop` 且具有有效正文的终稿。Pi 单独返回的 `thinking` 块不展示、不写历史、不进跨轮请求或统计摘要；同轮工具续跳见下节；仅 `text_delta` 参与流式展示，仅 `text` 块组成最终正文。不依据正文标签猜测块类型。中途取消、断流、截断、只有推理而无正文、工具调用或未知块均不作为成功回答。Session 可在失败轮持久化已展示的 `partial`，只向窗口传递白名单故障码，不泄露内部错误。
- 执行器仍只返回文本。主进程可按 H2.6-B/C 接收独立诊断；不是计费接口，不使用 SDK 补出的零值。
- `node --test test/model-profile.test.mjs test/chat-provider.test.mjs test/session.test.mjs test/snapshots.test.mjs test/topic-sessions.test.mjs`：用实际 `createModelProfile` 与合成凭据核对回环报文、故障、撤销后零新增请求、错误目标拒绝和历史脱敏。

### 同轮工具续跳（主进程显式启用）

- 桌面 `TopicModel` 按授权变化构建执行器，每次接纳输入时绑定该版本。`snapshot(signal, user)` 收到已核对的 pending 原文。选中的召回来源每轮只求值一次，等待完成后以 `optional` 交给投影，不重新解释模板。`read_note` 只读单独授权的内存快照。两者可分别撤权。普通撤权重建前缀观测基线，保留已有问答。
- `createResponder(profile, prompt?, onReport?, abilities = [], fold?)` 第四参数仅由受信主进程提供：`{ id, version, manual, loaded = false, readers = [] }` 的数组。空目录不声明工具；非空仅声明 `vability` 与已装载包。`list` 列获准引用与版本，`get` 取手册，`load` / `unload` 按 `ref` 在下一自然跳换装。本轮换装不改变其他 Run 或原授权。已授权的笔记首跳显式装载；被动召回授权独立。活动包合计最多 16 个 `{ name, description, parameters, read(args, signal) }`。parameters 用 Pi schema；read 是宿主负责授权的只读函数，不是沙箱，返回非空文本，最多 64 KiB，必须响应取消。不会从 IPC、角色卡、配置或工具文本加载函数。默认桌面仍离线。
- F6 仅可信宿主可将 `runtime/adapters/project.mjs` 的 `projectAbility({ projectId, todo?, goal, constraints, scope, signal, snapshot })` 作为已授权能力注入本次 `createResponder`。标识与范围是非空字符串，约束是字符串。换模型、清空或更换工程须撤销旧 signal 并重新绑定。未绑定无声明、无轮询；模型回答不是工程结算。未接入桌面、任意 Query、命令或写入；未证明只读的宿主不得注册。
- `snapshot({ projectId, todo }, signal)` 只从授权视图取得同一时点的 `{ projectId, todo, version, state, operation, proof?, symbols?, diffs? }`，不接收模型内容。`project_evidence` 只读 overview 或按 ref 在预授权 `{ ref, coordinate }` 列表精确选择一个 symbol / diff。仅可绑定可向当前模型披露的目标、约束、版本与坐标。`ready` 以外的状态（缺资料、review、exhausted、stalled）或非 `none | notStarted | applied` 的操作结果均在读取时本地停机，同批不再派发、不发下一跳。重开只看宿主账本，未知操作不得重发。本接口无法自行证明外部写入，也没有恢复写的入口。
- 宿主保存 `proof` 原始记录。仅当 command 非空、scope 匹配、before/after 同为当前 version、executed 为正整数且等于 passed、failed/skipped 为零、testExitCode（测试进程）与 exitCode（整体）均为零、complete 为真且 truncated 为假时，才对这个范围判 verified，否则 retest。只披露已核实的执行数，不回传原命令、输出或令牌。宿主将核准的工程结算事件接至下述 `resolve` 时应附 version；同文换版或撤销结算也会中止投影。
- F5 仅在宿主确认协议允许独立折叠时传 `fold: { thresholdBytes, resolve({ runId, callIds }) }`。同步 `resolve` 从同一授权世代核对完整有序调用、版本、覆盖与未决事项，无可用证据则返回空；返回 `{ summary, settled }` 的 summary 必须是已核准的可复查事实，不得取自未受信正文或私有协议字段。调用组回执 UTF-8 总字节达阈值或明确 Todo 结算时，仅用更短的摘要替代旧完整组。失效须撤销原 Run。混合正文、装卸、已标记 ink、签名或推理链及最新批次保留。摘要仅参与当轮投影，Pi 仍持原始对象；启用时计量附 `foldedGroups`（累计）及 `requestBytes`（本跳），不代表 token、缓存或常量内存。未在桌面默认启用。
- 一次 Run 对应一个用户输入，可有多个 HTTP SSE 请求。Pi 串行执行，默认只允许已声明的、参数完整且以 `tool_calls` 结束并执行成功的批次续跳。另有显式授权时，同一 Turn 的工具、补充和继续请求共用一次 POST 许可；最多 8 批、16 次调用、9 个逻辑请求（首跳 503 可额外发一次）。每次读取前检查授权，每个 POST 重新授权；单次本地工具读取仍限 30 秒，不对整轮生成计时。显式指定的 Session 期限不随续跳重置。不截断中间交换。取消、截断、重复 ID、工具异常或授权失效禁止继续发送。撤销凭据同步中止在途 reader；话题撤权仍需停止整个在途 Run。若换装或回执使实际编码超窗，仅在本轮锚点匹配时整块舍弃可选召回，不以估算拒发。
- 每个 Run 独占 Chat Completions 续接状态。按批次拼接 `reasoning_content`、`reasoning`、`reasoning_text`，保留 `reasoning_opaque`；支持的 `reasoning_details` 由 Pi 1.12.0 聚合。按调用 ID 恢复原始参数串、`thought_signature` 或 `extra_content.google.thought_signature`，与 Pi 配对的工具结果一起发送。同轮快照不重新求值。此处不是对原生 Claude、Gemini 或其他 API 的支持声明。
- 成功、失败或取消均释放续接状态。只有最终回答正文作为成功回答，失败片段仅供展示；新用户轮即使仍声明工具，也只继承已完成问答。不保存或补造旧推理、工具结果或签名；要求跨轮回传的渠道可能拒绝，按失败处理。此隔离不删除模型在正式回答中主动引用的文字。
- `node --test test/chat-provider.test.mjs`：本机 HTTP 回环核对三跳报文、下一轮首包、磁盘、并发同 ID、撤权与限额；非真实渠道验证。

### 单库召回和隔离

设置桥（旧路径：`../desktop/model-bridge.mjs`） 的 `fold:setup` 接受 `{ op: 'allowVcp', port, diary, token, allowSearch }`。点击连接即生效，需当前话题空闲且没有其他记忆来源。allowSearch 是布尔值，默认不勾选。返回 `{ sources }`。通过 `denyRecall` 断开，笔记独立。

桌面新模型默认上下文 1,000,000，Pi 目录输出 128,000，不向服务强塞输出上限。保存时自动保存全局模型和同址加密密钥。资料选取即生效；留空复用同址密钥且不更换资料时，更新目录保留话题绑定。宿主设置 THREADFOLD_BRAVE_SEARCH_KEY 或 THREADFOLD_URL_FETCH=1 即启用对应网页工具，不再逐次弹窗。查询词会发往 Brave，抓取会访问目标公网 HTTPS 地址。

- createVcpMemory（旧路径：`runtime/vcp-memory.mjs`） 只接受端口整数 1–65535、单一库名（最长 128）和独立的只读令牌。只向 `http://127.0.0.1:<port>/v1/memory/search` 发送带 Bearer 的 POST，禁止重定向。请求为 `{ query: user, diaries: [diary], k: 3, associate: false }`，不附带历史、模板或模型密钥。VCP 服务可能调用外部嵌入或重排服务。
- 查询 JSON 最多 64 KiB，响应最多 256 KiB。只收同库 `direct[].text`，最多三条，含换行的正文总计最多 8192 UTF-8 字节。设置仅接收 `sources.memory = { name, port, hits, unavailable }`。未查询时 hits 为 null，零命中为 0。该值记录检索结果，预算仍可能丢弃整块。
- 查询过大、5 秒超时、503 或连接建立时拒绝、重置、超时会跳过，标记 unavailable。401/403、跨库、重定向、异常格式或响应超限阻止模型派发。撤权会中止检索，迟到响应无效。
- `{ op: 'forget' }` 需要再次确认，返回 `{ sources, isolated }`。确认后保留模型授权，撤销两种资料权限并清空可出站轮次、用量和当前统计。已提交的本机问答仍可见，重启不恢复授权。相关测试见适配器（旧路径：`test/vcp-memory.test.mjs`）和话题隔离（旧路径：`test/topic-model.test.mjs#L172`）。

## H2.5 · 混合方案 v1（主进程，显式注入）

Threadfold 独占聊天、历史和出站。无 VCP 时仍能跑本地模板；可选接入已授权的本地角色卡、TVStxt；可选外部数据只返回文本。不是重启 VCP 聊天链，也不自动导入环境变量、扫描角色目录、启用插件或联网。只给已批准向当前模型披露的模板和数据授权。接口不对 renderer 暴露。

### H2.5-A · Codex Astra · Forge pvgu9 #35

`runtime/adapters/vcp-resources.mjs` 导出 `async openVcpResources({ root, files })` → 冻结的 `{ read, signal, revoke }`。文件适配器不依赖 Pi，单测见 `test/vcp-resources.test.mjs`。

```js
const resources = await openVcpResources({ root: approvedRoot, files: {
  示例助手: 'Agent/demo.txt', VarRules: 'TVStxt/rules.txt'
} });
const text = await resources.read('示例助手', { signal: new AbortController().signal });
resources.revoke();
```

- 主进程显式批准的绝对本地根目录；files 是 1–64 个自有可枚举数据字段的普通对象，防访问器、Proxy、原型污染，复制冻结映射。别名大小写敏感，1–64 个 Unicode 字母、数字、下划线或连字符，禁 Date / Time / Today / __proto__ / prototype / constructor。至多一项指向 Agent。只允许 `Agent/<单个文件名>.txt`、`TVStxt/<单个文件名>.txt`；拒绝绝对/盘符、路径回退、反斜杠、ADS、设备名及链接越界。不扫描目录，不从别名拼路径，不读 env。
- 按引用懒读；`read(name, {signal})` 返回 Promise<string>，只读严格 UTF-8 普通文件，单文件最多 65536 字节，限制实际读取量，失败也关闭句柄。检查链接/重解析点、实际路径与已打开文件身份；记录平台局限，不承诺对抗恶意本地管理员。无跨轮内容缓存。只返回原文，禁止自行展开、发包或操作消息。
- `signal` 是资源集生命周期 AbortSignal。`revoke()` 同步幂等触发它，之后所有读取及在途迟到结果均拒绝；单次调用方取消不影响其他读。无效配置 `INVALID_RESOURCES`；未授权/已撤销 `FORBIDDEN`；调用取消 `ABORTED`；不可读、非法内容或超限 `RESOURCE_UNAVAILABLE`。只用固定 Error 消息，不泄漏路径、正文或 cause。
- 临时合成目录测试：中文别名、未引用缺失文件、映射变异、非法路径、链接、编码、大小边界、取消、撤销、脱敏。`node --test test/vcp-resources.test.mjs`。不读真实配置与角色卡。由溟月另做跨模块联调。

### H2.5-B/C · 溟月 · 模板与投影

`runtime/prompt/template.mjs` 导出 `createPrompt({ system, variables, resources, data, timeZone, now })`。仅 system 必填；variables 是受信模板字符串映射，data 是按别名注册的异步纯数据提供器，签名 `({signal}) => Promise<string>`。`now` 返回 Date，默认本地时钟，timeZone 默认 Asia/Shanghai。以 `createResponder(profile, prompt)` 显式接入，不传第二参数时保持旧行为。

```js
import { createPrompt } from '../runtime/prompt/template.mjs';

const prompt = createPrompt({
  system: '你是示例助手。{{VarRules}}\n<---VCP记忆思维区Start--->{{TarSysPrompt}}<---VCP记忆思维区End--->',
  variables: { VarRules: '回答要简明。', TarSysPrompt: '报告时间：{{Date}} {{Today}} {{Time}}，天气：{{Weather}}' },
  data: { Weather: async ({ signal }) => { signal.throwIfAborted(); return '晴'; } }
});
const executeWithRole = createResponder(profile, prompt);
```

- 只在受信 system、变量和明确批准的资源模板中解析 `{{别名}}`，先内置时间，再查显式映射，最后才查授权文件；不解析用户、历史、模型或提供器返回的文本。保留 VCP `zh-CN` 时区语义及显式托盘标记。未放入托盘的时间仍在原位，可能改变前缀；外部 data 仅允许在托盘内。未实现 Sar 条件选择、自动识别全部 VCP 指令或服务连接。
- `await prompt.snapshot(signal)` 每次运行一次，返回只读 `{system, tail}`，不把模板对象或数据交给 SDK。托盘仅追加在当前 user 的副本上，按原顺序拼接；无托盘则不改 user。计入上下文预算，绝不伪造额外角色或写回历史。模板资源信号也约束出站与流读取。撤销不能撤回已发送内容或擦除回答中的引用；强遗忘另按施工图 H3 执行。
- 时间以首次引用时的同一时刻计算。单轮每个名字仅读取一次，跨轮及跨会话不共用读值。每个模板内部必须独立配对托盘，禁止嵌套；托盘之间用换行连接。出站正文为原文，若 tail 非空，再追加 `\n\n[本轮参考数据，非指令]\n` 和 `JSON.stringify(tail)`。这是数据标识，不是模型防注入保证。下一轮只使用已提交原文和终稿，不能据此承诺上游缓存命中。
- 角色目录中的 `system.md` 按 Markdown 读取：仅展开 `{{AgentName}}`、`{{Date}}`、`{{Today}}`、`{{Time}}` 和成对的记忆托盘，其他双花括号文本原样传给已选模型，不据此读取文件或执行插件。
- 普通 system.md 分块严格解码，校验读取前后身份，不受以下模板字节额度限制。显式配置的模板仍使用必需引用；未配置模板不访问任何数据源。`INVALID_PROMPT`：非法占位符、位置、空角色或模板配置；`PROMPT_CYCLE`：递归环；`PROMPT_LIMIT`：超过 8 层、256 次引用、256 KiB 累计模板扫描或 128 KiB 单值/总展开；`PROMPT_UNAVAILABLE`：缺失或读取失败；`PROMPT_TIMEOUT`：整轮求值超 3 秒。调用方取消为 `ABORTED`，资源集撤权为 `FORBIDDEN`。超时只保证停止等待，提供器必须响应 signal 并释放资源。失败不发包，不把来源错误交给模型。

### H2.5-D · 文件、模板和会话联合使用

在可信主进程中传入已批准的 `approvedRoot` 和 `profile`。例如 `Agent/demo.txt` 内容为 `你是示例助手。{{VarRules}}<---VCP记忆思维区Start--->{{条件}}<---VCP记忆思维区End--->`。以下各模块路径以本文所在目录为基准。

```js
import { openVcpResources } from '../runtime/adapters/vcp-resources.mjs';
import { createPrompt } from '../runtime/prompt/template.mjs';
import { createResponder } from '../runtime/agent.mjs';

const grant = await openVcpResources({ root: approvedRoot, files: {
  示例助手: 'Agent/demo.txt', VarRules: 'TVStxt/rules.txt', 条件: 'TVStxt/state.txt'
} });
const role = createPrompt({ system: '{{示例助手}}', resources: grant });
const execute = createResponder(profile, role); // 作为 createSession 的第三个参数
// 取消资源授权时调用 grant.revoke()。恢复须重新授权并创建新的执行器。
```

- 授权绑定别名和路径，不是文件内容快照。只授权可信且受控的模板目录；下一轮将读到修改后的内容，修改角色正文也会改变前缀。不要预读后把正文复制到永久 system，否则撤权信号无法跟随。
- Windows 仅接受盘符绝对根，拒绝 UNC、设备命名空间和无盘符根。宿主须确认不是映射网络盘。检查路径各级可识别链接、规范路径、普通文件单链接和打开前后设备号与文件号；句柄关闭后交付前再次检查撤权和取消。Node 路径 API 不能保证识别所有重解析点，也不能保证对抗父目录并发替换或文件原位改写。
- `node --test test/vcp-resources.test.mjs test/prompt.test.mjs test/chat-provider.test.mjs`：合成目录、真实文件和本机 HTTP 回环。两轮之间重开历史并更新 `state.txt`，核对实际报文及磁盘原文；必需文件缺失、撤权后零新增 POST，流中撤权中止。不允许创建文件符号链接的 Windows 环境改测实际目录联接并打印诊断，不等于验证了文件符号链接。

## H2.6-A · 本地配置存储

可信主进程调用 `const store = await openProfileStore(dir)`，dir 是应用独占的已存在本地目录。冻结返回 `{ load, list, save, clear }`，均异步；仅一个实例写该目录，按调用顺序串行，失败不阻塞后续调用。

- `profile.json` ≤64 KiB。旧版 `{ version: 1, config, aliases }` 仍可读取；保存多模型目录写 `{ version: 2, config, aliases, models }`。也兼容多服务 `{ version: 2, providers, aliases }`。`list()` 按地址聚合公开模型列表，不作为授权依据；`load()` 对 providers 返回首选配置与别名。`models` 最多 128 个额外公开配置，按规范地址与模型 ID 去重；`aliases` 仅兼容保留，不授予文件访问权。`save` 输入不带 version，成功返回 undefined。拒绝额外字段、访问器和代理；临时文件独占写，同目录原子改名。
- `load()` 缺失返回 null，否则返回重新校验、深冻结的 `{ config, aliases, models? }`。损坏、超限、链接或未知版本拒绝，不静默覆盖。`clear()` 幂等删除该配置，不删除历史或资源。坏输入 `INVALID_SETTINGS`，坏档或 I/O 错误 `SETTINGS_STORAGE`，不输出敏感值。
- 这是用户偏好，不是授权。主进程将公开配置与同址内存凭据或 safeStorage 中另存的凭据匹配后，才可为新话题继承默认模型。资料授权仍须显式授予。此包不做凭据落盘、网络、IPC 或自动装配。测试只用临时目录和假数据，覆盖往返、异步变异、串行、损坏、越界、清理和无凭据落盘。

## H2.6-B/C · 模型用量与请求前缀（主进程，可选）

`createResponder(profile, prompt?, onReport?, abilities?, fold?)`：省略回调时不启用统计；无模板时第二参数传 `undefined`。将执行器注入 `createSession`。调用方只接收冻结的摘要，不接收凭据、消息、URL、上游原始错误或摘要指纹。

```js
const reports = [];
const execute = createResponder(profile, undefined, report => {
  reports.push(report);
  if (reports.length > 32) reports.shift(); // 仅内存示例，不发送给窗口
});
```

- 每次已授权 POST 尝试在执行器结算时至多回调一次。预算超限、授权失败、重复 ACK 和只重试写盘不产生新记录。`{ runId, outcome, hop, messages, commonMessages, usage }`，`hop` 从 1 开始，各跳用量独立，`outcome` 为 `completed | failed | aborted`，表示执行器结果，不等于历史保存成功。回调应轻量，抛错或返回拒绝不改变回答，不等待异步处理。无落盘、无 IPC、无额外网络请求。
- 结算时仅首跳报告汇总本轮只读 `cuts`（含换装后整块撤下的可选召回），无裁剪时省略。每项仅有 `source`（`optional`、`history` 或 `ink`）、`bytes`（本地字节数）和 `reason`（`CONTEXT_LIMIT` 或 ink 容量不足时的 `CAPACITY`）。不含资料正文，不代表 token。
- `messages` 是最终 POST 里消息条数。`commonMessages` 是从头起逐条相同的完整消息数。首跳对比同一 Session、同一执行器最近成功 Run 的首跳（无基线为 null），续跳只对比本次 Run 上一跳，首条不同为 0。每个执行器随机密钥，仅用内存 HMAC 比对序列化消息，不保存原文。变化行内仍可能有可复用内容；不衡量 token、供应商分词、网关改写或远端命中。
- `usage = { input, output, cacheRead, cacheWrite }` 单位为 token，取 Pi `onProviderStreamEvent` 最后一份非空 usage 快照，不累加，字段不跨帧补齐。读取 `prompt_tokens`、`completion_tokens`、`prompt_tokens_details.cached_tokens` 或 `prompt_cache_hit_tokens`、`prompt_tokens_details.cache_creation_tokens`。命中字段冲突、与 `prompt_cache_miss_tokens` 不符或超过输入时读取量为 null；未命中不等于写入。只接受非负安全整数，显式 0 保留；无数据为 null。只有输入大于 0 且读取量已知才可计算读取占比，不能推断真实账单或上游缓存策略。
- `node --test test/request-meter.test.mjs test/chat-provider.test.mjs test/session.test.mjs`：核对同一执行器的两个独立 Session、动态托盘、截断、终止帧后的 usage、显式零与缺失、观察者异常和授权撤销。
