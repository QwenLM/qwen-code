# Scaling `autofix-pr/watches` Across Hundreds of Git Worktrees

[English](2026-12-18-daemon-autofix-pr-watches-scale.md) | [简体中文](2026-12-18-daemon-autofix-pr-watches-scale.zh-CN.md)

Status: Implemented and locally verified (base `812d5fc9092e`, slice head `04cd5fedf006`, integrated A/B `05ab03514824`).

## Problem Statement

On a live `v0.30.6` daemon serving a repository with **620 Git worktrees**, `POST /autofix-pr/watches` recorded P50 **121ms**, P95 **556ms**, and Max **4,486ms** across 151 polls in 4.9 hours.

Three scaling defects were verified in `packages/cli/src/serve/routes/autofix-pr-watches.ts`:

1. Even on a warm 300s cache hit, `validateCachedCloneEntry` re-validated every single worktree's `.qwen/tmp` directory on every poll (620+ `stat` / racy `readdir` syscalls per request).
2. Whenever any session created or removed a single worktree (updating `<commonDir>/worktrees` mtime), the entire clone cache entry was discarded, forcing a full 620-worktree `realpath` + `readdir` + `vouch` rescan.
3. Single-workspace `GET /autofix-pr/watches` and `GET /workspaces/:workspace/autofix-pr/watches` only exposed Express's automatic full-body ETag (which includes the advancing `now` timestamp), so conditional polls always returned `200 OK` instead of `304 Not Modified`.

## Goals and Non-Goals

### Goals

- Update cached clone entries incrementally on `<commonDir>/worktrees` changes so adding/removing one worktree only runs `realpath`/`observeTmpWatchTarget` on the delta and performs zero syscalls on unchanged cold worktrees.
- Split worktree validation into hot vs cold tiers so steady polls strictly validate active/recent/requested worktrees while bounding cold worktree revalidation to a fixed non-sliding interval.
- Add weak `ETag` / `If-None-Match` `304 Not Modified` support on both `GET` watch endpoints while preserving all existing JSON response schemas and fail-closed trust/generation guards.

### Non-Goals

- Changing the `POST /autofix-pr/watches` request/response JSON contract.
- Sliding the absolute 300s `AUTOFIX_PR_WATCHES_CACHE_TTL_MS` ceiling.

## Proposed Design

### 1. Incremental Worktree Delta Refresh (`autofix-pr-watches.ts`, `autofix-pr-watches-cache.ts`)

- When `<commonDir>/worktrees` changes while the cached entry is within its absolute TTL and the primary worktree still resolves to the same clone, diff `git worktree list` against cached worktrees: prune removed entries, run `realpath` + `observeTmpWatchTarget` only for newly added worktrees, and reuse prior `realWorktrees` and `tmpWatchNames` for unchanged members.
- If no watch files changed and `commonDir` is unchanged, reuse the cached view with zero `vouchedScanRootsAsync` / `runStatusAsync` calls.
- Preserve `prevEntry.expiresAt` (no TTL sliding); if any new worktree is unobservable or the repo moved, evict by exact reference identity.

### 2. Hot / Cold Worktree Tiered Validation

- **Hot tier** (validated on every request): primary worktree, worktrees with existing watch files, worktrees within `HOT_WORKTREE_GRACE_MS = 60_000` of creation/activity, worktrees not yet settled past the racy-git window, and any worktree matching `requestedRealCwds` in the current request.
- **Cold tier** (settled history worktrees without watches): skip repeat `stat` inside a bounded `COLD_WORKTREE_REVALIDATE_INTERVAL_MS = 10_000` window without sliding `lastValidatedAtMs` (clock regression fails closed).
- Single-flight validation tracks an explicit `validatedRecords` set so a concurrent caller querying a cold worktree directly still triggers immediate 0ms validation for that worktree.
- **Racy-settling barrier in the signature fast path**: `validateWorktreeRecord` accepts an unchanged-`dirSig` fast path only once `observedAtMs - dirLatestMs >= RACY_TMP_DIR_WINDOW_MS`. On coarse-granularity filesystems a watch write can leave every stat field unchanged, so the barrier — not the signature comparison — is what forces the `readdir` fallback; a frozen-signature scale test pins it.
- **Unobservable added worktree sets `tmpNamesOk = false`** so the incomplete scan is never cached and the stale incremental base is evicted — fail-closed cache hygiene, even though the perpetually-hot unobservable record would otherwise be revalidated on every poll.
- **Batch clone dedup keeps the last available view**: within a per-clone batch group the cache-verified members record first and the unverified `runIndividual` fallback runs after them, so `recordAvailable` overwrites `clones[view.root]` with the later (at least as fresh) view; otherwise a revived prunable worktree's new watch was dropped from the first batch `POST` response whenever a verified sibling shared the clone. Unavailable views return before the dedup, so they can never clobber an available one. A two-order batch regression pins it.
- Coverage residual (disclosed): the cold-skip candidate-`realPath` sync half (verify mutant M14) saves one `git worktree list` parse on a later direct query after an unrelated root refresh inside the cold window; our committed fixtures could not isolate that path deterministically, so it remains harness-pinned only.

### 3. Weak ETag / 304 on Both `GET` Routes

- Compute weak `ETag` (`W/"apw-..."`) over semantic payload fields (`available`, `reason`, `root`, `watches` including `checkedRecently` / `fix.fresh`, `unreadable`), excluding the monotonically advancing `now` timestamp, and return `304` when `If-None-Match` matches.
- The explicit `304` short-circuit is intentional: it returns before Express's `res.json` body serialization, so a conditional poll skips serializing the (potentially large) watches view into a response body. The weak `ETag` itself still `JSON.stringify`s a stable projection of the view (the payload minus its advancing `now`) to compute the hash — the short-circuit avoids the body serialization, not all stringification — and it uses a quote-aware RFC 9110 weak comparison rather than relying on Express's version-specific freshness internals.

## Design Decisions, Constraints, and Risks

- **Cross-workspace cold discovery bound**: Creating a brand-new watch in a settled cold worktree (>60s idle) is observed immediately when querying that worktree directly — including a worktree that was prunable on the last scan and has since reappeared on disk — and within at most **10s** (`COLD_WORKTREE_REVALIDATE_INTERVAL_MS`) from unrelated sibling workspaces (faster than Web Shell's 15s/60s poll cadence).
- **Modularization for ratchet**: Extracted `autofix-pr-watches-cache.ts` so `autofix-pr-watches.ts` stays well below the 2,000-line soft limit (0 red, 0 yellow on `ts-file-size-ratchet`).

## Validation Plan and Acceptance Criteria

- Unit tests (`packages/cli`): 5 `autofix-pr-watches` suites (68/68 passed), including new `autofix-pr-watches.scale.test.ts` pinning zero `realpath`/`stat`/`readdir` on unchanged cold worktrees during single-worktree delta add/remove, the racy-settling barrier under a frozen coarse dir signature, the batch-POST freshest-clone-view regression in both batch orders, `HOT_WORKTREE_GRACE_MS` hot-tier coverage for >2s-old worktrees, injected-clock cold window expiry and clock-regression fail-closed behavior, 0ms direct self-query validation, revived prunable-worktree `realWorktrees` cache sync, cold-window direct discovery of a revived prunable worktree's new watch (and cache reuse for a revived watchless worktree), non-sliding 300s TTL, and weak ETag 304 + 403/503 fail-closed guards.
- Packaged Daemon A/B (integrated `05ab03514824` vs base `812d5fc9092e`, 200 real Git worktrees): `GET /workspaces/:ws/autofix-pr/watches` conditional request flips from `200` to `304`.

## Follow-up Work

- Optionally let Web Shell `GET` callers send back the weak `ETag` header to consume 304 responses directly.
