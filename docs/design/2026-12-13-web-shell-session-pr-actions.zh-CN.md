# Web Shell 会话 PR 快捷动作（Update Branch 与 Dismiss Requested Changes）

[English](2026-12-13-web-shell-session-pr-actions.md) | [简体中文](2026-12-13-web-shell-session-pr-actions.zh-CN.md)

状态：已实现 — 已合入 #20346（2026-12-15）。

## 问题与现状

Daemon Web Shell 已在会话详情面板（`SessionDetailsContent`，由桌面侧栏悬停 Popover、移动端 `SessionActionSheet`、会话顶栏 `SessionPrHeaderStatus`、分屏 `ChatPane` 与 `SessionOverviewPanel` 共同复用）中直接展示 PR 决策信息，并支持按需单 PR 刷新（`POST /workspaces/:workspace/session/:id/prs/:number/refresh`）及派发 `/autofix-pr`。

但两个高频的 PR 收尾动作目前仍迫使用户——尤其是在访问 GitHub 较慢的手机端——离开 Daemon Web UI 跳回 GitHub 处理：

1. **Update branch**：当 PR 落后于目标分支（`mergeStateStatus: 'behind'`）或需要在跑 CI / 合入前同步基线提交时。
2. **Dismiss requested changes**：当过时或已修复的 `CHANGES_REQUESTED` 评审持续阻塞合入闸门时。

此外，`App.tsx` 中的会话顶栏 `SessionPrHeaderStatus` 目前仅传入了 `onOpen={refreshCurrentSessionStatus}`，尚未向内部 Popover / Sheet 透传单 PR 的 `onRefreshPr`（侧栏、`ChatPane`、`SessionOverviewPanel` 均已接通）。

## 目标

1. 让用户在 `SessionDetailsContent` 的单 PR 操作区中直接执行 **Update branch** 与 **Dismiss requested changes**，桌面 Popover、移动端底部 Sheet、会话顶栏 PR 入口、`ChatPane` 与 `SessionOverviewPanel` 统一生效。
2. 为 `SessionPrHeaderStatus` 补齐 `onRefreshPr` 接线，使会话顶栏 PR 详情同时支持单 PR 刷新与新增 PR 动作。
3. 保持持久化的 PR sidecar（`SessionPrActivity`）、5 分钟后台巡检和 ACP 协议 schema 零变更：Dismiss 入口由既有 `reviewDecision === 'changes_requested'` 驱动，打开弹窗时按需实时拉取当前阻断评审列表。
4. 坚持严格的 Daemon 安全边界：受信任工作区作用域、strict mutation 鉴权、允许的 GitHub host 白名单、仅操作该会话已绑定的 PR、分支更新携带 `expected_head_sha` 乐观并发保护、解除评审使用绑定目标仓与 PR 编号的 REST 路径 `reviewId`。
5. 写操作成功后自动按尽力而为方式触发单 PR 刷新（复用 `sessionPrRefreshBound`）并同步工作区目录，让界面立即反映最新状态。

## 非目标

- 不提供 merge、approve、close、reopen、切换 draft 或发表评论等写操作。
- 不提供 `--rebase` 更新分支模式（GitHub REST `update-branch` 执行服务端 merge commit，不改写远端历史，也不触碰本地 worktree）。
- 不提供一键盲清所有 `CHANGES_REQUESTED` 的单按钮；用户必须看到当前活跃的 `CHANGES_REQUESTED` 列表、明确选择目标评审并确认非空解除理由。
- 不修改持久化的 `SessionPrActivity` / sidecar / watch-store / ACP schema。
- 不支持非 GitHub 平台（GitLab / Aone 链接不显示上述动作）。
- 不支持 Managed Agent / hosted-harness 模式（`session_pr_actions` 从 `hostedPersonaServeFeatures()` 中排除，并在能力对照表记为 `NO_MANAGED_EQUIVALENT`）。

## 方案

### 能力门控

- 在 `SERVE_CAPABILITY_REGISTRY`（`packages/sdk-typescript/src/daemon/capabilities.ts`）、`CONDITIONAL_SERVE_FEATURES`（`packages/cli/src/serve/capabilities.ts`）、`capability-parity.ts`（`NO_MANAGED_EQUIVALENT`）与 `packages/web-shell/client/daemon/chat-capabilities.ts` 中新增 `SESSION_PR_ACTIONS_CAPABILITY = 'session_pr_actions'`。
- 只要 `hostedHarness !== true`，运行时与冷启动 bootstrap 的 `/capabilities` 均广播 `session_pr_actions`。该能力不要求开启 `QWEN_SESSION_PR_REFRESH_MINUTES > 0`；写操作后的单 PR 刷新在 `sessionPrRefreshBound` 可用时自动按尽力而为执行。

### Core 层 GitHub PR 动作工具

新建独立模块 `packages/core/src/utils/github-pr-actions.ts`（避免继续膨胀 `github-prs.ts`），共享目标 PR URL 解析（`parseGitHubPullRequestTarget` 校验 owner/repo/number，并沿用 `gh api --hostname` 与带端口 host 走 `GH_HOST` 的规范）：

1. `updateGitHubPullRequestBranch(url, cwd, options)`：
   - 调用 `gh api --method PUT -H Accept:application/vnd.github+json -H X-GitHub-Api-Version:2022-11-28 repos/{owner}/{repo}/pulls/{number}/update-branch`，传入合法十六进制 SHA（`/^[0-9a-f]{7,64}$/i`）时附带 `-f expected_head_sha=<sha>`。
   - 超时时间：`30_000 ms`。
   - 将失败分类为机器可读原因：`invalid_url`、`invalid_input`（非法 `expected_head_sha`、`reviewId` 或解除理由）、`cli_unavailable`、`merge_conflict`、`head_mismatch`、`forbidden`、`not_found`、`unprocessable`、`rate_limited`、`timed_out`、`failed`。
2. `fetchGitHubPullRequestBlockingReviews(url, cwd, options)`：
   - 执行只读 `gh api graphql` 查询，拉取 `viewer { login }`、`state`、`headRefOid` 与 `latestOpinionatedReviews(last: 50)`（`pageInfo { hasPreviousPage }`、`nodes { fullDatabaseId state submittedAt body author { login } commit { oid } }`）。
   - 仅保留 `state === 'CHANGES_REQUESTED'` 且 `fullDatabaseId` 为合法正整数字符串（`/^[1-9]\d{0,24}$/`）的条目，按 `submittedAt` 倒序排列，并用 `sanitizeBoundedText(body, 280)` 清洗并截断 `bodyExcerpt`。
3. `dismissGitHubPullRequestReview(url, cwd, options)`：
   - 校验 `reviewId`（`/^[1-9]\d{0,24}$/`）与去除首尾空白后的非空 `message`（`1..1000` 字符，拒绝/规范化非法控制字符）。
   - 调用 `gh api --method PUT -H Accept:application/vnd.github+json -H X-GitHub-Api-Version:2022-11-28 repos/{owner}/{repo}/pulls/{number}/reviews/{reviewId}/dismissals -f message=<message> -f event=DISMISS`。
   - 选择 REST 端点而非 GraphQL `dismissPullRequestReview`，使 GitHub 服务端强制校验 `reviewId` 必须隶属于该会话绑定的 `{owner}/{repo}` 与 `{number}`，从协议层杜绝跨 PR node ID 越权。

### Daemon 路由（selected-runtime 作用域）

新建 `packages/cli/src/serve/routes/session-pr-actions-route.ts` 并在 `packages/cli/src/serve/routes/session.ts` 注册：

1. `POST /workspaces/:workspace/session/:id/prs/:number/update-branch`
   - 所有权分类：**selected-runtime**；受 `mutate({ strict: true })` 与 `requireTrustedRuntimeForWorkspaceRoute` 保护。
   - 请求体：`{}` 或 `{ expectedHeadSha?: string }`；拒绝未知字段或非法类型（返回 `400`）。
   - 严格从选定 runtime 中该会话的 PR sidecar 解析绑定（恰好 1 条匹配 `:number`、合法 GitHub URL 且解析出的 PR 编号与 `:number` 一致、`isAllowedPrSelectorHost(..., { allowWorkspaceRemote: false })` 通过、非终态、generation guard 处于开启态）。
   - 使用 `runtime.env.effectiveEnv` 执行 `updateGitHubPullRequestBranch`，随后尽力而为调用 `sessionPrRefreshBound(runtime, sessionId, prNumber)`，返回 `{ updated: true, message, pr?: refreshedPr }`。
2. `GET /workspaces/:workspace/session/:id/prs/:number/blocking-reviews`
   - 所有权分类：**selected-runtime**；受 `requireTrustedRuntimeForWorkspaceRoute` 与 `applyReadHeaders` 保护。
   - 以相同绑定/host/generation/非终态校验解析目标 PR，返回 `200 { state, headSha?, viewerLogin?, reviews, truncated? }`。
3. `POST /workspaces/:workspace/session/:id/prs/:number/reviews/:reviewId/dismiss`
   - 所有权分类：**selected-runtime**；受 `mutate({ strict: true })` 与 `requireTrustedRuntimeForWorkspaceRoute` 保护。
   - 校验 `:reviewId`（`/^[1-9]\d{0,24}$/`）与请求体 `{ message: string }`（trim 后 `1..1000` 字符；拒绝未知字段）。
   - 解析绑定 PR、执行 `dismissGitHubPullRequestReview`，随后尽力而为调用 `sessionPrRefreshBound`，返回 `200 { dismissed: true, reviewId, pr?: refreshedPr }`。

分类后的 GitHub 动作失败响应在返回 JSON 前经共享脱敏函数对工作区路径与可执行文件路径做脱敏处理；未分类的意外异常沿用 Daemon 标准错误信封。

### SDK 接口层

扩展 `packages/sdk-typescript/src/daemon/`：

- `capabilities.ts`、`index.ts`、`src/index.ts`：导出 `SESSION_PR_ACTIONS_CAPABILITY`。
- `types.ts`：新增 `DaemonSessionPrBlockingReview`、`DaemonSessionPrBlockingReviewsResult`、`DaemonSessionPrUpdateBranchOptions`、`DaemonSessionPrUpdateBranchResult`、`DaemonSessionPrDismissReviewOptions`、`DaemonSessionPrDismissReviewResult`。
- `session-pr.ts` 与 `DaemonClient.ts`：在 `WorkspaceDaemonClient` 上新增 `updateSessionPrBranch`、`listSessionPrBlockingReviews`、`dismissSessionPrReview`，并附运行时响应格式守卫。

### Web Shell 界面层

1. **动作工厂**（`packages/web-shell/client/components/sidebar/session-pr-actions.ts`）：
   - 沿用 `session-pr-refresh.ts` 的工作区作用域判定（受信任的 `primary` / `locked` / `restricted` 工作区、非 standalone、已广播 `session_pr_actions`）。
   - 接入 `WebShellSidebar.tsx`、`App.tsx` → `SessionPrHeaderStatus.tsx`（同步补齐 `onRefreshPr`）、`ChatPane.tsx` 与 `SessionOverviewPanel.tsx`。
2. **单 PR 动作控件**（`SessionPrActionControls.tsx`）：
   - 仅在 `prActions` 可用、`!readOnly` 且目标为 open GitHub PR 时渲染在 `SessionDetailsContent` 内的快捷动作行，直接呈现写操作按钮，不再折叠进二级 `···` 溢出菜单。
   - **直出内联按钮**：
     - 所有 open GitHub PR（含 Draft 与非 `behind` 状态）均直接展示 `Update branch`；当 `attention.isBehind && !isMergeReady && !hasConflict` 时以 `secondary` 温和突出；存在合并冲突（`hasConflict`）时渲染为**禁用态**，并配外层 hover `title` 与内联说明（`aria-describedby`），确保桌面与触屏端都清晰传达阻断原因；
     - `attention.reviewDecision === 'changes_requested'` 时内联展示 `Dismiss review…`。
   - **PR 标题行工具图标瘦身**（`SessionDetailsTooltip.tsx`）：桌面悬停浮层（`variant="popover"`）中将 `在右侧栏打开`、外链与 `刷新` 收为紧凑 `icon-xs` 图标组（保留完整 `title` / `aria-label`），将标题行压回单行以抵消下方动作条的纵向占位；移动端抽屉（`variant="sheet"`）保留 `sm` 按钮与 `44 px` 触控热区。
   - **Update branch 确认策略**：当前未获批准时点击直接执行；若 `reviewDecision === 'approved'` 或 `approvedByCount > 0`，先弹出轻量确认 `Dialog` 提示会重跑 CI 并可能使现有批准失效。
   - **结果反馈**：按 PR 独立展示加载、成功与失败状态，成功拿到 `result.pr` 后立即写入 `SessionDetailsContent` 覆盖快照并异步刷新目录。
3. **解除评审确认弹窗**（`DismissPrReviewDialog.tsx`）：
   - 复用共享居中 `Dialog`（`useWebShellPortalRoot()`、移动端键盘安全 `max-h`、`44 px` 触控按钮，并使用 Popover 层级 z-index 确保绘制在详情卡片之上）。
   - 打开时实时请求阻断评审列表，完整覆盖加载态、失败重试态与空列表态。
   - 逐条展示当前 active 的 `CHANGES_REQUESTED` 评审（勾选框、`@author`、时间、当 `commitSha !== headSha` 时的旧提交标记、截断后的 `bodyExcerpt`）。仅当恰好 1 条时自动勾选；多条时要求用户显式勾选。
   - 若服务端返回 `viewerLogin`，明示当前操作的 GitHub 账号身份。
   - 必填解除理由输入框，并附快捷填充短语芯片（`已在最新提交中修复`、`评审意见已过时`、`不再阻断合并`）。
   - 按顺序逐条提交，任意成功即刷新 `SessionDetailsContent`；若部分失败则保持弹窗打开，仅保留失败条目与逐条错误原因。
4. **悬停浮层保活**：
   - 当 Update Branch 确认弹窗、Dismiss Review 弹窗、Merge 弹窗任一打开、`Update branch` 请求进行中或有界 4 秒反馈保活（`FEEDBACK_KEEPALIVE_MS = 4_000`）生效期间（`data-web-shell-session-pr-action-open="true"`），`SessionDetailsTooltip` 抑制 `pointerLeave` 自动关闭，并通过 `MutationObserver` 监听上述属性/子树清除，在弹层或反馈保活结束且指针未重新进入时自动恢复正常关闭延迟，既避免误卸载也不留下常驻卡片。
5. **国际化**：
   - 新增文案全部放在 `packages/web-shell/client/components/sidebar/pr-attention-messages.ts`（EN / ZH / RU）、`packages/web-shell/client/i18n-zh-tw.ts` 与 `packages/web-shell/client/i18n/ar-interactive.ts`，借助既有 `pr-attention-messages.transcript-stub.ts` 保持文档导出运行包体积增量严格为 `0 B`。

## 约束与风险

- **悬停 Popover 卸载竞态**：桌面侧栏悬停卡片会在 `pointerLeave` 时延迟关闭，portaled 子菜单和弹窗必须在打开期间保活父级 Popover，并在关闭后恢复自动收起。
- **移动端布局与触摸热区**：`SessionActionSheet` 内的控件在 `320 px` / `390 px` 宽度下不得横向溢出，并保持可用触摸高度。
- **禁止静默解除**：批量解除可能出现部分成功、部分失败；必须保留未成功项并明确报错，不能静默关闭。
- **pre-listen 打包边界与 TS 行数棘轮**：新增路由和前端组件放入独立模块，使 `routes/session.ts` 和 `SessionDetailsTooltip.tsx` 保持在棘轮与可维护性余量内，核心导入一律走子路径。

## 验证计划与验收标准

1. **Core 单元测试**（`github-pr-actions.test.ts`）：验证共享 URL 解析、无端口 `--hostname`（`www.github.com` 折叠为 `github.com`）与带端口 `GH_HOST` 分发、`expected_head_sha` 传递与拒绝、读写超时预算（`15_000 ms` / `30_000 ms`）、`AbortSignal` 取消、错误分类（`invalid_url`、`invalid_input`、`merge_conflict`、`head_mismatch`、`forbidden`、`not_found`、`unprocessable`、`rate_limited`、`timed_out`、`cli_unavailable`）、GraphQL `latestOpinionatedReviews` 过滤/排序/截断/状态映射/`BigInt` `fullDatabaseId` 校验（含非零退出 GraphQL `errors`）、返回文本长度上限，以及 REST `dismissals` 载荷与校验。
2. **Daemon 路由与能力测试**（`session-pr-actions-route.test.ts`、`session-pr-actions-route-guards.test.ts`、`server.test.ts`）：验证三路由的受信任工作区隔离、untrusted/unknown/draining（含 await 期间 generation 关闭）fail-closed 拒绝、strict mutation 强制、未知字段与非法入参拒绝、`allowWorkspaceRemote: false` host 白名单校验、客户端断开 `AbortSignal` 传播、未绑定/重复/损坏/非 GitHub/终态 PR 拒绝、读与写超时的可重试语义区分、`sessionPrRefreshBoot` 有界等待与写后尽力而为单 PR 刷新、统一路径脱敏，以及 `session_pr_actions` 在 bootstrap 与运行期能力包中的条件广播（排除 `hostedHarness`）。
3. **SDK 测试**（`DaemonClient.session-pr-actions.test.ts`、`daemon-public-surface.test.ts`）：验证请求形状、显式 `60_000 ms` 写操作超时预算、严格 `@qwen-code/sdk-protocol` 运行时响应守卫以及 `SESSION_PR_ACTIONS_CAPABILITY` 导出。
4. **Web Shell 单元与组件测试**（`session-pr-actions.test.ts`、`SessionPrActionControls.test.tsx`、`SessionPrActionOverlays.test.tsx`、`DismissPrReviewDialog.test.tsx`、`SessionActionSheet.test.tsx`、`ChatPane.pr-actions.test.tsx`、`SessionOverviewPanel.pr-actions.test.tsx`、`i18n.test.ts`）：验证能力与作用域门控及 `finally` 目录对账、上下文显示条件、冲突禁用（含确认弹窗开启期间实时到达冲突）、已批准二次确认、溢出菜单交互、多评审勾选与部分失败/空列表截断提示/非 happy 态、Popover 层级 z-index 叠放、悬停 Popover 保活与关闭后自动收起、移动端抽屉转发，以及 `SessionPrHeaderStatus`、`ChatPane`、`SessionOverviewPanel` 的次工作区路由接线。
5. **真实环境探针与视觉验证**：本地通过真实 `dist/cli.js serve` + 隔离 fake `gh` shim + 无头 Chromium 在桌面（`1280×800`）与移动端（`390×844` / `320 px`）视口做端到端验证，实测 z-index 命中（`elementFromPoint`）、线级 `gh` 调用参数及前后对比截图（本 PR 不额外新增自动化 `client/e2e/*.spec.ts` Playwright 用例）。
6. **仓库门禁**：`npm run build`、`npm run typecheck`、`npm run bundle`、Prettier、ESLint/oxlint、TS 文件行数棘轮、diff 级测试体积门与双语设计文档检查全部通过。

## 待决问题

无。
