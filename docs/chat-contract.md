# 聊天接口交接：SEND ↔ Session ↔ 模型

前端通过 `createSend` 接入主进程的 `createSession`。模型不直连窗口、不写历史，发送确认只代表输入已接纳。默认离线，显式授权后支持 Chat Completions 文本流。笔记工具和召回分别授权，关键词与 VCP 日记二选一。

## 前端：window.fold v1

[preload](../desktop/preload.cjs) 封装 `fold:command` 的 `{v:1, scope, op, ...参数}`。[IPC](../runtime/ipc.cjs) 只接受受信主窗主框架、已打开的话题和精确字段。`scope` 是目录发放的不透明键，不是路径；正式窗口由 `registeredFold` 在首次快照前选中话题。

| 调用 | 返回（除订阅外均为 Promise） |
| --- | --- |
| `snapshot(scope, revision = -1)` | 首读或修订不同：`{version:1, revision, turns, live}`；同修订：`{revision, live}`，保留旧 turns。 |
| `send(scope, requestId, revision, user)` | 新请求先落盘，再确认 `{runId, revision, status:'pending'}`；历史去重返回原 runId、当前修订和已有状态。 |
| `steer(scope, runId, inputId, user)` | `{ v: 1, scope, op: 'steer', runId, inputId, user }` → `{ accepted: true }` 或 `{ error }`。仅向匹配的运行中轮次追加纯文本；接纳不代表模型已处理，不新建轮次。 |
| `stop(scope, runId)` | 匹配当前 `running` 才中止并返回 `true`，否则 `false`；不等于已保存。 |
| `retry(scope, runId)` | 只重试当前 `unsaved` 的保存；成功 `true`，不匹配或再次失败 `false`。不重新请求模型。 |
| `remove(scope, runId, revision)` | `{ v: 1, scope, op: 'remove', runId, revision }` → `{ ok: true, revision, user, images? }` 或 `{ error }`。空闲且修订匹配时原子移除已结算轮次，修订 +1，释放该轮会话回执并通知 `removed`。删除与撤回共用此操作。 |
| `subscribe(fn)` | 同步返回退订函数。`fn({scope, type, runId, seq})` 收到可合并的 `fold:changed` 通知，不是正文流。 |

- `requestId` 用 `crypto.randomUUID()`，`runId` 由 Session 分配；发送用所见非负安全整数修订。`user` 和最终回答均为非纯空白字符串，不按码元数截断。失败轮可在当前会话的快照上附 `failure` 白名单原因码；无对应码时显示通用提示。该字段不落盘、不进上下文。
- 拒绝为 `{error}`：`FORBIDDEN` 来源不符，`INVALID` 未打开话题、协议或参数无效，`CONFLICT` 同 ID 异文，`STALE` 需刷新，`BUSY` / `UNSAVED` 需等本轮结束或保存，`CLOSED` 正关闭，`FULL` / `STORAGE` 无法开始写入。每话题仅一个活动任务，不排队。
- 追加使用独立的 `inputId`（`crypto.randomUUID()`）。同一运行中轮次同 ID 同文只接纳一次，异文返回 `CONFLICT`；轮次不匹配返回 `STALE`，未开放追加或续跑额度用尽返回 `FORBIDDEN`。仅在 `accepted: true` 后清掉追加草稿，未确认时原文重试沿用输入 ID。
- 普通发送只有收到 `runId` 才清掉对应版本草稿。收到 `{error}`、调用抛错或丢确认时保留草稿；人工原文重发沿用 requestId，改稿换 ID。同 ID 同文先去重，不再执行模型。读取失败禁止发送，重新选页刷新。

## SEND 与数据流

[createSend](../desktop/vchat/composer/send.mjs) 返回 `select(scope|null)`、`edit(text)`、`send()`、`steer()`、`stop()`、`retry()`、`removeTurn(runId)`、`recallTurn(runId)`、`dispose()`。先订阅再选页，按 scope 保留内存草稿；`recallTurn` 在移除轮次后将原文与附图退回当前草稿；`select(null)` 清空展示，销毁时退订。界面用 `onState({scope,text,canSend,canSteer,phase,status})` 控制输入和按钮，`status` 是提示文案，不是历史状态。

1. [Session](../runtime/session.mjs) 先在 `history.begin` 前通过 `bindRun` 绑定执行世代并写入 `{requestId,runId,user,images?,status:'pending'}`，修订 +1，再调用 `execute`。`started/text/activity/unsaved/settled` 只标脏；按当前页串行拉快照，不逐条拼事件。
2. `live` 是 `null` 或 `{runId,seq,phase,text,activity?}`，阶段为 `running/saving/unsaved`。`text` 是累计稿，同修订也要替换。`onRows(rows)` 给出整页只读行 `{scope,runId,role,text,images?,state,activity?,failure?}`，按 `(scope,runId,role)` 更新，不能追加旧稿。
   主窗传 `createSend(fold, onState, onRows, { splitDraft: true, allowSteer })`。当前话题在线、非单轮对话且设为工具间隙合流时允许追加；发送器结合运行状态与纯文本草稿决定 `canSteer`。`onRows(history, draft?)` 在同页同修订复用冻结的历史数组，累计稿单独更新。缺少 draft 时移除旧稿，终稿以历史为准。默认保留单参数回调。
3. `history.finish` 成功再 +1。只有 `completed` 有 `assistant`。若 turns 已结算而同 runId 的 live 仍在 `saving`，只显示历史，不追加残稿。首字前用同键空稿显示等待或活动，不写入正文。失败时可用 `partial` 保留可见片段并标为未完成，不进下一轮请求；主动停止和中断不保留草稿。重开遗留 pending 记 `interrupted`，不重发。保存失败留在 `unsaved`，可复制或重试。

## H2：共享服务目录与话题授权

主窗通过 `fold:catalog` 读取公开服务和全局默认模型，`fold:mode` 发布变化。新话题可自动继承已启用的服务；`fold:select-model(scope, false)` 让该话题临时离线。显式选择可复用同址有效密钥，无密钥时只能预填设置。发送准入时固定在线目标或离线决定，保存期间不升级离线消息。主窗不持有密钥。

仅在设置的[独立沙箱视图](../desktop/model/index.html)输入密钥。该视图使用独立会话分区，关闭即销毁。发现仅发认证 GET，不跟随重定向。主进程按注册表 ID 读取 `agents/<id>/system.md` 并注入[执行器](../desktop/topic-model.mjs)，不接受聊天 IPC 传入 URL、凭据、历史、模板内容、文件路径或工具。打开角色目录不向主窗回传路径。

默认执行离线 respond。执行器仅把本次授权实际选择在线的 runId 对应轮次交给主线 createResponder；临时切离线不撤权，恢复时不补发离线轮次；同一次授权所选模型共享该服务的在线轮次与文件权限；新授权重新划分边界。只选取完成的问答及当前提问。撤销、刷新或关闭窗口即结束授权；切换话题不转移授权。可选公开设置从本机加载，勾选加密保存后可在设置中留空复用同地址密钥，重开后可自动继承服务，但不恢复旧问答出站资格或文件访问权。忘记某服务密钥将撤销其所有话题的活动授权、在途执行、尚未绑定的继承请求和持久密钥。用量按整轮逐字段相加，任一跳缺失的字段显示未知，未知值不是零。详见 [后端接口](backend-api.md)。

设置页的 `modelSetup.vcp(port, diary, token)` 只申请本机单库检索，`recall(false)` 撤销当前召回。`forget()` 确认后还会撤销笔记与参考资料、终止在线生成，并隔离同一话题所有服务的旧问答。主动日记检索须另选授权，每轮至多一次。聊天窗口拿不到日记令牌和召回正文，本机可见回答可能包含模型引用。

`delta(chunk)` 只送新增文本；返回完整终稿覆盖累计稿，不返回 SDK 对象。断流或不完整响应应抛错。透传 `AbortSignal` 并释放上游资源：`stop` → `cancelled`；显式传入的 `deadline` 到期（毫秒，默认不设）、非法分片、异常或非法终稿 → `failed`。迟到分片和返回值不得复活本轮。不要自动重试或恢复失败请求；受权的原生工具续跳限同一 Run。

## 离线验收

已装项目依赖后，在仓库根运行：

```sh
node --test test/chat-contract.test.mjs test/topic-model.test.mjs
node scripts/model-smoke.cjs
npm test
```

[契约测试](../test/chat-contract.test.mjs) 的 `openChat(t, execute)` 可直接注入适配器，传输由 Node 模拟，真实 preload、IPC、Session、历史与 SEND 串联。H2 用合成上游驱动适配器，复查请求、终稿、失败、停止和保存重试。实窗预览隔离另跑 `node scripts/preview-smoke.cjs`（若宿主设置了 `ELECTRON_RUN_AS_NODE=1`，在 Git Bash 中给命令加前缀 `env -u ELECTRON_RUN_AS_NODE`）。这些不替代 [施工图](blueprint.md) 的 H2 前置验收及 A07–A08 回环协议、凭据与权限测试。
