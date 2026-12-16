# Rust Dual-Track Last-User-Prompt-Time Scanner (`scan-prompt-time`)

[English](2026-12-09-rust-prompt-time-scanner.md) | [简体中文](2026-12-09-rust-prompt-time-scanner.zh-CN.md)

**Status:** Implemented (Issue #19605)
**Date:** 2026-12-09
**Tracking Issue:** QwenLM/qwen-code#19605

## Problem Statement

Session listing routes sorted or enriched by last user prompt time (`GET /workspace/:ws/sessions?sortBy=lastUserPromptAt`, `GET /standalone/sessions`, and `POST /sessions/catalog`) delegate through `enrichPromptTimes` in `packages/cli/src/serve/server/session-list.ts` to `SessionService.getLastUserPromptAt` and `SessionTranscriptReader.getLastUserPromptAt`.

When a session lacks a `.prompt-time.json` sidecar or its sidecar is invalidated (for example by a rewind, Bloom saturation, non-linear append, or cold restart), `SessionTranscriptReader.scanLastUserPromptAt` performs a pure-JavaScript full-file scan that runs `JSON.parse` on every JSONL record and updates a full-file SHA-256 digest on the Node.js main thread. When a warm sidecar is linearly extended (`tryTailExtendPromptTime`), `verifyPrefixSha256` also hashes the entire `[0, sidecar.snapshotSize)` prefix synchronously on the main thread.

On real workspace transcripts (Linux x86_64, no SHA-NI), pure-JS scanning of a 239.0 MiB transcript consumes **3,541.6 ms** wall time with **3,266.6 ms** (92.2% ELU) on the main thread, and a 20-session cold batch (438.6 MiB total) consumes **5,622.8 ms** wall time with **5,227.2 ms** (93.0% ELU) on the main thread.

## Goals

- Add a native Rust dual-track fast path for cold last-user-prompt-time scanning (`scan-prompt-time` subcommand in `qwen-session-scan`) supporting both single-file and batched inputs.
- Keep the existing JavaScript implementation in `SessionTranscriptReader` as the authoritative fallback on any unsupported, malformed, non-regular, or degraded path.
- Offload large prefix SHA-256 verification during linear `sidecar_tail` extension (`tryTailExtendPromptTime`) to the existing `verify-prefix` native helper plus `Sha256Incremental.fromMidstate`.
- Batch cold sessions inside `enrichPromptTimes` into a single native helper invocation via `AsyncLocalStorage`, skipping sessions already served by warm memory caches, warm transcript indexes, exact sidecars, or `sidecar_tail`-eligible sidecars.
- Guarantee byte-for-byte parity with JS across `lastUserPromptAt`, `leafUuid`, `anchorLeafUuid`, `firstRecordOwner`, `prefixSha256`, `prefixUuidBloom` (`bits`, `hashes`, `count`), and budget errors (`SessionTranscriptPageTooLargeError`, `SessionTranscriptTooLargeError`, `EmptySessionTranscriptError`, `SessionTranscriptSnapshotUnavailableError`).

## Scope Boundaries

- **In scope:** `qwen-session-scan` `scan-prompt-time` subcommand, `packages/core/src/services/session-prompt-time-scanner.ts`, integration into `SessionTranscriptReader`, `SessionService`, and `packages/cli/src/serve/server/session-list.ts`, cross-platform `verify-session-scan-helper.yml` checks, and dual-track parity tests.
- **Out of scope:** Changing session-list caching/ETag strategy (#19594), changing session recency definitions (#19534), changing the `.prompt-time.json` on-disk schema, or shipping a separate native binary.

## Proposed Solution

### 1. Rust Helper Subcommand (`scan-prompt-time`)

Added to `packages/core/vendor/session-scan/src/qwen-session-scan.rs` (zero new crates, zero new binaries):

```text
qwen-session-scan scan-prompt-time - [--threads N] [--max-line-bytes N] [--max-index-bytes N]
```

- `--max-index-bytes` defaults to `512 * 1024 * 1024` (512 MiB) and is rejected with exit code `2` if passed to any other subcommand.
- Reads NDJSON target requests from `stdin`:
  `{"key":"...","path":"...","expectedSessionId":"...","expectedSize":123,"expectedDev":1,"expectedIno":2}`
- Streams NDJSON frames to `stdout`, flushing after each file:
  - Header: `{"version":1,"type":"header"}`
  - Result statuses:
    - `ok`: `lastUserPromptAt` (`string | null`), `leafUuid`, optional `anchorLeafUuid`, `firstRecordOwner` (`{ sessionId, cwd? }`), `prefixSha256` (64-char lowercase hex), optional `prefixUuidBloom` (`{ bits, hashes: 7, count }`), `estimatedBytes`.
    - `managed`: `leafUuid`, `firstRecordOwner`, `estimatedBytes` (signals TS to run `readManagedPromptTime`).
    - `empty` / `session_mismatch`: `estimatedBytes`.
    - `line_too_large`: `measuredBytes`, `estimatedBytes`.
    - `index_too_large`: `measuredBytes`.
    - `changed` / `fallback`: fails closed to authoritative JS.
  - Trailer: `{"type":"done"}`

#### Semantic Fidelity Rules

- **Safe file open:** `open_regular_nofollow` refuses symlinks, FIFOs, sockets, and directories without blocking. Before reading, checks `len >= expectedSize` (matching JS `allowAppend = true`) and Unix `dev`/`ino`; after reading `[0, expectedSize)`, verifies `after_len >= expectedSize` and same `FileStamp` when size is unchanged.
- **Strict JSON fail-closed parsing:** Uses `p_parse_object_members_with_stack` (strict RFC 8259, rejects trailing tokens such as glued `}{`, duplicate top-level keys, escaped top-level keys, control chars, nesting depth > 256). Invalid UTF-8, lone surrogates, empty-string `parentUuid`, or any non-strict timestamp on a candidate user prompt immediately return `status: "fallback"`.
- **User prompt filtering:** Mirrors `parsePromptScanEnvelope` + `userPromptTimestamp` exactly:
  - `type === "user"`, `forkedFrom` key absent, `agentId` key absent, `isSidechain !== true`, `provenance` absent or `"real_user"`, `subtype` absent/non-string or in `USER_PROMPT_ALLOWED_SUBTYPES` (`mid_turn_user_message`, `realtime_message`, `agent_mention`).
  - Strict ISO-8601 timestamps within `1970-01-01T00:00:00.000Z..=9999-12-31T23:59:59.999Z` are canonicalized to UTC `YYYY-MM-DDTHH:MM:SS.sssZ`; non-strict timestamps fall back to JS (`Zod` + `Date.parse`).
- **Graph, leaf, and Bloom parity:**
  - First-wins node insertion by `uuid` with `leafUuid` updated on every conversation record.
  - Exact byte estimation matching `INDEX_ENTRY_BASE_BYTES + INDEX_CONTAINER_BASE_BYTES * 2 + filePath.length * 2` base plus `432 + uuid.length * 4 + parentUuid.length * 2 + lastUserPromptAt.length * 2` per unique node.
  - `resolveSidecarLeaf` walks back across trailing `custom_title` / `session_source` re-anchors.
  - `build_prompt_uuid_bloom` hashes UTF-16 code units (`encode_utf16()`) with FNV-1a + MurmurHash3 fmix32 (`0x811c9dc5`, `0x9e3779b1 | 1`, `k = 7`, `256..131_072` bytes, `maxItems = 120_000`) and standard RFC 4648 base64.

#### Parallelism & Memory Bounds

- **Single large file (`>= 4 MiB`, `threads > 1`, Unix):** Overlaps one dedicated linear SHA-256 thread (`256 KiB` `pread`) with `threads.clamp(2, 4)` newline-partitioned JSON parser workers aligned to the global `64 KiB` read grid (matching `forEachLineInSnapshot` cross-chunk line-length accounting). Parser workers cap shared estimated memory via an `AtomicUsize` and fall back to sequential scanning if truncated early so `measuredBytes` and error precedence remain deterministic.
- **Multi-file batch (`requests.len() > 1`):** Largest-file-first (LPT) scheduling across `threads.clamp(1, 32).min(total)` workers with shared `BatchMemoryBudget` and a single-threaded deferred tail pass for files that exceed concurrent batch memory.

### 2. Core TypeScript Integration (`session-prompt-time-scanner.ts`)

- Environment controls:
  - `QWEN_DISABLE_RUST_PROMPT_TIME_SCAN=1|true` (and global `QWEN_DISABLE_RUST_SESSION_SCAN=1|true`) forces JS.
  - `QWEN_PROMPT_TIME_SCAN_MIN_BYTES` (default `1024 * 1024`, 1 MiB).
  - `QWEN_PROMPT_TIME_SCAN_MIN_FILES` (default `8`).
- Resilience contract:
  - Pre-checks lone UTF-16 surrogates (returns `fallback` without spawning).
  - Permanent binary retirement on exit codes `2`, `126`, `127` or spawn errors `ENOENT`, `EACCES`, `ENOEXEC`, `EPERM`.
  - Transient errors (`exit 1`), malformed NDJSON, invalid 64-hex SHA-256, invalid Bloom payload, oversized stdout line (`> 2 MiB`), `> 1024` consecutive empty stdout lines, `AbortSignal`, or 30 s inactivity watchdog kill the child and fall back to JS without retiring the binary.
- `AsyncLocalStorage` batch prefetch (`startPromptTimeScanBatch`, `runWithPromptTimeScanBatch`, `collectPromptTimeScanBatchCandidates`):
  - Validates batch results against live caller `maxIndexBuildBytes` using monotonicity of `estimatedBytes` (`result.estimatedBytes <= currentLimits.maxIndexBuildBytes`), avoiding false cache misses from minor live-heap drift while failing closed if the budget tightens.
  - Tracks `wasIncluded(filePath)` so a batched session that fails, times out, or falls back drops directly to JS without spawning a replacement single-file helper, while unbatched sessions (e.g., `sidecar_tail` falling back on rewind) can still take the single-file Rust path.
- `tryTailExtendPromptTime` prefix verification offload (`verifyAndExtendPromptPrefixSha256`):
  - For prefixes `>= minBytes` with buffered tails accepted by `shouldAvoidPureJsMidstateDelta`, verifies the prefix via `verifyTranscriptPrefixWithRust` and extends the returned `linearMidstate` via `Sha256Incremental.fromMidstate`, falling back cleanly to `verifyPrefixSha256` otherwise.

### 3. Serve Layer Integration (`session-list.ts`)

`enrichPromptTimes` (shared by `GET /workspace/:ws/sessions?sortBy=lastUserPromptAt`, `GET /standalone/sessions`, and `POST /sessions/catalog`) collects cold-scan candidates via `SessionService.resolveColdPromptTimeScanCandidate` when `toResolve.length > 1`, launches one `startPromptTimeScanBatch`, runs the enrichment loop inside `runWithPromptTimeScanBatch`, and always disposes the batch in `finally`.

## Design Decisions and Rationale

1. **Co-located subcommand in `qwen-session-scan`:** Reuses `open_regular_nofollow`, `p_parse_object_members_with_stack`, `Sha256`, `parse_strict_iso8601_ms`, and `BatchMemoryBudget`, avoiding new binary packaging overhead against the 160 MiB npm unpacked size gate.
2. **Capping single-file JSON parser partitions at 4:** Benchmarked on a 239 MiB real transcript on x86_64 without SHA-NI: 4 parser workers + 1 SHA-256 thread completed in **988.6 ms** vs **1,296.0 ms** with 8 parser workers, because 4 parser workers already finish in ~200 ms while creating less memory-bus contention with the linear SHA-256 thread.
3. **Separate `session-prompt-time-scanner.ts` module:** Keeps `session-transcript-reader.ts` below its 7,368-line TS file-size ratchet (`7,361` lines after merging `#19617`, i.e. 7 lines of headroom) and avoids any circular imports.
4. **Skipping warm/sidecar-eligible sessions during batch candidate collection:** Prevents unnecessary full-file scans when a session already hits in-memory cache, warm index cache, `sidecar_exact`, or `sidecar_tail`.

## Constraints and Risks

- **Prebuilt cross-platform binaries:** Editing `qwen-session-scan.rs` requires rebuilding all 4 vendored targets (`x64-linux`, `arm64-linux`, `arm64-darwin`, `riscv64-linux`) so `Verify Session Scan helper` passes (`--source-sha256` match).
- **Non-SHA-NI CPUs:** Single-file wall-clock time is bounded by linear SHA-256 throughput (~200–250 MB/s without SHA-NI; ~1.5–2.5 GB/s with SHA-NI / AArch64-SHA2), while main-thread event-loop CPU drops by 18×–185× on all CPUs.
- **Lockstep subtype lists:** `USER_PROMPT_ALLOWED_SUBTYPES`, `NON_CONVERSATION_RECORD_SUBTYPES`, and `ARTIFACT_RECORD_SUBTYPES` are mirrored in Rust; table-driven tests in `session-prompt-time-scanner.test.ts` assert lockstep parity on every subtype.

## Verification and Measured Results

Measured on Linux x86_64 (AVX2/AVX-512, no SHA-NI) against immutable snapshots of real local workspace transcripts (22 sessions, 702 MiB total), asserting `assert.deepEqual` across `lastUserPromptAt`, `leafUuid`, `anchorLeafUuid`, `firstRecordOwner`, `prefixSha256`, `prefixUuidBloom`, and `managed`:

| Scenario                              | JS Wall    | Rust Wall  | Wall Speedup | JS Main-Thread Active (ELU) | Rust Main-Thread Active (ELU) | Main-Thread Reduction | Parity        |
| ------------------------------------- | ---------- | ---------- | ------------ | --------------------------- | ----------------------------- | --------------------- | ------------- |
| Single medium (24.6 MiB)              | 370.2 ms   | 126.3 ms   | 2.93×        | 314.3 ms (84.9%)            | 15.9 ms (12.6%)               | 19.8×                 | Exact         |
| Single large (239.0 MiB)              | 3,541.6 ms | 1,330.6 ms | 2.66×        | 3,266.6 ms (92.2%)          | 17.6 ms (1.3%)                | 185.8×                | Exact         |
| Batch 20 sessions (438.6 MiB)         | 5,622.8 ms | 572.2 ms   | 9.83×        | 5,227.2 ms (93.0%)          | 286.4 ms (50.0%)              | 18.3×                 | Exact (20/20) |
| Tail-extend large (239.0 MiB + 1 rec) | 898.7 ms   | 952.2 ms   | 0.94×        | 793.0 ms (88.2%)            | 29.6 ms (3.1%)                | 26.8×                 | Exact         |

## Acceptance Criteria

- [x] `scan-prompt-time` subcommand supports single-file and NDJSON batch modes with fail-closed JS fallback.
- [x] `enrichPromptTimes` batches cold sessions into one Rust spawn for `/workspace/:ws/sessions?sortBy=lastUserPromptAt`, `/standalone/sessions`, and `/sessions/catalog`.
- [x] Byte-for-byte parity verified on unit tests, real-helper dual-track tests, and 22 real workspace transcripts.
- [x] `tryTailExtendPromptTime` offloads large prefix SHA-256 verification off the main thread.
- [x] `verify-session-scan-helper.yml` verifies `scan-prompt-time` across all matrix targets and workflow size/budget gates pass.
