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
  - Quiet PRs hold **0 resident ACP sessions** (no `scheduled-task-keepalive` pinning).
  - Actionable PR changes (`ci_failure`, `merge_conflict`, `head_change`, `review_change`, `state_change`) acquire a bounded concurrency slot, strictly verify workspace trust and active runtime generation, wake/restore the owning session on demand, deliver an idempotent autofix round prompt, and release the slot when the turn settles (or on error/timeout).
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
| `serve.autofixPr.centralDriver`       | boolean | `false`         | `true \| false`                    | Conservative opt-in; when `true`, daemon central driver consumes PR watch events and runs bounded rounds.                                                                                                 |
| `serve.autofixPr.onMerged`            | string  | `'notify_only'` | `'notify_only' \| 'safe_closeout'` | Conservative default; `'safe_closeout'` enables clean linked-worktree detach.                                                                                                                             |
| `serve.autofixPr.deleteMergedBranch`  | boolean | `false`         | `true \| false`                    | Only honored when `onMerged === 'safe_closeout'`; after verified detach deletes the local branch via pinned OID, and the `origin` branch only if it still points at that same OID (`--force-with-lease`). |

Schema metadata lives in `packages/cli/src/config/serve-autofix-pr-schema.ts` and is referenced by `settingsSchema.ts` to keep `settingsSchema.ts` within the file-size ratchet.

---

## 4. Architecture & Module Design

### 4.1 Global Concurrency Gate (`packages/cli/src/serve/server/autofix-concurrency-gate.ts`)

- Maintains an in-memory map of active leases (`running`) and a FIFO queue (`queued`), indexed by canonical `prKey` (`host/owner/repo#number`).
- **Deduplication:** Submitting a `prKey` that is already in `running` or `queued` coalesces in place without creating duplicate queue entries. A queued item preserves its FIFO position while refreshing its metadata/runner if updated.
- **Pause/Resume:**
  - `pause()` sets `paused = true` idempotently. Running rounds continue to completion; no queued rounds are dispatched while paused.
  - `resume()` sets `paused = false` idempotently and immediately drains queued entries in FIFO order up to `maxConcurrentRounds - running.size`.
- **Safe release:** Every running entry carries a unique `leaseToken` and an unref'd safety timeout (`leaseTimeoutMs`, default 30 minutes). `release()` is strictly idempotent and token-checked so a late/duplicate release can never drop a successor lease for the same `prKey`. Both synchronous throws and rejected promises release the lease inside `finally` and pump the queue. **Lease-timeout trade-off:** if a safety lease expires while a pathological turn is still running, the slot is released and the queue advances, so peak concurrency can transiently exceed `maxConcurrentRounds` and the fleet snapshot under-reports that orphaned turn; the expiry is reported through `onLeaseExpired` (daemon stderr logging). This is intentional — a permanently wedged slot is worse than a bounded overrun.
- **Snapshot (`getSnapshot()`):** Returns a cloned, immutable-to-caller view matching the `GET /autofix-pr/fleet` response schema (`v: 1`, `paused`, `maxConcurrentRounds`, `centralDriverEnabled`, `running[]`, `queued[]`).

### 4.2 Daemon Central PR Watch Driver (`packages/cli/src/serve/server/autofix-central-driver.ts`)

- Consumes observation/drain state from `pr-watch-drain.ts` via a minimal optional hook on `PrWatchDrainDeps`.
- **Zero resident sessions for quiet PRs:** When no actionable transition or review/thread change occurs, the driver neither restores sessions nor holds durable cron keepalives.
- **Actionable event classes:**
  - `ci_failure`, `merge_conflict`, `head_change`, `state_change` from `pr-watch-observation` pending entries;
  - `review_change` detected by comparing bounded review cursors (`reviewDecision`, `unresolvedReviewThreads`, `latestComment.id`, `commentsChangedAt`) across observations for open PRs without altering the on-disk `PrWatchState` schema. The first observation initializes the cursor silently (no cold-start storm).
- **Idempotency & settlement:** Delivered events are tracked in a bounded in-memory ring keyed by `(prKey, sessionId, fingerprint)` and forwarded with a deterministic `idempotencyKey` to `admitSessionPrompt`. The gate lease stays held until the admitted turn's `settled` promise resolves (bounded by `leaseTimeoutMs`), ensuring concurrency caps govern real build/test turns rather than sub-millisecond prompt enqueue calls. After admission, any temporary wake client attachment is detached (`release()`) so the session remains eligible for idle reaping once the turn ends.
- **Workspace trust & runtime isolation (fail-closed):**
  - Resolves workspaces strictly by exact workspace selector/cwd in `WorkspaceRegistry` — **never falls back to `registry.primary`**.
  - Rejects `unknown` (`workspace_not_found`), `untrusted` (`workspace_untrusted`), `draining`/`transitioning`/`blocked` (`workspace_draining` / `workspace_runtime_unavailable`), and `removed` (`workspace_removed`) states both **before enqueue** and **after acquiring a concurrency slot** (guards against state changes while waiting in the queue).
  - Asserts `runtime.generationGuard?.assertOpen()` before waking a session and before admitting a prompt.
- **Activation wiring in `pr-watch-deps.ts` & `pr-watch-drain.ts`:**
  - When `centralDriver` is enabled, `pr-watch-deps.ts` enables `drainEnabled`, subscribes to all four core transition types (`ci_failure`, `merge_conflict`, `state_change`, `head_change`) even if `serve.sessionPrWatch.events` is empty, and routes handled pending entries through the central driver so they are never double-delivered by the unbounded legacy drain path.
  - When `onMerged === 'safe_closeout'` is enabled without `centralDriver`, `state_change` observation and drain remain active so merged PRs still trigger closeout.
  - **Default-path scope:** with default settings (`centralDriver: false`, `onMerged: 'notify_only'`), autonomous repair rounds and worktree detach/branch deletion stay off. If the daemon's PR watch drain is already active (for example through operator-configured `serve.sessionPrWatch` events), observing a `merged` transition still performs the conservative notify-only closeout — GraphQL unresolved-thread re-enumeration and `.pr.json` binding sync to `merged` — so "no behavior change" applies to autonomous scheduling and destructive git actions, not to those conservative closeout side effects.

### 4.3 Post-Merge Safe Closeout Engine (`packages/cli/src/serve/server/autofix-post-merge-closeout.ts`)

Triggered when either the central driver or `pr-watch-drain`'s `state_change` handling observes a PR transition to `merged` (deduplicated per `(prKey, workspaceCwd)`):

1. **Unresolved review-thread re-enumeration:** Queries GitHub GraphQL (`reviewThreads`, paginated up to 10 pages of 100 threads, skipping `PENDING` draft reviews and resolved threads) via `execTrackedGhSubprocess` using workspace-scoped `ghEnv(env)`. Any failure is reported explicitly (`unresolvedThreadsStatus: 'error'`) rather than masked as `0`.
2. **Session PR binding synchronization:** Under the workspace's `assertGenerationOpen()` and optional `archiveCoordinator.runSharedMany([sessionId], ...)`, updates the session's `.pr.json` binding entry to `state: 'merged'` via `updateSessionPrStates` (refusing to resurrect a vanished sidecar), then invalidates the workspace session list cache and calls `runtime.bridge.markSessionCatalogChanged()`.
3. **Linked worktree safe detach (`safe_closeout` mode only):**
   - Verifies workspace runtime is active, trusted, and generation-open.
   - Resolves the target worktree from the caller's explicit path or, for a dormant/archived session, from its persisted `<sessionId>.worktree.json` sidecar (ignoring a sidecar whose recorded workspace does not match the runtime workspace).
   - Proves the target directory is a **dedicated linked worktree** and **never the main checkout**:
     - `git rev-parse --git-dir --git-common-dir --show-toplevel` confirms `toplevel === realpath(target)` and `realpath(gitDir) !== realpath(gitCommonDir)`.
     - `git worktree list --porcelain` confirms `target` is listed and is not entry `[0]` (the main worktree).
   - Verifies branch identity via `git symbolic-ref --quiet --short HEAD`:
     - Already detached → skip (`already_detached`).
     - Matches `baseRefName` / `main` / `master` → refuse (`protected_base_branch`).
     - When `headRefName` is known and differs from current branch → refuse (`branch_mismatch`).
   - Verifies clean tree via `git --no-optional-locks status --porcelain=v1 --untracked-files=all`: any modified, staged, conflicted, or untracked entry refuses immediately (`dirty_worktree`).
   - Pins the current branch OID via `git rev-parse --verify refs/heads/<branch>`.
   - Validates `baseRefName` via `git check-ref-format --branch`, fetches `origin <baseRefName>` (best-effort when remote is reachable), resolves `refs/remotes/origin/<baseRefName>` (fail-closed if absent), and runs `git checkout --detach refs/remotes/origin/<baseRefName>` as an isolated step, then verifies `HEAD` is detached at the target OID.
   - Records branch cleanup advice (`status: 'advised'`, `pinnedOid`, suggested command). Only when `deleteMergedBranch === true` does it independently verify no worktree checks out `refs/heads/<branch>`, re-verify the branch still points to `pinnedOid`, execute `git update-ref -d refs/heads/<branch> <pinnedOid>`, verify local deletion, and if `origin` still holds `refs/heads/<branch>` at `pinnedOid`, execute `git push origin --force-with-lease=refs/heads/<branch>:<pinnedOid> :refs/heads/<branch>` and re-verify via `git ls-remote`.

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
4. Quiet PRs trigger zero session restores and pin zero ACP sessions.
5. Unknown, untrusted, draining, and removed workspaces are rejected fail-closed and never touch `registry.primary`.
6. On PR merge in `safe_closeout` mode, unresolved review threads are re-enumerated, `.pr.json` state updates to `merged`, a clean dedicated linked worktree detaches to `origin/<base>`, and a dirty worktree or main checkout is refused untouched.
7. All new and affected unit tests, `npm run build`, `npm run typecheck`, ESLint, Prettier, settings schema check, and file-size guards pass.
