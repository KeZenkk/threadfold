# 聊天接口交接：SEND ↔ Session ↔ 模型

前端继续用 `createSend(fold, onState, onRows)`，Lutra 在主进程对接 `createSession(history, notify, execute, deadline)`。**模型不直连窗口、不写历史；发送确认不是模型成功。** 现版仅离线回声，无真实模型、网络或工具调用。

## 前端：window.fold v1

[preload](../desktop/preload.cjs) 封装 `fold:command` 的 `{v:1, scope, op, ...参数}`。[IPC](../runtime/ipc.cjs) 只接受受信主窗主框架、已打开的话题和精确字段。`scope` 是目录发放的不透明键，不是路径；正式窗口由 `registeredFold` 在首次快照前选中话题。

| 调用 | 返回（除订阅外均为 Promise） |
| --- | --- |
| `snapshot(scope, revision = -1)` | 首读或修订不同：`{version:1, revision, turns, live}`；同修订：`{revision, live}`，保留旧 turns。 |
| `send(scope, requestId, revision, user)` | 新请求先落盘，再确认 `{runId, revision, status:'pending'}`；历史去重返回原 runId、当前修订和已有状态。 |
| `stop(scope, runId)` | 匹配当前 `running` 才中止并返回 `true`，否则 `false`；不等于已保存。 |
| `retry(scope, runId)` | 只重试当前 `unsaved` 的保存；成功 `true`，不匹配或再次失败 `false`。不重新请求模型。 |
| `subscribe(fn)` | 同步返回退订函数。`fn({scope, type, runId, seq})` 收到可合并的 `fold:changed` 通知，不是正文流。 |

- `requestId` 用 `crypto.randomUUID()`，`runId` 由 Session 分配；发送用所见非负安全整数修订。`user` 和最终回答均为非纯空白字符串，最多 8192 个 UTF-16 码元，保留原文。
- 拒绝为 `{error}`：`FORBIDDEN` 来源不符，`INVALID` 未打开话题、协议或参数无效，`CONFLICT` 同 ID 异文，`STALE` 需刷新，`BUSY` / `UNSAVED` 需等本轮结束或保存，`CLOSED` 正关闭，`FULL` / `STORAGE` 无法开始写入。每话题仅一个活动任务，不排队。
- 只有收到 `runId` 才清掉对应版本草稿。收到 `{error}`、调用抛错或丢确认时保留草稿；人工原文重发沿用 requestId，改稿换 ID。同 ID 同文先去重，不再执行模型。读取失败禁止发送，重新选页刷新。

## SEND 与数据流

[createSend](../desktop/vchat/composer/send.mjs) 返回 `select(scope|null)`、`edit(text)`、`send()`、`stop()`、`retry()`、`dispose()`。先订阅再选页，按 scope 保留内存草稿；`select(null)` 清空展示，销毁时退订。界面用 `onState({scope,text,canSend,phase,status})` 控制输入和按钮，`status` 是提示文案，不是历史状态。

1. [Session](../runtime/session.mjs) 先 `history.begin` 写入 `{requestId,runId,user,status:'pending'}`，修订 +1，再调用 `execute`。`started/text/unsaved/settled` 只标脏；按当前页串行拉快照，不逐条拼事件。
2. `live` 是 `null` 或 `{runId,seq,phase,text}`，阶段为 `running/saving/unsaved`。`text` 是累计稿，同修订也要替换。`onRows(rows)` 给出整页只读行 `{scope,runId,role,text,state}`，按 `(scope,runId,role)` 更新，不能追加旧稿。
3. `history.finish` 成功再 +1。只有 `completed` 有 `assistant`。若 turns 已结算而同 runId 的 live 仍在 `saving`，只显示历史，不追加残稿。`failed/cancelled/interrupted` 只保留用户行；重开遗留 pending 记 `interrupted`，不重发。保存失败留在 `unsaved`，可复制或重试。

## H2：只替换主进程执行器

当前 [topic-sessions](../runtime/topic-sessions.mjs) 默认调用 [respond](../runtime/agent.mjs)，使用离线 `project(history, runId)` 和 Faux provider。`execute` 收到的是含本轮 pending 的历史副本，**不能整份发送**：按 runId 核对末组，前文只取 completed 问答，本次 user 作为唯一新 prompt。图片、句柄、路径、目录树和文件内容仅供 `foldPreview`，不附加到 user、历史或模型请求；聊天 IPC 不收凭据、模型配置或 SDK 消息。

H2 接线示意（非现有在线入口）：`model`、`stream` 由主进程已授权的单一 profile 提供。沿用 Pi 的 `runAgentLoop`；示例借用现有离线投影展示入参，正式适配需按目标模型构造消息，不沿用离线系统词或 Faux 元数据。

```js
async function execute({ history, runId, signal, delta }) {
  signal.throwIfAborted();
  const { messages, prompt } = project(history, runId);
  const result = await runAgentLoop([prompt], { messages, tools: [] }, {
    model, convertToLlm: items => items,
  }, event => {
    const part = event.assistantMessageEvent;
    if (event.type === 'message_update' && part?.type === 'text_delta') delta(part.delta);
  }, signal, stream);
  signal.throwIfAborted();
  const last = result.at(-1);
  if (last?.role !== 'assistant' || last.stopReason !== 'stop' || last.content.some(p => p.type !== 'text')) {
    throw new Error('INCOMPLETE');
  }
  return last.content.map(p => p.text).join('');
}
const session = createSession(history, event => notify(scope, event), execute, 30_000);
```

`delta(chunk)` 只送新增文本；返回完整终稿覆盖累计稿，不返回 SDK 对象。断流或不完整响应应抛错。透传 `AbortSignal` 并释放上游资源：`stop` → `cancelled`；超时（默认 30 秒）、非法分片、累计超限、异常或非法终稿 → `failed`。迟到分片和返回值不得复活本轮。不要自动重试或续接。

## 离线验收

已装项目依赖后，在仓库根运行：

```sh
node --test test/chat-contract.test.mjs
npm test
```

[契约测试](../test/chat-contract.test.mjs) 的 `openChat(t, execute)` 可直接注入适配器，传输由 Node 模拟，真实 preload、IPC、Session、历史与 SEND 串联。H2 用合成上游驱动适配器，复查请求、终稿、失败、停止和保存重试。实窗预览隔离另跑 `npx --no-install electron scripts/preview-smoke.cjs`（若宿主设置了 `ELECTRON_RUN_AS_NODE=1`，在 Git Bash 中给命令加前缀 `env -u ELECTRON_RUN_AS_NODE`）。这些不替代 [施工图](blueprint.md) 的 H2 前置验收及 A07–A08 回环协议、凭据与权限测试。
