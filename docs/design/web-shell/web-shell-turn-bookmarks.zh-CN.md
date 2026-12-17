# Web Shell 会话轮次书签

[English](web-shell-turn-bookmarks.md) | [简体中文](web-shell-turn-bookmarks.zh-CN.md)

## 目标与范围

在 Web Shell 会话时间线章节（`docs/design/web-shell/web-shell-turn-chapters.zh-CN.md`）的基础上支持单会话内的轮次书签。书签锚定在稳定的持久化 `turnId` 上而非动态切分的章节，持久化到 daemon 侧的会话 sidecar 以保证刷新和多端同步，且仅提供一键收藏/取消（不做自定义备注弹窗，不做跨会话全局书签列表）。

## 持久化与 Daemon API

每个会话的书签保存在转录文件同级的 `<chatsDir>/<sessionId>.bookmarks.json` 中，结构为 `{ version: 1, bookmarks: Array<{ turnId: string; createdAt: string }> }`。读取限制单文件最大 256 KiB，单会话最多保留 500 条唯一书签；读取采用防符号链接的 no-follow 方式，写入采用 `0o600` 原子落盘，最后一条书签移除后删除 sidecar 文件。在会话归档、取消归档、迁移、冲突调解和删除时，同步迁移、合并或清理书签 sidecar。

当 Web Shell 刷新轮次索引头页时（`GET /session/:id/turn-index` 或 `GET /workspaces/:workspace/session/:id/turn-index`，携带 `includeBookmarks=1` 且不带 `start`），在同一次转录读取中将持久化书签按当前快照的可见 `navigationTurns` 解析为按 `ordinal` 升序排列的 `bookmarks: DaemonSessionTurnBookmark[]`（含 `turnId`、`ordinal`、`label`、可选 `timestamp`、`createdAt`）。已删除或回退掉的 `turnId` 自动过滤。服务端显式返回 `bookmarks` 数组（包括空数组 `[]`）同时也作为前端识别书签能力的信号，无需额外增加 capability 字段。

新增 4 条幂等写入路由，全部将 `mutate()` 放在中间件链首位，绑定到解析后的 workspace runtime，使用单会话串行写队列与归档锁协调（绝不回退到 primary runtime）：

- `PUT /session/:id/bookmarks/:turnId` 与 `PUT /workspaces/:workspace/session/:id/bookmarks/:turnId`：会话活跃时先刷新实时转录缓冲，校验 `turnId` 存在于当前可见轮次中（否则返回 404 `turn_not_found`），校验 500 条上限（超出返回 409 `session_bookmark_limit_exceeded`），幂等写入且保留已有 `createdAt`，返回 `200 { bookmarks }`。
- `DELETE /session/:id/bookmarks/:turnId` 与 `DELETE /workspaces/:workspace/session/:id/bookmarks/:turnId`：幂等移除 `turnId`，返回 `200 { bookmarks }`。

在 SDK 中为 `DaemonClient` 与 `WorkspaceDaemonClient` 暴露 `addSessionTurnBookmark` / `removeSessionTurnBookmark`，为 `DaemonSessionClient` 暴露 `addTurnBookmark` / `removeTurnBookmark`，并在轮次索引类型中增加 `includeBookmarks` 与 `bookmarks`。

## 轨道视觉与交互（方案 A · 琥珀微点）

完整保留左侧轨道的 `8px` 边缘间距、`10px` 单轮行高、`18px` 折叠章行高、行首齐平、相邻磁吸波纹、RTL 镜像与 `prefers-reduced-motion` 行为。在 Web Shell 根容器与 portal 根容器的浅色（`#d97706`）和深色（`#f59e0b`）作用域中定义琥珀语义变量（`--timeline-bookmark`、`--timeline-bookmark-soft`、`--timeline-bookmark-pill-bg`）。

- **已收藏单轮标记**：保持行首齐平的 `8 × 2px` 圆角横条（柔和琥珀色），尾端间隔 `2px` 附 `3 × 3px` 琥珀圆点。同时为当前轮次时增强为 `10 × 2.5px` 实色琥珀。悬停、聚焦与邻近波纹改用 `width` 过渡（`8px` 至 `22px`，邻近 3 行波纹 `17.6 / 12.8 / 9.6px`）而非 `scaleX`，避免尾端圆点被拉伸变形。
- **含书签的折叠章节**：保持 3 层阶梯叠层（`10 / 8 / 6 × 2px`，内间距 `2px`），不因书签强制展开历史章节。仅将第 1 层着色为琥珀色并在尾端附 `3px` 琥珀圆点，第 2、3 层维持灰阶；悬停、聚焦或浮卡打开时按原规范拨开至 `22 / 17 / 12px`（内间距 `3px`），同时提亮第 1 层与圆点为实色琥珀。
- **一键收藏 / 取消入口（乐观更新、同 `turnId` 并发合并、失败回滚并 toast 提示）**：
  - 对话流消息区（主入口）：用户消息操作区（`MessageTimestamp`）尾端的 `14px` `Bookmark` 图标按钮。未收藏时悬停或聚焦显示空心图标；已收藏时在静息态常驻显示实心琥珀图标。
  - 章节预览浮卡（次入口）：每条轮次行右侧提供 `Bookmark` 切换按钮（已收藏常驻实心，未收藏悬停/聚焦显现空心），点击调用 `stopPropagation()` 仅切换收藏不触发跳转。当该章含书签时，头部轮数胶囊旁显示可点击的琥珀筛选胶囊（`[Bookmark] N`），一键切换仅看本章书签。
  - 轨道键盘快捷键：焦点位于单轮轨道按钮时按 `B` 切换书签状态，并通过 `aria-live="polite"` 区域轻量播报变更。
- **单轮预览卡与跨章节书签总览**：
  - 单轮 `TooltipContent` 保持 `pointer-events: none` 不粘滞，仅在已收藏轮次的标题前同行前置 `12px` 实心琥珀 `Bookmark` 图标。
  - 仅当当前会话书签数大于 0 时，在轨道底部操作区搜索按钮旁（以及窄屏头部操作槽）挂载 `TurnBookmarksPopover`。点击带数字角标（`tabular-nums`，超过 99 显示 `99+`）的琥珀书签按钮，打开水平对齐的书签总览浮卡（`min(320px, calc(100vw - 2rem))`，圆角 `14px`）；多章节时按章节分组展示，单章节平铺，支持直接 `selectOrdinal` 跳转与一键取消收藏。

## 验证

- Core 单元测试：sidecar 读写去重、500 条上限、符号链接与超大文件拒绝、空列表删文件，`SessionService` 归档/解档/迁移/删除/冲突生命周期，以及 `SessionTranscriptReader.readTurnIndexPage` 书签解析与已删除轮次自动过滤。
- Daemon 路由测试：默认与 workspace 限定 `PUT`/`DELETE` 路由、未信任次级 workspace 拒绝、未知 `turnId` 返回 404、超限返回 409、重复 `PUT`/`DELETE` 幂等、并发写入串行化以及路由表一致性校验。
- SDK 与 Web Shell 测试：公共导出面、store 乐观更新、同 `turnId` 并发合并、失败回滚、重连与删消息同步、轨道琥珀微点与章节筛选、键盘 `B` 快捷键、`TurnBookmarksPopover` 分组跳转与移除、`MessageTimestamp` 常驻收藏态、五语种 i18n 完备性及浏览器端到端验证。
