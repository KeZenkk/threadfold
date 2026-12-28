# H1c · RENDER / U04 独立包

依据 [施工图 §6.1、§6.4](../../../docs/blueprint.md)。H2 主窗与独立入口共用消息渲染器。正文展示不改历史、不回写模型；气泡内和独立 HTML 预览由主进程接线。

## 给 SEND 的约定

按 [独立入口](../../../scripts/render-check.html) 顺序加载本地 KaTeX 与气泡样式、marked / highlight.js / KaTeX 经典脚本，再从 `index.mjs` 导入 `mountMessages`。只需本地脚本、样式及字体，禁止外部加载；无需内联脚本、eval、Node、preload 或远程服务。主窗合流时确认 CSP 允许随包的本地字体。

```js
const view = mountMessages(container); // 空的、独占的消息滚动容器
view.update(rows);                     // 每次传当前完整有序行列表，不是增量字符
view.dispose();                        // 解绑后旧实例不再写入
```

只读行 `{scope,runId,role,text,state,activity?,failure?,images?}`，键 `(scope,runId,role)` 在列表中唯一。甲负责快照排序、过滤迟到结果、首字前保留同键等待行、活动覆盖等待、终止后移除空稿与缺失行、终态只投影一次。RENDER 只持有挂载行及其对应 DOM，不订阅、不调工具、不把展示内容交回模型，对上层 composer 保持零依赖。用户行支持多模态附图网格（Blob URL 在行更新/移除/卸载时自动 `revokeObjectURL`）并直接渲染正文；活动回答按稳定块渐进排版；代码围栏内已结束的行逐行高亮，表头和分隔行成立后追加完整表行，独占行公式与 details 等待闭合。未确定的尾稿保留原文。修订稿重置流位置；提交时按完整 Markdown 校正跨段引用和列表，复用结果一致的前缀节点。主窗和独立测试共用 `content.css` 的正文排版规则。取消、失败、中断由用户行说明。失败保留的片段另标为未完成，不充当终稿。顺序相同只比较字段，变化后缀按需临时索引；重复快照不写 DOM。首次挂载仍呈现完整历史。

## 来源和差异

上游：[lioensky/VCPChat 及其贡献者，0f2b17ca](https://github.com/lioensky/VCPChat/tree/0f2b17ca3f55477ca3a1b3a6a3edcd3c44e66d29)。原作与本次相关改编沿用 [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/)，保留[上游许可及声明](https://github.com/lioensky/VCPChat/blob/0f2b17ca3f55477ca3a1b3a6a3edcd3c44e66d29/LICENSE)，限非商业用途。以下 R/ 指上游 `modules/renderer/`。H2 另以 [VCPChat 7e73ac54](https://github.com/lioensky/VCPChat/tree/7e73ac542b5abd82bbef4b400d0082bccc41406e) 对照稳定块、活动代码行和 HTML 入口；不包含用户数据。

| 来源 | 本目录目标 | 处理 |
| --- | --- | --- |
| R/domBuilder.js、styles/chat.css | bubble.mjs、bubble.css | 改编 createMessageSkeleton、气泡层级、角色与主题选择器；状态独立于正文。行无头像、历史时间或显示名，采用“你 / AI”，不伪造时间与头像。需要额外展示事实时由甲乙确认来源。 |
| modules/messageRenderer.js、R/contentPipeline.js | index.mjs、content.mjs | 拆出展示职责，按行协调；不移入旧订阅、编辑、工具扫描、hosted 历史与 VCP 解析。 |
| R/markdownPolicy.js | vendor/markdownPolicy.mjs | 原模块按 Git blob 校验后改扩展名，沿用单波浪线与中文链接边界策略。 |
| R/renderTemplateCompiler.js、R/mathRenderer.js | content.mjs | 改编公式分隔与转义；按表达式隔离宏，trust=false，直接生成 KaTeX DOM，不缓存 HTML。仅惰性 template 解析标记，再正向重建静态元素，不搬运原节点、事件、样式表、外链或远端图；卡片的行内声明由 card.mjs 单独校验。保留图片描述和链接正文。代码内不处理表情与公式。 |
| vendor/marked.min.js、vendor/highlight.min.js、vendor/atom-one-light.min.css | vendor/ 同名 JS、bubble.css | 两个 JS 按固定提交核验并原样复用；按 Atom One 词类分组适配局部主题色。见 [marked 18.4.2 许可](vendor/marked.LICENSE) 和 [highlight.js 11.9.0 许可](vendor/highlight.js.LICENSE)。 |
| vendor/katex.min.js、样式和字体 | vendor/katex.min.{js,css}、vendor/fonts/ | 不混用旧库与缺失的字体回退文件。取 [KaTeX 0.16.47](https://registry.npmjs.org/katex/-/katex-0.16.47.tgz) 的配套 dist 发行件（[MIT](vendor/katex.LICENSE)），CSS 仅保留 Chromium 支持的 WOFF2；不引入 CDN。 |

第三方许可随各自发行包附带，提取前核对 npm SHA-512。表情仅使用本地 Unicode 短码（如 `:smile:`），不带入未经授权的上游图片包或解析任意路径。若 SHELL 需要原图表情，须另行核对授权与本地资源约定。

## H2 流式展示与隔离边界

- 对照 R/streamManager.js、R/streamStableBoundary.js 与 modules/messageRenderer.js。这里按有序快照在原有 DOM 上追加稳定块、代码行、表行；修订重置游标，终稿统一重排。逐行高亮可能与跨行词法的终稿着色不同。不引入另一套消息存储或 morphdom。
- 助手的 svg 围栏由本地 svg.mjs 增量转换为 Canvas 2D 操作，识别基础图元、路径、分组、变换、线性及径向渐变等。裁剪、滤镜、内部引用、样式等复杂合成经静态标签和资源校验后，用本地 Blob 图片解码到同一画布。按 viewBox 推导 auto 尺寸。流式底图不执行动画。整图校验通过后，允许几何元素上的 animateTransform（rotate / translate / scale）、animate（opacity / fill-opacity / stroke-opacity）及 path 上的 animate（d），使用本地 Blob 图片播放并回收 URL，不向聊天 DOM 插入活动 SVG。脚本、外部资源和不支持的动画回退源码。终稿可切换源码。
- [视觉卡片](card.mjs) 在受限的 HTML 元素中逐条应用允许的行内样式；不安装模型样式表，不执行事件。卡片内紧跟 code 的复制按钮由宿主重建，仅在用户实际点击时复制前面的代码文本。流式卡片和未闭合的 html 代码块只预绘静态内容，按当前块的增长量合并刷新。
- 对照 R/contentProcessor.js 的 setupHtmlPreview。助手的闭合 html 围栏在可见时，经 [气泡占位](inline-html.mjs) 在独立 WebContentsView 中自动运行内联脚本、样式及 Canvas。它不属于聊天 DOM。隔离世界测量文档高度，宿主按内容调整占位，超过原生尺寸范围时保留内部滚动。离开可视区、切换源码或换题会销毁，返回重建。另开独立窗口仍需确认；两者使用[同一隔离策略](../../html-preview.mjs)。拒绝导航、外部资源、下载与权限请求；没有 Node、聊天桥、模型、工具或文件权限。不同预览独立分区，主窗销毁时清理。拒绝外链不销毁当前画布。
- 气泡内展示 Pi 真实工具与本轮本地检索的活动状态，不把 VCP 文本标记当调用。参考资料经独立授权，按关键词命中段落或通过 search_local_references 原生 FC 续跳；不移植原版离屏 DOM 窗口化、语音联动、独立动画脚本岛和任意作用域 CSS；不包含 VCPToolBox、Hosted Tool 批次协议、向量库或 RAG 观察窗。模型、工具、检索权限均不传入预览。预览没有资源配额，勿在其中输入敏感信息。

## 验证

在仓库根安装锁定依赖后执行：

```sh
npm test
node scripts/render-check.cjs
node scripts/preview-smoke.cjs
```

Node 启动隔离的 Electron 沙箱并在退出后清理临时 profile。合成行覆盖甲→甲乙→终稿→重挂、同文状态变化、状态说明、等值零写入、重排与跨话题、卸载，以及同一正文中 Markdown / 代码 / 公式 / 静态 HTML / 表情 / 脚本 / 远程图 / 伪工具标记。禁止非预期请求与开窗，页面异常或 CSP 违规均失败。独立渲染检查不授予聊天权限；preview-smoke 另用合成历史、离线 Pi 和模拟原生确认检查下一轮正文、修订源码、画布像素、控件、双窗隔离和外链拦截，不接真实供应商。

性能复测口径：Chromium 148，880×720，滚动区高 500px，N=16/256/1024 行交替问答，回答含粗体、静态斜体、公式、JS 代码、伪工具标记。最后一组从 pending/running 提交为 completed，正文相同。对同一个包交替执行两组 dispose+重挂全量对照和一组 update，每组预热 2 次、记录 12 次；计至读取 scrollHeight，另比对 DOM 与滚动。1024 行 P50 分别为 181.35/184.30/1.50 ms，增量 P95 3.30 ms；首次全挂单次 267.1 ms。仅是本机合成负载，不含 IPC、持久化、合成出帧和模型，不作为 CI 耗时阈值。
