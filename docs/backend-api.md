# H2 后端接口 · v1

[施工图 §5.3、A07–A08](blueprint.md) ｜ 首批为主进程内可注入模块，不开放新 IPC，不自动把已保存的离线历史送到外部。应用默认仍走 Faux。只用合成数据和本机回环测试。

## 配置与凭据（Codex Astra · H2-A）

唯一写域 `runtime/model-profile.mjs`、`test/model-profile.test.mjs`。ESM，导出同步工厂 `createModelProfile(config, apiKey)`。输入是**可信主进程已明确批准**的目标，不接收 renderer 参数。精确字段如下，示例仅用于回环：

```js
const profile = createModelProfile({
  baseUrl: 'http://127.0.0.1:18080/v1', modelId: 'fixture-chat',
  contextWindow: 32768, maxTokens: 512, temperature: 0
}, 'local-fixture-only');
```

- 仅普通数据对象。除 temperature 可选外均必需。拒绝多余字段、访问器、非有限数。baseUrl 仅 HTTPS 或明确的 `http://127.0.0.1:端口/v1`，路径固定 `/v1`（可有一个尾斜杠，输出去掉）；不含用户信息、转义、查询、片段、反斜杠和路径回退。modelId 为 1–128 位 ASCII 字母数字及 `._:/-`，首位字母数字。contextWindow 为 256–1048576 安全整数，maxTokens 为 1–8192 安全整数且小于窗口；temperature 为 0–2。apiKey 为 1–4096 可见 ASCII 非空白字符，不读环境、不写盘。
- 返回冻结对象 `{ config, authorize, revoke }`，config 是上述规范化字段的冻结副本。`authorize(url)` 仅对字符串 `config.baseUrl + '/chat/completions'` 精确匹配返回 `Bearer <key>`，仅供请求出口调用，禁止打印/回显。`revoke()` 同步幂等，释放密钥引用，之后拒绝新授权；已发出的请求由调用方另用 AbortSignal 停止。配置变更必须重新授权，不复用旧凭据。
- 输入无效抛 `Error('INVALID_PROFILE')`，目标错或已撤销抛 `Error('FORBIDDEN')`。错误和可序列化对象不得带密钥。单测覆盖变异、错误目标、撤销、脱敏和无效参数。

## 执行与传输（溟月 · H2-B/C）

`runtime/agent.mjs` 导出 `createResponder(profile)`，返回可传给 `createSession(history, notify, execute)` 的执行器。原 `respond` 继续离线。一次运行输入 `{ history, runId, signal, delta }`，history 为已落盘 pending 的快照，delta 接收新增文本；成功返回 `Promise<string>` 完整终稿。Session 负责截止、取消、唯一提交和重试保存。只投影已完成问答和当前用户，不带草稿、预览及失败组。

模型出口仅支持 `openai-completions`，文本 SSE，固定 POST 到 `<baseUrl>/chat/completions`。无自动重试、重定向、工具执行、服务端续接或凭据回退。禁止把上游响应体、原始异常、认证头放进历史或日志。缺失用量不得视为免费或缓存命中。A07/A08 使用本机 HTTP 服务核对最终报文与失败路径，不测试真实账单。

### 主进程接线与边界

以下为 H2-A 与 H2-B/C 合流后的调用示例，不是桌面默认启动代码。`profile` 来自上面的工厂，`history` 是独立的、已明确允许发送的测试话题，`notify` 是主进程通知函数。不要用已有离线话题做网络测试。

```js
import { createResponder } from '../runtime/agent.mjs';
import { createSession } from '../runtime/session.mjs';

const execute = createResponder(profile);
const session = createSession(history, notify, execute);
// 结束授权时先 profile.revoke() 阻止后续请求，另调 session.stop(runId) 停止在途运行。
```

- `project(history, runId, config)` 不写历史。当前固定 system 与本轮 user 优先保留，预留 `maxTokens` 和 64 单位余量，每条文本按 UTF-8 字节数 + 16 做本地估算。由新往旧保留能放下的连续完成组，跳过未完成组，首个放不下的完成组及更早组不发送。估算不代表精确分词或账单。没有 config 时沿用 Faux 投影。
- `INVALID_PREFIX` / `CONTEXT_LIMIT` 在发包前拒绝。每次执行独立限制为一个 POST，30 秒、响应体 2 MiB 上限；拒绝授权为 `FORBIDDEN`，非 200 为 `HTTP_<状态码>`，错误类型或无正文为 `INVALID_STREAM`，超过上限为 `STREAM_LIMIT`。中途取消、断流、截断或非纯文本终稿不得作为成功回答。Session 只持久化既有状态，不把内部错误转给窗口。
- 执行器只返回文本，不向调用者提供计费或命中统计；没有可信来源时用量一律视为未知，不采用 SDK 补出的零值。真实缓存命中和计费未验。
- `node --test test/chat-provider.test.mjs test/session.test.mjs test/snapshots.test.mjs test/topic-sessions.test.mjs`：本机回环，核报文、故障和历史。使用授权替身的测试不等于 H2-A 联调；合流时还要用实际 `createModelProfile` 验证成功调用、撤销后零新增请求、错误目标拒绝和密钥不落盘。
