# 完整 VChat + Fold/Pi · 原生主窗评审预览

以完整的 VCPChat 为宿主，验证日常对话、工具调用及多轮续接。本目录是**可还原源码差量，不是安装包**。它不会切换 Threadfold 根入口，也不需要个人账户、真实模型、外部服务或相邻的开发者工作区。请勿在 Threadfold 根目录直接应用补丁。

## 先看这里

- 协作基线：[Lutra23/threadfold · next/vchat-native](https://github.com/Lutra23/threadfold/tree/fde31ef977d9ccbcc0d69db8e29f451afd8137cc)。应用基线：[lioensky/VCPChat · 41464eb6](https://github.com/lioensky/VCPChat/tree/41464eb6f93c362f196367b6f45b69873e896d40)。保留完整 `main.html` 与原生消息渲染器，不重复上传原仓素材、依赖或二进制。
- [host.patch](host.patch) 是 61 个原文件的完整 Git 差分，含 `main.js`、渲染器、样式、服务、Rust 只读索引及锁文件。[files](files/) 存放 108 个新增文件。[manifest.json](manifest.json) 列明原始 blob、改动后 SHA-256 和预期 Git 树。**公开版仅供离线评审**：体验端点替换为保留域 `.invalid`，未附个人配置、会话和凭据。请勿输入真实令牌或运行交互入口。
- [Fold 装配](files/modules/fold/README.md) 仅显式启用，普通启动不切换。[上下文](files/modules/fold/runtime/context.mjs) → [Pi 单一执行循环](files/modules/fold/runtime/agent.mjs) → [模型适配](files/modules/fold/runtime/request-adapter.mjs)；[提交历史](files/modules/fold/runtime/history.mjs) 及 [CDS 只读桥](files/rust_chat_data_service/src/fold.rs)。新历史压缩格式不可直接降级，仅在一次性目录测试。没有签收生产切换、双向同步、长期资源及打包。
- 重点审阅渲染：还原后检查 `styles/messageRenderer.css`、`modules/renderer/{streamIslandGate,streamManager,strictAnimationIsland}.js` 与 `modules/messageRenderer.js`。助手正文带 `div#vcp-root` 时，外层取布局既有的宽度上限，内层消除窄上限与横向空边；普通短消息不拉伸。主列表预留滚动条位置。保留流式淡入、严格闭合和执行隔离；避免空容器先上屏，隐藏标记不占正文逐字播放预算。严格解析器不是安全沙箱。

## 第二阶段增量：独立日用入口（仅源码评审）

- [持久档案](files/modules/fold/native/daily-profile.cjs)：与一次性体验目录分离，重开复用助手、话题和已提交历史。每次启动重新授权，切换授权再切回也不恢复旧回放资格。历史在本地不加密。公开版不要运行交互入口或输入令牌。
- [独立索引](files/modules/fold/test/integration/daily-index.mjs)：仅日用模式下，Rust 通过私有管道读取已提交历史并维护派生索引；旧聊天 API 不开放。索引缺失、崩溃或版本不符时可继续使用 Fold 对话。未随仓提供新 EXE。
- [关窗保护](files/modules/fold/test/native-daily-profile.test.mjs)：原生关窗与标题栏退出均等待保存结果。若写盘失败，保留补存操作而不请求模型；只有成功退出时才释放授权并启动退出超时。强退、断电仍可能丢失内存中尚未保存的回答。
- 开发树隔离验证：隐藏的 Windows Electron 主窗，合成令牌、模拟模型、独立临时档案。两条关闭路径分别模拟连续写满错误超过 31 秒，恢复后每条只补存一次，重开不重发。交互和故障注入驱动未打包；非无替身在线、可见或发行验收。

## 第三阶段增量：前端核心体验对齐与 Pi 极简产品运行时

- **气泡头部、乐观预览与受限剪贴板**：回答署名与起始毫秒持久化，首帧起保持 17px 头部高度与临时/正式楼层衔接；发送与 `data-send` 快捷按钮支持即时乐观预览、代际滚底与拒发退稿保草稿；受保护窗口右键菜单在真实点击栈内同步提取纯文本；长历史渐进挂载续期；Windows 历史写盘支持有界短锁重试与可选 `winHistory` 共享读者原子替换（未编译原生扩展时自动回退）。
- **Pi 极简产品运行时（路线 A · 运行时断电与入口收口）**：Fold 产品启动时默认停用 `DeskPet` 与 `WarpedFieldAtlas`（零磁盘副作用），主进程跳过游戏、文坊、学术、音乐/音频引擎、语音/TTS、心情、论坛、骰子、桌面远控与旧群聊加载，渲染进程将旧单聊 `contextCompactionService` 改为按需动态导入，同时完整保留 **Loom、侧栏/外链浏览器与 Tavern 规则**。开发树隐藏 2K 主窗实测：已加载工程模块由 **326 降至 197**（减少 129 个外围模块），主进程工作集由 **360.56 MiB 降至 151.01 MiB**（降低 58.1%）。

## 还原与离线验证

Windows Git Bash、Node 24、npm 11、Python 3（`python`）。从 Threadfold 根目录执行。先备好含上述提交的可信 VCPChat 本地仓和依赖缓存。选择不存在的新目录，父目录须存在；路径宜短。`prepare.mjs` 仅从本地提取原始 Git 对象，拒绝覆盖，输出为分离 HEAD 上暂存的修改，不运行安装或应用入口。

```bash
set -euo pipefail
PREVIEW="$PWD/previews/vchat-full"
VCHAT_REPO=/path/to/local/VCPChat
OUT=/path/to/new/review-checkout
node "$PREVIEW/prepare.mjs" "$VCHAT_REPO" "$OUT"
cd "$OUT"
git write-tree
npm ci --offline --ignore-scripts --no-audit --no-fund --no-update-notifier
bash "$PREVIEW/test-node.sh"
```

预期 5,494 个文件，树 `6113d08dd406f296b91bfdd8bbb2bf69c7ca0e99`。Windows 下请保留 CRLF。仅在另备 Rust/C++ 工具链及 Cargo 缓存时，可从还原目录运行 `bash "$PREVIEW/test-cds.sh"`（独立 target，离线）。脚本只应在一次性还原目录中运行：保留原服务，拒绝覆盖已有的独立索引程序。预览可通过弃置独立评审目录撤销，不要重置个人工作树。

## 实测与限制

- Node 24.24.0，以上还原流程和定向测试 883/884（0 失败；唯一 1 项跳过为 `--ignore-scripts` 未编译可选 `winHistory` C++ 扩展时的原生替换用例，编译后全过）。还原目录内 `test-cds.sh` 通过：离线 Rust 242/242，跨进程 16/16（原桥 12 项、独立索引 4 项）。协作分支根 CI 不代替预览还原测试。
- 本地开发树、Electron 原生主窗、模拟 SSE：依次生成双栏报纸、本地工具卡后的夜航记录、三栏折页。记录初次有标题、正文、终稿和切话题回读时的根宽度。1494px 布局轨道上三条正文均稳定为 1191px，宽屏对照 1340px，短消息 62px，无横向溢出。数值依赖主题和窗口尺寸；相关回归见 [布局测试](files/tests/chat-island-width.test.mjs)。不附本机自动化或图片。
- 扩大渲染回归 216/217。既有 `history preparation failure leaves the message root visible` 仍报 `Missing expected rejection`（修复前亦复现）。可用 `node --test --test-name-pattern="history preparation failure" tests/message-renderer-animation-island.test.mjs` 单独核查。此项位于上述定向套件之外。

## 许可与来源

VCPChat（lioensky 及贡献者）、Threadfold（Lutra23 及贡献者）原作和相关改编按 [CC BY-NC-SA 4.0](../../LICENSE)（署名、非商业、相同方式共享），[许可副本](files/modules/fold/LICENSE) 保留。第三方库、字体、素材各依其许可。集成与修改：KeZenkk。选取 Threadfold `runtime/` 与 `desktop/` 模型文件改编至 VCPChat `modules/fold/{runtime,model}`，增加本机授权、会话、服务和测试。上游 [原生交接说明](../../docs/native-handoff.md) 和根文件未改动。
