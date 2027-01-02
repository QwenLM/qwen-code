# 网页预览版本（S11）

[English](web-preview-versions.md) | [简体中文](web-preview-versions.zh-CN.md)

## 问题与范围

历史页头可能一起截断时间和标识，实时页则依赖较长说明。明确内容来源，不改导航、空态、标签复用、捕获状态或工具栏布局。版本比较归 S8。

## 设计

- `PreviewVersion` 在 `WebPreviewPanel` 标记已校验的 URL，在 `SavedWebPreview` 标记快照，与 S3 `PreviewStatus` 独立。实时指来源，不代表加载成功。快照操作可换行，保留对话卡片已有的保存标识。
- 仅在 `createdAt` 有效时显示本地时间，归属唯一时显示轮次 ID。优先用归属记录，旧数据再用 `turnId`；不从局部历史推算序号。
- Artifact 工具将发布地址传给 `saveArtifactSnapshot`。仅对该工具发布的 HTML 快照读取自身的 `metadata.publishedUrl`，由 `parseWebPreviewUrl` 对照外壳与 daemon 校验。不从文件地址、标题或其他标签推断。启用网页预览时，`ArtifactPanel` 转发 `App` 提供的可选操作。用户主动打开时，优先聚焦工作区、来源会话和地址均相同的实时预览，没有时才新建独立标签。不自动请求、不保证在线、不替换丢失内容。独立产物库详情没有打开标签的回调。

## 验收与待定事项

单测和 Chromium 验证来源区分、危险或缺失地址隐藏，以及隔离、下载、丢失恢复不退化。检查窄屏和桌面布局。不改协议，无待定事项。
