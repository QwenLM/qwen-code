# 侧栏对话多选

[English](sidebar-session-multiselect.md) | [简体中文](sidebar-session-multiselect.zh-CN.md)

## 问题与范围

侧栏目前只支持单个对话操作。增加多选模式：圆形复选框、已选数量、退出按钮、按工作区的“全选 / 全不选”切换，以及固定在底部的置顶、归档和删除操作栏。保留现有分组和主题。
本次覆盖活跃的工作区对话；独立对话和已归档对话保留现有操作。在 daemon 侧为会话删除补齐可选的 `requireIdle` 守卫与 `session_delete_idle_guard` 能力，与归档的空闲守卫对齐，确保批量删除不会强行关闭勾选后才开始运行的会话。

## 设计

在 WebShellSidebar 内保存选择状态，以工作区和对话 ID 作为标识，保证重复行共享选择且不同工作区互不混淆。多选模式下，可选择的行点击时切换选择，不打开对话，并隐藏单行操作。
顶部按钮和 Escape 均可清空选择并退出；若当前打开了批量删除确认弹窗，按 Escape 优先关闭弹窗而不退出多选。切换工作区或折叠侧栏时清空选择，避免操作前一个上下文。

多选模式下，每个已展开的可信工作区标题行右侧展示 **全选 / 全不选** 切换按钮，并隐藏常规的悬停操作。该按钮严格遵循“所见即所选”，仅作用于该工作区下当前渲染可见的非置顶对话——折叠的工作区、折叠的分组、藏在“再显示 N 个”之后的对话，以及置顶会话（包括提至顶部置顶区与在命名分组内展示的置顶成员）都不会被静默选中。点击“全不选”会清除当前工作区下所有已勾选的非置顶可见行（包括勾选后变为不可选的行），同时保留其他工作区与置顶会话的勾选状态。

底部操作栏采用 **方案 A**：只要已选集合中**至少有 1 条**对话满足某项操作的条件即启用对应按钮。执行时自动跳过不可操作的条目（例如归档跳过当前会话与运行中会话、删除跳过运行中以及 `unknown`/`unsupported` 未确认空闲状态的活跃会话），被跳过与失败的条目保留在选中集中便于用户确认或重试；只有剩余选中项为空时才自动退出多选。

- **置顶**：只处理尚未置顶且有权限的选中对话，沿用现有组织接口与乐观更新回滚；已置顶项视为已满足目标。
- **归档**：不需要二次确认，受 `session_archive_idle_guard` 门控，通过所属工作区客户端传递 `requireIdle: true`，保留当前会话和运行中会话不可归档的限制。
- **删除**：受 `session_delete_idle_guard` 与宿主 `sessionActionItems` 删除权限门控。点击后基于可执行空闲会话的冻结快照弹出二次确认框，明确展示待删数量、是否包含当前打开的对话（删除后将关闭），以及将跳过的运行中/不可删除条目数量。确认后再次核验空闲态，按工作区分组并以 100 条为上限（`SESSION_ARCHIVE_BATCH_SIZE`）分批调用 `deleteSessionsData(batch, { requireIdle: true })`，失效关联的生成式 UI 所有权，并在包含当前会话时传递 `attachedSessionId`。失败项保留选中便于重试。

## 文件与验证

修改 daemon 会话删除路由、`deleteDaemonSessions`、capabilities 注册与 parity 清单、SDK `DaemonClient.deleteSessionsData`、`WorkspaceSection`、`SessionGroupSection`、`WebShellSidebar`、对应 CSS Module、翻译以及同目录单测与 E2E 测试。
验证选择、取消、按工作区仅对可见项全选/全不选、方案 A 自动跳过、重复标识、置顶、立即归档、带二次确认与空闲守卫的批量删除以及已有的当前对话删除行为。运行构建、类型检查、lint 和针对性测试。

## 验收与待定问题

选择不会触发导航；数量匹配去重后的选择；没有选择时操作按钮禁用。保留现有权限和工作区边界。没有待定设计问题。

批量置顶串行复用现有单会话接口及乐观更新和回滚。批量归档要求 `session_archive_idle_guard` 能力；批量删除要求 `session_delete_idle_guard` 能力（`POST /sessions/delete`、`POST /workspaces/:workspace/sessions/delete` 和 `_qwen/sessions/delete` 均校验布尔型 `requireIdle`，拒绝处于运行中、状态未知、不支持状态检测或正在关闭的活跃会话，不删除其聊天记录、附件或 worktree；活跃 Live Voice 会话仍以 `409 live_session_active` 整批拒绝，请求准入时已在归档切换中的 id 整批拒绝且不删任何会话（两条 REST 路由返回 `409 session_archiving` + `Retry-After: 5`，`_qwen/sessions/delete` 返回带 `data.errorKind: "session_archiving"` 的 JSON-RPC 错误），而在准入预检之后才进入归档切换的 id 会在 `200` 响应的 `errors` 中逐条返回，调用方只需重试失败 id）。跨工作区按所属工作区执行：主工作区走主客户端的既有路由，其他可信工作区走工作区限定路由。未声明对应空闲守卫能力的旧 daemon 上，批量归档 / 批量删除按钮保持禁用。

![包含置顶和归档操作的侧栏多选](sidebar-session-multiselect.png)
