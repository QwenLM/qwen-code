# Shared NDJSON Frame Parser for Rust Session-Scan Streams

[English](session-scan-ndjson-frame-parser.md) | [简体中文](session-scan-ndjson-frame-parser.zh-CN.md)

- **Status**: Implemented (follow-up to `#20147`, closes review item R1-2)
- **Date**: 2026-12-13
- **Related**: `#19608` Phase 2a worker transport landed in `#20147` (`a0f0a2703b9f`); see [Persistent Rust session-scan worker](rust-session-scan-persistent-worker.md) for that slice. R1-2 was raised in the **review of `#20147`** and deferred to this follow-up: the NDJSON frame validator had been hand-copied into the scanners enumerated below, and the copies had drifted apart.

## Problem Statement

The Rust session-scan subcommands that speak the JSON envelope share it: a
`header` frame, zero or more record frames, then a `done` frame, one JSON object
per `\n`-terminated line. Not every streaming subcommand does — see Non-Goals.
The code that turns helper stdout into that envelope —
line assembly across chunk boundaries, the line-length ceiling, the empty-line
flood guard, `header`/`done` ordering, duplicate-record rejection and the
violation latch — was written out once per call site instead of once per
protocol.

That duplication had already produced observable drift, not just a maintenance
cost:

- The artifact scanner's **one-shot** arm accepted empty lines without counting
  them and accepted a second `done` frame, while its **worker** arm rejected
  both. The prompt-time scanner rejected both in _both_ arms.
- Empty-line accounting was **cumulative** in `pr-command-scanner` and
  `usage-scanner` but **consecutive** in the artifact and prompt-time scanners.
- The line ceiling was measured in **UTF-8 bytes** by `pr-command-scanner` and
  in **UTF-16 code units** by the artifact and prompt-time scanners;
  `usage-scanner` had no ceiling at all.

A change to the framing rules therefore had to be reasoned about and applied
eight times, and the parity tests compare _results_, not validator strictness,
so nothing caught the divergence.

## Current State

Eight call sites in four core services drove their own copy of the state
machine:

| Call site                                       | Arm      | Line assembly                 | Ceiling | Empty lines     | Duplicate `done` |
| ----------------------------------------------- | -------- | ----------------------------- | ------- | --------------- | ---------------- |
| `session-artifact-scanner.ts`                   | worker   | text                          | chars   | consecutive     | rejected         |
| `session-artifact-scanner.ts`                   | one-shot | `StringDecoder` + text        | chars   | **not counted** | **accepted**     |
| `session-prompt-time-scanner.ts`                | worker   | text                          | chars   | consecutive     | rejected         |
| `session-prompt-time-scanner.ts`                | one-shot | `StringDecoder` + text        | chars   | consecutive     | rejected         |
| `pr-command-scanner.ts`                         | worker   | text                          | bytes   | cumulative      | rejected         |
| `pr-command-scanner.ts`                         | one-shot | raw `Buffer`, split on `0x0A` | bytes   | cumulative      | rejected         |
| `usage-scanner.ts` (`summarize-usage`)          | one-shot | `readline`                    | none    | cumulative      | rejected         |
| `usage-scanner.ts` (`--projects-dir` discovery) | one-shot | `readline`                    | none    | cumulative      | rejected         |

The two arms also differ in what a violation _costs_: a worker-arm violation
aborts the worker request and falls through to a one-shot spawn (a second
process and a second scan of the same batch), while a one-shot violation kills
the child and resolves `null`/`undefined` so the caller falls back to streaming
JS. The signal is not uniform: the pr-command, prompt-time and usage arms pass
`'SIGKILL'`, while the artifact arm's `killHelperChild` sends Node's default
`SIGTERM`. A helper that ignores `SIGTERM` therefore survives that arm with its
pipes destroyed and the batch is scanned twice — the same double-scan cost the
worker arm pays. `killHelperChild` is shared with the abort path and the
inactivity watchdog, so changing the signal is a separate behavioural decision,
not part of this extraction.

## Goals

- One framing implementation, in one module, that all eight call sites drive.
- Each op keeps its own record parser; framing rules are no longer per-op.
- The remaining per-site differences become **explicit, named options** in that
  one module rather than silent divergence between copies.
- No change to the wire protocol, to the Rust helper, or to the vendored
  binaries.

## Non-Goals

- **Not** unifying the two violation _policies_. The worker arm keeps
  abort-then-one-shot and the one-shot arm keeps kill-then-JS; both are pinned by
  existing adversarial and fallback tests. The policy is now a single callback
  parameter supplied by each arm, so the difference is declared in one place
  instead of being re-derived per copy.
- **Not** touching the persistent worker's own transport framing
  (`ok`/`chunk`/`done`/`cancelled`/`error` with per-`id` correlation in
  `session-scanner-worker.ts`). That is a different protocol with no
  `header`/`done` envelope and no record keys; folding it into this machine
  would add knobs for a single caller.
- **Not** consolidating `session-search-scanner.ts`, even though it speaks the
  same `header`/`done` envelope on the same binary and keeps its own
  `sawHeader`/`sawDone`/`protocolInvalid` latch — a ninth hand-rolled copy. Its
  per-frame body awaits `searchSessionFileForQuery` and its event union also
  carries `progress`/`fallback`/`match`, so it cannot drive this machine as-is.
  It is called out here because it is the site most likely to be missed: it
  ignores empty lines entirely (`if (!rawLine) continue;`) and breaks on the
  first `done`, so tightening those rules in `session-scan-ndjson.ts` does
  **not** reach `search-sessions`.
- **Not** consolidating `session-export-scanner.ts` (`project-export`). It runs
  on the same binary but frames its stream as `<tag>\t<json>` with its own
  cumulative empty-line counter, so it needs a different parser.
- **Not** changing `usage-scanner`'s `readline` transport. Its
  `--readline-unicode-separators` behaviour is deliberate and version-gated;
  the machine accepts already-delimited lines through `pushLine` so that
  transport stays as it is.
- No Rust source change, therefore no vendored-binary rebuild and no source
  digest move.

## Proposed Solution

New module `packages/core/src/services/session-scan-ndjson.ts` exports
`createSessionScanNdjsonMachine<T>(options)`. The machine owns:

1. **Line assembly** — `pushText(text)` splits strictly on `\n`, carries an
   unterminated tail across calls, strips one trailing `\r`, and `finish()`
   flushes the tail at stream end. Splitting on `\n` (never on Unicode line
   separators) keeps raw `U+2028`/`U+2029` inside a frame.
2. **Line ceiling** — `maxLineBytes` (UTF-8) or `maxLineChars` (UTF-16), checked
   both on the assembled line and on the pending tail before it grows.
3. **Empty-line flood** — `emptyLinePolicy: 'cumulative' | 'consecutive'` with
   `maxEmptyLines`.
4. **Envelope** — first frame must be `header`; a second `header`, a second
   `done`, or any record after `done` is a violation.
5. **Duplicate records** — the machine checks and inserts into a
   **caller-owned** `seenKeys` set, because the streaming scanners reuse that
   same set to replay only undelivered targets through the one-shot path.
6. **Violation latch** — the first violation calls `onViolation(reason)` once,
   latches `invalid`, and stops all further processing and flushing.

Each op supplies only:

- `parseFrame(line)` → `{kind:'header'} | {kind:'done'} | {kind:'record', key, record}`
  or `undefined` for a malformed frame. Payload shape and the `version` check
  stay with the op.
- `onRecord(key, record, lineChars)` — delivery, including the
  `onResult`-callback vs map-insert split.
- `onViolation` — the arm's policy (abort the worker request, or kill the child).
- `onProgress?` — per accepted frame, for the one-shot inactivity watchdog.
- `isStopped?` — the arm's external stop guard (`settled`, `signal.aborted`).

`pushLine(line)` feeds the same envelope for `readline`-driven callers, skipping
assembly.

## Design Decisions and Rationale

**One machine, parameterised policy — not one policy.** The reviewer's first
proposed fix was "one parameterised frame parser per module … and have both call
sites drive it". Unifying the violation policy would change what a misbehaving
helper costs the caller, which existing tests pin; an extraction must not
change outcomes. The policy is therefore a callback, and the _framing_ rules are
shared.

**Three deliberate fail-closed alignments.** Everything else is
behaviour-preserving; these three are not, and all are pinned by new tests:

1. The artifact one-shot arm's missing empty-line count and its acceptance of a
   duplicate `done` were drift, not design: the same module's worker arm and
   both prompt-time arms reject them. Both are now rejected there too, matching
   every other site.
2. The machine stops **mid-chunk** as soon as the external stop guard turns
   true. The four streaming copies checked that guard only at chunk entry, so a
   callback that aborted during delivery still had the rest of that chunk
   processed. `pr-command-scanner` and `usage-scanner` already stopped per line;
   the machine adopts that stricter rule everywhere.
3. The pr-command **worker** arm's ceiling moves to the machine's measurement
   points. It used to measure a complete line only after stripping the trailing
   `\r`, and it appended an unterminated tail to `pendingLine` _before_ checking
   its length. The machine measures the raw segment before assembly and checks
   the tail before appending, so a CRLF line at exactly the byte cap is now
   rejected there, and the pending buffer can no longer overshoot the cap by one
   chunk. The other four `pushText` sites (both artifact arms, both prompt-time
   arms) and the pr-command one-shot arm already measured the raw piece before
   assembling, so they are unchanged in this respect. Its witness is the
   machine's CRLF measurement pair, which is the mechanism this arm drives
   through `pushText`; there is no separate 2 MiB worker-mode fixture.

All three only ever _stop_ work the caller has already asked to stop, bound a
buffer more tightly, or reject a stream the helper never produces.

**`seenKeys` stays caller-owned.** Making the machine own the set would break
the mid-batch fallback contract: after a worker crash the scanner filters
`wireTargets` by the keys already delivered. Passing the existing set in keeps
that contract byte-identical.

**`pr-command-scanner`'s one-shot arm moves from raw `Buffer` assembly to
`StringDecoder` + text.** The original comment justified the `Buffer` path as
avoiding `readline`'s Unicode-separator splitting; the machine splits on `\n`
only, so the property is preserved. Byte measurement is kept, so the ceiling
still counts UTF-8 bytes, and the pending size is accumulated per piece rather
than re-measuring the whole prefix, so a long line arriving in many chunks stays
O(chunk) as it was.

**Discovery's `dir_err` frames are records keyed by occurrence.** They are
subject to the envelope (after `header`, before `done`) but carry no identity:
the helper may report the same directory twice and the original appended both.
Keying them `dir_err:<count so far>` keeps the duplicate check out of their way,
preserving that behaviour exactly. Indexed frames are keyed `idx:<n>`, which
reproduces the original `entriesByIdx.has(idx)` duplicate check across both
`disc` and `file` frames. The discovery parser returns a discriminated record
union (`dir_err` | `entry`).

**The `done` payload stays with the op.** Discovery's `done` carries
`discovered`; its parser validates the integer and records it, then returns a
plain `{kind:'done'}`. The machine does not grow a payload concept for one op.

## Constraints

- Zero-dependency module: no imports beyond its own types, so it cannot create
  an import cycle with `session-scanner.ts` (which owns
  `MAX_EMPTY_STDOUT_LINES`).
- Constants stay where they are; each call site passes its own ceiling and
  empty-line limit.
- No public API change to any scanner entry point.
- Violation reason strings are unified, which changes one debug-log line. Each
  site used to name its own rule (`malformed JSON frame`, `duplicate file idx`,
  `unexpected done frame`, …); the machine names the shared rule (`malformed
frame`, `duplicate record key`, `duplicate done frame`). Seven of the eight
  drive sites ignore the argument entirely — their policies are zero-argument
  callbacks — and the eighth, the pr-command one-shot arm, interpolates it into
  its `Rust scan-pr-commands protocol abort (…); falling back to JS.` debug
  line. The observable effect is the text of that debug line, not any API, wire
  frame or user-visible surface.

## Risks

- **Framing regression in a hot path.** A mistake here silently degrades the
  daemon to JS scanning or drops records. Mitigated by running the full
  scanner suites unchanged, plus focused machine tests.
- **The three alignments could reject a stream that used to be accepted.** Only
  streams with >1024 consecutive empty lines, a duplicate `done`, or a CRLF line
  at exactly the pr-command **worker** arm's byte cap are affected, and delivery
  stops earlier only after the caller itself aborted. The Rust helper produces
  none of these.
- **Ordering of duplicate detection.** The machine checks `seenKeys` after
  `parseFrame` succeeds, where two originals checked their map first. Both
  orders end in the same violation for a duplicate key, so the outcome is
  unchanged.

## Validation Plan

- New `session-scan-ndjson.test.ts`: chunk-boundary assembly, trailing-`\r`
  strip, unterminated-tail flush, multi-byte and `U+2028`/`U+2029` safety, byte
  vs char ceiling, both empty-line policies, all eight envelope violations,
  duplicate-key rejection, single-shot violation latch, a re-entering policy
  callback, mid-chunk stop, per-frame progress, `isStopped`, and caller-owned
  `seenKeys`.
- Two new rows in the artifact scanner's existing protocol-violation table pin
  the tightened one-shot arm (duplicate `done`, empty-line flood).
- Unchanged existing suites must stay green: artifact, prompt-time, pr-command,
  usage (both the main and fallback-chunk suites), `session-scanner`, and both
  persistent-worker suites.
- Mutation witnesses on the shared machine: each framing rule is removed in
  turn and the suite must go red. Every rule the machine enforces has a named
  witness, including the `handleLine` ceiling re-check (driven through
  `pushLine` with a ceiling, which no production caller does today) and each
  distinct violation reason — asserting only the violation _count_ leaves the
  reasons unpinned.
- Caller-level witnesses for the clauses the machine cannot pin by itself: the
  pr-command worker arm's post-`finish()` `!stream.invalid` gate, the
  pr-command one-shot tail flush, the prompt-time one-shot line ceiling (kill
  before the stream ends), and the discovery keying (`dir_err` occurrence keys
  and the `idx` key shared by `disc`/`file`).
- `npm run build && npm run typecheck`, ESLint/Prettier on changed files, the TS
  line-count ratchet and the diff-scoped test-size gate.

## Acceptance Criteria

- The eight enumerated call sites drive `createSessionScanNdjsonMachine`; none
  of them keeps its own line assembly, envelope ordering or duplicate-key
  check. The two sites named in Non-Goals keep their own framing by design.
- The only behaviour changes are the three fail-closed alignments disclosed
  above, each covered by a test, plus the unified debug-log reason strings
  recorded under Constraints.
- No Rust, vendored-binary or wire-protocol change.
- Suites that already exist on `main` pass with every pre-existing expectation
  unmodified; this PR only adds cases and table rows to them. The machine suite
  is new here, and its own assertions were strengthened during review (exact
  violation reasons instead of counts, cap boundaries).

## Open Questions

None. Unifying the two violation policies remains a separate behavioural
decision, explicitly out of scope here.
