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
to the transcript size that drives the 256 MiB index ceiling and the 413
`transcript_too_large` failure.

## Current state (consumer audit)

Write side:

- `chatRecordingService.ts` `createToolResultRecord` sanitizes the display
  (`sanitizeToolCallResultForRecording` → `compactToolResultDisplayForRecording`,
  which caps strings at 32 000 chars, diffs at 50 000, file contents at 16 000)
  and assigns it to `record.toolCallResult`. `restoreToolBranch` reuses the same
  function. Managed sessions use a separate sink and are unaffected.

Read side — every TypeScript path that materializes a full record from disk
funnels through `validateTranscriptRecord` (`utils/transcript-records.ts`):

- `session-transcript-side-records.ts` `readSegmentRecords` (the reader's
  physical-line read) validates each fragment.
- `prepareTranscriptRecords` validates each record; `sessionService.ts`
  `reconstructHistory` / `loadSession` / `loadArchivedSession` use it.
- `managedPageIndex` validates projected records (Managed logs never carry the
  envelope, so restoration is a no-op there).

The Rust index pass (`prune-transcript`) drops `toolCallResult` entirely when
pruning and skips `tool_result` lines when searching, so it never reads the
display. The full display is re-read from the original physical line by the TS
reader at replay time.

Display-content consumers (Web Shell artifact panel via `transcript-replay.ts`,
export `collect.ts`, `live-task-service.ts`, insight `DataProcessor.ts`) all
receive records through the validated/reconstructed paths above. The remaining
`sessionService.ts` raw `jsonl.read*` sites are structural (titles, chain
walking, fork byte-copy, file-history extraction) and do not interpret display
content; a fork copies the envelope verbatim and it restores on the fork's read.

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
`utils/tool-result-display-envelope.ts`, a utils leaf module. The public owner
module `services/tool-result-display-storage.ts` re-exports that API, and the
recorder wires through it. The codec is placed in utils because the universal
restoration choke point `validateTranscriptRecord` is itself a utils module, and
the architecture lint rule `no-core-utils-upward-import` forbids utils from
importing runtime values upward from services. The codec is isomorphic (node +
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
the un-enveloped display). It returns the input unchanged when:

- there is no display;
- the display's canonical JSON is below `TOOL_RESULT_DISPLAY_ENVELOPE_MIN_BYTES`
  (8 192) — small results stay verbatim so replay pays no inflate cost;
- the JSON exceeds `TOOL_RESULT_DISPLAY_ENVELOPE_MAX_BYTES` (4 MiB) — a pathology
  guard; the recording compaction already bounds fields far below this;
- the serialized envelope would not be smaller than the verbatim display
  (incompressible media/random data).

### Read side

`restoreToolResultDisplayEnvelope(record)` is called on the record returned by
`validateTranscriptRecord`, the single TS validation choke point. It inflates
and `JSON.parse`s the payload back to the exact original display. It returns the
same record reference when there is no envelope (zero allocation on the hot
path). A corrupt envelope degrades silently to an absent display rather than
leaking the envelope object to a renderer (the isomorphic codec avoids
Node-only `debugLogger`).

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
  `loadSession`, Managed projection). Restoring there makes every display
  consumer transparent without touching the many raw `jsonl.read*` sites.
- **Size floor + savings bail-out.** Keeps small displays verbatim (no read CPU)
  and never grows an incompressible payload.

## Constraints

- TS line ratchet: `chatRecordingService.ts` wiring is net-zero (the assignment
  RHS changes; one import line added), landing at its 5 912 ceiling.
  `transcript-records.ts` is uncapped. All new logic lives in the new codec
  module (`utils/tool-result-display-envelope.ts`) and its services re-export
  (`services/tool-result-display-storage.ts`), both well under the 5 000-line
  pin threshold.
- Architecture: utils stays a leaf layer; the codec is a utils sibling and the
  services module only re-exports it, satisfying `no-core-utils-upward-import`.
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
  the envelope. The audit found none: all display-content consumers flow through
  the validated/reconstructed paths. This is the main correctness assumption and
  is covered by the reader/replay/export test suites.
- Read CPU: every enveloped record inflates once at materialization. The index
  path uses pruned text (no display), so inflation happens only at full-record
  replay materialization, which already reads the full line.
- Unbounded inflate output: restore applies no hard cap to the inflated payload
  size (the write side caps input at `TOOL_RESULT_DISPLAY_ENVELOPE_MAX_BYTES`,
  4 MiB). Session transcripts live under the user's own config directory rather
  than crossing an untrusted network boundary, so a crafted deflate bomb is a
  local-trust-boundary concern only.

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
- Unit: 17 new-module tests, 210 recorder, 323 reader, 169 replay — all pass.
- Lifecycle: all six stages pass; delete leaves zero new display sidecars.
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
