# Threadfold 桌面开发

唯一桌面源码是 [previews/vchat-full](../previews/vchat-full/)。目录名沿用早期约定。仓库根不再是 Electron 应用；`npm start` 转到 `.fold-app` 的 `npm run desktop`，由 `modules/fold/fold-desktop.cjs` 启动 `main.js`。根目录的 `runtime/` 与 `desktop/*.mjs` 仅供独立内核、无界面适配器与实验使用，不会改变桌面行为。

## Windows · Git Bash · Node 24

需要 Git、Python 和 Visual Studio C++ 生成工具。`VCHAT_REPO` 指向包含下述提交的本地 VCPChat 仓库，不要求切换其分支。只读取该仓库的 Git 对象，不会使用本地改动。

```bash
npm run restore -- "$VCHAT_REPO" .fold-app
(
  set -e
  cd .fold-app
  npm ci --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org/ --replace-registry-host=always
  node node_modules/electron/install.js
  node node_modules/node-gyp/bin/node-gyp.js rebuild --directory=modules/services/winHistory
  bash ../previews/vchat-full/test-node.sh
)
npm start
```

还原目标必须不存在。已有 `.fold-app` 时，先关闭开发实例，保留要回写的改动并将旧目录改名。运行档案默认位于 `%LOCALAPPDATA%/Threadfold-Desktop-v1`；测试可将 `VCPCHAT_DESKTOP_ROOT` 设为新的绝对路径。不要把日用档案放进源码或还原目录。

## 修改与验证

- 宿主差异保存在 `host.patch`，新增文件保存在 `files/`，两者按相对路径还原。`files/modules/fold` 是桌面内核；`plugins/` 是独立的扩展开发与测试目录。
- 还原目录是一个变更已暂存的独立 Git 仓库。不要直接提交该仓库，也不要把其整个目录拷回根目录。回写差异时保留原始行尾，同步 `manifest.json` 的源文件摘要、补丁摘要和树标识，文件数有变时同步 `prepare.mjs` 的计数。用新目录重新还原并复测。
- 根目录运行 `npm ci --ignore-scripts`、`npm test` 和 `node --test previews/vchat-full/plugins/*.test.mjs`。它们不替代上面还原后的桌面测试。桌面改动也应使用独立档案做界面验收。

## 来源与许可

主窗基于 [lioensky/VCPChat 及贡献者，41464eb6](https://github.com/lioensky/VCPChat/tree/41464eb6f93c362f196367b6f45b69873e896d40)，在原生界面接入 Fold/Pi、施工台与侧栏等；修改范围见 [还原清单](../previews/vchat-full/manifest.json)。原作及相关改编遵循 [CC BY-NC-SA 4.0](../LICENSE)，第三方库、图标与字体保留各自许可。
