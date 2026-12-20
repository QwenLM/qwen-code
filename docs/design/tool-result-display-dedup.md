# Tool Result Display Deduplication (Lossless In-Record Envelope)

[English](tool-result-display-dedup.md) | [简体中文](tool-result-display-dedup.zh-CN.md)

Status: implemented and verified on real corpora. Part 4 of the "large
transcript 413 bricking and size governance" series (write-side slimming II).

## Problem statement

A session transcript stores every tool result twice:

- `message.parts[*].functionResponse` — the model-facing payload, required to
  resume the LLM history.
- `toolCallResult.resultDisplay` — the UI-only payload, required only to replay
  the conversation in the TUI / Web Shell.

The display is the larger of the two. On a real 982 MiB session
(`62b7c668`), `tool_result` lines weighed 53.44 MiB, of which the display alone
was 42.85 MiB. The dominant cost is the `FileDiff` display, which carries the
full `originalContent` and `newContent` alongside the unified `fileDiff`:
33.6 MiB of full-file text versus only 1.98 MiB of actual diff. A
`shell_result` display additionally stores both `text` and `output`, which are
frequently identical. Once the attribution/telemetry snapshots are stripped
(PR 3), this display payload becomes the largest remaining single contributor
to the transcript size that drives the 1 GiB snapshot-size refusal
(`SESSION_TRANSCRIPT_MAX_INDEX_BYTES`) and the 256 MiB all-replay budget
(`SESSION_TRANSCRIPT_MAX_ALL_REPLAY_BYTES`) behind `transcript_too_large`
413s. It does not move the index-cache admission ceiling
(`INDEX_CACHE_OVERSIZED_MAX_BYTES`), whose estimate is entry-count based and
whose oversized transcripts keep serving uncached.

## Current state (consumer audit)

Write side:

- `chatRecordingService.ts` `createToolResultRecord` sanitizes the display
  (`sanitizeToolCallResultForRecording` → `compactToolResultDisplayForRecording`,
  which caps strings at 32 000 chars, diffs at 50 000, file contents at 16 000)
  and assigns it to `record.toolCallResult`. `restoreToolBranch` reuses the same
  function. When a Managed sink is bound (`this.managedSink`), `enqueueRecordWrite`
  hands the same record to `managedSink.write`, and the Managed journal publishes
  `JSON.stringify(record)` verbatim as the content body; the Java tool-details
  reader (`JdbcManagedToolDetailsStore`) requires the raw `shell_result` shape
  (type/version/truncated/outcome), so the recorder skips the envelope for
  Managed sessions and keeps their display verbatim.

Read side — every TypeScript path that materializes a full record from disk
funnels through `validateTranscriptRecord` (`utils/transcript-records.ts`):

- `session-transcript-side-records.ts` `readSegmentRecords` (the reader's
  physical-line read) validates each fragment.
- `prepareTranscriptRecords` validates each record; `sessionService.ts`
  `reconstructHistory` / `loadSession` / `loadArchivedSession` use it.
- `managedPageIndex` validates projected records (Managed sessions stay
  verbatim and never carry the envelope, so restoration is a no-op there).

The Rust index pass (`prune-transcript`) drops `toolCallResult` entirely when
pruning and skips `tool_result` lines when searching, so it never reads the
display. The full display is re-read from the original physical line by the TS
reader at replay time.

Display-content consumers that receive records through the validated/reconstructed
paths above include the Web Shell artifact panel via `transcript-replay.ts`,
export `collect.ts`, and `live-task-service.ts`. Three CLI readers bypass
validation and parse raw JSONL while interpreting `resultDisplay`, so they
restore explicitly at their read sites: insight `DataProcessor.ts` (file/line
metrics from `FileDiff` displays), `serve/virtual-subagent-sessions.ts`
(`findToolCallMetrics`, reading `task_execution.executionSummary`), and the
OpenTUI resume adapter (`ui/opentui/transcript-adapter.ts`, unreachable from
production today but restored so wiring it later cannot render envelopes as
blobs). The remaining `sessionService.ts` raw `jsonl.read*` sites are
structural (titles, chain walking, file-history extraction) and do not
interpret display content. A fork rebuilds its active branch from validated
records and re-applies `slimToolResultDisplay` on write, so the envelope (and
the size benefit) survives the copy.

## Goals

- Losslessly shrink the persisted `toolCallResult.resultDisplay` payload.
- Keep the replayed UI byte-identical: `resultDisplay` after restoration equals
  the sanitized display exactly.
- Require no external blob/sidecar file, so session move, delete, archive, fork
  and the writer lease need no changes.
- Stay 100% compatible with the vendored Rust binaries (no `.rs` or binary
  edits).
- Respect the TS line ratchet on the three capped wiring files.

## Scope boundaries

- Does not touch `recordUiTelemetryEvent` or `METADATA_REANCHOR_BYTES` (PR 3).
- Does not touch `session-transcript-compactor.ts`, `commands/sessions/**`,
  `serve/routes/session-compact.ts`, `daemon-housekeeping.ts` (PR 1).
- Does not touch `packages/web-shell/**` (PR 2).
- Does not touch `packages/core/vendor/session-scan/**` (Rust).

## Proposed solution

A self-describing, lossless envelope replaces the whole `resultDisplay` when
doing so shrinks it. The envelope lives inside the existing JSONL record.

### Module layout

The codec (envelope format, `slimToolResultDisplay`,
`restoreToolResultDisplayEnvelope`, size constants) lives in
`utils/tool-result-display-envelope.ts`, a utils leaf module. It is the
canonical API: the recorder, validator, CLI raw-JSONL readers and the page
budget helper import it from that defining module, and its tests live beside it
(`utils/tool-result-display-envelope.test.ts`); no services re-export shim is
kept. The codec is placed in utils because the universal restoration choke
point `validateTranscriptRecord` is itself a utils module, and the architecture
lint rule `no-core-utils-upward-import` forbids utils from importing runtime
values upward from services. The codec is isomorphic (node +
browser): `validateTranscriptRecord` is bundled into the browser daemon SDK
(`sdk-typescript` `daemon/transcript`, platform `browser`), so the codec avoids
node-only runtime dependencies. Its only import is `fflate` (raw DEFLATE,
already used elsewhere in the monorepo); UTF-8 and base64 use the standard
`TextEncoder`/`TextDecoder`/`btoa`/`atob` globals rather than `node:zlib` or
`Buffer`. It imports no types from outside `utils/` either, keeping
`sdk-typescript`'s `tsconfig.public-surface.json` isolated from
`packages/core/src/**` when compiling `transcript-records.ts` directly from
source.

### Envelope format

```json
{
  "$qwenDisplayEnvelope": 1,
  "enc": "deflate",
  "data": "<base64 of raw-DEFLATE-compressed UTF-8 JSON of the original display>"
}
```

`data` is `fflate.deflateSync(utf8(JSON.stringify(display)), { level: 9 })`
encoded as base64. DEFLATE's LZ77 window collapses the repeated full-file text
(`originalContent` ≈ `newContent`) and the duplicated shell `text`/`output` to a
single copy, so the envelope is deduplication as well as compression. The
stream is standard raw DEFLATE, interoperable with `node:zlib.inflateRawSync`.

### Write side

`slimToolResultDisplay(toolCallResult)` is applied at the final
`record.toolCallResult = …` assignment in `createToolResultRecord`, after
sanitization and after the boundary diagnostics (so diagnostics still observe
the un-enveloped display). It is skipped when a Managed sink is bound
(`this.managedSink`), because Managed records are published raw and their Java
tool-details reader requires the verbatim `shell_result` shape. It returns the
input unchanged when:

- there is no display;
- the display's canonical JSON is below `TOOL_RESULT_DISPLAY_ENVELOPE_MIN_BYTES`
  (8 192) — small results stay verbatim so replay pays no inflate cost;
- the JSON exceeds `TOOL_RESULT_DISPLAY_ENVELOPE_MAX_BYTES` (4 MiB) — a pathology
  guard; the recording compaction already bounds fields far below this;
- the serialized envelope would not be smaller than the verbatim display
  (incompressible media/random data).

### Read side

`restoreToolResultDisplayEnvelope(record)` is called on the record returned by
`validateTranscriptRecord`, the single TS validation choke point, and explicitly
by the three raw-JSONL display consumers (`DataProcessor.ts`,
`findToolCallMetrics` and the OpenTUI adapter). It inflates and `JSON.parse`s
the payload back to the exact original display. It returns the same record
reference when there is no envelope (zero allocation on the hot path). Each
envelope object is inflated at most once: the restored display is memoized in a
module-level `WeakMap` keyed by the envelope object, because structural passes
(message-group listing and deletion run `prepareTranscriptRecords` several
times over the same raw record objects) never read the display. Inflation is
bounded by the write-side 4 MiB ceiling through a shared capped output buffer (`inflateSync` with an
`out` buffer of ceiling + 1 bytes) and a pre-decode `data` length cap, so a forged or damaged payload
cannot allocate unbounded memory. A corrupt envelope degrades to an absent
display and reports a non-fatal `corrupt_tool_result_display` diagnostic
(warning, `affectsCompleteness: false`) through `validateTranscriptRecord`'s
diagnostics channel rather than leaking the envelope object to a renderer (the
isomorphic codec avoids Node-only `debugLogger` and stays callback-injected).
Local validation treats that diagnostic as non-fatal and drops only the corrupt
display; the Managed reader fence (`validateManagedReaderFacingRecord`) rejects
any record with diagnostics, so a corrupt envelope inside a Managed body fails
that projection loudly. Managed writers never emit envelopes (the sink guard
above), so reaching this path requires a corrupted or foreign Managed body.

Page selection budgets physical segment bytes, while restoring envelopes
returns much larger records. The reader therefore tracks restored serialized
bytes when a page contains a restored envelope
(`services/transcript-page-restored-budget.ts`): a backward page keeps its
newest suffix, a forward page its oldest prefix, and an anchored page keeps the
target record (dropping optional prefix before newer records that still fit),
so a physically small page cannot serialize past the workspace response cap and
dead-end at 413. Pages without envelopes keep the legacy behavior unchanged.

### Lossless guarantee

The envelope preserves the display's JSON-serialized form exactly. Optional
properties whose value is `undefined` are omitted by `JSON.stringify`, which is
identical to how the record is already serialized to JSONL, so restoration is
byte-exact with respect to everything the disk ever stored.

## Design decisions and rationale

- **In-record envelope, not external blobs.** An external sidecar would remove
  bytes from the JSONL but require full lifecycle integration
  (`moveSessionSidecars`, delete, archive, fork, lease write fence) at PR #20134
  safety level. Because the envelope is inside the record, every lifecycle
  operation already carries it; the surface area and risk collapse to a write
  hook and a read hook.
- **Compress the whole display, not per-field references.** A cross-field
  reference (display → `message` output) would depend on the message parts being
  present in the same physical fragment; records can be split into fragments.
  A self-contained compressed payload restores in isolation and is fragment-safe.
  Exact-equality duplication within the display (shell `text`/`output`) is
  eliminated by DEFLATE itself.
- **Restore at `validateTranscriptRecord`.** It is the universal TS choke point
  for full-record materialization (reader segments, `prepareTranscriptRecords`,
  `loadSession`, Managed projection). The raw-JSONL consumers that interpret
  `resultDisplay` restore explicitly at their read sites; structural raw reads
  are left untouched.
- **Size floor + savings bail-out.** Keeps small displays verbatim (no read CPU)
  and never grows an incompressible payload.

## Constraints

- TS line ratchet: `chatRecordingService.ts` keeps a minimal delegation (one
  import plus the Managed-sink guard at the assignment), far below the
  diff-scoped hard limit. `transcript-records.ts` is well under the hard
  ceiling. All new logic lives in the new codec module
  (`utils/tool-result-display-envelope.ts`) and the page-budget helper
  (`services/transcript-page-restored-budget.ts`).
- Architecture: utils stays a leaf layer; the codec is a utils sibling (the
  validator lives in utils), so utils never imports services and no services
  re-export is needed; this satisfies `no-core-utils-upward-import`.
- Browser SDK bundle: `validateTranscriptRecord` is bundled into the
  `sdk-typescript` browser daemon transcript bundle, which asserts no node-only
  builtins. The codec is therefore isomorphic and adds `fflate` (`^0.8.2`,
  already in the monorepo lockfile) to `packages/core` dependencies; the
  lockfile is updated in the same change.
- Rust compatibility: the envelope is nested inside `toolCallResult.resultDisplay`;
  top-level record keys are unchanged, so the Rust structural parsers and the
  prune/search fast paths are unaffected. Verified with `prune-transcript` on a
  new-format file.
- Backward compatibility: old files carry no envelope, so restoration is a
  no-op and they read identically. Forward caveat: a pre-envelope binary reading
  a new file would see the envelope object as the display; the vendored Rust
  binary is unaffected because it never reads the display.

## Risks

- A display-content consumer that reads raw JSONL without validation would see
  the envelope. The audit found three (insight metrics, virtual-subagent task
  metrics and the OpenTUI resume adapter); all restore explicitly at their read
  sites and are covered by regression tests. Managed sessions stay verbatim.
  Remaining raw reads are structural and never interpret the display.
- Read CPU: each envelope object inflates at most once thanks to the `WeakMap`
  memo, so structural passes reuse the restored value. The raw-line JS index
  build opts out of restoration (`parseLine` option) and the Rust feeder prunes
  the display, so index construction never inflates. Structural
  materializations that validate records (e.g. message-group listing) still
  restore once per materialization; the memo does not cross re-materializations.
- Inflate bomb / corrupt envelope: restore enforces the write-side 4 MiB ceiling
  via a shared capped inflate output buffer and a pre-decode base64 length ceiling; an
  oversized or corrupt payload degrades to an absent display with a diagnostic.
  Managed bodies are still restored before body-size accounting, so the cap is
  load-bearing there, not just for local `chats/*.jsonl`.

## Validation plan

- Unit: new module tests (envelope/restore round-trip, bail-outs, corrupt
  envelope, validation wiring); existing recorder, reader, replay, compaction
  and transcript-records suites.
- Real-corpus A/B: apply the production `slim`/`restore` to every `tool_result`
  record of real sessions; measure line-byte reduction and assert a byte-exact
  round-trip for every enveloped record.
- Lifecycle rig (real production code, isolated HOME): cold recovery via
  `loadSession`, `transcript-replay` projection, `forkSession`,
  `moveSessionToProject` (/cd), `archiveSessions` + `loadArchivedSession`,
  `removeSessions` (no new sidecar).
- Rust: `prune-transcript` on a new-format file.

### Verified results

- Real session `62b7c668` (982 MiB): `tool_result` lines 53.44 → 22.78 MiB
  (−57.4%); 1 517 / 4 230 records enveloped; all 1 517 round-trip losslessly.
- Real session `dc315aa3` (926 MiB): `tool_result` lines 47.42 → 23.07 MiB
  (−51.4%); 1 135 / 4 516 records enveloped; all 1 135 round-trip losslessly.
- Unit: 27 codec tests, 4 restored-page-budget tests, the fork re-slim and
  OpenTUI restore tests, plus recorder, reader, native-select, replay, insight
  and virtual-subagent suites — all pass. Mutations removing the inflate cap,
  breaking the multi-chunk base64 loop, removing restored-byte page budgeting,
  and removing fork re-slimming all fail their tests (4/4 killed).
- Verify-shape page probe (600 CJK cap-sized diffs, limit 250, maxBytes 4 MiB):
  12 backward pages, max 52 records / 8.35 MiB serialized per page (route cap
  32 MiB), all 601 records restored hash-exact.
- Inflate-bomb probe (86,984-char payload expanding to ~67 MB JSON): rejected
  at the 4 MiB ceiling with a `corrupt_tool_result_display` warning; isolated
  RSS delta ~15.7 MB.
- Lifecycle: all six stages pass; fork re-slims and keeps the envelope;
  delete leaves zero new display sidecars.
- Rust `prune-transcript` parses the new-format file and drops `toolCallResult`
  as before; segment offsets point at the original full lines.

## Acceptance criteria

- Replayed `resultDisplay` is byte-identical to the pre-change sanitized display.
- Old transcripts read unchanged; new transcripts read transparently.
- No new sidecar/blob file; lifecycle operations unchanged.
- Vendored Rust binaries unchanged and compatible.
- Ratchet and lint gates pass for the changed files.

## Open questions

- Whether a future PR should also deduplicate the display against the
  model-facing `message` output across records (rare on the measured corpora,
  and fragment-unsafe with a reference scheme); compression already captures the
  intra-display duplication that dominates real sessions.
