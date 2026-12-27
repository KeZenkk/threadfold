# PREVIEW · 本地预览

改编自 [lioensky/VCPChat 及贡献者](https://github.com/lioensky/VCPChat/tree/f8a647e8117dc96237adb28e737eb852a3812d12)，沿用 [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/)。以下为实读源文件 SHA-256 前 16 位。`main.html` 含本地未提交差异，其他三项在该提交上无工作树差异。

| 原件 | 迁入位置与改动 |
|---|---|
| `main.html` 5e838f10cfeed857 | `../main.html`，提取 attachmentPreviewArea、workspacePickerBtn、vcpSidePane 和标签栏，去掉侧聊、终端和通知入口。 |
| `modules/renderer/attachmentSortable.js` 3516f2531116070a | `../attachments/images.mjs` 保留 reorderArrayByMove，改用前后移按钮，不带 SortableJS 或系统鼠标钩子。 |
| `modules/ui-system/side-pane/side-pane-state.js` d4070f33e9a34377 | `preview.mjs` 改编打开、激活、关闭时先左后右的选择逻辑，单工作区，不跨话题保留。 |
| `styles/ui-system/side-pane-shell.css` 6d3344dc538d6897 | `preview.css` 保留 hidden 开关，改用现有主题与窄屏覆盖布局。 |

正式入口和临时预览共用主进程选择框。PNG/JPEG ≤4 MiB，最多八张，缩略图解码释放原对象。工作区只列顶层 TXT / MD，扫描上限 1024 项，列出至多 128 项，最多开八页，单文件 ≤256 KiB。仅选择可信本地目录。切换目录会撤销旧目录句柄，切话题或清除时同时丢弃缩略图与未决选择结果。预览不附加到提问。自动检查使用系统选择框替身。
