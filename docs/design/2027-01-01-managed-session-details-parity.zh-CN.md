# 托管会话详情弹窗与操作菜单补齐设计

[English](2027-01-01-managed-session-details-parity.md) | **中文**

## 问题背景

在 Local Managed Agent（`qwen serve --managed`）模式下，Web Shell 侧栏同时展示本地会话与托管会话，但托管会话的详情弹窗与操作菜单显著少于本地会话：

1. **桌面悬停详情弹窗（`ManagedSessionNavigationRow`）**：传给 `SessionDetailsTooltip` 的 `session` 对象仅填了 `{ sessionId, workspaceCwd, hasActivePrompt, prs }`，PR 链接能渲染但没有任何刷新入口，同时缺失最近一轮开始时间、等待审批/等待输入/执行失败/重试中/后台运行/完成未读状态、排队提示数与子会话数。
2. **触屏底部操作面板（`ManagedTouchActions`）**：未嵌入 `SessionDetailsContent`，且菜单项缺少图标。
3. **桌面 `⋮` 操作菜单（`ManagedSessionActions`）**：缺少**「详情」**弹窗入口与**「复制链接」**（`?managed=1&managedSession=<id>`），缺少图标、分组分隔线以及删除项的危险态样式。
4. **已归档托管会话（`ManagedArchivedSessions`）**：行未包裹 `SessionDetailsTooltip`，悬停无详情弹窗。

## 设计方案

### 1. Java 控制面与 OpenAPI 增量字段（`packages/managed-agent-server`）

本改动不新增数据库迁移列；已归档会话的归档时间直接复用 `updatedAt`（当 `lifecycleStatus === 'archived'` 时）。

- **`WebShellTurn` 增补 2 个可选字段（`@JsonInclude(NON_NULL)`）**：
  - `retryCount`：仅当轮次处于活跃态（`ACCEPTED` / `RUNNING`）、非恢复阻塞、非 Action 驻留（`HARNESS_ACTION_PARKED`）且 `consecutiveFailures > 0` 时返回当前连续重试次数（使用 `consecutiveFailures` 而非累计 `retryCount`，避免恢复后正常流式执行的轮次误报重试）。
  - `retryAfter`：处于重试退避时的下次重试时间戳（epoch ms）。一旦该时刻已过就不再输出；比较的两侧都取数据库时钟（`UNIX_TIMESTAMP`），因为该列本身由数据库写入。已被领取的重试在其 `retry_after` 到期后仍会保留该列，直到 Harness 受理该轮次；Action 驻留轮次不透出内部 `wakeUntil`。
  - 刻意不透出内部诊断列 `ma_turn.error_message`；重试标签也不再拼入公开的 `errorCode`，只显示次数（`重试中 (第 2 次)`），避免把 `upstream_503` 这类内部标识符放进本地化句子。其它界面（聊天错误横幅、fleet 卡片）仍会展示该轮次的公开 code，因此这是一条**重试标签**规则，而不是全局文案策略。
  - **计数指标零新增 SQL**：`findLatestTurns` 直接从同一行 `ma_turn` 投影 `consecutive_failures, retry_after`。当本页最新轮次中存在重试中的轮次时，整页读取一次数据库时钟（`UNIX_TIMESTAMP`），用于隐藏已过期的重试时间；该读取是页级的，绝不逐行。
- **`WebShellSession` 增补 3 个可选字段（`@JsonInclude(NON_NULL)`）**，并在 `withRecovery`、`withAttention`、`withWorktree`、`withPrs` 与 `withSummaryMetrics` 中完整保留：
  - `queuedMessageCount`：`ACTIVE` 会话在 `ma_user_message` 中 `state IN ('queued', 'recovery_blocked')` 的条数——因上下文版本不匹配而暂停、或由未消费的 `claimed` 行重算为 `recovery_blocked` 的队列，其提示词仍是「已准入未开始」（为 0 或非活跃会话时省略）。`claimed` 不计入：运行中的那一轮已经代表它。
  - `hasRunningBackgroundTasks`：`ACTIVE` 会话在 `ma_session_record` 中存在 `record_kind = 'DOMAIN'`、`domain IN ('child_run', 'monitor_run')`、`task_kind IN ('background_shell', 'monitor', 'child_agent', 'workflow')` 且 `task_state` 不在 `('completed', 'failed', 'cancelled', 'recovery_blocked')` 中时为 `true`（未来新增的非终态默认计入；否则或非活跃会话省略）。
  - `childSessionCount`：按 `actorId` 校验可见性的公开子会话数（`session_kind = 'PUBLIC'`、`status NOT IN ('DELETED', 'IMPORTING')`、`deleted_at IS NULL`、`retired_at IS NULL`，执行 `owner_only` 检查；为 0 时省略）。该谓词刻意对齐子会话准入规则，而非会话列表的完整 workspace 授权子句：子会话继承父会话的 workspace 绑定与 owner key，父会话可见即对同一 actor 可见；若将来出现带独立 workspace 绑定的子会话，计数会略微偏大——对一个计数徽标而言可接受，此处显式记录而不做静默近似。
- **查询预算（每页 O(1) 常数查询）**：上述 3 项指标在 `AgentSessionQueries.findSessionSummaryMetrics` 中合并为**单条批量 `UNION ALL` SQL**（并按 `SESSION_BATCH` 分片），全部命中既有索引（`idx_ma_user_message_pending`、`uk_ma_session_record_business_key`、`idx_ma_session_parent_child_run`）。每次 `webShellSessions` 仅增加 1 次常数查询（与分页大小无关），不影响公开会话列表查询。
- **OpenAPI 契约同步**：`info.version` 在 `main` 当前版本之上递增一档（本分支合并 `main` 后从 `1.199.0` 推进到 `1.200.0`），为每个新增字段补充 `description`（含缺省语义与 `retryCount` 取自 `consecutive_failures` 的口径），严格保持文件体积小于 1 MiB，并重新生成 `packages/web-shell/client/components/managed/generated/managed-agent-api.ts`。

### 2. Web Shell 映射与四处入口统一对齐（`packages/web-shell`）

- **解耦 PR 写操作禁用与只读进度隐藏（`SessionDetailsTooltip`）**：在 `SessionDetailsContent` / `SessionDetailsTooltip` 新增 `disablePrActions?: boolean`，使托管入口屏蔽本地 daemon 专属的 PR 写操作（`Autofix`/`Watch` 摘要/`Merge`/`Update branch`）的同时正常渲染 `SessionProgress`（最近一轮开始时间、待处理提示数）与行内 `onRefreshPr`，且不影响本地未授权只读会话的 `readOnly` 契约——watch 摘要以 `disablePrActions` 为门，本地只读行保持改动前的内容。本地 PR 面板另由各托管入口清空 `PrConsoleOpenerContext` 关闭，不经过该标志。

- **保留精确轮次开始时间**：在 `ManagedAgentSessionSummary` 增加 `lastTurnStartedAt?: number`，严格来自 `activeTurn.submittedAt`（不再回退 `createdAt`），并在会话详情刷新/SSE 合并时保留更新。
- **无固定上限的重试文案**：更新各语言 `retryStatus.compact`，当 `maxRetries === 0` 时优雅展示重试次数，不出现 `/0`。
- **会话消失时关闭详情**的依据是服务端未筛选列表中的会话 ID。列表重新挂载时，弹窗保留快照。活跃和归档列表的所有分页加载成功后，若会话在两个列表中持续缺席 8 秒，弹窗自动关闭；只要任一列表还有未加载的分页，缺席就不构成证据，弹窗保持打开，直到读者自行关闭或某次刷新返回该行。判断只采用列表这一种「缺席」证据是有意为之：终态 4xx 属于当前选中会话自己的读取，而不属于从菜单打开详情的其他会话行，把它当作缺席证据会关掉错误的弹窗。独立侧栏没有第二个（归档）分页，缺席只能按已加载的那个筛选判断：被该筛选排除的会话（显示「活跃」时的归档行）可能在宽限期后被关闭，切换筛选后其行会重新出现。搜索结果和详情缓存补入的行均不作为判断依据。按 Escape 时，焦点回到同一侧栏的原按钮或替代会话行。若会话已缺失，焦点直接回到该侧栏的导航容器，避免延迟返回的 404 导致焦点随缓存行一同消失。
- **后台任务**仍在运行时，轮次已结束的未选中会话继续参与列表批量轮询。最后一个任务结束且会话没有其他待处理活动后，停止轮询。
- **统一详情映射层（`managed-session-details.ts`）**：将 `ManagedAgentSessionSummary` 映射为 `SessionDetailsContentProps`，供桌面悬停弹窗、已归档悬停弹窗、桌面「详情」弹窗、触屏操作面板 4 处共用：
  - 映射 `recencyAt`/`lastUserPromptAt`（来自 `lastTurnStartedAt`）、`createdAt`、`updatedAt`、`isArchived` + `archivedAt`（复用 `updatedAt`）、`prs` + `onRefreshPr`、`isWaitingForPermission`、`isWaitingForUserQuestion`、`hasTurnError`、`retryStatus`、`pendingPromptCount`（`queuedMessageCount` 加上运行中的那一轮，与本地"已准入未完成"口径一致）、`hasRunningBackgroundTasks`、`childSessionCount` 与 `completedUnread`。
  - Worktree 徽标与 props 装配（`details`、`disablePrActions`、`variant`、`resetSignal`）仍由各入口传入，4 处传值保持一致。
  - 处于等待审批/提问、活跃重试或仅后台运行态时，不传 `statusLabel` 覆盖，让 `SessionDetailsContent` 按本地一致的优先级与 `· 后台运行中` 标记渲染；其余态（含 `Failed` / `Completed`，其中 `hasTurnError` 与 `completedUnread` 仍驱动共享状态点）保留托管本地化文案，避免落入本地的 `0 个客户端` 兜底。
  - 严格对齐本地会话已有区块，不堆叠额外托管元数据标签。
- **完成未读追踪（`use-managed-completed-unread.ts`）**：当非当前选中托管会话由运行态转为 `completed` 时标记未读；被选中、重新运行、归档、关闭或失败时清除。仅因快照省略（「归档/活跃」筛选会清空列表）不算删除：既不清标记，也不擦除判定所需的 phase 基线，因此切换筛选后才完成的会话仍会被标记。侧栏行直接渲染与本地一致的未读圆点（运行中时运行环优先），无需悬停即可看到完成状态。打开子会话视图时，「正在阅读」的是子会话而非其根会话：此时完成的根会话会被标记，关闭子会话视图后立即清除。
- **同时间戳目录合并（`managed-sidebar-bridge.ts`）**：列表轮询的 `updatedAt` 与缓存行相同时按 `lastSequence` 合并；序号也相同时退化为字段合并，并以缓存行为基底。排队数、后台任务、子会话与 PR 由入站行刷新，入站行不再上报时即移除（缺省即零的契约）；`retryStatus` 仅在合并后的行仍处于运行态时保留；`lastTurnStartedAt` 只向前推进。这样慢轮询不会抹掉更新的指标或 PR 状态。
- **菜单与面板补齐**：
  - 桌面侧栏菜单增加「详情」、图标、分组分隔线和删除危险态样式，保留原有会话头部菜单。桌面与触屏菜单仅在托管网关或启用了导航的独立托管应用中提供「复制链接」。链接保留部署基础路径和白名单中的 `managedProvider`。嵌入式页面和绑定了 daemon 的页面隐藏此操作。
  - 触屏 `ManagedTouchActions`：在 `SidebarActionSheet.details` 嵌入 `<SessionDetailsContent variant="sheet" />`（保留导出中/生命周期提示），为全部操作项补齐图标。
  - 已归档托管会话（`ManagedArchivedSessions`）：复用统一映射为每行包裹 `<SessionDetailsTooltip>`。

### 3. 明确的非目标边界

遵循 `managed-surface-decisions.ts`，不为托管会话伪造本地 daemon 专属组织能力或未实现的写操作（置顶、分组、移动、会话分支、分屏、PR 合并/Autofix/更新分支、`/goal`）。

## 验收标准

1. 悬停活跃托管会话时，弹窗完整展示最近一轮开始时间、审批/提问/重试/失败/后台运行/未读状态、排队提示数、子会话数、PR 卡片与行内刷新、Worktree 状态及 Session ID 复制。
2. 悬停已归档托管会话时，弹出 `SessionDetailsTooltip` 并展示归档时间（`updatedAt`）、PR、最近一轮开始时间及 Session ID 复制。
3. 侧栏菜单可以打开「详情」，并展示图标、分组分隔线和删除危险态样式。支持 `managedSession` 路由的应用中，「复制链接」生成的地址可在部署基础路径下打开目标会话。
4. 触屏 `⋮` 面板顶部展示完整 `SessionDetailsContent`，下方操作项带图标。
5. Java 单元/契约/查询预算/类大小棘轮测试通过；OpenAPI 文件小于 1 MiB；Web Shell 的类型检查、Lint、单测与边界测试全部通过。
