# Session Transcript Compaction and 413 Self-Heal

[English](session-transcript-compaction.md) | [简体中文](session-transcript-compaction.zh-CN.md)

Status: implemented in this PR (backend closed loop). The Web Shell surface,
the writer-side snapshot diet, and the re-anchor budget follow in separate PRs.

## Problem

`SESSION_TRANSCRIPT_MAX_INDEX_BYTES` is a hard 1 GiB ceiling on the transcript
snapshot the reader will index. A session whose `.jsonl` grows past it can no
longer be opened: every read path raises
`SessionTranscriptTooLargeError(dimension: 'snapshot')`, which the daemon maps
to `413 transcript_too_large`. Once the session leaves the live set there is no
way back in — the transcript is bricked.

Before PR #20134, `chatRecordingService` wrote the full attribution snapshot
inline as a `system:attribution_snapshot` record on every change. On long
sessions those records dominate the file (86–91% of bytes in the observed
corpus). PR #20134 moved new writes to a `<sid>.attribution.json` sidecar but
deliberately performed no disk migration, so historical transcripts keep every
inline snapshot they ever wrote.

Observed on the local daemon: six sessions between 1.15 and 1.41 GiB are already
unreadable, and seven more sit at 835–982 MiB, one busy week away from the same
cliff. Neither the CLI, the daemon, nor housekeeping could reclaim that space
losslessly.

## Current state

- The reader rejects an oversized snapshot in `buildIndex` before any decode.
- `sessionService` and the Rust catalog scanner both read `custom_title` and
  `session_source` from a **64 KiB tail window** (`TAIL_READ_SIZE`,
  `LITE_READ_BUF_SIZE`), with a head-window fallback for the title. The writer
  re-appends those anchors every 32 KiB (`METADATA_REANCHOR_BYTES`) precisely so
  the newest anchor stays inside that window.
- `session-writer-lease` is the exclusive lifetime writer gate;
  `acquireSessionArchiveWriteLock` plus the archive generation fence serialize
  short storage mutations against legacy recorders. The lease additionally
  requires the log to end with a newline — a torn tail is treated as a transcript
  changed outside its writer.
- Attribution sidecars are written by `writeSessionAttributionSidecarAsync`
  (atomic, `0o600`, no-follow, 16 MiB cap).

## Goals

1. Reclaim the reclaimable bytes of a historical transcript **losslessly**.
2. Make the read side self-heal transparently when the heal provably fits under
   the index cap.
3. Give operators an explicit CLI and REST surface, and a preventive sweep so
   sessions stop crossing the cliff in the first place.

## Scope boundaries

This PR does **not** touch:

- The Web Shell recovery UI — that is a separate PR. The single exception is one
  mechanical line in the exhaustive `DAEMON_CHAT_CAPABILITY_MAP`
  (`session_transcript_compact: []`): the map is keyed by `ServeFeature`, so a
  new registry tag is a compile error until it receives an explicit decision.
  The empty array is the conservative "no chat region flips" decision, identical
  to `session_retire_if_idle`; no component, style, or behavior changes.
- `packages/core/src/services/chatRecordingService.ts` — the writer-side diet
  and re-anchor budget are separate PRs.
- The Rust scanner sources and the vendored binaries — no `.rs` change, so no
  binary rebuild is required.
- Archived-session pre-checks in `sessionService.loadArchivedSession`: an
  archived transcript over the caller's `maxBytes` still raises 413 before the
  restore read. Archived sessions heal through the explicit CLI/REST surface.
- Restore reads (`readSessionRestoreTranscript` behind CLI `/resume`, ACP
  `loadSession`, and daemon `/load`): their `maxBytes` budgets are at most
  256 MiB, far below the 1 GiB heal threshold, and a rename-based heal would
  change the inode that `loadSessionFromState` asserts against its pre-read
  archive identity. The restore path is deliberately not wrapped (both restore
  projection reads pass `allowAutoCompact: false` to `getCachedIndex`);
  `sessionService.ts` is unchanged.

## Proposed solution

### Core primitive: `session-transcript-compactor.ts`

`inspectSessionTranscriptCompaction(filePath)` streams the file once and returns
`{ fileBytes, overIndexCap, attributionSnapshotCount, attributionSnapshotBytes,
redundantReanchorCount, redundantReanchorBytes, estimatedAfterBytes, canCompact }`.
It never writes.

`compactSessionTranscript(options)` performs the rewrite under an exclusive
gate:

1. Acquire `SessionWriterLease` (`reclaimPolicy: 'local'`,
   `takeoverPolicy: 'never'`). A held or sealed lease, or a lock whose ownership
   cannot be verified, returns `{ status: 'busy' }` — a live session is never
   rewritten. Then take `acquireSessionArchiveWriteLock`, read the archive
   generation, and assert it once (this also rejects a transcript already
   present under `archive/`). That captured generation is asserted again right
   before the rename, so an advance between plan and replace aborts as `busy`.
2. Plan: strip **every** inline `system:attribution_snapshot`; strip
   `system:custom_title` / `system:session_source` re-anchor duplicates whose
   value equals the newest anchor of that subtype, keeping the newest one.
3. Tail-window guard: a subtype's duplicates are only stripped while the newest
   anchor stays fully inside the 64 KiB tail window **after** the rewrite. The
   distance is computed from the bytes removed after that anchor, including the
   other subtype's removals. If it would drift out, that subtype is left intact.
   Anchors with a different value are never stripped.
4. Rewrite to a same-directory `.compact-<uuid>.tmp` (never `.jsonl`, so no
   directory scanner mistakes it for a session). Stale `.compact-*.tmp` files
   older than 10 minutes (crashed processes) are reaped when a compaction
   starts. Retained lines that are not rewired are emitted **byte-for-byte**; a
   rewired line only substitutes the ASCII `parentUuid` token in the original
   line bytes, so malformed UTF-8 elsewhere on the line is preserved too. A
   `parentUuid` pointing at a removed node folds along the removed chain to the
   nearest retained ancestor, with a visited set against cycles. The source's
   trailing-newline state is reproduced.
5. Fail-closed reference guard: a removed uuid may appear in a retained line
   only as its single top-level `parentUuid`. Any other occurrence aborts the
   whole rewrite (`status: 'unsafe'`) rather than silently breaking a reference
   this module does not model.
6. Second streaming verification of the written file: no new parse errors, no
   dangling `parentUuid`, and a record-type census identical to the source minus
   exactly the stripped records.
7. Migrate the **last legal** attribution snapshot to `<sid>.attribution.json`
   via `writeSessionAttributionSidecarAsync` when no sidecar exists yet, then
   require the sidecar to exist as a regular file: the sidecar writer silently
   skips payloads above its 16 MiB cap, and that skip aborts as `unsafe`. This
   happens after the rewrite proved safe and before the replace, so a refusal
   leaves no sidecar behind. Only that HEAD snapshot survives: a checkpoint fork
   (`atRecordId`) of a compacted legacy transcript inherits no attribution,
   matching a sidecar-era session, which keeps no per-turn inline history. If a
   later step (source re-check, backup, archive-generation re-assert, or rename)
   aborts, a sidecar this compaction created is removed again.
8. Re-check the source `size`/`mtimeMs`/`dev`/`ino`, optionally copy a full
   backup into `backupDir`, assert the archive generation captured in step 1
   again, then atomically `rename` the temp over the source with the original
   permission bits. Failures clean the temp file up, and remove a sidecar this
   compaction created whenever the rename did not happen.

`tryAutoCompactOversizedTranscript(options)` coordinates per canonical path with
a single-flight map. It acts only when the file is over the cap, the probe finds
reclaimable redundancy, and `estimatedAfterBytes` is **strictly below** the cap.
Busy, unreclaimable, or still-oversized transcripts return `false` fast, so the
caller rethrows the original 413 instead of looping.

### Read-side wiring

- `session-transcript-reader.ts`: the oversized guard in `buildIndex` delegates
  to `assertTranscriptSnapshotIndexable` (same warn, same 413), and
  `getCachedIndex` becomes a thin wrapper over `getCachedIndexOnce` through
  `withTranscriptAutoCompact`, except when a caller passes
  `allowAutoCompact: false`. On a `snapshot`-dimension 413 the wrapper heals
  once and retries with the **replaced file's** identity, size, and mtime. Both
  restore projection reads (`readRestoreProjection` and
  `readLiveRestoreProjection`) pass `allowAutoCompact: false`, so restore reads
  keep their 413 and never rename the file; `readPage` and turn-index reads keep
  the heal. The cursor and turn-index snapshot tokens now read `fileIdentity` /
  `snapshotSize` / `lastUpdated` from the built index, so a healed read issues a
  token describing the bytes that actually exist (a no-op on the unhealed path,
  where the reader already verified they match).

The reader wiring keeps the file-size ratchet: the reader stays under its
7368-line ceiling and `sessionService.ts` under 7324.

### CLI: `qwen sessions compact`

`qwen sessions compact [sessionId]` with `--all-large`, `--min-mb <N>`
(default 512), `--dry-run`, `--backup-dir <dir>`, `--json`. `--json` emits one
JSON line per session in the same shape as the REST body. A busy or unsafe
transcript sets exit code 1 without aborting the remaining candidates.

### Daemon REST

Capability `session_transcript_compact` (baseline `v1`, registered in the SDK
registry re-exported by `serve/capabilities.ts`, with a `legacy` parity row).

- `POST /workspaces/:workspace/session/:id/compact`
- `POST /session/:id/compact` (optional body `{ workspace?, cwd? }` or
  `?workspace=...`; without a selector the live owner is tried first, then the
  persisted owner is resolved across **active** managed entries — never the
  primary runtime by default, and a session found only in a non-active entry
  returns `503 workspace_runtime_unavailable`)

Ownership is `persisted-workspace`. Unknown, untrusted, draining, and removed
workspaces follow the shared workspace failure semantics and never fall back to
primary. The mutation gate runs strict, and the rewrite is serialized through
`SessionArchiveCoordinator.runSharedMany`.

Request body (optional): `{ dryRun?: boolean }`. A present non-boolean `dryRun`
returns `400 invalid_dry_run` and leaves the transcript untouched.

`200 OK`:

```json
{
  "v": 1,
  "sessionId": "<id>",
  "status": "compacted" | "already_compact" | "dry_run",
  "beforeBytes": 1358873327,
  "afterBytes": 160519553,
  "savedBytes": 1198353774,
  "removedRecords": { "attributionSnapshots": 3040, "redundantReanchors": 0 },
  "rewiredParentUuids": 6055,
  "migratedAttributionSidecar": true
}
```

`409 Conflict` (live session or writer lease held):
`{ "error": "...", "code": "session_busy", "sessionId": "<id>" }`

`404 Not Found`:
`{ "error": "...", "code": "session_not_found", "sessionId": "<id>" }`

A fail-closed refusal additionally returns `422` with
`code: "transcript_compact_unsafe"`. It is deliberately not folded into
`session_busy`, which would tell the operator to close a session that is not the
problem.

### Housekeeping

`runTranscriptCompactSweep` is an isolated sweep in `daemon-housekeeping.ts`.
Per runtime base it scans the active and archive chats directories for
non-live transcripts at or above 512 MiB that still carry reclaimable inline
snapshots, and rewrites **at most two per pass**. Busy writers and unreclaimable
files are skipped silently; a refusal never aborts the remaining candidates.
Each runtime base's sweep is wrapped in `runThrottledOnce` with a
`.transcript-compact-<hash>` marker under the global Qwen dir, so restarts
within 24 h do not re-stream the corpus; the marker participates in the
first-pass catch-up delay check. Stale `.compact-*.tmp` scratch files are reaped
in every chats directory outside the two-rewrite budget. The pass runs on the
existing 24 h housekeeping cycle.

## Design decisions and rationale

- **Lease first, archive lock second.** The archive lock alone cannot prove the
  absence of a live writer, so it is never the sole gate.
- **Keep the newest anchor, guard the tail window.** The scanners are the
  contract; stripping is only allowed while their window still sees the value.
  Conservative refusal beats a silent metadata regression.
- **Byte-exact retained lines.** Re-serializing would perturb key order and
  number formatting across the whole conversation. Only the `parentUuid` token
  of a rewired line changes.
- **Verify before replace, migrate before replace.** The census and chain checks
  run against the written temp file; the sidecar lands only after they pass and
  before the source is replaced.
- **Single-flight, single retry.** The heal is idempotent and bounded: one
  compaction per canonical path at a time, one retry per read.
- **Index-owned snapshot tokens.** After a heal the frozen identity must come
  from the index that was actually built, not from the pre-heal stat.

## Constraints

- The writer lease requires a newline-terminated log; a torn tail returns
  `busy` and is left untouched.
- A single line above 64 MiB aborts the rewrite rather than buffering without
  bound in the daemon.
- Compaction is O(file) with three streaming passes (plan, write, verify) and
  JSON-decodes each line. It is a maintenance operation, not a hot path.
- The reference guard recognizes UUID-shaped tokens, which is what every
  writer in this repository emits.

## Risks

- A transcript whose redundancy cannot bring it under the cap stays bricked;
  the read side rethrows the original 413. The writer-side diet PR addresses
  growth at the source.
- The preventive sweep re-inspects large unreclaimable files once per day. The
  24 h cycle and the two-rewrite cap bound the IO.
- The reader and the compactor import each other; both sides only touch the
  other's bindings inside function bodies, so the cycle never observes a
  partially initialized class or constant.

## Validation plan

- Unit: compactor (census, folding, tail guard, reference guard, sidecar
  migration and oversized-snapshot refusal, archive-generation fence, stale
  temp reaping, mode preservation, backup, dry-run, busy, single-flight, retry
  semantics), reader (heal on `readPage` with replaced-file tokens), route
  (contract body, 409/404/422, `400 invalid_dry_run`, draining workspace 503,
  workspace failure semantics, selectors), housekeeping sweep (threshold, live
  exclusion, per-pass cap, throttle marker, stale temp reaping), CLI command
  (selection, JSON shape, exit codes).
- `npm run build && npm run typecheck`, the TS file-size ratchet, lint/format.
- Real environment: an isolated `qwen serve` with a synthetic >1 GiB transcript
  carrying inline snapshots and `parentUuid` chains; assert the qualified
  compact route, transparent 413 recovery, `409 session_busy` for a live
  session, and the CLI dry-run/real compaction.

## Acceptance criteria

- A bricked historical session opens again after a heal, with no conversation
  record lost and no new dangling `parentUuid`.
- A live session is never rewritten.
- The newest `custom_title` / `session_source` remain readable by both scanners.
- The REST body matches the shared contract byte-for-byte in field names.
- All ratchets stay green.

## Open questions

- Whether the preventive threshold should become operator-configurable.
- Whether archived-session pre-checks should also heal inline (currently they
  rely on the explicit surface).
