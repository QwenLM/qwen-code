# Reducing `POST /session/:id/load` Latency via Parallel Restore Checks, Bounded Lookup Cache, and Slow-Load Profiling

[English](2026-12-18-daemon-session-load-latency.md) | [简体中文](2026-12-18-daemon-session-load-latency.zh-CN.md)

Status: Implemented and locally verified (base `812d5fc9092e`, slice head `cf28f0a32e9e`, integrated A/B `05ab03514824`).

## Problem Statement

On a live `v0.30.6` daemon over 4.9 hours, `POST /session/:id/load` logged 172 calls totaling **143s**, with P50 **747ms**, P95 **2,247ms**, and Max **7,335ms** (64% >=500ms, 26% >=1,000ms).

Three concrete overhead sources were identified:

1. In `packages/cli/src/serve/server/session-restore.ts`, `restoreSessionCore` ran three independent read-only disk checks sequentially (`assertSessionRestorable`, creation/live metadata read, and `readWorktreeSessionStrict`) before entering ACP load, and ran post-restore display-name hydration and prompt-terminal reads sequentially afterward.
2. In `packages/cli/src/acp-integration/acpAgent.ts`, every cold `loadSession` / `resumeSession` repeated `realpathSync.native` inside `loadSessionSettings` even when `daemonRoot === loadDir`, and scanned the entire `chats/` (and `chats/archive/`) directory via `readdir` during `resolvePersistedSessionIdForRestore` (over 12,752 files in `qwen-code`).
3. `acp-session-start-profiler.ts` defaulted to a 1,000ms threshold and `resumeSession` never invoked `profiler.finish()`, leaving 500–999ms loads without stage-level breakdown logs.

## Goals and Non-Goals

### Goals

- Parallelize side-effect-free read checks and post-restore hydration in `restoreSessionCore` while preserving exact error precedence, ownership locks, archive coordinator fencing, and channel/live-conversation semantics.
- Avoid redundant `realpathSync.native` and full-directory `readdir` scans during ACP cold `loadSession` / `resumeSession` via a strictly fenced, bounded directory index helper, without breaking per-request settings freshness or multi-workspace trust isolation.
- Emit compact single-line stage breakdown diagnostics (`>=500ms`, no prompt/tool content or credentials — stage timings, status, and `sessionId` only — silent below threshold) for both `load` and `resume` while reducing net line count in `acpAgent.ts`.

### Non-Goals

- Changing ACP wire protocol schemas or session ownership/archive lock ordering.
- Caching mutable `LoadedSettings` across setting/env edits or skipping `getSessionLocation` ownership validation.

## Proposed Design

### 1. Daemon-Side Parallel Read & Post-Restore Hydration (`session-restore.ts`)

- Once `restoredStorageSessionId` is resolved, issue `assertSessionRestorable`, creation/live metadata loading, and (for non-live runtimes) `readWorktreeSessionStrict` concurrently via `Promise.allSettled`, then validate and rethrow in exact original precedence order.
- Run post-restore `hydrateSessionDisplayName` and `readRecentPromptTerminals` concurrently while preserving `assertRuntimeGenerationOpen` cleanup and error ordering.

### 2. Bounded ACP Restore Helpers (`packages/cli/src/acp-integration/session-load-helpers.ts`, `acpAgent.ts`)

- `loadSessionSettingsForRestore`: when `path.resolve(daemonRoot) === path.resolve(loadDir)`, bypass redundant `isDaemonOwnWorkspace` `realpathSync.native` and call `loadSettingsCached` directly (still invalidated immediately on settings/`.env` mtime/size/ino or trust changes); cross-directory/worktree loads continue through full `loadSessionSettings`.
- `resolvePersistedSessionIdForRestoreCached`: maintain a bounded LRU (32 directories global count cap) mapping lowercase filenames in `chats/` and `chats/archive/`, validated by `mtimeMs:ctimeMs:ino`, a 50ms racily-clean window, AND a fill-time fence: a cached index is trusted only when the directory's latest mtime/ctime change predates the cache fill by more than one coarse timestamp tick (`CHATS_DIR_TIMESTAMP_TICK_MS = 1000`), because on coarse-tick volumes a post-fill mutation can report the same tick and leave the sig unchanged; otherwise the directory is re-read and re-cached with a fresh fill timestamp. Retained bytes are budgeted in two independent LRU classes mirroring the transcript-index pattern: entries up to `CHATS_DIR_INDEX_CACHE_MAX_BYTES = 16 MiB` share that budget, larger entries get `CHATS_DIR_INDEX_CACHE_OVERSIZED_MAX_BYTES = 64 MiB`, the classes never evict each other, and a single directory estimated above 64 MiB is served uncached (estimation = sum of lowercased key length x 2 + 136 B per file + 512 B per entry). Single-candidate hits skip full `readdir` and go straight to `getSessionLocation` for readability and project-ownership validation. Misses, multi-candidate collisions, freshly mutated directories, errors, or partial test mocks fall back to authoritative `resolvePersistedSessionIdForRestore`.
- `createSessionRestoreDiagnosticProfiler`: reuse `createAcpSessionRestoreProfiler` at a **500ms** threshold, logging one compact stage breakdown line (`[ACP] Slow session_restore[load|resume] ...`) to `debugLogger.warn` and `stderr` only when `>=500ms`; wire missing `profiler.finish()` into `resumeSession`.

## Design Decisions, Constraints, and Risks

- **Exact error order preservation**: Using `Promise.allSettled` followed by sequential inspection prevents a later check's error from masking an earlier check's canonical error (e.g., `SessionNotFoundError` vs worktree validation errors).
- **Lookup cache scope**: The chats-index cache accelerates the ACP cold `loadSession`/`resumeSession` restore path; daemon warm `POST /session/:id/load` requests still perform their own two `readdir` scans in the daemon layer, which is outside this slice.
- **Ratchet discipline**: Moving `resolvePersistedSessionIdForRestore` into `session-load-helpers.ts` yields a net **-6 lines** in `acpAgent.ts`.

## Validation Plan and Acceptance Criteria

- Unit tests (`packages/cli`): restore/helper suites including `session-restore.parallel.test.ts`, `session-load-helpers.test.ts` (20/20), the new `session-load-helpers.byte-budget-classes.test.ts` (2/2: byte-budget class isolation and the >64 MiB uncached rule preserving cached oversized entries), and the new `acp-session-start-profiler.test.ts` (3/3: `summaryLabel` composition) + `acpAgent.test.ts` load/resume suite (133/133 passed with `env -u QWEN_CODE_SERVE`). The helper suites pin the same-path settings fast path (zero `realpathSync.native` calls), non-`ENOENT` chats-index cache eviction, the coarse-tick fill fence, byte-budget LRU eviction, and the `resumeSession` slow-restore diagnostic wiring.
- Standalone PR-slice A/B (merge base `8b2e45df` vs head `fc201892`, packaged daemon, 12,002 chat files, 25 warm loads/arm, measured by the independent verifier): warm-load median `26.29ms → 25.55ms` (**2.8% faster**; mean 2.1%), 0-file control `22.31ms → 21.15ms` (**5.2% faster**), cold-#2 at parity (`132.4ms → 131.7ms`). Repeated lookups through the new chats-index helper run in `1.024ms` with 0 `readdir` vs `9.928ms` with 2 `readdir` per lookup (200 per 100 lookups) for the base-equivalent resolver.
- The earlier `827.0ms → 781.5ms` cold and `69.6–70.1ms → 50.4–52.4ms` (~25% faster) figures came from the combined 6-slice integration branch `05ab03514824` against stale base `812d5fc9092e`, which also included the S4 generated-UI lazy-spawn change (a confound); they are not a standalone PR-slice measurement.

## Follow-up Work

- Use the new `>=500ms` `[ACP] Slow session_restore` stage breakdown telemetry from production logs to target the next dominant stage (`config_setup` vs `history_replay`) in a follow-up slice if needed.
- Extend the chats-index lookup cache to the daemon warm `POST /session/:id/load` path (still two uncached `readdir`s per load) in a separate slice; deliberately out of scope here to keep this diff bounded.
- Mutation witnesses at the closure head: disabling the same-path settings fast path, removing the non-`ENOENT` chats-index eviction, removing `resumeSession`'s `profiler.finish()`, collapsing the two byte-budget classes into one, or disabling the >64 MiB uncached guard each turns the committed helper/profiler fixtures red.
