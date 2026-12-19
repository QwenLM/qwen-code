# Multi-Threaded Rust Transcript Pruner, Single-Pass Prefix Hashing & Parallel Verification for `SessionTranscriptReader.buildIndex`

[English](2026-12-04-rust-transcript-index.md) | [简体中文](2026-12-04-rust-transcript-index.zh-CN.md)

- **Status:** Implemented (PR #19163 at `319ffbc7b81`, PR #19325 at `e7cb384c8603`, plus #19341 JS fallback guard and no-follow hardening)
- **Date:** 2026-12-04 (updated 2026-12-07 for single-pass hashing & parallel incremental prefix verification, #19311)
- **Related Prior Art:** PR #19011 (`docs/design/2026-12-03-rust-session-scanner.md`), PR #19163, PR #19325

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
- **Bounded memory & single-pass multi-threaded pipeline:** Read `[startOffset, endOffset)` once on the Rust track (eliminating the former duplicate Node `Worker` full-file read), fanning zero-copy `1 MiB` `Arc<Vec<u8>>` blocks across bounded channels to parallel JSON pruning + chunk-SHA-256 workers and a dedicated linear SHA-256 thread (accelerated via zero-dependency runtime-dispatched hardware SHA-256 — `x86_64` SHA-NI and `aarch64` ARMv8 Crypto `sha2` — with `x86_64` AVX2+BMI 8-block schedule and portable unrolled scalar fallbacks), keeping peak RSS bounded and independent of file size.
- **100% literal `prefixSha256` compatibility & accelerated incremental prefix verification:** Emit both the exact linear `prefixSha256` (with serializable 112-byte SHA-256 midstate for `O(|delta|)` continuation) and a `1 MiB` chunked SHA-256 Merkle root (`chunkRoot = SHA-256(H_0 || ... || H_{k-1} [|| H_tail] || le64(chunkSize) || le64(prefixSize))`, where `k = floor(prefixSize / chunkSize)` and the optional `H_tail` is the SHA-256 digest of the final `prefixSize mod chunkSize` bytes when non-zero). On incremental appends, `qwen-session-scan verify-prefix` verifies 100% of prefix bytes in parallel across cores (using hardware SHA-NI / ARMv8 Crypto where present, or `x86_64` AVX2 8-way multi-buffer SHA-256 and unrolled scalar elsewhere), cutting 250–450 MiB incremental verification from ~900–1,630 ms to ~115–165 ms while preserving full cryptographic truncation/in-place-rewrite invalidation safety.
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
  [--threads <N>] \
  [--emit-hash [--chunk-size <u64>] [--initial-linear-midstate <spec>] [--initial-tail-midstate <spec>]]

qwen-session-scan verify-prefix <file_path> \
  --prefix-size <u64> \
  [--chunk-size <u64>] \
  (--expected-chunk-root <64-hex> | --expected-sha256 <64-hex>) \
  [--require-trailing-newline] \
  [--threads <N>]
```

Midstate `<spec>` grammar & length invariants (identical to the values emitted in the `#hash` trailer): `<64-hex-state>:<total_len_decimal>:<tail_hex>`, where `<64-hex-state>` is the 8 big-endian `u32` SHA-256 chaining words as 64 lowercase hex digits, `<tail_hex>` is the unpadded remainder bytes with `tail_hex.len() == (total_len % 64) * 2`, and `prune-transcript` enforces `linear.total_len == --start-offset` and `tail.total_len == --start-offset % --chunk-size` (exiting non-zero on any violation).

Safety & framing guarantees:

1. **Safe open:** Uses `open_regular_nofollow` (`O_NONBLOCK | O_NOFOLLOW` + `fstat` regular-file check) so symlinks and planted FIFOs never hang or escape.
2. **Exact snapshot bounds:** Clamps reads strictly to `[start_offset, min(end_offset, file_len))`. Never reads bytes past `end_offset` even if the file is actively appended.
3. **Exact `forEachLineInSnapshot` framing:**
   - Computes `segment.offset` (absolute file byte offset) and `segment.length` (byte length **excluding** trailing `\n` and optional preceding `\r`, matching `forEachLineInSnapshot` byte-for-byte).
   - Enforces `max_line_bytes` on the pre-`\n` raw line length (including `\r`) aligned to the global `start_offset + k * 64 KiB` grid: if exceeded, exits with code `3` and emits `{"code":"line_too_large","measuredBytes":N}` on `stderr`, which TypeScript maps directly to `SessionTranscriptPageTooLargeError`.
   - Emits a single-line JSON header first: `{"version":1,"bytesRead":N,"endsWithNewline":true|false}\n`, followed by `<offset>\t<length>\t<pruned_or_verbatim_json>\n` for each non-empty trimmed physical line.
   - When `--emit-hash` is passed, emits a final `#hash\t{"version":1,"sha256":"...","linearMidstate":"...","chunkSize":...,"deltaFullChunkHashes":"...","tailMidstate":"..."[,"chunkRoot":"..."],"snapshotStable":true|false}\n` trailer computed over the exact same in-memory bytes read during pruning:
     - `sha256`: lowercase 64-hex linear SHA-256 digest of `[0, end_offset)` (or `[start_offset, end_offset)` if no `--initial-linear-midstate` was given).
     - `linearMidstate` / `tailMidstate`: `<64-hex-state>:<total_len_decimal>:<tail_hex>` midstate snapshots for the linear stream and the trailing partial chunk (`tail.total_len == end_offset % chunkSize`).
     - `deltaFullChunkHashes`: concatenated 64-hex digests (in file order) of **only the full `chunkSize` chunks completed during this scan pass** (callers extending a base append this list onto `base.fullChunkHashes` and recompute `chunkRoot`).
     - `chunkRoot`: lowercase 64-hex chunked root digest, emitted **only** on full passes (`start_offset == 0` with no initial midstates).
     - `snapshotStable`: boolean reporting whether the helper's pre-read and post-read `fstat(fd)` observed identical file length and `mtime` (failing closed to `false` if `mtime` is unavailable).
4. **Single-pass bounded pipeline (`--emit-hash` on Unix):**
   - For ranges ≥ `1 MiB`, `threads > 1`, and `chunk_size ∈ [64 KiB, 4 MiB]` (smaller ranges, `threads == 1`, or Windows use a single sequential streaming pass), a single sequential reader thread reads `chunk_size`-aligned (`1 MiB`) blocks once into `Arc<Vec<u8>>`, splits cross-block line boundaries on the exact `64 KiB` grid, and fans out zero-copy `Arc` references through bounded channels to a dedicated linear SHA-256 thread and `threads.clamp(2, 8)` parallel pruning + chunk-SHA-256 workers. The main thread streams worker outputs in strict block order to `stdout` and emits `#hash\t...` after all pruned lines are written.
   - Because pruning and hashing consume the identical `Arc<Vec<u8>>` bytes, there is zero duplicate full-file disk read and no cross-read TOCTOU window between pruned records and prefix digests.
   - Legacy `prune-transcript` invocations without `--emit-hash` preserve the exact original output format byte-for-byte.
5. **Parallel prefix verification (`verify-prefix`):**
   - Checks `meta.len() >= prefix_size` and (when `--require-trailing-newline` is set) `byte[prefix_size - 1] == '\n'` in `O(1)` before scanning.
   - With `--expected-chunk-root`, hashes every `1 MiB` chunk across `[0, prefix_size)` in parallel (using hardware SHA-NI / ARMv8 Crypto `sha2` where available, `x86_64` AVX2 8-way multi-buffer SHA-256 on non-SHA-NI `x86_64`, and portable unrolled scalar SHA-256 elsewhere), computes `SHA-256(H_0 || ... || H_{k-1} [|| H_tail] || le64(chunk_size) || le64(prefix_size))` (where `k = floor(prefix_size / chunk_size)` and `H_tail` is folded in only when `prefix_size % chunk_size != 0`), and compares in constant time. Any single-bit mutation or truncation fails closed (`matched: false`).
   - With `--expected-sha256`, verifies a legacy sha256-only base (such as a session that started `< 2 MiB` on JS and later grew past the threshold) using a single-pass parallel pipeline (one reader fanning `Arc<Vec<u8>>` blocks to a linear SHA-256 thread and parallel chunk workers on Unix) and returns its `linearMidstate` and `chunkState` so subsequent incremental updates upgrade onto the parallel chunked fast track.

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

### 3.3 TypeScript Dual-Track Integration, Single-Pass Hashing & Parallel Prefix Verification

1. **Threshold & override (`packages/core/src/services/session-scanner.ts`):**
   - `RUST_TRANSCRIPT_PRUNE_DEFAULT_MIN_BYTES = 2 * 1024 * 1024` (`2 MiB`).
   - Overridable via `QWEN_TRANSCRIPT_INDEX_MIN_BYTES` (for tests); disabled via `QWEN_DISABLE_RUST_TRANSCRIPT_INDEX=1` or `QWEN_DISABLE_RUST_SESSION_SCAN=1`.
   - `forEachPrunedTranscriptLine(filePath, options, onLine)` streams `stdout` line-by-line, parses and strictly validates the trailing `#hash\t{...}` frame when `emitHash: true`, enforces the 30 s idle-progress watchdog and byte-rate-aware ceiling (`2 s/MiB`, up to 15 min), and honors `AbortSignal`.
   - `verifyTranscriptPrefixWithRust(filePath, options)` invokes `qwen-session-scan verify-prefix` and returns `{ matched: boolean, ... }` (returning `undefined` on spawn/protocol error for transparent JS fallback, while `matched: false` fails closed immediately without re-reading).
2. **Single-pass `prefixSha256` + `O(|delta|)` midstate continuation (`packages/core/src/services/session-transcript-prefix-hash.ts` & `session-transcript-reader.ts`):**
   - On full builds (`usedBase === undefined`) taking the Rust fast track, `tryRunRustTranscriptIndexPass` invokes `prune-transcript --emit-hash` and synchronously receives the exact linear `prefixSha256`, `linearMidstate`, and `1 MiB` `chunkState` in the same pass — zero background Node `Worker` threads and zero duplicate file reads.
   - On incremental extends (`usedBase !== undefined`), `verifyIncrementalBasePrefix` verifies `[0, baseSize)` via Rust `verify-prefix --expected-chunk-root` (or upgrades a sha256-only base via `--expected-sha256`, falling back transparently to JS `verifyPrefixSha256` when Rust is disabled or unavailable).
   - Once the prefix is verified:
     - Small appends (`< 2 MiB`, parsed on the JS track) advance `linearMidstate` and `chunkState` in memory via `TranscriptDeltaHasher` (`Sha256Incremental` + `PrefixChunkAccumulator`) in `O(|delta|)` (`< 0.1 ms` for typical sub-KiB appends), preserving both exact linear `prefixSha256` and `chunkRoot` for subsequent appends and `.prompt-time.json` sidecar writes. If a `>= 2 MiB` delta falls back from the Rust pass onto JS and is large enough relative to the base (`delta * 16 >= base`), `buildIndex` guards against pure-JS main-thread double hashing by re-verifying the base with native OpenSSL `verifyPrefixSha256` and continuing on native `crypto.Hash` (dropping `linearMidstate`/`chunkState` for that degraded generation so the next read re-upgrades cleanly via Rust, or resetting to a full native scan if the base moved meanwhile); when the base dominates (`base > 16 * delta`), keeping `O(|delta|)` midstate avoids an `O(base)` re-read. All JS fallback hash and content readers (`forEachLineInSnapshot`, `withAggregatedRecordReadContext`, `verifyByteIsNewline`, `verifyPrefixSha256`, `updateHashFromRange`) open via `openNoFollow({ nonBlocking: true })` + `fstat().isFile()` to match the native helper's symlink/FIFO refusal posture.
     - Large appends (`>= 2 MiB`, parsed on the Rust track) pass `--initial-linear-midstate` and `--initial-tail-midstate` into `prune-transcript --emit-hash` to extend both hashes in a single pass.
   - **Concurrent rewrite/append safety guarantee (two-layer fail-closed contract):**
     1. _Same-bytes single-pass + strict pre/post snapshot check (`allowAppend = false` on digest admission):_ Because pruning and hashing consume the exact same `Arc<Vec<u8>>` read buffers, there is no cross-read window between index construction and digest computation. To prevent a mid-read torn snapshot (e.g., an equal-length in-place rewrite plus append landing while blocks are being read) from seeding `IncrementalIndexState` or `.prompt-time.json`, the helper compares pre-read and post-read `fstat(fd)` (`len`, `mtime`) and sets `snapshotStable`, and `tryRunRustTranscriptIndexPass` additionally runs `hasSnapshotSignature(filePath, fileIdentity, snapshotSize, lastUpdated)` (`allowAppend = false`) after streaming finishes. If either check detects any concurrent growth, rewrite, truncation, or inode replacement, the pass fails closed with `prefixSha256 = ''` (and omits `linearMidstate` / `chunkState`) without re-reading the file in JS, preventing `.prompt-time.json` from persisting a torn digest and forcing a clean full rebuild on the next read.
     2. _Cache admission + post-stat rewrite safety:_ Before admitting the built index into `indexCache`, `getCachedIndex` runs `verifiedSnapshotSize(..., allowAppend = true)`, rejecting any in-place rewrite, truncation, or inode replacement without append (`SessionTranscriptSnapshotUnavailableError`) so neither cache nor sidecar is written. If an equal-length rewrite plus append lands _after_ the post-scan snapshot check succeeded (meaning the single-pass read had already completed cleanly over the untorn prior bytes `[A, B]`), the cached entry and its `prefixSha256` accurately describe those real prior bytes `[A, B]` (never un-written torn bytes), and the next incremental read fails `verifyIncrementalBasePrefix` against the rewritten disk bytes and cleanly rebuilds.
   - `IncrementalIndexState` accounts for `linearMidstate` and `chunkState` (~14.7 KiB for a 448 MiB file, including `fullChunkHashes`, `tailMidstate.state`, `tailMidstate.tail`, and `chunkRoot`) in `estimateIncrementalIndexStateBytes` and stores the settled `prefixSha256` directly, eliminating `prefixSha256Promise` and all background-worker lifecycle management.

---

## 4. Verification & Acceptance Criteria

1. **Exact JS vs. Rust Parity:** On synthetic fixtures covering every pruned subtype, malformed JSON, multi-JSON lines, duplicate keys, escaped keys, CRLF/LF endings, `user` with `provenance` / `inlineData` / `<qwen:user-prompt-submit-context>`, `assistant` with `thought` / `functionCall`, `tool_result`, incremental extend (`startOffset > 0`, both small JS-parsed and large Rust-parsed deltas), and `max_line_bytes` overflow (`SessionTranscriptPageTooLargeError`), `TranscriptIndex` and `.prompt-time.json` `prefixSha256` produced by the Rust fast track must deeply equal the pure JS track (`QWEN_DISABLE_RUST_TRANSCRIPT_INDEX=1`).
2. **Reproducible Large-Transcript Parity & Speedup:** Run `node scripts/bench-transcript-index.mjs --size-mb 64` (or `--file <local.jsonl> --cwd <ws>`) to reproduce dual-arm Rust vs `QWEN_DISABLE_RUST_TRANSCRIPT_INDEX=1` full-build and incremental-extend latency, event-loop lag, and 100% deep parity on `readTurnIndexPage`, `readPage`, and `getLastUserPromptAt`.
3. **Security & Lifecycle:** Symlink and planted-FIFO transcripts fail safely without blocking on both `prune-transcript` and `verify-prefix`; single-bit in-place prefix rewrites, truncations, and non-newline prefix boundaries fail closed immediately and trigger a clean full rebuild; no background `Worker` thread is spawned on the Rust track.
4. **CI Drift Gate:** Extend `.github/workflows/verify-session-scan-helper.yml` to exercise `prune-transcript` (including `--emit-hash`) and `verify-prefix` parity alongside `scan-catalog` on `x64-linux`, `arm64-linux`, `riscv64-linux` (cross-compiled static musl tested via `qemu-riscv64`), and `arm64-darwin`, updating `.github/workflows/.size-baseline` accordingly.
