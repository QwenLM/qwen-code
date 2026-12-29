# Web Shell Worktree 批量治理与 Daemon Status 可控运维台

[English](web-shell-ops-controls-worktree-cleanup.md) | [简体中文](web-shell-ops-controls-worktree-cleanup.zh-CN.md)

- **状态**：已实现（分支 `feat/web-shell-ops-controls-worktree-cleanup` 进行中）
- **日期**：2026-12-14
- **范围**：纯 Web Shell 前端改进（`packages/web-shell/**`、`docs/design/**`），不修改 daemon 后端与 SDK 协议

## 问题背景

在长期高强度并发使用 daemon 的场景下（20+ 工作区、30+ 活跃会话、单仓积累 300+ Git worktree），Web Shell 现有两处运维对话框成为明显瓶颈：

1. **Worktree 清理无法批量化**：`GitWorktreesDialog` 仅支持逐行点垃圾桶删除。面对数百个遗留 worktree 时，操作者既无法快速筛选出安全可清理项（工作区干净、无活跃运行中会话、非主工作树），也无法按有界并发一键清理。
2. **Daemon Status 面板几乎纯只读**：`DaemonStatusDialog` 虽展示了活跃会话、环形缓冲区驱逐、排队 prompt 和频道异常告警（`channel_restore_failed`、`channel_worker_exited`、`channel_worker_partial_connect`），却缺少原地跳转会话、中止失控回合、释放空闲会话内存以及重启故障频道的入口，运维人员不得不跳出面板逐个工作区排查。

## 现状与后端能力边界

所需后端路由与 SDK 方法均已在 `origin/main`（`328f51640fb1bae3c64cc1840aeb6ffabc441c6b`）就绪：

| 操作               | SDK 方法                                                                                                      | 服务端路由                                           | 路由归属                                                                                        |
| ------------------ | ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| 移除 worktree      | `client.workspaceByCwd(cwd).workspaceGitRemoveWorktree(path, { force: false })`                               | `POST /workspaces/:workspace/git/worktrees/remove`   | 工作区作用域（Workspace-scoped）                                                                |
| 中止运行中回合     | `client.cancel(sessionId, undefined, { cancelReason: 'user' })`                                               | `POST /session/:id/cancel`                           | 活跃会话归属路由（`withOwnerMutableSession`）                                                   |
| 释放空闲会话加载态 | `client.closeSession(sessionId)` + `getSessionCatalogStore(client).invalidateWorkspace(session.workspaceCwd)` | `DELETE /session/:id`                                | 活跃会话归属路由（`resolveOwnerSessionRuntime`）；会话目录失效严格限定在 `session.workspaceCwd` |
| 重启频道           | `client.workspaceByCwd(workspaceCwd).restartWorkspaceChannel(name)`                                           | `POST /workspaces/:workspace/channels/:name/restart` | 工作区作用域（严禁回退到 primary）                                                              |
| 查询工作区频道列表 | `client.workspaceByCwd(workspaceCwd).workspaceChannels()`                                                     | `GET /workspaces/:workspace/channels`                | 工作区作用域（状态报文缺频道名时的兜底发现）                                                    |

注：「GitHub API 配额卡」需要新增后端与 SDK 接口，已明确拆出作为后续独立小 PR，不在本切片范围内。

## 目标

1. 为 `GitWorktreesDialog` 增加带实时计数的治理筛选芯片、仅限安全项的多选与有界并发「一键安全清理」向导，且不退化既有单行强制删除确认流程。
2. 将 `DaemonStatusDialog` Diagnostics 活跃会话列表升级为可控行：突出展示高风险信号、提供快捷筛选，支持跳转会话、带二次确认的原地中止回合与释放空闲会话加载态。
3. 为可恢复频道告警（`channel_restore_failed`、`channel_worker_exited`、`channel_worker_partial_connect`）与 `ChannelWorkersCard` 工作区行增加按所属工作区路由的原地重试/重启频道按钮。
4. 新增独立 i18n 模块 `daemon-ops-messages.ts` 及其 `.transcript-stub.ts`，补全全部 5 种语言并避免膨胀只读 transcript 产物。

## 范围与正交约束

- **严禁触碰**：`SessionOverviewPanel.tsx`、`SessionPrHeaderStatus.tsx`、`SplitView.tsx`、`WebShellSidebar.tsx`、`EnvironmentPanel.tsx`、`packages/sdk-typescript/**`、`packages/cli/**`。
- **`App.tsx` 净增行数**：严格 `<= 10` 行（仅向 `DaemonStatusDialog` 传递 `onOpenSession` 与 `currentSessionId` 回调）。
- **不改后台轮询**：保持 `DaemonStatusDialog` 底层状态轮询与过载节流逻辑不动，与 `#19883` 保持正交。
- **UI 规范与样式隔离**：复用 `packages/web-shell/client/components/ui` 共享原语（`Checkbox`、`Button`），保持 React 18/19 `forwardRef` 兼容与 `useWebShellPortalRoot()` 门户隔离，使用语义化 CSS token 并在文件路径上保持 `dir="ltr"`。

## 方案设计

### 1. Worktree 批量治理管家（`components/dialogs/worktree-cleanup/*`）

#### 分类与安全模型（`worktree-cleanup-model.ts`）

基于每条记录的 `DaemonGitWorktree`、已加载的 `DaemonGitWorktreeStatus`、关联的 `DaemonSessionSummary[]` 以及基准时间 `nowMs` 进行分类：

- **7 个治理筛选芯片（附实时计数）**：
  - `all`：仓库全部 worktree
  - `safe`：安全可清理（`!isMain && !isWorkspace && !bare && locked === undefined && !hasRunningSession && (isPrunable || isClean)`）
  - `terminalPr`：已合并/关闭 PR（关联会话至少绑定 1 个 PR，且所有绑定 PR 均处于 `merged` 或 `closed` 终态、不存在 `open` PR）
  - `noSession`：无关联会话（非主工作树且关联会话数为 0）
  - `clean`：工作区干净（状态已就绪、`available === true` 且 `staged + unstaged + untracked + conflicted === 0`）
  - `dirty`：有未提交改动（状态已就绪、`available === true` 且 `staged + unstaged + untracked + conflicted > 0`）
  - `stale7d`：超过 7 天未动（存在关联会话、无运行中会话，且最近一次会话活动时间取 `recencyAt`、`lastUserPromptAt`、`updatedAt`、`createdAt` 最大值距 `nowMs` 至少 7 天）。无关联会话的 worktree 因 Git worktree 接口不含文件修改时间，不猜测其天数（可通过「无关联会话」直接筛选）。
- **纵深安全守卫（默认绝不误删）**：
  - 满足以下任一条件即判定为运行中/活跃会话：`hasActivePrompt`、`pendingPromptCount > 0`、`activeWorkState === 'active'`、`hasRunningBackgroundTasks`、`isWaitingForPermission`、`isWaitingForUserQuestion` 或 `pendingInteractionCount > 0`。
  - 主工作树（`isMain`）、当前打开的工作区（`isWorkspace`）、bare 仓库（`bare`）、已锁定工作树（`locked !== undefined`）、有未提交改动（`dirty`）、绑定运行中会话，以及 Git 状态尚在加载或不可用的条目，**一律不归入 `safe`**，且**禁止**被批量勾选。
  - 即使调用方以编程方式传入非安全项，`runBatchWorktreeCleanup` 仍会在执行前重新校验 `isSafeToClean`，将其记为 `skipped` 并附原因，绝不调用 `workspaceGitRemoveWorktree`。

#### 有界并发执行器（`worktree-cleanup-runner.ts`）与向导（`WorktreeCleanupWizard.tsx`）

- 在 `GitWorktreesDialog` 内部渲染三段式内联向导面板（`preview` → `running` → `summary`），避免在 `DialogShell` 内嵌套多层弹窗：
  1. **预览阶段（`preview`）**：展示待清理清单与总数，支持逐项取消勾选，同时显示自动跳过的受保护条目统计，并明确说明使用 `force: false` 安全删除。预览进行期间，底层行复选框与顶部批量清理入口均锁定，确保预览清单是本次批次的唯一目标来源。
  2. **执行阶段（`running`）**：以有界并发（默认 `4` 路）调用 `workspaceGitRemoveWorktree(path, { force: false })`，实时更新进度条与计数，提供「停止剩余任务」中止按钮（在途请求平稳收敛，未启动项计入跳过）。
  3. **结果汇总阶段（`summary`）**：汇总「已移除 / 已跳过 / 被拒或失败」数量，逐条展示被拒/失败项的路径与原因（保留 `worktree_dirty`、`worktree_in_use`、`worktree_locked`、`worktree_nested_repository` 等结构化拒绝码及 `directoryRemains` 提示），完成后自动刷新列表。
- 保留既有单行垃圾桶按钮与被拒后的二次强制删除确认（`Remove anyway`），对可覆盖的拒绝行为零退化。`worktree_in_use` 拒绝是硬阻断：就地说清计数与警告，只提供取消——不提供覆盖——因为路由在任何 force 级别都拒绝它。

### 2. Daemon Status 可控运维台（`components/dialogs/daemon-ops/*`）

#### Diagnostics 活跃会话可控行（`daemon-ops-model.ts`、`DiagnosticsSessionControls.tsx`）

- **列表内快捷筛选芯片与计数**：`all`（全部）、`running`（运行中：`hasActivePrompt || pendingPromptCount > 0`）、`evicted`（有驱逐：`(eventRingEvictedEvents ?? 0) > 0`）、`releasable`（空闲可释放：`!running && sessionId !== currentSessionId`）。
- **高风险信号突出标记**：
  - 事件环形缓冲区发生驱逐（`eventRingEvictedEvents > 0`，错误色调徽标）
  - 排队 prompt 积压（`pendingPromptCount >= 2`，告警色调徽标）
  - 长期占用加载态（空闲且距 `lastSeenAt ?? createdAt` ≥ 2 小时，或运行中且距 `createdAt` ≥ 6 小时，告警色调徽标）
  - 存在待审批权限请求（`pendingPermissionCount > 0`，告警色调徽标）
- **原地控制动作**：
  - **跳转会话**：`App.tsx` 传入 `onOpenSession` 时，点击会话名称或「打开」按钮调用 `onOpenSession(session.sessionId, session.workspaceCwd)`，显式携带所属 `session.workspaceCwd`。
  - **中止回合**（运行中会话）：点击后行内二次确认 → 调用 `client.cancel(session.sessionId, undefined, { cancelReason: 'user' })`，呈现忙碌态与结果反馈并刷新 Diagnostics。若确认前会话已停止运行，已展开的确认条自动撤除，之后不会重新出现。
  - **释放加载态**（空闲会话）：对当前标签页正在查看的会话（`currentSessionId`）加保护禁用；其余空闲会话点击后行内二次确认 → 再次校验非运行态后调用 `client.closeSession(session.sessionId)`，严格按 `session.workspaceCwd` 调用 `getSessionCatalogStore(client).invalidateWorkspace(session.workspaceCwd)`（绝不误刷 primary），展示反馈并刷新 Diagnostics。若确认前会话重新变为活跃，已展开的确认条自动撤除而不是在重新空闲后复活。

#### 异常告警与频道工作进程原地恢复（`daemon-ops-model.ts`、`daemon-ops-actions.ts`、`ChannelRecoveryAction.tsx`）

- **覆盖的可恢复告警码**：`channel_restore_failed`、`channel_worker_exited`、`channel_worker_partial_connect`。
- **严格工作区路由解析**：
  - `ChannelWorkersCard` 中每条 `DaemonChannelWorkerGroupSnapshot` 直接携带所属 `workspaceCwd`。
  - `IssuesCard` 通过 `resolveRecoverableChannelIssue` 匹配 `report.runtime.channelWorkers`、`report.workspaces` 以及告警文案中的 `for workspace <cwd>`（按最长前缀优先匹配）。在多工作区报文（存在 `report.runtime.channelWorkers`）中，若无法解析出所属 `workspaceCwd`，返回 `null` 不展示恢复按钮，**绝不回退到 primary 工作区**；单工作区报文（无 `channelWorkers`）则显式使用 `report.daemon.workspaceCwd`。
- **目标频道确定策略**：
  - 部分连接失败时优先重启缺失/失败频道（`startupFailures` ∪ `requestedChannels \ channels`）；worker 退出/失败时重启全部去重后的 `requestedChannels`/`channels`/`startupFailures`。保留的启动选择哨兵 `all` 绝不作为频道实例名参与重启。
  - 若状态报文未列出频道名（如被截断的 `channel_restore_failed`），先通过 `client.workspaceByCwd(workspaceCwd).workspaceChannels()` 返回的 `instances` 映射发现该工作区已配置频道（优先 `startsWithServe === true`）后再逐个调用 `restartWorkspaceChannel(name)`。解析恢复失败文案时只在顶层分号处切分，避免适配器错误括号内的分号产生幽灵频道名。
- 执行时展示单目标忙碌态，完成后展示行内成功/部分失败/失败反馈，并触发状态刷新而不改动后台轮询定时器。在途重启结果与发起请求绑定，若解析前目标工作区（`baseUrl`）切换则丢弃旧结果。

### 3. 独立 i18n 模块（`daemon-ops-messages.ts`）

- 新增 `packages/web-shell/client/components/dialogs/daemon-ops-messages.ts`，完整覆盖全部 5 套语言（`EN`、`ZH`、`ZH_TW`、`RU`、`AR`），配合 `arPlural`/`ruPlural` 处理复数规则并确保 `zh-TW` 无简体字混入。
- 配套空桩 `daemon-ops-messages.transcript-stub.ts`，并在 `packages/web-shell/vite.lib.config.ts` 的 `TRANSCRIPT_STUBS` 中登记映射，确保只读导出 transcript HTML 体积零增长。

## 设计决策与权衡

- **采用内联向导而非嵌套弹窗**：`GitWorktreesDialog` 本身位于 `DialogShell` 内，采用内联预览/进度/汇总面板可避免桌面与移动端多层 Radix 焦点陷阱和 portal 层叠冲突。
- **保守的 7 天未动判定**：因 `DaemonGitWorktree` 不含文件系统 `mtime`，`stale7d` 仅依据关联会话活动时间戳计算，无关联会话的 worktree 不做猜测，可通过「无关联会话」芯片直接识别。
- **活跃会话归属释放 + 精确工作区目录失效**：后端 `DELETE /session/:id` 与 `POST /session/:id/cancel` 均按 session 归属运行时路由，直接调用 `client.closeSession` 避免耦合当前标签页的 `sessionRef`，同时通过 `invalidateWorkspace(session.workspaceCwd)` 精确刷新对应工作区的会话列表缓存。
- **兼容既有测试英文文案断言**：既有 `GitWorktreesDialog.test.tsx` 在全部 dirty 场景下断言页面不包含小写 `clean`。英文界面采用 `Safe to remove`、`Remove safe` 与首字母大写的 `Clean`，既与对话框既有的 `Remove` 动词体系一致，又避免破坏既有回归断言。

## 约束与风险

- **既有局部 mock 兼容**：`DaemonStatusDialog.test.tsx` 对 `useWorkspace()` 的 mock 不含 `client`。新增操作在启用与执行前检查 `client` 方法存在性，确保既有套件零破坏。
- **Worktree 关联会话分页上限**：`GitWorktreesDialog` 通过 `listWorkspaceSessions` 拉取前 `SESSION_PAGE_SIZE = 100` 条会话。超过 100 条活跃/近期会话的仓库可能无法在前端全量关联，但批量清理始终传 `force: false`，由服务端 `worktree_in_use` 拒绝兜底，不会误删运行中的 worktree。
- **测试文件体积门禁**：所有新增单测与 DOM 测试均按主题拆分至独立文件（单文件均低于 1,000 行），不膨胀 `i18n.test.ts`、`DaemonStatusDialog.test.tsx` 与 `GitWorktreesDialog.test.tsx`。

## 验证计划与验收标准

1. **纯逻辑与契约单测**：
   - `worktree-cleanup-model.test.ts`：覆盖全部 7 个筛选芯片与计数、PR 终态（`merged`/`closed`/`open`）、7 天未动、运行中/等待审批/排队会话守卫、dirty/主工作树/当前工作区/locked/未知状态排除。
   - `worktree-cleanup-runner.test.ts`：验证并发上限（`<= 4`）、纵深安全跳过非安全项、`force: false` 强制传参、部分拒绝汇总、`directoryRemains` 提示与中止剩余任务。
   - `daemon-ops-model.test.ts`：验证会话风险分类、筛选计数、多工作区频道告警严格工作区解析（绝不回退 primary）。
   - `daemon-ops-actions.test.ts`：验证跨工作区 cancel、空闲释放与按 `session.workspaceCwd` 失效目录缓存、运行中会话拒绝释放、频道按 `workspaceByCwd` 路由重启与发现兜底及部分失败汇总。
   - `daemon-ops-messages.test.ts`：验证 5 套 locale 键集逐一对齐、非英语翻译、繁体无简体字、CLDR 复数规则、stub 导出对齐与 `vite.lib.config.ts` `TRANSCRIPT_STUBS` 登记。
2. **组件 DOM 集成测试**：
   - `GitWorktreesDialog.batch.test.tsx`：验证筛选芯片与计数、默认仅选中安全项（跳过 dirty/主工作树/运行中会话）、预览取消勾选、进度与部分拒绝汇总、完成后刷新列表、既有单行强制删除不退化以及 `zh-CN` 非英语渲染。
   - `DaemonStatusDialog.ops.test.tsx`：验证 Diagnostics 筛选与高风险徽标、跳转会话携带 `(sessionId, workspaceCwd)`、行内确认中止与释放、当前会话保护、`channel_restore_failed` / `channel_worker_exited` / `channel_worker_partial_connect` 与 `ChannelWorkersCard` 原地重启成功/失败态以及 `zh-CN` 非英语渲染。
3. **仓库门禁与真实浏览器验证**：
   - `npm run build && npm run typecheck`
   - `packages/web-shell` 定向 vitest（含新增用例与既有 `GitWorktreesDialog.test.tsx`、`DaemonStatusDialog.test.tsx`、`i18n.test.ts`、`build-artifact.test.ts`、`rtl-code-direction.css.test.ts`）
   - ESLint 与 `scripts/tests/ts-file-size-ratchet.test.js`
   - 真实浏览器截取前后对比配图（Worktree 批量治理向导与 Daemon Status Diagnostics 控制/频道恢复）。
