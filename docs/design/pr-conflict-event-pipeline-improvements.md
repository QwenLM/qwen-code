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
- **C4 (Manual PR Action Pre-Compression)**: Reuse fail-open context pre-compression (regular threshold `0.65`, cold-cache model-switch threshold `0.30`, 5-minute per-session cooldown, 30s timeout) before manual PR fix dispatch from `PrSuggestions` (both direct send and bar fill), plus add typed `compactSession` methods on `DaemonClient` / `WorkspaceDaemonClient`.
- **C5 (Output-Language Prompt Alignment & Conflict Bar Summary/Optimistic State)**: Separate UI display language from model prompt language (`resolvePrPromptLanguage`), render a single-line compact conflict summary (`2 files · 404 behind` / `shallow`) on `PrSuggestionBar`, and track bounded optimistic resolving state that auto-clears on `observedAt` advancement or conflict resolution.

### Non-Goals

- Never use `git merge --allow-unrelated-histories` to bypass shallow-clone merge-base errors.
- Never inject full `git status` or full diffs into conflict prompts.
- Never reduce the global `session-pr-refresh` sweep interval (protects the shared 5,000/h GitHub REST core quota).
- Never force-upgrade a user's selected model or auto-merge PRs during conflict resolution.

## Proposed Solution & Design Decisions

### C1: Worktree Default Base Freshness (`packages/serve/src/routes/session/worktree-default-base.ts`)

- `inspectWorktreeBaseFreshness(workspaceCwd)` runs local-only git probes (`--no-optional-locks`, `NO_EXEC_CONFIG`, `GIT_NO_LAZY_FETCH=1` applied after env sanitization, 5s timeout, fail-open) to resolve `refs/remotes/origin/HEAD` (fallback `origin/main`, `origin/master`), compute `behindCount` / `aheadCount`, and detect `isShallow` / `unrelatedHistories`. On Git < 2.45, partial/promisor clones fail open to the local HEAD without running object-reading freshness probes (while still reporting `isShallow` from the shallow-file probe).
- `resolveDefaultWorktreeBase(args)` upgrades the base commit to `remoteDefaultCommit` (setting `carryDirtyState: false`) **only** when all four safety invariants hold:
  1. No explicit `worktree.baseRef` or `worktree.branch` was requested.
  2. The main checkout is on the default branch (`refs/heads/<default>`), detached at its local tip, or detached on the remote default's first-parent history without rewinding the local default. A merged side commit alone does not qualify.
  3. The main checkout is clean (`git status --porcelain --untracked-files=normal` is empty) and its index is not locked.
  4. `HEAD` is a strict ancestor of the remote default branch (`aheadCount === 0 && behindCount > 0`, not `unrelatedHistories`).
- A session records the original local branch and HEAD separately from `worktreeBase`, so the return handoff verifies local movement against the checkout the user actually left.
- `WorktreeStandbyPool` accepts an optional `baseCommit` on `warm()` / `warmForWorkspace()` and carries forward the claimed target `baseCommit` when refilling, preventing repeated stale-HEAD standby misses.

### C2: Shallow-Aware Preflight & Unified Conflict Prompt

- **Core preflight (`packages/core/src/utils/git-conflict-preflight.ts`)** runs `git merge-tree --write-tree --name-only --no-messages -z <baseSha> <headSha>` after strict ref validation (`isSafeGitBaseRef`). It reports up to 30 files by default, `behindCount`, `aheadCount`, `isShallow`, `partialCloneFilter`, and (for resolved remote-tracking refs) `baseRefRemoteName` alongside the `baseRef` label. `GIT_NO_LAZY_FETCH=1` prevents lazy blob downloads on Git >= 2.45; partial/promisor clones on older Git fail closed as `git_too_old` before any object read. Missing promisor objects yield `unavailable` with `missing_objects`. Shallow histories without a merge base yield `shallow_unrelated_histories`. `merge-tree` paths are parsed from raw stdout as strict UTF-8 (invalid path bytes fail closed).
- Preflight overrides `merge.*.driver` and `merge.default` with `false` via `GIT_CONFIG_COUNT/KEY_n/VALUE_n`, including empty driver names and names containing `=`. It keeps `merge.renormalize` for built-in text and line-ending normalization. It clears custom `filter.*.clean`, `smudge` and `process` commands and marks those filters as required for this invocation. If Git needs a disabled filter, merging raw bytes could either hide or invent a conflict. Preflight reports `unavailable` with `filter_unavailable` in that case. Unrelated filters do not prevent preflight.
- **Shared prompt builder (`packages/core/src/utils/pr-conflict-prompt.ts`)**: Zero-Node-dependency 6-language (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`, `ja`) prompt builder injecting branch context, behind count, bounded conflicted file list, safe shallow deepen instructions (explicitly forbidding `--allow-unrelated-histories`), `git diff --name-only --diff-filter=U` guardrail, deleted/renamed symbol reference check, targeted verification, post-push `mergeable` re-read, and no-auto-merge guardrail. Consumed by `inbox/plan.ts` and `autofix-central-driver.ts`, and mirrored without Node imports in `packages/web-shell/client/components/status-actions/pr-messages.ts`.
- **Daemon read route (`packages/serve/src/routes/workspace-git-conflict-preflight.ts`)**: `GET /workspaces/:workspace/git/conflict-preflight` (`selected-runtime` ownership, strict trust & generation guard, no primary fallback). Optional `sessionId` resolves and verifies the owned managed worktree through the shared ownership helper (containment + `git-common-dir` + marker + `gitdir` back-pointer, allowing hard-linked sidecar/marker publication windows) and fails closed with `400 invalid_session_worktree`.
- **SDK & Web Shell wiring**: `WorkspaceDaemonClient.getGitConflictPreflight` (`packages/sdk-typescript/src/daemon/git-conflict-preflight.ts`) is wired into `App.tsx` via `createWorkspaceConflictPreflightFetcher` (`pr-suggestion-runtime.ts`) and consumed fail-open inside `usePrSuggestions`. The fetcher resolves the Git remote matching the PR's base repository and probes `refs/remotes/<remote>/<base>`; both prompt builders only use a resolved remote ref and otherwise ask the agent to verify the PR base repository instead of assuming `origin/<base>`. When the PR head SHA is known, the checkout SHA must match. A mismatch or malformed file list leaves the original PR prompt and actions available without local hints. Preflight results are keyed by observation time so fresh observations invalidate stale base summaries; failed probes use bounded exponential backoff (3 attempts; 2s, 4s) and the preflight target follows the visible non-dismissed bar PR. Remote matching ignores explicit SSH ports and resolves `url.*.insteadOf` aliases through the daemon's `effectiveFetchUrl`. Shallow deepen hints use the resolved base remote and branch (including slash-named branches such as `origin/release/2.0`, carried by `baseRefRemoteName`, while local branches never masquerade as `remote/branch`) and split deepening into two commands: `git fetch --deepen=1000 <remote> <base>` for the base, then `git fetch --deepen=1000 <head-remote> <head>` for the PR head branch from its own remote (e.g. `git fetch --deepen=1000 <remote> <base> && git fetch --deepen=1000 <head-remote> <head>`), where `<head-remote>` must be replaced with the remote that hosts the PR head branch. This avoids failing when a fork PR head is absent from the base remote, or when a local head branch has no upstream; progress output only interpolates validated shell-safe, branch-shaped ref tokens. Central autofix prompts only trust preflight hints when the checkout head SHA matches the event head SHA (7–64 hex; a missing event head SHA fails closed) and keep the event's head branch name ahead of preflight metadata. Web Shell manual dispatch paths reuse the same preflight-aware builder: `EventInboxPrActions` probes preflight through the workspace-scoped fetcher, carries conflicted files, behind count and resolved base refs into the prompt, retries when a prior probe failed, and aborts in-flight sends when the PR observation refreshes or the view unmounts; the Overview batch conflict preset builds per-candidate prompts (`resolveOverviewBatchConflictPrompt` / `promptForCandidate`) with preflight only when the candidate PR head SHA is known, forwards cancellation, and skips closed/merged PRs. Only preflight results carrying a verified `baseRefRemoteName` (or a self-describing `refs/remotes/` ref) are treated as resolved remote bases; local `refs/heads` or `origin/...` branch labels fall back to verifying the base repository, and `resolveBaseRef` prefers matching `refs/remotes/` branches over shadowing local branch names. Conflict file names and `partialCloneFilter` values are sanitized and constrained before prompt interpolation while preserving legitimate spaces and sparse-filter paths.

### C3: Fast Bind & Unknown-Mergeable Refresh (`packages/serve/src/server/session-pr-fast-refresh.ts`)

- `SessionPrFastRefreshScheduler` schedules a debounced single-PR refresh (`bindDelayMs = 6_000`) when `PATCH /session/:id/metadata` or `PATCH /workspaces/:workspace/session/:id/metadata` persists a newly bound PR.
- Whenever a single-PR refresh or periodic sweep observes an open PR with `mergeable === 'unknown'`, schedules bounded short-backoff retries (`[20_000, 60_000]` ms, max 2 attempts per `(workspace, sessionId, prNumber, headSha)`), bounded by LRU map capacity (`maxTrackedKeys = 512`), generation/draining checks, in-flight deduplication, and `.unref()` timers cleaned up on `dispose()` / `stopWatch()`.
- Error/rate-limit responses never retry and do not consume the unknown retry budget; fast refresh is restricted to trusted runtimes (matching the periodic sweep); `session-pr-refresh.ts` splits `tickRunning` from `running` so a fast refresh never suppresses a scheduled periodic sweep, and definitive periodic observations cancel pending unknown retries.

### C4: Fail-Open Pre-Compression for Manual PR Actions (`packages/web-shell/client/utils/pr-action-precompress.ts`)

- `shouldPrecompressBeforePrAction` clamps thresholds to `[0.2, 0.95]` and triggers when `contextUsageRatio >= 0.65` (or `>= 0.30` after a model switch; a 329K-token session on a 1M-token window triggers at ~0.33), respecting a 5-minute per-session cooldown and idle check.
- `runPrActionPrecompress` enforces a 30s timeout and strict fail-open semantics (timeout, error, abort, or unsupported client never blocks PR fix dispatch). Pre-aborted signals never start compression.
- Because `POST /session/:id/compact` losslessly compacts closed `.jsonl` files (returning `409` on active sessions), live session context compression defaults to `/compress` via `client.prompt(...)`, while SDK also exposes typed `compactSession` (`packages/sdk-typescript/src/daemon/session-compact.ts`) for transcript compaction.
- `App.tsx` wires `buildPrSuggestionPrecompressInput` into direct submissions from `PrSuggestions`. While `/compress` runs, the UI disables other PR actions for the same session and sets `suppressInputHistory: true`. A session switch or removal of the compression configuration aborts compression. A busy poll or temporarily missing session summary only delays dispatch.
- Before dispatch and each retry, Web Shell checks the latest binding for the same open PR, head and base branch. A conflict repair also requires an active conflict. If the target changes, the editor shows the unsent text for review. The user can edit it and explicitly add it to the composer without submitting it. A fresh observation of the same conflicting head still permits one submission.
- A blocked composer waits without scheduling timers. A refusal triggers bounded backoff, then waits for a fresh PR observation or a readiness change. A deferred submission waits for the host’s commit callback.

### C5: Prompt Language Alignment & Conflict Bar Summary/Optimistic State

- `resolvePrPromptLanguage` (`pr-prompt-language.ts`) reads effective `general.outputLanguage` from workspace settings (table-driven from core's `OUTPUT_LANGUAGE_TABLE`, handling locale suffixes such as `.UTF-8` / `@euro` and script variants, ignoring `"auto"`, and ignoring malformed/non-array settings entries) with fallback to UI `language`. `StatusTail` passes `promptLanguage` to `usePrSuggestions` so UI chrome stays in `uiLanguage` while prompts and template-editor starters match the user's output language. `EventInboxPrActions` and the Overview batch conflict preset also resolve the output language per workspace (with a bounded send-time settings reload in the inbox and fail-open fallback to UI language), so an English UI with Chinese output produces Chinese conflict prompts across the bar, inbox, and batch overview paths.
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
   - Long-session manual PR fix context: fail-open pre-compression triggered automatically above threshold (`0.65` / `0.30` after model switch).
   - Output language consistency: Chinese output setting produces Chinese structured conflict prompts even under English Web Shell UI.
