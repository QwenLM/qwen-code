# Rust Dual-Track Cold Session Artifact Library Scanner (`scan-artifacts`)

[English](2026-12-07-rust-artifact-scanner.md) | [简体中文](2026-12-07-rust-artifact-scanner.zh-CN.md)

- **Status:** Implemented in PR #19318 (issue #19308; all four platform binaries `x64-linux`, `arm64-linux`, `riscv64-linux`, and `arm64-darwin` synced to merged source SHA-256 `30f319575705` and verified via `.github/workflows/verify-session-scan-helper.yml`)
- **Date:** 2026-12-07
- **Related Issues / PRs:** Issue #19308; extends the `qwen-session-scan` dual-track infrastructure from PR #19011 (`scan-catalog`), PR #19163 (`prune-transcript`), PR #19167 (`search-sessions`), and per-platform native distribution from PR #19268

## Problem Statement

`SessionService.readSessionArtifactSnapshot()` (and `removeSessionArtifactForLibrary()`) powers cold session reads for the Web Shell Artifact Library routes (`GET /workspaces/:workspace/artifact-library`, `POST /workspaces/:workspace/artifact-library/query`, and `GET /workspaces/:workspace/session/:id/artifact-library`). Opening the Artifact Library panel can query up to 100 cold sessions in a single request.

Profiling on real local `qwen-code` transcripts on `origin/main` (`4a8f0abbf89`) shows why cold artifact scanning stalls interactive requests and saturates the Node.js event loop:

- **Single cold session (`269.3 MiB`, 2 active artifacts):** `2,051.1 ms` pure JS.
- **Batch of 100 largest cold sessions (`2,536.6 MiB`, 4 concurrent workers):** `18,815.3 ms` end-to-end through `WorkspaceArtifactCache`.
- **Root cause:** Over 99.9% of bytes in large transcripts belong to non-artifact records (`message`, `toolCallResult`, `systemPayload` for telemetry/snapshots). The pure JS streaming reader decodes every byte into V8 UTF-16 strings and runs `JSON.parse()` on every line, only to discard the bodies and retain six short chain-identity fields (`uuid`, `parentUuid`, `sessionId`, `timestamp`, `type`, `subtype`) plus the handful of `session_artifact_event` / `session_artifact_snapshot` records.

## Goals

1. Accelerate single large cold session artifact scans (`> 250 MiB`) by **> 10x** and 100-session multi-gigabyte batch queries from **tens of seconds to under 1 second**, moving heavy JSON parsing and disk I/O off the Node.js event loop.
2. Preserve **100% behavioral parity** with the authoritative TypeScript `readArtifactLibraryState()` reader:
   - Exact active-chain resolution (`prepareTranscriptRecords` + `selectActiveSideArtifactRecordUuids`), including rewound branch exclusion, pre-first-prompt root artifacts, chained side artifacts, `session_artifact_snapshot` resets, `updated`/`removed` events, non-blocking side records (`custom_title`, `session_sources_snapshot`, `generated_ui_state`), blocking `managed_session_*_v1` records, and side-records-only transcripts.
   - Exact enforcement of `maxLineBytes` (newline-terminated and unterminated cross-chunk lines) and `maxRetainedEstimateBytes` (UTF-16 code unit estimation matching JS `string.length`), with a single shared retained-memory budget across multi-threaded partitions and batch workers.
   - Exact fail-closed handling for malformed, truncated, glued (`}{`), duplicate-key, escaped-key, non-UTF-8, lone-surrogate, bare-CR, BOM, whitespace-only, foreign-session, gapped, or cyclic transcripts.
   - Exact non-following, non-blocking refusal of symlinks and FIFOs (`O_NOFOLLOW | O_NONBLOCK` + `lstat`/`fstat` dev/ino verification).
3. Support **multi-file parallel scanning in a single helper invocation** for `WorkspaceArtifactCache.runBatchRead()` without changing existing function signatures or breaking existing cache, archive lock, SSE streaming, or client-disconnect cancellation contracts.
4. Reuse the existing zero-dependency `qwen-session-scan` binary, its single shared strict JSON validator, and its cross-platform verification workflow with no new binaries or third-party Rust crates.

## Non-Goals

- Does not add a persistent disk index or artifact cache beyond the existing in-memory `WorkspaceArtifactCache` and summary sidecar.
- Does not change REST API schemas, SSE event framing, archive lock semantics, or `SessionArtifactStore` normalization rules.
- Does not accelerate `forMove = true` reads during `moveSessionToProject()` or reads with `setArtifactLibraryRetainedRecordsHookForTest` installed (both remain on the JS path).
- Does not overlap with usage-dashboard acceleration or session-restore cache reuse.

## Proposed Architecture

### 1. Rust Helper Subcommand: `scan-artifacts`

Added to `packages/core/vendor/session-scan/src/qwen-session-scan.rs`:

```text
qwen-session-scan scan-artifacts - [--threads N] [--max-line-bytes N] [--max-retained-bytes N]
```

- **Input (stdin NDJSON):** One JSON object per target file:
  `{"key":"...","path":"/abs/path/to/session.jsonl","expectedSessionId":"...","expectedSize":123,"expectedDev":456,"expectedIno":789}`
  Passing paths via stdin avoids `ARG_MAX` limits, keeps paths out of process `argv`, and allows mixing `active` and `archived` files in one invocation.
- **Output (stdout NDJSON):**
  - Header: `{"version":1,"type":"header"}`
  - Per-file streamed results (flushed immediately as workers complete):
    - `{"type":"result","key":"...","status":"ok","firstCwd":...,"firstVersion":...,"artifactParentUuid":...|null,"artifactRecords":[<raw_validated_json>,...]}`
    - `{"type":"result","key":"...","status":"empty"}`
    - `{"type":"result","key":"...","status":"line_too_large","measuredBytes":N}`
    - `{"type":"result","key":"...","status":"retained_too_large","measuredBytes":N}`
    - `{"type":"result","key":"...","status":"changed"}`
    - `{"type":"result","key":"...","status":"fallback"}`
  - Trailer: `{"type":"done"}`
- **Soundness and performance design:**
  - Safe open via `open_regular_nofollow()` (`symlink_metadata` + `O_NOFOLLOW | O_NONBLOCK` + `fstat().is_file()` + Unix `dev/ino` equality) plus `expectedSize`/`expectedDev`/`expectedIno` check before reading and `file_stamp` equality after reading.
  - Shares the single strict RFC 8259 JSON validator (`p_scan_str_strict`, `p_skip_val_strict_with_stack`, `p_parse_object_members_with_stack`) upgraded with an 8-byte SWAR string scanner, rejecting control bytes `< 0x20`, invalid escapes, duplicate or escaped top-level keys, trailing tokens such as `}{`, and nesting depth `> 256`.
  - Zero-allocation field checks for `sessionId`, `type`, `subtype`, and `timestamp` on unescaped JSON strings; only compact chain identity (`uuid`, `parentUuid`, 1-byte `ArtifactRecordRole`, `retained_delta`) is retained in memory.
  - Only the surviving active-chain `session_artifact_event` / `session_artifact_snapshot` raw JSON lines are emitted back to TypeScript, where `rebuildSessionArtifactSnapshot()` remains the single source of truth for artifact payload validation, tombstones, sticky ephemerals, and warnings.
  - **Parallel execution and bounded memory:**
    - Multi-file batches sort targets by `expectedSize DESC` (LPT scheduling) and run work-stealing workers across `min(threads, targets.len())` threads under a shared `AtomicUsize` live retained-memory budget (`BatchMemoryBudget`) held through `finalize_artifact_records` (moving raw artifacts without cloning), `write_artifact_result_line`, `flush()`, and outcome drop; if concurrent workers collectively exceed `max_retained_bytes`, secondary workers release their buffers and defer those files to a single-threaded tail pass so peak RSS stays bounded without deadlock.
    - Single large files (`>= 4 MiB` on Unix, `threads > 1`) partition across `threads.clamp(2, 8)` `pread` workers on 64 KiB-aligned chunks with bounded newline probing. Only partition 0 captures `first_meta` (falling back to sequential scan if partition 0 contains no records), and all partitions share one `AtomicUsize` retained-memory budget so an artifact-heavy file halts at ~1x budget rather than multiplying RSS by the partition count; if early truncation prevents exact sequential overflow calculation, partition buffers are dropped and the sequential reader reports the exact JS-identical `measuredBytes`.

### 2. Core Dual-Track Integration (`packages/core/src/services/session-artifact-scanner.ts` & `sessionService.ts`)

- **Kill switches and thresholds:**
  - `QWEN_DISABLE_RUST_ARTIFACT_SCAN=1` (or global `QWEN_DISABLE_RUST_SESSION_SCAN=1`) disables Rust and forces JS.
  - `QWEN_ARTIFACT_SCAN_MIN_BYTES` (default `1 MiB`) gates single-file and total-batch-byte activation.
  - `QWEN_ARTIFACT_SCAN_MIN_FILES` (default `8`) gates multi-file batch activation even when files are small.
- **Process resilience:**
  - Exit codes `2`, `126`, `127` (e.g., older binary lacking `scan-artifacts`) or permanent spawn errors (`ENOENT`, `EACCES`, `ENOEXEC`, `EPERM`) retire the binary path for the process lifetime and fall back to JS.
  - Transient exit code `1`, 30-second stream-inactivity timeouts, `AbortSignal` cancellations, or any malformed/incomplete NDJSON protocol frame kill the helper child and fail closed to JS without retiring the binary.
- **Request-scoped batch prefetch (`AsyncLocalStorage`):**
  - `collectArtifactScanBatchCandidates(sessionIds, resolveCandidate, { signal })` inspects cold candidates at bounded concurrency (`ARTIFACT_SCAN_CANDIDATE_CONCURRENCY = 8`) and stops dispatching immediately on `signal.aborted`. Each candidate must pass `SessionService.resolveArtifactScanCandidate()` (reusing `resolveMaintainableSessionSnapshot()` with verified first-record project ownership required) before entering prefetch so foreign-workspace or truncated unknown-ownership files sharing a sanitized `chats` directory are never scanned.
  - `startArtifactScanBatch(entries, { signal })` reads the single-source global `maxLineBytes` and `maxRetainedEstimateBytes` limits, maps entries via a shared `toWireTarget()` helper, spawns a single `scan-artifacts` process in zero-duplication streaming `onResult` mode, releases each slot and its bytes upon consumption, and enforces an aggregate TS unconsumed retained-bytes ceiling (`2 * maxRetainedEstimateBytes`) counting full returned JSON line length on every `ok` result (including empty `artifactRecords` metadata); excess results drop to `undefined` for lazy JS fallback under `ARTIFACT_LIBRARY_CONCURRENCY`.
  - `SessionService.readArtifactLibraryState()` remains authoritative: it runs `resolveMaintainableSessionSnapshot()`, matches prefetched results against the exact 7-tuple `(filePath, expectedSessionId, size, dev, ino, mtimeMs, ctimeMs)` plus `(maxLineBytes, maxRetainedBytes)`, verifies `assertMaintainableSessionUnchanged()`, and rebuilds the snapshot via `rebuildSessionArtifactSnapshot()`. When an active batch lookup is present and resolves to `undefined` (for example after client-disconnect abort, timeout, or protocol failure), the reader drops straight to `readArtifactLibraryRecordsWithJs()` without spawning replacement un-cancelled single-session helpers.

### 3. Serve Batch Integration (`workspace-artifact-cache.ts` & `routes/session.ts`)

- `WorkspaceArtifactCache.runBatchRead(sessionIds, fn, { cancelOnClose, canPrefetchSession })` filters eligible cold sessions using route-level live-owner and non-internal-runtime eligibility (`canPrefetchSession`, isolating any per-session lookup error to that ID so `processGroup` reports the member error without aborting the batch), skips already-destroyed responses and warm unchanged cache entries, verifies project ownership via `SessionService.resolveArtifactScanCandidate()` at bounded concurrency (stopping on disconnect), launches one Rust batch scan via `startArtifactScanBatch()`, runs `fn()` inside `runWithArtifactScanBatch()`, and disposes/kills the child on completion or premature HTTP/SSE client close.
- `packages/cli/src/serve/routes/session.ts` wraps the worker pool for `GET /workspaces/:workspace/artifact-library` and `POST /workspaces/:workspace/artifact-library/query` in `cache.runBatchRead(..., { cancelOnClose: res, canPrefetchSession })`.
- Existing `WorkspaceArtifactCache.read()`, `readPersistedWorkspaceArtifactLibrary()`, and `SessionService.readSessionArtifactSnapshot()` signatures, archive coordinator shared locks, SSE admission/backpressure, and cache invalidation semantics are completely preserved.

## Measured Results (Real Local Corpus)

Measured on Linux x86_64 against real `qwen-code` transcripts (`origin/main` `4a8f0abbf89`):

| Scenario                                                                     | Corpus                                                                   |       Pure JS |                         Rust Dual-Track |        Speedup | Parity                                   |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ------------: | --------------------------------------: | -------------: | ---------------------------------------- |
| Single cold session (`readSessionArtifactSnapshot`)                          | 1 file, `269.3 MiB` (2 artifacts)                                        |  `2,051.1 ms` |                              `178.9 ms` |      **11.5x** | 100% `deepStrictEqual`                   |
| Serve cache batch 100 (`WorkspaceArtifactCache.runBatchRead`, concurrency 4) | 100 largest files, `2,536.6 MiB` (99 ok, 67 with 242 artifacts, 1 error) | `18,815.3 ms` |                              `929.7 ms` |      **20.2x** | 100% `deepStrictEqual`                   |
| Wide active + archived parity sweep                                          | 202 mixed active & archived sessions                                     |             — |                                       — |              — | 202/202 `deepStrictEqual`                |
| Single-file shared budget RSS witness (`--max-retained-bytes 128 MiB`)       | 300 MiB artifact-heavy fixture (`threads=1` vs `threads=8`)              |             — | `67.4 MiB` (`t=1`) / `72.5 MiB` (`t=8`) | 1.07x peak RSS | Identical `retained_too_large/134277838` |

## Constraints & Risks

- **Prebuilt cross-platform binaries:** All four platform binaries (`x64-linux`, `arm64-linux`, `riscv64-linux`, and `arm64-darwin`) are synced to merged `qwen-session-scan.rs` SHA-256 `30f319575705` (`arm64-linux` and `arm64-darwin` synced from `.github/workflows/verify-session-scan-helper.yml` run `47752764938`).
- **Subtype lockstep with `transcript-records.ts`:** `ARTIFACT_RECORD_SUBTYPES`, `MANAGED_SESSION_RECORD_SUBTYPES`, and `NON_CONVERSATION_RECORD_SUBTYPES` are exported from `packages/core/src/utils/transcript-records.ts` and enumerated directly by the table-driven dual-track parity test in `session-artifact-scanner.test.ts`; any new member added without a matching Rust `ArtifactRecordRole` arm fails that test immediately.
- **Stdout buffering for artifact-heavy sessions:** Each result line's artifact records are bounded by `maxRetainedEstimateBytes` (`128 MiB` default) and a TS per-line cap; pathological lines kill the helper and fail closed to JS.

## Validation Plan & Acceptance Criteria

- [x] Always-run unit tests in `packages/core/src/services/session-artifact-scanner.test.ts` covering env switches/thresholds, exact `argv` and stdin NDJSON wire contract on a `header`→`result`→`done` stream, lone-surrogate zero-spawn pre-check, protocol-violation `child.kill()` fail-closed handling, 30 s inactivity watchdog (timeout and reset), spawn/error/exit-code retirement (`2`/`126`/`127`/`ENOENT`/`ENOEXEC`), non-retiring `EPIPE`/`exit 1`, and zero replacement spawns after a batch abort.
- [x] Real-helper dual-track parity tests in `packages/core/src/services/session-artifact-scanner.test.ts` covering active-chain & rewound-branch resolution, `updated` changes, `session_artifact_snapshot` resets, table-driven parity over all `NON_CONVERSATION_RECORD_SUBTYPES` & `MANAGED_SESSION_RECORD_SUBTYPES`, malformed/glued/unterminated/duplicate-key/escaped-key/non-UTF-8/bare-CR/BOM/whitespace-only/gap/cycle fallbacks, escaped-subtype parity, symlink & FIFO non-blocking refusal (both tracks), `>= 4 MiB` multi-threaded `pread` happy/error (`line_too_large` unterminated tail, shared-budget `retained_too_large`, non-first-partition `cwd: null`) paths, removal metadata parity (`parentUuid`/`cwd`/`version`), and single-spawn batching with tight shared-budget deferral.
- [x] CLI tests (`workspace-artifact-cache.test.ts`, `session-artifact-library.test.ts`, `routes/session-artifact-library.test.ts`, `process-env-guard.test.ts`) green, including single-spawn cold batching, warm-cache skip, and `cancelOnClose` disconnect cancellation with zero replacement helper spawns.
- [x] Real-corpus A/B `deepStrictEqual` parity verified locally across 100 largest sessions (`2.54 GiB`), 202 mixed active/archived sessions, and a local `session-artifact-library.test.ts` (38 tests) run under both `QWEN_ARTIFACT_SCAN_MIN_BYTES=0` and `QWEN_DISABLE_RUST_ARTIFACT_SCAN=1`.
- [x] `.github/workflows/verify-session-scan-helper.yml` extended with `scan-artifacts` cross-platform verification (batch, active-chain, `session_artifact_snapshot`, malformed/symlink/FIFO fallback, `--max-line-bytes`, and `--max-retained-bytes`) and `.github/workflows/.size-baseline` synchronized.
- [x] `arm64-linux` and `arm64-darwin` vendored binaries synced from CI `Verify Session Scan helper` run `47752764938` artifacts (`16030688028` / `16031346481`) and verified against merged source SHA-256 `30f319575705`.

## PR #19612 Incremental Update (Issue #19606): Fused SIMD Validation, Zero-Allocation Line Parsing, and the 64 KiB Boundary Parity Contract

PR #19612 merged before the review fixes described here landed, so this section is carried by the follow-up PR #19672.

Accelerates `scan-artifacts` without changing its wire protocol or fail-closed semantics. The generic multi-pass member parser is replaced by a single-pass strict RFC 8259 validator fused with RFC 3629 UTF-8 checking: architecture-baseline SIMD newline and string scanning (SSE2 on x86-64, NEON on little-endian ARM64, 8-byte SWAR elsewhere), a shared `ARTIFACT_KEY_*` bitmask table with a reusable overflow buffer for unknown keys, a stack-allocated 256-level container stack for skipping heavy non-artifact payloads, and a contiguous `ArtifactRecordArena` that removes the per-line UUID heap allocations. Artifact records carry already-validated bytes (`Vec<u8>`) straight through to the writer, so no second whole-line UTF-8 pass remains. Active-chain finalization replaces its duplicate string hash set with a canonical-index boolean vector and skips the parent lookup on linear chains.

**Read-buffer and boundary contract.** `ARTIFACT_READ_BUF_SIZE` moved from `64 KiB` to `256 KiB`, while `line_too_large` must still report the byte count Node's 64 KiB `createReadStream` would have produced. `first_exceed_64k_boundary` / `exact_64k_line_too_large_measured` reconstruct that grid from absolute file offsets. The grid has **one TypeScript definition and three Rust constants**, plus the call site that consumes the TypeScript one; the contract is recorded here rather than only in code comments:

- Rust carries three constants on that same modulo read grid, one per reader module under `packages/core/vendor/session-scan/src`: `ARTIFACT_JS_STREAM_CHUNK_BYTES` (`artifacts.rs`, consumed by `first_exceed_64k_boundary`), `PRUNE_READ_BUF_SIZE` (`prune.rs`, which aligns reads to `scan_start + k * PRUNE_READ_BUF_SIZE`) and `PROMPT_TIME_READ_BUF_SIZE` (`prompt_time.rs`, same offset-modulo arithmetic). Each exists to reproduce the JS reader's grid so its cross-chunk `max_line_bytes` rejections report the same `measuredBytes`, and **each must equal `READ_CHUNK_SIZE`** — updating only the artifact one leaves the prune and prompt-time tracks diverging from the reader they promise parity with. A Rust constant cannot be imported across the language boundary, so all three stay hard-coded separately;
- TypeScript `READ_CHUNK_SIZE` (`session-transcript-reader.ts`), now exported and imported by the artifact scanner as `ARTIFACT_JS_STREAM_HIGH_WATER_MARK`. This is the only TypeScript definition: the `highWaterMark` passed to `handle.createReadStream` in `readArtifactLibraryRecordsWithJs` is that same imported value, not a third constant, so the two TypeScript tracks cannot drift apart.

Both legs are test-enforced rather than left to a comment. The `session-scan read-grid contract` suite lives in `session-transcript-reader.test.ts`, beside `READ_CHUNK_SIZE` itself, so whoever tunes that constant runs it: it reads each declaration out of its own Rust module — anchored at line start so a commented-out declaration cannot answer for the real one, and grading every arm of a cfg-gated pair — and asserts all three equal `READ_CHUNK_SIZE`, and it separately reads `session-artifact-scanner.ts` and asserts the `highWaterMark` inside `readArtifactLibraryRecordsWithJs` is the imported alias rather than a literal. Without the second assertion the TypeScript leg could be swapped for a literal and every parity fixture would still pass, because their oversized lines are multiples of both grids. The production file sits exactly at its file-size ratchet ceiling, so the only change it carries is the `export` keyword; the guidance lives in the guard and in this record rather than in a comment above the constant.

Changing any one of these four without the others makes the same oversized physical line report different byte counts depending on which track answered.

**Batching and budgets.** Per-worker `ArtifactScanScratch` (read buffer, `pending` tail, unknown-key buffer) is reused across files in a batch; `reset_for_next_file` clears the tail so an actively-appended transcript whose last record lacks a trailing newline cannot glue onto the next file. Shared retained-budget reservations are batched locally before touching the global atomic, removing cross-core cache-line contention while keeping deferral behaviour unchanged.

**Digest input and binary re-sync.** #19611 split the helper crate into per-command modules, so this PR's Rust fixtures live in `src/artifacts.rs`. The digest identifies shipped machine code, so it now hashes each crate file's **production prefix**: everything before its trailing `#[cfg(test)]` module. A tests-only edit therefore leaves the digest — and all four binaries — untouched; only a production edit forces a re-sync. The exclusion is fail-closed: a `#[cfg(test)]` that is not alone at column 0, a second one, one not followed by a module declaration, or one whose module is not the trailing item throws instead of silently hashing the whole file. That last rule matters because truncating at the marker would otherwise drop any production code written _after_ the test module from the digest, invisibly to both the build and the workflow check.

There is now **one** implementation of the recipe. `scripts/build_session_scan.mjs --print-source-sha256` prints it, and both the helper lane's parity script (`.github/scripts/verify-session-scan-helper-parity.cjs`, extracted from the workflow by #19712) and the core helper-resolution test ask for it instead of re-deriving it; the two duplicate copies that used to exist are gone, which is what would otherwise let the exclusion drift. A meta-test pins the delegation, that a test-only edit leaves the digest unchanged while a production edit moves it, and that removing the exclusion reds the first assertion.

All four vendored helpers stamp the production digest `ab353f3098f8`. `x64-linux` and `riscv64-linux` are rebuilt on the host with `cargo`; no ARM64 host is available locally, so the ARM64 pair is taken from this branch's own `.github/workflows/verify-session-scan-helper.yml` run `48460918259` artifacts (`16360154951` / `16361936709`). Each re-sync is checked by comparing the new ARM64 blob byte-for-byte against `main`'s: every differing byte falls inside the ELF build-id note, the Mach-O `LC_UUID` / `LC_CODE_SIGNATURE` regions, or the digest string — 82 bytes on `arm64-linux` and 142 on `arm64-darwin` this time, with no executable-code byte differing. That re-sync is only needed when production Rust changes, and until it lands the digest lane reports the ARM64 pair as stale.

The re-sync is checked by more than the digest lane, which only reports "stale" and would not notice a dropped feature: each new ARM64 blob is compared byte-for-byte against `main`'s, and every differing byte must fall inside the ELF GNU build-id note, the Mach-O `LC_UUID` / `LC_CODE_SIGNATURE` regions, or the embedded digest string, with no executable-code byte differing — measured at 82 bytes on `arm64-linux` and 142 on `arm64-darwin` for this re-sync. The digest quoted in the original Status line, in the `Prebuilt cross-platform binaries` bullet under Constraints & Risks, and in the acceptance list above (`30f319575705`, run `47752764938`) describes the PR #19318 landing and is retained unchanged as a historical record; it does not describe the current binaries.

**Verification.** The helper-verification workflow now runs the native Rust unit suite on every native runner (`matrix.rust_target == ''`), so the ARM64 NEON lane-mapping sweeps execute on `arm64-linux` and `arm64-darwin` instead of compiling unexercised. Coverage added in this round pins four previously unguarded paths, each confirmed by a mutation that reds only with the fixture present: the escaped-known-key rejection in `parse_artifact_physical_line`, the `!has_dup_conv_uuid` adjacency shortcut in `finalize_artifact_records`, the canonical-leaf substitution in the same function, and the cross-file `pending.clear()` reset exercised by a single-worker multi-file batch in which both files end without a trailing newline, so the witness does not borrow its discriminating power from the batch's largest-first ordering.

The two duplicate-UUID fixtures are deliberately different shapes. A chain whose leaf UUID is unique cannot tell canonicalising the leaf from taking `leaf_idx` — both yield the same index — so the second fixture makes the leaf itself the repeat (`v → x → art(x) → v`), where canonicalising leaves `x` inactive and its artifact unselected while `leaf_idx` walks back through `x` and wrongly selects it. Both fixtures also assert the raw native `status === 'ok'` before the parity comparison, because the dual-track switch has no `fallback` branch: a Rust fallback is answered by JS, so parity alone would degenerate to JS-vs-JS.
