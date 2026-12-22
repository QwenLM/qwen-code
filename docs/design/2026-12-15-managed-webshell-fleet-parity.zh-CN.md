# Web Shell 机群与高并发协作能力向 Managed 覆盖

[English](2026-12-15-managed-webshell-fleet-parity.md) | [简体中文](2026-12-15-managed-webshell-fleet-parity.zh-CN.md)

## 状态

已实现（切片 P3-2，2026-12-15），已合入 [#20611](https://github.com/QwenLM/qwen-code/pull/20611)。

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
  - 不触碰 `ManagedSessionsPage.tsx`（归 P1-4）、侧栏搜索/归档/Rename 与右栏终端/轨迹/用量（归 P2-3）、Local→Managed 工作区一键导入（归 P2-1）、Fork to Managed（归 P3-3），也不触碰 CLI `serve.ts` flags（归 P1-2）。
  - 不修改 Managed 服务端 OpenAPI 或 Java 代码，仅消费既有 Web Shell v1 接口。
  - 不将 Managed 会话混入 Local Daemon 勾选批量操作栏，避免对 Managed 条目误发依赖 Local `cwd` 的写操作。

## 消费的既有 Managed 接口

所有 Managed 数据均通过既有 `ManagedAgentProvider` 抽象消费 `/api/agent/web-shell/v1/*`：

| 接口                                                        | Provider 方法                                                               | 机群用途                                                                                                                                              |
| ----------------------------------------------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/agent/web-shell/v1/sessions/query`               | `provider.listSessions`                                                     | 获取活跃 Managed 会话、阶段/生命周期、工作区绑定、内联 `worktree` 摘要与能力集                                                                        |
| `POST /api/agent/web-shell/v1/workspaces/query`             | `provider.workspaceBinding.list`                                            | 获取工作区 `displayName`、`defaultCwdRelative` 与 `canImportLocalDirectory` 能力（翻页折叠；宿主已缓存时优先复用）                                    |
| `POST /api/agent/web-shell/v1/actions/query`                | `provider.actions.listPending(sessionId, { includeChildren: true })`        | 拉取每个活跃会话及其子代理的待审批权限与待回答问题                                                                                                    |
| `POST /api/agent/web-shell/v1/tasks/query`                  | `provider.tasks.list(sessionId, { limit: 50 })`                             | 拉取子任务与后台任务（`child_agent`、`background_shell`、`monitor`、`workflow`、`automation_run`、`channel_delivery`）及服务端权威 `activeChildCount` |
| `POST /api/agent/web-shell/v1/session-activity/query`       | `provider.diagnostics.listActivity(sessionId, { kind: 'tools', limit: 5 })` | 在 `capabilities.diagnostics` 为真且会话运行中时，补充正在执行的工具活动摘要                                                                          |
| `POST /api/agent/web-shell/v1/workspaces/worktrees/query`   | `provider.sessionWorktrees.list(workspaceId)`                               | 按工作区去重查询并补齐会话 worktree 状态                                                                                                              |
| `POST /api/agent/web-shell/v1/workspaces/worktrees/options` | `provider.sessionWorktrees.options({ workspaceId, cwdRelative })`           | 按唯一 `(workspaceId, cwdRelative)` 组合去重获取只读检出分支 `currentBranch`、`baseCommit` 与 `branches` 列表                                         |

## 架构与设计决策

### 1. 统一机群摘要模型与严格 Provider 身份隔离

`managed-fleet-adapter.ts` 将 Managed 会话归一为 `ManagedFleetSessionItem`，将待处理操作归一为 `ManagedFleetPendingItem`：

- 每个 Managed 条目显式携带 `provider: 'managed'`，UI 展示清晰的 `托管` / `Managed` 标识（`data-web-shell-fleet-provider="managed"`）。
- Managed 会话展示其托管工作区名称 `workspaceLabel`（及非 `.` 的 `cwdRelative`），**绝不**伪装成 Local Daemon 的 `cwd`，不进入 Local 工作区筛选器或 Local 批量写操作目标。
- 统一状态推导（`deriveManagedFleetStatus`）：
  1. 存在待审批权限（`kind !== 'question'`）→ `needsApproval`
  2. 存在待回答问题（`kind === 'question'`）→ `askUserQuestion`
  3. `session.phase === 'failed'` 或 `session.recovery?.state === 'operator_required'` → `error`
  4. `isManagedSessionRunning(session.phase)`、`tasks.activeTotal > 0` 或恢复进行中状态（`recovering`、`awaiting_evidence`、`cleanup_pending`）→ `running`
  5. `tasks.failedCount > 0` 或 `session.failure !== undefined` → `error`
  6. `recovery?.nextTurnAllowed === false` → `error`
  7. 其余 → `idle`
- 状态筛选语义与推导出的行状态保持一致：`报错` 与 `运行中` 筛选仅匹配 `item.status`（与 Local Daemon 筛选一致），因此标签页计数与行徽章不会矛盾，`attention` 始终是 `error` 的超集；`空闲` 还要求任务数据已检查且未截断。
- **子代理待办定位路由**：`ManagedSessionsPage` 通过所属父会话上的 `useManagedActions(..., includeChildren: true)` 展示并响应子代理审批/提问，因此每个 `ManagedFleetPendingItem` 同时保留 `actionSessionId` 与 `ownerSessionId`（并标注 `isChildSession`）。点击「前往处理」会直接打开所属父会话 `ownerSessionId`，让用户立即在交互审批卡片中作答。当同一 `actionId` 同时被父会话（`includeChildren`）与列表中子会话上报时，若该子会话在活跃列表中则归属到直接的所属会话 `actionSessionId`，否则归属到父会话，保证行状态、注意力计数与待办队列一致。
- `expiresAt <= now` 的待处理操作在归一化前即被丢弃（复用会话 UI 的过期判定），避免过期审批虚增注意力计数或压制 `idle` 状态。
- 恢复结论随条目携带（`state`、`reasonCode`、`nextTurnAllowed`），UI 使用会话恢复词汇渲染本地化胶囊；`failureMessage` 继续仅表示真实的 `failure`。
- 所有外部/工具来源字符串（`toolName`、`inputPreview`、问题文案、worktree 分支、失败信息）均经 `sanitizeControlChars` 净化后再展示。权限预览摘要只从合法或截断 JSON 中提取可识别字段（`command`、`file_path`、`path`、`url`、`query`、`description`），绝不回显原始信封。

### 2. 有界并发扇出与局部失败降级

面向 50+ 并发会话保持低开销与高可用：

- 活跃会话每页上限 `MAX_MANAGED_FLEET_SESSIONS = 50`；存在 `nextCursor` 时渲染截断提示。
- 待审批/待回答问题为**每个**活跃会话拉取（受 `MANAGED_FLEET_CONCURRENCY = 4` 有界并发约束），确保超出任务上限的被阻塞会话仍能浮现。任务与仅运行中的 `session-activity` 每轮上限 `MAX_ENRICHED_MANAGED_SESSIONS = 24`（优先运行中会话，再按最近更新时间排序）。超出任务上限的会话携带 `tasksUnknown`，不计入 `idle` 筛选，并触发未富化提示（`unenrichedSessionIds`）。
- 任务分页返回 `hasMore`（或 `nextCursor`）时条目携带 `tasks.hasMore`，显示本地化任务截断胶囊，并从 `idle` 筛选中排除，避免后续分页中的活跃或失败任务被误判为空闲。
- `/workspaces/query` 按页折叠（`MAX_WORKSPACE_PAGES = 10`）；工作区集合不完整或被截断时，共享本机工作区匹配按失败关闭处理，并记入 `workspaces` 局部降级提示。`/workspaces/worktrees/options` 按被引用的唯一 `(workspaceId, cwdRelative)` 组合各查一次，`/workspaces/worktrees/query` 仍按唯一工作区去重。前置本地 git 探测仅对 options 存在且 `supported` 的工作区执行。
- 任意可选接口不可用或单条失败（含 `localGit`）会在 `partialWarnings` 记录稳定 token（`workspaces`、`worktrees`、`actions`、`tasks`、`activity`、`localGit`）；UI 将每个 token 映射为本地化标签，而不是回显原始 token。
- 轮询 tick 在刷新进行中时跳过（仅显式刷新会中止在途刷新）。手动「刷新」按钮同时刷新 Local 与 Managed；Local 发起的变更（`reloadData`）保持仅 Local，避免慢速 Managed 刷新阻塞 Local 行操作。加载占位只在首次成功快照前显示。切换到另一个 Managed provider 时会清空上一个 provider 的快照与错误，并在新 provider 首次拉取前重新进入加载态。

### 3. 融合模式下共享本机 Git 工作区的安全只读信号与零轮询 PR 复用

Managed 服务端契约出于安全考虑刻意不回传宿主绝对路径 `localPath`。为避免不安全路径猜测并杜绝**任何**冗余 GitHub API 轮询：

1. **Managed 原生 git 信号（始终可用）**：
   - 会话 worktree（`session.worktree` 或 `/workspaces/worktrees/query` 补齐）提供 `branch`、`baseCommit` 与 `worktreeState`。
   - 未使用独立 worktree 的会话回退使用该会话 `(workspaceId, cwdRelative)` 对应的 `/workspaces/worktrees/options` 返回的 `currentBranch` 与 `baseCommit`。
2. **融合模式共享本机工作区只读核验匹配（失败关闭）**：
   - 仅当 `canImportLocalDirectory === true`、Managed 工作区集合完整，且 Managed 工作区 `displayName` 与受信任 Local Daemon 工作区名称形成严格 1 对 1 唯一匹配时才进入核验。
   - 要求 Managed worktree options 受支持且给出分支，并用本地只读 `workspaceGit({ wait: false })`（纯本地 git，零 GitHub API）交叉核验其分支被 Managed 分支集合佐证（`currentBranch === localGit.branch` 或 `branches.includes(localGit.branch)`）。缺少 options、`supported === false`、本地 git 未解析或工作区翻页被截断均失败关闭。
   - 本地 git 读取失败记入 `localGit` 局部降级提示；Hook 在内部将失败保持为粘性状态，本地状态变化不会反复探测每个 cwd——只有显式刷新或工作区列表变化才重试。探测同时响应刷新的 `AbortSignal`，被取代的刷新会立即取消卡住的探测，而不是等待其自然结束。
   - 核验通过且该 Managed 会话运行在同一检出目录（非独立 session worktree）时，展示只读本地 git 变更计数（`staged + unstaged + untracked + conflicted`）与 `ahead`/`behind` 摘要并归属到共享工作区名称；独立 worktree 会话保留自身分支，绝不误挂主检出的脏状态。
3. **零轮询只读 PR 信号复用**：
   - 绝不对 Managed 行调用 `workspaceGitHubPullRequests`、`workspaceGitHubResolvePullRequest` 或任何 GitHub API。
   - 按每条已加载的 Local Daemon `DaemonSessionPrInfo` 自身的 `headRefName`（缺失时回退到 Local 会话 `gitBranch`）精确匹配 Managed 会话的非默认分支（排除 `main`、`master`、`develop`、`dev`、`trunk`、`HEAD`），按 URL/编号去重，并用既有只读 `SessionPrBadge` 渲染且不传 Managed `sessionId`，避免派生独立的确认状态。

### 4. 最小接线与 UI 契约

- **来源筛选栏（`全部 / 本地 / 托管`）**：仅当传入 `managedAgentProvider` 时渲染，纯 Local Daemon 部署零视觉/行为变化；切换到「托管」时清空 Local 表行勾选，隐藏仅 Local 适用的工作区筛选漏斗与 Local 加载失败提示，并保留 `excludedWorkspaceCwds` 以便切回 `全部` / `本地` 后继续生效。
- **统一状态筛选计数**：顶部状态筛选按钮（`全部`、`需处理`、`运行中`、`空闲` 等）按当前来源筛选范围自动汇总（`全部` 时合并 Local 与 Managed 计数），且 `attention` 包含 `error` 行。Managed 的 `报错` 与 `运行中` 标签页严格跟随推导出的状态（与 Local 一致），标签页计数与行徽章不会矛盾。
- **区块状态**：无会话且加载失败时只渲染错误提示与重试按钮（不再同时显示空态）；加载中、空、无匹配、局部降级、未富化提示与截断提示各自独立呈现。
- **任务抽屉**：展开切换与抽屉由 `tasks.total`（而非 6 条预览切片）驱动；超出预览部分渲染本地化「另有 N 个」行；子代理任务行提供「查看子会话」操作打开子会话；已结束任务不再显示「停止中」；自动化运行与 channel 投递任务保持独立种类胶囊/键，与 `managed.tasks.kind.*` 词汇一致；任务分页存在 `hasMore` 时渲染本地化任务截断胶囊；`paused`/`pausing` 以及未来未知任务状态均使用本地化标签，未知状态回退到通用标签而不是回显原始服务端 token。
- **无障碍与触摸**：托管标签页的注意力数字携带视觉隐藏的本地化标签；待办「前往处理」与行操作按钮的可访问名称包含会话标题并以可见文案为前缀。所有接收 ref 的新封装均使用 `React.forwardRef`；胶囊/提示/空态/spinner/触摸控制样式复用 `SessionOverviewPanel.module.css`；粗指针设备下交互按钮满足 `44px` 最小触摸高度。
- **`App.tsx` 退出 Managed 视图安全**：在 `handleOpenSessionFromOverview` 的已连接快速返回分支前调用 `setManagedHome(false)`，确保从 Managed 视图进入总览后再点击当前已连接的 Local 会话也能正确切回 Local 聊天页。
- **复数与语言目录一致**：所有机群计数文案在 5 套 locale 中本地化；俄语计数使用 `ruPlural` 并与既有 `managed.tasks.kind.*` 词汇一致，阿拉伯语计数使用 `arPlural` 全部六种 CLDR 形式并围绕既有种类标签构造，俄语队列标题明确为审批与提问。

## 验收标准

1. 融合模式（传入 `managedAgentProvider`）下，`SessionOverviewPanel` 渲染 `全部 / 本地 / 托管` 筛选按钮及准确计数，状态筛选栏同步汇总 Local 与 Managed 计数；纯 Local Daemon 模式渲染与交互保持 100% 不变。
2. 存在待审批权限或待回答问题（含子代理触发）的 Managed 会话进入 Managed 待办队列，带清晰 `托管` 标识、净化摘要、过期过滤、重复操作去重及一键「前往处理」跳转到能够展示该提示的会话；超出 24 条任务富化上限的会话仍会浮现所有待处理操作。
3. Managed 机群行展示托管工作区名称（绝不伪装 Local `cwd`）、统一状态（含 `attention` 计入错误、恢复态处理）、worktree/检出分支与状态、按类别汇总的子任务/后台任务计数（含自动化与 channel 投递）、带溢出计数的可展开任务预览、子会话跳转及运行中工具活动摘要；未富化行显示任务未知标记、排除出 `idle` 并触发未富化提示；任务分页存在 `hasMore` 时显示任务截断标记并排除出 `idle`；50 条会话分页上限渲染截断提示。
4. 融合模式下通过核验的已导入本机 git 工作区可展示只读本地 git 状态（同检出，并归属工作区名称）与零 GitHub API 轮询的分支匹配只读 PR 徽章（按每条 PR 的 `headRefName` 匹配），并对重名歧义、分支不匹配、options 不支持、本地 git 不可读或工作区列表截断严格失败关闭；本地 git 失败记入 `localGit`，本地状态变化不会反复探测，直到显式刷新，且显式刷新会通过 `AbortSignal` 立即取消卡住的探测。
5. 轮询在刷新进行中跳过 tick，瞬时错误保留上次快照，已落定空机群不重新闪现加载态；手动刷新同时更新 Local 与 Managed，且 Local 行变更不会被慢速 Managed 刷新阻塞。切换 Managed provider 身份时会先清空上一个 provider 的快照与错误，再加载新 provider。
6. UI 状态、无障碍名称、共享 CSS 复用与触摸尺寸符合上述契约；无会话的加载失败只渲染错误提示与重试按钮。
7. 全部新增与修改的 UI 文案进入 5 套 locale 目录（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`），通过键集一致性、CLDR/ru 复数断言与 `zh-TW` 繁简门禁测试。
8. 改动严守 `ts-file-size-ratchet`，通过 `npm run build && npm run typecheck`、Node 22 定向 vitest 与真实 Chromium Playwright E2E（`@smoke`、零未匹配 Managed API 路径、零 GitHub API 调用），并产出真实前后对比截图。
