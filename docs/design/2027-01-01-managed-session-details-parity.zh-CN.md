# 托管会话详情弹窗与操作菜单补齐设计

[English](2027-01-01-managed-session-details-parity.md) | **中文**

## 问题背景

在 Local Managed Agent（`qwen serve --managed`）模式下，Web Shell 侧栏同时展示本地会话与托管会话，但托管会话的详情弹窗与操作菜单显著少于本地会话：

1. **桌面悬停详情弹窗（`ManagedSessionNavigationRow`）**：传给 `SessionDetailsTooltip` 的 `session` 对象仅填了 `{ sessionId, workspaceCwd, hasActivePrompt }`，缺失最近一轮开始时间、关联 PR 卡片与行内刷新、等待审批/等待输入/执行失败/重试中/后台运行/完成未读状态、排队提示数与子会话数。
2. **触屏底部操作面板（`ManagedTouchActions`）**：未嵌入 `SessionDetailsContent`，且菜单项缺少图标。
3. **桌面 `⋮` 操作菜单（`ManagedSessionActions`）**：缺少**「详情」**弹窗入口与**「复制链接」**（`?managed=1&managedSession=<id>`），缺少图标、分组分隔线以及删除项的危险态样式。
4. **已归档托管会话（`ManagedArchivedSessions`）**：行未包裹 `SessionDetailsTooltip`，悬停无详情弹窗。

## 设计方案

### 1. Java 控制面与 OpenAPI 增量字段（`packages/managed-agent-server`）

本改动不新增数据库迁移列；已归档会话的归档时间直接复用 `updatedAt`（当 `lifecycleStatus === 'archived'` 时）。

- **`WebShellTurn` 增补 2 个可选字段（`@JsonInclude(NON_NULL)`）**：
  - `retryCount`：仅当轮次处于活跃态（`ACCEPTED` / `RUNNING`）、非恢复阻塞、非 Action 驻留（`HARNESS_ACTION_PARKED`）且 `consecutiveFailures > 0` 时返回当前连续重试次数（使用 `consecutiveFailures` 而非累计 `retryCount`，避免恢复后正常流式执行的轮次误报重试）。
  - `retryAfter`：处于重试退避时的下次重试时间戳（epoch ms；Action 驻留轮次不透出内部 `wakeUntil`）。
  - 刻意不透出内部诊断列 `ma_turn.error_message`，客户端仅消费已有的安全公开 `errorCode`。
  - **零新增 SQL**：`findLatestTurns` 直接从同一行 `ma_turn` 投影 `retry_count, consecutive_failures, retry_after`。
- **`WebShellSession` 增补 3 个可选字段（`@JsonInclude(NON_NULL)`）**，并在 `withRecovery`、`withAttention`、`withWorktree`、`withPrs` 与 `withSummaryMetrics` 中完整保留：
  - `queuedMessageCount`：`ACTIVE` 会话在 `ma_user_message` 中 `state = 'queued'` 的条数（为 0 或非活跃会话时省略）。
  - `hasRunningBackgroundTasks`：`ACTIVE` 会话在 `ma_session_record` 中存在 `record_kind = 'DOMAIN'`、`domain IN ('child_run', 'monitor_run')`、`task_kind IN ('background_shell', 'monitor', 'child_agent', 'workflow')` 且 `task_state IN ('pending', 'running', 'waiting', 'degraded')` 记录时为 `true`（否则或非活跃会话省略）。
  - `childSessionCount`：按 `actorId` 校验可见性的公开子会话数（`session_kind = 'PUBLIC'`、`status NOT IN ('DELETED', 'IMPORTING')`、`deleted_at IS NULL`、`retired_at IS NULL`，执行 `owner_only` 检查；为 0 时省略）。
- **查询预算（每页 O(1) 常数查询）**：上述 3 项指标在 `AgentSessionQueries.findSessionSummaryMetrics` 中合并为**单条批量 `UNION ALL` SQL**（并按 `SESSION_BATCH` 分片），全部命中既有索引（`idx_ma_user_message_pending`、`uk_ma_session_record_business_key`、`idx_ma_session_parent_child_run`）。每次 `webShellSessions` 仅增加 1 次常数查询（与分页大小无关），不影响公开会话列表查询。
- **OpenAPI 契约同步**：`info.version` 递增（`1.197.0` → `1.198.0`），为 `WebShellTurn` 和 `WebShellSession` 补充简洁字段定义，严格保持文件体积小于 1 MiB，并重新生成 `packages/web-shell/client/components/managed/generated/managed-agent-api.ts`。

### 2. Web Shell 映射与四处入口统一对齐（`packages/web-shell`）

- **解耦 PR 写操作禁用与只读进度隐藏（`SessionDetailsTooltip`）**：在 `SessionDetailsContent` / `SessionDetailsTooltip` 新增 `disablePrActions?: boolean`，使托管入口屏蔽本地 daemon 专属的 PR 写操作/面板（`Autofix`/`Watch`/`Merge`/`Update branch`/本地 PR 面板）的同时正常渲染 `SessionProgress`（最近一轮开始时间、排队提示数）与行内 `onRefreshPr`，且不影响本地未授权只读会话的 `readOnly` 契约。

- **保留精确轮次开始时间**：在 `ManagedAgentSessionSummary` 增加 `lastTurnStartedAt?: number`，严格来自 `activeTurn.submittedAt`（不再回退 `createdAt`），并在会话详情刷新/SSE 合并时保留更新。
- **无固定上限的重试文案**：更新各语言 `retryStatus.compact`，当 `maxRetries === 0` 时优雅展示重试次数，不出现 `/0`。
- **统一详情映射层（`managed-session-details.ts`）**：将 `ManagedAgentSessionSummary` 映射为 `SessionDetailsContentProps`，供桌面悬停弹窗、已归档悬停弹窗、桌面「详情」弹窗、触屏操作面板 4 处共用：
  - 完整映射 `recencyAt`/`lastUserPromptAt`（来自 `lastTurnStartedAt`）、`createdAt`、`updatedAt`、`isArchived` + `archivedAt`（复用 `updatedAt`）、`prs` + `onRefreshPr`、`isWaitingForPermission`、`isWaitingForUserQuestion`、`hasTurnError`、`retryStatus`、`pendingPromptCount`、`hasRunningBackgroundTasks`、`childSessionCount`、`completedUnread` 以及 `ManagedWorktreeStatus`。
  - 处于等待审批/提问、活跃重试或仅后台运行态时，不传 `statusLabel` 覆盖，让 `SessionDetailsContent` 按本地一致的优先级与 `· 后台运行中` 标记渲染；其余态（含 `Failed` / `Completed`，其中 `hasTurnError` 与 `completedUnread` 仍驱动共享状态点）保留托管本地化文案，避免落入本地的 `0 个客户端` 兜底。
  - 严格对齐本地会话已有区块，不堆叠额外托管元数据标签。
- **完成未读追踪（`use-managed-completed-unread.ts`）**：当非当前选中托管会话由运行态转为 `completed` 时标记未读；选中、重新运行、归档或移除时清除。
- **菜单与面板补齐**：
  - 桌面 `ManagedSessionActions`：补齐**「详情」**（打开内嵌 `SessionDetailsContent` 的 `ManagedSessionDetailsDialog`）与**「复制链接」**（`?managed=1&managedSession=<id>`），统一 lucide 图标、分组分隔线和删除危险态样式。
  - 触屏 `ManagedTouchActions`：在 `SidebarActionSheet.details` 嵌入 `<SessionDetailsContent variant="sheet" />`（保留导出中/生命周期提示），为全部操作项补齐图标。
  - 已归档托管会话（`ManagedArchivedSessions`）：复用统一映射为每行包裹 `<SessionDetailsTooltip>`。

### 3. 明确的非目标边界

遵循 `managed-surface-decisions.ts`，不为托管会话伪造本地 daemon 专属组织能力或未实现的写操作（置顶、分组、移动、会话分支、分屏、PR 合并/Autofix/更新分支、`/goal`）。

## 验收标准

1. 悬停活跃托管会话时，弹窗完整展示最近一轮开始时间、审批/提问/重试/失败/后台运行/未读状态、排队提示数、子会话数、PR 卡片与行内刷新、Worktree 状态及 Session ID 复制。
2. 悬停已归档托管会话时，弹出 `SessionDetailsTooltip` 并展示归档时间（`updatedAt`）、PR、最近一轮开始时间及 Session ID 复制。
3. 桌面 `⋮` 菜单包含「详情」（打开详情弹窗）和「复制链接」（复制 `?managed=1&managedSession=<id>`），具备图标、分组分隔和删除危险态样式。
4. 触屏 `⋮` 面板顶部展示完整 `SessionDetailsContent`，下方操作项带图标。
5. Java 单元/契约/查询预算/类大小棘轮测试通过；OpenAPI 文件小于 1 MiB；Web Shell 的类型检查、Lint、单测与边界测试全部通过。
