# Session Attribution Sidecar Persistence

[English](session-attribution-sidecar.md) | [简体中文](session-attribution-sidecar.zh-CN.md)

Status: Implemented

## Problem Statement

`ChatRecordingService.recordAttributionSnapshot()` previously appended a full `system:attribution_snapshot` record to `<sessionId>.jsonl` on every non-retry turn whose serialized snapshot differed from the previous write. Because `CommitAttributionService` increments `promptCount` on every user turn and tracks every modified file in `fileStates`, long-lived sessions repeatedly serialized the entire `fileStates` map into the append-only transcript (`O(turns * files)` growth).

In production (`qwen serve` `0.29.9`), a single session transcript (`abfb5860-aa5d-463d-b1a8-f20ff111e62f.jsonl`) grew to **1,217,347,954 bytes (1.13 GiB)**, crossing `SESSION_TRANSCRIPT_MAX_INDEX_BYTES` (1 GiB) and permanently failing to open with `HTTP 413 transcript_too_large`. Of that 1.13 GiB file, **2,966 `system:attribution_snapshot` lines accounted for 994.02 MiB (85.6%)** while all real conversation messages, tool results, and telemetry together were only ~167 MiB. Every oversized snapshot (>64 KiB) also pushed metadata anchors past `METADATA_REANCHOR_BYTES`, triggering thousands of redundant `custom_title` and `session_source` re-anchors.

Although PR #20110 isolates `CommitAttributionService` per session to stop cross-session accumulation inside a shared ACP process, append-only per-turn persistence still causes quadratic transcript bloat in long single sessions and on every resume of existing sessions that already carry large snapshots.

## Current State

- On resume, both `SessionTranscriptReader.readRestoreProjection()` and `LlmClient.restoreAttributionFromSession()` only consume the **last** attribution snapshot; all earlier snapshots in `.jsonl` are dead weight.
- Other mutable latest-value-only session metadata (`.title.json`, `.branch.json`, `.artifacts.json`, `.goal.json`, `.prompt-time.json`, `.recency.json`) already use per-session sidecar files next to `<sessionId>.jsonl`.
- `PersistedSessionListCache` ignores filenames outside `.jsonl`, `.title.json`, and catalog-relevant sidecars, so writing `.attribution.json` does not invalidate the workspace session catalog.

## Goals

1. Keep local JSONL session attribution persistence constant-size (`O(files)`) by storing only the latest snapshot in an atomic overwrite-in-place sidecar `<chatsDir>/<sessionId>.attribution.json`.
2. Stop appending `system:attribution_snapshot` records to local `<sessionId>.jsonl` transcripts (including during `restoreToolBranch` and `forkSession`).
3. Maintain full backward compatibility for existing sessions whose latest attribution snapshot still lives inside `<sessionId>.jsonl`.
4. Integrate `<sessionId>.attribution.json` cleanly into every session lifecycle operation: restore (selective daemon restore and full CLI `/resume`), archive/unarchive, conflict reconciliation, delete, fork/branch, `/cd` project relocation, and writer-lease / archive-generation fencing.
5. Keep Managed sessions (`ManagedSessionRecordSink`) unchanged, since Managed logs own their metadata directly.

## Non-Goals / Scope Boundaries

- Does not change in-memory `CommitAttributionService` isolation (addressed independently by PR #20110).
- Does not retroactively rewrite existing `.jsonl` files on disk during read/resume; existing sessions immediately stop growing from `attribution_snapshot` on their next turn, and forking a legacy session strips historical `attribution_snapshot` lines from the fork.
- Does not modify the Rust `qwen-session-scan` helper; legacy `attribution_snapshot` indexing remains intact for backward-compatible fallback.

## Proposed Solution

### 1. Sidecar Format and Module (`packages/core/src/services/session-attribution-sidecar.ts`)

Store the latest snapshot beside the transcript at `<chatsDir>/<sessionId>.attribution.json` as compact single-line JSON (`0o600`):

```json
{
  "version": 1,
  "updatedAt": "2026-12-12T00:00:00.000Z",
  "snapshot": {
    "type": "attribution-snapshot",
    "version": 1,
    "surface": "cli",
    "fileStates": {},
    "promptCount": 1,
    "promptCountAtLastCommit": 0
  }
}
```

- **Write path (`writeSessionAttributionSidecarAsync`)**:
  - Serializes concurrent writes per resolved path via an in-process queue so an older snapshot cannot rename over a newer one.
  - Invokes `assertCanCommit()` before creating directories and again inside `atomicWriteFile(..., { mode: 0o600, noFollow: true, assertCanCommit })` immediately before rename.
  - Uses `noFollow: true` so pre-placed symlinks are replaced rather than written through.
- **Read path (`readSessionAttributionSidecar` / `readSessionAttributionSidecarAsync`)**:
  - Opens with `openSyncNoFollow` / `openNoFollow({ nonBlocking: true })`, verifies `stat.isFile()` on the opened descriptor (rejecting symlinks, directories, and writer-fed FIFOs), enforces `MAX_ATTRIBUTION_SIDECAR_BYTES = 16 MiB` on both `stat.size` and bounded chunked reads, validates `version === 1` and `snapshot.type === 'attribution-snapshot'`, and closes descriptors best-effort in `finally`.
  - Honors `AbortSignal` on async reads; returns `undefined` on missing/corrupt/unreadable files so callers fall back cleanly.
- **Fenced writer (`writeFencedSessionAttributionSidecar`)**:
  - In leased mode, calls `lease.assertOwnedAndUnchanged()` before writing and re-checks `!lease.isReleased` in `assertCanCommit`.
  - In legacy non-leased mode, acquires `acquireSessionArchiveWriteLock`, checks `assertSessionArchiveGeneration`, and re-checks `lock.assertHeld()` in `assertCanCommit`.
- **Lifecycle helpers**: `removeSessionAttributionSidecar`, `moveSessionAttributionSidecar` (atomic rename with fd-bound no-follow EXDEV fallback), `extractLastLegacyAttributionSnapshot`, `resolveRestoredAttributionSnapshot`, and `copyForkAttributionSidecar`.

### 2. Recording Path (`ChatRecordingService`)

- `recordAttributionSnapshot(snapshot)` always clears `cachedGitBranch` so turn-boundary git branch refreshes are preserved.
- Managed sessions (`this.managedSink`) keep appending `attribution_snapshot` through `appendRecord`.
- Local JSONL sessions deduplicate by `JSON.stringify(snapshot)` and chain `writeFencedSessionAttributionSidecar` onto `this.operationTail`, so `flush()` and `close()` drain pending sidecar writes before lease release or `/cd` migration, and archive/lease fences stop stale recorders from recreating active sidecars.
- Sidecar write errors are logged and roll back `lastAttributionSnapshotJson` (only if still equal to the failed snapshot) so the next turn retries without calling `enterWriteFailure` or degrading JSONL recording.
- `restoreToolBranch` only re-appends `attribution_snapshot` when `this.managedSink` is active.

### 3. Restore Precedence (`SessionTranscriptReader`, `SessionService`, `LlmClient`)

- **Precedence**: valid `<sessionId>.attribution.json` takes precedence over legacy JSONL `attribution_snapshot` records; missing or corrupt sidecars fall back to the last valid legacy `attribution_snapshot` record in `.jsonl`.
- **`SessionTranscriptReader.readRestoreProjection`**: reads `.attribution.json` asynchronously before selective record reads. When present and valid, it populates `runtime.attributionSnapshot` directly and skips reading legacy `attributionUuid` bytes from `.jsonl`.
- **`SessionService.loadSessionFromState`**: reads `.attribution.json` from `path.dirname(filePath)` (supporting both active and archived sessions) and exposes `ResumedSessionData.attributionSnapshot`.
- **`LlmClient.restoreAttributionFromSession`**: calls `resolveRestoredAttributionSnapshot(conversation.messages, resumedSessionData.attributionSnapshot)`.

### 4. Lifecycle Integration (`SessionService`, `Config`)

- **Archive / Unarchive / Move (`moveSessionSidecars`)**: moves `<sessionId>.attribution.json` alongside the transcript.
- **Archive Conflict Reconciliation (`reconcileSidecarsOnConflict`)**: removes the dropped lineage's `.attribution.json` so the surviving lineage stays authoritative.
- **Delete (`cleanupRemovedSessionFiles`)**: removes `<sessionId>.attribution.json` from both active and archived directories.
- **Fork (`forkSession`)**: filters `attribution_snapshot` out of copied JSONL records so forks of legacy bloated transcripts drop historical snapshots immediately. After commit, `copyForkAttributionSidecar` copies the source sidecar (or legacy JSONL fallback) for HEAD forks, and for historical `atRecordId` forks only copies any legacy snapshot at or before `atRecordId` (never leaking post-checkpoint HEAD sidecar edits).
- **`/cd` Relocation (`Config.getCurrentSessionArtifactMoves`)**: includes `${this.sessionId}.attribution.json` in migrated session files after `chatRecordingService.flush()`.

## Design Decisions and Rationale

- **Overwrite-in-place sidecar vs. JSONL delta encoding**: Only the latest attribution state is ever read on resume. A sidecar matches the established pattern of `.title.json`, `.branch.json`, `.artifacts.json`, and `.goal.json`, eliminates `O(turns)` transcript growth completely, avoids pushing tail metadata anchors past 64 KiB, and needs no Rust scanner schema changes.
- **Best-effort sidecar error handling**: Commit attribution is auxiliary metadata; a failed sidecar write must never fail `flush()` or degrade conversation transcript durability.
- **Historical fork isolation**: Copying the live HEAD sidecar when `atRecordId` is set would attribute edits made _after_ the checkpoint to the branched history, so historical forks ignore the HEAD sidecar.

## Constraints and Risks

- **File-size ratchets**: `chatRecordingService.ts`, `sessionService.ts`, `session-transcript-reader.ts`, `client.ts`, and `config.ts` are pinned in `scripts/ts-file-size-ratchet.json`. Isolating sidecar I/O and helpers in `session-attribution-sidecar.ts` keeps all touched files at or below their ceilings.
- **Mixed-version downgrade**: If a session runs on a newer version (creating `.attribution.json`), then downgrades to an older version (appending a newer `attribution_snapshot` to `.jsonl`), and upgrades again, the sidecar takes precedence until the next turn overwrites it. This is accepted because commit attribution is best-effort and normal upgrades never append to `.jsonl`.
- **Conflict surface with PR #20110**: Avoids overlapping edits with PR #20110's per-session `CommitAttributionService` wiring in `client.ts`, `config.ts`, and `commitAttribution.ts`.

## Validation Plan

1. Unit and real-filesystem integration tests in `packages/core/src/services/session-attribution-sidecar.test.ts` covering sidecar round-trip, symlink/FIFO/size/abort hardening, best-effort close, serialization, `assertCanCommit` fencing, 20-turn `ChatRecordingService` 0-JSONL-bloat verification, Managed sink preservation, archive/lease fencing, `SessionTranscriptReader` restore precedence/fallback, `SessionService` archive/unarchive/conflict/delete/fork (HEAD and `atRecordId`), and legacy fallback parsing.
2. Updated unit tests in `packages/core/src/services/chatRecordingService.test.ts` and `packages/core/src/config/config.test.ts`.
3. Regression suites: `sessionService.test.ts`, `session-transcript-reader.test.ts`, `client.test.ts`, `managed-session-record-sink.test.ts`, `persisted-session-list-cache.test.ts`.
4. Full gates: `npm run build`, `npm run typecheck`, `node scripts/ts-file-size-ratchet.mjs`, `node .github/scripts/check-test-file-size.mjs`, ESLint, and Prettier check.

## Acceptance Criteria

- Recording N distinct attribution snapshots on a local JSONL session writes 0 `attribution_snapshot` lines to `<sessionId>.jsonl` and maintains a single bounded `<sessionId>.attribution.json` sidecar holding the latest snapshot.
- Existing sessions with only legacy JSONL `attribution_snapshot` records restore identically via both selective restore and full `/resume`.
- Archive, unarchive, conflict reconciliation, delete, fork (HEAD and checkpoint), and `/cd` migration keep `.attribution.json` consistent without orphaned or leaked files.
- Managed sessions continue routing `attribution_snapshot` through `ManagedSessionRecordSink` without creating local `.attribution.json` files.
- All build, typecheck, ratchet, lint, format, and unit/integration checks pass.
