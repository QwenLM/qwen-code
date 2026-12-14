# Web Shell 机群与高并发协作能力向 Managed 覆盖

[English](2026-12-15-managed-webshell-fleet-parity.md) | [简体中文](2026-12-15-managed-webshell-fleet-parity.zh-CN.md)

## 状态

设计中 / 实现中（切片 P3-2，2026-12-15）。

## 问题

Qwen Code 开发者每天高强度并行推进数十路会话、子会话、后台任务与 Open PR。当前 Web Shell 的高并发调度台（`SessionOverviewPanel`）只覆盖 Local Daemon 会话，Managed 会话处于盲区：

- 在本地融合模式（同时启用 Local Daemon 与 Managed Agent）下，活跃的 Managed 会话完全不出现在 `SessionOverviewPanel` 中。
- 等待审批或用户提问的 Managed 操作（`actions`，包含子代理发起的审批/提问）没有进入统一待办队列，用户必须逐个点开侧栏的 Managed 会话才能发现阻塞回合。
- 运行中的 Managed 子任务与后台任务（`child_agent`、`background_shell`、`monitor`、`workflow`、`automation_run`、`channel_delivery`）及活跃工具调用（`session-activity`）缺少机群级汇总。
- Managed 会话的 worktree 分支（`/workspaces/worktrees/query`、`session.worktree`）与工作区 git 分支（`/workspaces/worktrees/options`）未在总览中呈现；融合模式下，已导入本机 git 目录的 Managed 工作区也未能安全且零冗余 GitHub API 轮询地复用只读 git 状态与分支关联 PR 信号。

## 范围与非目标

本切片为 `packages/web-shell/client` 内的纯前端改动，核心逻辑全部落在独立新增模块，`SessionOverviewPanel.tsx` 与 `App.tsx` 仅做极小接线以严格满足 `ts-file-size-ratchet` 约束。

- **范围内**：
  - 独立 Managed 机群数据适配层（`packages/web-shell/client/components/managed/managed-fleet-adapter.ts`）与数据 Hook（`use-managed-fleet.ts`）。
  - 独立 Managed 机群 UI 组件（`ManagedFleetSection.tsx`、`ManagedFleetSection.module.css`）：提供 `全部 / 本地 / 托管` 来源筛选栏、Managed 待审批/待提问队列，以及包含 worktree/git/PR 信号与子任务/后台任务/工具活动摘要的 Managed 机群列表。
  - `SessionOverviewPanel.tsx` 与 `App.tsx` 的最小接线：点击任一 Managed 条目或待审批项直接定位并打开对应 Managed 会话（`ManagedSessionsPage`）响应审批或查看进展；从总览点击 Local 会话时正确退出 Managed 视图。
  - 通过 `overview-messages.ts` 与 `overview-messages.transcript-stub.ts` 补齐全部 5 套 locale 目录（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）。
- **非目标（严格切片边界）**：
  - 不触碰 `ManagedSessionsPage.tsx` 的停止/审批/键盘 P0（归 P1-4）、侧栏搜索/归档/Rename 与右栏终端/轨迹/用量（归 P2-3）、Local→Managed 工作区一键导入（归 P2-1）、Fork to Managed（归 P3-3）以及 CLI `serve.ts` flags（归 P1-2）。
  - 不修改 Managed 服务端 OpenAPI 或 Java 代码，仅消费既有 Web Shell v1 接口。
  - 不将 Managed 会话混入 Local Daemon 勾选批量操作栏，避免对 Managed 条目误发依赖 Local `cwd` 的写操作。

## 消费的既有 Managed 接口

所有 Managed 数据均通过既有 `ManagedAgentProvider` 抽象消费 `/api/agent/web-shell/v1/*`：

| 接口                                                        | Provider 方法                                                               | 机群用途                                                                                                                                              |
| ----------------------------------------------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/agent/web-shell/v1/sessions/query`               | `provider.listSessions`                                                     | 获取活跃 Managed 会话、阶段/生命周期、工作区绑定、内联 `worktree` 摘要与能力集                                                                        |
| `POST /api/agent/web-shell/v1/workspaces/query`             | `provider.workspaceBinding.list`                                            | 获取工作区 `displayName`、`defaultCwdRelative` 与 `canImportLocalDirectory` 能力（宿主已缓存时优先复用）                                              |
| `POST /api/agent/web-shell/v1/actions/query`                | `provider.actions.listPending(sessionId, { includeChildren: true })`        | 拉取会话及其子代理的待审批权限与待回答问题                                                                                                            |
| `POST /api/agent/web-shell/v1/tasks/query`                  | `provider.tasks.list(sessionId, { limit: 50 })`                             | 拉取子任务与后台任务（`child_agent`、`background_shell`、`monitor`、`workflow`、`automation_run`、`channel_delivery`）及服务端权威 `activeChildCount` |
| `POST /api/agent/web-shell/v1/session-activity/query`       | `provider.diagnostics.listActivity(sessionId, { kind: 'tools', limit: 5 })` | 在 `capabilities.diagnostics` 为真且会话运行中时，补充正在执行的工具活动摘要                                                                          |
| `POST /api/agent/web-shell/v1/workspaces/worktrees/query`   | `provider.sessionWorktrees.list(workspaceId)`                               | 按工作区去重查询并补齐会话 worktree 状态                                                                                                              |
| `POST /api/agent/web-shell/v1/workspaces/worktrees/options` | `provider.sessionWorktrees.options({ workspaceId, cwdRelative })`           | 按工作区去重获取只读源检出分支 `currentBranch`、`baseCommit` 与 `branches` 列表                                                                       |

## 架构与设计决策

### 1. 统一机群摘要模型与严格 Provider 身份隔离

`managed-fleet-adapter.ts` 将 Managed 会话归一为 `ManagedFleetSessionItem`，将待处理操作归一为 `ManagedFleetPendingItem`：

- 每个 Managed 条目显式携带 `provider: 'managed'`，UI 展示清晰的 `托管` / `Managed` 标识（`data-web-shell-fleet-provider="managed"`）。
- Managed 会话展示其托管工作区名称 `workspaceLabel`（及非 `.` 的 `cwdRelative`），**绝不**伪装成 Local Daemon 的 `cwd`，不进入 Local 工作区筛选器或 Local 批量写操作目标。
- 统一状态推导（`deriveManagedFleetStatus`）：
  1. 存在待审批权限（`kind !== 'question'`）→ `needsApproval`
  2. 存在待回答问题（`kind === 'question'`）→ `askUserQuestion`
  3. `session.phase === 'failed'` 或 `session.recovery?.state === 'operator_required'` → `error`
  4. `isManagedSessionRunning(session.phase)` 或 `tasks.activeTotal > 0` → `running`
  5. `tasks.failedCount > 0` 或 `session.failure !== undefined` → `error`
  6. 其余 → `idle`
- **子代理待办定位路由**：`ManagedSessionsPage` 通过所属父会话上的 `useManagedActions(..., includeChildren: true)` 展示并响应子代理审批/提问，因此每个 `ManagedFleetPendingItem` 同时保留 `actionSessionId` 与 `ownerSessionId`（并标注 `isChildSession`）。点击「前往处理」会直接打开所属父会话 `ownerSessionId`，让用户立即在交互审批卡片中作答。
- 所有外部/工具来源字符串（`toolName`、`inputPreview`、问题文案、worktree 分支、失败信息）均经 `sanitizeControlChars` 净化后再展示。

### 2. 有界并发扇出与局部失败降级

面向 50+ 并发会话保持低开销与高可用：

- 会话级富化（`actions`、`tasks` 及仅限运行中会话的 `session-activity`）每轮上限 `MAX_ENRICHED_SESSIONS = 24`（优先覆盖运行中会话，再按最近更新时间排序），通过有界并发池（`CONCURRENCY = 4`）执行。
- 工作区级查询（`/workspaces/worktrees/query`、`/workspaces/worktrees/options` 及融合模式本地只读 `workspaceGit({ wait: false })`）按唯一 `workspaceId` / 已匹配 `cwd` 去重，每轮至多各查一次。
- 任意可选接口不可用或单条失败（如 `session-activity`/`sessionWorktrees` 返回 `404`/`501` 或单会话 `tasks` 瞬时错误）仅记入非阻塞 `partialWarnings`，不阻断机群列表与 Local 会话渲染。
- 刷新使用 `AbortController` 取消过时请求，瞬时失败保留上次成功快照，仅在页面可见时低频轮询（30s），并与总览顶部「刷新」按钮联动。

### 3. 融合模式下共享本机 Git 工作区的安全只读信号与零轮询 PR 复用

Managed 服务端契约出于安全考虑刻意不回传宿主绝对路径 `localPath`。为避免不安全路径猜测并杜绝**任何**冗余 GitHub API 轮询：

1. **Managed 原生 git 信号（始终可用）**：
   - 会话 worktree（`session.worktree` 或 `/workspaces/worktrees/query` 补齐）提供 `branch`、`baseCommit` 与 `worktreeState`。
   - 未使用独立 worktree 的会话回退展示 `/workspaces/worktrees/options` 返回的 `currentBranch` 与 `baseCommit`。
2. **融合模式共享本机工作区只读核验匹配**：
   - 仅当 `canImportLocalDirectory === true` 且 Managed 工作区 `displayName` 与受信任 Local Daemon 工作区名称形成严格 1 对 1 唯一匹配时才进入核验（任一侧存在重名即视为歧义并拒绝）。
   - 使用本地只读 `workspaceGit({ wait: false })`（纯本地 git，零 GitHub API）交叉核验：若 Managed `worktrees/options` 返回 `supported === false`，或 `supported === true` 但其分支集合中既无 `currentBranch === localGit.branch` 也不含 `localGit.branch`，则判定为不同仓库并拒绝匹配。
   - 核验通过且该 Managed 会话运行在同一检出目录（非独立 session worktree）时，展示只读本地 git 变更计数（`staged + unstaged + untracked`）与 `ahead`/`behind` 摘要；独立 worktree 会话保留自身分支，绝不误挂主检出的脏状态。
3. **零轮询只读 PR 信号复用**：
   - 绝不对 Managed 行调用 `workspaceGitHubPullRequests`、`workspaceGitHubResolvePullRequest` 或任何 GitHub API。
   - 当已核验共享本机工作区内的 Managed 会话位于非默认分支（排除 `main`、`master`、`develop`、`dev`、`trunk`、`HEAD`）时，仅复用 `SessionOverviewPanel` 内存中已加载的同工作区、同分支 Local 会话 `DaemonSessionPrInfo[]`，通过既有 `SessionPrBadge` 只读渲染。

### 4. 最小接线与 UI 契约

- **来源筛选栏（`全部 / 本地 / 托管`）**：仅当传入 `managedAgentProvider` 时渲染，纯 Local Daemon 部署零视觉/行为变化；切换到「托管」时清空 Local 表行勾选，避免隐藏的 Local 会话误入批量操作。
- **统一状态筛选计数**：顶部状态筛选按钮（`全部`、`需处理`、`运行中`、`空闲`）按当前来源筛选范围自动汇总（`全部` 时合并 Local 与 Managed 计数）。
- **`App.tsx` 退出 Managed 视图安全**：在 `handleOpenSessionFromOverview` 的已连接快速返回分支前调用 `setManagedHome(false)`，确保从 Managed 视图进入总览后再点击当前已连接的 Local 会话也能正确切回 Local 聊天页。
- **React 18/19 与 Portal 约定**：复用 `components/ui/*` 原语（含集成 `useWebShellPortalRoot()` 的 `Tooltip`），任何接收 ref 的新封装均使用 `React.forwardRef`；粗指针设备下交互按钮满足 `44px` 最小触摸高度。

## 验收标准

1. 融合模式（传入 `managedAgentProvider`）下，`SessionOverviewPanel` 渲染 `全部 / 本地 / 托管` 筛选按钮及准确计数，状态筛选栏同步汇总 Local 与 Managed 计数。
2. 存在待审批权限或待回答问题（含子代理触发）的 Managed 会话进入 Managed 待办队列，带清晰 `托管` 标识、净化摘要及一键「前往处理」跳转至所属 Managed 会话。
3. Managed 机群行展示托管工作区名称（绝不伪装 Local `cwd`）、统一状态、worktree/检出分支与状态、按类别汇总的子任务/后台任务计数、可展开的任务预览及运行中工具活动摘要。
4. 融合模式下通过核验的已导入本机 git 工作区可展示只读本地 git 状态（同检出）与零 GitHub API 轮询的分支匹配只读 PR 徽章，且对重名歧义或分支不匹配仓库严格拒绝。
5. 纯 Local Daemon 模式（未传 `managedAgentProvider`）渲染与交互保持 100% 不变，既有 `SessionOverviewPanel` 测试全绿。
6. 全部新增 UI 文案进入 5 套 locale 目录（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`），通过键集一致性与 `zh-TW` 繁简门禁测试。
7. 改动严守 `ts-file-size-ratchet`，通过 `npm run build && npm run typecheck`、Node 22 定向 vitest 与真实 Chromium Playwright E2E 验证，并产出真实前后对比截图。
