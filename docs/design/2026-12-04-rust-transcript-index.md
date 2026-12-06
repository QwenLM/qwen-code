# Multi-Threaded Rust Transcript Pruner & Async Prefix Hashing for `SessionTranscriptReader.buildIndex`

[English](2026-12-04-rust-transcript-index.md) | [简体中文](2026-12-04-rust-transcript-index.zh-CN.md)

- **Status:** In Implementation
- **Date:** 2026-12-04
- **Related Prior Art:** PR #19011 (`docs/design/2026-12-03-rust-session-scanner.md`)

---

## 1. Problem & Measured Baseline

After PR #19011 eliminated session-directory listing latency, local production daemon logs (`~/.qwen/debug/daemon/daemon.log`) show that the next four slowest HTTP routes all spend their wall time in `SessionTranscriptReader.buildIndex` (`packages/core/src/services/session-transcript-reader.ts`):

- `GET /session/:id/turn-index`: P50 `2,623 ms`, P95 `7,685 ms`, max `10,128 ms`
- `GET /workspace/:ws/session/:id/turns/:promptId/hooks`: P50 `1,157–4,814 ms`, max `9,817 ms`
- `GET /session/:id/transcript`: P50 `2,643 ms`, P95 `7,754 ms`
- `POST /session/:id/load`: P50 `1,217 ms`, P95 `4,514 ms`

Profiling real local transcripts (9,207 `.jsonl` files / 12.8 GB; 328 files > 5 MB; largest 447.6 MB) on a **217.79 MB** (52,210 lines) transcript reveals why:

1. **89.4% (`194.66 MB` / `217.79 MB`) of file bytes reside in three heavy payload fields mostly discarded by `buildIndex` after full `JSON.parse()`:**
   - `systemPayload`: `117.79 MB` (`54.1%`) — `attribution_snapshot` (`71.54 MB`, where `buildIndex` only checks `'snapshot' in systemPayload`), `ui_telemetry` (`33.41 MB`, where `buildIndex` only checks `uiEvent['event.name']`, `uiEvent['prompt_id']`, or full `hook_lifecycle`/`kind: "hook"`), `file_history_snapshot` (`12.19 MB`, where `buildIndex` only reads `snapshots[*].promptId`), and other subtypes (`0.65 MB`).
   - `toolCallResult`: `56.11 MB` (`25.8%`) — never inspected by `buildIndex`.
   - `message`: `20.76 MB` (`9.5%`) — `functionResponse.response` (`8.00 MB`), `functionCall.args` (`4.96 MB`), assistant text (`0.98 MB`), and remaining message parts/structure (`6.82 MB`), whereas `buildIndex` only inspects `functionCall.{id,name}`, `functionResponse.{id,name}`, `thought`, and whether non-thought assistant text is non-whitespace.
2. **Stage breakdown on a 209.1 MB transcript (`buildIndex` total: `2,623.4 ms`, max event-loop lag `155.0 ms`):**
   - Pure sequential read: `51.2 ms` (`2.0%`)
   - Single-stream OpenSSL SHA-256 on the main thread: `643.5 ms` (`24.5%`)
   - V8 line decode + full `JSON.parse`: `1,016.7 ms` (`38.8%`)
   - JS index assembly, validation, and GC overhead: `~912 ms` (`34.7%`)

---

## 2. Design Goals & Non-Goals

### Goals

- **Zero business-rule duplication in Rust:** Keep 100% of transcript validation (`SessionExecutionEngineAccumulator`, `validateTranscriptRecord`), index entry derivation (`newIndexEntry`, `navigationKindForRecord`, `userPromptTimestamp`, `getSessionTurnRecordHint`, `projectBranchPointRecord`), branch walking, and telemetry deletion tracking in TypeScript as the single source of truth.
- **Reuse the existing `qwen-session-scan` binary:** Add a `prune-transcript` subcommand to `packages/core/vendor/session-scan/src/qwen-session-scan.rs` — zero new binaries, zero new `postinstall` or release-tarball entries.
- **Bounded memory & multi-threaded parallel `pread`:** Partition `[startOffset, endOffset)` across worker threads using newline-aligned `pread` (`FileExt::read_at` on Unix, sequential fallback on Windows) with `64 KiB` aligned read buffers and `128 KiB` flush batches per worker instead of loading the entire transcript into RAM.
- **100% literal `prefixSha256` compatibility without blocking the critical path:** Compute `prefixSha256` on a background Node `Worker` thread concurrently with Rust pruning (with strict pre/post-read `fstat` snapshot verification that fails closed on any concurrent change), letting `buildIndex` return immediately while the two async consumers (`buildIndex(base)` incremental extend and `resolvePromptTimeCold` sidecar persistence) `await` the settled digest.
- **Strict fail-closed behavior & kill-switch:** Any malformed JSON, multi-JSON line, duplicate top-level key, escaped key name, non-object root, or unrecognized structure is passed through verbatim to TypeScript; any helper error or missing binary transparently falls back to the JS `forEachLineInSnapshot` path; `QWEN_DISABLE_RUST_TRANSCRIPT_INDEX=1` (or `QWEN_DISABLE_RUST_SESSION_SCAN=1`) forces the pure JS path.

### Non-Goals

- Replacing SHA-256 with a non-SHA-256 hash in `.prompt-time.json` sidecars or incremental prefix verification.
- Moving branch resolution, replay projection, or managed-session projection into Rust.
- Accelerating small transcripts below `2 MiB` (kept in-process in JS to avoid subprocess spawn overhead).

---

## 3. Architecture

### 3.1 Rust Subcommand: `qwen-session-scan prune-transcript`

Invocation:

```text
qwen-session-scan prune-transcript <file_path> \
  --start-offset <u64> \
  --end-offset <u64> \
  --max-line-bytes <usize> \
  [--threads <N>]
```

Safety & framing guarantees:

1. **Safe open:** Uses `open_regular_nofollow` (`O_NONBLOCK | O_NOFOLLOW` + `fstat` regular-file check) so symlinks and planted FIFOs never hang or escape.
2. **Exact snapshot bounds:** Clamps reads strictly to `[start_offset, min(end_offset, file_len))`. Never reads bytes past `end_offset` even if the file is actively appended.
3. **Exact `forEachLineInSnapshot` framing:**
   - Computes `segment.offset` (absolute file byte offset) and `segment.length` (byte length **excluding** trailing `\n` and optional preceding `\r`, matching `forEachLineInSnapshot` byte-for-byte).
   - Enforces `max_line_bytes` on the pre-`\n` raw line length (including `\r`): if exceeded, exits with code `3` and emits `{"code":"line_too_large","measuredBytes":N}` on `stderr`, which TypeScript maps directly to `SessionTranscriptPageTooLargeError`.
   - Emits a single-line JSON header first: `{"version":1,"bytesRead":N,"endsWithNewline":true|false}\n`, followed by `<offset>\t<length>\t<pruned_or_verbatim_json>\n` for each non-empty trimmed physical line.
4. **Parallel `pread` partitioning (Unix):**
   - For ranges ≥ `1 MiB` and `threads > 1` (ranges `< 1 MiB` or `threads == 1` use a single sequential streaming pass), divides `[start_offset, actual_end)` into `threads.clamp(2, 8)` partitions (where `threads` defaults to `available_parallelism` clamped to `[2, 16]`, or `--threads` clamped to `[1, 32]`), nudging each split point forward to the next `\n` via small `read_at` probes.
   - Each worker reads its partition in `64 KiB` slices aligned to the global `start_offset + k * 64 KiB` grid via `read_at` (matching JS `READ_CHUNK_SIZE` so cross-chunk `max_line_bytes` rejections report identical `pageBytes` regardless of partition boundaries) and streams `128 KiB` batches into a bounded per-partition `sync_channel` (`bound = 4`); the main thread drains channels in strict original partition order straight to `stdout` so record order and `sequence` indices stay deterministic while peak RSS is independent of total file size (`O(workers × 5 × max(128 KiB, line_size))` accounting for 4 queued channel batches + 1 active build buffer per worker — observed ~9.3 MiB on 48 MiB mixed transcripts, and flat at ~45.8 MiB across 64→128 MiB of 1 MiB user lines). Note: on synthetic user-prose-only transcripts where nothing can be pruned, IPC + parse overhead makes the Rust path ~1.5x slower than pure JS (can be disabled via `QWEN_DISABLE_RUST_TRANSCRIPT_INDEX=1`), whereas mixed real production transcripts with tool outputs and telemetry see 1.8x–2.9x speedup.

### 3.2 Lossless Field Pruning Contract

Only lines that parse cleanly as a single top-level JSON object with **unique, unescaped top-level keys**, **unescaped `type`/`subtype` values**, and **no trailing non-whitespace bytes** are pruned; all other lines are emitted **verbatim**:

| Field / Scope                                                                                                                                                                                                                        | Pruning Rule                                                                                                                                                                                                                                                                                                                                               | Preserved Consumers                                                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Top-level `toolCallResult`, `backgroundTurn`, `gitBranch`, `model`, `cwd`, `version`                                                                                                                                                 | Omit                                                                                                                                                                                                                                                                                                                                                       | Never read by `buildIndex` (`cwd` on first record is read from disk by `resolvePromptTimeCold` via `readAggregatedRecords`)              |
| All other top-level keys (`uuid`, `parentUuid`, `sessionId`, `timestamp`, `type`, `subtype`, `isSidechain`, `forkedFrom`, `agentId`, `provenance`, `daemonPromptId`, `promptId`, `usageMetadata`, `deletedTelemetry*`, unknown keys) | Keep verbatim (`provenance` MUST be kept for `userPromptTimestamp`)                                                                                                                                                                                                                                                                                        | `validateTranscriptRecord`, `userPromptTimestamp`, `getSessionTurnRecordHint`, `readDeletedTelemetryIds`, `isResumeTokenCountsCandidate` |
| `systemPayload` (`subtype == "attribution_snapshot"`)                                                                                                                                                                                | If object: emit `{"snapshot":true}` when top-level `"snapshot"` exists, else `{}`                                                                                                                                                                                                                                                                          | `isAttributionSnapshotCandidate`                                                                                                         |
| `systemPayload` (`subtype == "ui_telemetry"`)                                                                                                                                                                                        | If `uiEvent` is an object: if `uiEvent["event.name"] == "hook_lifecycle"`, `uiEvent["kind"] == "hook"`, or either value contains `\`, keep verbatim; otherwise emit `{"uiEvent":{"event.name":...,"prompt_id":...}}` (only keys present)                                                                                                                   | `isRestoreUiTelemetryCandidate`, `isLifecycleUiTelemetryEvent`, `parseHookLifecycle`, `readTelemetryPromptId`                            |
| `systemPayload` (`subtype == "file_history_snapshot"`)                                                                                                                                                                               | If object with `snapshots` array: emit `{"snapshots":[{"promptId":...},...]}` (preserving non-object/missing elements safely or falling back verbatim)                                                                                                                                                                                                     | `readFileHistorySnapshotPayload`, `getRecordPromptIds`                                                                                   |
| `systemPayload` (`subtype == "memory_catalog_snapshot"` / `"permission_context_snapshot"`)                                                                                                                                           | Omit                                                                                                                                                                                                                                                                                                                                                       | Never read by `buildIndex`                                                                                                               |
| `systemPayload` (`subtype == "chat_compression"`)                                                                                                                                                                                    | If object: rewrite truthy `compressedHistory` values (arrays/objects/non-zero numbers/non-empty strings/`true`) to `true` and preserve falsy values (`false`/`null`/`0`/`""`) verbatim; map any present `info` key (including `null`/`false`) to `true` (preserving `payload?.info !== undefined`)                                                         | `isApiHistoryCompressionCandidate`, `isResumeTokenCountsCandidate`                                                                       |
| `systemPayload` (all other / unknown subtypes: `session_execution_engine`, `session_source`, `turn_result`, `goal_state`, `branch_checkpoint`, `cron`, `notification`, etc.)                                                         | Keep verbatim                                                                                                                                                                                                                                                                                                                                              | Exact fidelity without duplicating parsers                                                                                               |
| `message.parts` (`type == "assistant"` or `"tool_result"`)                                                                                                                                                                           | Keep `functionCall.{id,name}`, `functionResponse.{id,name}`, `thought`; for `assistant`, collapse `text` to `"x"` only when raw JSON string length `> 256` bytes and it contains a literal visible ASCII byte (`0x21..=0x7e` outside escapes, so short/whitespace-only/pure-CJK strings stay verbatim); omit `args`, `response`, and non-user `inlineData` | `projectBranchPointParts`, `isAssistantPreviewCandidate`, `validateTranscriptRecord`                                                     |
| `message.parts` (`type == "user"`)                                                                                                                                                                                                   | Keep `text` and `thought` verbatim, keep `functionCall.{id,name}` and `functionResponse.{id,name}`, collapse string `inlineData.data` longer than `64` bytes to `""` (keeping shorter values verbatim) while preserving `inlineData.mimeType`                                                                                                              | `navigationKindForRecord`, `projectUserTranscriptForDisplay`, `isUserPromptRecord`                                                       |

### 3.3 TypeScript Dual-Track Integration & Background SHA-256

1. **Threshold & override (`packages/core/src/services/session-scanner.ts`):**
   - `RUST_TRANSCRIPT_PRUNE_DEFAULT_MIN_BYTES = 2 * 1024 * 1024` (`2 MiB`).
   - Overridable via `QWEN_TRANSCRIPT_INDEX_MIN_BYTES` (for tests); disabled via `QWEN_DISABLE_RUST_TRANSCRIPT_INDEX=1` or `QWEN_DISABLE_RUST_SESSION_SCAN=1`.
   - `forEachPrunedTranscriptLine(filePath, options, onLine)` streams `stdout` line-by-line (never buffering the entire stdout string in `execFile`'s `maxBuffer`), uses a 30 s idle-progress watchdog (reset on every `stdout` chunk) plus a byte-rate-aware ceiling (`2 s/MiB`, up to 15 min) so large files on slow/network filesystems do not prematurely time out and rescan, and honors `AbortSignal` by terminating the child process immediately.
2. **Background async `prefixSha256` (`packages/core/src/services/session-transcript-prefix-hash.ts` & `session-transcript-reader.ts`):**
   - On full builds (`usedBase === undefined`) taking the Rust fast track, launch an `.unref()`'d Node `Worker` (`eval: true`) hashing `file[0..snapshotSize)` with OpenSSL `crypto.createHash('sha256')` on an OS worker thread concurrently with Rust pruning (sub-512 KiB test overrides hash synchronously to avoid worker startup overhead).
   - Both before reading byte 0 and after reading `[0, snapshotSize)`, the worker runs `fstatSync(fd)` and strictly verifies `(dev, ino)` match `fileIdentity`, `size === snapshotSize`, and `new Date(mtimeMs).toISOString() === lastUpdated` (`allowAppend = false`). Because Rust pruning and prefix hashing are two independent reads, any concurrent size growth or `mtime` change could hide an equal-length in-place rewrite plus append; failing closed (`''`) gives up incremental reuse for that racy snapshot and forces a clean full rebuild on the next read rather than risking a poisoned prefix digest.
   - On incremental extends (`usedBase !== undefined`) taking the Rust fast track, `prefixHash` already holds `0..scanStartOffset`; the delta `[scanStartOffset, snapshotSize)` is hashed asynchronously via `fs.createReadStream` with `CooperativeReadScheduler` and the same strict pre/post snapshot verification (`allowAppend = false`) in parallel with Rust pruning.
   - `IncrementalIndexState` reserves a fixed 64-char `prefixSha256` size in `estimateIncrementalIndexStateBytes` and stores `prefixSha256Promise?: Promise<string>`.
   - Both consumers (`buildIndex` incremental base verification and `resolvePromptTimeCold` sidecar persistence) call `await resolveIncrementalPrefixSha256(state, signal)` (abortable via `signal`), guaranteeing exact literal SHA-256 parity with zero blocking on `turn-index`, `hooks`, `transcript`, and `load`!

---

## 4. Verification & Acceptance Criteria

1. **Exact JS vs. Rust Parity:** On synthetic fixtures covering every pruned subtype, malformed JSON, multi-JSON lines, duplicate keys, escaped keys, CRLF/LF endings, `user` with `provenance` / `inlineData` / `<qwen:user-prompt-submit-context>`, `assistant` with `thought` / `functionCall`, `tool_result`, incremental extend (`startOffset > 0`), and `max_line_bytes` overflow (`SessionTranscriptPageTooLargeError`), `TranscriptIndex` produced by the Rust fast track must deeply equal the pure JS track (`QWEN_DISABLE_RUST_TRANSCRIPT_INDEX=1`).
2. **Reproducible Large-Transcript Parity & Speedup:** Run `node scripts/bench-transcript-index.mjs --size-mb 64` (or `--file <local.jsonl> --cwd <ws>`) to reproduce dual-arm Rust vs `QWEN_DISABLE_RUST_TRANSCRIPT_INDEX=1` wall-time speedup, event-loop lag, and 100% deep parity on `readTurnIndexPage`, `readPage`, and `getLastUserPromptAt`.
3. **Security & Lifecycle:** Symlink and planted-FIFO transcripts fail safely without blocking; background SHA-256 worker fails closed to `''` on concurrent file rewrite and does not keep Node alive (`unref()`).
4. **CI Drift Gate:** Extend `.github/workflows/verify-session-scan-helper.yml` to exercise `prune-transcript` parity alongside `scan-catalog` on `x64-linux`, `arm64-linux`, `riscv64-linux` (cross-compiled static musl tested via `qemu-riscv64`), and `arm64-darwin`, updating `.github/workflows/.size-baseline` accordingly.
