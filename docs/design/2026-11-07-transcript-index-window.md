# Over-cap Transcripts: Index the Recent Window Instead of Refusing

[English](2026-11-07-transcript-index-window.md) | [简体中文](2026-11-07-transcript-index-window.zh-CN.md)

- Status: in review ([maintainer guidance](https://github.com/QwenLM/qwen-code/issues/13113#issuecomment-7431036806))
- Date: 2026-11-07
- Issue: #13113
- Scope: session history paging, restore, forks and history gap notices

## Problem statement

The index budget is 1 GiB. Since #20463, fresh page and turn-index requests
can compact redundant records when a lossless rewrite would bring the file
below the limit. A read-only restore cannot replace a live log. When a rewrite
is unavailable or insufficient, users still get HTTP 413 and cannot resume.

Long-lived sessions reach the cap through ordinary growth. A reported
scheduled-task controller wrote about 14 MB a day for 20 days and reached
280 MB; most of it was tool results, compression records, telemetry and
assistant messages. Such a session never needs its first days to keep running,
and raising the original 256 MiB cap to 1 GiB resolved that transcript. The
same failure remains for larger files.

## Current state

- [Selective session restore](2026-08-08-selective-session-restore.md) made the
  cap an intentional limit. The current cap is 1 GiB after #18111, and #18480
  adds bounded scans, heap safeguards, cancellation and incremental indexing.
- The index already models a missing parent as a `HistoryGap`. `readPage` and
  restore replay pages return gaps, and the terminal `/resume` and ACP replay
  render a divider for them. The divider text says the history was lost to a
  storage interruption.
- Session-level settings (`parent_session`, `session_source`, `session_model`,
  `session_approval_mode`, `session_workflow_mode`, `session_automatic_memory`), the sources snapshot and
  the attribution snapshot are selected from the active chain or the physical
  records of the index.

## Goals

- Serve an over-cap transcript from its last 256 MiB
  instead of refusing it, bounding both the window and additional prefix state.
- Report where the indexed history starts, distinguishable from lost history.
- Restore the session-level state a resumed session needs even when it was
  recorded before the window.
- Keep normal paging unchanged and never rewrite a log during restore.

## Non-goals

- Writer-side growth, retention and changes to the compaction policy.
- A configurable cap.
- Managed sessions, whose projection reads the whole log.
- The other size limits: the archived-session loader and the artifact library
  keep their own checks.

## Proposed changes

### A. Windowed index

When the snapshot is larger than 1 GiB, `buildIndex` starts at the first line
that begins within the last 256 MiB (`findWindowStart`). It indexes those lines
with absolute byte offsets and uses the existing per-line, index and heap
limits. Frozen cursors and turn snapshots keep their original byte boundary.
Incremental indexing is available up to the snapshot cap. After the cap, an
append can shift the window, so the reader builds that snapshot's window afresh.

Fresh paging and turn-index requests check for lossless compaction before
using a cached window. If it succeeds, refresh the file identity and size.
Cold and live restores, frozen snapshots and cursors skip this step. A window
cannot seed a full persisted index or navigation projection.

Empty windows, oversized reconstructed records, prefix budget exhaustion and
Managed logs still fail with `SessionTranscriptTooLargeError`. Individual line,
page, cancellation and snapshot identity errors keep their own types.

### B. Prefix scan

After the window's chain is walked, `scanTranscriptPrefix` parses the lines
before the window without indexing them. They go through the same
`SessionExecutionEngineAccumulator`, so ownership and completeness still cover
the whole file, and a record from another session still makes the snapshot
unavailable. The scan keeps only:

- the first record of the file, which proves which project the session belongs
  to and supplies the restore start time; its message, tool result and payload
  are dropped unless it is also one of the records below;
- the last record of each session-level kind: `parent_session`,
  `session_source`, the last valid `session_model`, `session_approval_mode` and
  `session_workflow_mode`, `session_automatic_memory`, the last `session_sources_snapshot` and the last
  attribution snapshot;
- the model of the last assistant record.

The scan also records deleted prompt and agent launch IDs, including markers
outside the active chain. These IDs count against the prefix budget. Merging
them in file order with those in the window keeps deleted telemetry hidden
and prevents reuse of deleted turn numbers after resume.

These records are stored on the index as `window.retainedRecords` and served by
uuid when the index has no entry for them.

A record written as several lines with one uuid can start before the window.
The scan records where its earlier lines are and puts them in front of the
window entry's segments, so the record still reads whole. Its index is seeded
from the true first fragment. The bounded window fragments are then reread
through the same indexing rules as an ordinary record, preserving its turn and
daemon prompt identities, navigation and display suppression even when the
tail has no visible text. The active chain is walked again after this repair.
If its missing parent changes, a second prefix scan checks whether that parent
exists before the window, preserving the distinction between a window gap and
lost history.

The fragments of one logical record, including those inside the window, must
fit within the window budget together. Prefix segment references and retained
prefix records share a source-byte budget capped by the window size and the
remaining index estimate budget. Replaced settings release their retained
bytes. The scan checks this budget before retaining each fragment and counts
a source line conservatively when it is both a setting and a referenced
fragment. The same bounded, cancellable line scanner reads both ranges.

### C. Gap reason

`HistoryGap` and `TranscriptReplayGapInput` gain an optional
`reason: 'transcript_window'`. The prefix scan checks whether the parent the
window's chain is missing appears before the window. If it does, the gap is a
window cut and carries the reason; otherwise it stays a storage gap.

### D. Readers

- `readPage` and restore replay pages already return gaps.
- `readRestoreProjection` falls back to the prefix for each setting the window
  does not record again. Prefix records are read before the window's, so a
  setting the window changes is still dispatched last and wins.
- Both restore projections fall back to the prefix's sources snapshot.
- Restored `historyGaps` carry the reason, which marks the session as partial.

### E. Notice

`formatHistoryGapNotice` returns a separate message for a window cut: the
earlier conversation was not loaded because the session is too large to restore
in full. The English, Simplified Chinese, Traditional Chinese, Catalan, Russian and Arabic
catalogs include this notice.

## Key design decisions

- **Read-only fallback.** The existing compactor retains its lease checks.
  Reading a window never requires replacing a file or acquiring a writer lease.

- **No full prefix index.** The prefix normally costs one parse; a repaired
  parent can require another membership scan. Only the bounded retained state
  and fragments of window records occupy additional memory. Cut records'
  window fragments are reread using the existing single-line cache and
  cooperative scheduling.
- **Prefix settings in file order.** The prefix is not indexed, so it has no
  chain to walk. `ChatRecordingService.rewindRecording` appends the current
  model, approval mode, workflow mode and automatic memory opt-out again after its rewind marker, so for
  those the last record in file order is the active one. The last assistant
  model and the attribution snapshot are not re-appended and can come from a
  branch abandoned before the window.
- **Fork.** Forking materializes the full source history. The shared fork path
  checks the source size before reading and rejects files over 1 GiB with
  `transcript_too_large` for branches and side tasks. Fork output is staged one
  record at a time with compact tool displays, avoiding the runtime's aggregate
  string length limit. The source snapshot excludes later appends. JSONL
  callers that also set `maxBytes` still detect overflow within that snapshot.
  A windowed session can be resumed and paged.
- **Rewind.** Turns before the window are not in the restored turn list or file
  history, so they cannot be selected as rewind targets.

## Contract changes

- A cold daemon restore over 1 GiB can restore the recent window and identify
  a cut in its active chain with a `transcript_window` gap.
- `HistoryGap.reason` and `TranscriptReplayGapInput.reason` are optional fields.
- `transcript_too_large` still exists for the refusal cases listed in A.

## Constraints and risks

- Building a window takes time proportional to the file size. After an append,
  the first read that builds a window for the new snapshot scans the prefix again.
- Restored state from before the window is limited to the retained kinds.
  Earlier UI telemetry, goal records, artifacts and file history are not
  restored, and the window gap marks the session as partial.
- The model history starts at the window, or at the last compression inside it.
- Memory while scanning the prefix is bounded by the single-line cap and the
  available retained-prefix budget. An individual logical record larger than
  the cap remains unsupported even if each of its physical lines is smaller.

## Validation plan

- Exercise cold and live restore, paging and turn indexing with an 8 KiB cap.
  Check compactable, irreducible and still-oversized logs. Verify that warming
  the restore cache cannot suppress a later heal. Check fork refusal, display
  slimming and a full fork above 512 MiB.

- Reader tests with a test-only cap: the window and its gap, a parent missing
  from the whole file, settings recorded only before the window, a setting the
  window records again, a window without conversation, a window with no line
  start, a record the window cuts through, a prefix line longer than the cap,
  a first record kept as metadata only, first-fragment prompt identity, a cut
  logical record over the cap, and total retained prefix fragments over budget.
- Mutation checks that turn those tests red: window start off by one byte, the
  reason never or always set, no prefix fallback, prefix records read after the
  window, and the first record not taken from the prefix.
- With Node 22, test a valid legacy transcript larger than 1 GiB through the
  reader and daemon, including the turn index and recent transcript page.
  Use a smaller transcript as a control and verify that appending to an
  over-cap file preserves frozen turn snapshots.

## Acceptance criteria

- An over-cap transcript within the record and prefix budgets loads, pages and
  restores without `transcript_too_large`. When the window cuts the active chain,
  the gap carries `transcript_window`. The terminal and ACP display a localized
  notice before the first retained record in that chain.
- Session-level settings recorded only before the window are restored.
- A gap whose parent is missing from the whole file is still reported as a
  storage gap.
- Transcripts under the cap behave as before.
