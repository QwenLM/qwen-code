# Web Shell 产物下载

[English](web-shell-artifact-download.md) | [简体中文](web-shell-artifact-download.zh-CN.md)

## 目标

让用户在 Web Shell 中所有已具备安全、可读字节的产物入口——包括聊天转录卡片、右侧预览面板和工作区产物库——都能获得一致的下载能力；并在不支持 `showSaveFilePicker` 的浏览器中为 Managed 工具输出提供有界下载回退。

## 范围与边界

### 支持范围

1. **工作区产物（`storage === 'workspace'`，状态为 `available` 或 `changed`）**
   - 聊天区 `TurnOutputs` 卡片、右侧产物详情标签页、独立文件预览标签页，以及全局工作区产物库 `WorkspaceArtifactLibraryPage` 详情区均提供下载入口。
   - 为原先缺失下载按钮的预览视图补齐单一的下载入口：`HtmlArtifactPreview`、`MarkdownArtifactPreview`、`FileArtifactPreview`、`CodeReviewArtifactDetail`（同时支持下载 `.json` 产物及其关联的 Markdown 报告）以及大文件分页预览 `WorkspacePdfRangePreview`（`>= 4 MiB`）；同时不与 `DocxPreview`、`SpreadsheetPreview`、`PdfAttachmentPreview` 和 `ImageArtifactPreview` 内置的下载按钮重复。
   - `ReviewChanges` 保持既有的 HTML/Markdown 预览旁下载按钮；其余任意工作区文件仍可通过右侧工作区文件浏览器下载。
2. **已保存的网页快照（`storage === 'published'`、`status === 'available'`、`metadata.artifactType === 'web_preview_snapshot'`）**
   - 在 `SavedWebPreview` 顶栏直接下载已获取的原始 HTML（而非经沙箱包装的预览 iframe 文档），并在具备活动 `sourceSessionId` 与 `readSessionArtifactContent` 客户端时于聊天区 `TurnOutputs` 卡片直接支持下载。
   - 下载文件名根据 `artifact.title` 清理并补全 `.html` 后缀，空值或保留名回退为与服务端一致的 `saved-webpage.html`。
3. **Managed 工具结果产物（`ManagedToolResultPanel` 与 `ManagedArtifactLibraryPage`）**
   - 宿主注入 `saveArtifact` 或浏览器支持 `window.showSaveFilePicker` 时，继续保持无大小上限、带背压的流式落盘（`maxDownloadBytes === undefined`）。
   - 在不支持 `showSaveFilePicker` 且未提供自定义 `saveArtifact` 的浏览器（Safari、Firefox、移动端浏览器、非安全上下文）中，回退到上限为 `16 MiB`（`MAX_MANAGED_BROWSER_BLOB_DOWNLOAD_BYTES`）的有界内存 Blob 下载，完整保留 `If-Match`、revision、精确字节长度校验、`application/octet-stream` MIME 隔离与 `AbortSignal` 取消。
   - 超过 `maxDownloadBytes` 的产物隐藏下载按钮并展示本地化提示（说明需要支持流式下载的浏览器或宿主环境），同时保留有界分页查看能力。

### 明确不支持的范围

- `storage === 'external_url'` 以及非快照的 `storage === 'published'` 定位符（跨域远程链接与不可信的本地 `file://` 发布路径）。
- daemon 侧不含可读字节载荷的纯元数据 `storage === 'managed'` 记录。
- 已缺失的工作区文件（`status === 'missing'`）、目录，以及超过 100 MiB（`MAX_WORKSPACE_FILE_BLOB_BYTES`）的工作区文件。
- 只读离线 `/export html` 导出模式（`import.meta.env.MODE === 'transcript'`）；该模式下快照下载代码与交互专属文案均被裁剪，不增加导出渲染器 JS 体积预算。

## 设计决策

- **统一的下载 Hook 与轻量预览框（`WorkspaceFileDownloadBar.tsx`）**：集中管理并发锁、卸载/切换路径时的取消与错误清理，并使 `ArtifactPanel.tsx` 保持在 TS 文件体积棘轮上限之内。
- **控制列表信息密度**：不在 `ArtifactsListPanel`、`EnvironmentPanel` 或 `WorkspaceArtifactLibraryPage` 的列表行堆砌额外按钮，将下载操作统一放在打开后的预览/详情栏内。
- **杜绝重复下载栏**：`WorkspaceFileDownloadFrame` 仅在 `showDownloadBar && !previewOnly` 时包裹 `HtmlArtifactPreview`、`MarkdownArtifactPreview` 和 `FileArtifactPreview`，避免在超大文档嵌套的 `LargeDocumentPreview`、`SourceDetail` 或 Office/PDF/图片预览中出现双下载按钮。

## 验收标准

- HTML、Markdown、源码/JSON/CSV、Code Review（`.json` 与 `.md` 报告）及 `>= 4 MiB` 分页 PDF 均可在右侧预览面板与工作区产物库通过单一按钮下载；缺失状态不展示下载栏。
- 已保存网页快照（`web_preview_snapshot`）在 `SavedWebPreview` 和 `TurnOutputs` 卡片均可下载原始 HTML 并得到安全清理的 `.html` 文件名；非快照 `published` 链接不出现下载按钮。
- 不支持 `showSaveFilePicker` 的浏览器中，`<= 16 MiB` 的 Managed 工具输出可正常下载，`> 16 MiB` 的输出在发起网络流前即拒绝并在界面展示 `managed.result.downloadTooLarge`；`showSaveFilePicker` 与自定义 `saveArtifact` 路径继续保持无界零 Blob 流式落盘。
- TS 文件体积棘轮、`@qwen-code/web-templates` 导出渲染器体积门以及全部聚焦单元/端到端验证通过。
