# Threadfold × VCP 接入教程

本指南说明如何在 **Threadfold（`previews/vchat-full/`）** 中可选接入本机 **VCPToolBox**（角色模板展开、浪潮 `RiverMemo` 日记召回、Todo 增量召回）以及独立多工作区 **`ProjectForge`（V工程）**。

> **职责边界**：模型请求、工具循环（Pi 1.12.0）、会话历史与权限全部由折页负责。VCP 只做模板展开与本轮记忆召回，**不接管聊天、不传模型密钥、不授予工具权限**；`ProjectForge` 以独立子进程和独立 SQLite 状态库运行，不与日用 VChat 争锁。

---

## 1. 需要哪些 VCP 组件与改动

### A. 浪潮记忆与角色模板桥接（`VCPToolBox` 侧）

以下能力挂载在 VCP 主服务端口上，**不依赖分布式工具桥（WebSocket）**：

| 组件 / 文件 | 角色说明 |
| --- | --- |
| `RAGDiaryPlugin`（既有插件） | 执行实际向量/浪潮日记检索（`searchMemory` / `processMessages`）。 |
| `Plugin/VCPContextBridge/VCPContextBridge.js` | 提供 `resolveFoldSnapshot` 供折页 HTTP 快照端点调用（也保留面向分布式桥的 `ResolveContext`）。 |
| `routes/threadfoldContext.js` | 注册本机回环端点 `POST /v1/threadfold/context` 与 `POST /v1/threadfold/context/todo`。 |
| `modules/vcpLoop/todoDiaryRecall.js` | 处理 `ProjectForge` 真实切入 `doing` 后的同轮 Todo 增量日记召回。 |
| `modules/vcpLoop/searchDiaryClues.js` | `todoDiaryRecall.js` 依赖的轻量日记线索检索辅助模块。 |
| `server.js` | 挂载路由：`require('./routes/threadfoldContext').mountThreadfoldContext(app, { manager: pluginManager, grants: process.env.THREADFOLD_CONTEXT_GRANTS, serverKey, readGrants: process.env.MEMORY_READ_GRANTS })`。 |
| `config.env` / 环境变量 | 必填 `THREADFOLD_CONTEXT_GRANTS`（未设置则不注册路由）；可选 `VCP_TODO_DIARY_RECALL=false` 关闭 Todo 增量召回。 |

> **说明**：`routes/threadfoldContext.js`、`todoDiaryRecall.js`、`searchDiaryClues.js` 与 `VCPContextBridge.js` 中的 `resolveFoldSnapshot` 若尚未出现在你使用的上游 VCPToolBox 版本中，需要先从对应的本地 VCPToolBox 补丁同步并重启 VCP 主服务。仅使用 `VCPContextBridge` 的 WebSocket `ResolveContext` 路径才需要同时启用 `VCPToolBridge`。

### B. 独立 V工程（`ProjectForge` 侧，可选）

- 直接复用本机已有的 `ProjectForge` 插件模块目录（包含 `ProjectForgeService.js`、`evalSymbol.js`、`nativeFiles.js`、`bashRunner.js` 等）。
- 折页侧自带宿主包装器 `modules/fold/forge-host.mjs`，**不修改**日用 VChat 的 `projectforge.db`。
- **已知上游小毛刺**：`ProjectForge` 的 `nativeFiles.js:334` 在 `Rollback` 发生冲突时会输出 `- [object Object]`，该显示问题位于 `ProjectForge` 插件侧，而非折页桥接层。

### C. 折页侧自带组件（无需额外插件）

| 文件 | 用途 |
| --- | --- |
| `modules/fold/river-grant.cjs` | 生成本机加密 `river-*.key` 与 VCP 侧 `THREADFOLD_CONTEXT_GRANTS` 摘要。 |
| `modules/fold/archive-grant.mjs` | 开启/关闭档案级或话题级可逆原文归档与 `archive_recall`。 |
| `modules/fold/forge-host.mjs` | 启动独立多工作区 `ProjectForge` 服务（默认免审批并开启 Todo 增量钩子）。 |
| `modules/fold/native/river.mjs` | 折页运行时调用 `/v1/threadfold/context` 与 `/todo` 的客户端。 |

---

## 2. 准备折页与模型配置

1. 在离线目录还原 `previews/vchat-full/` 并安装依赖（需匹配版本 Electron 运行时）：
   ```bash
   node previews/vchat-full/prepare.mjs <VCPChat_REPO> <OUT_DIR>
   cd <OUT_DIR>
   npm ci --ignore-scripts --no-audit --no-fund --no-update-notifier
   ```
   > 若需要原生 `winHistory` 共享读者加速，可在还原目录单独编译 `modules/services/winHistory` 下的 `shared_history.node`。
2. 启动折页，在 **全局设置 → 服务器连接** 填入兼容 OpenAI `/v1` 的模型地址与密钥（密钥通过系统 `safeStorage` 独立加密保存，`settings.json` 不落明文）。
3. 创建 Agent 并填写系统提示词，可直接引用 VCP 角色别名或日记声明，例如：
   ```text
   {{agent:示例角色}} 今天是 {{Date}}，[[项目日记本::RiverMemo]]
   ```
   > 同一 `/v1` 服务地址下可在输入栏自由切换聊天模型；若已配对浪潮，模板展开与记忆召回仍使用配对时记录的 `grant.model` 去请求 VCP，不影响主对话换模型。

---

## 3. 接入浪潮日记与 Todo 增量召回

启用后，当前消息的配文和文本附件（TXT、MD、JSON、CSV、LOG）的文件名与正文一起交给 VCP 检索，也可以只发附件。图片只提供文件名标记，不将图片 Base64 或本地路径作为检索词。若超过 v1 查询长度或请求体限制，优先保留配文，长文档在检索副本中保留首尾；这不裁剪发给聊天模型的附件。`historyPairs` 不会把历史附件正文重新附到检索请求。

1. **先关闭折页窗口**，在还原目录用与启动相同的 `VCPCHAT_DESKTOP_ROOT` 执行（`<agentId>` 是 `Agents/` 下的目录名，不是显示名；`<vcpPort>` 为 VCP 主服务端口）：
   ```bash
   # 仅首轮模板展开 + 浪潮召回（0 表示不附历史问答对，可选 0..8）
   VCPCHAT_DESKTOP_ROOT="<desktop-profile>" \
     node_modules/.bin/electron modules/fold/river-grant.cjs <agentId> <vcpPort> 0

   # 同时开启 ProjectForge Todo 增量召回
   VCPCHAT_DESKTOP_ROOT="<desktop-profile>" \
     node_modules/.bin/electron modules/fold/river-grant.cjs <agentId> <vcpPort> 0 --todo
   ```
2. 命令会输出一行：
   ```text
   THREADFOLD_CONTEXT_GRANTS={"<64位sha256>":{"templateSha256":"...","model":"...","historyPairs":0,"todo":true}}
   ```
   将这段 JSON **合并**进 VCPToolBox 的环境变量 `THREADFOLD_CONTEXT_GRANTS`（多角色时合并为同一个 JSON 对象），保存后**重启 VCP 主服务**。
3. **修改了 Agent 的 `systemPrompt` 模板怎么办？**
   模板按规范化 UTF-8 计算 `templateSha256`。改动角色卡提示词后，需重新运行 `river-grant.cjs` 更新双端摘要并重启 VCP，否则 `/v1/threadfold/context` 会返回 `403`。
4. **撤权**：
   ```bash
   VCPCHAT_DESKTOP_ROOT="<desktop-profile>" \
     node_modules/.bin/electron modules/fold/river-grant.cjs <agentId> --forget
   ```
   同时从 VCP 的 `THREADFOLD_CONTEXT_GRANTS` 删除对应键并重启 VCP。

---

## 4. 开启档案级可逆归档与 `archive_recall`（可选）

```bash
# 对整个桌面档案开启（全部话题共享开关、各自独立分块隔离）
node modules/fold/archive-grant.mjs "<absolute-desktop-profile>" on

# 关闭（停用时清理侧档）
node modules/fold/archive-grant.mjs "<absolute-desktop-profile>" off
```

启用后模型可直接调用原生 FC `archive_recall`（`blocks` / `search` / `read` / `user_messages`），跨轮、跨重启按块回查历史工具回执原文。

---

## 5. 接入独立多工作区 `ProjectForge`（V工程，可选）

使用独立状态目录 `<private-state-dir>` 启动（与日用 VChat 隔离）：

```bash
node modules/fold/forge-host.mjs \
  "<ProjectForge模块目录>" \
  "<private-state-dir>" \
  "<absolute-desktop-profile>" \
  --workspaces "code=<code路径>,vcptoolbox=<vcptoolbox路径>"
```

- 启动后会在 `<desktop-profile>/fold-keys/forge-profile.json` 写入回环端口与 HMAC 密钥。
- 桌面端开局仅挂载 `vability` 一个入口工具；首次需要工程能力时调用 `vability({action:"load", ref:"project"})`，一跳同步返回完整 V工程手册并在下一跳激活全部 24 个 `forge_*` 类型化原生 FC 工具（默认 `--profile` 免终端逐次审批，支持 Todo 增量召回钩子与可选 `ink:"mark_history"` 跨轮留档；如需要人工终端逐次核准，追加 `--strict-approval` 并在交互式 TTY 运行）。
- 同一轮内已 `load` 后无需重复 `load`；若仅需再次查阅手册正文也可调 `vability({action:"get", ref:"project"})`。
- Windows 下请在启动宿主前将 `BASH_EXECUTABLE` 指向实际的 Git Bash 可执行文件（建议使用 Git 安装目录下的 `usr/bin/bash.exe`）。`spawn_error` 表示进程未正常启动，先查宿主环境，不是脚本退出码。
- 写入预检依赖外部 ProjectForge JS 与 Rust 服务配套支持 `PF_PREFLIGHT_ERROR`。可在启动前用 `PF_SERVICE_BINARY` 指定匹配的 Rust 服务绝对路径。未标明阶段的写异常按 `unknown` 处理，先核对文件与变更记录，不要自动重试。验证时在还原目录设好 `FOLD_PF_MODULE`（插件目录）和 `PF_SERVICE_BINARY`，运行 `node --test modules/fold/test/integration/forge-real.mjs`。
- **重要提醒**：修改 `forge-host.mjs`、`forge-dispatch.mjs` 等服务端代码后，必须**重启 `forge-host.mjs` 进程**（仅重启 Electron 窗口不会刷新旧后台内存）。
- 在 `forge_create_project` 创建子目录工程时，使用 `dir`（或 `directory` / `root`）传入工作区内相对子目录，避免把整个工作区根目录登记成单个工程。

---

## 6. 契约、限额与常见排障

### 安全与限额（`routes/threadfoldContext.js`）
- 仅允许本机回环直连（`127.0.0.1` / `::1`），拒绝含 `Origin` / `Forwarded` / `X-Forwarded-For` 的请求；**不要对外代理 `/v1/threadfold/*`**。
- 使用独立随机 Bearer 凭据，不得复用模型 API Key、VCP `serverKey` 或 `MEMORY_READ_GRANTS`。
- 单次请求 ≤ `256 KiB`、响应 ≤ `512 KiB`、最多 `4` 并发、`45s` 超时；`todo` 票据最多 `64` 个、`10 分钟`过期。
- 每轮聊天仅执行一次首轮召回，工具续跳复用；Todo 增量仅在 `UpdateTodos` 实际新进入 `doing` 时触发，跨轮释放旧资料。

### 常见排障
| 现象 | 原因与处理 |
| --- | --- |
| `/v1/threadfold/context` 返回 `401` / `403` | 检查 `THREADFOLD_CONTEXT_GRANTS` 是否已合并并重启 VCP；改动过 `systemPrompt` 时需重新运行 `river-grant.cjs` 更新 `templateSha256`。 |
| 窗口重启后旧工具行为没变 | 仅重启了 Electron，后台 `forge-host.mjs` 仍是旧进程；停掉旧 `forge-host.mjs` 后重新启动。 |
| `forge_create_project` 根目录指到了工作区根 | 创建时请传 `dir` 字段指定相对子目录名。 |
| `forge_list_projects` 首次为空 | 独立 `<private-state-dir>` 是新库；先 `forge_list_workspaces` 再用 `forge_create_project` 登记工程。 |
| `test-node.sh` 提示 1 项跳过 | 使用 `--ignore-scripts` 时未编译可选 `winHistory` 的 `shared_history.node`，不影响其余功能。 |
