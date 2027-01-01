# Web Shell 父子会话删除优化设计

> 语言：[English](./web-shell-parent-session-delete.md) | 简体中文

## 背景与动机

Web Shell 左侧边栏已经将 `create_sub_session` 创建的子会话以可折叠树形挂载在父会话下，跨工作区移动（`sessionMoveIds`）也已保持父子子树一起搬迁。但会话删除尚未跟进：

1. 删除父会话时前后端均不感知子会话：删完父会话后，原本折叠的子会话瞬间摊平到顶层；子会话携带托管 worktree 时不会触发删除提示；父会话空闲但子会话仍在后台运行时删除也没有提醒。
2. 当用户有意只删除父会话时，孤儿子会话的聊天头部和悬停详情卡仍显示可点击的「返回父会话」链接，点击必然触发 `404 session_not_found`。
3. 左侧栏进入多选模式后，`SelectableSessionRow` 丢掉了树形缩进和展开/折叠按钮，导致折叠的子会话既无法查看也无法单独勾选。

## 目标与非目标

### 目标

- 坚持以「仅删除当前选中会话」为安全默认行为：单删与批量删确认弹窗中的「同时删除 N 个子会话」复选框**每次打开默认不勾选**。
- 待删除会话没有子会话时，确认弹窗保持零视觉增量、零额外控件。
- 勾选级联删除后，由后端在同工作区内发现并删除全部空闲后代（含活跃、归档、分页外与内存中的后代会话）。
- 对自动展开的后代子会话强制安全护栏：始终开启 `requireIdle: true`，遇到活跃/等待输入/Live Voice/归档切换中的后代时跳过并写入 `errors`，不强杀也不阻断父会话删除；绝不静默跨工作区或跨远端 daemon 删除。
- 删除弹窗动态联动托管 worktree 提示、活跃子会话警告/跳过提示以及「包含当前打开子会话」提示。
- 删除父会话后（或打开父会话收到 `404 session_not_found` 时），立即清除孤儿子会话头部与悬停详情卡里的「返回父会话」死链。
- 多选模式下保留子会话树缩进与父会话展开/折叠按钮，且不产生 `<button>` 嵌套 `<button>` 的无障碍违规。

### 非目标

- 修改会话归档/取消归档语义，或改动用量耗时面板（`TokenUsagePanel` / `ManagedUsageTab` / `UsageDashboardTab`，另行处理）。
- 跨工作区或跨远端 linked daemon 的级联删除。

## 方案设计

### 1. Daemon 协议与子树展开（`session_delete_include_children`）

- **能力声明**：在 `SERVE_CAPABILITY_REGISTRY`、`capability-parity.ts` 与 `chat-capabilities.ts` 中新增 `session_delete_include_children`。
- **协议契约**：`POST /sessions/delete`、`POST /workspaces/:workspace/sessions/delete` 与 `_qwen/sessions/delete` 新增可选布尔字段 `includeChildren`（默认 `false`；非布尔值返回 `400 invalid_request` / JSON-RPC 参数错误）。
- **子树发现**：在 `session-archive.ts` 中抽出共享的 `collectDescendantSessionIds`，由 `sessionMoveIds`（`includeArchived: false`，对不可读文件 fail-closed）与 `deleteDaemonSessions`（`includeArchived: true`，同时扫描 `active`、`archived` 目录与 `bridge.listWorkspaceSessions(service.getProjectRoot())`）共同复用。只扫描实际路径位于所属项目内的 `chats` / `archive` 目录中的普通文件。目录不存在视为空；其他目录错误或路径越界则拒绝移动，删除时记录告警并停止自动展开，因为删除同一 id 可能同时影响两个目录。删除扫描最多使用 8 个独立缓冲区并发读取，归档元数据只加载一次。转录的目录头读取失败时通过 `readCreationMetadataIfReadable` 恢复 `parentSessionId`，无法归属的转录记录告警后跳过。批次通过准入后，逐项错误不回滚已完成的删除。
- **自动展开后代的安全护栏**：
  - 用户显式传入的 `sessionIds` 完整保留原有 `requireIdle`、归档切换与 Live Voice 整批拒绝语义。
  - 由 `includeChildren: true` 自动展开的后代子会话强制以 `requireIdle: true` 关闭；若命中活跃 Live Voice 或归档切换则记入逐项 `errors` 跳过，不阻断显式目标删除；当外层已持锁仅覆盖显式目标（`coordinatorLockHeld: true`）时，自动后代单独走 `coordinator.runExclusiveMany`。
  - 被删子会话的托管 worktree 清理复用既有逐会话 worktree 所有权锁。

### 2. 孤儿子会话父链接死链清除

- `SessionCatalogStore` 维护有界的已删除会话标记（`markSessionCatalogDeleted` / `isSessionCatalogDeleted`），同时在 `peekSessionSummary` 与 `peekWorkspaceSessions` 中过滤已删除候选，并递增 `catalogRevision` 通知被动订阅方（`useHeaderParentSession`、`useParentSessionDetails`）。
- `resolveParentSessionInfo` 在活跃列表与缓存均未命中且 `isSessionCatalogDeleted` 为真时返回 `undefined`，使聊天头部与侧边栏悬停详情卡同步移除死链。
- 若整页刷新后用户点击陈旧父链接并收到 `404` + `code: 'session_not_found'`（显式排除瞬态 `session_closing`），`useHeaderParentSession`、`useParentSessionDetails` 与 `handleLoadSession` 会即时标记该父会话已删除，死链立刻消失。

### 3. 左边栏删除确认弹窗与多选树形

- `session-delete-descendants.ts` 同步从已加载的活跃/归档/副工作区会话计算同工作区后代，并在 daemon 支持能力时非阻塞地通过 active/archived 的 `listWorkspaceSessionsPage` 请求（`pageSize: 100`，严格校验 `item.parentSessionId === parentId`，关闭弹窗时自动中止）补查分页外/归档后代。探测尚未结束时，已知可删数量显示为下界。客户端预览触达调用/深度上限、收到 `nextCursor`/`truncated`/`liveMergeFailed` 或请求失败时向上传播 `truncated` 标记（即使当前发现 0 个后代也保留），界面将数量展示为下界 `N+` 或显式的发现未完成选项，同时后端仍展开并删除完整子树。
- 每次打开弹窗首帧即为未勾选（`false`）。若最后一个可删子会话转忙、复选框消失，则撤销勾选。旧版 daemon 的批量删除仅展开确认时仍符合条件的父会话。
- `DeleteSessionChildrenSection.tsx` 复用于单删与批量删确认弹窗，仅在存在后代或 worktree 提示时渲染：
  - 存在可删后代时显示默认未勾选的复选框（`sidebar.deleteConfirmIncludeChildren` / `sidebar.bulkDeleteConfirmIncludeChildren`），客户端预览被截断时在数量后追加 `+`；当发现被截断且已知可删后代为 0 时，仍显示发现未完成的复选框（`sidebar.deleteConfirmIncludeChildrenUnknown`），允许用户选择由后端执行完整子树级联删除。
  - 动态联动 `<DeleteHint>`：托管 worktree 提示（勾选后纳入可删子会话的 worktree）、活跃/受保护子会话提示（未勾选时提醒结果无法回传，勾选后说明将被跳过）以及勾选后包含当前打开子会话的关闭提示。
- 删除执行前预先捕获 `connection.sessionId`，确保级联删除命中当前打开的子会话时通过 `onSessionsDeleted(removedIds, { attachedSessionId })` 干净离开当前会话，同步失效所有被删会话的 generated UI 所有权、标记目录已删除，仅在旧版 daemon 声明 `session_delete_idle_guard` 时降级为显式分批删除已知空闲子会话。每批请求设置超时；子批次请求失败单独报告，已确认 `removed` 和 `notFound` 的会话仍关闭对应标签并清除缓存链接。
- `SelectableSessionRow.tsx` 接收 `tree?: SessionTreeRenderOptions`，子行沿用逻辑属性树缩进（`data-session-tree-depth`），父行将 `<SessionTreeToggleButton>` 作为 `<button role="checkbox">` 的兄弟节点渲染，杜绝按钮嵌套。

## 验收标准

1. 对无子会话的普通会话打开单删或批量删弹窗，界面与原行为完全一致、无多余控件。
2. 对含子会话的父会话打开单删或批量删弹窗，子会话复选框**默认不勾选**；直接确认仅删除显式选中的会话。
3. 勾选「同时删除子会话」后确认，删除父会话及同工作区空闲后代（含归档与分页外后代），跳过活跃/Live Voice 后代并给出提示；若当前打开的是被删子会话则自动退出该会话。
4. 仅删除父会话后，其孤儿子会话的聊天头部与悬停详情卡立即隐藏「返回父会话」死链。
5. 多选模式下子会话保留树形缩进，父会话保留展开/折叠按钮且无嵌套 `<button>`。
6. 客户端后代发现触及分页、调用次数或深度上限时，弹窗数量显示为下界（`N+`），不再声称比实际删除数量更小的精确值。
