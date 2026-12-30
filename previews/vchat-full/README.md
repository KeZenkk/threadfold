# VChat 原生主窗 + Fold/Pi 核心预览（独立桌面配置、极简拆舱与 100x 性能提速版）

本目录提供基于完整 VCPChat（`41464eb6f93c362f196367b6f45b69873e896d40`）还原评审工作树的离线快照。不依赖外部服务、个人配置或预编译产物。

## 结构与规模

- `manifest.json` + `prepare.mjs`：离线校验并物理移除 **3,409 个非核心外围文件**，应用 **94 个宿主文件补丁**与 **117 个新增源码文件**（共 **211** 处有效变更），还原为 **2,094 个文件**的极简树 `5946e4e6b702b5809fc4e976362de84cef43503f`。
- `host.patch`：保留宿主界面、零环境变量原生桌面直启、设置面板、`#vcp-root` 分层增量锁定流式渲染、3,000 楼长话题按需尾窗分页、重型引擎流式后台预热、毛玻璃排版隔离、SVG 自动渲染、未读观看同步、窗口尺寸持久化与 Fold/Pi 路由接线补丁。
- `files/`：`modules/fold/` 单一 Pi 循环、桌面系统级 `safeStorage` 密钥钥匙扣、仓库原生工具集（`web_fetch`、`web_search`、`read_note`、`memory_search` 等）、`vcpRootIncrementalStream` 与 `heavyEnginePreloader`、可选 `winHistory` 共享读者原子替换源码及配套回归测试。

## 本次新增：四大带保护锁极限性能提速、零环境变量直启与流式零空框体验

1. **通感大卡片（`#vcp-root`）分层闭合锁定 + 终态原地转正**：未闭合 `<style>/<script>` 零 DOM 注入，已闭合子树单次锁定永不重扫，流尾 `TextNode` 逐字生长且终态同一节点原地转正（遇残缺未配对标签/协议块自动回退原路径）；21KB 大卡片真实 Chromium 总解析降至 **0.60 ms**（提速 >135x，单帧 P99 **0.20 ms**）。
2. **3,000 楼长话题按需尾窗分页 + 50 楼宽裕热缓冲 + 全局单观察器 + 增量同步**：切题首屏仅 **5.81 ms**（空闲微帧补齐最近 50 楼缓冲共 **7.05 ms**，50 楼内上下翻动画不重播，上滚距顶按需无跳屏续载）；3,000 个独立 `MutationObserver` 合并为容器级唯一 **1 个**；Fold 密封页缓存预热与行投影增量复用使单轮同步降至 **0.68 ms**。
3. **重型图形引擎移出首屏阻塞并流式预热 + 毛玻璃安全排版隔离**：`Three.js / Pixi.js / Pele` 移出 `<head>` 同步阻塞（立减 **2.16 MB / 87.6%** 阻塞脚本，保留 17KB `anime.min.js` 常驻并在流式期后台预热）；`.md-content` 与 `.chat-input-card` 施加 `contain: layout style`（禁加 `paint` 且避开父层 Backdrop Root，100% 保留出血阴影与深浅主题毛玻璃）。
4. **零环境变量原生直启、快捷按钮默认激活与流式画布实时编织进度**：裸跑 `electron .` / `npm start` 原生直入极简桌面档案（无需外部注入环境变量）；补齐 `enableAiMessageButtons` 默认开启防止保存设置时误关 `data-send` 交互按钮；根治首包残缺标签 `<d` 提前清空思考提示导致的空白胶囊框，前置样式生成期实时显示 `✦ 正在编织视觉画布 (X.X KB)...` 并在可见元素到达时 0ms 破壳展开。

## 还原与离线验证

```bash
P="$PWD/previews/vchat-full"
node "$P/prepare.mjs" "$VCHAT_REPO" "$OUT"
cd "$OUT"
npm ci --offline --ignore-scripts --no-audit --no-fund --no-update-notifier
bash "$P/test-node.sh"
```

- 空目录还原后定向 Node 测试：**870/871**（0 失败；唯一 1 项跳过为 `--ignore-scripts` 未编译可选 `winHistory` C++ 扩展时的原生替换用例）。
- Threadfold 根自测：`node --test --test-reporter=tap --test-timeout=20000 --test-concurrency=2 test/*.test.mjs` **324/324**（0 失败）。
