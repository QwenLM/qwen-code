# Session Open Latency Optimization (S2): Detached Retention Scaling, Warm Attach Fast Path, and Copy-on-Write Replay Redaction

Language: English | [简体中文](./session-open-detached-retention-attach-fast-path.zh-CN.md)

## 1. Background & Problem Statement

Production profiling of a live `qwen serve` daemon (33.1 h uptime, `--max-sessions 64`, 1,170 successful `POST /session/:id/load` calls) revealed an end-to-end session open latency of **P50 1.40 s / P95 4.71 s / P99 8.54 s**, driven in large part by three coupled server-side bottlenecks:

1. **Hard-coded 4-session detached retention cap & 90 s grace window**:
   `packages/acp-bridge/src/session-detached-retention.ts` hard-coded `MAX_DETACHED_RETAINED_SESSIONS = 4`, while `run-qwen-serve.ts` defaulted `DEFAULT_SESSION_PROMPT_SETTLED_CLOSE_GRACE_MS = 90_000`. Under multi-session switching, 728 sessions were closed via `last_client_detached`, and 92.6% of all `POST /session/:id/load` requests reopened a recently detached session (221 within 5 minutes, 490 within 30 minutes). Over half of session switches were therefore forced onto the ~1.16 s cold restore path.
2. **Heavy warm `attached` path (P50 245 ms / P95 1,483 ms, zero `< 50 ms` hits)**:
   In `packages/acp-bridge/src/session-control-plane.ts`, when an already-live session received `POST /session/:id/load` with `historyPageSize`, the `existing` branch unconditionally ran `refreshedReplayFieldsFor` (sending a cross-process ACP `flushOnly` RPC and re-reading/replaying the transcript JSONL from disk), then serially awaited `resolveHistoryAnchorRecordId`, `refreshGeneratedUiStatus` (another cross-process ACP `sessionContext` RPC), and `existing.artifacts.listRestored()`.
3. **Unconditional deep copy of replay payloads during SDK redaction**:
   `redactSdkSurfaceReplay` in `packages/cli/src/serve/routes/session.ts` unconditionally rebuilt `compactedReplay`, `lifecycleReplay`, and `liveJournal` (often up to 2 MiB) on every response—twice on untrusted workspaces—contributing P50 125 ms / P95 306 ms / Max 2,530 ms between the `session load (attached)` log line and HTTP response completion.

## 2. Goals & Non-Goals

### Goals

- Scale detached-session hot retention cleanly with `maxSessions` (and expose explicit configuration on `ServeOptions` and `BridgeOptions`) without breaking bare bridge embedder defaults or existing reclamation guarantees.
- Raise the `runQwenServe` default prompt-settled / detach grace window from 90 s to 300 s (5 minutes) while keeping memory-pressure reclamation, `maxSessions` admission eviction, explicit close/delete, hibernation, and shutdown teardown completely intact.
- Accelerate the warm `attached` `POST /session/:id/load` path via fail-closed replay+anchor caching for idle sessions, parallel read-only tail execution, and short-TTL / event-invalidated `generatedUi` refresh caching.
- Extract `redactSdkSurfaceReplay` out of `routes/session.ts` into a copy-on-write helper that returns clean payloads zero-copy while remaining byte-for-byte identical to the legacy two-pass redactor for both trusted and untrusted workspaces.

### Non-Goals

- Cold restore `doLoadSession` / `initialWorkingDir` / worktree `changeSessionCwd` optimization (covered by S1).
- SDK HTTP `304 Not Modified` / Web Shell open waterfall deduplication (covered by S3).
- Core transcript index cache sizing and scan cancellation (covered by S4).
- Changes to `packages/core/**`, `packages/sdk-typescript/**`, `packages/web-shell/**`, `session-restore.ts`, `acpAgent.ts`, `initial-cwd.ts`, or `transcript-routes.ts`.

## 3. Architecture & Key Decisions

### 3.1 Configurable & Adaptive Detached Retention (`session-attach-tuning.ts`, `session-detached-retention.ts`, `bridgeOptions.ts`, `run-qwen-serve.ts`)

- **Zero-dependency tuning module**: Pure tuning constants and validators (`deriveAdaptiveMaxDetachedRetainedSessions`, `resolveMaxDetachedRetainedSessions`, `DEFAULT_SERVE_GENERATED_UI_REFRESH_CACHE_TTL_MS`, `resolveGeneratedUiRefreshCacheTtlMs`) live in `packages/acp-bridge/src/session-attach-tuning.ts` (exported as `@qwen-code/acp-bridge/sessionAttachTuning`) with zero runtime imports so `qwen serve` startup/validation never pulls `@qwen-code/qwen-code-core` or `node:child_process` into the boot module graph.
- **Adaptive derivation**: Export `deriveAdaptiveMaxDetachedRetainedSessions(maxSessions)` computing `clamp(Math.floor(maxSessions / 4), 4, 16)` (mapping unlimited sentinels `0` / `Infinity` to `16`; other non-finite inputs fail safe to `4`). At `--max-sessions 64` or default `128`, this yields `16`; at `32`, `8`; at `<= 16`, `4`.
- **Fail-closed resolution**: Export `resolveMaxDetachedRetainedSessions(explicit, options)`:
  - Explicit non-negative integers (`0` disables detached retention) and `Infinity` are accepted verbatim; negative, non-integer, or `NaN` values throw `TypeError` (validated at daemon boot via `validateServeTuningBounds` and in `createPromptSettledCloseController`). Exposed programmatically via `ServeOptions` and `BridgeOptions` (no new CLI flag is added; operators control scaling through `--max-sessions`).
  - When `explicit` is omitted: callers specifying an explicit `maxSessions` or opting into `adaptiveWhenUnset: true` (`runQwenServe`) receive the adaptive ceiling; bare `createAcpSessionBridge` embedders that omit both keep the legacy `MAX_DETACHED_RETAINED_SESSIONS = 4` contract so existing single-bridge tests and embedders are unaffected.
- **Grace window**: `DEFAULT_SESSION_PROMPT_SETTLED_CLOSE_GRACE_MS` in `run-qwen-serve.ts` increases from `90_000` to `300_000` (5 min), covering the observed 5-minute reopen cluster while preserving immediate bypass on:
  - `maxSessions` admission eviction (`reclaimForCapacity`, `ignoreCloseGrace: true`),
  - hard/critical memory pressure (`reclaimForPressure`, `ignoreCloseGrace: true`),
  - explicit close/kill, worktree reset, condemned-channel drain, and daemon `shutdown()` (all timers cleared; zero ACP child leaks).

### 3.2 Warm Attach Fast Path (`packages/acp-bridge/src/session-attach-fast-path.ts`)

A dedicated `WeakMap`-backed helper (`createSessionAttachFastPath`) keeps `session-control-plane.ts` wiring minimal (strictly within the diff-scoped file-size budget) and ensures closed/evicted sessions release cache memory automatically via GC.

1. **Idle Replay + Anchor Cache (`resolveReplay`)**:
   - **Eligibility**: Only idle sessions (`!promptActive && goalTurnActive !== true && !backgroundTurn && pendingInteractions.size === 0 && !closing && !activeWorkCloseInFlight`) on local-reader bridges (`opts.readLocalTranscriptPage !== undefined`) with a stat-able local `.jsonl` transcript file.
   - **Cache key**: `(historyPageSize, liveReplayMode, lastEventId, eventEpoch, replayProjectionWatermark, turnErrorEvent, rewindGeneration)` **plus** a high-precision `TranscriptFileStamp` from `fs.stat(path, { bigint: true })` capturing `{ dev, ino, size, mtimeNs, ctimeNs }` and verifying `stats.isFile()`.
   - **Fail-closed invariants**:
     - Any missing/unreadable/non-file transcript or missing local reader returns a `null` stamp -> bypasses and clears cache (SSH / remote hosts and mock-only channels never serve cached replay).
     - Any event published on the session's `EventBus` (observed via `statusCache.onEvent`) or `statusCache.delete` eagerly deletes the session's replay cache entry.
     - Partial (`page.partial === true`), errored (`page.replayError !== undefined`), or in-memory-fallback pages are never marked cacheable (`WeakSet`-tracked via `markCacheableReplay`).
     - **TOCTOU guard**: Capture `stampBefore` before reading and `stampAfter` after reading; populate the cache only if `stampBefore` and `stampAfter` match identically and the session remained live, idle, and at the exact same state key throughout.
   - **Hit behavior**: Reuses both `replayFields` and `historyAnchorRecordId`, skipping the ACP `flushOnly` RPC, disk JSONL replay, and anchor backfill.

2. **Parallel Read-Only Tail (`finishAttachTail`)**:
   - After client registration and any synchronous/async `approvalMode` & `source` mutations, executes `refreshGeneratedUi`, `existing.artifacts.listRestored()`, and (when `historyPageSize === undefined && action === 'load'`) `resolveHistoryAnchorRecordId` concurrently via `Promise.all`, preserving the existing rollback semantics if `assertAttachableSessionEntry` fails afterward.

3. **Short-TTL `generatedUi` Refresh Cache (`refreshGeneratedUi`)**:
   - Configured via `BridgeOptions.generatedUiRefreshCacheTtlMs`: defaults to `0` for direct bridge embedders (preserving strict per-attach re-query semantics in `generated-ui.test.ts`), while `runQwenServe` enables `DEFAULT_SERVE_GENERATED_UI_REFRESH_CACHE_TTL_MS = 15_000` (15 s).
   - **Invalidation**: Observing `statusCache.invalidate` (whenever `'context'` or all kinds are invalidated—covering `workspaceReload` including `generatedUiOnly: true`, MCP mutations, extension/skill/model reloads, permission updates, and prompt lifecycle), `statusCache.delete`, and `statusCache.onEvent` (settings/MCP/extension/config/lifecycle events) bumps a per-session `contextSeq` and deletes the cached entry immediately.
   - **Fail-closed & race safety**: Never caches an `undefined`/failed/cleared receipt. Verifies the net `seqAfterEnd === seqBefore + 2` transition matching `refreshGeneratedUiStatus`'s two `setGeneratedUiStatus` calls (clear before RPC, write validated receipt after RPC) alongside a non-undefined receipt and unchanged `generatedUiRefreshGeneration`; any overlapping external invalidation during an in-flight RPC skips caching.

### 3.3 Copy-on-Write SDK Surface Redaction (`packages/cli/src/serve/server/session-replay-redaction.ts`)

- Extracted `redactSdkSurfaceReplay` out of `packages/cli/src/serve/routes/session.ts` (reducing `routes/session.ts` line count).
- Performs a single linear pass per replay array (`compactedReplay`, `lifecycleReplay`, `liveJournal`):
  - Non-`session_update` frames and unrelated `sessionUpdate` kinds return the exact input reference with zero allocations.
  - Only `available_commands_update` (and `config_option_update` when `!workspaceTrusted`) delegates to the canonical single-event redactors (`omitSkillDetailsForSdkSurface`, `redactWorkflowsFromAvailableCommandsEvent`), guaranteeing byte-for-byte equivalence with the legacy two-pass composition.
  - Allocates a copy of an array only upon encountering the first modified event (`events.slice(0, index)`), preserving untouched sibling arrays and untouched event object references verbatim.
  - When `state` and all three replay lanes are unchanged, returns `session` itself with zero allocations.

## 4. Compatibility & Security Constraints

- **Bare bridge backwards compatibility**: Direct `createAcpSessionBridge` callers without `maxSessions` / `maxDetachedRetainedSessions` retain cap `4`; direct callers without `generatedUiRefreshCacheTtlMs` retain TTL `0`.
- **Untrusted workspace boundary**: `redactSdkSurfaceReplay(session, false)` enforces identical redaction of `workflow_mode`, `workflows` commands, and `availableSkillDetails`, never leaking internal skill bodies or workflow surfaces.
- **No ACP child leaks**: Detached retention remains strictly bounded by both `maxDetachedRetainedSessions` and `maxSessions - 1`, and is bypassed immediately by pressure reclamation, admission eviction, explicit close/delete, and shutdown.
- **File-size ratchet**: `session-control-plane.ts` net growth stays ≤ +25 lines, `run-qwen-serve.ts` ≤ +20 lines, `routes/session.ts` net negative, and all new test files stay under 1,000 lines.

## 5. Verification & Acceptance Criteria

1. **Detached retention capacity & lifecycle**:
   - Adaptive formula verified across `maxSessions` boundaries (`1..128`, `0`, `Infinity`), explicit overrides (`0`, `6`, `Infinity`), and invalid-input `TypeError` fail-closed checks.
   - At `maxSessions: 64`, 16 detached sessions stay warm and the 17th closes immediately; explicit close, re-attach, 300 s expiry, memory pressure, admission eviction, and `shutdown()` all release slots cleanly with the ACP channel killed.
2. **Warm attach fast path**:
   - Real disk `.jsonl` tests confirm replay+anchor cache hits skip `readLocalTranscriptPage` and `flushOnly` RPCs, and fail closed on `historyPageSize`/`liveReplayMode` change, new events, active prompts, file append, same-length rewrite with bumped mtime, inode swap (`rename` with same size+mtime), file deletion (`ENOENT`), mid-read TOCTOU mutation, partial/error pages, and absent local reader.
   - Concurrency barrier tests prove `refreshGeneratedUi`, `artifacts.listRestored()`, and `resolveHistoryAnchorRecordId` overlap via `Promise.all`.
   - `generatedUi` TTL tests prove cache hits within 15 s, expiry after 15 s, immediate invalidation on `workspaceReload` / `mcp_server_changed` / `settings_changed`, no caching on failed/undefined receipts, and fail-closed handling of concurrent in-flight invalidations.
3. **Copy-on-write redaction**:
   - 2 MiB clean trusted payload returns exact `session` and array references (`===`).
   - Partial matches copy only the affected lane and matching event while leaving untouched lanes and source inputs intact.
   - Matrix equivalence tests confirm byte-for-byte identical JSON output against the legacy two-pass redactor across trusted/untrusted and edge shapes.
4. **Repository gates**:
   - `acp-bridge` and `cli` build + typecheck pass, targeted vitest suites (existing + new) pass, ESLint/Oxlint/Prettier pass, and `node scripts/ts-file-size-ratchet.mjs --base 202fdcdb5a0a3278b4c82d34c6e287ff00ccc0b5` exits `0`.
