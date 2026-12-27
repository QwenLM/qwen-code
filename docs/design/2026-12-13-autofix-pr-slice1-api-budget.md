# `/autofix-pr` Performance Optimization — Slice 1: GitHub API Budget & Rate-Limit Relief

[English](2026-12-13-autofix-pr-slice1-api-budget.md) | [简体中文](2026-12-13-autofix-pr-slice1-api-budget.zh-CN.md)

**Status:** Implemented (branch `perf/autofix-pr-slice1-api-budget`)
**Date:** 2026-12-13

## 1. Problem Statement

Long-running `/autofix-pr` watches poll GitHub frequently and run multiple CLI helpers per fix round. Today, three unnecessary GitHub API cost multipliers burn REST and GraphQL quotas and add avoidable latency:

1. **Unconditional `gh auth status` network round-trips:** Every `autofix-pr` subcommand (`snapshot` including every 2-minute `--gate` tick, `prepare`, `push`, `sync`, `reply`, `rerun`, `ci-log`) calls `ensureAuthenticated()`, which executes `gh auth status` without `--hostname` and without caching. That makes one or more live HTTP calls per helper invocation (checking every host in `gh` config).
2. **Full `PR_QUERY` + pagination on every `--gate` tick with no idle backoff:** `runGate()` unconditionally executes the full `PR_QUERY` (100 check contexts + 100 check suites + 100 review threads × 100 comments + 100 reviews + 100 issue comments, plus up to 10 + 5 + 10 serial pagination queries) every 2 minutes even when nothing on the PR changed or the watch is idle / waiting for human action.
3. **Redundant check/suite fetch and serial thread rechecks in `reply`:** `runReply()` calls full `fetchPrData()` (re-fetching 100+ checks and check suites even when `plan.handledChecks` is empty) and then issues `N` serial `node(id: $id)` GraphQL queries to recheck `N` candidate threads before resolving them.

## 2. Goals and Scope Boundaries

### Goals

- Eliminate all `gh auth status` network calls from `autofix-pr` hot paths while preserving clear `gh auth login` diagnostics and full backward compatibility of `ensureAuthenticated()` for `review` and other callers.
- Introduce a fail-closed two-stage lightweight probe (`GATE_PROBE_QUERY`, 1 GraphQL point) covering every actionable transition tracked by `buildGateSnapshot` plus stepped idle backoff (`2m -> 4m -> 8m` cap) in `snapshot --gate`, keeping `checkedPath` (`checkedRecently`) accurate for `status` and Web Shell.
- Eliminate unnecessary checks/suites fetching in `reply` when no live check validation is needed, and batch pre-resolve thread rechecks into GraphQL `nodes(ids: [...])` while preserving per-thread fail-closed isolation and single-retry safety.

### Out of Scope (Deferred to Slices 2/3)

- Changing `cron` registration cadence or scheduler semantics.
- Altering `review` subcommand auth behavior (`ensureAuthenticated()` stays unchanged).
- Rewriting `snapshot` round logic, git worktree caching, or LLM fix-loop prompts.

## 3. Proposed Solution

### 3.1 Zero-Network Local Authentication (`ensureLocalAuth` + Auth Error Mapping)

In `packages/cli/src/commands/review/lib/gh.ts`:

- Keep `ensureAuthenticated()` untouched for existing `review` callers and tests.
- Add `ensureLocalAuth()`:
  1. Resolve the normalized target host (`getGhHost() ?? process.env['GH_HOST']?.trim() || 'github.com'`).
  2. Fast path (0 subprocesses, 0 network): accept non-empty `GH_TOKEN`/`GITHUB_TOKEN` when targeting `github.com` or `*.ghe.com`, and `GH_ENTERPRISE_TOKEN`/`GITHUB_ENTERPRISE_TOKEN` when targeting GitHub Enterprise Server hosts (matching `gh help environment`).
  3. Local fallback (0 network): run `gh auth token --hostname <host>` with `stdio: ['ignore', 'ignore', 'pipe']` so the raw token is never buffered into Node memory or logs, keeping one retry for transient OS keyring unlock failures (no retry on `ENOENT`), and throwing `GH_NOT_AUTHENTICATED_MESSAGE` on failure.
- Export `isGhAuthError(err)` to recognize HTTP 401 / `Bad credentials` / `gh auth login` / `no oauth token found` failures when a locally present token is expired or revoked.
- In `packages/cli/src/commands/autofix-pr/refusal.ts`, map non-`AutofixPrRefusal` `isGhAuthError` errors in `refusalOf()` to include the clear `gh auth login` guidance.
- Switch all 9 `autofix-pr` call sites (`snapshot.ts`, `prepare.ts`, `push.ts`, `reply.ts`, `rerun.ts`, `ci-log.ts`) from `ensureAuthenticated()` to `ensureLocalAuth()`.

### 3.2 `snapshot --gate` Two-Stage Lightweight Probe & Idle Backoff

Add a dedicated module `packages/cli/src/commands/autofix-pr/gate-probe.ts` and extend `AutofixPrGateCursor` (keeping `version: 1` backward-compatible) with optional `probeFingerprint?: string` and `backoff?: { quietStreak: number; nextRemoteCheckAt: string; stateSig?: string }`.

#### Stage 0: Idle Backoff (Scheduled Ticks Only)

Checked **after** ownership/task-staleness and `fixInFlight` checks and **before** `ensureLocalAuth()` / any GitHub call:

- Eligible only when:
  - `session !== ''` (scheduled watch tick; manual probes with no `--session` always hit GitHub and reset backoff);
  - watch `state` exists and no unreported `abandonedFix` marker is pending;
  - `cursor` has both `probeFingerprint` and `backoff`, and `cursor.backoff.stateSig === gateStateSig(state)` (any local `sync`, `push`, `reply`, or `schedule` state change immediately resets backoff);
  - `remaining = Date.parse(cursor.backoff.nextRemoteCheckAt) - now` satisfies `remaining > graceMs && remaining <= MAX_IDLE_BACKOFF_MS`, where `MAX_IDLE_BACKOFF_MS = 8 * 60_000` and `graceMs = Math.min(15_000, Math.floor(everyMs / 4))` (protects against cron jitter overshooting into an extra skipped tick and guards against backwards clock jumps).
- On skip: makes **0 `gh` calls** and **0 cursor file writes**, calls `markChecked(paths.checkedPath)` so `status` and Web Shell `checkedRecently` (`now - lastCheck < 2 * every`) remain `true`, and returns quietly.

#### Stage 1: Minimal 1-Point GraphQL Probe (`GATE_PROBE_QUERY`)

When `cursor?.probeFingerprint` is present and no unreported `abandonedFix` is pending, run `GATE_PROBE_QUERY` (measured at `rateLimit.cost = 1` on GitHub):

- Fields covered in the canonical SHA-256 fingerprint (shared via a single serializer between `PR_QUERY` and `GATE_PROBE_QUERY` so they cannot drift):
  - `state`, `updatedAt`, `headRefOid`, `mergeable`
  - `commits(last: 1).nodes[0].commit`:
    - `oid`
    - `statusCheckRollup { state contexts { totalCount checkRunCountsByState { state count } statusContextCountsByState { state count } } }`
    - `checkSuites(last: 100) { totalCount pageInfo { hasPreviousPage } nodes { databaseId status conclusion updatedAt } }`
    - `status { contexts { context state createdAt } }` (catches legacy `StatusContext` re-posts with new `createdAt`)
  - `reviewThreads(first: 100) { totalCount pageInfo { hasNextPage } nodes { id isResolved comments(last: 1) { totalCount nodes { id state } } } }` (includes comment `state` so a draft review comment moving `PENDING -> SUBMITTED` invalidates the fingerprint without relying on `PR.updatedAt`)
  - `reviews(last: 1) { totalCount nodes { id state } }`
  - `comments(last: 1) { totalCount nodes { id } }`
  - Local deferral/rerun signature (`deferredRuns` + `heldChecks` + `rerunChecks`) so a newly deferred or re-run check cannot be masked by an earlier fingerprint.
- For closed/merged PRs (`state !== 'OPEN'`), the fingerprint collapses to the closed state (`closed:<STATE>`) so reopened PRs (`OPEN`) immediately mismatch and fall through to Stage 2 while closed/merged PRs with >100 threads still short-circuit cleanly.
- **Fail-closed conditions (never short-circuit, always fall through to Stage 2):**
  - `reviewThreads.pageInfo.hasNextPage === true` or `checkSuites.pageInfo.hasPreviousPage === true` (>100 threads or >100 suites);
  - Previous Stage 2 read had `partial !== undefined`, `hasUnknownReplies === true`, `snapshot.deferred > 0`, or `page1Probeable === false` (stores `probeFingerprint: undefined`);
  - Probe query returns an unsupported-field GraphQL error (older GHES fallback — switches Stage 2 directly to `PR_QUERY_LEGACY` and persists `legacySchema: true` on the cursor so subsequent ticks skip Stage 1 with zero rejected calls);
  - Any fingerprint mismatch or unreported `abandonedFix`.
- **Short-circuit hit (unchanged):**
  - Re-checks task ownership and `fixInFlight` (matching Stage 2 TOCTOU guards).
  - Determines `settled`: `probe.state !== 'OPEN'`, or (`probe.mergeable !== 'UNKNOWN'`, no pending `CheckRun`/`StatusContext`/`CheckSuite`, and no `deferredRuns`).
  - While CI is active (`!settled`), keeps `backoff` cleared (probes every `every` minutes at 1 point/tick so CI failures wake immediately).
  - When settled on a scheduled tick (`session !== ''`):
    - Normal idle (`every = 2m`): quiet#1 → `2m` (no skip yet, waits for consecutive unchanged), quiet#2 → `4m` (skip 1 tick), quiet#3+ → `8m` cap (skip 3 ticks).
    - Waiting for human (`state.needsHuman.length > 0` or `cursor.stopped !== null`): quiet#1 → `4m`, quiet#2+ → `8m` cap (intentional latency/API tradeoff: a human reply landing inside the backoff window is picked up once the 4m/8m window elapses or immediately on manual refresh).
  - Touches `checkedPath` via `markChecked(paths.checkedPath)` and exits without running Stage 2.

#### Stage 2: Full `PR_QUERY` Fallback (and Older GHES `PR_QUERY_LEGACY`)

Runs on cold start (`cursor === null`), probe mismatch, non-probeable large PR (>100 threads/suites), unsupported probe schema, or pending `abandonedFix`. Adds zero-cost metadata fields (`updatedAt`, `totalCount`, `checkRunCountsByState`, `statusContextCountsByState`, `checkSuites.status/updatedAt`, `commit.status`) to `PR_QUERY` so Stage 2 computes `probeFingerprint` directly from its own response with 0 extra API calls. When an older GHES host rejects any of those newer fields, `fetchPrData` retries once with the exact pre-PR `PR_QUERY_LEGACY`, omits `probeFingerprint`, and persists `legacySchema: true` on the gate cursor so subsequent ticks run `PR_QUERY_LEGACY` directly at base cost with zero rejected requests. `PR_REPLY_QUERY` and all page-2+ pagination queries (`SUITES_PAGE_QUERY`, `THREADS_PAGE_QUERY`) stay on the legacy field set directly so they incur zero schema rejections on older GHES hosts. Legacy test fixtures omitting `updatedAt` yield `probeFingerprint: undefined`, preserving 100% compatibility.

### 3.3 `reply.ts` Lightweight PR Fetch & Batched Live Thread Recheck

1. **On-demand checks/suites fetch:**
   - Extend `fetchPrData(target, replyCheck, deadline, { includeChecks })` (default `includeChecks: true`) with `PR_REPLY_QUERY`, which omits `commits(last: 1) { ... statusCheckRollup ... checkSuites ... }` and skips all check/suite pagination loops.
   - In `replyLocked()`, compute `needsChecks = plan.handledChecks.some((k) => keyHead(k) === head && !knownChecks.has(k))`.
   - Pass `{ includeChecks: needsChecks }` to `fetchPrData()`, and only compute `heldKeys(pr, state)` when `needsChecks` is true.
   - When `plan.handledChecks` is empty (or contains only stale-head / already-handled / syntactically invalid keys), `reply` performs 0 check/suite fetches and 0 check/suite pagination calls while keeping every validation branch (`keyHead` format check, head-mismatch `ignoredChecks`, `handledConflict`, `pendingPosts`, `offer.threads/comments/untrusted`) identical.
2. **Batched `nodes(ids: [...])` pre-resolve recheck:**
   - When `resolveCandidates` has multiple threads with resolved initial IDs, fetch them in chunks of up to 50 via `RECHECK_REVIEW_THREADS_QUERY` (`query($ids: [ID!]!) { nodes(ids: $ids) { ... on PullRequestReviewThread { ... } } }`) using `gh('api', 'graphql', '-f', ..., '-f', 'ids[]=...')`.
   - Single-thread plans continue using single-node `fetchLiveThread(id)`.
   - **Per-thread fail-closed isolation:**
     - On a clean batch response (`!errors`, `nodes.length === ids.length`), each thread independently runs the exact same live guard function (`evaluateLiveThreadGuards`: ID/PR/repo/root match, `OPEN`, `headRefOid === head`, `!isResolved`, `!hasPreviousPage`, own reply bodyHash match, no new unhandled trusted comment).
     - On a per-node lookup GraphQL error (e.g., one deleted thread causing GitHub `NOT_FOUND` at `path: ["nodes", idx]`, which makes `gh api graphql` exit 1 with JSON `errors`), fall back to per-thread `fetchLiveThread(id)` for that chunk so one deleted thread cannot block valid sibling threads.
     - On a global GraphQL error (`RATE_LIMITED`, `INTERNAL`) or a pure transport error, fail closed (`recheck_failed`) for the chunk without amplifying an outage or rate limit into `N` failing calls.
     - On a transient mutation error (e.g. HTTP 502) for a thread, retry at most once after running a fresh single-thread `fetchLiveThread(id)` and re-running all live guards.

## 4. Design Decisions & Rationale

- **GraphQL 1-point probe over REST `/pulls/{n}` ETag:** GitHub's REST `/repos/{o}/{r}/pulls/{n}` ETag and `updated_at` do **not** reflect check run / check suite completions, check suite `STARTUP_FAILURE`, or review thread resolve/unresolve flips. A single 1-point `GATE_PROBE_QUERY` covers PR state, mergeability, all check run and commit status state counts, check suites, legacy commit status `createdAt`, all review threads (up to 100), latest review, and latest issue comment in one round-trip.
- **Time-based backoff (`nextRemoteCheckAt`) over tick counters:** Survives laptop sleep and missed cron ticks without wasting skipped fires once the backoff window has already elapsed, while cron jitter grace (`15s`, clamped to `every / 4`) prevents accidental overshoot.
- **Shared serializer for `PR_QUERY` and `GATE_PROBE_QUERY` fingerprints:** Eliminates cold-start double fetch (Stage 2 computes the baseline fingerprint directly) and makes cross-query drift structurally impossible.
- **Chunked `nodes(ids: [...])` via `gh` `-f ids[]=...`:** Keeps reads on `gh()` (with automatic transient 5xx retry) separated from non-retried write mutations on `ghWithInput()`, and respects GitHub's 100-node limit with a conservative batch size of 50.

## 5. Constraints, Risks, and Mitigations

| Risk                                                                            | Mitigation                                                                                                                          |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Missing a 2nd CI failure while a 1st already failed                             | `checkRunCountsByState` / `statusContextCountsByState` track exact per-state counts (`FAILURE: 1 -> 2`, `IN_PROGRESS: 1 -> 0`)      |
| Missing a fast re-run failing again within 2m or `STARTUP_FAILURE`              | `checkSuites(last: 100)` fingerprints `(databaseId, status, conclusion, updatedAt)`                                                 |
| Missing legacy `StatusContext` re-post with newer `createdAt`                   | `commit.status.contexts` fingerprints `(context, state, createdAt)`                                                                 |
| Missing thread unresolve or delete+add comment                                  | `reviewThreads` fingerprints `(id, isResolved, totalCount, lastCommentId)`; `reviews`/`comments` fingerprint `(totalCount, lastId)` |
| PR with >100 threads or >100 check suites                                       | Fail-closed: `pageInfo.hasNextPage` / `hasPreviousPage` disables short-circuit and runs Stage 2                                     |
| Deferred gate output (`shown.deferred > 0`) or `replyUnknown` or `partial` read | Disables `probeFingerprint` so next tick runs Stage 2                                                                               |
| `status` / Web Shell marking backed-off watch as `idle`                         | Skipped ticks still call `markChecked(paths.checkedPath)`                                                                           |
| One deleted thread in batch `nodes(ids: [...])` failing sibling threads         | Per-node lookup errors (`NOT_FOUND`) fall back to per-thread `fetchLiveThread`; global `RATE_LIMITED`/transport errors fail closed  |
| Token leakage via `gh auth token`                                               | `stdio: ['ignore', 'ignore', 'pipe']` discards stdout directly to `/dev/null`                                                       |

## 6. Validation Plan & Acceptance Criteria

- **Unit tests:**
  - `gh.test.ts`: `ensureLocalAuth` env-var fast path (github.com, `*.ghe.com`, GHE Server), `gh auth token --hostname <host>` local check with `stdout: 'ignore'` and keyring retry, `ENOENT` no-retry, `isGhAuthError`, and unchanged `ensureAuthenticated` behavior.
  - `gate-probe.test.ts`: byte-for-byte fingerprint equality between `PR_QUERY` and `GATE_PROBE_QUERY`; zero-miss sensitivity for every single PR/CI/thread/comment/status mutation; fail-closed guards (>100 threads/suites, `partial`, `deferred`, `replyUnknown`, unsupported GHES field); idle backoff ladder (`2m -> 4m -> 8m` cap), `needsHuman` acceleration, pending-CI suppression, cron jitter grace, backwards clock guard, state-change & manual-probe reset, and `checkedPath` freshness on skipped ticks.
  - `reply.batch.test.ts`: `includeChecks: false` vs `true` dispatch, 5-thread batch recheck in 1 GraphQL call, per-thread independent guards, partial `NOT_FOUND` fallback isolation, transport error fail-closed, >50 thread chunking, and single-thread live recheck on 502 retry.
- **Integration tests (`fake-gh.mjs` + real git):**
  - Existing `chain.integration.test.ts` passes with 0 `gh auth status` calls.
  - New `api-budget.integration.test.ts` quantitatively verifies:
    - 0 `auth status` calls across full round + gate ticks;
    - Unchanged gate ticks execute 1-point `GATE_PROBE_QUERY` (0 full `PR_QUERY` calls);
    - Backed-off idle ticks execute 0 `gh` calls while `status` continues reporting `checkedRecently: true`;
    - `reply` omits `commits`/`statusCheckRollup`/`checkSuites` when `handledChecks` is empty and batches multi-thread resolve rechecks into 1 `nodes(ids: [...])` call.
- **Build & static gates:** `npm run build`, `npm run typecheck`, ESLint, Prettier, TS file-size ratchet, and test-file-size check all pass.
