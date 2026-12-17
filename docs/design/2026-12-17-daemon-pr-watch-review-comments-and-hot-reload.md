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
- `unresolved_review_threads`: fires only when both a prior valid `commentsObservedAt` baseline and a successful comment/thread observation exist on this tick, and `unresolvedReviewThreads` strictly increases above the prior count (keyed by `headSha`, new count, and optional `latestComment.id`).
- `new_comment`: fires only after a valid `commentsObservedAt` baseline when a strictly newer `latestComment.id` appears without a monotonic timestamp regression (guarding against comment deletion exposing older comments) and passes `isNoisePrWatchComment` (filtering explicit `[bot]` accounts and known non-actionable CI/lifecycle/visuals bot logins).

`PrWatchPendingEntry` adds backward-compatible optional metadata (`sender`, `commentId`, `commentCreatedAt`) sanitized with `sanitizeBoundedText`. Raw comment bodies are never fetched, persisted, or inserted into trusted instruction blocks; `buildDrainPrompt` passes `entry.sender` into `%sender%` and appends the sanitized metadata to the untrusted event data block. Both full PR view observations and fingerprint comment-only fast paths invoke the same detector.

### 2. Mutex with Active `/autofix-pr` Watches (`pr-watch-autofix-mutex.ts`)

`PrWatchDrainDeps` accepts `isAutofixWatchActive`, wired in `pr-watch-deps.ts` to a pure local-file checker (no git subprocesses, no network calls, trusted workspaces only, fail-open on read errors). When an active `/autofix-pr` watch owns a PR:

- Repair/feedback transitions (`ci_failure`, `merge_conflict`, `head_change`, `merge_queue_removed`, `review_changes_requested`, `unresolved_review_threads`, `new_comment`) are suppressed for `fix` and `untyped` role groups and marked `delivered` to prevent retry loops.
- Independent `review` and `verify` role bindings continue to receive their transitions.
- Terminal lifecycle (`state_change`) and informational check transitions (`checks_passed`, `checks_awaiting_approval`, `no_checks`) are never suppressed.

### 3. Stat-Cached Config Hot Reload (`pr-watch-config-reload.ts`)

Startup keeps its fail-fast contract (`InvalidSessionPrWatchConfigError` refuses boot). At runtime, `createSessionPrWatchConfigReloader` watches operator scopes (`system-defaults`, user `~/.qwen/settings.json`, `system` — never workspace settings) using an `ino:mtimeMs:ctimeMs:size` stat signature:

- Unchanged files skip disk reads.
- On change, scopes merge by property (and merge `actions` maps across scopes) with `system-defaults < user < system` precedence; `resolvePrWatchDeps` rebuilds watch/drain deps and releases any superseded watch directory (`pr-watch-ui/` ↔ `pr-watch/`).
- Any parse error, non-object/non-array type error, env-var resolution error, or `InvalidSessionPrWatchConfigError` logs a warning and preserves the last valid configuration until the file becomes valid again. `requiresRestart` is set to `false` on `serve.sessionPrWatch` and its properties.

## Acceptance Criteria

- First observation and missing `commentsObservedAt` baseline stay silent; subsequent `review_changes_requested`, net-increasing `unresolved_review_threads`, and human `new_comment` edges fire once with stable dedupe keys on both full view and comment-only paths.
- Bot/lifecycle logins and timestamp regressions are filtered; comment bodies are never persisted or injected.
- Active `/autofix-pr` watches suppress `fix`/`untyped` repair transitions while preserving `review`/`verify` roles and `state_change`; stopped watches or read failures fail open.
- Runtime edits to `~/.qwen/settings.json` apply on the next tick without restarting the daemon; invalid edits log a warning and preserve the previous valid config; deleting the file reverts to empty defaults; multi-scope properties merge without dropping earlier scope keys.
