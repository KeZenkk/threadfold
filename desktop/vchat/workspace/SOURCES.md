# PREVIEW · 本地预览

改编自 [lioensky/VCPChat 及贡献者](https://github.com/lioensky/VCPChat/tree/f8a647e8117dc96237adb28e737eb852a3812d12)，沿用 [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/)。以下为实读源文件 SHA-256 前 16 位。`main.html` 含本地未提交差异，其他三项在该提交上无工作树差异。

| 原件 | 迁入位置与改动 |
|---|---|
| `main.html` 5e838f10cfeed857 | `../main.html`，提取 attachmentPreviewArea、workspacePickerBtn、vcpSidePane 和标签栏，去掉侧聊、终端和通知入口。 |
| `modules/renderer/attachmentSortable.js` 3516f2531116070a | `../attachments/images.mjs` 保留 reorderArrayByMove，改用前后移按钮，不带 SortableJS 或系统鼠标钩子。 |
| `modules/ui-system/side-pane/side-pane-state.js` d4070f33e9a34377 | `preview.mjs` 改编打开、激活、关闭时先左后右的选择逻辑，单工作区，不跨话题保留。 |
| `styles/ui-system/side-pane-shell.css` 6d3344dc538d6897 | `preview.css` 保留 hidden 开关，改用现有主题与窄屏覆盖布局。 |

正式入口和临时预览共用主进程选择框。图片附件支持多选、剪贴板 Ctrl+V 粘贴与拖拽（PNG / JPEG / WebP / GIF ≤4 MiB，单条最多八张），缩略图解码后释放 ImageBitmap，按话题随草稿保存并作为多模态图像块发送，历史气泡以受控 Blob URL 渲染缩略图、支持按需挂载灯箱大图并在卸载时回收。工作区仍严格单选只读本地目录，只列顶层 TXT / MD，扫描上限 1024 项，列出至多 128 项，最多开八页，单文件 ≤256 KiB；切换目录或话题会立即撤销旧目录句柄，**工作区文件绝不附加到提问**。自动检查使用系统选择框替身。
