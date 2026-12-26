# H1c · RENDER / U04 独立包

依据 [施工图 §6.1、§6.4](../../../docs/blueprint.md)，不切换默认页。H1b 合入后由甲在 SHELL 加载样式、脚本并接 SEND，乙负责 JOIN 和公共烟测。回退本包不改数据根、IPC 或历史格式。

## 给 SEND 的约定

按 [独立入口](../../../scripts/render-check.html) 顺序加载本地 KaTeX 与气泡样式、marked / highlight.js / KaTeX 经典脚本，再从 `index.mjs` 导入 `mountMessages`。只需本地脚本、样式及字体，禁止外部加载；无需内联脚本、eval、Node、preload 或远程服务。主窗合流时确认 CSP 允许随包的本地字体。

```js
const view = mountMessages(container); // 空的、独占的消息滚动容器
view.update(rows);                     // 每次传当前完整有序行列表，不是增量字符
view.dispose();                        // 解绑后旧实例不再写入
```

只读行 `{scope,runId,role,text,state}`，键 `(scope,runId,role)` 在列表中唯一。甲负责快照排序、过滤迟到结果、移除空活动行与缺失行、终态只投影一次。RENDER 只持有挂载行及其对应 DOM，不订阅、不调工具、不把展示内容交回模型。用户行直接渲染；活动回答为纯文本，提交时即使正文相同也在原位转换。取消、失败、中断由用户行说明。顺序相同只比较字段，变化后缀按需临时索引；重复快照不写 DOM。首次挂载仍呈现完整历史。

## 来源和差异

上游：[lioensky/VCPChat 及其贡献者，0f2b17ca](https://github.com/lioensky/VCPChat/tree/0f2b17ca3f55477ca3a1b3a6a3edcd3c44e66d29)。原作与本次相关改编沿用 [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/)，保留[上游许可及声明](https://github.com/lioensky/VCPChat/blob/0f2b17ca3f55477ca3a1b3a6a3edcd3c44e66d29/LICENSE)，限非商业用途。以下 R/ 指上游 `modules/renderer/`。不含未提交工作树内容或用户数据。

| 来源 | 本目录目标 | 处理 |
| --- | --- | --- |
| R/domBuilder.js、styles/chat.css | bubble.mjs、bubble.css | 改编 createMessageSkeleton、气泡层级、角色与主题选择器；状态独立于正文。行无头像、历史时间或显示名，采用“你 / AI”，不伪造时间与头像。需要额外展示事实时由甲乙确认来源。 |
| modules/messageRenderer.js、R/contentPipeline.js | index.mjs、content.mjs | 拆出展示职责，按行协调；不移入旧订阅、编辑、工具扫描、hosted 历史与 VCP 解析。 |
| R/markdownPolicy.js | vendor/markdownPolicy.mjs | 原模块按 Git blob 校验后改扩展名，沿用单波浪线与中文链接边界策略。 |
| R/renderTemplateCompiler.js、R/mathRenderer.js | content.mjs | 改编公式分隔与转义；按表达式隔离宏，trust=false，直接生成 KaTeX DOM，不缓存 HTML。仅惰性 template 解析标记，再正向重建静态元素，不搬运原节点、事件、样式、外链或远端图。保留图片描述和链接正文。代码内不处理表情与公式。 |
| vendor/marked.min.js、vendor/highlight.min.js、vendor/atom-one-light.min.css | vendor/ 同名 JS、bubble.css | 两个 JS 按固定提交核验并原样复用；按 Atom One 词类分组适配局部主题色。见 [marked 18.4.2 许可](vendor/marked.LICENSE) 和 [highlight.js 11.9.0 许可](vendor/highlight.js.LICENSE)。 |
| vendor/katex.min.js、样式和字体 | vendor/katex.min.{js,css}、vendor/fonts/ | 不混用旧库与缺失的字体回退文件。取 [KaTeX 0.16.47](https://registry.npmjs.org/katex/-/katex-0.16.47.tgz) 的配套 dist 发行件（[MIT](vendor/katex.LICENSE)），CSS 仅保留 Chromium 支持的 WOFF2；不引入 CDN。 |

第三方许可随各自发行包附带，提取前核对 npm SHA-512。表情仅使用本地 Unicode 短码（如 `:smile:`），不带入未经授权的上游图片包或解析任意路径。若 SHELL 需要原图表情，须另行核对授权与本地资源约定。

## 验证

在仓库根安装锁定依赖后执行：

```sh
npm test
node scripts/render-check.cjs
```

Node 启动隔离的 Electron 沙箱并在退出后清理临时 profile。合成行覆盖甲→甲乙→终稿→重挂、同文状态变化、状态说明、等值零写入、重排与跨话题、卸载，以及同一正文中 Markdown / 代码 / 公式 / 静态 HTML / 表情 / 脚本 / 远程图 / 伪工具标记。禁止非预期请求与开窗，页面异常或 CSP 违规均失败。独立窗口没有工具或历史权限；真实历史和下一轮模型输入的逐字对照须等 SEND 和 JOIN，不能据此签收产品 U04。

性能复测口径：Chromium 148，880×720，滚动区高 500px，N=16/256/1024 行交替问答，回答含粗体、静态斜体、公式、JS 代码、伪工具标记。最后一组从 pending/running 提交为 completed，正文相同。对同一个包交替执行两组 dispose+重挂全量对照和一组 update，每组预热 2 次、记录 12 次；计至读取 scrollHeight，另比对 DOM 与滚动。1024 行 P50 分别为 181.35/184.30/1.50 ms，增量 P95 3.30 ms；首次全挂单次 267.1 ms。仅是本机合成负载，不含 IPC、持久化、合成出帧和模型，不作为 CI 耗时阈值。
