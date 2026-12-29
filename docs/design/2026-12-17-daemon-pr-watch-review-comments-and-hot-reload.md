# Daemon PR Watch: Review/Comment Transitions, Autofix Mutex, and Config Hot Reload

[English](2026-12-17-daemon-pr-watch-review-comments-and-hot-reload.md) | [简体中文](2026-12-17-daemon-pr-watch-review-comments-and-hot-reload.zh-CN.md)

## Status

Implemented locally on branch `feat/daemon-pr-watch-review-comments-s3` (building on `serve.sessionPrWatch` shipped in #16656 / #17214).

## Problem and Scope

`serve.sessionPrWatch` already observes bound PRs, deduplicates transitions, wakes dormant sessions, and renders operator action templates, but had three practical gaps:

1. **Missing review and comment transitions**: `PR_TRANSITION_TYPES` covered CI, merge conflict, head/state changes, and merge-queue removal, but omitted `review_changes_requested`, `unresolved_review_threads`, and `new_comment`.
2. **Duplicate delivery with active `/autofix-pr` watches**: when both `serve.sessionPrWatch` and an active `/autofix-pr` watch observed the same PR, repair-oriented transitions could trigger duplicate prompts into `fix` / `untyped` sessions.
3. **Restart required for config edits**: `run-qwen-serve.ts` read `serve.sessionPrWatch` only once at boot, requiring a daemon restart (terminating all live sessions) whenever operators changed subscriptions or prompt templates.

Out of scope: Web Shell UI for editing `serve.sessionPrWatch` (covered in sibling slices S2/S4) and fetching raw GitHub comment bodies (daemon PR watch stays metadata-only to prevent prompt injection and limit GraphQL payload size).

## Decisions

### 1. Review and Comment Edge Transitions (`pr-watch-review-transitions.ts`)

Extend `PR_TRANSITION_TYPES` and settings schema with three edge-triggered transitions:

- `review_changes_requested`: fires only after a baseline exists when `reviewDecision` transitions into `changes_requested` (keyed by `headSha`).
- `unresolved_review_threads`: fires only when both a prior valid `commentsObservedAt` baseline and a successful comment/thread observation exist on this tick, neither sample is window-truncated (a saturated thread window makes counts lower bounds, so exact comparison is skipped), and `unresolvedReviewThreads` strictly increases above the prior count (keyed by `headSha`, new count, and optional `latestComment.id`).
- `new_comment`: fires only after a valid `commentsObservedAt` baseline when a newer human comment appears without a monotonic timestamp regression (guarding against comment deletion exposing older comments), passes `isNoisePrWatchComment` (filtering explicit `[bot]` accounts and known non-actionable CI/lifecycle/visuals/review bot logins including `qwen-code-review-bot` and `qwen-code-dev-bot`), and is not self-authored (checked against `gh` `hosts.yml` configured user login for the host and liveness-proven local `/autofix-pr` state `viewer` / `postedCommentIds`; note that `GH_TOKEN`-only setups without `hosts.yml` or local autofix state have no zero-API viewer identity). Every candidate in the comment query window (at most 15 conversation comments plus 20 reviews with their body and up to 10 inline comments each, i.e. 235) is scanned, so a burst of bot/self comments arriving later in the same poll window cannot push a human comment out of the scan and let the baseline advance past it. The parser deliberately does not cut the candidate list to a smaller page: freezing or special-casing the persisted `latestComment` for a cut page was rejected because large PRs stay over such a cut indefinitely, which would leave the activity badge, the snapshot version, the native autofix comment edge, and the comment stability barrier all reading a stale comment. A human comment can still be missed when it is outside the query window itself (for example, when more than 15 newer conversation comments or 20 newer reviews arrive within one poll interval). Only state files that pass the same live-watch proof as the autofix mutex (not ended, carrying `watch.task`, gate cursor not stopped, and matching enabled cron in runtime storage) contribute `viewer` / `postedCommentIds`, so committed files in PR-branch worktrees cannot steer self-comment filtering.

`PrWatchPendingEntry` adds backward-compatible optional metadata (`sender`, `commentId`, `commentCreatedAt`) sanitized with `sanitizeBoundedText`. Raw comment bodies are never fetched, persisted, or inserted into trusted instruction blocks; `buildDrainPrompt` passes `entry.sender` into `%sender%` and appends the sanitized metadata to the untrusted event data block. Both full PR view observations and fingerprint comment-only fast paths invoke the same detector. In central-driver mode, pending `review_changes_requested`, `unresolved_review_threads`, and `new_comment` entries map to `review_change` (skipping a duplicate cursor submission on the same tick) so cold-start and `0 -> N` thread transitions are never dropped.

### 2. Mutex with Active `/autofix-pr` Watches (`pr-watch-autofix-mutex.ts`)

`PrWatchDrainDeps` accepts `isAutofixWatchActive`, wired in `pr-watch-deps.ts` to a pure local-file checker (no git subprocesses, no network calls, trusted workspaces only, fail-open on read errors). The checker inspects both each trusted workspace root and its linked session worktrees (reported by `bridge.listWorkspaceSessions` and the runtime's effective `worktree.root`, defaulting to `<workspace>/.qwen/worktrees/*`, so custom and nested roots are covered for dormant sessions) and requires a live enabled matching cron task (deleted/disabled cron schedules fail open). When an active `/autofix-pr` watch owns an open PR:

- Repair/feedback transitions (`ci_failure`, `merge_conflict`, `head_change`, `merge_queue_removed`, `review_changes_requested`, `unresolved_review_threads`, `new_comment`) are suppressed for `fix` and `untyped` role groups and marked `delivered` to prevent retry loops; in template-less generic mode, suppressed `fix`/`untyped` candidates fall through so ranked `review`/`verify` binders behind them still receive the transition.
- In non-strict `serve.autofixPr.centralDriver` mode, open-PR repair/feedback transitions and cursor triggers are likewise suppressed when an active local `/autofix-pr` watch owns the PR and the selected recipient is a repair role (`fix` or untyped), while `merged`/`closed` lifecycle handling and strict-watch post-fix audit continue normally. The active-watch checker and self-comment resolver share a short-lived, per-tick-cleared (workspace-generation-keyed) lookup cache and hoist the workspace-scope cron read out of the per-root loop.
- Independent `review` and `verify` role bindings continue to receive their transitions, including in central-driver mode when they are the selected recipient.
- Terminal lifecycle (`state_change`) and informational check transitions (`checks_passed`, `checks_awaiting_approval`, `no_checks`) are never suppressed.

### 3. Stat-Cached Config Hot Reload (`pr-watch-config-reload.ts`)

Startup keeps its fail-fast contract (`InvalidSessionPrWatchConfigError` refuses boot). At runtime, `createSessionPrWatchConfigReloader` watches operator scopes (`system-defaults`, user `~/.qwen/settings.json`, `system` — never workspace settings) using an `ino:mtimeMs:ctimeMs:size` stat signature:

- Unchanged files skip disk reads.
- On change, scopes merge using the shared `mergeSessionPrWatchSetting` helper (preserving earlier scope properties and merging `actions` maps across scopes in `system-defaults < user < system` order) and resolve `${VAR}` using the same home `.env` fallback as boot (`getHomeEnvFallbackVarsFastPath`); `resolvePrWatchDeps` rebuilds watch/drain deps, propagates `wakeDormant` to preserved `AutofixCentralDriver` instances, and releases any superseded watch directory (`pr-watch-ui/` ↔ `pr-watch/`).
- Any parse error, non-object/non-array type error, env-var resolution error, or `InvalidSessionPrWatchConfigError` logs a warning and preserves the last valid configuration until the file becomes valid again. `requiresRestart` is set to `false` on `serve.sessionPrWatch` and its properties.

## Acceptance Criteria

- First observation and missing `commentsObservedAt` baseline stay silent; subsequent `review_changes_requested`, net-increasing `unresolved_review_threads` on untruncated samples, and human `new_comment` edges fire once with stable dedupe keys on both full view and comment-only paths (including cold-start and `0 -> N` delivery in central-driver mode).
- Bot/lifecycle logins (including `qwen-code-review-bot` and `qwen-code-dev-bot`), self-authored/self-posted comments, and timestamp regressions are filtered; a later bot/self comment in the same poll window cannot hide an earlier human comment, even when more than 50 bot/self comments follow it inside the comment query window; state files without the live-cron proof (e.g. committed in a PR-branch worktree) contribute no `viewer` / `postedCommentIds`; comment bodies are never persisted or injected.
- Active `/autofix-pr` watches (in workspace roots, linked worktrees, or worktrees under the configured `worktree.root`, backed by a live enabled cron task) suppress `fix`/`untyped` and non-strict central-driver repair-role deliveries while preserving `review`/`verify` roles (including generic-mode fallthrough and central-driver review/verify recipients) and `state_change`; stopped watches, deleted/disabled cron tasks, or read failures fail open.
- Runtime edits to `~/.qwen/settings.json` apply on the next tick without restarting the daemon (matching boot multi-scope merge and home `.env` resolution and updating preserved central-driver `wakeDormant`); invalid edits log a warning and preserve the previous valid config; deleting the file reverts to empty defaults.
