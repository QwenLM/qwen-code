# Web Shell 站内按需 PR 讨论抽屉（层 3）

[English](2026-12-13-web-shell-pr-discussion-sheet.md) | [简体中文](2026-12-13-web-shell-pr-discussion-sheet.zh-CN.md)

**状态：** 已实现  
**日期：** 2026-12-13

## 1. 背景与目标

操作者在 Daemon Web Shell（尤其是手机端直连 GitHub 较慢的场景）判断 PR 下一步动作时，虽然侧栏、会话头与会话总览已有紧凑状态徽标与关注信号，但看到沙箱验证失败或存在未解决评审线程后，仍需要阅读具体 finding 摘要、未解决行内评审意见以及最近讨论，才能决定合入还是让会话继续修复。

本设计引入**层 3 — 站内按需只读 PR 讨论抽屉**，复用宿主机 `gh` CLI 通道：

1. **零后台轮询开销**：仅在用户主动打开抽屉或点击刷新（`refresh=1`）时按需拉取，路由闭包内提供 30 秒 TTL 缓存与按 `(workspaceId, cwd, prNumber, repo)` 键控的单飞请求合并。
2. **服务端结构化与硬边界裁剪**：单次不分页 GraphQL 查询拉取有界窗口，Core 解析器在硬字符上限内提取验证报告摘要、未解决非 `PENDING` 行内线程和最近顶层评论/评审，避免数百 KB 原始机器人评论撑爆移动端。
3. **三处入口统一接入与纯前端预填**：统一接入侧栏（桌面 `SessionDetailsTooltip` 与移动 `SessionActionSheet`）、会话头（`SessionPrHeaderStatus`）和会话总览（`SessionOverviewPanel`），并在当前可写活跃会话中支持「一键预填到输入框」（纯前端预填，零远端 GitHub 写操作）。

## 2. 并行切片边界与共享契约

为保证与并行推进的兄弟切片完全解耦、零冲突：

- **严禁修改** `.github/workflows/**` 及 workflow 元测试。
- **严禁修改** `SessionPrActivity`、`session-pr-service.ts`、`github-prs.ts`（仅只读复用其已导出辅助函数）、`pr-watch-*`、`session-pr-refresh.ts`、`prAttention.ts` 与 `SessionPrBadge.tsx`。
- 与兄弟切片共享逐字一致的封闭验证枚举：
  - `status`：`'running' | 'passed' | 'passed_with_findings' | 'failed' | 'inconclusive' | 'incomplete'`
  - `reason`：`'merge_ready' | 'findings' | 'blocked' | 'flaky' | 'build_failed' | 'cancelled' | 'timeout' | 'infra_error' | 'skipped' | 'unavailable' | 'inconclusive'`
  - 机器标记（`<!-- qwen-triage:verify -->`、`<!-- qwen-triage:verify-verdict=<status>:<reason> -->`、`<!-- qwen-triage:verify-state=running -->`、`<!-- qwen-triage:verify-head=<sha> -->`）**仅**在评论第 1 行起的连续 HTML 注释头中生效，免疫正文或代码块内的伪造标记；缺少 `verify-verdict` 的旧评论回退解析代码块之外的英文标题行与 `Scripted assertions:` 行。

## 3. Core 层（`packages/core/src/utils/github-pr-discussion.ts`）

### 3.1 单次 GraphQL 查询

复用 `github-prs.ts` 已导出的 `execTrackedGhSubprocess`、`ghEnv`、`resolveGhBinary`、`isSafeGhRepoArg`、`canonicalGhRepoArg`、`ghErrorMessage` 与 `sanitizeBoundedText`。

单次执行 `gh api graphql`（绝不循环分页）：

- PR 元信息：`number`、`title`、`url`、`state`、`headRefOid`、`reviewDecision`
- `comments(last: 20)`：`id`、`url`、`createdAt`、`author { login }`、`body`
- `reviews(last: 20)`：`id`、`url`、`state`、`submittedAt`、`author { login }`、`body`
- `reviewThreads(last: 50)`：`pageInfo { hasPreviousPage }`、`id`、`isResolved`、`isOutdated`、`path`、`line`、`comments(first: 5)`（含 `totalCount` 与 `pullRequestReview { state }`），以及 `lastComments: comments(last: 1)`，使超过 5 条回复的长线程无需额外请求即可获得真实末条回复。

### 3.2 结构化提取与硬边界

- **`verificationReport?`**：取最新一条首部连续注释含 `<!-- qwen-triage:verify -->` 的评论。提取 `status`、可选 `reason`、`headSha`、`matchesHead`（与 PR `headRefOid` 进行不区分大小写、长度 ≥ 7 的前缀/精确比对）、`assertionsSummary`、`targetedGatesSummary`、`flakinessGateSummary`、`summaryMarkdown`（优先提取 `中文摘要` `<details>` 区块，无中文时回退英文摘要段）与 `findingsMarkdown`（代码块之外的 `Findings` 节）。报告合并正文硬上限 **4,000 字符** 并附 `truncated: boolean`。
- **`unresolvedThreads`**：仅保留 `isResolved === false` 且首条评论不属 `PENDING` 评审的线程；按 `critical` 优先、再按未过期与最新活跃时间倒序排列。最多返回 **20** 条，附 `totalUnresolvedThreads` 与 `unresolvedThreadsTruncated`（总数 > 20 或 `reviewThreads.pageInfo.hasPreviousPage` 时为 `true`）。从代码块之外的首部标记提取 `severity?: 'critical' | 'suggestion'`。首条与末条评论单条上限 **1,200 字符** 并各自标记 `truncated`。
- **`recentComments`**：合并顶层评论与非空已提交评审正文（`state !== 'PENDING'`），分类为 `'verify' | 'review' | 'comment'`，按时间倒序最多保留 **10** 条并附 `recentCommentsTruncated`。每条提供单行 `excerpt`（≤ **160 字符**）与有界 `body`（≤ **2,000 字符** + `truncated`）。
- 所有对外 URL 均校验 `http:` / `https:` 协议白名单。

## 4. Daemon 路由、安全门控与能力声明

### 4.1 路由归属与安全守卫

- 路由：`GET /workspaces/:workspace/github/prs/:number/discussion`
- 归属分类：**`selected-runtime`**（严格绑定到 `:workspace` 解析出的受信任 runtime，绝不回退到 primary runtime）。
- 查询参数：可选 `cwd`、`sessionId`、`repo`（`[host/]owner/repo`）与 `refresh`（`1` / `true` 绕过 TTL 缓存）。
- 完整镜像 `GET /workspaces/:workspace/github/prs/:number/files` 的每一道门控：
  1. `resolveWorkspaceRuntimeFromParam`（未知/已移除 → fail-closed 返回 `400 workspace_mismatch` / `404` / `503`）。
  2. `requireTrustedWorkspaceRuntime`（未信任 → 403 `untrusted_workspace`）。
  3. 入口处及每次 `await` 之后均调用 `runtime.generationGuard?.assertOpen()`（draining/stopped 时 fail-closed）。
  4. 正整数 PR 编号校验与 `isSafeGhRepoArg` 校验。
  5. 通过 `resolveSessionManagedGitCwdForRoute` 将 `cwd`/`sessionId` 约束在工作区受管目录内。
  6. `repo` 带 host 时先经 `isAllowedPrSelectorHost(repoHost, cwd, runtime.env.effectiveEnv)` 校验，并在 await 后复查 `generationGuard?.assertOpen()`。
  7. 原始错误仅记入服务端 `debugLogger.debug`；响应错误依次经 `redactKnownValue`、`sanitizeMessage`（同时脱敏 `workspaceCwd` 与 `gitRoot`）、`sweepAbsolutePaths` 及上限截断。
  8. 统一调用 `applyReadHeaders(res)`。

### 4.2 有界 TTL 缓存与单飞合并

- 路由闭包内维护以 `(workspaceId, cwd, prNumber, canonicalRepo)` 为键的 **30 秒 TTL** 缓存（最多 100 条，超限淘汰最旧）与在途 promise 单飞表。
- 仅 `kind: 'ok'` 写入缓存；错误、`not_a_repo` 与 `not_found` 绝不缓存，确保重试立即生效。
- `refresh=1` 绕过 TTL 发起新拉取（配合单调序号避免旧在途响应覆盖较新的刷新结果），成功后回填缓存。

### 4.3 能力位与 OpenAPI 契约

- 能力位：`workspace_github_pr_discussion`（`since: 1`），注册于 `SERVE_CAPABILITY_REGISTRY`、`capability-parity.ts`（`managed: 'none'`）、`server.test.ts` 与 `DAEMON_CHAT_CAPABILITY_MAP`。
- 同步更新 `docs/developers/daemon-rest-api.openapi.json`（只增新路径与讨论 schema，不触碰 `SessionPrActivity`）、`docs/developers/rest-api-integration.md`、`docs/developers/daemon-rest-api-reference.md` 与 `docs/developers/qwen-serve-protocol.md`，由 `rest-integration-docs-contract.test.ts` 和 `rest-integration-docs-contract.discussion.test.ts` 钉死契约。

## 5. TypeScript SDK（`packages/sdk-typescript`）

- 全部线协议类型、查询拼装与严格运行时响应校验守卫均放入新模块 `packages/sdk-typescript/src/daemon/github-pr-discussion.ts`，确保 `DaemonClient.ts` 远低于 TS 行数棘轮上限。
- `DaemonClient.ts` 仅新增约 10 行的薄委托方法 `WorkspaceDaemonClient.getGitHubPullRequestDiscussion(number, options?)`。

## 6. Web Shell UI 与三入口接入

- **`PrDiscussionSheet`**（`packages/web-shell/client/components/pr/`）：
  - 基于共享原语（`Dialog`、`Drawer`、`Tabs`、`Button`、`Badge`、`Skeleton`、`Spinner`）与 `useWebShellPortalRoot()`，保持 scoped CSS 与主题隔离，兼容 React 18/19 ref 语义。
  - 桌面端呈现 keyboard-inset 感知的 `Dialog`；移动端/粗指针设备呈现全高可滚 `Drawer`。
  - 默认分区规则：当前 HEAD 验证失败（`matchesHead && status === 'failed'`）优先「沙箱验证」；否则存在未解决线程优先「未解决评审」；否则当前 HEAD 验证存在非通过状态（`passed_with_findings` / `inconclusive` / `incomplete`）优先「沙箱验证」；否则定位「最近评论」。
  - 复用 Web Shell 既有安全 `<Markdown />` 渲染器（无 `rehype-raw`、安全 URL 转换），所有外链经 `useExternalLinkOpener()` 与 `isExternalOpenUrl()` 校验。
  - 顶栏提供刷新（`refresh: true`）、在 GitHub 打开与关闭按钮；具备清晰的加载态、不可用态、可重试错误态与各分区空态。
  - 「带入会话」（`onPrefillPrompt`）：仅当宿主为当前匹配的活跃可写会话提供回调时显示，将 PR 号、文件行号与摘要预填至输入框，不自动发送。
- **三处入口统一接入**：
  - `SessionDetailsContent` 新增可选 `onInspectPr`，并支持回退读取 `PrDiscussionContext`：仅在 daemon 具备 `workspace_github_pr_discussion`、工作区可信可操作（非 untrusted、非 standalone）且 PR 为可解析 GitHub PR URL 时展示入口按钮。
  - `PrDiscussionProvider` 在 `App.tsx` 单点挂载，将 `App.tsx` 行数增量压到最低，同时无缝覆盖侧栏（桌面 `SessionDetailsTooltip` + 移动 `SessionActionSheet`）、会话头（`SessionPrHeaderStatus`）与会话总览（`SessionOverviewPanel`）。
- **国际化**：使用独立 `prDiscussion.*` 键前缀覆盖 EN / ZH-CN / RU（置于 `pr-discussion-messages.ts` 并配置 Vite transcript stub）、ZH-TW 与 AR，确保 `web-templates` 文档运行时体积零增长。

## 7. 验收标准

1. Core 解析器正确识别连续头部机器标记、免疫正文/代码块伪造、兼容旧评论回退、过滤 `PENDING` 线程，并严格执行全部裁剪上限（4,000 / 1,200 / 2,000 / 160 字符；20 线程 / 10 评论）。
2. Daemon 路由完整执行 `selected-runtime` 隔离、信任校验、前后双置 generation guard、host 白名单、30s TTL 缓存、单飞合并、`refresh=1` 绕过与错误脱敏。
3. SDK 运行时守卫准确接受合法响应并拒绝畸形载荷。
4. Web Shell 仅在满足能力位、工作区可信且 PR URL 可解析时呈现入口，在桌面与移动端正确展示三分区与各状态，并在活跃可写会话中纯前端预填不自动发送。
5. `npm run build`、`npm run typecheck`、定向单测、i18n/边界/OpenAPI 契约测试、lint/format/棘轮门禁、核心变异见证、隔离真实 daemon 往返及桌面/移动 Chromium E2E 全部通过。
