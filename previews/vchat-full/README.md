# 完整 VChat / Fold + Pi · 代码检查点

这是基于 `Lutra23/threadfold:next/vchat-native` 的**可重建源码存档**，不是对 Threadfold 根目录的直接替换，也不是发布包。根目录仍运行协作分支原有实现。目标是让评审者以完整 VCPChat 为宿主，检查日常对话、工具调用与多轮续接；此处不新增业务功能。

## 为何采用差量

- [Threadfold，Lutra23 及贡献者](https://github.com/Lutra23/threadfold/tree/fde31ef977d9ccbcc0d69db8e29f451afd8137cc) 是本交付分支的 Git 基线。
- [VCPChat，lioensky 及贡献者](https://github.com/lioensky/VCPChat/tree/41464eb6f93c362f196367b6f45b69873e896d40) 是完整应用基线。两仓的入口、依赖锁、渲染及数据服务结构不同。**不要在 Threadfold 根目录应用补丁。** 不合并无关 Git 历史，不重复提交未修改的上游素材、预编译程序或个人目录。
- [host.patch](host.patch) 是 38 个已有文件的 Git 文本差异；[files/](files/) 是 68 个新增文件的原路径内容。[manifest.json](manifest.json) 标明原始 blob、改动后的 SHA-256 及期望的完整 Git 树。恢复命令使用本地 Git 对象，拒绝复用已存在的输出目录，绝不向输入仓库写入。需要已取得该版本的 VCPChat 仓库；不需要本地开发者的改动或同名工作区。

## 仅离线检查，不启动桌面

Windows、Git Bash、Node 24、npm 11、Python 3（`python` 可用）；Rust 测试另需可用的 Windows Rust/C++ 构建工具链。以下示例在 Threadfold 根目录执行。`VCHAT_REPO` 指向已有的可信本地 VCPChat 克隆，包含上述提交。输出选新空路径，父目录须存在；建议使用较短的绝对路径。依赖缓存须预先备好；离线缺包会直接失败。

```bash
set -euo pipefail
PREVIEW="$PWD/previews/vchat-full"
VCHAT_REPO=/path/to/local/VCPChat
OUT=/path/to/new/review-checkout
node "$PREVIEW/prepare.mjs" "$VCHAT_REPO" "$OUT"
cd "$OUT"
git diff --cached --stat
git write-tree
npm ci --offline --ignore-scripts --no-audit --no-fund --no-update-notifier
bash "$PREVIEW/test-node.sh"
bash "$PREVIEW/test-cds.sh"
```

`prepare.mjs` 在新目录的分离 HEAD 上暂存 106 个文件，不提交、不推送，不运行下载脚本。5,454 个文件的预期树为 `fa9f434d7b8cbc7a93a172d41830e66b71357c9d`。如果验证失败，保留现场排查并另选新输出目录；不要对个人工作树执行重置。两个新增测试文件 `native-deployment.test.mjs` 和 `native-model-settings.test.mjs` 保留原文末尾空行，完整 `git diff --cached --check` 会报告这两处格式提示。Windows 的原版 CRLF 文件请按原字节读取。

`test-node.sh` 校验 workspace 和定向 Node 套件。`test-cds.sh` 在还原目录的 `artifacts/` 下离线编译独立调试二进制，执行 Rust 测试和合成回环联测；不会安装或替换现役服务。工具测试不调用真实工具，预览不执行写操作。不使用个人数据或真实密钥，不运行普通启动、桌面打包、真实模型、自动化任务或真实同步。此处不提供个人实窗驱动和日志。

## 审阅路径与限制

1. [产品装配及授权说明](files/modules/fold/README.md) → [deployment](files/modules/fold/native/deployment.mjs) → [product](files/modules/fold/native/product.mjs)。默认关闭；合成本机端点与授权，**不是生产认证**。产品入口和工具试点是不同验证路径。
2. [模型传输](files/modules/fold/runtime/request-adapter.mjs)、[单一 Pi 循环](files/modules/fold/runtime/agent.mjs)、[上下文](files/modules/fold/runtime/context.mjs) 和 [Ink](files/modules/fold/runtime/ink.mjs)。检查工具批次配对、预算裁剪及下一问留存，不能从合成测试推导真实费用或缓存收益。
3. [权威历史](files/modules/fold/runtime/history.mjs)、[压缩页](files/modules/fold/runtime/history-blocks.mjs)、[Rust 只读适配](files/rust_chat_data_service/src/fold.rs)。长历史仍整文件原子替换；新压缩格式不能直接降级。只在临时资料目录演练，不以关闭开关代替历史回退。撤销评审只需停用并弃置独立的测试目录，不修改其他用户数据。
4. [测试入口](files/modules/fold/test/) 包含会话、工具、协议和故障回归。没有验证生产模型、真实工具或长期内存收敛；混合目录同步写入、复杂历史迁移及完整发布流程不在本次验收内。

## 来源、改动与许可

VCPChat 与 Threadfold 原作及本目录相关改编按 [CC BY-NC-SA 4.0](../../LICENSE)（署名、非商业、相同方式共享），保留原作署名。[许可副本](files/modules/fold/LICENSE) 与两份基线相同。第三方库、字体、素材依各自许可。改编与集成：KeZenkk，详见清单及后端说明。选取 Threadfold `runtime/` 与 `desktop/` 模型文件到 VCPChat `modules/fold/{runtime,model}`，增加本机路由、会话、授权、工具与测试；宿主改动含主进程、预加载、原生渲染投影、索引、备份及依赖。交付脚本与清单仅用于复验。

[协作分支的上游清单](../../docs/vchat-upstream.gitblobs) 仍描述未改动的根文件；在**还原后的 VCPChat** 中，`modules/renderer/hostedToolCallRendering.js` 从 `0e9b359ad90b521e0e36e2045ca679f3bb2623ab` 改为 `938738c4d04b6c307aa87d7d8e62d5599b8c470b`，用于原生工具卡投影。根入口、主窗、运行时与自动化工作流均未被存档覆盖。

## 本地存档复核记录

Windows / Node 24.24.0，以新目录恢复后离线安装（禁用生命周期脚本），定向 Node 680/680，Rust 242/242，合成跨进程 12/12。首次冷编译后外层计时已到，复用独立 target 重跑 Rust 和跨进程测试计数。Threadfold 协作基线自身的 Node 测试首次 323/324，`test/chat-provider.test.mjs:334` 返回 `INCOMPLETE`；不改源码再跑两轮各 324/324，原因未定。上述为本地记录，不替代 CI、可见窗口、长时内存、打包及生产验收。
