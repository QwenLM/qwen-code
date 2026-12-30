# Web Shell Artifacts B3：保存预览与工作区源文件状态

[English](web-shell-artifact-source-state-b3.md)

## 状态

已于 2026-12-27 在本地实现。本设计仅限 Web Shell 展示层；不包含服务端路由、产物扫描、工作区库或 HTML 安全策略变更。

## 问题

关联的 HTML 产物有两种不同的字节来源：保存的预览快照，以及生成它的工作区文件。现有转录卡可以区分 `current`、`changed` 和 `missing`，但 `unavailable` 只在下载时被间接判断。打开产物面板后没有携带已验证的 `linkedSource` 投影，因此无法解释当前显示的是哪份内容，也无法为当前文件提供安全入口。

## 目标

- 在现有产物卡和保存预览面板上明确显示 `current`、`changed`、`missing` 或 `unavailable` 源文件状态。
- 保存预览的渲染和保存版本下载继续走快照路径。
- 源文件安全可读时，提供查看和下载当前工作区文件的入口。
- 复用 `linkedSource`、`sourceRevision`、`sourceSha256`、工作区所有权和已有的下载字节/哈希校验逻辑。

## 范围与边界

包含：

- `TurnOutputs`、`ArtifactPanel`、`SavedWebPreview`、selectors/contracts、相关 CSS、i18n 和 collocated tests。
- 通过内存中的产物 tab 传递已经验证的 `linkedSource` 投影。
- 源文件读取或下载收到不可用响应（403/404）后，运行时降级为 `unavailable`；瞬时失败保留源文件操作并显示行内错误供重试。

不包含：

- 不新增服务端或 daemon 接口。
- 不进行工作区全量文件扫描，也不猜测源文件关联。
- 不修改工作区库。
- 不修改 `sandbox`、iframe 或 HTML 预览安全策略。
- 关联源状态不写入 localStorage；恢复的 tab 只保留快照身份，并从实时轮次输出重新获得 source link。

## 设计

`TurnOutputs` 继续消费 selector 生成的可信 source link。它会显示可见状态标签，其中 `current` 来自 selector；当内容访问被阻止或收到不可用响应时，`unavailable` 优先。现有下载 hook 仍会在允许 `current` 下载前，用 `sourceSha256` 校验即将保存的实际字节；哈希不匹配时先把显示状态变为 `changed`，要求用户再次明确点击。

打开关联快照时，标签页保留卡片的纯数据 `linkedSource` 投影。主会话使用实时 `artifactsByTurn` 投影。分屏与嵌套会话随产物列表上报各自的投影。匹配的标签页在分屏关闭时保留最近一次关联，在实时快照失去关联时清除该关联。

卡片、预览与编辑操作在同一个 Web Shell 内共享内存中的观测结果。每条观测属于特定会话、快照和源文件版本。修订号、哈希、源状态、更新时间或读取能力变化时，旧观测失效。并发发生的 403/404 优先于哈希不匹配。

`SavedWebPreview` 始终通过 `readSessionArtifactContent` 读取并渲染保存快照。源文件状态条是独立区域：初始使用关联状态，只有用户请求查看或下载时才读取工作区路径；并用 `sourceSha256` 校验 `current` 读取，在观察结果要求时转为 `changed` 或 `unavailable`。同一个 iframe 在保存快照和最新源文件之间切换；`missing` 永远不提供当前文件操作。源文件瞬时失败显示行内消息且不移除操作按钮；源文件模式下快照读取失败时，重试操作继续重试保存快照读取。

## 安全与失败语义

- 快照永远不会被工作区字节替换；源文件缺失、已变更或不可用时，保存预览仍可用。
- 哈希不匹配后不会继续称源文件为 current；界面先显示 `changed`，再次明确点击后才提供当前文件下载。
- 刷新源文件时重新读取工作区文件。若正在展示源文件时下载检测到哈希不匹配，预览使用刚读取的字节，并沿用大文件确认机制。刷新已加载的快照仍使用缓存的 HTML。
- 源路径使用服务端验证后由 `linkedSource` 携带的相对路径；客户端不扫描也不推断路径。
- 工作区读取和下载通过既有工作区所有者解析进行隔离。如果所有者或读取能力不存在，状态为 `unavailable`，操作禁用。
- 只有不可用响应（403/404）会把已观测源文件降级为 `unavailable`；瞬时读取失败保留源状态与操作，供用户重试。
- HTML 源文件查看继续走既有的异步 `loadArtifactPreviewDocument` 路径和 `sandbox="allow-scripts"` iframe 包装；超过 1 MiB 的源文件需要显式点击 `Render full preview` 确认后才解析文档。

## 验证计划

- selector 测试继续覆盖可信 link 状态以及 revision/hash 变化。
- `TurnOutputs.linked-source.dom.test.tsx` 覆盖四种可见状态，并确认预览仍走保存快照路径。
- `SavedWebPreview.test.tsx` 覆盖源状态、安全读取/哈希行为、下载、unavailable 降级、瞬时失败重试、大文件确认、单 iframe 切换和请求隔离。
- `web-shell.linked-source.spec.ts` 验证分屏删除源文件的场景，以及源文件刷新、下载、卡片与编辑操作的一致性。
- 运行 Web Shell 定向测试、包 build、包 typecheck、仓库 bundle、lint、格式检查和 `git diff --check`。
- 浏览器可用时，在桌面和窄屏下做最小 Chromium 验证；运行时或依赖不可用时如实报告，不用模拟浏览器结果替代。

## 验收标准

1. 关联卡和打开后的保存预览清晰区分 `current`、`changed`、`missing` 和 `unavailable`。
2. 保存预览 iframe 和保存版本下载使用 `readSessionArtifactContent`；源文件操作使用所有者范围内的 workspace actions。
3. `current` 源文件下载必须等实际字节匹配 `sourceSha256` 后才发生；不匹配显示为 `changed`。
4. `missing` 和 `unavailable` 永远不暴露源文件查看或下载入口，但不移除保存预览。
5. 源文件可安全读取时提供查看和下载入口，不新增接口或扫描。
6. 源文件瞬时失败保留重试入口；大文件源预览在渲染前要求显式确认。
7. 既有 HTML sandbox/安全行为和工作区库行为保持不变。
8. 已打开的面板跟随所属分屏的源文件变化。运行时降级同步更新卡片与面板，刷新源文件显示最新内容。
