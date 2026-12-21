# Daemon PR Watch State Machine, Check Classification, and Batched Fingerprints (Slices 1–3)

[English](pr-watch-state-machine.md) | [简体中文](pr-watch-state-machine.zh-CN.md)

- **Status**: Implemented (Slices 1–3, PR #20947)
- **Date**: 2026-12-16
- **Scope**: Slices 1–3 of the daemon-native PR watch state machine evolution (`packages/core/src/utils/github-prs.ts`, `packages/settings/src/config/serve-settings.ts`, `packages/cli/src/serve/server/pr-watch-*.ts`, `packages/cli/src/serve/server/autofix-central-driver.ts`).

## 1. Problem Statement

The daemon's PR observation pipeline (`pr-watch-observation.ts`, `pr-watch-store.ts`, `github-prs.ts`, and `autofix-central-driver.ts`) has three high-impact operational defects when watching many PRs concurrently on a shared `gh` identity:

1. **False failure wakeups and missing signals**:
   - `packages/core/src/utils/github-prs.ts` classifies `ACTION_REQUIRED` check runs as `failing`, waking sessions to "fix CI" when a workflow is only waiting for a maintainer's approval.
   - Required checks and advisory checks are conflated; there is no `checks_passed`, `owedChecks`, `checks_awaiting_approval`, 15-minute `no_checks`, or `merge_queue_removed` detection.
   - Cross-repository fork PRs waiting on maintainer approval and queued workflow runs whose jobs have not started yet are often absent from GraphQL `statusCheckRollup`.
2. **No pure state-machine boundary**:
   - Transition rules are coupled into `detectPrTransitions` without a pure evaluator for silent baseline hydration, approval holds, required/advisory gating, conflict edges, merge-queue deduplication, or `endedWatch` inheritance.
3. **Unnecessary GraphQL quota burn on quiet PRs**:
   - Every observation tick fetches full PR views (`GITHUB_PR_VIEW_BATCH_SIZE = 20`) and comment activity (`GITHUB_PR_COMMENT_ACTIVITY_BATCH_SIZE = 15`) even when nothing on the PR changed.

## 2. Goals and Non-Goals

### Goals (Slices 1–3)

- **Slice 1 (Pure Evaluator & Persisted State)**:
  - Introduce `packages/cli/src/serve/server/pr-watch-evaluator.ts` with a pure `evaluatePrWatch` state machine: two-phase silent baseline (`awaitingBaseline: 'all' | 'checks'`), `checksPendingAtStart` support, required vs advisory gating + `owedChecks`, approval holds (`awaitingApproval` / `approvalAnnounced`) with `placeholder` unread protection, 15-minute `no-checks` timeout (`PR_WATCH_NO_CHECKS_MS`), conflict edge detection, merge-queue removal deduplication, and `endedWatch` baseline inheritance (`createPrWatchEvalState`).
  - Persist optional `evalState`, `endedWatch`, `watchFingerprint`, and `awaitingApprovalChecks` fields in `pr-watch-store.ts` with strict validation and full backward compatibility for existing watch JSON files.
- **Slice 2 (Check Semantics & Supplemental Reads)**:
  - Remove `ACTION_REQUIRED` from `FAILING_CHECK_RUN_CONCLUSIONS` in `packages/core/src/utils/github-prs.ts`, keeping `CANCELLED` and `STALE` ignored (preserving qwen-code's concurrency-group cancellation invariant).
  - Expose normalized `checkEntries`, `awaitingApprovalChecks`, `isCrossRepository`, `headRepositoryOwner`, and `mergeQueueRemoval` on `GitHubPullRequestView`, and carry `reviewDecision` on comment-activity reads.
  - Query `isRequired(pullRequestNumber: N)` and `REMOVED_FROM_MERGE_QUEUE_EVENT` on `github.com` only, omitting them on GHES hosts for backward compatibility.
  - Add targeted REST supplement `fetchGitHubWorkflowRunSupplements` for open cross-repo PR approval runs and unfinished workflow runs when rollup alone could miss queued runs, inserting a `placeholder: true` entry on non-rate-limit lookup failure in either half so the watch fails closed.
  - Add optional transition types (`checks_passed`, `checks_awaiting_approval`, `no_checks`, `merge_queue_removed`) to `PR_TRANSITION_TYPES` while keeping the default subscription empty and keeping `AutofixCentralDriver` from launching repair rounds for `checks_awaiting_approval`, `checks_passed`, or `no_checks`.
- **Slice 3 (25-PR Batched GraphQL Fingerprints & Read Planning)**:
  - Add `fetchGitHubPullRequestWatchFingerprintsBatch` (`GITHUB_PR_WATCH_FINGERPRINT_BATCH_SIZE = 25`) in `packages/core/src/utils/github-prs.ts` with split `status` and `remarks` fingerprints and graceful fallback (`kind: 'unsupported'`) on older GHES schemas.
  - Add pure `planPrWatchRead` in `pr-watch-observation.ts` so unchanged quiet PRs skip full view and comment reads until fingerprint change, `inFlight` state, `checksDue` (pending/15m timeout), or the 30-minute safety reread interval (`PR_WATCH_FINGERPRINT_REREAD_MS = 30m`) for review-thread comment edits.
  - Wire fingerprint probing and workflow supplements into `observeWorkspacePrBindings` and `pr-watch-deps.ts` without breaking existing unit-test mocks that inject only `viewPullRequest` / `viewPullRequestsBatch`.

### Non-Goals (Deferred to Later Slices)

- Comment remark watermark, full comment thread tail pagination cache, and replacing `AutofixCentralDriver`'s in-memory `reviewCursors` (Slice 4).
- `until: 'checks' | 'merged'`, server-side push/rerun `checks-reopen` CAS, pure-comment wake circuit breaker, and 8-read-failure termination notifications (Slice 5).
- Per-session multi-PR wake coalescing and pre-admission stale wake pruning (Slice 6).
- Web Shell direct REST watch controls and projection UI (Slice 7).
- Native `watch_pull_request` tool surface and `/autofix-pr` shadow migration (Slice 8).
- GitHub REST `event-subscriptions` SSE streams and changing `CANCELLED` to failure (explicitly rejected).

## 3. Architecture and Design Decisions

### 3.1 Pure State Machine (`pr-watch-evaluator.ts`)

- `PrWatchEvalState` is nested under `PrWatchState.evalState` (and `PrWatchState.endedWatch`) rather than flattening 15 top-level properties onto `PrWatchState`. This keeps `PrWatchState` schema evolution orthogonal to in-flight Watch-and-Fix ownership branches and lets `evalState` and `endedWatch` share one validator.
- **Check failure invariant**: Only `status === 'failure'` (`FAILURE`, `TIMED_OUT`, `STARTUP_FAILURE`, StatusContext `FAILURE`/`ERROR`) triggers `checks-failed`. `cancelled`, `skipped`, and `neutral` never trigger failures.
- **Action-required isolation**: `action-required` checks never count as failed, hold `passedNow = false` while any approval-gated run remains unfinished, and announce `checks-awaiting-approval` at most once per head (`approvalAnnounced`). If a cross-repo approval lookup fails, a `placeholder: true` entry marks `unread = true`, preventing premature `checks-passed`, `no-checks`, or baseline exit.
- **Required vs advisory gating**: When any check carries `required === true`, the gate is the required set. When all required checks pass without approval holds, `checks-passed { required: true }` fires and any still-pending advisory checks are recorded in `owedChecks`. Once all `owedChecks` settle, `checks-passed { required: false }` fires once; subsequent advisory churn is ignored.
- **15-minute `no-checks` clock**: `checksAwaitedSince` starts on a fresh watch, `headMoved`, or a reopened watch carrying a `null` clock when no checks exist and clears to `null` once any real check appears. After `PR_WATCH_NO_CHECKS_MS` (15m) with `!unread`, `checksAlwaysReport === true` fires `no-checks` once and clears the clock only once baseline has exited (while `checksBaseline` suppression preserves the clock for the next clean read); when `checksAlwaysReport !== true`, the clock clears so unsupported hosts stop polling as pending.
- **Comment remark handling deferred**: Remark watermarking, same-second deduplication, self-author filtering, edit tracking, and the comment-only wake circuit breaker are intentionally not part of Slices 1–3; they ship with the comment pipeline in Slices 4–5 and are not persisted or executed as dead surface here.
- **Merge queue removals**: Events with `reason === 'merged'` are ignored. On the first observation (`mergeQueueRemovalId === undefined`), removals earlier than `Math.floor(Date.parse(startedAt) / 1000) * 1000` are ignored as pre-watch history; an absent removal records `null` as the empty baseline.

### 3.2 Backward Compatibility for Existing Transitions and Consumers

- `detectPrTransitions` remains the single pure adapter used by `pr-watch-observation.ts`.
- All four existing transitions (`head_change`, `ci_failure`, `merge_conflict`, `state_change`) keep their exact summary text, deduplication (`ciFired` per head across force-push revisits), and `ciFailure` attachment behavior.
- The four new transition types (`checks_passed`, `checks_awaiting_approval`, `no_checks`, `merge_queue_removed`) are derived from `evaluatePrWatch` and filtered by `events` (empty by default).
- In `AutofixCentralDriver.handlePrWatchState`, informational events (`checks_passed`, `checks_awaiting_approval`, `no_checks`) are suppressed rather than queued as repair rounds, while `merge_queue_removed` can trigger a bounded round when `centralDriver` is enabled.

### 3.3 Batched GraphQL Fingerprints and Read Planning

- `fetchGitHubPullRequestWatchFingerprintsBatch` batches up to `25` PRs per `(protocol, host, owner, repo)` into a single aliased GraphQL query returning:
  - `status`: `${state} ${mergeable} ${headRefOid} ${checkRunCountsByState} ${statusContextCountsByState} ${mergeQueueRemovals.filteredCount}`
  - `remarks`: `${comments.totalCount} ${newestCommentEdit} ${reviews.totalCount} ${newestReviewEdit} ${reviewThreads.totalCount}`
  - `inFlight`: true when `state === 'open'` and either `mergeable === 'UNKNOWN'` or any check/status state count is pending/queued/in-progress/waiting/requested/expected/action-required.
- `planPrWatchRead` skips both `batchView` and `batchComments` when:
  - the PR is already baselined and not transition-suppressed,
  - `status` and `remarks` fingerprints match the stored `watchFingerprint`,
  - neither previous nor current fingerprint is `inFlight` (GitHub rollup fingerprints cannot observe approval-gated or unstarted workflow runs),
  - `checksDue` is false (`checksPending !== undefined` and `checksAwaitedSince` has not reached 15m),
  - `remarksComplete` is true and elapsed time since `watchFingerprint.observedAt` is below `PR_WATCH_FINGERPRINT_REREAD_MS` (30m). The detail-side 30-minute safety reread is keyed off `detailObservedAt` (not the comments clock) so comment churn cannot postpone it, and refreshes both detail and comments for open PRs.
- When only `status` changed, `batchView` runs without re-fetching `batchComments` (unless `comments` is also due); when only `remarks` changed and `detail` is clean, only `batchComments` runs, and the comment-activity query carries `reviewDecision` so a body-only review decision change persists without a full view.
- On that 30-minute detail refresh, open cross-repository PRs re-run workflow-run supplements so newly approval-gated or queued runs are discovered; steady green same-repo PRs still make zero supplemental REST calls.
- Quiet fingerprint skips do not consume the full-view dispatch budget; targets outside the 30-target probe window stay in rotation for the next tick instead of falling through to full views.
- On `github.com`, even a single-PR view chunk uses the rich GraphQL fragment (adding `isRequired`, `isCrossRepository`/`headRepositoryOwner`, and `mergeQueueRemovals`) rather than falling back to `gh pr view --json`; GHES and `http:` single chunks keep the legacy fallback for older-schema safety.
- On older GHES instances that reject `checkRunCountsByState` / `statusContextCountsByState` / `lastEditedAt`, fingerprint probing returns `{ kind: 'unsupported' }` and observation falls back seamlessly to `batchView`.

## 4. Constraints and Risks

- **Shared `gh` identity quota**: Supplemental REST calls (`actions/runs`) must only fire when needed: approval lookup on open cross-repo PRs (or a degraded github.com view whose cross-repository metadata is unknown, failing closed with the placeholder path); unfinished workflow run lookup on open PRs where `checks === 'none'` or `checksPending !== false`, on moved heads, or on a cross-repo 30-minute safety reread (never on fingerprint-skipped quiet PRs). The 30-minute safety reread refreshes cross-repo detail so new approval/queued runs are discovered while steady green same-repo PRs keep zero supplemental REST calls. Supplement merging dedups per workflow run key only against existing pending/action-required entries, so completed jobs from an earlier attempt cannot hide a queued job or approval-gated run.
- **Existing tests injecting custom mocks**: `observeWorkspacePrBindings` only uses `viewWatchFingerprintsBatch` and `viewWorkflowRunSupplements` when explicitly supplied in `deps` (wired by `pr-watch-deps.ts` in production), so unit tests that stub only `viewPullRequest` or `viewPullRequestsBatch` keep full control of I/O.
- **`ACTION_REQUIRED` UI behavior**: Moving `ACTION_REQUIRED` from `failing` to `pending` (with `awaitingApprovalChecks`) changes `aggregateChecks` for `ACTION_REQUIRED`-only rollups from `'failing'` to `'pending'`, matching the intended fix for false-red PR badges and false `ci_failure` wakeups.

## 5. Validation Plan and Acceptance Criteria

1. **Unit tests — Pure evaluator (`pr-watch-evaluator.test.ts`)**: Cover silent baseline, `checksPendingAtStart`, `placeholder` unread guard, required vs advisory + `owedChecks`, `action-required` hold + single announcement per head, `CANCELLED` never failing, 15m `no-checks` timeout + capability gate, conflict edges, merge queue removal (ignore `merged`, pre-watch floor, id dedup), and `endedWatch` inheritance.
2. **Unit tests — Store & Config (`pr-watch-store.test.ts`, `pr-watch-store.eval.test.ts`, `pr-watch-config.test.ts`)**: Validate persistence, bounds, and backward compatibility of `evalState`, `endedWatch`, `watchFingerprint`, `awaitingApprovalChecks`, and the expanded `PR_TRANSITION_TYPES`.
3. **Unit tests — Core GitHub helper (`github-prs.test.ts`)**: Verify `ACTION_REQUIRED` maps to `pending` + `awaitingApprovalChecks` (never `failingChecks`), `CANCELLED` stays ignored, `isRequired` and `mergeQueueRemoval` parse on `github.com` and are omitted on GHES, `fetchGitHubWorkflowRunSupplements` handles cross-repo approval/placeholder/unfinished runs, and `fetchGitHubPullRequestWatchFingerprintsBatch` packs 25 PRs into one GraphQL call and falls back cleanly on GHES.
4. **Unit tests — Observation & Central Driver (`pr-watch-observation*.test.ts`, `autofix-central-driver.test.ts`)**: Verify quiet PRs with unchanged fingerprints skip full view and comment queries (reducing 25 quiet PRs from 4 heavy calls to 1 fingerprint call), quiet skips do not consume full-view slots or full-view unprobed PRs, status-only changes skip comments, remark-only changes persist `reviewDecision`, 30m reread refreshes detail and comments and discovers a new cross-repo approval gate (including after comments-only churn, keyed off `detailObservedAt`), degraded github.com views fail closed through the approval lookup, stored `inFlight` forces detail refresh, same-repo green PRs make zero supplemental REST calls, new transitions emit when subscribed, and `AutofixCentralDriver` suppresses repair rounds for `checks_awaiting_approval` / `checks_passed` / `no_checks`.
5. **Build and static checks**: `npm run build`, `NODE_OPTIONS=--max-old-space-size=8192 npm run typecheck`, `npm run generate:settings-schema` (if settings schema changes), and targeted vitest suites in `packages/core`, `packages/settings`, and `packages/cli` all pass.
