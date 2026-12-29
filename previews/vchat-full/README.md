# 完整 VChat + Fold/Pi · 原生主窗评审预览

以完整的 VCPChat 为宿主，验证日常对话、工具调用及多轮续接。本目录是**可还原源码差量，不是安装包**。它不会切换 Threadfold 根入口，也不需要个人账户、真实模型、外部服务或相邻的开发者工作区。请勿在 Threadfold 根目录直接应用补丁。

## 先看这里

- 协作基线：[Lutra23/threadfold · next/vchat-native](https://github.com/Lutra23/threadfold/tree/fde31ef977d9ccbcc0d69db8e29f451afd8137cc)。应用基线：[lioensky/VCPChat · 41464eb6](https://github.com/lioensky/VCPChat/tree/41464eb6f93c362f196367b6f45b69873e896d40)。保留完整 `main.html` 与原生消息渲染器，不重复上传原仓素材、依赖或二进制。
- [host.patch](host.patch) 是 45 个原文件的完整 Git 差分，含 `main.js`、渲染器、样式、服务、Rust 只读索引及锁文件。[files](files/) 存放 92 个新增文件。[manifest.json](manifest.json) 列明原始 blob、改动后 SHA-256 和预期 Git 树。**公开版仅供离线评审**：体验端点替换为保留域 `.invalid`，未附个人配置、会话和凭据。请勿输入真实令牌或运行交互入口。
- [Fold 装配](files/modules/fold/README.md) 仅显式启用，普通启动不切换。[上下文](files/modules/fold/runtime/context.mjs) → [Pi 单一执行循环](files/modules/fold/runtime/agent.mjs) → [模型适配](files/modules/fold/runtime/request-adapter.mjs)；[提交历史](files/modules/fold/runtime/history.mjs) 及 [CDS 只读桥](files/rust_chat_data_service/src/fold.rs)。新历史压缩格式不可直接降级，仅在一次性目录测试。没有签收生产切换、双向同步、长期资源及打包。
- 重点审阅渲染：还原后检查 `styles/messageRenderer.css`、`modules/renderer/{streamIslandGate,streamManager,strictAnimationIsland}.js` 与 `modules/messageRenderer.js`。助手正文带 `div#vcp-root` 时，外层取布局既有的宽度上限，内层消除窄上限与横向空边；普通短消息不拉伸。主列表预留滚动条位置。保留流式淡入、严格闭合和执行隔离；避免空容器先上屏，隐藏标记不占正文逐字播放预算。严格解析器不是安全沙箱。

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

预期 5,478 个文件，树 `a92e2b37ce12020a9e630137c14972a347f948a7`。Windows 下请保留 CRLF。仅在另备 Rust/C++ 工具链及 Cargo 缓存时，可从还原目录运行 `bash "$PREVIEW/test-cds.sh"`（独立 target，离线），本轮未复跑。预览可通过弃置独立评审目录撤销，不要重置个人工作树。

## 实测与限制

- Node 24.24.0，以上还原流程和定向测试 811/811；Threadfold 原目录自测首次 323/324（Windows 临时目录清理 ENOTEMPTY），未改源码复跑 324/324。协作分支根 CI 不代替预览还原测试。
- 本地开发树、Electron 原生主窗、模拟 SSE：依次生成双栏报纸、本地工具卡后的夜航记录、三栏折页。记录初次有标题、正文、终稿和切话题回读时的根宽度。1494px 布局轨道上三条正文均稳定为 1191px，宽屏对照 1340px，短消息 62px，无横向溢出。数值依赖主题和窗口尺寸；相关回归见 [布局测试](files/tests/chat-island-width.test.mjs)。不附本机自动化或图片。
- 扩大渲染回归 216/217。既有 `history preparation failure leaves the message root visible` 仍报 `Missing expected rejection`（修复前亦复现）。可用 `node --test --test-name-pattern="history preparation failure" tests/message-renderer-animation-island.test.mjs` 单独核查。此项位于上述定向套件之外。

## 许可与来源

VCPChat（lioensky 及贡献者）、Threadfold（Lutra23 及贡献者）原作和相关改编按 [CC BY-NC-SA 4.0](../../LICENSE)（署名、非商业、相同方式共享），[许可副本](files/modules/fold/LICENSE) 保留。第三方库、字体、素材各依其许可。集成与修改：KeZenkk。选取 Threadfold `runtime/` 与 `desktop/` 模型文件改编至 VCPChat `modules/fold/{runtime,model}`，增加本机授权、会话、服务和测试。上游 [原生交接说明](../../docs/native-handoff.md) 和根文件未改动。
