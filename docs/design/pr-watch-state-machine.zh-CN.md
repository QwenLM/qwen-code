# Daemon PR Watch 状态机、检查分类与批量指纹探测（切片 1–3）

[English](pr-watch-state-machine.md) | [简体中文](pr-watch-state-machine.zh-CN.md)

- **状态**：已实施（切片 1–3，PR #20947）
- **日期**：2026-12-16
- **范围**：daemon 原生 PR watch 状态机演进的切片 1–3（`packages/core/src/utils/github-prs.ts`、`packages/settings/src/config/serve-settings.ts`、`packages/cli/src/serve/server/pr-watch-*.ts`、`packages/cli/src/serve/server/autofix-central-driver.ts`）。

## 1. 问题背景

当 daemon 在共享 `gh` 身份下同时看守大量 PR 时，现有观察管线（`pr-watch-observation.ts`、`pr-watch-store.ts`、`github-prs.ts`、`autofix-central-driver.ts`）存在三类高影响问题：

1. **假失败唤醒与关键信号缺失**：
   - `packages/core/src/utils/github-prs.ts` 把 `ACTION_REQUIRED` 检查归类为 `failing`，导致 workflow 仅在等待维护者审批时反复把会话叫醒去“修 CI”。
   - 必过（required）检查与参考（advisory）检查混在一起；缺少 `checks_passed`、`owedChecks`、`checks_awaiting_approval`、15 分钟 `no_checks` 超时以及 `merge_queue_removed` 感知。
   - 跨仓库 fork PR 等待审批的 workflow run、以及刚入队尚未起 job 的 workflow run 在 GraphQL `statusCheckRollup` 中往往缺席。
2. **缺少纯状态机边界**：
   - 转移逻辑直接耦合在 `detectPrTransitions` 中，缺少独立的纯评估器来承载两阶段静默基线、审批挂起、required/advisory 门控、冲突边沿、merge queue 去重以及 `endedWatch` 基线继承。
3. **安静 PR 持续消耗 GraphQL 配额**：
   - 每次观察周期都对窗口内 PR 拉取完整 view（`GITHUB_PR_VIEW_BATCH_SIZE = 20`）与评论活动（`GITHUB_PR_COMMENT_ACTIVITY_BATCH_SIZE = 15`），即便 PR 没有任何变化。

## 2. 目标与非目标

### 目标（切片 1–3）

- **切片 1（纯状态机与持久化状态）**：
  - 新增 `packages/cli/src/serve/server/pr-watch-evaluator.ts`，提供零 I/O 纯函数 `evaluatePrWatch`：两阶段静默基线（`awaitingBaseline: 'all' | 'checks'`）、`checksPendingAtStart` 支持、required 与 advisory 分档 + `owedChecks`、审批挂起（`awaitingApproval` / `approvalAnnounced`）与 `placeholder` 未读防护、15 分钟 `no-checks` 超时（`PR_WATCH_NO_CHECKS_MS`）、冲突边沿检测、merge queue 踢出去重以及 `endedWatch` 基线继承（`createPrWatchEvalState`）。
  - 在 `pr-watch-store.ts` 中持久化可选字段 `evalState`、`endedWatch`、`watchFingerprint`、`awaitingApprovalChecks`，做严格校验并对既有 watch JSON 完全向后兼容。
- **切片 2（检查语义修正与按需补全读）**：
  - 在 `packages/core/src/utils/github-prs.ts` 中将 `ACTION_REQUIRED` 移出 `FAILING_CHECK_RUN_CONCLUSIONS`，同时保持 `CANCELLED` 与 `STALE` 忽略（保留 qwen-code 并发组取消不算 CI 失败的既定契约）。
  - 在 `GitHubPullRequestView` 上补充规范化 `checkEntries`、`awaitingApprovalChecks`、`isCrossRepository`、`headRepositoryOwner`、`mergeQueueRemoval`，并在评论活动查询中携带 `reviewDecision`。
  - 仅对 `github.com` 查询 `isRequired(pullRequestNumber: N)` 与 `REMOVED_FROM_MERGE_QUEUE_EVENT`，对 GHES 宿主自动省略以保持兼容。
  - 新增按需 REST 补全函数 `fetchGitHubWorkflowRunSupplements`，补抓开放跨仓 fork PR 的审批 runs 以及未起 job 的未完成 workflow runs，两半查询在非限流失败时均注入 `placeholder: true` 做 fail-closed 防误判。
  - 在 `PR_TRANSITION_TYPES` 中增加可选事件类型（`checks_passed`、`checks_awaiting_approval`、`no_checks`、`merge_queue_removed`），默认订阅集合保持为空；并确保 `AutofixCentralDriver` 不为 `checks_awaiting_approval`、`checks_passed` 或 `no_checks` 发起修复回合。
- **切片 3（25 PR 批量 GraphQL 指纹与读计划）**：
  - 在 `packages/core/src/utils/github-prs.ts` 中新增 `fetchGitHubPullRequestWatchFingerprintsBatch`（`GITHUB_PR_WATCH_FINGERPRINT_BATCH_SIZE = 25`），拆分 `status` 与 `remarks` 指纹，旧 GHES 缺失字段时优雅返回 `{ kind: 'unsupported' }` 并回退。
  - 在 `pr-watch-observation.ts` 中新增纯函数 `planPrWatchRead`，安静且指纹未变的 PR 跳过完整 view 与评论查询，仅在指纹变化、`inFlight`、`checksDue`（pending/15 分钟超时）或满 30 分钟兜底重读（`PR_WATCH_FINGERPRINT_REREAD_MS = 30m`，防止遗漏 review-thread 行内评论编辑）时重读。
  - 在 `observeWorkspacePrBindings` 与 `pr-watch-deps.ts` 中接入指纹探测与 workflow 补全，同时兼容仅 stub 了 `viewPullRequest` / `viewPullRequestsBatch` 的既有单测。

### 非目标（留待后续切片）

- 评论水位、完整评论线程尾页缓存与替代 `AutofixCentralDriver` 内存 `reviewCursors`（切片 4）。
- `until: 'checks' | 'merged'`、服务端 push/rerun 的 `checks-reopen` CAS、纯评论唤醒熔断与连续 8 次读失败结束告知（切片 5）。
- 每会话多 PR 唤醒合并与出队前陈旧唤醒裁剪（切片 6）。
- Web Shell 直接 REST 停/启/状态投影控制面（切片 7）。
- Agent 原生 `watch_pull_request` 工具面与 `/autofix-pr` 影子迁移（切片 8）。
- GitHub REST `event-subscriptions` SSE 订阅流，以及把 `CANCELLED` 判为失败（明确不采纳）。

## 3. 架构与设计决策

### 3.1 纯状态机（`pr-watch-evaluator.ts`）

- 将 `PrWatchEvalState` 作为子对象挂在 `PrWatchState.evalState`（及 `PrWatchState.endedWatch`），而非把 15 个字段平铺到 `PrWatchState` 根层，既避免与在途 Watch-and-Fix 归属分支发生字段冲突，也让 `evalState` 与 `endedWatch` 共用同一套解析校验器。
- **检查失败不变量**：只有 `status === 'failure'`（`FAILURE`、`TIMED_OUT`、`STARTUP_FAILURE`、StatusContext `FAILURE`/`ERROR`）触发 `checks-failed`；`cancelled`、`skipped`、`neutral` 永不触发失败。
- **审批挂起隔离**：`action-required` 不算失败，只要对应 workflow run 未完成就保持 `passedNow = false`，且每个 head 最多播报一次 `checks-awaiting-approval`（`approvalAnnounced`）。跨仓审批查询失败时写入 `placeholder: true` 触发 `unread = true`，阻止误报 `checks-passed`、`no-checks` 或提前退出基线。
- **Required 与 Advisory 分档**：存在 `required === true` 检查时以 required 集合为 gate；required 全过且无审批挂起时发一次 `checks-passed { required: true }`，并将仍 pending 的 advisory 记入 `owedChecks`；等 `owedChecks` 全部落定后补发一次 `checks-passed { required: false }`，此后 advisory 抖动不再唤醒。
- **15 分钟 `no-checks` 计时**：新 watch、`headMoved` 或继承 `checksAwaitedSince: null` 重开 watch 且无检查时启动 `checksAwaitedSince`，一旦见到真实检查清为 `null`。满 `PR_WATCH_NO_CHECKS_MS`（15 分钟）且 `!unread` 时，若 `checksAlwaysReport === true`，仅在退出基线后触发一次 `no-checks` 并清零时钟（仍处 `checksBaseline` 被抑制时保留时钟供下一拍触发）；若 `checksAlwaysReport !== true` 则清零时钟，避免不支持该能力的宿主永久停在 pending。
- **评论事件延后**：评论水位、同秒去重、自评论过滤、编辑跟踪和纯评论唤醒熔断不属于切片 1–3，将与评论管线一起在切片 4–5 落地，本轮不持久化也不执行死代码。
- **Merge Queue 踢出**：忽略 `reason === 'merged'`；首读（`mergeQueueRemovalId === undefined`）过滤早于 `Math.floor(Date.parse(startedAt) / 1000) * 1000` 的历史事件；空读记 `null` 基线；此后按 `id` 去重。

### 3.2 既有转移事件与下游兼容性

- `detectPrTransitions` 保持作为 `pr-watch-observation.ts` 的唯一纯适配入口。
- 原有 4 类事件（`head_change`、`ci_failure`、`merge_conflict`、`state_change`）保持原有文案、每 head 去重（含 force-push 回访 `ciFired`）与 `ciFailure` 附加语义不变。
- 新增 4 类事件（`checks_passed`、`checks_awaiting_approval`、`no_checks`、`merge_queue_removed`）由 `evaluatePrWatch` 产出并受 `events` 订阅过滤（默认为空）。
- `AutofixCentralDriver.handlePrWatchState` 对信息类事件（`checks_passed`、`checks_awaiting_approval`、`no_checks`）直接抑制、不发起修复回合；对 `merge_queue_removed` 在 `centralDriver` 启用时允许按有界回合处理。

### 3.3 批量 GraphQL 指纹与读计划

- `fetchGitHubPullRequestWatchFingerprintsBatch` 按 `(protocol, host, owner, repo)` 每批最多打包 `25` 个 PR 到单条别名 GraphQL 查询，返回：
  - `status`：`${state} ${mergeable} ${headRefOid} ${checkRunCountsByState} ${statusContextCountsByState} ${mergeQueueRemovals.filteredCount}`
  - `remarks`：`${comments.totalCount} ${newestCommentEdit} ${reviews.totalCount} ${newestReviewEdit} ${reviewThreads.totalCount}`
  - `inFlight`：`state === 'open'` 且 `mergeable === 'UNKNOWN'` 或任意检查/状态计数处于 pending/queued/in-progress/waiting/requested/expected/action-required 时为 `true`。
- 满足以下全部条件时 `planPrWatchRead` 跳过完整 `batchView` 与 `batchComments`：
  - PR 已完成基线且未被切换抑制；
  - `status` 与 `remarks` 指纹均与落盘 `watchFingerprint` 一致；
  - 上次与本次指纹均非 `inFlight`（GitHub rollup 指纹覆盖不到审批门控或未起 job 的 workflow runs）；
  - `checksDue` 为 `false`（`checksPending !== undefined` 且 `checksAwaitedSince` 未满 15 分钟）；
  - `remarksComplete` 为 `true` 且距 `watchFingerprint.observedAt` 未满 `PR_WATCH_FINGERPRINT_REREAD_MS`（30 分钟）。详情侧的 30 分钟安全重读以 `detailObservedAt`（而非评论时钟）计时，避免评论变动推迟详情重读；到期会对开放 PR 同时刷新详情与评论。
- 仅 `status` 变化时只拉 `batchView` 不重拉评论；仅 `remarks` 变化且详情干净时只拉 `batchComments`，且评论活动查询携带 `reviewDecision`，使仅评论体产生的评审决定变化无需完整 view 即可持久化。
- 在 30 分钟详情重读时，开放跨仓 PR 会重新执行工作流 run 补查，从而发现新增的审批门控或排队 run；稳定全绿的同仓 PR 仍保持零额外 REST 调用。
- 安静的指纹跳过不占用完整 view 的分发额度；探测窗口（30 个目标）之外的目标留在轮转中等待下一 tick，而不会退化为完整 view。
- 在 `github.com` 上，即使单个 PR 的 view 分块也使用 rich GraphQL fragment（携带 `isRequired`、`isCrossRepository`/`headRepositoryOwner` 和 `mergeQueueRemovals`），不会回退到 `gh pr view --json`；GHES 与 `http:` 单 PR 分块保留旧回退以兼容旧 schema。
- 旧 GHES 拒绝 `checkRunCountsByState` / `statusContextCountsByState` / `lastEditedAt` 时，指纹接口返回 `{ kind: 'unsupported' }`，观察循环无缝回退至 `batchView`。

## 4. 约束与风险

- **共享 `gh` 身份配额**：REST 补全（`actions/runs`）按需触发——审批查询针对开放跨仓 PR（或 cross-repository 元数据未知的降级 github.com 视图，走占位失败的 fail-closed 路径）；未完成 workflow run 查询针对 `checks === 'none'` / `checksPending !== false`、刚移动 head 或跨仓 PR 的 30 分钟安全重读（指纹跳过的安静 PR 零 REST 调用）。30 分钟安全重读会刷新跨仓详情以发现新增审批/排队 run，同时稳定全绿的同仓 PR 保持零额外 REST 调用。补全合并按 workflow run key 仅与既有 pending/action-required 条目去重，已完成 job 不会掩盖排队 job 或待审批 run。
- **既有单测 mock 兼容性**：`observeWorkspacePrBindings` 仅在 `deps` 显式提供 `viewWatchFingerprintsBatch` / `viewWorkflowRunSupplements` 时启用（生产由 `pr-watch-deps.ts` 注入），因此只 stub 了 `viewPullRequest` / `viewPullRequestsBatch` 的既有单测行为不受破坏。
- **`ACTION_REQUIRED` UI 行为变化**：将 `ACTION_REQUIRED` 从 `failing` 改为 `pending`（并暴露 `awaitingApprovalChecks`）后，仅含审批挂起检查的 PR 其 `aggregateChecks` 由 `'failing'` 变为 `'pending'`，这正是消除假红标与假 `ci_failure` 唤醒的预期改动。

## 5. 验证计划与验收标准

1. **纯评估器单测（`pr-watch-evaluator.test.ts`）**：覆盖静默基线、`checksPendingAtStart`、`placeholder` 未读防护、required vs advisory + `owedChecks`、`action-required` 保持与每 head 仅报一次、`CANCELLED` 不判失败、15 分钟 `no-checks` 超时与能力门控、冲突边沿、merge queue 踢出（忽略 `merged`、开前整秒下限、id 去重）以及 `endedWatch` 继承。
2. **存储与配置单测（`pr-watch-store.test.ts`、`pr-watch-store.eval.test.ts`、`pr-watch-config.test.ts`）**：验证 `evalState`、`endedWatch`、`watchFingerprint`、`awaitingApprovalChecks` 与扩展后 `PR_TRANSITION_TYPES` 的持久化、边界校验与旧文件兼容性。
3. **Core GitHub 单测（`github-prs.test.ts`）**：验证 `ACTION_REQUIRED` 映射为 `pending` + `awaitingApprovalChecks`（不进 `failingChecks`）、`CANCELLED` 仍被忽略、`isRequired` 与 `mergeQueueRemoval` 仅在 `github.com` 查询、GHES 省略与降级、`fetchGitHubWorkflowRunSupplements` 审批/占位/未完成 runs 补全，以及 `fetchGitHubPullRequestWatchFingerprintsBatch` 25 PR 单次批量查询与旧 GHES 降级。
4. **观察与中央驱动单测（`pr-watch-observation*.test.ts`、`autofix-central-driver.test.ts`）**：验证 25 个安静 PR 仅发 1 次指纹查询而不发重 view/comment 查询、安静跳过不占用完整 view 额度也不对探测窗口外目标做完整 view、仅 status 变化跳过评论、仅 remarks 变化持久化 `reviewDecision`、30 分钟到期同时重读详情与评论并发现跨仓新增审批门控（含评论变动后按 `detailObservedAt` 计时）、降级 github.com 视图通过审批查询 fail-closed、stored `inFlight` 强制重读详情、同仓全绿 PR 零额外 REST 调用、新增事件按订阅触发，以及 `AutofixCentralDriver` 不为 `checks_awaiting_approval` / `checks_passed` / `no_checks` 起修复回合。
5. **构建与静态检查**：`npm run build`、`NODE_OPTIONS=--max-old-space-size=8192 npm run typecheck`、schema 同步检查，以及 `packages/core`、`packages/settings`、`packages/cli` 相关单测全绿。
