# Watch and Fix Optimization — Slice 3: Daemon Central PR Watch Driver, Global Concurrency Gate, and Post-Merge Safe Closeout

[中文](./2026-12-15-watch-and-fix-s3-central-scheduler-closeout.zh-CN.md)

- **Status:** In Progress
- **Date:** 2026-12-15
- **Scope:** Slice 3 of the Web Shell Watch and Fix optimization series (daemon-side central scheduler, concurrency gate, post-merge closeout engine, and process-global fleet REST routes)

---

## 1. Problem Statement

Production observations on high-concurrency local daemons (20–30 concurrent open PRs across multiple workspaces) revealed three structural bottlenecks in the current `/autofix-pr --watch` execution model:

1. **Resident session pinning and duplicate polling:** Each `/autofix-pr --watch` registers a 2-minute `durable` cron bound to its session. `scheduled-task-keepalive` permanently pins every watched session in memory (blocking idle reaping), runs into the per-session single-task limit (`session_already_bound`), and duplicates GitHub API polling that the daemon's batched GraphQL PR watch observer (`pr-watch-observation.ts` + `pr-watch-drain.ts`) already performs.
2. **Unbounded repair concurrency:** There is no daemon-wide concurrency cap across active autofix rounds. Upstream `main` pushes or CI flakes can wake dozens of PRs simultaneously, triggering parallel TypeScript builds, Vitest suites, and Docker runs that saturate host CPU and exhaust Linux's default `8192` `inotify` watch limit.
3. **Incomplete post-merge closeout:** When a watched PR transitions to `merged`, the current flow only stops watching. It does not re-enumerate last-minute unresolved review threads (which frequently land seconds before merge), does not immediately sync the session's persisted PR binding state to `merged`, and does not safely detach clean dedicated linked worktrees from the merged branch.

---

## 2. Goals & Non-Goals

### Goals

- Introduce a process-global **autofix concurrency gate** (`autofix-concurrency-gate.ts`) enforcing a configurable concurrency limit (`serve.autofixPr.maxConcurrentRounds`, integer `1..16`, default `2`), per-PR deduplication across running and queued entries, global pause/resume control, and timeout/exception-safe idempotent lease release.
- Introduce a **daemon central PR watch driver** (`autofix-central-driver.ts`) wired into the existing `pr-watch-observation` / `pr-watch-drain` pipeline under `serve.autofixPr.centralDriver` (default `false` for conservative rollout):
  - Quiet PRs observed by the configured central driver hold **0 resident ACP sessions**; this slice does not remove the legacy per-session durable watch crons created by `/autofix-pr --watch` (owned by Slices 1 & 2), so operators enabling `centralDriver` alongside legacy crons must disable those crons separately.
  - Actionable PR changes (`ci_failure`, `merge_conflict`, `head_change`, `review_change`, `state_change`) acquire a bounded concurrency slot, strictly verify workspace trust and active runtime generation, wake/restore the owning session on demand (honoring `wakeDormant`), deliver an idempotent autofix round prompt, keep the pending transition deferred until prompt admission lands, and release the slot when the turn settles (or on error/timeout).
- Introduce a **post-merge safe closeout engine** (`autofix-post-merge-closeout.ts`) governed by `serve.autofixPr.onMerged` (`'notify_only' | 'safe_closeout'`, default `'notify_only'`):
  - Re-enumerates unresolved `reviewThreads` via GitHub GraphQL (preserving error visibility — never masquerading enumeration failures as `0`).
  - Synchronizes the session's persisted `.pr.json` binding state to `merged` and invalidates the workspace session list cache.
  - Only in `safe_closeout` mode and only after proving the target directory is a clean, dedicated linked worktree (never dirty, never the main checkout, never a mismatched or base branch), detaches `HEAD` to `refs/remotes/origin/<base>` and records branch cleanup guidance (or optionally deletes the local branch with OID-pinned `git update-ref -d` after re-verifying no worktree holds it, and deletes the `origin` branch with `--force-with-lease` only when it still points at that same OID).
- Expose **process-global fleet REST routes** (`autofix-pr-fleet.ts`) aligned with the Slice 4 Web Shell contract:
  - `GET /autofix-pr/fleet`
  - `POST /autofix-pr/fleet/pause`
  - `POST /autofix-pr/fleet/resume`

### Non-Goals

- Modifying `/autofix-pr` CLI command/skill files (`packages/cli/src/commands/autofix-pr/**`, `packages/core/src/tools/autofix-pr.ts`, `SKILL.md`) — owned by Slices 1 & 2.
- Modifying `packages/cli/src/serve/routes/autofix-pr-watches.ts` — avoids overlap with open PR `#20495`.
- Modifying `packages/web-shell/**` or `SERVE_CAPABILITY_REGISTRY` (whose `ServeFeature` type is exhaustively checked in `packages/web-shell/client/daemon/chat-capabilities.ts`) — capability advertisement and Web Shell UI consumption are owned by Slice 4.

---

## 3. Configuration Contract (`serve.autofixPr`)

`serve.autofixPr` is an **operator-only** setting (added to `WORKSPACE_RESTRICTED_SETTINGS` and ignored in workspace settings by `fast-path-settings.ts`). An untrusted or project-level `.qwen/settings.json` must never raise host concurrency, enable autonomous central dispatch, or opt into worktree detach/branch deletion.

| Key                                   | Type    | Default         | Valid Range / Values               | Notes                                                                                                                                                                                                     |
| ------------------------------------- | ------- | --------------- | ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `serve.autofixPr.maxConcurrentRounds` | integer | `2`             | `1..16`                            | Invalid / out-of-range values warn and fall back to `2`.                                                                                                                                                  |
| `serve.autofixPr.centralDriver`       | boolean | `false`         | `true \| false`                    | Conservative opt-in; when `true`, daemon central driver consumes PR watch events and runs bounded rounds. Does not remove legacy per-session durable watch crons (Slices 1 & 2).                          |
| `serve.autofixPr.onMerged`            | string  | `'notify_only'` | `'notify_only' \| 'safe_closeout'` | Conservative default; `'notify_only'` re-enumerates threads, syncs binding state, and notifies the owning session; `'safe_closeout'` additionally enables clean linked-worktree detach.                   |
| `serve.autofixPr.deleteMergedBranch`  | boolean | `false`         | `true \| false`                    | Only honored when `onMerged === 'safe_closeout'`; after verified detach deletes the local branch via pinned OID, and the `origin` branch only if it still points at that same OID (`--force-with-lease`). |

Schema metadata lives in `packages/cli/src/config/serve-autofix-pr-schema.ts` and is referenced by `settingsSchema.ts` to keep `settingsSchema.ts` within the file-size ratchet. When the operator never supplies a `serve.autofixPr` object, `resolveAutofixPrConfig` returns `configured: false` and no central driver is constructed, so an unconfigured daemon sees zero new closeout traffic or autonomous scheduling. `maxConcurrentRounds` is declared as an `integer` with `minimum: 1` and `maximum: 16` in the generated settings schema.

---

## 4. Architecture & Module Design

### 4.1 Global Concurrency Gate (`packages/cli/src/serve/server/autofix-concurrency-gate.ts`)

- Maintains an in-memory map of active leases (`running`) and a FIFO queue (`queued`), indexed by canonical `prKey` (`host/owner/repo#number`).
- **Deduplication:** Submitting a `prKey` that is already in `running` or `queued` coalesces in place without creating duplicate queue entries. A queued item preserves its FIFO position while refreshing its metadata/runner if updated.
- **Pause/Resume:**
  - `pause()` sets `paused = true` idempotently. Running rounds continue to completion; no queued rounds are dispatched while paused.
  - `resume()` sets `paused = false` idempotently and immediately drains queued entries in FIFO order up to `maxConcurrentRounds - running.size`.
- **Safe release:** Every running entry carries a unique `leaseToken` and an unref'd safety timeout (`leaseTimeoutMs`, default 30 minutes). `release()` is strictly idempotent and token-checked so a late/duplicate release can never drop a successor lease for the same `prKey`. Both synchronous throws and rejected promises release the lease inside `finally` and pump the queue. **Lease-timeout trade-off:** if a safety lease expires while a pathological turn is still running, the slot is released and the queue advances, so peak concurrency can transiently exceed `maxConcurrentRounds` and the fleet snapshot under-reports that orphaned turn; the expiry is reported through `onLeaseExpired` (daemon stderr logging). This is intentional — a permanently wedged slot is worse than a bounded overrun. A separate per-`prKey` runner fence keeps deduplicating requests for that PR until the orphaned runner's own `finally` settles, so a second concurrent round for the same PR cannot start while the first turn is still active.
- **Snapshot (`getSnapshot()`):** Returns a cloned, immutable-to-caller view matching the `GET /autofix-pr/fleet` response schema (`v: 1`, `paused`, `maxConcurrentRounds`, `centralDriverEnabled`, `running[]`, `queued[]`).

### 4.2 Daemon Central PR Watch Driver (`packages/cli/src/serve/server/autofix-central-driver.ts`)

- Consumes observation/drain state from `pr-watch-drain.ts` via a minimal optional hook on `PrWatchDrainDeps`.
- **Zero resident sessions for quiet PRs:** When no actionable transition or review/thread change occurs, the driver neither restores sessions nor holds durable cron keepalives.
- **Actionable event classes:**
  - `ci_failure`, `merge_conflict`, `head_change`, `state_change` from `pr-watch-observation` pending entries;
  - `review_change` detected from substantive review deltas only: `reviewDecision` becoming `changes_requested`, or a strictly higher positive `unresolvedReviewThreads` count when both observations have a known positive count. The persisted cursor is two-valued (known-positive vs absent/unknown, because the store persists both an observed zero and an unknown count as absent), so a first observed positive count or a 0→1 transition is seeded silently rather than treated as actionable; it deliberately ignores `latestComment.id` / `commentsChangedAt` so the round's own posted comment or an unstable comment timestamp cannot self-trigger. The cursor advances only after prompt delivery or a permanent refusal, so transient failures retry instead of being lost. Pending entries likewise stay deferred until admission actually lands (wake unavailable/gone/transient refusal retries on a later tick); gone sessions are remembered for one hour so the next drain tick re-resolves to the next binder.
- **Idempotency & settlement:** Delivered events are tracked in a bounded in-memory ring keyed by `(prKey, sessionId, fingerprint)` and forwarded with a deterministic `idempotencyKey` to `admitSessionPrompt`. The gate lease stays held until the admitted turn's `settled` promise resolves (bounded by `leaseTimeoutMs`), ensuring concurrency caps govern real build/test turns rather than sub-millisecond prompt enqueue calls. After admission, any temporary wake client attachment is detached (`release()`) so the session remains eligible for idle reaping once the turn ends. Generation is re-asserted after wake: if the runtime retires while waking, the round is abandoned and the slot released without delivering a prompt.
- **Workspace trust & runtime isolation (fail-closed):**
  - Resolves workspaces strictly by exact workspace selector/cwd in `WorkspaceRegistry` — **never falls back to `registry.primary`**.
  - Rejects `unknown` (`workspace_not_found`), `untrusted` (`workspace_untrusted`), `draining`/`transitioning`/`blocked` (`workspace_draining` / `workspace_runtime_unavailable`), `removed` (`workspace_removed`), and (when `wakeDormant: false`) `session_dormant` states both **before enqueue** and **after acquiring a concurrency slot** (guards against state changes while waiting in the queue).
  - Asserts `runtime.generationGuard?.assertOpen()` before waking a session and before admitting a prompt.
- **Post-merge handling without blocking the drain tick:** Closeout is dispatched asynchronously (never awaited inline by `handlePrWatchState`), so a slow GitHub/git closeout cannot stall other PRs on the drain tick. Under `centralDriver: true` with `onMerged: 'notify_only'`, the merged `state_change` entry is not swallowed: the driver runs closeout, then admits one bounded notification prompt to the owning session containing the bounded unresolved-thread details, and only marks the pending entry handled after that admission lands. Safe closeout keeps merged `state_change` entries deferred until the closeout memo commits; closeout reports with `error` sub-results are not memoized so a later tick retries them.
- **Activation wiring in `pr-watch-deps.ts` & `pr-watch-drain.ts`:**
  - When `centralDriver` is enabled, `pr-watch-deps.ts` enables `drainEnabled`, subscribes to all four core transition types (`ci_failure`, `merge_conflict`, `state_change`, `head_change`) even if `serve.sessionPrWatch.events` is empty, and routes pending entries through the central driver so they are never double-delivered by the unbounded legacy drain path. Unclassified entries are dropped rather than falling through to legacy only on complete scans where the driver actually ran; partial binding scans or ticks where every binder is excluded by gone/rejoin windows keep the entry deferred so transitions are not lost while a workspace or binder returns.
  - When `onMerged === 'safe_closeout'` is enabled without `centralDriver`, `state_change` observation and drain remain active so merged PRs still trigger closeout; drain consults the actual subscription so forced-but-unsubscribed events are dropped instead of reaching the legacy single-winner delivery, while genuinely subscribed `state_change` entries still deliver as before.
  - **Default-path scope:** when `serve.autofixPr` is not configured (`configured: false`), the driver is not constructed and both drain behavior and event sets remain exactly the legacy subscription. With an explicitly configured `serve.autofixPr` (`centralDriver: false`, `onMerged: 'notify_only'`), autonomous repair rounds and worktree detach/branch deletion stay off; if the daemon's PR watch drain is active, a merged transition performs the conservative notify-only closeout — GraphQL unresolved-thread re-enumeration, `.pr.json` binding sync to `merged`, and (under `centralDriver: true`) a notification prompt with thread details.
  - **Single-owner watch directory:** enabling `centralDriver` or `safe_closeout` routes observation/drain through the shared global `pr-watch` directory (one owner record per `$HOME`), so only one owning daemon per `$HOME` can observe and drain those PR transitions; `createPrWatchDeps` logs a one-time startup warning stating this requirement.

### 4.3 Post-Merge Safe Closeout Engine (`packages/cli/src/serve/server/autofix-post-merge-closeout.ts`)

Triggered when either the central driver or `pr-watch-drain`'s `state_change` handling observes a PR transition to `merged` (deduplicated per `(prKey, workspaceCwd)`):

1. **Unresolved review-thread re-enumeration:** Queries GitHub GraphQL (`reviewThreads`, paginated up to 10 pages of 100 threads, skipping `PENDING` draft reviews and resolved threads) via `execTrackedGhSubprocess` using workspace-scoped `ghEnv(env)`. Missing `pageInfo` or non-boolean `hasNextPage` fails loudly; `hasNextPage` without an `endCursor` is reported as `truncated: true`. Non-zero exits surface GraphQL `errors[].message` from stdout when present, and timeouts report the 15-second `gh` budget. Any failure is reported explicitly (`unresolvedThreadsStatus: 'error'`) rather than masked as `0`.
2. **Session PR binding synchronization:** Under the workspace's `assertGenerationOpen()` and optional `archiveCoordinator.runSharedMany([sessionId], ...)`, updates the session's `.pr.json` binding entry to `state: 'merged'` with `activity: null` (clearing stale comment/check activity) via `updateSessionPrStates` (refusing to resurrect a vanished sidecar), then invalidates the workspace session list cache and calls `runtime.bridge.markSessionCatalogChanged()`. Closeout details (bounded unresolved-thread lines and suggested cleanup command) are logged through `onCloseoutComplete` and included in the `notify_only` notification prompt. Closeout reports with any `error` sub-result (`unresolvedThreadsStatus`, `bindingSync`, `worktreeCloseout`, or `branchCleanup`) are not memoized and are retried on a later tick; refused closeouts (for example `dirty_worktree`, `main_checkout_refused`, `pr_head_sha_missing`) are memoized as terminal for the daemon lifetime to avoid unbounded retries.
3. **Linked worktree safe detach (`safe_closeout` mode only):**
   - Verifies workspace runtime is active, trusted, and generation-open. Closeout is deduplicated per `(prKey, workspaceCwd)` (a second session for the same merged PR in the same workspace does not repeat a destructive closeout).
   - Resolves the target worktree from the caller's explicit path or, for a dormant/archived session, from its persisted `<sessionId>.worktree.json` sidecar (ignoring a sidecar whose recorded workspace does not match the runtime workspace); `pr-watch-deps` wires the same persisted fallback into `resolveSessionWorktreePath`.
   - Proves the target directory is the worktree root and a **dedicated linked worktree**, **never the main checkout**: `git rev-parse --show-prefix` must be empty, and `git worktree list --porcelain -z` (via the core `listGitWorktrees` helper, NUL-delimited so newline paths cannot forge records) must list the target as a non-main entry.
   - Verifies branch identity via `git symbolic-ref --quiet --short HEAD`:
     - Already detached → skip (`already_detached`).
     - Matches `baseRefName` / `main` / `master` → refuse (`protected_base_branch`).
     - When `headRefName` is known and differs from current branch → refuse (`branch_mismatch`).
   - Pins the current branch OID via `git rev-parse --verify refs/heads/<branch>` and requires it to equal the observed merged PR head SHA (`expectedHeadSha`, passed from `PrWatchState.headSha`). Missing SHA refuses with `pr_head_sha_missing`; a branch tip ahead of the merged commit refuses with `branch_not_at_merged_head` before any checkout or ref deletion.
   - Verifies clean tree via `git --no-optional-locks status --porcelain=v1 --untracked-files=all`: any modified, staged, conflicted, or untracked entry refuses immediately (`dirty_worktree`).
   - Validates `baseRefName` via `git check-ref-format --branch`, fetches with an explicit destination refspec (`+refs/heads/<base>:refs/remotes/origin/<base>`) so narrowed/single-branch clones still materialize the tracking ref, and reports a fetch failure as an `error` (`base_fetch_failed`) rather than silently detaching to a stale local tracking ref; resolves `refs/remotes/origin/<baseRefName>` (fail-closed if absent), and detaches to the pinned base OID (`git checkout --detach <baseOid>`) as an isolated step after a dedicated generation re-check (`workspace_generation_closed` refusal, never misreported as a git checkout error). Then verifies `HEAD` is detached at that OID.
   - Records branch cleanup advice (`status: 'advised'`, `pinnedOid`, suggested command). Only when `deleteMergedBranch === true` does it re-assert the generation guard before deleting, independently verify via the `-z` worktree list that no worktree checks out the branch, re-verify the branch still points to `pinnedOid`, execute `git update-ref -d refs/heads/<branch> <pinnedOid>`, verify local deletion, and if `origin` still holds `refs/heads/<branch>` at `pinnedOid` (re-asserting the generation guard first), execute `git push --no-verify origin --force-with-lease=refs/heads/<branch>:<pinnedOid> :refs/heads/<branch>` and re-verify via `git ls-remote`.

### 4.4 Process-Global Fleet REST Routes (`packages/cli/src/serve/routes/autofix-pr-fleet.ts`)

| Route                           | Ownership Scope  | Rate-Limit Tier | Response                                                                                                         |
| ------------------------------- | ---------------- | --------------- | ---------------------------------------------------------------------------------------------------------------- |
| `GET /autofix-pr/fleet`         | `process-global` | `read`          | `200` `{ v: 1, paused, maxConcurrentRounds, centralDriverEnabled, running, queued }` (`Cache-Control: no-store`) |
| `POST /autofix-pr/fleet/pause`  | `process-global` | `mutation`      | `200` `{ ok: true, paused: true }`                                                                               |
| `POST /autofix-pr/fleet/resume` | `process-global` | `mutation`      | `200` `{ ok: true, paused: false }`                                                                              |

- Mounted inside `createServeApp` after `bearerAuth` so all three routes inherit daemon authentication and CORS protections; they are registered **only** when the caller injects a shared fleet controller (`deps.autofixFleet`). A `createServeApp` caller without one (e.g. a joined-runtime host) exposes no disconnected dummy fleet surface (requests return `404`).
- Normalized route labels are added to `packages/cli/src/serve/server/telemetry.ts` so slow-route monitoring attributes them accurately.
- Documented in `docs/developers/qwen-serve-protocol.md` (prose section, keeping OpenAPI SDK-bound table invariants intact).

---

## 5. Security & Trust Boundaries

- **Operator-only configuration:** `serve.autofixPr` is blocked in workspace settings (`WORKSPACE_RESTRICTED_SETTINGS` + `fast-path-settings.ts`).
- **No ambient `process.env` reads in serve modules:** All new modules accept `env` via dependency injection, honoring `process-env-guard.test.ts`.
- **No primary runtime fallback:** Unknown, untrusted, draining, transitioning, blocked, or removed workspaces fail closed with explicit codes and never fall back to `registry.primary`.
- **Safe git execution:** Every `git` invocation uses `execFile` (no shell interpolation), `NO_EXEC_CONFIG`, explicit timeouts, full ref prefixes (`refs/heads/...`, `refs/remotes/origin/...`), and `gitEnv` / `gitRemoteEnv`.

---

## 6. Acceptance Criteria

1. With `maxConcurrentRounds = 2` and 6 simultaneous PR triggers, `GET /autofix-pr/fleet` reports `running.length === 2` and `queued.length === 4`.
2. Duplicate triggers for an already running or queued `prKey` coalesce without adding duplicate entries.
3. `POST /autofix-pr/fleet/pause` freezes subsequent dispatches while allowing running rounds to finish cleanly; `POST /autofix-pr/fleet/resume` drains queued PRs in order respecting `maxConcurrentRounds`.
4. Quiet PRs observed by the configured central driver trigger zero session restores and hold 0 resident sessions; legacy per-session watch crons are owned by Slices 1 & 2 and out of scope here.
5. Unknown, untrusted, draining, and removed workspaces are rejected fail-closed and never touch `registry.primary`.
6. On PR merge in `safe_closeout` mode, head SHA mismatch/missing fails before mutation, unresolved review threads are re-enumerated, `.pr.json` state updates to `merged` with stale activity cleared, a clean dedicated linked worktree (including a newline path or dormant-session sidecar target) detaches to the pinned `origin/<base>` OID, and a dirty worktree or main checkout is refused untouched.
7. With unconfigured `serve.autofixPr`, no central driver is constructed and no new closeout traffic occurs; with `centralDriver: true` and `onMerged: 'notify_only'`, a merged PR delivers one notification prompt containing unresolved-thread details and only then marks the pending transition handled; pending entries stay deferred across wake failures and gone binders resolve to the next binder.
8. All new and affected unit tests, `npm run build`, `npm run typecheck`, ESLint, Prettier, settings schema check, and file-size guards pass.
