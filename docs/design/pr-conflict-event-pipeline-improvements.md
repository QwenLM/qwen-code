# PR Conflict Event & Execution Pipeline Improvements (C1–C5)

[English](pr-conflict-event-pipeline-improvements.md) | [简体中文](pr-conflict-event-pipeline-improvements.zh-CN.md)

## Status

Implemented on `feat/conflict-c1-c5-integrated` (PR #21946), synced with `origin/main`.

## Problem Statement

Live profiling of a real PR conflict event in Daemon Web Shell (`session 67aa096f`, PR `#21894`, `qwen serve 0.31.0`) exposed five compounding bottlenecks across the end-to-end conflict lifecycle:

1. **Stale worktree creation base**: `POST /session` created default worktrees from the workspace's local `HEAD` (`main` lagging `origin/main` by 404 commits), and `WorktreeStandbyPool` warmed entries on the same stale `HEAD`. New PRs opened immediately in `CONFLICTING` state.
2. **Fragmented, context-poor conflict prompts & shallow-clone blind spot**: Four separate prompt paths (`PrSuggestions.tsx`/`pr-messages.ts`, `inbox/plan.ts`, `autofix-central-driver.ts`, and manual dispatch) sent generic instructions without `baseRefName`, `headRefName`, conflicted files, behind counts, or `--diff-filter=U` guardrails. When a shallow partial clone (`blob:none`) hit disjoint shallow boundaries, `git merge origin/main` failed with `fatal: refusing to merge unrelated histories` (exit 128), costing 4 exploratory turns, while `git status --short` dumped 3,588 lines (248 KB) when only 2 files actually conflicted.
3. **~10-minute conflict detection latency**: `PATCH /session/:id/metadata` did not trigger a targeted PR refresh when binding a new PR, and `session-pr-refresh.ts` waited another full 5-minute cycle whenever GitHub returned `mergeable: UNKNOWN` on the first sweep (total observed latency: 9m 37s).
4. **Cold-cache context penalty on manual PR actions**: Switching a 329K-token session to a cheaper model before invoking a manual PR conflict fix caused a 57.3s first-step latency (0 KV cache hits) and 3.74M prompt tokens across 11 steps, because `autofix-round-precompress.ts` only ran on central-driver autofix rounds.
5. **UI/output language mismatch and missing conflict preview**: `PrSuggestionBar` injected English prompts into a Chinese session when Web Shell UI language was `en` while `general.outputLanguage` was `"中文"`, offered no pre-click conflict summary (`2 files · 404 behind` / `shallow`), and lacked an optimistic resolving state until the next PR refresh.

## Goals & Scope Boundaries

### Goals

- **C1 (Fresh Worktree Base)**: Safely upgrade clean default-branch worktrees to the local remote-tracking default branch (`origin/HEAD` → `origin/main` → `origin/master`) and keep standby pools aligned, without ever dropping local uncommitted changes or unpushed commits.
- **C2 (Unified Prompt & Shallow-Aware Preflight)**: Provide a zero-GitHub-API `git merge-tree` preflight that explicitly detects `shallow_unrelated_histories` and `partialCloneFilter`, expose it through a workspace-scoped read route (`GET /workspaces/:workspace/git/conflict-preflight`), unify conflict prompts across Inbox, Central Driver, and Web Shell `PrSuggestions`, and inject actionable execution guardrails.
- **C3 (Fast Bind & Unknown-Mergeable Refresh)**: Schedule a debounced single-PR refresh after binding a PR and bounded short-backoff retries (`20s → 60s`, max 2 attempts per head) when `mergeable` is `unknown`, without shortening the global 5-minute sweep interval.
- **C4 (Manual PR Action Pre-Compression)**: Reuse fail-open context pre-compression (regular threshold `0.65`, cold-cache model-switch threshold `0.35`, 5-minute per-session cooldown, 30s timeout) before direct manual PR fix dispatch from `PrSuggestions`, plus add typed `compactSession` methods on `DaemonClient` / `WorkspaceDaemonClient`.
- **C5 (Output-Language Prompt Alignment & Conflict Bar Summary/Optimistic State)**: Separate UI display language from model prompt language (`resolvePrPromptLanguage`), render a single-line compact conflict summary (`2 files · 404 behind` / `shallow`) on `PrSuggestionBar`, and track bounded optimistic resolving state that auto-clears on `observedAt` advancement or conflict resolution.

### Non-Goals

- Never use `git merge --allow-unrelated-histories` to bypass shallow-clone merge-base errors.
- Never inject full `git status` or full diffs into conflict prompts.
- Never reduce the global `session-pr-refresh` sweep interval (protects the shared 5,000/h GitHub REST core quota).
- Never force-upgrade a user's selected model or auto-merge PRs during conflict resolution.

## Proposed Solution & Design Decisions

### C1: Worktree Default Base Freshness (`packages/serve/src/routes/session/worktree-default-base.ts`)

- `inspectWorktreeBaseFreshness(workspaceCwd)` runs local-only git probes (`--no-optional-locks`, `NO_EXEC_CONFIG`, `GIT_NO_LAZY_FETCH=1` applied after env sanitization, 5s timeout, fail-open) to resolve `refs/remotes/origin/HEAD` (fallback `origin/main`, `origin/master`), compute `behindCount` / `aheadCount`, and detect `isShallow` / `unrelatedHistories`.
- `resolveDefaultWorktreeBase(args)` upgrades the base commit to `remoteDefaultCommit` (setting `carryDirtyState: false`) **only** when all four safety invariants hold:
  1. No explicit `worktree.baseRef` or `worktree.branch` was requested.
  2. The main checkout is on the default branch (`refs/heads/<default>`), detached at its local tip, or detached on the remote default's first-parent history without rewinding the local default. A merged side commit alone does not qualify.
  3. The main checkout is clean (`git status --porcelain --untracked-files=normal` is empty) and its index is not locked.
  4. `HEAD` is a strict ancestor of the remote default branch (`aheadCount === 0 && behindCount > 0`, not `unrelatedHistories`).
- A session records the original local branch and HEAD separately from `worktreeBase`, so the return handoff verifies local movement against the checkout the user actually left.
- `WorktreeStandbyPool` accepts an optional `baseCommit` on `warm()` / `warmForWorkspace()` and carries forward the claimed target `baseCommit` when refilling, preventing repeated stale-HEAD standby misses.

### C2: Shallow-Aware Preflight & Unified Conflict Prompt

- **Core preflight (`packages/core/src/utils/git-conflict-preflight.ts`)**: Runs `git merge-tree --write-tree --name-only --no-messages -z <baseSha> <headSha>` with strict ref validation (`isSafeGitBaseRef`), bounded file list (`maxFiles = 30`), `behindCount` / `aheadCount`, `isShallow`, and `partialCloneFilter`. Sets `GIT_NO_LAZY_FETCH=1` so partial clones never lazily fetch missing blobs; neutralizes all configured merge drivers (`merge.*.driver` including `=` and empty names, plus `merge.default`, through `GIT_CONFIG_COUNT/KEY_n/VALUE_n=false`) and custom filter commands (`filter.*.clean`/`smudge`/`process` emptied, `filter.*.required=false`) before `merge-tree` so repo-local config or `.gitattributes` cannot execute commands; the repository's `merge.renormalize` setting is preserved so EOL/text canonical merges match a normal merge; skipping custom content-filter normalization means a repository using `merge.renormalize=true` with a content-changing clean filter may see a spurious conflict, but the error direction is false-conflict only (preflight never reports clean for a conflicting merge); missing promisor objects return `status: 'unavailable', reason: 'missing_objects'`. When `merge-base` is absent or `merge-tree` reports unrelated histories on a shallow repository, returns `status: 'unavailable', reason: 'shallow_unrelated_histories'` instead of generic `'error'`.
- **Shared prompt builder (`packages/core/src/utils/pr-conflict-prompt.ts`)**: Zero-Node-dependency 6-language (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`, `ja`) prompt builder injecting branch context, behind count, bounded conflicted file list, safe shallow deepen instructions (explicitly forbidding `--allow-unrelated-histories`), `git diff --name-only --diff-filter=U` guardrail, deleted/renamed symbol reference check, targeted verification, post-push `mergeable` re-read, and no-auto-merge guardrail. Consumed by `inbox/plan.ts` and `autofix-central-driver.ts`, and mirrored without Node imports in `packages/web-shell/client/components/status-actions/pr-messages.ts`.
- **Daemon read route (`packages/serve/src/routes/workspace-git-conflict-preflight.ts`)**: `GET /workspaces/:workspace/git/conflict-preflight` (`selected-runtime` ownership, strict trust & generation guard, no primary fallback). Optional `sessionId` resolves and verifies the owned managed worktree (containment + `git-common-dir` + strict sidecar + marker + `gitdir` back-pointer) and fails closed with `400 invalid_session_worktree`.
- **SDK & Web Shell wiring**: `WorkspaceDaemonClient.getGitConflictPreflight` (`packages/sdk-typescript/src/daemon/git-conflict-preflight.ts`) is wired into `App.tsx` via `createWorkspaceConflictPreflightFetcher` (`pr-suggestion-runtime.ts`) and consumed fail-open inside `usePrSuggestions`. The fetcher resolves the Git remote matching the PR's base repository and probes `refs/remotes/<remote>/<base>`; both prompt builders only use a resolved remote ref and otherwise ask the agent to verify the PR base repository instead of assuming `origin/<base>`. When the PR head SHA is known, the checkout SHA must match. A mismatch or malformed file list leaves the original PR prompt and actions available without local hints. Preflight results are keyed by observation time so fresh observations invalidate stale base summaries; failed probes use bounded exponential backoff (3 attempts; 2s, 4s) and the preflight target follows the visible non-dismissed bar PR. Remote matching ignores explicit SSH ports, and shallow deepen hints target the resolved non-`origin` remote (`git fetch <remote> --deepen=1000`).

### C3: Fast Bind & Unknown-Mergeable Refresh (`packages/serve/src/server/session-pr-fast-refresh.ts`)

- `SessionPrFastRefreshScheduler` schedules a debounced single-PR refresh (`bindDelayMs = 6_000`) when `PATCH /session/:id/metadata` or `PATCH /workspaces/:workspace/session/:id/metadata` persists a newly bound PR.
- Whenever a single-PR refresh or periodic sweep observes an open PR with `mergeable === 'unknown'`, schedules bounded short-backoff retries (`[20_000, 60_000]` ms, max 2 attempts per `(workspace, sessionId, prNumber, headSha)`), bounded by LRU map capacity (`maxTrackedKeys = 512`), generation/draining checks, in-flight deduplication, and `.unref()` timers cleaned up on `dispose()` / `stopWatch()`.
- Error/rate-limit responses never retry and do not consume the unknown retry budget; fast refresh is restricted to trusted runtimes (matching the periodic sweep); `session-pr-refresh.ts` splits `tickRunning` from `running` so a fast refresh never suppresses a scheduled periodic sweep, and definitive periodic observations cancel pending unknown retries.

### C4: Fail-Open Pre-Compression for Manual PR Actions (`packages/web-shell/client/utils/pr-action-precompress.ts`)

- `shouldPrecompressBeforePrAction` clamps thresholds to `[0.2, 0.95]` and triggers when `contextUsageRatio >= 0.65` (or `>= 0.35` after a model switch), respecting a 5-minute per-session cooldown and idle check.
- `runPrActionPrecompress` enforces a 30s timeout and strict fail-open semantics (timeout, error, abort, or unsupported client never blocks PR fix dispatch).
- Because `POST /session/:id/compact` losslessly compacts closed `.jsonl` files (returning `409` on active sessions), live session context compression defaults to `/compress` via `client.prompt(...)`, while SDK also exposes typed `compactSession` (`packages/sdk-typescript/src/daemon/session-compact.ts`) for transcript compaction.
- Wired into the `PrSuggestions` direct submission path via `App.tsx` (`buildPrSuggestionPrecompressInput`), with typed `compactSession` client support for transcript compaction. Pending direct submissions track the real active session/workspace independently of transient bar visibility (for example, a busy poll after `/compress`) and dispatch once when that same target can accept the prompt, with bounded backoff retries when the composer refuses the submission, parking the action to re-arm only on a fresh PR observation or a readiness/blocking transition if the guard persists (never from arbitrary rerenders), while waiting without arming retries whenever the composer submit gate reports blocked (host-deferred admission is awaited through its commit callback instead of retried); in-flight pre-compression is scoped per session, aborted on session switch or when pre-compression configuration disappears, exposes an in-flight resolving state that disables other PR actions for the target, and `/compress` carries `suppressInputHistory: true`.

### C5: Prompt Language Alignment & Conflict Bar Summary/Optimistic State

- `resolvePrPromptLanguage` (`pr-prompt-language.ts`) resolves effective `general.outputLanguage` / `language` settings (supporting `"中文"`, `"Chinese"`, `"zh-CN"`, `"zh-TW"`, `"English"`, `"ru"`, `"ar"`, `"日本語"`, `"Japanese"`, `"ja"`, ignoring `"auto"`) with fallback to UI `language`. `StatusTail` passes `promptLanguage` to `usePrSuggestions` so UI chrome stays in `uiLanguage` while prompts and template-editor starters match the user's output language.
- `PrSuggestionBar` renders an optional compact single-line `conflictSummary` (`tabular-nums`, `truncate`, zero added vertical rows) and an optimistic `resolvingConflict` state managed by `usePrConflictOptimisticState` (5-minute TTL, auto-clearing on `observedAt` advancement or conflict disappearance; pending dispatches re-anchor to the latest matching `observedAt` after pre-compression).

## Constraints & Risks

- **File-size ratchet**: `session.ts`, `DaemonClient.ts`, and `App.tsx` exceed 5,000 lines (`+30` net line ceiling). All new logic is extracted into sibling `kebab-case.ts` modules; each oversized file stays well under `+30` net lines.
- **Browser bundle isolation**: `packages/web-shell/client` must never import Node-only modules from `@qwen-code/qwen-code-core`.
- **Workspace boundary safety**: `GET /workspaces/:workspace/git/conflict-preflight` and `POST /workspaces/:workspace/session/:id/compact` strictly enforce trusted runtime resolution and never fall back to the primary runtime.
- **GitHub API quota**: Fast refresh only queries the newly bound / `unknown` single PR with at most 2 retries per head SHA and never retries on rate-limit errors.

## Validation Plan & Acceptance Criteria

1. **Unit & integration tests**: Focused Vitest suites across `packages/core`, `packages/sdk-typescript`, `packages/serve`, and `packages/web-shell` covering C1–C5 and cross-slice integration (`PrSuggestions.integrated.test.tsx`, `pr-suggestion-runtime.test.ts`).
2. **Real git verification**: Real temporary git repositories verifying both multi-file `merge-tree` conflict detection and real shallow disjoint-history (`shallow_unrelated_histories`) detection, plus clean vs dirty vs ahead worktree base upgrade invariants.
3. **Build, typecheck & static gates**: Workspace builds (`core` → `acp-bridge` → `sdk-typescript` → `cli` → `serve` → `web-shell`), `tsc --noEmit`, `sdk-typescript` `typecheck:public-surface`, `scripts/ts-file-size-ratchet.mjs --base origin/main`, Oxlint, ESLint, and Prettier all pass with 0 errors.
4. **Target operational metrics**:
   - Clean default worktree lag behind `origin/main`: `0` commits (down from `404`).
   - PR bind → conflict surfaced latency: `≤ 30–60s` (down from `9m 37s`).
   - Pre-conflict-read overhead: `≤ 1–2` turns with preflight file list, shallow recipe, and `--diff-filter=U` guardrail (down from `8` turns / `3m 28s`).
   - Long-session manual PR fix context: fail-open pre-compression triggered automatically above threshold (`0.65` / `0.35` after model switch).
   - Output language consistency: Chinese output setting produces Chinese structured conflict prompts even under English Web Shell UI.
