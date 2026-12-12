# PR Watch Batched GraphQL Observation

[English](pr-watch-batched-graphql.md) | [简体中文](pr-watch-batched-graphql.zh-CN.md)

- **Status**: Proposed (W3 Daemon Performance Slice)
- **Tracking Issue**: `#16692`
- **Date**: 2026-12-12

## 1. Problem Statement & Evidence

Live process snapshots of the long-running `qwen serve` daemon repeatedly show
direct `gh pr view https://github.com/<owner>/<repo>/pull/<N> --json ...`
subprocesses (~44 MiB RSS per invocation).

In `packages/cli/src/serve/server/pr-watch-observation.ts`,
`observeWorkspacePrBindings()` iterates through the rotated watch set and
invokes `fetchGitHubPullRequestView()` (`packages/core/src/utils/github-prs.ts`)
once per PR — up to `PR_WATCH_VIEW_CAP = 30` separate `gh pr view` spawns per
workspace per sweep. In production (`pr-watch-deps.ts`), each open PR also
invokes `fetchGitHubPullRequestCommentActivity()` as a second `gh api graphql`
subprocess. Observing 30 open PRs therefore spawns up to 60 `gh` subprocesses
and issues 60–120+ GraphQL HTTP requests (large repositories such as
`QwenLM/qwen-code` carry >100 check contexts per PR and paginate internally
inside `gh pr view`).

This per-PR fan-out causes:

- High subprocess startup CPU and repeated ~44 MiB RSS allocation spikes.
- Unnecessary GitHub API quota burn and higher secondary rate-limit risk.
- Higher sweep latency that pushes sweeps toward the per-tick observation
  deadline.

## 2. Goals & Non-Goals

### Goals

- Batch same-`(host, owner, repo)` PR view observations into bounded
  `gh api graphql` alias queries (`pr0: pullRequest(number: N) { ... }`),
  achieving 100% parity with `parseGhPrView` across all `GitHubPullRequestView`
  fields including `statusCheckRollup` reduction.
- Batch `statusCheckRollup.contexts` continuation pages across all PRs in a
  chunk that report `hasNextPage: true`, so large repositories with >100 checks
  retain both correctness and batching efficiency.
- Batch open-PR comment/review-thread/approver activity queries in a separate
  bounded GraphQL layer so view and comment failures stay strictly isolated.
- Preserve every existing observation invariant: allowlist host gating,
  cross-workspace dedup (`viewedThisTick`), `PR_WATCH_VIEW_CAP = 30`,
  `sweepStart` rotation, per-PR failure backoff (`viewFailures`), host+env
  rate-limit circuit breaking (`rateLimitedScopes`), `assertGenerationOpen`,
  `deadline`, `AbortSignal` / `terminateAndReapActiveGhSubprocesses`, and custom
  single-PR test/caller injection seams.

### Non-Goals

- Changing the persisted `PrWatchState` schema or transition detection rules in
  `detectPrTransitions`.
- Replacing the `gh` CLI transport with direct HTTP requests (credentials and
  enterprise host auth continue to flow through `gh`).
- Changing slim PR list refresh (`fetchGitHubPullRequests`) or channel adapters.

## 3. Architecture & Protocol Design

### 3.1 Core Layer (`packages/core/src/utils/github-prs.ts`)

1. **Shared Single-Source Parsers**:
   - Extract `parseGhPrViewEntry(entry: GhPrViewEntry)` from `parseGhPrView()`
     so single-PR `gh pr view` and batched GraphQL share one rollup reduction
     pipeline (`latestRollupEntries` → `aggregateLatestChecks`, failing/pending
     check labeling and 20-entry caps).
   - Extract `parseGhPrCommentActivityRecord(record)` from
     `parseGhPrCommentActivity()` so single-PR and batched comment activity
     share one parser.
   - Export `isGitHubRateLimitMessage(message: string)` as the single source of
     truth for rate-limit classification across `core` and `cli`.

2. **Batched PR View Query (`fetchGitHubPullRequestViewsBatch`)**:
   - Constants: - `GITHUB_PR_VIEW_BATCH_SIZE = 20` PRs per GraphQL chunk (`20 × 100 =
2,000` context nodes, well under GitHub's 500,000-node limit and safe
     against 502/504 timeouts). - `GITHUB_PR_VIEW_MAX_CONTEXT_PAGES = 10` total context pages per chunk
     (up to 1,000 contexts per PR; any PR still truncated past page 10 falls
     back to single-PR `fetchGitHubPullRequestView`). - `GH_BATCH_TIMEOUT_MS = 20_000` ms per batched `gh api graphql` call.
   - Grouping and normalization: - Validate every URL with `pullRequestViewUrl()`. Invalid URLs fail
     immediately with `not_a_pr_url` without spawning. - Validate `cwd` once with `viewWorkingDirectoryProblem()`. - Normalize endpoint host with `canonicalGhRepoHost(parsed.host)`
     (`www.github.com` folds to `github.com`, default `:443` is elided,
     non-default ports use `GH_HOST`, bare hostnames use `--hostname`). - Plain `http:` URLs bypass GraphQL batching and delegate to single-PR
     `fetchGitHubPullRequestView` to avoid protocol mismatch. - Group `https:` URLs by `(endpointHost, owner.toLowerCase(),
repo.toLowerCase())` while preserving first-seen order and deduplicating
     repeated PR numbers within each group. - Groups/chunks of size 1 delegate directly to
     `fetchGitHubPullRequestView()`.
   - GraphQL fragment (no `statusCheckRollup.state` — never conflates
     `CANCELLED` with `FAILURE`): - Fields: `url`, `title`, `headRefOid`, `mergeable`, `mergeStateStatus`,
     `isDraft`, `reviewDecision`, `state`, and `commits(last: 1) { nodes {
commit { oid statusCheckRollup { contexts(first: 100) { nodes {
__typename ... on StatusContext { context state createdAt } ... on
CheckRun { name checkSuite { workflowRun { workflow { name } } } status
conclusion startedAt completedAt detailsUrl } } pageInfo { hasNextPage
endCursor } } } } } }`. - Repository owner and name are passed via `-f owner=... -f repo=...`
     variables; PR numbers are validated positive safe integers. - CheckRun `checkSuite.workflowRun.workflow.name` is projected to
     `workflowName`; `StatusContext.createdAt` is kept for
     `rollupStartTimestamp()`.
   - Batched `contexts` pagination:
     - When one or more PRs in a chunk report `pageInfo.hasNextPage === true`
       with a non-empty `endCursor`, all remaining PRs are paginated together in
       one continuation `gh api graphql` call using per-alias cursor variables
       (`$c0`, `$c1`, ...).
     - Each PR tracks `initialCommitOid` and `seenCursors`. If a continuation
       page reports a different `commit.oid` (force-push mid-pagination), a
       missing/repeated cursor, an alias-level error, or still has
       `hasNextPage` after page 10, that individual PR falls back to
       `fetchGitHubPullRequestView()` while unaffected peers keep their batched
       results.

3. **Batched Comment Activity Query
   (`fetchGitHubPullRequestCommentActivitiesBatch`)**:
   - Separate from PR views so: - Only `state === 'open'` PRs incur comment/review-thread queries. - A comment query failure or secondary rate limit never drops an already
     fetched PR view. - GraphQL node counts stay bounded (`GITHUB_PR_COMMENT_ACTIVITY_BATCH_SIZE
= 15`; `15 × ~441 = ~6,615` nodes << 500,000 limit).
   - Uses the exact same selection set as `GH_PR_COMMENT_ACTIVITY_QUERY` via a
     shared fragment and parses each alias with
     `parseGhPrCommentActivityRecord()`.
   - Groups/chunks of size 1 delegate directly to
     `fetchGitHubPullRequestCommentActivity()`.

4. **Raw Subprocess Handling & Partial-Error Decision Tree**:
   - `gh api graphql` exits with status `1` even when a batch returns HTTP 200
     with partial `data` and per-alias `errors` (for example, `pr0` succeeded
     and `pr1` has `path: ["repository", "pr1"]`, `type: "NOT_FOUND"`).
   - Introduce `runGhRaw()` on top of `execTrackedGhSubprocess()` so both
     `stdout` and `stderr` remain inspectable on non-zero exits while retaining
     full SIGTERM→SIGKILL escalation, `AbortSignal`, and
     `terminateAndReapActiveGhSubprocesses()` tracking.
   - Decision rules:
     1. `aborted` → stop immediately and return collected results.
     2. `ENOENT` → short-circuit remaining groups as `cli_unavailable`.
     3. Rate limit (`stderr` or GraphQL `errors` with `type === 'RATE_LIMITED'`
        or `isGitHubRateLimitMessage`) → record `rateLimitedHosts.add(host)`,
        **never fall back to single-PR**, return rate-limit failure for
        unfulfilled targets on that host, and continue unaffected hosts.
     4. Repository-level `NOT_FOUND` / `FORBIDDEN` (`data.repository == null`
        and error `path: ["repository"]`) → mark all PRs in the chunk failed
        with the terminal error message without per-PR retries.
     5. Partial per-alias error (`data.repository` is an object, `prK` is
        `null` with `path: ["repository", "prK"]` `NOT_FOUND` / `FORBIDDEN` /
        `Could not resolve to a PullRequest`) → fail only `prK` with its
        GraphQL message (classified as `terminal` upstream), while peers in the
        same batch succeed normally.
     6. Field-level alias error (`path: ["repository", "prK", ...]`), unexpected
        null alias without terminal error, or unparseable alias payload → fall
        back only that PR to single-PR view/comment fetch.
     7. Whole-batch non-rate-limit failure (schema drift, non-JSON 502/504,
        network failure, timeout) → fall back to single-PR helper, with
        short-circuiting inside the fallback loop if single-PR immediately hits
        `cli_unavailable`, `rate_limited`, or consecutive `timed_out` (when the
        batch itself timed out).

### 3.2 CLI Observation Layer (`packages/cli/src/serve/server/pr-watch-observation.ts`)

1. **Injection Seam Compatibility**:
   - `PrWatchObservationDeps` and `PrWatchObservationTickDeps` add optional
     `viewPullRequestsBatch` and `viewCommentActivitiesBatch`.
   - `observeWorkspacePrBindings()` uses batched views when
     `deps.viewPullRequestsBatch` is provided OR when `deps.viewPullRequest` is
     omitted / equals `fetchGitHubPullRequestView`. Any custom single-PR
     `deps.viewPullRequest` continues to run the existing single-PR loop
     unchanged.
   - Likewise, batched comment activity runs when
     `deps.viewCommentActivitiesBatch` is provided OR when
     `deps.viewCommentActivity === fetchGitHubPullRequestCommentActivity` (the
     production wiring in `pr-watch-deps.ts`). Custom single-PR
     `deps.viewCommentActivity` continues to run per PR.

2. **Dynamic Frontier-Window Batching**:
   - Filter `rotated` into remaining eligible targets (excluding
     `viewedThisTick`, active `nextRetryAt` cooldowns, and active
     `rateLimitedScopes`).
   - Loop while eligible targets remain, `!signal?.aborted`,
     `consumed < PR_WATCH_VIEW_CAP`, and `now() <= deadline`:
     - Prune newly skipped items at the head (`viewedThisTick` /
       `rateLimitedScopes`).
     - Take the next chunk from the current frontier window of size
       `remainingCap = PR_WATCH_VIEW_CAP - consumed`: collect up to
       `GITHUB_PR_VIEW_BATCH_SIZE` targets sharing the first eligible target's
       `(endpointHost, ownerLower, repoLower)` group key (non-batchable /
       `http:` URLs form single-item chunks).
     - Assert `deps.assertGenerationOpen?.()` before starting the chunk; if it
       throws, log, increment `failed`, leave `consumed` unchanged, and break.
     - Execute `batchView`, then process each target's result in order using
       shared helpers (`handleFailedPrView`, `validateObservedPrView`,
       `persistObservedPrView`). If the first failure in a chunk triggers
       `rate_limited`, `rateLimitedScopes.add(scopeKey)` short-circuits the
       remaining targets in the chunk without polluting their `viewFailures` or
       inflating `consumed`.
     - For accepted `open` PRs in the chunk, fetch comment activity in batch
       (or single-PR when custom seam is injected) and persist each accepted PR
       under its `PathMutexRegistry` lock.

## 4. Constraints & Risks

- **GraphQL Schema Drift on Older GHE**: Older GitHub Enterprise Server
  versions may omit newer fields such as `mergeStateStatus`. Mitigated by
  automatic single-PR fallback on whole-batch non-rate-limit GraphQL errors.
- **Large Rollup Pagination Race**: A force-push between page 1 and page 2 of
  `statusCheckRollup.contexts` could mix check runs from two commits. Mitigated
  by comparing `commit.oid` on every continuation page and falling back that PR
  to single-PR view on mismatch.
- **Rate-Limit Amplification**: Fallback must never run when a batch fails due
  to primary or secondary rate limits. Mitigated by explicit `RATE_LIMITED` /
  `isGitHubRateLimitMessage` guards before any fallback path.
- **Timeout Amplification**: Falling back 20 PRs one-by-one during a total
  network outage could amplify timeouts. Mitigated by short-circuiting the
  fallback loop when a batch timeout is followed by a single-PR timeout, and by
  checking `AbortSignal` before every fallback call.

## 5. Validation Plan & Acceptance Criteria

### Unit Tests

- `packages/core/src/utils/github-prs.batch.test.ts`:
  - Multi-repo / multi-host grouping, case-insensitive repo folding,
    `www.github.com` folding, port-bearing `GH_HOST`, `http:` single-PR
    delegation, URL deduplication.
  - Chunk splitting above `GITHUB_PR_VIEW_BATCH_SIZE` (25 and 45 PRs).
  - 100% parity with `parseGhPrView` across `CheckRun` (`workflowName`,
    `CANCELLED`/`STALE`/`SKIPPED`, reruns, failing/pending caps & totals) and
    `StatusContext` (`createdAt`, `ERROR`/`FAILURE`/`PENDING`/`SUCCESS`).
  - Multi-page `contexts` pagination (250 contexts across 3 pages), mid-page
    `commit.oid` change fallback, repeated-cursor fallback, and >10-page cap
    fallback.
  - Partial per-PR `NOT_FOUND` (exit code 1 with partial `stdout`) isolating
    only the missing PR; repo-level `NOT_FOUND` without retries; `rate_limited`
    short-circuiting same host without fallback while keeping other hosts alive;
    `cli_unavailable` short-circuit; schema-drift / 502 / timeout fallback;
    `AbortSignal` cancellation.
  - `fetchGitHubPullRequestCommentActivitiesBatch` chunking (15), partial error
    isolation, rate-limit short-circuit, single-PR delegation, fallback, and
    parity with `parseGhPrCommentActivity`.
- `packages/cli/src/serve/server/pr-watch-observation.batch.test.ts`:
  - Real stub `gh` executable proving 20 same-repo PRs spawn `gh` exactly once
    (views only) or twice (views + comments).
  - Rotation, `PR_WATCH_VIEW_CAP = 30`, dedup, backoff, partial terminal 404
    isolation, rate-limit circuit breaking without polluting sibling
    `viewFailures`, comment rate limit preserving view persistence, renamed repo
    acceptance, host/number mismatch discard, `assertGenerationOpen`,
    `deadline`, `AbortSignal`, and `runPrWatchObservationTick`.

### Measured A/B Verification

- Local stub-`gh` A/B benchmark (20 & 30 PRs): compare subprocess spawn count,
  wall-clock latency, and aggregate child RSS.
- Live single-pass A/B parity & latency check on 10 public
  `QwenLM/qwen-code` PRs (bounded, non-looping): verify byte-for-byte field
  parity between single-PR and batched outputs and record real spawn count,
  latency, and GraphQL quota cost in the PR description.

### Acceptance Criteria

1. 20 same-repo PRs observe with 1 `gh` view spawn (+ batched continuation
   pages only if any PR has >100 check contexts) and 1 `gh` comment spawn (or 2
   for 16–30 PRs).
2. `GitHubPullRequestView` and `GitHubPullRequestCommentActivity` outputs match
   single-PR helpers 100% on both synthetic matrices and live public PRs.
3. All existing and newly added unit tests, `npm run build`, `npm run typecheck`,
   `check-core-subpath-exports.mjs`, `ts-file-size-ratchet.mjs`,
   `check-test-file-size.mjs`, and changed-file lint/format gates pass.
