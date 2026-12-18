# Reducing `POST /session/:id/load` Latency via Parallel Restore Checks, Bounded Lookup Cache, and Slow-Load Profiling

[English](2026-12-18-daemon-session-load-latency.md) | [简体中文](2026-12-18-daemon-session-load-latency.zh-CN.md)

Status: Implemented and locally verified (base `812d5fc9092e`, slice head `cf28f0a32e9e`, integrated A/B `05ab03514824`).

## Problem Statement

On a live `v0.30.6` daemon over 4.9 hours, `POST /session/:id/load` logged 172 calls totaling **143s**, with P50 **747ms**, P95 **2,247ms**, and Max **7,335ms** (64% >=500ms, 26% >=1,000ms).

Three concrete overhead sources were identified:

1. In `packages/cli/src/serve/server/session-restore.ts`, `restoreSessionCore` ran three independent read-only disk checks sequentially (`assertSessionRestorable`, creation/live metadata read, and `readWorktreeSessionStrict`) before entering ACP load, and ran post-restore display-name hydration and prompt-terminal reads sequentially afterward.
2. In `packages/cli/src/acp-integration/acpAgent.ts`, every cold `loadSession` / `unstable_resumeSession` repeated `realpathSync.native` inside `loadSessionSettings` even when `daemonRoot === loadDir`, and scanned the entire `chats/` (and `chats/archive/`) directory via `readdir` during `resolvePersistedSessionIdForRestore` (over 12,752 files in `qwen-code`).
3. `acp-session-start-profiler.ts` defaulted to a 1,000ms threshold and `unstable_resumeSession` never invoked `profiler.finish()`, leaving 500–999ms loads without stage-level breakdown logs.

## Goals and Non-Goals

### Goals

- Parallelize side-effect-free read checks and post-restore hydration in `restoreSessionCore` while preserving exact error precedence, ownership locks, archive coordinator fencing, and channel/live-conversation semantics.
- Avoid redundant `realpathSync.native` and full-directory `readdir` scans during ACP cold `loadSession` / `unstable_resumeSession` via a strictly fenced, bounded directory index helper, without breaking per-request settings freshness or multi-workspace trust isolation.
- Emit compact single-line stage breakdown diagnostics (`>=500ms`, zero sensitive fields, silent below threshold) for both `load` and `resume` while reducing net line count in `acpAgent.ts`.

### Non-Goals

- Changing ACP wire protocol schemas or session ownership/archive lock ordering.
- Caching mutable `LoadedSettings` across setting/env edits or skipping `getSessionLocation` ownership validation.

## Proposed Design

### 1. Daemon-Side Parallel Read & Post-Restore Hydration (`session-restore.ts`)

- Once `restoredStorageSessionId` is resolved, issue `assertSessionRestorable`, creation/live metadata loading, and (for non-live runtimes) `readWorktreeSessionStrict` concurrently via `Promise.allSettled`, then validate and rethrow in exact original precedence order.
- Run post-restore `hydrateSessionDisplayName` and `readRecentPromptTerminals` concurrently while preserving `assertRuntimeGenerationOpen` cleanup and error ordering.

### 2. Bounded ACP Restore Helpers (`packages/cli/src/acp-integration/session-load-helpers.ts`, `acpAgent.ts`)

- `loadSessionSettingsForRestore`: when `path.resolve(daemonRoot) === path.resolve(loadDir)`, bypass redundant `isDaemonOwnWorkspace` `realpathSync.native` and call `loadSettingsCached` directly (still invalidated immediately on settings/`.env` mtime/size/ino or trust changes); cross-directory/worktree loads continue through full `loadSessionSettings`.
- `resolvePersistedSessionIdForRestoreCached`: maintain a bounded LRU (32 directories) mapping lowercase filenames in `chats/` and `chats/archive/`, validated by `mtimeMs:ctimeMs:ino` and a 50ms racily-clean window; single-candidate hits skip full `readdir` and go straight to `getSessionLocation` for readability and project-ownership validation. Misses, multi-candidate collisions, freshly mutated directories, errors, or partial test mocks fall back to authoritative `resolvePersistedSessionIdForRestore`.
- `createSessionRestoreDiagnosticProfiler`: reuse `createAcpSessionRestoreProfiler` at a **500ms** threshold, logging one compact stage breakdown line (`[ACP] Slow session_restore[load|resume] ...`) to `debugLogger.warn` and `stderr` only when `>=500ms`; wire missing `profiler.finish()` into `unstable_resumeSession`.

## Design Decisions, Constraints, and Risks

- **Exact error order preservation**: Using `Promise.allSettled` followed by sequential inspection prevents a later check's error from masking an earlier check's canonical error (e.g., `SessionNotFoundError` vs worktree validation errors).
- **Ratchet discipline**: Moving `resolvePersistedSessionIdForRestore` into `session-load-helpers.ts` yields a net **-6 lines** in `acpAgent.ts`.

## Validation Plan and Acceptance Criteria

- Unit tests (`packages/cli`): 7 restore/helper suites (195/195 passed, including new `session-restore.parallel.test.ts` and `session-load-helpers.test.ts`) + `acpAgent.test.ts` load/resume suite (132/132 passed with `env -u QWEN_CODE_SERVE`).
- Packaged Daemon A/B (integrated `05ab03514824` vs base `812d5fc9092e`, 5 real `POST /session/:id/load` calls all `200 OK`): initial cold load `827.0ms → 781.5ms`, subsequent warm ACP loads `69.6–70.1ms → 50.4–52.4ms` (~25% faster).

## Follow-up Work

- Use the new `>=500ms` `[ACP] Slow session_restore` stage breakdown telemetry from production logs to target the next dominant stage (`config_setup` vs `history_replay`) in a follow-up slice if needed.
