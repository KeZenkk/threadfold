# Threadfold · VChat 原生主窗与 Fold/Pi

本目录提供基于完整 VCPChat（`41464eb6f93c362f196367b6f45b69873e896d40`）还原桌面工作树的离线快照。不依赖外部服务、个人配置或预编译产物。

## 模型与思考强度

左侧设置按助手和模型保存档位；右下角统一入口只快切模型和思考强度。沿用助手范围，右键可管理候选，左侧保留自定义模型 ID。默认不指定推理强度，关闭使用配置的关闭值（初始 `none`），指定档位发送对应值而非显示名。Responses 使用 `reasoning.effort`，Chat Completions 使用 `reasoning_effort`。实际可选值和是否支持关闭取决于网关与模型；不支持时请选默认。可按助手、模型显式选用 Gemini 原生 generateContent / streamGenerateContent 或 Anthropic Messages；仍使用当前网关，需对应路径与认证头支持。未选择的模型沿用原协议。

模型提供可展示的思考文本时，桌面端在消息气泡内按工具批次显示可折叠摘要，计时从收到文本开始，不代表模型总耗时。摘要仅供本次会话查看，不写入聊天记录。Responses 只展示公开摘要，签名、密文和用量不作为摘要。没有可展示文本时不显示摘要栏。

左右共用模型列表，支持搜索、收藏、最近选择和自定义模型 ID。右下角的列表在原快捷面板内打开，空间充足时显示 8 个完整行，窄小窗口自动减少行数，不限制模型总数。选中模型后返回思考强度面板。

消息菜单与助手设置、模型快切跟随同一套主题。移除多选拼图和楼层阅读模式，保留复制单条图片、调用轨迹及通用文本预览。

助手栏默认仅收起立绘编辑，头像单击更换，深浅立绘分别取景。支持 13、14、15、16、17、17.5px 字号，侧栏头像和行高跟随外观设置。

单聊最新回复（含失败、取消）直接重答，不再强制弹窗；重答从原问题重新开始，可能重复执行工具。有后续对话时仍遵循原有确认设置。

## 桌面模型请求与凭据

- 服务连接的模型列表协议可选 OpenAI（默认，含 Responses）、Gemini、Anthropic，刷新列表不切换助手的聊天协议。
- 保存其他设置时留空保留已存的模型和搜索密钥，点「移除」可撤销；自动保存开启时，须在对应凭据旁单独保存移除。
- 临时 HTTP 错误按上游指示或退避等待，首次请求后最多重试 5 次，仅重发当前模型请求；不从头执行工具。倒计时后持续显示等待上游响应，结束记录显示本轮累计次数。已开始输出的流不自动重放。

## 结构与规模

- `manifest.json` + `prepare.mjs`：从本机已有底稿离线还原，移除 3405 个外围文件、修改 166 个宿主文件、新增 245 个源码及测试文件。共 2226 个文件；还原树 `7d8496c17d83093e4fdcdf77b01f4a85a651db8d`。
- `host.patch`：保留宿主界面、零环境变量原生桌面直启、设置面板、`#vcp-root` 分层增量锁定流式渲染、3,000 楼长话题按需尾窗分页、重型引擎流式后台预热、毛玻璃排版隔离、SVG 自动渲染、未读观看同步、窗口尺寸持久化与 Fold/Pi 路由接线补丁。
- 仓库根 [modules/fold/](../../modules/fold/)、`extension-center/`、`modules/services/winHistory/` 与本目录 `files/` 按原相对路径装配。`modules/fold/`： 单一 Pi 循环、桌面系统级 `safeStorage` 密钥钥匙扣、仓库原生工具集（`web_fetch`、`web_search`、`read_note`、`memory_search` 等）、VCP 浪潮日记/Todo 增量召回、可逆原文归档与压缩、全工作区独立 `ProjectForge` 桥接、`vcpRootIncrementalStream` 与 `heavyEnginePreloader`、可选 `winHistory` 共享读者原子替换源码及配套回归测试。

## Pi 极简人类施工台、选择性/批量撤销与侧栏精修

- **Pi 极简工作台与真实数据一致性**：移除默认山水装饰与失效 `Aa` 字体开关，统一黑曜石墨 / 温润瓷白双套主题色板与 1120px 居中版心；修复工程切换错位、过期搜索串台、验收旧报告误签、批量查询失败放大（101 → 1 次）、未打开页预渲染与全表重建（改为增量更新 + 长列表虚拟化 + 编辑器/差异引擎按需加载）。支持人类在工作台直接增删改任务并与 AI 共享版本校验（CAS）及跨工程草稿保护。
- **选择性「只撤这次」与多文件批量撤销**：统一完整施工台与聊天侧栏的回退控制器，修复侧栏异常回执误报成功与未知模式静默降级为整份覆盖；新增精确三方行差异撤销（保留后续互不冲突修改、保留原 UTF-8 BOM 与换行符，拒绝重叠/歧义片段）及同批次多文件选择性撤销，均复用既有 ProjectForge 写入队列与断线查单防重放。
- **后台 `forge-host` 代码指纹自动热换代**：`host.lock` 记录服务源码指纹并新增签名 `POST /shutdown` 排空停机通道，客户端升级后自动优雅换代旧后台进程（与上游 `/health` 与 `buildDigest` 兼容共存）。
- **右侧边栏信息架构统一**：物理移除假「辅助对话」与重复终端入口，保留浏览器、真终端、调用轨迹、V工程计划（工具页）与话题库、主题、Loom、V工程、扩展中心（应用页）清晰分栏；主工作区应用默认主窗内打开，右键支持独立窗口。

## 桌面 ink 与近期修复

- 由桌面 VAbility 为每本手册的 `get` 附上用途和调用示例；常驻提示只引导选择性使用。比如 `fc` 的参数 `{"tool":"calculator","op":"add","a":400,"b":32,"ink":"mark_history"}`。普通探路请省略 ink，不标记隐私、密钥或长篇原始数据。
- 仅成功的显式标记回执，在本话题及相同授权内可用。32 KiB 逻辑容量、最多保留 128 个轮次，受实际上下文剩余空间约束。使用系统 safeStorage 封存，与该轮正文一起提交；密钥库不可用时不写明文。编辑、删除、替换对应轮次或撤销重放授权后清理。敏感模式过滤不能替代使用者判断。
- 保留最新正文回放；恢复 V工程完整施工台、侧栏计划与扩展中心入口，修复工具状态折行、长链收尾和启动通道重复注册。原生终端需可用的本地 shell，交互能力视 node-pty 而定。V工程需要独立授权的本机服务，未附任何本机配置。


## 本次新增：四大带保护锁极限性能提速、零环境变量直启与流式零空框体验

1. **通感大卡片（`#vcp-root`）分层闭合锁定 + 终态原地转正**：未闭合 `<style>/<script>` 零 DOM 注入，已闭合子树单次锁定永不重扫，流尾 `TextNode` 逐字生长且终态同一节点原地转正（遇残缺未配对标签/协议块自动回退原路径）；21KB 大卡片真实 Chromium 总解析降至 **0.60 ms**（提速 >135x，单帧 P99 **0.20 ms**）。
2. **3,000 楼长话题按需尾窗分页 + 50 楼宽裕热缓冲 + 全局单观察器 + 增量同步**：切题首屏仅 **5.81 ms**（空闲微帧补齐最近 50 楼缓冲共 **7.05 ms**，50 楼内上下翻动画不重播，上滚距顶按需无跳屏续载）；3,000 个独立 `MutationObserver` 合并为容器级唯一 **1 个**；Fold 密封页缓存预热与行投影增量复用使单轮同步降至 **0.68 ms**。
3. **重型图形引擎移出首屏阻塞并流式预热 + 毛玻璃安全排版隔离**：`Three.js / Pixi.js / Pele` 移出 `<head>` 同步阻塞（立减 **2.16 MB / 87.6%** 阻塞脚本，保留 17KB `anime.min.js` 常驻并在流式期后台预热）；`.md-content` 与 `.chat-input-card` 施加 `contain: layout style`（禁加 `paint` 且避开父层 Backdrop Root，100% 保留出血阴影与深浅主题毛玻璃）。
4. **零环境变量原生直启、快捷按钮默认激活与流式画布实时编织进度**：裸跑 `electron .` / `npm start` 原生直入极简桌面档案（无需外部注入环境变量）；补齐 `enableAiMessageButtons` 默认开启防止保存设置时误关 `data-send` 交互按钮；根治首包残缺标签 `<d` 提前清空思考提示导致的空白胶囊框，前置样式生成期实时显示 `✦ 正在编织视觉画布 (X.X KB)...` 并在可见元素到达时 0ms 破壳展开。
5. **桌面模型自由切换、全工作区独立 V工程与可逆归档**：同服务地址下自由切换聊天模型并保留历史与配对；全工作区免审批直连独立 `ProjectForge`（覆盖预检拒绝、`EvalSymbol` `returned`、`EditCode` 校准参数、`RegisterWorkTopic` `topicId` 与 `Bash` 失败收据）；支持档案级可逆原文归档与 `archive_recall`、过渡文字与关键参数摘要展示。

## 可选：分离部署时指定本地表情包副本

后端在另一台机器、桌面端有本地图库副本时，如果表情包裂图，可在启动桌面端前指定副本的**根目录**（不是其下的 `image` 目录，也不是服务器 URL）。例如在 Windows 启动脚本中，放在启动 Electron 的命令之前：

```bat
set "VCP_EMOJI_ROOT=C:\Example\VCPToolBox"
```

将示例路径换为本机路径，完全退出已有桌面进程后用该脚本重启。根目录下必须同时有：

- `Plugin/EmojiListGenerator/generated_lists/`：表情包分类的列表文件；
- `image/`：与列表对应的分类目录和图片原件。

若仍读到旧图库，检查设置中的 `vcpEmojiRoot` 和 `vcpToolboxPath`：解析器按此顺序优先选取满足目录条件的路径，之后才检查 `VCP_EMOJI_ROOT`。此方式只读取本地副本，不会从远端同步文件；新增表情包时请同时更新列表与图片。

## 可选：复用 VCP 角色与浪潮日记（desktop，文本）

1. 使用包含 `routes/threadfoldContext.js` 的本机 VCPToolBox，启用并配置原 `RAGDiaryPlugin`。模型仍由折页直连，不要把本接口地址填进模型地址。无需分布式工具权限。
2. 在折页保存模型地址、模型 ID 和 Agent 系统提示词。可直接填 `{{agent:溟月}}`（别名须存在于 VCP 的 Agent 映射）或使用原模板，例如 `{{agent:示例}} 今天 {{Date}}，[[航线|灯塔日记本:1.5::Group::time::RiverMemo::Associate::Jev3+0.80:0.40]]`。原卡已有日记声明时不用再粘一遍。`{{AgentName}}` 先按折页规则替换。
3. 关闭折页，在**还原目录**使用与启动时相同的 `VCPCHAT_DESKTOP_ROOT`（默认 `%LOCALAPPDATA%/Threadfold-Desktop-v1`），用已安装的 Electron 执行下列 Git Bash 命令。`agentId` 是 `Agents/` 下的目录名，不是显示名。端口取本机 VCP 主服务实际端口，6005 仅举例。

```bash
node_modules/.bin/electron modules/fold/river-grant.cjs <agentId> 6005
```

4. 将输出的 `THREADFOLD_CONTEXT_GRANTS=...` 写入 VCP 的 `config.env`，多角色合并为同一 JSON 对象。重启 VCP 后再开折页。配对只输出摘要，随机令牌由 Electron `safeStorage` 在本机加密保存。修改模板、模型、模型地址或授权范围需重新配对，移除服务端旧摘要。要关闭，关掉折页后执行 `node_modules/.bin/electron modules/fold/river-grant.cjs <agentId> --forget`，同时撤下 VCP 中该项并重启。未配对时沿用本地笔记自动召回；不要保留想交由 VCP 展开的敏感模板给未配对的模型。

**授权与范围**：配对覆盖该角色所有话题，信任模板和它引用的服务端动态角色文件、变量与库；模板摘要不锁定引用文件的内容。每次正常聊天执行仅向 `127.0.0.1:<port>/v1/threadfold/context` 发送模板、模型 ID 和当前问题一次，替代本地自动召回；本地手动工具不变。额外传末尾数字 `1` 至 `8` 才允许附带同授权最近 N 对完整问答文本（默认 0；RoleValve 和历史相关性据此变化）。不传聊天密钥、工具轨迹或附件。VCP 可能调用配置的外部嵌入、重排、AIMemo 等服务。模型会看到展开后的角色和本轮预算允许的参考资料。

**兼容面**：由 VCPContextBridge 展开 Agent、Toolbox、Var/Tar、Sar、日期、表情和白名单静态宏。`[[…日记本…]]`、`{{…日记本…}}`、`<<…日记本…>>`、`《《…日记本…》》` 连同参数交给原插件；不翻译另一套检索参数。日记和静态输出作为本轮非指令资料，非原地 system 替换，工具续跳复用，下一轮不携带旧资料块。不接管 VCP 工具、Tavern、聊天预处理全链或媒体转写/附件回传。仅文本问题，后台投递不借用授权。请求 256 KiB、响应 512 KiB、最多 64 个声明；接口拒绝、断连或超时不向模型发送未展开模板。插件自身空命中或降级仍遵循其原生行为。

## 可选：单话题 V 工程与 Todo 日记增量（仅后端）

独立 Node 24 终端加载可信 ProjectForgeService.js 及其匹配 Rust 二进制和依赖（例如 VCPChat/VCPDistributedServer/Plugin/ProjectForge）。**不启动 VChat 服务，不复用其在用数据库**。折页需先有已保存的 desktop 模型、角色和话题。只给允许接收该仓库内容的模型绑定。所有路径为绝对路径，项目与状态目录、档案、服务源码不能相互包含。状态目录须专用，保护其与档案的系统访问权限。

还原目录下，PowerShell 示例（按实际路径、角色目录名及话题 ID 修改）：

```powershell
$profileDir = Join-Path $env:LOCALAPPDATA 'Threadfold-Desktop-v1' # 自定义时替换为 VCPCHAT_DESKTOP_ROOT
# 仅需 Todo 召回时，关折页并重新配对，替换旧摘要、重启 VCP；0 不附带聊天历史。
.\node_modules\.bin\electron.cmd modules/fold/river-grant.cjs A1 6005 0 --todo
# 独立终端保持前台；与浪潮是否启用无关。Bash 按需设置 BASH_EXECUTABLE 为可信 Git Bash 路径。
node modules/fold/forge-host.mjs 'C:\Apps\VCPChat\VCPDistributedServer\Plugin\ProjectForge' 'D:\src\demo' 'D:\FoldPrivate\demo' $profileDir A1 topic_demo
```

- 启动即为该角色、话题、模板和模型目标授权该工程的 GetProject / ReadCode；从空状态目录建项目，再次启动恢复同一项目。桌面固定 `vability`（list/get 查目录或手册）和 `fc`（执行，tool 与其参数同层）；授权后可直接使用，单工程模式的 tool 可取 `forge_get_project`、`forge_update_todos`、`forge_read_code`、`forge_query`、`forge_edit_code`、`forge_eval_symbol`、`forge_bash`、`forge_action`（固定单工程命令枚举）。查阅手册不授予新权限，不允许模型注册新工作区、替换项目或切换身份。默认不跨 Run 重放原生 FC；另行开启归档后可主动调阅当时的回执文本。终稿可能引用其中内容。
- 除上述两项读取外，默认逐次核对终端参数并输入本次随机确认码。**Query 可写，Bash/EvalSymbol 等能以当前用户权限运行，不是沙箱，命令可越出项目目录**。不审清不批准。工程启动命令可另加 `--todos` 授权自动变更本工程 Todo（含删除），与记忆授权 `--todo` 无关。主机 210 秒期限含审批。未决动作在 operations.sqlite 留 pending，阻止后续非只读命令；核对文件、批次、外部效果和操作标识后，重启按提示人工确认，不自动重发。并非所有命令都有服务端幂等保证。
- Ctrl+C 关闭独立服务、撤销临时绑定。异常退出须确认原进程已退出并人工核对专库、host.lock 与档案 fold-keys 下对应 forge-*.json，勿直接重试写入。临时绑定含本机会话密钥，不可复制或提交；重新启动会改变授权世代，旧问答仍可本地查看，不保证自动出站。
- 同时配对 `--todo` 且有有效 `[[…日记本::RiverMemo…]]` 时，仅采信 UpdateTodos 成功回执的单项新进入 doing 与最终标题；整批 FC 配齐后，序号和标题合并发到 VCP 的 /v1/threadfold/context/todo，不传代码、工具正文、项目路径或模型凭据。沿用本轮角色获准库和 RoleValve，直接召回 k=6、关闭联想；增量在本批末个工具结果后以非指令参考出现，不占新用户轮、不另买续跳、不跨轮。票据最多 10 分钟；超时、无命中、重复或预算不足可无增量，不重做工程。旧配对不扩权。
- 自测：将 FOLD_PF_MODULE 和 FOLD_VCP_ROOT 设为可信 ProjectForge 模块与 VCPToolBox 根目录，执行 `node --test --test-force-exit modules/fold/test/integration/forge-real.mjs modules/fold/test/integration/forge-river.mjs`。仅用临时工程和合成模型/向量，集成测试会实际编辑临时文件、回滚及执行固定 Bash 命令。

## 可选：按话题启用可逆工具折叠（desktop 后端）

默认关闭。关掉折页，在还原目录用 Node 24 运行（PowerShell，替换实际档案绝对路径、角色目录名及已有话题 ID）：

```powershell
$profileDir = Join-Path $env:LOCALAPPDATA 'Threadfold-Desktop-v1' # 自定义时使用 VCPCHAT_DESKTOP_ROOT
node modules/fold/archive-grant.mjs $profileDir A1 topic_demo on
# 撤销时先关闭折页，再单独运行下一行（删除该话题的工具原文及摘要侧档，不删除聊天或终稿引用）：
# node modules/fold/archive-grant.mjs $profileDir A1 topic_demo off
```

- **授权含义**：从启用后开始，在本地保留该话题前台文本 Run 的实际工具返回文本（含没有被折叠的批次，可能含源码、笔记或命令输出），并允许模型主动调阅同一有效回放范围内的内容。按 Run 写入话题历史目录下 `fold-original-*.gz`，gzip 不是加密。保护好目录和备份。移除原笔记或修改源文件不会改写历史证据；需要清除副本时用 off，清理报错请在排除文件占用后重试。
- **输入栏压力环**：点开原有「上下文压力」浮卡，查看当前话题本次或最近一次请求的输入量（出站估算 / 上游实报，不含草稿）、已折叠工具批次与 T1/T2 次数。已授权的活动轮有可申请的旧批次时可点「申请压缩」。请求只在下一次自然工具续跳前尝试，不增加模型请求；没有续跳则过期，受保护或无收益时跳过。切换话题不沿用旧读数，未启用归档时不能从浮卡授权，不改写聊天历史。
- **触发与保护**：已知活跃 Todo 真实转入 done，或无 Todo 时也可由输入压力触发 T1。结合上跳 usage（缺失则本地估算）、本批回执体积及缓存命中率；收益不足不折。T2 对同轮邻接检查点按结构化事实递归归并，不读回执首行生成事实。仅在完整原生批次边界替换模型投影，保护最新批、混合正文、换装、回读、已识别签名链，保留插话及 Todo 资料边界；退出码不代表验收。没有新模型循环、自动续跑或增购跳数。
- **桌面 FC**：`fc` 指定 `tool:"archive_recall"`，其余字段同层：`{"action":"blocks"}` 枚举块；`{"action":"search","query":"字面量"}` 查原文；`{"action":"user_messages"}` 只列真实提问；`{"action":"read","blockId":"sb:<runId>:<序号>"}` 返回摘要与 sources，沿来源对 b: 块使用 read 读原文。沿用动作和参数，把 nextOffset 传作 offset 直到 null；cp: 来源独立分页，使用 read 与同一 blockId，把 nextSourceOffset 传作 sourceOffset 直到 null；NOT_AVAILABLE 表示不可用。只读当时交给 Pi 的文本，不能还原上游已截断内容、二进制或工具参数，不能证明当前文件仍一致。
- **隔离**：归档不复制系统提示、自动召回和 Todo 增量、模型协议签名、私有推理、VAbility 或回读结果。用户原文及终稿取自获准历史；成功提交才发布，取消、失败或撤权不扩大可见范围。改写问答后原回执失效，删除、重生成替换及回放资格丧失时清退相关侧档。重新绑定工程或模型可能改变回放范围。摘要不会自动常驻下一轮，也不会替代真实聊天。仅迁移确定性回执折叠与可逆查读，不是完整 DSH 事件存储或语义摘要服务。

## 还原与离线验证

```bash
P="$PWD/previews/vchat-full"
node "$P/prepare.mjs" "$VCHAT_REPO" "$OUT"
```

- 从仓库根启动时使用 `.fold-app` 作为 `OUT`。依赖安装、Electron、winHistory 编译和完整回归见[桌面开发说明](../../docs/native-handoff.md)。
- VCPToolBox / `ProjectForge` 可选接入步骤见 [`docs/vcp-integration.md`](../../docs/vcp-integration.md)。

### 可选：VCP 日记工具包

后端需配套 VCPToolBox `routes/threadfoldContext.js` 与 `routes/threadfoldDiary.js`，启用 DailyNote、DailyNoteManager、DailyNoteSearcher 和 LightMemo。给 `THREADFOLD_CONTEXT_GRANTS` 中**要授权的那个摘要**对应的对象增加 `"diary":true`，保留其余字段。重启 VCP 和折页。撤销时删除该字段并重启 VCP。旧凭据默认不提供此包。不要向模型提供密钥。

这是原生插件级权限，不局限于角色卡的被动召回范围，包含跨库检索、写入、合并和移动到「已整理」。仅为可信角色启用。授权的桌面前台首轮直接提供 `diary_create`、`diary_update`、`diary_recall`（含字段说明，不传 `command`），分别调用 DailyNote 创建、修改及 LightMemo SearchRAG。`vability({action:"get",ref:"diary"})` 返回进阶手册，`fc` 中指定 `tool:"diary"`，`command` 与参数同层（list、organize、archive、associate、search、investigate、memory_ab + 本轮分页 more）。查手册不改变工具声明。不需要 HumanTool 令牌。长回执在桌面侧按页取回，不会重新执行写入。请求失联须先核对，部分成功看逐项结果。Jev、精排和总结可能发往配置的外部服务。

### 桌面能力包约定

[折页工具开发指南：添加、注册、授权、使用与验收](../../docs/desktop-tools.md)（含可运行的本地插件、Pi 命名规则与内置 Reader 接线示例）。
桌面前台的 `vability` 只查知识：`list` 返回当前授权目录，`get` 返回手册和参数签名。`fc({tool:"project_forge",command:"ListProjects"})` 为档案级调用示例。扩展自带 tool 或 ink 字段时以 arguments 对象传业务参数。无需 load/unload，重开后授权仍有效就能直接执行；历史手册不是凭证。宿主逐次校验真实目标、授权和参数。非桌面测试协议不变。
