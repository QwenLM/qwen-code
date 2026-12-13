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
  - Serializes concurrent writes per resolved path through the shared `serializeFileOperation` helper (`omni/json-cache-file.ts`), already used by the sibling prompt-time sidecar, so an older snapshot cannot rename over a newer one.
  - Invokes `assertCanCommit()` before creating directories and again inside `atomicWriteFile(..., { mode: 0o600, noFollow: true, assertCanCommit })` immediately before rename.
  - Uses `noFollow: true` so pre-placed symlinks are replaced rather than written through.
  - Applies the same `MAX_ATTRIBUTION_SIDECAR_BYTES` bound on the serialized payload: an oversized snapshot is skipped with a warning so it cannot replace a sidecar the reader would still accept.
- **Read path (`readSessionAttributionSidecarAsync`)**: the only reader, used by every production caller.
  - Opens with `openNoFollow({ nonBlocking: true })`, verifies `stat.isFile()` on the opened descriptor (rejecting symlinks, directories, and FIFOs), enforces `MAX_ATTRIBUTION_SIDECAR_BYTES = 16 MiB` on both `stat.size` and bounded chunked reads, validates `version === 1` and `snapshot.type === 'attribution-snapshot'`, and closes the descriptor best-effort in `finally`.
  - Returns `undefined` on missing/corrupt/unreadable files so callers fall back cleanly. There is no `signal`/`maxBytes` option and no synchronous export: no production caller passed either option or called the sync reader, so the read cap is exercised at its real 16 MiB boundary rather than a lowered test bound. The EXDEV move fallback keeps its own fd-bound synchronous bounded read.
- **Fenced writer (`writeFencedSessionAttributionSidecar`)**: takes `snapshot: AttributionSnapshot | undefined`; `undefined` removes the sidecar under the identical fence, which is how a rewind invalidates it.
  - In leased mode, calls `lease.assertOwnedAndUnchanged()` before writing and re-checks `!lease.isReleased` in `assertCanCommit`.
  - In legacy non-leased mode, acquires `acquireSessionArchiveWriteLock`, checks `assertSessionArchiveGeneration`, and re-checks `lock.assertHeld()` in `assertCanCommit`.
  - The removal arm runs inside the same per-path `serializeFileOperation` queue as the write arm, with `assertCanCommit()` immediately before the unlink. Removing outside the queue would let a write already queued for that path rename the snapshot back over the rewind.
- **Lifecycle helpers**: `removeSessionAttributionSidecar`, `moveSessionAttributionSidecar` (atomic rename with fd-bound no-follow EXDEV fallback), `extractLastLegacyAttributionSnapshot`, `resolveRestoredAttributionSnapshot`, and `copyForkAttributionSidecar`.

### 2. Recording Path (`ChatRecordingService`)

- `recordAttributionSnapshot(snapshot)` always clears `cachedGitBranch` so turn-boundary git branch refreshes are preserved.
- Managed sessions (`this.managedSink`) keep appending `attribution_snapshot` through `appendRecord`.
- Local JSONL sessions deduplicate by `JSON.stringify(snapshot)` and chain `writeFencedSessionAttributionSidecar` onto `this.operationTail`, so `flush()` and `close()` drain pending sidecar writes before lease release or `/cd` migration, and archive/lease fences stop stale recorders from recreating active sidecars.
- The dedup key is set only after the write is queued — and, in the managed arm, only after `appendRecord` returns — so a synchronous setup failure leaves the next identical snapshot free to retry on either path.
- Sidecar write errors are logged and roll back `lastAttributionSnapshotJson` (only if still equal to the failed snapshot) so the next turn retries without calling `enterWriteFailure` or degrading JSONL recording.
- `restoreToolBranch` never re-appends `attribution_snapshot`. Its entry guard rejects a recorder that owns a `managedSink`, so the former managed-only replay branch was unreachable and has been removed; managed attribution lives in the managed log, local attribution in the sidecar.
- **Rewind invalidation**: `rewindRecording` and `restoreToolBranch` both queue a fenced removal, so a resume before the next turn cannot restore the pre-rewind snapshot. A legacy session then falls back to the last retained transcript record (matching the pre-sidecar behavior); a session written by this build restores no attribution until its next turn writes a fresh sidecar.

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
- **Historical fork isolation**: Copying the live HEAD sidecar when `atRecordId` is set would attribute edits made _after_ the checkpoint to the branched history, so historical forks ignore the HEAD sidecar. A legacy-format source still yields its checkpoint-era record; a source written by this build keeps no per-turn history, so such a fork inherits no attribution until its own first turn. Carrying the HEAD sidecar under an "at or before the checkpoint" test was rejected: counting transcript user records is not a faithful proxy for `promptCount`, because mod, cron, and retry re-entries also write user records without bumping it, so the test could over-estimate the checkpoint and leak post-checkpoint state.
- **Rewind removes rather than rewrites**: exact checkpoint-era attribution is unrecoverable once only the latest value is stored, so the sidecar is dropped instead of being rewritten from live in-memory state (which still contains the rewound edits). Empty attribution is preferable to an inflated prompt count and stale entries.
- **Symmetric byte cap**: a write the reader would reject must not destroy the last readable sidecar, so the payload bound mirrors the read bound.

## Constraints and Risks

- **File-size ratchets**: `chatRecordingService.ts`, `sessionService.ts`, `session-transcript-reader.ts`, `client.ts`, and `config.ts` are pinned in `scripts/ts-file-size-ratchet.json`. Isolating sidecar I/O and helpers in `session-attribution-sidecar.ts` keeps all touched files at or below their ceilings.
- **Mixed-version downgrade**: If a session runs on a newer version (creating `.attribution.json`), then downgrades to an older version (appending a newer `attribution_snapshot` to `.jsonl`), and upgrades again, the sidecar takes precedence until the next turn overwrites it. This is accepted because commit attribution is best-effort and normal upgrades never append to `.jsonl`.
- **Conflict surface with PR #20110**: The initial revision avoided overlapping edits with PR #20110's per-session `CommitAttributionService` wiring in `client.ts`, `config.ts`, and `commitAttribution.ts`.
- **Composition after #20110 landed**: #20110 merged to main while this PR was open, so the branch merged it and resolved the single `client.ts` conflict by keeping both semantics: restore still resolves sidecar-over-legacy through `resolveRestoredAttributionSnapshot`, and the resolved snapshot is handed to the per-session service via `config.getCommitAttributionService()` rather than a process-wide singleton. The sidecar supplies the value; #20110 decides which session owns it.

## Review Follow-up Round

The inline review threads and the round-5 sandbox verification raised eleven items. All are closed in this revision; the ones that describe a guard or a test window now have a fixture that a targeted mutation kills.

| item                                    | change                                                                        | mutation that now fails                                                                                            |
| --------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| R2-2 removal bypassed the write queue   | removal runs inside the same per-path queue, fenced immediately before unlink | reverting to an immediate unlink fails `orders a fenced removal after a write already queued for the same sidecar` |
| R1-5 duplicated serializer              | own `mutationQueue` deleted in favour of the shared `serializeFileOperation`  | none — behaviour preserved, write-serialization test still green                                                   |
| R1-6 test-only read surface             | synchronous export, `signal` and `maxBytes` removed                           | none — dead surface deleted; the cap is pinned at the real 16 MiB boundary instead                                 |
| R1-2 unreachable managed replay         | dead `managedSink` spread removed from `restoreToolBranch`                    | none — the entry guard proves unreachability                                                                       |
| R2-1 / M3 FIFO arms not discriminating  | writer-closed FIFO arm added                                                  | removing `fstat.isFile()` from the async reader fails that arm                                                     |
| R1-3 chunk loop never executed          | multi-chunk round-trip above 64 KiB added                                     | breaking after the first chunk fails it                                                                            |
| N8 inner lease re-check unwitnessed     | release-inside-the-pre-write-assert test added                                | dropping the `isReleased` re-check fails it                                                                        |
| R2-4 dedup reset unwitnessed            | `restoreToolBranch` test now records through the recorder                     | deleting the reset fails the post-restore re-record of the identical snapshot                                      |
| R2-3 managed payload unasserted         | payload deep-equality added                                                   | emptying `systemPayload` fails it                                                                                  |
| R1-4a fence arm pre-satisfied           | pre-archive write added as the live-persistence control                       | never queueing the sidecar fails that control with only this test selected                                         |
| R1-7 archived removal arm pre-satisfied | delete-while-still-archived test added                                        | restricting the cleanup loop to `active` fails it                                                                  |

Measured on this revision: 31/31 across the two sidecar suites (22 + 9), and a 9-row mutation matrix (1 positive control plus 8 mutations) applied through an in-memory Vitest pre-transform substitution — every row KILLED at the assertion named above, with the checkout never modified.

### Expert-review follow-up (P2 / P3)

Two non-blocking notes from the approving expert review are also closed here:

| item                                                                                                                                      | change                                                                                                         | mutation that now fails                                                                                     |
| ----------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| P2 — the managed arm set the dedup key before `appendRecord`, so a synchronous append failure deduped every later identical snapshot away | key assignment moved after `appendRecord`, mirroring the sidecar arm                                           | restoring the old ordering fails `retries an identical managed snapshot after a synchronous append failure` |
| P3 — the stale-failure rollback guard was only exercised in the direction where an unconditional clear also passes                        | added a fixture where write A rejects after newer snapshot B already owns the key, then re-records identical B | dropping the `=== dedupJson` check fails `keeps a newer dedup key when an older sidecar write rejects`      |

With these two rows the matrix is 11 rows, all KILLED; the sidecar suites are 32/32 (22 + 10) and `chatRecordingService.test.ts` is 210/210.

## Validation Plan

1. `packages/core/src/services/session-attribution-sidecar.test.ts` (22 tests) covers sidecar round-trip, symlink/directory/FIFO hardening, the byte cap at its exact 16 MiB boundary on read and above it on write, a multi-chunk round-trip above 64 KiB, best-effort close, write serialization, a removal ordered after a write already queued for the same path, `assertCanCommit` fencing, EXDEV move fallback, `SessionTranscriptReader` restore precedence/fallback, `SessionService` archive/unarchive/conflict/delete (including delete while still archived), HEAD and checkpoint forks (legacy and sidecar-only sources), and legacy fallback parsing. Two FIFO arms are kept: a live writer with no payload (the next non-blocking read raises `EAGAIN`), and a discriminating one where the writer wrote a valid payload and then closed while a reader end stays open — the buffered bytes then read to EOF, so only `fstat.isFile()` can reject the file.
2. `packages/core/src/services/session-attribution-sidecar.recording.test.ts` (10 tests) drives the real `ChatRecordingService` on a real temporary filesystem: 20-turn 0-JSONL-bloat verification, Managed sink preservation including the snapshot payload, an identical managed snapshot retried after a synchronous append failure, rewind invalidation for both new-format and upgraded legacy sessions, a leased write refused after the transcript changed underneath, a leased write refused when the lease is released inside the pre-write assert, archive/lease fencing with a pre-archive write as the live-persistence control, and `restoreToolBranch` leaving no attribution line or stale sidecar while still accepting the identical snapshot again afterwards.
3. Updated unit tests in `packages/core/src/services/chatRecordingService.test.ts` and `packages/core/src/config/config.test.ts`.
4. Regression suites: `sessionService.test.ts`, `session-transcript-reader.test.ts`, `client.test.ts`, `managed-session-record-sink.test.ts`, `persisted-session-list-cache.test.ts`.
5. Full gates: `npm run build`, `npm run typecheck`, `node scripts/ts-file-size-ratchet.mjs`, `node .github/scripts/check-test-file-size.mjs`, ESLint, and Prettier check.

## Acceptance Criteria

- Recording N distinct attribution snapshots on a local JSONL session writes 0 `attribution_snapshot` lines to `<sessionId>.jsonl` and maintains a single bounded `<sessionId>.attribution.json` sidecar holding the latest snapshot.
- Existing sessions with only legacy JSONL `attribution_snapshot` records restore identically via both selective restore and full `/resume`.
- Archive, unarchive, conflict reconciliation, delete, fork (HEAD and checkpoint), and `/cd` migration keep `.attribution.json` consistent without orphaned or leaked files.
- A rewind (turn rewind or tool-branch restore) leaves no sidecar holding pre-rewind state; the next turn writes a fresh one.
- Managed sessions continue routing `attribution_snapshot` through `ManagedSessionRecordSink` without creating local `.attribution.json` files.
- All build, typecheck, ratchet, lint, format, and unit/integration checks pass.
