# Web Shell 会话 PR 合并与自动合并动作（Merge & Auto-Merge）

[English](2026-12-15-web-shell-session-pr-merge.md) | [简体中文](2026-12-15-web-shell-session-pr-merge.zh-CN.md)

状态：已实现（2026-12-15）。

## 问题与现状

#20346 已在 Daemon Web Shell 的会话 PR 详情面板（`SessionDetailsContent`，由桌面侧栏悬停 Popover、移动端 `SessionActionSheet`、会话顶栏 `SessionPrHeaderStatus`、分屏 `ChatPane` 与 `SessionOverviewPanel` 复用）中支持 **Update branch** 与 **Dismiss requested changes**。

但到了最后一步合入阶段，用户仍不得不离开 Daemon Web UI 跳回 GitHub（手机端加载 GitHub 网页尤其慢），才能执行 **Merge**（选择 Squash / Merge commit / Rebase）或在 CI 仍在运行/等待审批时开启或取消 **Auto-merge**。

## 目标

1. 让用户在 `SessionDetailsContent` 中直接完成 **Merge**（严格按仓库允许策略筛选 Squash / Merge commit / Rebase）以及 **Enable / Disable Auto-merge**，桌面 Popover、移动端底部 Sheet、顶栏 PR 入口、`ChatPane` 与 `SessionOverviewPanel` 统一生效。
2. 通过独立能力位 `session_pr_merge` 做门控，避免只支持 `session_pr_actions` 的旧版本 Daemon 收到 404 合并请求。
3. 延续并强化 #20346 的 Daemon 安全边界：
   - 受信任工作区作用域（`requireTrustedRuntimeForWorkspaceRoute`）、strict mutation 鉴权（`mutate({ strict: true })`）、GitHub host 白名单（`allowWorkspaceRemote: false`）、会话 sidecar 唯一绑定与 URL 编号一致性校验、generation guard；
   - 立即合并（REST `PUT .../pulls/{number}/merge` 的 `sha`）与开启自动合并（GraphQL `expectedHeadOid`）**强制要求 `expectedHeadSha`**，彻底防止 TOCTOU 误合未审查的新提交；
   - Auto-merge 的 GraphQL `pullRequestId` 一律在服务端由绑定 PR 现场查询解析，绝不接受客户端传入原始 node ID；
   - 任何合并或自动合并写操作前必须经过确认弹窗，明确展示 PR 标题、`head -> base` 分支、当前 head SHA、GitHub 操作身份 `viewerLogin`、实时可合入状态及仓库允许的合并策略。
4. 保持持久化 PR sidecar（`SessionPrActivity`）、5 分钟巡检、ACP schema 与文档导出包体积（`0 B` 增量）不变；写操作成功后按尽力而为通过 `sessionPrRefreshBound` 刷新绑定 PR 并同步工作区目录。

## 非目标

- 不提供管理员强行绕过分支保护（`--admin`）选项。
- 不在合并弹窗内提供删分支开关（沿用仓库自身的自动删分支设置）。
- 不支持非 GitHub 平台（GitLab / Aone 链接不显示合并动作）。
- 不支持 Managed Agent / hosted-harness 模式（`hostedHarness === true` 时隐藏 `session_pr_merge`，能力对照表记为 `NO_MANAGED_EQUIVALENT`）。

## 方案

### 能力门控

- 在 `SERVE_CAPABILITY_REGISTRY`（`packages/sdk-typescript/src/daemon/capabilities.ts`）、`CONDITIONAL_SERVE_FEATURES`（`packages/cli/src/serve/capabilities.ts`）、`capability-parity.ts`（`NO_MANAGED_EQUIVALENT`）、`packages/web-shell/client/daemon/chat-capabilities.ts`、`integration-tests/cli/qwen-serve-routes.test.ts` 与 `docs/developers/qwen-serve-protocol.md` 中新增 `SESSION_PR_MERGE_CAPABILITY = 'session_pr_merge'`。
- 当 `hostedHarness !== true` 时，冷启动 bootstrap 与运行期 `/capabilities` 均广播 `session_pr_merge`。

### Core 层 GitHub PR 合并工具

新建独立模块 `packages/core/src/utils/github-pr-merge.ts`，复用 `github-pr-actions.ts` 导出的 URL 解析、host 分发、工作目录校验与错误分类原语：

1. `fetchGitHubPullRequestMergeInfo(url, cwd, options)`：
   - 执行只读 `gh api graphql` 查询（`15_000 ms` 超时），拉取 `viewer { login }`、仓库合并策略配置（`mergeCommitAllowed`、`squashMergeAllowed`、`rebaseMergeAllowed`、`autoMergeAllowed`）以及 `pullRequest(number)` 的 `state`、`isDraft`、`title`、`headRefOid`、`headRefName`、`baseRefName`、`mergeable`、`mergeStateStatus`、`viewerCanMergeAsAdmin`、`autoMergeRequest { enabledAt mergeMethod enabledBy { login } }`。
   - 返回规范化后的 `allowedMergeMethods`、截断清洗后的 `title`、可合并状态与 `autoMergeRequest`。
2. `mergeGitHubPullRequest(url, cwd, options)`：
   - 强校验 `method`（`'merge' | 'squash' | 'rebase'`）、必填完整长度 `expectedHeadSha`（`/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i`）及可选 `commitTitle`（`1..256` 字符、禁控制字符与换行）/ `commitMessage`（`0..4000` 字符、禁非法控制字符；`method === 'rebase'` 时拒绝提交标题/说明）。
   - 调用 REST `PUT repos/{owner}/{repo}/pulls/{number}/merge`（`30_000 ms` 超时），携带 `-f merge_method=<method>` 与 `-f sha=<expectedHeadSha>`，由 GitHub 协议层保证仓库/PR 路径绑定与 head SHA 乐观并发。
3. `enableGitHubPullRequestAutoMerge(url, cwd, options)`：
   - 校验 `method`、必填完整长度 `expectedHeadSha` 与可选提交标题/说明（`rebase` 时拒绝）。
   - 在服务端查询绑定 PR 的 GraphQL `id`（全部字符串变量统一走 `-f` 避免 `gh -F` 对纯数字/关键字仓库名或 SHA 做类型强转，并将 GraphQL `NOT_FOUND` / `Could not resolve to a Repository|PullRequest` 归类为 `not_found`），同步校验 `state === 'OPEN'`、`!isDraft`、`repository.autoMergeAllowed`、仓库策略允许、实时的 `headRefOid` 存在且与 `expectedHeadSha` 严格全等，随后调用 GraphQL `enablePullRequestAutoMerge(input: { pullRequestId, mergeMethod, expectedHeadOid, commitHeadline?, commitBody? })`（`30_000 ms` 超时），通过 `-f expectedHeadOid=...` 直接透传客户端确认的 SHA。
4. `disableGitHubPullRequestAutoMerge(url, cwd, options)`：
   - 在服务端查询绑定 PR 的 GraphQL `id`，校验 `state === 'OPEN'` 且当前 `autoMergeRequest != null`，随后调用 GraphQL `disablePullRequestAutoMerge(input: { pullRequestId })`（`30_000 ms` 超时）。

### Daemon 路由（selected-runtime 作用域）

新建 `packages/cli/src/serve/routes/session-pr-merge-route.ts` 并在 `packages/cli/src/serve/routes/session.ts` 注册：

1. `GET /workspaces/:workspace/session/:id/prs/:number/merge-info`
   - 所有权分类：**selected-runtime**；受 `requireTrustedRuntimeForWorkspaceRoute` 与 `applyReadHeaders` 保护。
   - 返回 `200 DaemonSessionPrMergeInfo`。
2. `POST /workspaces/:workspace/session/:id/prs/:number/merge`
   - 所有权分类：**selected-runtime**；受 `mutate({ strict: true })` 与 `requireTrustedRuntimeForWorkspaceRoute` 保护。
   - 请求体：`{ method: 'merge' | 'squash' | 'rebase', expectedHeadSha: string, commitTitle?: string, commitMessage?: string }`（拒绝未知字段，返回 `400`）。
   - 执行 `mergeGitHubPullRequest`，尽力而为经 `sessionPrRefreshBound` 刷新快照，返回 `200 { merged: true, method, sha?, message, pr? }`。
3. `POST /workspaces/:workspace/session/:id/prs/:number/auto-merge`
   - 所有权分类：**selected-runtime**；受 `mutate({ strict: true })` 与 `requireTrustedRuntimeForWorkspaceRoute` 保护。
   - 请求体：`{ method: 'merge' | 'squash' | 'rebase', expectedHeadSha: string, commitTitle?: string, commitMessage?: string }`（拒绝未知字段，返回 `400`）。
   - 执行 `enableGitHubPullRequestAutoMerge`，尽力而为经 `sessionPrRefreshBound` 刷新快照，返回 `200 { autoMergeEnabled: true, method, enabledAt?, pr? }`。
4. `POST /workspaces/:workspace/session/:id/prs/:number/auto-merge/disable`
   - 所有权分类：**selected-runtime**；受 `mutate({ strict: true })` 与 `requireTrustedRuntimeForWorkspaceRoute` 保护。
   - 请求体：`{}`（拒绝未知字段，返回 `400`）。
   - 执行 `disableGitHubPullRequestAutoMerge`，尽力而为经 `sessionPrRefreshBound` 刷新快照，返回 `200 { autoMergeDisabled: true, pr? }`。

四条路由统一复用 `session-pr-actions-route.ts` 导出的 `resolveBoundSessionPr`、`createRequestAbortScope` 与带脱敏的 `sendGitHubPrActionError`。

### SDK 与协议层

- `packages/sdk-typescript/src/daemon/capabilities.ts`、`index.ts`、`src/index.ts`：导出 `SESSION_PR_MERGE_CAPABILITY`。
- `packages/sdk-typescript/src/daemon/session-pr-types.ts`：新增合并与自动合并请求/响应类型。
- `packages/sdk-protocol/src/session-pr.ts`（经 `index.ts` 重导出）：新增运行时响应守卫。
- `packages/sdk-typescript/src/daemon/session-pr.ts` 与 `DaemonClient.ts`：新增 `getSessionPrMergeInfo`、`mergeSessionPr`、`enableSessionPrAutoMerge`、`disableSessionPrAutoMerge`，写操作沿用 `60_000 ms` 超时并在 `DaemonClient.ts` 采用 tuple `...args` 透传。

### Web Shell 界面层

1. **动作工厂**（`session-pr-actions.ts`）：
   - 在 `SessionPrActionHandlers` 上新增可选 `merge` 子句柄（`getMergeInfo`、`merge`、`enableAutoMerge`、`disableAutoMerge`），独立按 `session_pr_merge` 能力位门控。
2. **入口呈现**（`SessionPrActionControls.tsx`）：
   - **直出内联按钮（移除溢出菜单）**：当 `prActions.merge` 可用且 PR 为非 Draft 的 open GitHub PR 时，直接在单 PR 快捷动作行展示 `Merge…`（Draft PR 按 GitHub 规则隐藏）。仅在 `attention.isMergeReady && !attention.isDraft && !attention.hasConflict` 时采用 `default` 主按钮强调；在阻塞、检查中、`unstable`、`behind`、无快照或冲突态下采用轻量 `outline` 次要按钮并附 `合并 / 自动合并…` 提示，一步直达 `MergePrDialog` 完成合并或开启/取消 Auto-merge。
3. **合并 / 自动合并确认弹窗**（`MergePrDialog.tsx`）：
   - 复用共享居中 `Dialog`、`useWebShellPortalRoot()`、Popover 层级 z-index（`z-[calc(var(--web-shell-popover-z-index,1000)+1)]`）、移动端 `44 px` 触控高度与悬停保活（`data-web-shell-session-pr-action-open="true"`）。
   - 打开时实时请求 `getMergeInfo(pr)`，完整覆盖加载、失败重试与终态只读视图。
   - 清晰呈现 PR 编号、标题、`head -> base`、短 SHA、`viewerLogin`、实时合并状态，若已开启 Auto-merge 则显示当前策略徽标与 **Disable auto-merge** 按钮。
   - 仅列出 `allowedMergeMethods` 允许的策略（若允许 `squash` 则默认优先选中，否则取首个允许项）；`squash`/`merge` 支持可选自定义提交标题与说明。
   - Draft 或存在冲突时同时禁用 **Merge now** 与 **Enable auto-merge** 并说明原因（无可用策略时禁用 **Merge now**）；被检查或评审阻塞时给出提示并引导使用 **Enable auto-merge**（当 `autoMergeAllowed && !autoMergeRequest && !isDraft && !hasConflict` 时可用）。
   - 写操作成功后立即把返回的 `result.pr` 写入详情覆盖层，并经 `showFeedback` 提供 4 秒有界反馈保活。
4. **国际化**：
   - 所有新增文案落入 `pr-attention-messages.ts`（EN / ZH / RU）、`i18n-zh-tw.ts` 与 `i18n/ar-interactive.ts`，保证文档导出运行包体积增量严格为 `0 B`。

## 约束与风险

- **误合或合并过时提交**：强制确认弹窗展示实时标题/分支/SHA，并强制携带 `expectedHeadSha` 交由 GitHub 校验。
- **GraphQL 自动合并跨 PR node ID 伪造**：服务端现场由唯一绑定的 sidecar PR URL 解析 `pullRequest.id`，不接受客户端传 node ID。
- **TS 文件行数棘轮**：新增逻辑全部拆入独立模块（`github-pr-merge.ts`、`session-pr-merge-route.ts`、`MergePrDialog.tsx`）与既有 `packages/sdk-protocol/src/session-pr.ts`，使 `routes/session.ts`（+7 行）与 `DaemonClient.ts`（+20 行）远低于棘轮阈值。

## 验证计划与验收标准

1. **Core 单元测试**（`github-pr-merge.test.ts`）：覆盖 GraphQL merge-info 解析、`-f` 字符串变量安全（含纯数字仓库名 `2048`）、REST merge 参数与完整 SHA/策略/提交信息校验、rebase 拒绝提交信息、GraphQL 开启/关闭 auto-merge 的服务端 node ID 解析、缺失 `headRefOid` fail-closed、draft/禁用/head 不一致守卫、host 分发、GraphQL `NOT_FOUND` 分类、超时与 `AbortSignal` 取消、错误分类。
2. **Daemon 路由与能力测试**（`session-pr-merge-route.test.ts`、共享 `session-pr-actions-route.test.ts` / `session-pr-actions-route-guards.test.ts`、`server.test.ts`、`qwen-serve-routes.test.ts`）：覆盖受信任工作区隔离、strict mutation 鉴权、未知字段/非法 SHA/短 SHA/非法策略 400、未绑定/URL 编号不匹配/非法 host/终态 PR fail-closed、409 `pr_head_mismatch`、写后刷新、错误脱敏、共享 generation/abort 守卫与 `session_pr_merge` 能力广播（`hosted-harness` 排除）。
3. **SDK 测试**（`DaemonClient.session-pr-merge.test.ts`、`daemon-public-surface.test.ts`）：覆盖请求形状、显式 60s 写操作超时（`timeoutMs: 60_000`）、严格协议守卫与 `SESSION_PR_MERGE_CAPABILITY` 导出。
4. **Web Shell 测试**（`MergePrDialog.test.tsx`、`session-pr-actions.test.ts`、`SessionPrActionControls.test.tsx`、`i18n.test.ts`）：覆盖 `session_pr_merge` 独立能力门控、就绪 PR 内联 `Merge…` 显示、阻塞 PR 溢出菜单入口（及未传 `merge` 句柄时隐藏）、策略筛选、立即合并/开启与取消自动合并交互、Draft 与冲突禁用态、终态后成功反馈保留、Popover 层级 z-index、5 种语言翻译完整性。
5. **真实环境验证**：通过隔离的真实 `dist/cli.js serve` + fake `gh` shim 端到端验证全部 4 条路由，并用真实无头 Chromium Playwright 驱动构建产物走通 Merge、Enable Auto-merge 与 Disable Auto-merge 交互。
6. **仓库门禁**：build、bundle、typecheck、Prettier、ESLint、TS 行数棘轮、diff 级测试体积门与文档导出体积门（`0 B` 增量）全部通过。

## 待决问题

无。
