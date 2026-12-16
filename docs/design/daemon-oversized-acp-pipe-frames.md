# Avoid Oversized (>256 KiB) Inline Payloads Over the ACP Stdio Pipe

[English](daemon-oversized-acp-pipe-frames.md) | [简体中文](daemon-oversized-acp-pipe-frames.zh-CN.md)

- **Issue:** [#19599](https://github.com/QwenLM/qwen-code/issues/19599)
- **PR:** [#19622](https://github.com/QwenLM/qwen-code/pull/19622) (merged)
- **Status:** Implemented
- **Date:** 2026-12-09

## Problem Statement

Real 40-hour `qwen serve` daemon logs recorded 2,440 oversized (>256 KiB) ACP
pipe frames crossing the single-threaded stdio NDJSON channel between the daemon
and child `qwen --acp` processes. Serializing multi-hundred-KiB to multi-MiB
JSON payloads inline over stdio:

- Causes repeated `Buffer` allocations, UTF-8 encoding/decoding, and
  `JSON.stringify`/`JSON.parse` spikes in both processes.
- Head-of-line blocks other sessions multiplexed onto the same child channel.
- Increases old-generation memory pressure when large frames sit in the
  in-memory `EventBus` replay ring.

## Empirical Audit of Daemon Logs

Auditing the 2,440 oversized (>256 KiB) frames logged by
`large-pipe-frame-observer` across the 40-hour daemon window (including the
latest `daemon.log` collected after PR #19454 landed) breaks down 100% of
producers into five concrete categories:

| Producer                                                                      | 40h Frames |       Share (Post-#19454) | Median / Max Size   | Root Cause                                                                                                                                                                                                                                   |
| ----------------------------------------------------------------------------- | ---------: | ------------------------: | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SERVE_STATUS_EXT_METHODS.sessionTasks` (`GET /session/:id/tasks`)            |       ~808 | 33.7% (90% of latest log) | 820 KiB / 909 KiB   | Every 4-second poll calls `session.refreshWorkflowHistory()`, loading up to 30 persisted `wf_*.json` files from disk inside the child and sending ~813 KiB (`dispatches[].prompt` 537 KiB + `events[]` 131 KiB) inline over stdio.           |
| `SERVE_STATUS_EXT_METHODS.sessionTranscript` (warm `session load (attached)`) |       ~735 |                     30.7% | 459 KiB / 1.92 MiB  | `refreshedReplayFieldsFor` in `session-control-plane.ts` fetches the 100-record replay page over ACP stdio even though same-host `qwen serve` already reads transcripts directly from disk for `GET /session/:id/transcript`.                |
| `fs/write_text_file` (`AcpFileSystemService.writeTextFile`)                   |        722 |                     30.1% | 485 KiB / 2.07 MiB  | Same-host `qwen serve` keeps `fs.writeTextFile: true` so writes pass through `WorkspaceFileSystem` (trust gate, symlink check, atomic write, size cap, audit), so every large file write travels inline as a JSON-escaped string over stdio. |
| `load_session_bulk_replay_response` (cold `session/load`)                     |        131 |                      5.5% | 415 KiB / 1.20 MiB  | Cold `session/load` packs up to 100 replayed updates (including `tool_call_update` `content` + `rawOutput`) into a single inline `LOAD_REPLAY` response frame.                                                                               |
| `available_commands_update`                                                   |         44 |      0% (fixed by #19454) | 1.10 MiB / 1.10 MiB | Already resolved by PR #19454 (0 occurrences in latest `daemon.log`).                                                                                                                                                                        |

In addition, `large-pipe-frame-observer` classified both `sessionTasks` and
`sessionTranscript` responses as opaque `sourceClass=jsonrpc_response`, hiding
the top two producers in daemon diagnostics.

## Goals

1. Eliminate oversized (>256 KiB) inline ACP stdio frames for all four active
   producers on same-host `qwen serve` daemons without weakening any security,
   trust, audit, or protocol invariant.
2. Keep remote/SSH workspaces and generic external ACP clients (IDE, Java SDK,
   Zed, etc.) 100% compatible with existing inline ACP wire semantics.
3. Bound how long oversized (>256 KiB) frames are retained in the in-memory
   `EventBus` replay ring while preserving event-ID contiguity and reconnect
   semantics.
4. Improve `large-pipe-frame-observer` response classification so
   `session_tasks_response` and `session_transcript_response` are identified
   explicitly in daemon logs.

## Scope Boundaries

- **In scope:** Same-host ACP bridge staging for large `fs/write_text_file` and
  large `LOAD_REPLAY` envelopes; same-host daemon-local transcript refresh on
  warm attach plus zero-payload `flushOnly` barrier; same-host daemon-local
  workflow history merge on `GET /session/:id/tasks`; `EventBus` oversized-frame
  ring retention bounds; `large-pipe-frame-observer` response attribution.
- **Out of scope:** Changing the public ACP schema or external client wire
  contract; stripping `rawOutput` fields that Web Shell or SDK consumers rely
  on; changing SSH remote workspace execution semantics.

## Proposed Solution

### 1. Same-Host Private Staging for Large `fs/write_text_file` & Bulk `LOAD_REPLAY`

Add a small shared module `packages/acp-bridge/src/same-host-staging.ts`
opt-in enabled only via `AcpBridgeOptions.stageLargeSameHostWrites?: boolean`
(default `false`; enabled only for local, non-SSH `qwen serve` runtimes):

- **Handshake:** When enabled, the bridge lazily creates a private `0o700`
  directory (`fs.mkdtemp(path.join(os.tmpdir(), 'qwen-acp-stage-'))`,
  `chmod(0o700)`, `realpath`) cleaned up on `bridge.shutdown()`, and advertises
  `clientCapabilities._meta.qwenSameHostStaging = { v: 1, dir, thresholdBytes: 131072 }`
  during `initialize`.
- **Child `fs/write_text_file` (`AcpFileSystemService`):** Only when the parent
  is a trusted managed parent (`isTrustedManagedParent()`) and advertised
  `qwenSameHostStaging`, if `finalContent` exceeds `thresholdBytes` (checked by
  UTF-8 byte length or JSON-escaped byte length via
  `jsonStringPayloadByteLength`), the child verifies `stagingDir` via `lstat`
  (non-symlink directory owned by the same UID on POSIX), writes UTF-8 bytes
  exclusively (`O_CREAT | O_EXCL`, mode `0o600`) to a random
  `/^[0-9a-f]{32}\.txt$/` file inside `stagingDir`, sends
  `fs/write_text_file` with `content: ''` and
  `_meta.qwenStagedWrite = { v: 1, fileName, byteLength }`, and unlinks the
  staged file in `finally`. If local staging fails before sending the RPC, it
  falls back to inline `content`.
- **Daemon `BridgeClient.writeTextFile`:**
  - If `_meta.qwenStagedWrite` is present when staging is **not** enabled on the
    bridge, fail closed with `RequestError.invalidParams` so `content: ''` can
    never silently truncate a target file.
  - Validate `params.content === ''`, `v === 1`, flat hex `fileName`, and
    `0 <= byteLength <= STAGED_WRITE_MAX_BYTES` (16 MiB, allowing WFS's own
    5 MiB `MAX_WRITE_BYTES` policy and audit event to fire unchanged).
  - Open with `openNoFollow(..., { nonBlocking: true })`, verify `isFile()`,
    `nlink === 1` (POSIX), same UID (POSIX), `stat.size === byteLength`, read
    exact bytes, unlink in `finally`, strip `qwenStagedWrite` from `_meta`, and
    forward the reconstructed `content` into the existing `BridgeFileSystem` /
    `WorkspaceFileSystem` pipeline unchanged.
- **Cold `session/load` Bulk Replay (`LOAD_REPLAY`):** Using the same staging
  directory and security checks, when `acpAgent.ts` builds a
  `BridgeLoadReplayEnvelope` whose UTF-8 JSON byte length reaches
  `thresholdBytes` (and stays within `DAEMON_ACP_NDJSON_LIMITS.maxFrameBytes`),
  it stages the serialized envelope to `<32-hex>.json` and places
  `_meta.qwenLoadReplayStaged = { v: 1, fileName, byteLength }` on
  `LoadSessionResponse`. `session-control-plane.ts` reads, validates, unlinks
  in `finally`, and runs the exact existing `extractLoadReplayResponse`
  validation on the parsed envelope. Failing closed when staging is disabled
  and falling back to inline if staging write fails preserve full
  compatibility.
- Staged-envelope cleanup covers the paths where the daemon learns the
  `fileName`: successful resolve, a late success after the restore was
  abandoned, and an `assertEngineReceipt` throw (the latter two call
  `discardStagedLoadReplayState`). **Accepted residual:** if the child is
  killed after `writeStagedPayload()` and never delivers a response, the
  daemon never learns the `fileName`, so the `0600` file stays in the `0700`
  staging directory until `bridge.shutdown()` removes the whole directory.
  Exposure is same-UID only and bounded by daemon lifetime; a periodic sweep
  of aged staged refs is deliberately not added, because the timeout branch
  has no ref to act on and a directory-wide sweep would race live restores.
  The receipt-mismatch discard is awaited before the error surfaces, so the
  file is already gone when the caller sees the rejection.
- `SameHostStagingManager.cleanup()` abandons a creation that has not
  settled rather than awaiting it: `bridge.shutdown()` awaits cleanup inside
  `Promise.allSettled`, so a hung `TMPDIR` must not pin shutdown and leak the
  child. The disposed branch still removes the directory if the creation
  ever completes — with cleanup no longer awaiting, that branch is the only
  protection against leaking the `0700` dir on a late completion.
  Settled-ness is tracked **per creation**, reset when a new one starts: a
  fail-fast attempt followed by a hung retry must not inherit the previous
  attempt's settled state and re-pin shutdown.
- Creation itself is bounded by `SAME_HOST_STAGING_CREATION_TIMEOUT_MS`
  (10 s). On expiry the manager gives up staging for the rest of its life, so
  a wedged `TMPDIR` is not memoized in `pending` and re-stalled on every later
  channel startup; a directory that materialises afterwards is still removed.
  A transient failure short of the bound still allows a fresh attempt, and
  the expiry timer is cleared in both race arms.

### 2. Same-Host Daemon-Local Transcript Refresh & `flushOnly` Barrier

- Add optional `flushOnly?: boolean` to `SERVE_STATUS_EXT_METHODS.sessionTranscript`.
  When `flushOnly === true`, `acpAgent.ts` flushes the session's
  `ChatRecordingService` and immediately returns `{ v: 1, sessionId, events: [], hasMore: false }`
  (~70 bytes on the wire). `flushSessionTranscript` still passes `limit: 1` and
  `direction: 'backward'` so older child binaries remain compatible.
- Add optional `readLocalTranscriptPage` to `AcpBridgeOptions` (wired only for
  local, non-SSH `qwen serve` runtimes via `same-host-bridge-options.ts`,
  reusing the same `SessionTranscriptReader` + `replayTranscriptRecordPage` +
  `allowPersistedIndexCache: runtime.trusted` + `runWithWorkspaceRuntimeStorage`
  already used by `GET /session/:id/transcript`).
- Inside `session-control-plane.ts`, `refreshedReplayFieldsFor` (and
  `resolveHistoryAnchorRecordId` / `getSessionTranscriptPage` when reading from
  a local runtime) flushes the live recorder with `flushSessionTranscript`
  (~70 bytes) and reads the bounded page in-process in the daemon.
- The daemon-local read carries the same bound as the channel path it
  replaces, `max(initTimeoutMs, SESSION_TRANSCRIPT_TIMEOUT_MS)`, because it
  initializes a replay `Config` and touches the workspace filesystem; expiry
  surfaces as `transcript_snapshot_unavailable` (`-32010`) so the client
  re-anchors instead of seeing a missing session.
- The `flushOnly` barrier's own expiry maps to the same
  `transcript_snapshot_unavailable` (`-32010`), so a wedged child does not
  surface as an opaque `-32603` internal error.
- Replay tool metadata comes from a cached lightweight read-only `Config`
  (`acquireLightweightTranscriptReplayConfig`, same lenient flags as
  `QwenAgent.getTranscriptReplayConfig`). The cache holds at most 32
  `path.resolve(workspaceCwd)` + `runtimeBaseDir` keys in LRU order and hands
  out leases: an evicted entry's tool registry is stopped only after the last
  in-flight replay releases it, so cache churn cannot stop a registry
  mid-page.

### 3. Same-Host Daemon-Local Workflow History Merge for `sessionTasks`

- Add optional `includeWorkflowHistory?: boolean` (default `true`) to
  `SERVE_STATUS_EXT_METHODS.sessionTasks`. When `includeWorkflows === true` and
  `includeWorkflowHistory === false`, `acpAgent.ts` still runs
  `recoverInterruptedWorkflows(session)` and returns all live tasks plus
  `session.getUnpersistedWorkflowHistory()` (in-memory completed runs whose
  snapshot write has not landed yet), plus an internal
  `workflowHistoryAnchor: 'workspace' | 'effective'` indicator stripped before
  returning to HTTP/SDK callers.
- Add optional `readLocalWorkflowHistory` to `AcpBridgeOptions` (wired only for
  local, non-SSH `qwen serve` runtimes). The daemon reads persisted
  `wf_*.json` snapshots directly from `Storage(anchorCwd, runtimeBaseDir)` via
  the shared `listWorkflowSnapshotsInDirDetailed` helper with a lightweight
  directory-entry `(name, ino, mtimeNs, size)` cache, serializes them with the
  shared `serializeWorkflowSnapshot` helper in `packages/acp-bridge/src/workflow-history.ts`,
  filters child-reported `deletedWorkflowRunIds` tombstones, deduplicates
  against live/unpersisted workflow IDs, caps at `MAX_RETAINED_SNAPSHOTS`, and
  merges/sorts by `startTime` identically to `buildSessionTasksStatus`.
- The local read is bounded by `LOCAL_WORKFLOW_HISTORY_TIMEOUT_MS` (60 s),
  matching the bound the channel RPC it replaces had; expiry rejects with
  `workflow_history_timeout` instead of pinning the ~4 s tasks poll and the
  HTTP request behind it on a hung mount.
  The `listWorkflowSnapshotsInDir` wrapper retains the existing array-shaped
  contract for other callers.
- A listing that skipped a stat/read failure on an otherwise eligible regular
  file is never cached: a permission flip need not move
  `ino`/`mtimeNs`/`size`, so caching that short list would hide the run until
  the file is rewritten. Permanent skips — a non-file entry (including a
  symlink or directory), bad JSON, or a schema-invalid snapshot — are counted
  separately (`listWorkflowSnapshotsInDirDetailed` returns `readErrors` and
  `invalid`) and do **not** bypass the cache, so a persistently invalid entry
  cannot force a full directory re-parse on every poll. Listing first uses
  the named entry's own `lstat` to preserve permanent non-file
  classification, then opens potentially regular files with
  `openNoFollow(..., { nonBlocking: true })`, verifies the opened handle is a
  regular file, and reads that same handle. Closing is best effort and cannot
  replace the already-decided read result. `ELOOP` and `EUNVERIFIABLE`
  refusals are permanent skips; deleting a regular file before its open is
  retryable. An observed parent-directory identity change is also a retryable
  `EAGAIN`, not a permanent invalid entry, so its short listing is not cached
  after the original parent and files recover with unchanged entry signatures.
  Where the helper must compensate for no native `O_NOFOLLOW`,
  inode-0 filesystems therefore refuse rather than trust an unverifiable
  identity: history can omit those snapshots instead of retaining content it
  could not safely attribute. The parsed `runId` must also equal the filename
  without `.json`; valid JSON for a different run cannot enter this
  directory's history or count toward its retention cap. The single-run reader
  also opens with non-blocking no-follow, checks and reads that same handle,
  and keeps its requested-run-ID equality check and `undefined`-on-refusal
  behavior. Single-file readers also check the direct parent directory's
  verifiable identity before and after open, so replacing that parent with a
  symlink or another directory cannot supply a different readable file. A
  snapshot swapped to a foreign link before its open therefore cannot become
  the snapshot used for a restart.
  Directory signatures likewise use `lstat` on each entry, so modifying a
  skipped symlink's target cannot invalidate the cache while replacing the
  directory entry itself remains visible through its own metadata.
  Retention pruning opens each candidate with the repository's
  `openNoFollow` non-blocking helper, verifies the opened handle is a regular
  file, reads and schema-validates through that same handle, requires the
  parsed run id to match the filename, and sorts using its mtime instead of a
  second followed path `stat`. Handles close best effort without replacing a
  verified candidate result. A candidate replaced by a foreign symlink after
  the directory was enumerated cannot enter the local retention budget by
  following valid JSON elsewhere. Unreadable, non-regular, or schema-invalid
  candidates are still skipped individually without stopping best-effort
  pruning. On the compensating fallback where identity is unverifiable (for
  example an inode-0 volume), pruning can retain more than the cap: those
  candidates stay on disk rather than weakening no-follow or deleting files
  whose identity cannot be established. Before unlinking, the original
  candidate's BigInt dev/inode identity must still match that verified read;
  a large filesystem file index cannot change merely through number rounding
  between the two stats. On Linux, the final candidate, sibling journal
  directory, and generated inline script are opened and removed through
  `/proc/self/fd/<fd>/...` for a verified parent-directory
  descriptor, so replacing the directory name after it was opened cannot
  redirect deletion to a foreign parent. On restricted Linux namespaces where
  `/proc/self/fd/<fd>` cannot be verified, deletion closes the descriptor and
  falls back to the same compensating parent/candidate identity re-check used
  on other platforms rather than silently no-oping deletes; this is not a
  claim that Node supplies a portable atomic `unlinkat(dirfd)` operation. In
  either case a refusal skips the destructive cleanup and retains the file
  safely over the cap. Snapshot persistence (`persistWorkflowSnapshot`) also
  refuses a symlinked runs directory before and after `mkdir`, matching the
  checkpoint, journal, read, listing, delete, and prune boundaries. Stale
  snapshot-temp checks/removals and explicit single-run history deletion use
  the same verified-directory scope for the snapshot, journal, and inline
  script; both prune and explicit deletion remove the journal and inline
  script before unlinking `<runId>.json` so an inline-delete failure cannot
  orphan artifacts, and the existing well-formed-run-ID guard still controls
  recursive journal deletion. Linux inline deletion separately opens
  `generated` and `inline` through their pinned parents with
  directory/no-follow flags rather than traversing an intervening symlink.
  Prune's journal/inline cleanup runs under the same fail-fast workflow
  mutation claim as resume startup: an already-active in-process run keeps
  its existing stale-snapshot eviction behavior without deleting live
  artifacts, and a competing start is refused before it runs. The shared
  active predicate includes the current claim itself, so the claim
  re-evaluates only registry/starting state after the outer active-marker
  check. A later start refused by that fail-fast acquisition has not begun
  and does not block this expiration. Before journal/inline cleanup, both
  prune and explicit deletion also require the run's checkpoint writer to be
  provably exited (or absent); an unreadable checkpoint, a live foreign
  writer, or a writer on another host blocks destructive cleanup and retains
  the candidate as a whole (including `<runId>.json`) safely over the cap.
  Inline parents are preflighted before any journal or snapshot removal, so a
  refused inline path cannot leave a half-deleted run. An already absent runs
  directory still makes explicit single-run deletion succeed. Reader parent
  checks are bounded observations, not an
  ABA-resistant ancestor walk. Pinning a directory on Linux does not make the
  verification and final filename rename/unlink one atomic operation either.
- Interrupted-run checkpoint loading keeps the existing run-directory and
  schema/run-ID checks, and also uses non-blocking no-follow for its actual
  file read. It validates and reads the same opened handle, returning
  `undefined` for ordinary absence, non-files, unreadable data, an
  unverifiable identity, or a mismatched checkpoint. A close rejection is
  logged without replacing the validated result. Consequently, a checkpoint
  swapped to a foreign symlink cannot supply a script for a later restart.
  On a filesystem where identity cannot be verified, reading and claiming an
  interrupted checkpoint fail closed rather than trusting that data; this is
  the same best-effort visibility limit as storing no checkpoint, not a
  promise that every filesystem supports identity-safe resumption. Ordinary
  checkpoint absence remains silent, while a refused read is logged with its
  run id without changing the `undefined` result. Replay-prefix invalidation
  distinguishes permanent type/identity/ownership refusals from transient read
  failures: its `WorkflowJournalWriteError` does not advise retrying the
  former, retains the original `cause` and `__wfRunFailure`, and preserves the
  existing storage-retry advice for the latter. This also covers the earlier
  static symlink guard, a journal owned by another user, and a non-file
  discovered by the initial `stat`, including a UNIX socket. Both the
  journal's `ensureExists` creation step and `append()` open through the
  cross-platform non-blocking no-follow write helper (`openNoFollowWrite`)
  and verify the opened descriptor's regular-file type rather than following
  a late symlink on platforms without `O_NOFOLLOW`, hanging on a FIFO, or
  claiming success for a socket. Permanent type/identity refusals in
  `append()` reject immediately with `WorkflowJournalWriteError`
  (`__wfRunFailure: true`).
- Recovery journal JSONL loading retains the existing root/run-directory
  guards, missing/unreadable distinction, replay construction, and tolerant
  recovery, but obtains its content through the same non-blocking no-follow,
  regular-file-checked, same-handle read. A link swapped before open is
  refused. Replacing the named entry after open cannot redirect the held
  descriptor to foreign cached results or replay counters. A close rejection
  is logged without replacing the loaded replay, and an unreadable journal is
  never reinterpreted as an empty replay merely because recovery is best effort.
- Workflow directory `readdir` failures are reported at the daemon decision
  point, with the directory and errno in its existing log. The optional
  raw-error callback of `listWorkflowSnapshotsInDirDetailed` forwards the
  actual list read failure as well as the signature-scan failure through one
  per-poll reporter. Each bridge reader keeps at most 64 retained
  `(directory, errno)` pairs, not only the last errno per directory. An
  already reported, unrecovered pair is suppressed while a different pair
  still reports. A new pair is evicted oldest-first once the bound is reached.
  A completed empty-directory, listing, or cache-hit read clears all
  retained pairs for that directory; a missing directory also clears them
  and stays silent. Unresolved
  failures during the actual list read must not be re-armed by a healthy
  signature alone. No session-local error log is promised for this daemon
  route.
- The daemon uses the entry captured before the `sessionTasks` round trip
  after that request completes, so if `session/cd` changes the session cwd in
  place while the RPC is in flight, the local history read for this poll uses
  the updated cwd. If close deletes or same-id session recreation replaces
  the entry, the request retains its own entry rather than adopting a
  different session's workspace. An unregistered id is rejected before the
  RPC; late registration is not a workspace source for that failed request.
- The child ships at most `MAX_REPORTED_WORKFLOW_TOMBSTONES` (64) deletion
  tombstones per poll — the most recent ones, ordered by deletion sequence
  rather than Map insertion order (re-deleting a re-run id keeps its Map
  position), which are the only ones that can race a directory read. The session keeps every id it ever deleted, so
  emitting all of them would grow this poll without bound; older deletions
  are already absent from the disk the daemon re-reads.

### 4. Bounded Oversized-Frame Retention in `EventBus`

Add optional constructor options to `EventBus` (`packages/acp-bridge/src/eventBus.ts`):

- `oversizedFrameThresholdBytes` (default `256 * 1024`)
- `maxOversizedRingBytes` (default `2 * 1024 * 1024`)
- `oversizedFrameRetentionMs` (default `60_000`)

When an entry whose retained byte size reaches `oversizedFrameThresholdBytes`
is stored in `this.ring`:

- Record its `publishedAt` timestamp and track `oversizedRingBytes` and
  `oversizedRingCount`.
- On `publish()` and via a single `unref()`'d timer armed only while
  `oversizedRingCount > 0` (cleared on `close()` or once none remain), evict a
  contiguous prefix of `this.ring` up through any oversized entry that has aged
  past `oversizedFrameRetentionMs` or pushes `oversizedRingBytes` above
  `maxOversizedRingBytes` (while keeping the newest entry when only one entry
  exists, unless expired by TTL).
- Because eviction always drops a contiguous prefix from the ring head,
  event-ID contiguity and `state_resync_required` reconnect semantics remain
  strictly intact, and `ringEvictedEvents` / `ringEvictedBytes` stay accurate.

### 5. `large-pipe-frame-observer` Response Classification

Extend `packages/cli/src/serve/large-pipe-frame-observer.ts` to classify:

- `session_transcript_response`: `result.events` array + boolean `hasMore`
  (reporting `eventCount` and largest embedded `sessionUpdate` summary).
- `session_tasks_response`: `result.tasks` array + string `sessionId`
  (reporting `taskCount`, `workflowTaskCount`, `historicalWorkflowTaskCount`).

## Constraints, Security & Risks

- **File-size ratchets:** `server.ts`, `run-qwen-serve.ts`, and `acpAgent.ts`
  have near-zero headroom in `scripts/ts-file-size-ratchet.json`. New logic is
  isolated into dedicated `kebab-case.ts` helper modules (`same-host-staging.ts`,
  `same-host-bridge-options.ts`, `same-host-replay-staging.ts`) so pinned
  files stay at or below their limits.
- **No symlink/path escape in staging:** `fileName` must match a strict 32-hex
  flat regex, opened via `openNoFollow(..., { nonBlocking: true })`, verified
  regular file (`isFile()`), single link (`nlink === 1` on POSIX), same UID,
  and exact `byteLength` match, with `unlink` in `finally`.
- **Fail closed on unsupported staging:** If a client without staging enabled
  ever receives `qwenStagedWrite` or `qwenLoadReplayStaged`, it rejects with
  `RequestError.invalidParams` instead of consuming an empty `content: ''`.
- **Remote / SSH isolation:** `createSameHostBridgeOptions` checks
  `!fsFactory.sshWorkspace` (and `deps.fsFactory === undefined` where custom
  FS injection is used) so SSH and remote workspaces never advertise staging or
  read daemon-local disk state.
- **Trust boundaries:** Local transcript reads honor
  `allowPersistedIndexCache: isWorkspaceTrusted()` and run inside
  `runWithWorkspaceRuntimeStorage`.

## Validation Plan

1. **Unit tests:**
   - `packages/acp-bridge/src/same-host-staging.test.ts` (staging write/read,
     fail-closed when disabled, symlink/hardlink/size/filename rejection,
     cleanup on error and shutdown).
   - `packages/acp-bridge/src/bridgeClient.test.ts` &
     `packages/acp-bridge/src/bridge-file-capabilities.test.ts` (handshake
     capability, staged `writeTextFile` round-trip, WFS error parity, fail
     closed when disabled).
   - `packages/acp-bridge/src/eventBus.test.ts` (oversized ring budget and TTL
     eviction, contiguity, timer cleanup on `close()`).
   - `packages/cli/src/acp-integration/service/filesystem.test.ts` (staging
     threshold, UTF-8 & escaped-JSON sizing, cleanup, fallback on write error).
   - `packages/cli/src/serve/same-host-bridge-options.test.ts` (local
     transcript page & workflow history merge/cache/worktree anchor/SSH guard).
   - `packages/cli/src/serve/large-pipe-frame-observer.test.ts`
     (`session_tasks_response` and `session_transcript_response` classification).
2. **Real-process before/after benchmark:** Measure actual ACP stdio NDJSON
   frame byte sizes on real `qwen serve` + `qwen --acp` child for:
   - 500 KiB `fs/write_text_file`
   - Warm `POST /session/:id/load` on a multi-hundred-KiB session
   - `GET /session/:id/tasks?includeWorkflows=true` with large historical
     workflows
   - Cold `POST /session/:id/load` with large replay envelope
3. **Full verification:** `npm run build`, `npm run typecheck`, `npm run lint`,
   `scripts/tests/ts-file-size-ratchet.test.js`, and all touched package test
   suites.

## Acceptance Criteria

- [x] All four active producers of >256 KiB ACP pipe frames seen in 40-hour
      daemon logs (`sessionTasks`, `sessionTranscript`, `fs/write_text_file`,
      `load_session_bulk_replay_response`) stay well under 256 KiB on same-host
      `qwen serve`.
- [x] Large file writes and large tool/session reloads preserve 100% of WFS
      trust/symlink/size/audit invariants and HTTP/SDK response parity.
- [x] Remote/SSH workspaces and generic external ACP clients remain unaffected
      and backward-compatible.
- [x] `EventBus` bounds oversized (>256 KiB) frame retention in memory without
      breaking `Last-Event-ID` contiguity.
- [x] `large-pipe-frame-observer` accurately attributes `sessionTasks` and
      `sessionTranscript` responses.

## Measured Before/After Results (Real `qwen --acp` Child + `ndjsonStream`)

| Scenario                                                                                 |     Before (Offload Off) |                         After (Offload On) | Pipe Frame Reduction | Parity Verification                          |
| ---------------------------------------------------------------------------------------- | -----------------------: | -----------------------------------------: | -------------------: | -------------------------------------------- |
| `GET /session/:id/tasks?includeWorkflows=true` (15 persisted workflows, 455 KiB payload) | 455,187 B (6.84 ms/poll) |                179 B (1.26 ms/poll cached) |              -99.96% | `deepStrictEqual` exact match (455,046 B)    |
| Warm `session/load` (`session load (attached)`, 360 KiB session)                         |                375,695 B | 120 B (`flushOnly` resp; 2,894 B max resp) |              -99.97% | 24 replayed events match                     |
| Cold `session/load` (`load_session_bulk_replay_response`, 360 KiB session)               |                377,308 B |                                    2,894 B |              -99.23% | 24 replayed events match                     |
| 500 KiB `fs/write_text_file` (`AcpFileSystemService` ↔ `BridgeClient` ↔ `WFS`)         |                512,188 B |                                      294 B |              -99.94% | 512,000 B exact disk match, 0 leftover files |
