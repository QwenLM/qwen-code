# Web Shell 维护者 PR 决策台（S1–S4）

[English](2026-12-17-web-shell-maintainer-pr-decision.md) | [简体中文](2026-12-17-web-shell-maintainer-pr-decision.zh-CN.md)

**状态：** 已在上游 PR #21073 完成 S1–S4 实现；S5–S7 作为后续切片规划。

**日期：** 2026-12-17

## 问题背景

拥有 GitHub `write`、`maintain` 或 `admin` 权限的项目维护者，常通过 Web Shell（含手机端，移动网络下访问 GitHub 网页较慢）审阅和合入仓库 PR。此前 `qwen-code` 的 PR 能力被割裂在两套均不完整的界面里：

1. **会话级 PR 视图**（`SessionPrHeaderStatus`、`SessionDetailsTooltip`、`SessionPrActionControls`）展示了可合入性、CI 检查、阻塞评审及 `merge` / `auto-merge` / `update-branch` / `dismiss` 动作，但**强依赖 PR 绑定到本地会话**（`POST /workspaces/:ws/session/:id/prs/:number/...`），无法直接处置任意社区 PR。
2. **工作区级 PR 视图**（`GitHubPrsDialog` / `GitHubPrDetailView`）可浏览全仓 PR 和改动文件清单，但缺少当前账号仓库权限、逐项 CI 检查明细、阻塞评审、PR 描述与评论、通用自动化验证报告（例如外部验证/评审机器人针对当前提交给出的 `merge-ready` 或 `blocked` 结论）以及任何原地维护者写动作。

因此，维护者在审阅、重跑 CI 或做合入判断时仍频繁被迫跳回 GitHub。

## 目标与非目标

### 目标

- **S1 — 工作区 PR 决策读模型与权限感知**：提供单次有界 GraphQL 读接口（`GET /workspaces/:workspace/github/prs/:number/decision`），返回仓库权限、合入策略与门禁、去重后的逐项 CI 检查（含可重跑的 GitHub Actions `runId`/`jobId`）、审批人、阻塞评审、未解决线程计数、标签、PR 描述摘要与近期评论。
- **S2 — 脱离会话绑定的维护者写动作**：提供工作区级 PR 写路由（`review`、`state`、`labels`、`rerun-failed-checks`，以及脱离会话绑定的 `merge-info`、`merge`、`auto-merge`、`auto-merge/disable`、`update-branch`、`blocking-reviews`、`reviews/:reviewId/dismiss`），强制 `expectedHeadSha` 防 TOCTOU 并联动清缓存。
- **S3 — 通用 PR 自动化验证报告提取**：提供 100% 通用（零单仓硬编码）的 `PrAutomationReport` 模型与规则引擎，默认支持标准 GitHub Check Run `title`/`summary` 输出，并支持声明式 bot 评论规则（按 `updatedAt` 兼容原地编辑的 bot 评论，按 head SHA 判定报告是否过期）。
- **S4 — Web Shell 自足维护者 PR 决策台**：在 `GitHubPrDetailView` 内接入 `PrDecisionConsole` 与 `SubmitPrReviewDialog`，**零复制复用**既有 `MergePrDialog` 与 `DismissPrReviewDialog`，完整覆盖五语文案（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）与移动端 ≥44px 触控目标。

### 非目标

- **不提供批量 Approve 或批量盲合**：高风险不可逆写动作必须逐条核对所审 `headSha` 后单独确认。
- **不在 Web Shell 重做完整 GitHub 逐行 Diff 评论编辑器**。
- **不在会话顶部 header 塞全局跨 PR 管理入口**：全仓 PR 队列入口保持在工作区 `GitDialog` 内。
- **不将单仓库专属验证标记硬编码进产品代码**：项目级 bot 标记严格落在声明式规则（`.qwen/pr-automation-reports.json` 或配置）中。
- **不在 Managed Agent Server 侧提供等价路由**：`workspace_github_pr_decision` 与 `workspace_github_pr_actions` 为 daemon 专属能力，与 `workspace_github_prs`、`workspace_github_pr_files` 一致。

## 架构与核心设计决策

### 1. 能力声明与路由归属

- 在 `SERVE_CAPABILITY_REGISTRY`（`packages/sdk-typescript/src/daemon/capabilities.ts`）、`capability-parity.ts`（`NO_MANAGED_EQUIVALENT`）与 `chat-capabilities.ts` 同步登记两项新能力：
  - `workspace_github_pr_decision`
  - `workspace_github_pr_actions`
- 所有新路由均严格归属 **selected-runtime**（`resolveWorkspaceRuntimeFromParam` + `requireTrustedWorkspaceRuntime` + `generationGuard?.assertOpen()`）。未知、未信任、歧义或排空中的运行时一律 fail-closed，绝不回退到 primary runtime。
- 全部写路由使用 `deps.mutate({ strict: true })`，拒绝未知 JSON 字段，对 `repo` 选择器做 `isAllowedPrSelectorHost` 白名单校验，并在返回错误前脱敏本机路径。
- 路由装配收口在 `packages/cli/src/serve/routes/workspace-github-pr-bundle.ts`，挂在 `server.ts` 既有的 `/workspaces/:workspace/github/...` 懒加载分支下，保持 `server.ts` 不触发文件体积棘轮。

### 2. S1 — 单次查询决策快照（`github-pr-decision.ts`）

- 单次有界 GraphQL 查询同时拉取仓库权限（`viewerPermission`）、合并方式策略（`mergeCommitAllowed`、`squashMergeAllowed`、`rebaseMergeAllowed`、`autoMergeAllowed`）、PR 元信息、最新提交 `statusCheckRollup.contexts(first: 100)`、`latestOpinionatedReviews(last: 50)`、`reviewThreads(last: 100)`、`comments(last: 10)` 与 `reviews(last: 10)`。
- 检查去重与 `github-prs.ts` 保持同一口径（忽略 `CANCELLED`/`STALE`；仅 `SKIPPED` 视为通过；`FAILURE`/`TIMED_OUT`/`ACTION_REQUIRED`/`STARTUP_FAILURE` 视为失败），并安全提取同仓 Actions `runId`/`jobId`。
- 经 `createWorkspacePrDecisionCache()` 缓存（30s TTL、64 条 LRU、并发单飞、最后订阅者断开时中止底层 `gh` 子进程、暴露 `invalidate(workspaceCwd, prNumber?)`）。

### 3. S2 — 维护者写原语与安全护栏（`github-pr-maintainer-actions.ts`）

- **`submitGitHubPullRequestReview`**：强制校验 40/64 位 `expectedHeadSha`，写前核对远端 `headRefOid`（不一致返回 `head_mismatch`），向 GitHub 传 `commit_id`；`REQUEST_CHANGES` 与 `COMMENT` 强制非空正文（≤8000 字符、拒绝非法控制字符）。
- **`changeGitHubPullRequestState`**：`close`/`reopen` 走 REST `PATCH`；`ready`/`draft` 走 GraphQL `markPullRequestReadyForReview` / `convertPullRequestToDraft`。
- **`updateGitHubPullRequestLabels`**：添加标签前先校验仓库已有标签（大小写不敏感匹配规范大小写，绝不静默创建新标签）；移除不存在标签的 404 按幂等成功处理；单次上限 20 个。
- **`rerunGitHubPullRequestFailedChecks`**：校验当前 `headRefOid === expectedHeadSha`，去重筛选失败的 Actions workflow run（单次上限 10 个），逐一调用 `rerun-failed-jobs`。
- **`onPrMutated` 三缓存联动失效**：任一写操作成功后，同时驱逐工作区 PR 决策缓存、自动化报告缓存与 PR 列表缓存。

### 4. S3 — 通用自动化验证报告（`github-pr-automation-reports.ts`）

- GraphQL 查询使用 GitHub GraphQL API v4 真实的 `CheckRun` 平铺字段 `title` 与 `summary` 以及 `comments(last: 100)`。
- 零配置开箱支持带非空 `title`/`summary` 的标准 Check Run。
- 声明式规则（`PrAutomationReportRule`，可选从 `<workspaceCwd>/.qwen/pr-automation-reports.json` 加载，≤64 KiB 且仅允许普通文件）对正则语法以及嵌套量词、重复歧义交替、相邻可变数量词、反向引用（`\1`/`\k<name>`）与无锚定的无界量词等 ReDoS 模式做 fail-closed 校验；带字面量前缀或有锚点的合法规则（`Verdict:\s*([a-z-]+)`、`Summary:\s*(.+)`、`^\d+\.\d+\.\d+$`）保持接受，位于末尾且其后无失败后缀的歧义分组也予放行。
- 兼容原地编辑占位评论的机器人：按 `updatedAt ?? createdAt` 取最新匹配，不只看 comment ID。
- 过期判定（`isStale`）：当报告 `headSha` 与 PR `currentHeadSha` 均存在且大小写不敏感前缀不匹配时置为 `true`，此时 `status` 为 `'stale'` 且保留原 `rawStatus` 与 `verdict`。
- `GET .../decision` 中的报告拉取保持 fail-open（失败仅回传 `automationReportsError`，不阻塞核心决策数据），按 `(gitRoot, decision.url, decision.headSha)` 缓存 30s，遇 `?refresh=1` 或写操作立即驱逐。

### 5. S4 — Web Shell UI 与零复制复用

- `PrDecisionConsole` 仅在 daemon 声明 `workspace_github_pr_decision` 时挂载于 `GitHubPrDetailView`（对旧版本 daemon 零影响）。
- 通过 `onDecisionLoaded` 把最新 `state`、`reviewDecision`、`checks` 同步回 `GitHubPrDetailView` 顶栏徽章，并通过 `onDecisionMutated` 触发 PR 列表刷新。
- 直接复用 `MergePrDialog` 与 `DismissPrReviewDialog`：将决策快照映射为最小公共 PR 属性（`number`、`url`、`state`），并接入工作区级 SDK 客户端（`packages/sdk-typescript/src/daemon/workspace-pr-decision.ts`）。
- `SubmitPrReviewDialog` 锁定并醒目展示短 `headSha`，在 `REQUEST_CHANGES`/`COMMENT` 下强制意见非空，复用共享 Radix `Dialog`（自动走 `useWebShellPortalRoot()`）。
- `Close PR` 采用两步原地确认防误触；Draft PR 隐藏「合并」按钮优先展示「标为就绪」。
- 文案放进组件专属 `workspace-prs-s4-messages.ts`（覆盖全部五语），配同名 `transcript-stub.ts` 并登记进 `vite.lib.config.ts`，保持 transcript 与 managed-host 产物精简且零 daemon 依赖。

## 约束与风险

- **文件体积棘轮**：超大文件（`github-prs.ts`、`DaemonClient.ts`、`server.ts`、`types.ts`）通过新建兄弟模块保持零改动或极低净增。
- **GitHub API 配额**：决策读面与自动化报告各走单次 GraphQL 查询，配 30s 有界缓存与并发单飞。
- **Managed-host 隔离**：所有新组件仅由 `GitDialog`（`App.tsx`）可达，不被 `packages/web-shell/client/components/managed/*` 引用。

## 验证计划与验收标准

1. **构建与类型检查**：`core`、`sdk-typescript`、`web-shell`、`cli` 全量构建与 `typecheck` 通过；`packages/web-shell/scripts/verify-publish-artifacts.mjs` 与 `scripts/ts-file-size-ratchet.mjs` 通过。
2. **单元与契约测试**：
   - Core：`github-pr-decision.test.ts`、`github-pr-maintainer-actions.test.ts`、`github-pr-automation-reports.test.ts`（含 GraphQL schema 回归断言，确保 `CheckRun` 使用平铺 `title`/`summary`）。
   - SDK：`workspace-pr-decision-types.test.ts`、`workspace-pr-actions-types.test.ts`、`pr-automation-report-types.test.ts`、`workspace-pr-decision.test.ts`、`daemon-public-surface.test.ts`。
   - CLI：`workspace-github-pr-decision.test.ts`、`workspace-github-pr-actions.test.ts`、`workspace-github-prs.test.ts`、`capability-parity.test.ts`、`lazy-route-wiring.test.ts`。
   - Web Shell：`workspace-prs-s4-messages.test.ts`、`PrDecisionConsole.test.tsx`、`SubmitPrReviewDialog.test.tsx`、`GitHubPrDetailView.test.tsx`、`GitHubPrsDialog.test.tsx`、`chat-capabilities.test.ts`、`i18n.test.ts`。
3. **隔离打包 Daemon + 真实 Chromium 全栈端到端验证**：
   - 使用隔离 `HOME` 启动打包 `node dist/cli.js serve`、前置假 `gh` shim 与 `.qwen/pr-automation-reports.json` 规则。
   - 验证 `/capabilities` 声明两项能力；Web Shell 渲染权限/合入状态/过期自动化验证报告及原地展开全文；交互执行提交 Review（携带 `expectedHeadSha`）、重跑失败 CI、两步确认 Close PR 并同步顶栏状态；桌面（`1280×812`）与手机（`375×812`）均零横向溢出且触控目标 ≥44px。

## 后续切片（不在本次范围内）

- **S5**：升级 PR 列表（`GitHubPrsDialog` / `GitHubPrsFilterBar`）新增维护者分诊桶（可合入 / 待审阅 / 冲突落后 / 外部 Fork）、紧凑列表元信息及宽屏双栏。
- **S6**：将 S3 通用自动化验证报告接入会话内 PR 头部/抽屉（`SessionPrHeaderStatus` / `SessionDetailsTooltip`），并增加直达决策台入口。
- **S7**：决策台内队列上一条/下一条连续流转，以及仅限低风险动作的安全批处理（`Update Branch`、`Rerun Failed CI`、`Labels`）。
