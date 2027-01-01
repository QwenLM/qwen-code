# Rust Fast Track for Posted-Comment Attribution Scans

[English](2026-12-09-posted-comment-rust-fast-track.md) | [简体中文](2026-12-09-posted-comment-rust-fast-track.zh-CN.md)

- **Status:** Implemented in PR #21007 on branch `perf/issue-19401-posted-comment-rust`; all four vendored binaries (`x64-linux`, `riscv64-linux`, `arm64-linux`, `arm64-darwin`) synced to the merged source digest.
- **Date:** 2026-12-09
- **Updated:** 2026-12-17 (S2 implementation and measurements)
- **Tracks:** Issue #19401 direction ② (the optional Rust accelerator). Direction ① is already delivered.
- **Related Prior Art:** `docs/design/2026-12-03-rust-session-scanner.md`, `docs/design/2026-11-08-bound-pr-comment-watch.md`, PR #19411 (`scan-pr-commands`)

## Problem Statement

`postedCommentIdsForTranscript` in `packages/cli/src/serve/server/posted-comment-attribution.ts` answers "which comments did this session post itself?" for `GET /sessions/:id/posted-comments` and for PR-watch self-echo suppression on every incoming comment. It is on the delivery path of a bound PR watch, so its latency is felt per comment event.

Issue #19401 reported three symptoms on `origin/main` `def36127fc8`: a `3,173.5 ms` cold scan and `+903.3 MB` RSS on a 301 MiB transcript, `849.2 ms` / `+319.0 MB` on 74 MiB, and a silent empty set above 512 MiB because `Buffer.concat(...).toString('utf8')` throws `ERR_STRING_TOO_LONG`.

**All three symptoms are already eliminated** by direction ①, merged as PR #19415 (`bed3789450b`), PR #19452 (`8f944a0f65d`) and PR #19461 (`9675af2d7d5`): the scan now streams 256 KiB chunks from the cached offset and byte-prefilters each line before decoding or `JSON.parse`. What remains is pure CPU cost — the authoritative JS path still walks every byte of the unread range in a single-threaded V8 loop.

This design covers only the remaining accelerator. It proposes no change to attribution semantics.

## Goals

- Cut the cold-scan wall time on a 301 MiB transcript to **under 150 ms**, with **under 10 MB** RSS growth in the calling process.
- Keep the JS path as the **single authority** for attribution, and keep it as a working fallback.
- Exact parity with the JS path on both observable outputs: the identifier set **and** the consumed-byte count that drives the incremental cache offset.

## Non-Goals

- No change to which commands attribute as creations. Reads, lists, review objects and shell-comment lookalikes stay out of scope exactly as today.
- No Rust-side reimplementation of `indexShellCalls` or `extractPostedCommentIds`.
- No detection of a transcript replaced in place by a larger file (already an explicit non-goal of the JS path).
- No multi-transcript batching. The caller scans one transcript per invocation.

## Current State (measured)

Baseline re-measured on `origin/main` `7eeb28f931b`, Linux x64, Node 26.12.1, synthetic fixtures, one fresh process per measurement, ambient `QWEN*` and `NODE_OPTIONS` scrubbed.

| Arm            | Fixture | Cold scan (run 1 / run 2) | RSS growth     | Append scan  | ids (cold → appended) |
| -------------- | ------- | ------------------------- | -------------- | ------------ | --------------------- |
| built          | 74 MiB  | 321.6 / 312.2 ms          | 27.9 / 29.3 MB | 0.9 / 0.8 ms | 807 → 808             |
| built          | 301 MiB | 1192.6 / 1274.6 ms        | 30.2 / 30.2 MB | 1.3 / 1.6 ms | 3,279 → 3,280         |
| source (`tsx`) | 74 MiB  | 349.5 / 356.1 ms          | 38.9 / 37.1 MB | 1.0 / 0.8 ms | 807 → 808             |
| source (`tsx`) | 301 MiB | 1198.3 / 1285.4 ms        | 44.6 / 42.8 MB | 1.1 / 1.2 ms | 3,279 → 3,280         |

Every cell is non-vacuous: the id count equals the fixture's creation-pair count exactly, and each append grows the set by exactly one.

Two caveats on reading this table:

- The source arm's RSS includes `tsx` compiling TypeScript on the fly, so RSS is **not** like-for-like between arms. Wall time is comparable; the built arm is the one acceptance is measured on.
- These figures are **not** directly comparable to the baseline recorded when direction ① landed (301 MiB `827.7 ms` source / `934.6 ms` built, RSS ~`22 MB`). The fixture differs — this one carries the real shell envelope and 3,279 creation pairs — and `main` has advanced since. The divergence is reported, not reconciled; no claim is made that the earlier numbers were reproduced.

Against this baseline the `< 150 ms` target is roughly an **8x** reduction on the built arm. The incremental append path is already sub-2 ms, so the accelerator's value is concentrated in the cold scan.

Fixture shape: one creation pair (`assistant` / `functionCall` followed by `tool_result` / `functionResponse`) every 400 lines; all other lines are marker-free `ui_telemetry` or prose `text` parts. 74 MiB = 322,790 lines / 807 pairs; 301 MiB = 1,311,586 lines / 3,279 pairs.

The result `output` must carry the real shell-tool envelope — `Directory: …`, `Output (stdout and stderr combined): …`, `Execution Error: (none)`, `Exit Code: 0`, `Signal: …`, `Process Group PGID: …`. A bare URL is rejected at the extractor's header boundary check, so a fixture without the envelope attributes nothing and every timing measured on it is vacuous. This was caught while measuring: the first fixture version reported `idCount: 0` against 809 intended creation pairs. The corrected fixture reports exactly one id per pair, and the runner now refuses any cell whose id count is zero or whose append does not grow the set.

## Proposed Architecture

### 1. New Rust subcommand

Add `scan-posted-comments` to the `qwen-session-scan` helper:

```
qwen-session-scan scan-posted-comments <transcript-path> --offset <bytes> --max-line-bytes <bytes>
```

It reads only `[offset, size)`, streams in fixed-size chunks, and writes one framed JSON record per **candidate line** to stdout, followed by a terminal record carrying the consumed-byte count. A candidate line is one whose raw bytes contain at least one of the attribution markers. The line text is emitted verbatim; the helper does not parse JSON and does not interpret the entry.

Wire shape (one JSON object per line, `version` pinned):

```
{"version":1,"type":"header"}
{"type":"line","text":"<the raw line, JSON-string escaped>"}
{"type":"done","consumed":<bytes>}
```

`consumed` counts bytes up to and including the last complete newline in the range, matching the JS contract below.

### 2. TypeScript integration

`postedCommentIdsForTranscript` keeps its cache, offset and pairing logic untouched. Only `scanTranscriptLines` gains a dual track: try the helper, and on any failure fall back to the existing streaming JS scan for the same range. The candidate lines are fed to the same `onLine` callback in byte order, so `indexShellCalls` and `extractPostedCommentIds` run exactly as they do today.

The fallback is fail-open and silent to the caller: a missing helper, a non-zero exit, a protocol abort, a timeout, or a `consumed` value that disagrees with the range all return the JS result. The existing per-binary retirement and sibling-outcome sharing in `packages/core/src/services/session-scanner.ts` is reused rather than duplicated.

## Design Decisions & Rationale

### D1 — Emit candidate lines, not extracted pairs

Issue #19401 allows either "candidate lines" or "extracted tool-use + tool-result pairs". This design chooses candidate lines.

`pendingShellCommands` is **stateful across lines, across incremental scans, and is persisted in the scan cache**. A call indexed in one scan is paired with a result that arrives in a later append. Emitting pairs from Rust would require replicating that carried state and its eviction rule (`commands.delete(id)` for non-shell reuses), creating a second authority whose divergence would be invisible until a comment was wrongly suppressed or wrongly delivered. Candidate lines keep one authority and make parity a property of the byte range alone.

### D2 — The marker set is byte-exact and must not drift

The JS prefilter markers are `functionCall`, `functionResponse`, and the two-byte sequence `\u` (literal backslash, `u`). The first two come from `ATTRIBUTION_PART_KEYS`; the third is the escape hatch for keys written with unicode escapes (`\u0066unctionCall`), which carry no literal marker.

All three are ASCII and cannot occur inside a multi-byte UTF-8 sequence, so searching raw bytes is exact. The Rust side must use the same three markers, including `\u`. Dropping `\u` would silently lose attribution for escaped keys; adding markers would only cost time.

### D3 — `--max-line-bytes` is passed in, never hardcoded

The JS cap is `getSessionTranscriptMaxLineBytes()`, which returns `SESSION_TRANSCRIPT_MAX_LINE_BYTES` (32 MiB) **unless a test override is installed**. Hardcoding 32 MiB in Rust would break parity under every test that lowers the cap, and those tests are precisely the ones that pin oversized-record behaviour. The effective value must be passed per invocation.

### D4 — Consumed bytes are a first-class output, not a side effect

The cache stores `offset + consumedBytes`. If the helper reports a different count than the JS scan for the same range, the next incremental scan starts at the wrong byte and can split a record or skip one. Parity must therefore assert `consumed` explicitly, not just the identifier set.

The semantics to reproduce exactly:

- A trailing partial line (no terminating newline before `size`) is **not** consumed; it is left for the next scan.
- A record longer than the cap drops its buffered fragments and is **not** decoded, but its bytes **are** counted as consumed, so one oversized record never stalls later attribution.
- Bytes are counted up to and including the last complete newline.

### D5 — Chunk-boundary markers need overlap handling

A marker can straddle two chunks. `scan-pr-commands` already solves this with a chunk-level fast skip plus a boundary check against the pending line prefix and a tail overlap buffer. The new subcommand should reuse that shape rather than invent one; a naive per-chunk search misses markers split across the boundary and loses attribution silently.

### D6 — Single-threaded per invocation

Attribution scans one transcript per call, on the comment-delivery path. `scan-pr-commands` is multi-file and threaded because its caller batches a catalog. Here threading would add complexity without a workload to spread, so the subcommand is single-threaded; the win comes from native byte scanning and skipping decode/parse, not from parallelism.

### D7 — Module placement follows #19611

PR #19611 deletes `packages/core/vendor/session-scan/src/qwen-session-scan.rs` (−16,113 lines) and splits it into a Cargo crate with per-domain modules, and changes `.github/workflows/verify-session-scan-helper.yml`. Implementing this subcommand in the monolith now would collide with that deletion and duplicate the binary-rebuild obligation. The subcommand therefore lands **after** #19611, as its own module (for example `posted_comments.rs`) alongside `pr_commands.rs`.

## Constraints & Risks

- **Vendored binaries are committed artifacts.** The helper's source sha256 is embedded in each binary, and the `Verify Session Scan helper` lane rebuilds every vendored target and compares. Editing the crate obliges a rebuild of all four vendored targets (`x64-linux`, `arm64-linux`, `riscv64-linux`, `arm64-darwin`) plus a Windows `--emit=metadata` type check.
- **Only two targets build on this host.** Measured: `x64-linux` and `riscv64-linux` succeed; `arm64-linux` fails at `linking with cc failed` (no aarch64 cross-linker) and `arm64-darwin` fails because `xcrun --sdk macosx` is absent. The two arm64 binaries must be taken from the lane's `session-scan-binaries-<run_id>_<head_sha>` artifact and committed. Until then the local `arm64-linux` binary carries a stale digest, which on an aarch64 host surfaces as a red "stamps the local helper binary with the exact sha256" test — that red means the sync is incomplete, not a code regression.
- **Package size gate.** Vendor binary size counts against the npm 160 MiB unpacked ceiling; a new subcommand must not materially grow the binaries.
- **Silent fallback hides regressions.** Because the JS path always works, a broken helper degrades to "no speedup" rather than to a failure. Acceptance therefore requires positive evidence that the native arm actually ran, not just that the results match.
- **Escape-hatch cost.** `\u` is a broad marker. On transcripts whose prose carries unicode escapes, the candidate fraction rises and the speedup shrinks. The validation plan measures this shape separately instead of assuming the 0.5% candidate rate.

## Validation Plan & Acceptance Criteria

### Parity matrix

Run both arms over the same fixtures and compare **both** outputs. Per the dual-track discipline, the three native-path size/count thresholds must be forced to zero for small fixtures, otherwise the helper is never invoked and the parity assertion is vacuous.

| Shape                                              | What it pins                                             |
| -------------------------------------------------- | -------------------------------------------------------- |
| Marker-free noise only                             | consumed bytes equal; zero candidates; no ids            |
| Creation pairs at a known rate                     | identical id set; identical consumed                     |
| Marker straddling a chunk boundary                 | candidate not lost (D5)                                  |
| Key written with `\u` escapes                      | escape hatch honoured (D2)                               |
| Trailing partial line                              | unconsumed in both arms (D4)                             |
| Record above the cap, with a lowered test override | skipped but counted in both arms (D3, D4)                |
| Record above the cap followed by valid pairs       | later attribution not stalled                            |
| Incremental append after a cold scan               | carried `pendingShellCommands` pairs across the boundary |
| Shrink / replace                                   | rescan from zero in both arms                            |
| Missing, unreadable, or non-regular file           | identical fail-open empty set                            |

### Mutation witnesses

Each new guard gets a named case that kills it, with the anchor re-derived from the current source and a byte-identical restore:

- drop the `\u` marker → the escaped-key case must red, and only it
- hardcode the cap instead of reading `--max-line-bytes` → the lowered-cap case must red
- count a trailing partial line as consumed → the partial-line case must red
- skip the boundary overlap → the straddling-marker case must red
- report `consumed` as `size - offset` unconditionally → the partial-line and oversized-record cases must red

A positive control (constant output instead of the real scan) must red on both arms, proving the harness can fail.

### Native-arm contribution

Assert the helper was actually invoked and contributed — spawn count and the candidate framing — not merely that the final id set matches. Run the same mutation against the old JS-only case as a control, so a passing parity test cannot be mistaken for a working accelerator.

### Real-environment A/B

Drive a real isolated `qwen serve` with the built CLI over a large multi-line transcript and a single-giant-record transcript, cold and appended, both arms, fresh process each run. Record wall time and RSS.

### Acceptance criteria

1. 301 MiB cold scan **< 150 ms** and calling-process RSS growth **< 10 MB**, measured on the built arm.
2. Every parity row above passes on both arms, including `consumed`.
3. Every mutation witness kills its named case, with a byte-identical restore and a red positive control.
4. Fallback is proven by forcing helper failure (missing binary, non-zero exit, protocol abort, timeout) and observing the JS result unchanged.
5. All four vendored binaries carry the new source digest; the Windows metadata check passes; the helper lane is green.
6. No regression in the existing attribution test suites.

## Implementation & Measurements (2026-12-17, S2)

`scan-posted-comments` is implemented in `packages/core/vendor/session-scan/src/posted_comments.rs` and wired into both the one-shot CLI and the persistent worker (`scan-posted-comments` capability and op in `worker.rs`). It reads fixed 256 KiB chunks from `[offset, size)`, prefilters raw bytes with an x86_64 SSE2 pass (scalar fallback on other targets), joins chunk-boundary partial lines before marker detection, enforces `--max-line-bytes`, emits `header` / `line` / `done` frames, and counts complete lines only. The helper keeps streaming RSS low: max RSS 2.8 MB on the 301 MiB fixture.

`postedCommentIdsForTranscript` keeps its cache, offset and pairing logic; `scanTranscriptLines` now tries the helper first (persistent worker when enabled, otherwise one-shot spawn), feeds candidate lines to the same `onLine` callback, validates frame shape and `consumed` against the range, and falls back to the JS scan on any failure. Partial native emissions are rolled back via a snapshot restore so a mid-stream failure cannot double-apply lines. Per-binary retirement (`retireSessionScannerBinary`), sibling outcome sharing (`recordSessionScannerOutcome`) and the existing inactivity watchdog are reused.

### S2 test results

- Rust: `cargo test --release --frozen` — **167 passed** (including 8 new `posted_comments` unit tests plus a worker-op parity test).
- TypeScript CLI: `posted-comment-attribution.test.ts` + `posted-comment-attribution-rust.test.ts` — **201 passed** (185 existing + 16 new dual-track tests covering the parity matrix, failure fallbacks, worker path, native-spawn evidence, and no-stdout exit 2/126/127, consecutive empty SIGKILL, and persistent-worker exit 2 retirement).
- Committed-vs-rebuilt helper parity script passes locally on the rebuilt `x64-linux` binary (`verify-session-scan-helper-parity.cjs`, including the new `scan-posted-comments` battery).
- Windows `not(unix)` check passes (`cargo check --target x86_64-pc-windows-msvc`).

### S2 measurements

Same synthetic fixture shape as the baseline (74 MiB = 322,790 lines / 807 pairs; 301 MiB = 1,311,586 lines / 3,279 pairs), fresh process per run, build arm, ambient `QWEN*` and `NODE_OPTIONS` scrubbed. The shared host carried a load average of roughly 20–40 during this run, so occasional runs showed large scheduler outliers; the table lists two consecutive representative runs per cell.

| Arm                                   | Fixture | Cold scan (run 1 / run 2) | RSS growth     | Append scan  | ids (cold → appended) |
| ------------------------------------- | ------- | ------------------------- | -------------- | ------------ | --------------------- |
| built (native fast path)              | 74 MiB  | 55.3 / 58.9 ms            | 8.8 / 8.2 MB   | 3.6 / 3.8 ms | 807 → 808             |
| built (native fast path)              | 301 MiB | 164.7 / 167.5 ms          | 31.9 / 36.1 MB | 4.3 / 4.4 ms | 3,279 → 3,280         |
| built (`QWEN_SESSION_SCAN_DISABLE=1`) | 74 MiB  | 337.6 / 347.2 ms          | 56.6 / 56.3 MB | 0.8 / 0.8 ms | 807 → 808             |
| built (`QWEN_SESSION_SCAN_DISABLE=1`) | 301 MiB | 1241.1 / 1313.8 ms        | 57.6 / 57.7 MB | 1.3 / 1.2 ms | 3,279 → 3,280         |

Helper-only wall time on the same host: 301 MiB 140–150 ms, 74 MiB about 30 ms. Every cell is non-vacuous: `idCount` matches the fixture's pair count and each append grows the set by exactly one.

Acceptance status against the plan:

1. **301 MiB cold < 150 ms / RSS growth < 10 MB — not met on this host.** Native cold scan is 164.7–167.5 ms (about 7.5x faster than the JS arm), with the helper alone at 140–150 ms; the remaining gap is the JS authority parsing/extracting 6,558 candidate lines. Calling-process RSS growth is 31.9–36.1 MB, caused by V8 heap expansion while parsing those candidate lines (the helper's own max RSS is 2.8 MB); reducing it would require changing the JS authority or skipping candidate lines, both out of scope.
2. Parity rows: covered by the new Rust unit tests, TS dual-track suite and helper parity battery, including `consumed`.
3. Mutation witnesses: not run as a separate mutation driver in S2; each pinned edge has a direct test, but no kill/restore mutation sweep was executed.
4. Fallback: proven for missing helper, non-zero exit, protocol abort, invalid `consumed`, timeout, no-stdout `exit 2/126/127` immediate retirement, consecutive empty `SIGKILL` retirement, and persistent worker `exitCode === 2` retirement.
5. Binaries: all four vendored targets (`x64-linux`, `riscv64-linux`, `arm64-linux`, `arm64-darwin`) embed the merged source digest `e35ca41051c7c9dc9268829ea74cc7446b1919f540b70229f70b87031f60e9be` (`arm64-linux` and `arm64-darwin` backfilled from `Verify Session Scan helper` run `49996193326`). There is no vendored `win32` session-scan binary target; the Windows check is compile-only.
6. Existing attribution suites: no regression; the two existing tests that spy on `fs.createReadStream` explicitly force the JS arm with `QWEN_SESSION_SCAN_DISABLE=1`, and the dual-track parity suite asserts `fs.createReadStream` is not called on the native arm.
7. Real high-tool-density workload caveat (measured on a real 145.7 MiB coding transcript, 8 posted IDs): when 57.5% of file bytes themselves carry `functionCall`/`functionResponse` (10,783 candidate frames / 83.9 MiB JSON-escaped stdout), warm interleaved median is 901.1 ms native vs 711.3 ms JS (exact ID parity) because D1/Non-Goals intentionally keep `indexShellCalls` / `commands.delete(id)` authoritative in JS; the speedup concentrates on telemetry/prose-heavy transcripts where candidate density is low.

## Open Questions

- Subcommand name: `scan-posted-comments` versus a more general `scan-lines --markers` surface. A general surface would invite a second consumer with different markers and re-open the drift risk D2 closes; the narrow name is preferred unless a second consumer appears.
- Whether the helper should emit candidate lines as raw text or as byte offsets into the file, letting TS read them itself. Raw text is simpler and keeps one read path; offsets would avoid duplicating large lines on stdout but add a second read and a consistency window.
