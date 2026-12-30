# VChat 原生主窗 + Fold/Pi 核心预览（独立桌面配置与极简拆舱版）

本目录提供基于完整 VCPChat（`41464eb6f93c362f196367b6f45b69873e896d40`）还原评审工作树的离线快照。不依赖外部服务、个人配置或预编译产物。

## 结构与规模

- `manifest.json` + `prepare.mjs`：离线校验并物理移除 **3,409 个非核心外围文件**，应用 **90 个宿主文件补丁**与 **113 个新增源码文件**（共 **203** 处有效变更），还原为 **2,090 个文件**的极简树 `42877f460865d795f64be20a36ffc5278fb0b644`。
- `host.patch`：保留宿主界面、设置面板、流式通感与 SVG 渲染、未读观看同步、窗口尺寸持久化与 Fold/Pi 路由接线补丁。
- `files/`：`modules/fold/` 单一 Pi 循环、桌面系统级 `safeStorage` 密钥钥匙扣、仓库原生工具集（`web_fetch`、`web_search`、`read_note`、`memory_search` 等）、可选 `winHistory` 共享读者原子替换源码及配套回归测试。

## 本次新增：免弹窗正式桌面设置、仓库原生工具与深度去残留

1. **正式桌面设置与本机加密存钥（`provider: "desktop"`）**：无需每次启动弹窗输入临时令牌或受 12 次试用配额限制；直接在「全局设置 → 服务器连接」填写兼容 `/v1` 的服务地址与密钥，通过系统 `safeStorage` 独立加密保存（`settings.json` 恒不落明文），重启自动生效并刷新模型列表。
2. **Threadfold 仓库原生非 VCP 工具直连 Pi 单循环**：内置公网网页正文提取 `web_fetch`（含标题提取与 DNS 防内网 SSRF）、可选 Brave 公网搜索 `web_search`、授权本地笔记读取 `read_note`、中文复合词记忆检索 `memory_search` 及计算/时间工具，长回执按批次自动折叠。
3. **深度清理 VCP 残留与体验打磨**：物理移除翻译、日志、旧组件库及 6 个废弃设置分区 Schema，彻底剔除「高级功能 / 用户身份 / 快捷操作 / 右键菜单 / 助手侧栏」中的全部 VCP 废弃开关；修复看帖误标未读、右侧栏双标签滑块居中、围栏 SVG 代码块自动图像预览，并补齐 `window-state.json` 窗口尺寸/位置/最大化独立持久化。

## 还原与离线验证

```bash
P="$PWD/previews/vchat-full"
node "$P/prepare.mjs" "$VCHAT_REPO" "$OUT"
cd "$OUT"
npm ci --offline --ignore-scripts --no-audit --no-fund --no-update-notifier
bash "$P/test-node.sh"
```

- 空目录还原后定向 Node 测试：**863/864**（0 失败；唯一 1 项跳过为 `--ignore-scripts` 未编译可选 `winHistory` C++ 扩展时的原生替换用例）。
- Threadfold 根自测：`node --test --test-reporter=tap --test-timeout=20000 --test-concurrency=2 test/*.test.mjs` **324/324**（0 失败）。
