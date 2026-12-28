# 原生主窗开发交接 · next/vchat-native

这是折页的协作分支，不是正式升级包。基线 `Lutra23/threadfold@ff486af9`。只需本仓库，不需要相邻 VCPChat 仓库、真实模型或个人数据。

## 开工（Windows，Node.js 24，Git）

```sh
git clone --branch next/vchat-native https://github.com/Lutra23/threadfold.git
cd threadfold
git switch -c feat/my-task
npm ci
npm start
```

把 `my-task` 换成自己的任务名。首次安装需要能访问 npm 和 Electron 下载源。若禁止安装脚本，用 `npm ci --ignore-scripts` 后单独运行 `node node_modules/electron/install.js`。在新建助手中用离线回声首发并重开。开发版使用 `threadfold-vchat` 的 Electron 用户目录，不导入旧版配置。不要提交密钥、用户目录、截图、日志或 dist。

```sh
npm test
npm run test:chat
node scripts/desktop-check.cjs probe preview render
node scripts/package-win.cjs --check
node scripts/desktop-check.cjs vchat
```

`test:chat` 串行跑正式入口、会话、原生渲染和模型回环。`render` 是旧渲染对照，不证明新主窗的富媒体能力；`preview` 的 HTML 部分也使用旧夹具。打包检查只生成临时目录。最后一条是保留的旧版视觉门禁，已知失败见下。除非另有明确授权，不运行 `live-model.cjs --send`，它会使用本机配置外发请求。

有写权限者 `git push -u origin HEAD`，否则推到自己的 fork。开 PR 时**手动选 base `Lutra23/threadfold:next/vchat-native`**，不要选默认 main。附任务范围、复现步骤、测试输出和尚未验证的项。PR 触发 Windows offline 工作流；开发分支 push 本身不触发。不直接改共享分支，不把这条线合入 main。

## 任务边界

- **界面与回归**：`main.html` → `fold/main.mjs` → `desktop/vchat/shell.mjs`。`scripts/vchat.cjs` 首次失败为海面高光 `checkGlint('sea')`。旧测试和 `desktop/vchat/motion.mjs` 使用海面 PNG 的固定坐标，原生 `styles/themes.css` 默认引用另两张 JPG。先用计算样式确认当前场景，区分产品主题选择和测试夹具；继续验证后续侧栏页签、窗口还原、切页和主题。不得跳过整套检查。
- **渲染和媒体**：`fold/renderer.mjs` 接原版 `modules/messageRenderer.js` 与流式投影。用 `scripts/fold-render-smoke.cjs` 验证；另补真实主窗 HTML、SVG、公式、图表、媒体及交互对照。不要为通过测试开放任意网络、脚本或系统桥。长消息会让离屏行成为冷壳，滚回可见区后再断言原文与状态。`desktop/vchat/render/` 仍有状态、媒体和对照测试依赖，不能整目录删。
- **内核与交付**：`runtime/` 是请求和持久化事实源，不让渲染器写历史。核对升级/降级时的角色、会话和加密凭据隔离；只用合成目录。发布前复审打包产物 `dependencies.tsv` 中 `review required` 的依赖和前端库许可。以上四类检查未闭环前不作为发布版。

## 来源

VCPChat 原作：[lioensky 及贡献者，41464eb6](https://github.com/lioensky/VCPChat/tree/41464eb6f93c362f196367b6f45b69873e896d40)。原作及相关改编按 [CC BY-NC-SA 4.0](../LICENSE) 署名、非商业、相同方式共享；第三方库与字体依各自许可。根 `main.html` 为改编主窗，`fold/` 为适配层。未经改动的上游依赖见 [Git blob 清单](vchat-upstream.gitblobs)，每行上游对象 ID 和仓内路径，可用 `git rev-parse HEAD:modules/messageRenderer.js` 等核对。更新时审查上游差分、记录偏离并复测，不合入整棵无关历史。旧资源来源另见 [SOURCES](../desktop/vchat/SOURCES.md)。
