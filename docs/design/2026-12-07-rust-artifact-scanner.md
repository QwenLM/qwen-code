# Rust Dual-Track Cold Session Artifact Library Scanner (`scan-artifacts`)

[English](2026-12-07-rust-artifact-scanner.md) | [简体中文](2026-12-07-rust-artifact-scanner.zh-CN.md)

- **Status:** Implemented in PR #19318 (issue #19308; all four platform binaries `x64-linux`, `arm64-linux`, `riscv64-linux`, and `arm64-darwin` synced to source SHA-256 `a99099a7be19` and verified by `.github/workflows/verify-session-scan-helper.yml`)
- **Date:** 2026-12-07
- **Related Issues / PRs:** Issue #19308; extends the `qwen-session-scan` dual-track infrastructure from PR #19011 (`scan-catalog`), PR #19163 (`prune-transcript`), PR #19167 (`search-sessions`), and per-platform native distribution from PR #19268

## Problem Statement

`SessionService.readSessionArtifactSnapshot()` (and `removeSessionArtifactsForLibrary()`) powers cold session reads for the Web Shell Artifact Library routes (`GET /workspaces/:workspace/artifact-library`, `POST /workspaces/:workspace/artifact-library/query`, and `GET /workspaces/:workspace/session/:id/artifact-library`). Opening the Artifact Library panel can query up to 100 cold sessions in a single request.

Profiling on real local `qwen-code` transcripts on `origin/main` (`4a8f0abbf89`) shows why cold artifact scanning stalls interactive requests and saturates the Node.js event loop:

- **Single cold session (`269.3 MiB`, 2 active artifacts):** `2,051.1 ms` pure JS.
- **Batch of 100 largest cold sessions (`2,536.6 MiB`, 4 concurrent workers):** `18,529.1 ms` Core-only / `18,815.3 ms` end-to-end through `WorkspaceArtifactCache`.
- **Root cause:** Over 99.9% of bytes in large transcripts belong to non-artifact records (`message`, `toolCallResult`, `systemPayload` for telemetry/snapshots). The pure JS streaming reader decodes every byte into V8 UTF-16 strings and runs `JSON.parse()` on every line, only to discard the bodies and retain six short chain-identity fields (`uuid`, `parentUuid`, `sessionId`, `timestamp`, `type`, `subtype`) plus the handful of `session_artifact_event` / `session_artifact_snapshot` records.

## Goals

1. Accelerate single large cold session artifact scans (`> 250 MiB`) by **> 10x** and 100-session multi-gigabyte batch queries from **tens of seconds to under 1 second**, moving heavy JSON parsing and disk I/O off the Node.js event loop.
2. Preserve **100% behavioral parity** with the authoritative TypeScript `readArtifactLibraryState()` reader:
   - Exact active-chain resolution (`prepareTranscriptRecords` + `selectActiveSideArtifactRecordUuids`), including rewound branch exclusion, pre-first-prompt root artifacts, chained side artifacts, non-blocking side records (`custom_title`, `session_sources_snapshot`, `generated_ui_state`), blocking `managed_session_*_v1` records, and side-records-only transcripts.
   - Exact enforcement of `maxLineBytes` (newline-terminated and unterminated cross-chunk lines) and `maxRetainedEstimateBytes` (UTF-16 code unit estimation matching JS `string.length`).
   - Exact fail-closed handling for malformed, truncated, glued (`}{`), duplicate-key, escaped-key, non-UTF-8, lone-surrogate, bare-CR, BOM, whitespace-only, foreign-session, gapped, or cyclic transcripts.
   - Exact non-following, non-blocking refusal of symlinks and FIFOs (`O_NOFOLLOW | O_NONBLOCK` + `lstat`/`fstat` dev/ino verification).
3. Support **multi-file parallel scanning in a single helper invocation** for both `SessionService.readSessionArtifactSnapshots()` and `WorkspaceArtifactCache.runBatchRead()` without changing existing function signatures or breaking existing cache/lock/SSE contracts.
4. Reuse the existing zero-dependency `qwen-session-scan` binary and verification workflow with no new binaries or third-party Rust crates.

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
  - Strict RFC 8259 JSON object validation accelerated with an 8-byte SWAR string scanner (`a_scan_str_strict`, rejecting control bytes `< 0x20`, unescaped quotes/backslashes, duplicate or escaped top-level keys, trailing tokens such as `}{`, and nesting depth `> 256`).
  - Zero-allocation field checks for `sessionId`, `type`, `subtype`, and `timestamp` on unescaped JSON strings; only compact chain identity (`uuid`, `parentUuid`, 1-byte `ArtifactRecordRole`, `retained_delta`) is retained in memory.
  - Only the surviving active-chain `session_artifact_event` / `session_artifact_snapshot` raw JSON lines are emitted back to TypeScript, where `rebuildSessionArtifactSnapshot()` remains the single source of truth for artifact payload validation, tombstones, sticky ephemerals, and warnings.
  - **Parallel execution:**
    - Multi-file batches sort targets by `expectedSize DESC` (LPT scheduling) and run work-stealing workers across `min(threads, targets.len())` threads.
    - Single large files (`>= 4 MiB` on Unix, `threads > 1`) partition across `threads.clamp(2, 8)` `pread` workers on 64 KiB-aligned chunks with bounded newline probing, then merge partitions sequentially to preserve exact `maxLineBytes` and `maxRetainedEstimateBytes` ordering and `measuredBytes`.

### 2. Core Dual-Track Integration (`packages/core/src/services/session-artifact-scanner.ts` & `sessionService.ts`)

- **Kill switches and thresholds:**
  - `QWEN_DISABLE_RUST_ARTIFACT_SCAN=1` (or global `QWEN_DISABLE_RUST_SESSION_SCAN=1`) disables Rust and forces JS.
  - `QWEN_ARTIFACT_SCAN_MIN_BYTES` (default `1 MiB`) gates single-file and total-batch-byte activation.
  - `QWEN_ARTIFACT_SCAN_MIN_FILES` (default `8`) gates multi-file batch activation even when files are small.
- **Process resilience:**
  - Exit codes `2`, `126`, `127` (e.g., older binary lacking `scan-artifacts`) or permanent spawn errors (`ENOENT`, `EACCES`, `ENOEXEC`, `EPERM`) retire the binary path for the process lifetime and fall back to JS.
  - Transient exit code `1`, 30-second stream-inactivity timeouts, `AbortSignal` cancellations, or any malformed/incomplete NDJSON protocol frame fail closed to JS without retiring the binary.
- **Request-scoped batch prefetch (`AsyncLocalStorage`):**
  - `startArtifactScanBatch()` spawns a single `scan-artifacts` process and exposes a streaming `ArtifactScanBatchLookup` inside `runWithArtifactScanBatch()`.
  - `SessionService.readArtifactLibraryState()` remains authoritative: it still runs `resolveMaintainableSessionSnapshot()`, matches prefetched results against the exact 7-tuple `(filePath, expectedSessionId, size, dev, ino, mtimeMs, ctimeMs)` plus `(maxLineBytes, maxRetainedBytes)`, verifies `assertMaintainableSessionUnchanged()`, and rebuilds the snapshot via `rebuildSessionArtifactSnapshot()`. Any identity mismatch or fallback seamlessly drops back to the JS streaming reader.
  - `SessionService.readSessionArtifactSnapshots(sessionIds, options?)` exposes the Core batch reader directly.

### 3. Serve Batch Integration (`workspace-artifact-cache.ts` & `routes/session.ts`)

- `WorkspaceArtifactCache.runBatchRead(sessionIds, fn, { signal, cancelOnClose })` inspects candidate cold sessions when `sessionIds.length >= 2`, excludes live sessions via `listWorkspaceSessions` and warm unchanged cache entries, launches one Rust batch scan via `startArtifactScanBatch()`, runs `fn()` inside `runWithArtifactScanBatch()`, and disposes/kills the child on completion or premature HTTP/SSE client close.
- `packages/cli/src/serve/routes/session.ts` wraps the worker pool for `GET /workspaces/:workspace/artifact-library` and `POST /workspaces/:workspace/artifact-library/query` in `cache.runBatchRead(..., { cancelOnClose: res })`.
- Existing `WorkspaceArtifactCache.read()`, `readPersistedWorkspaceArtifactLibrary()`, and `SessionService.readSessionArtifactSnapshot()` signatures, archive coordinator shared locks, SSE admission/backpressure, and cache invalidation semantics are completely preserved.

## Measured Results (Real Local Corpus)

Measured on Linux x86_64 against real `qwen-code` transcripts (`origin/main` `4a8f0abbf89`):

| Scenario                                                                     | Corpus                                                                   |       Pure JS | Rust Dual-Track |   Speedup | Parity                    |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ------------: | --------------: | --------: | ------------------------- |
| Single cold session (`readSessionArtifactSnapshot`)                          | 1 file, `269.3 MiB` (2 artifacts)                                        |  `2,051.1 ms` |      `178.9 ms` | **11.5x** | 100% `deepStrictEqual`    |
| Core batch 100 (`readSessionArtifactSnapshots`, concurrency 4)               | 100 largest files, `2,536.6 MiB` (99 ok, 67 with 242 artifacts, 1 error) | `18,529.1 ms` |      `782.0 ms` | **23.7x** | 100% `deepStrictEqual`    |
| Serve cache batch 100 (`WorkspaceArtifactCache.runBatchRead`, concurrency 4) | 100 largest files, `2,536.6 MiB`                                         | `18,815.3 ms` |      `929.7 ms` | **20.2x** | 100% `deepStrictEqual`    |
| Wide active + archived parity sweep                                          | 202 mixed active & archived sessions                                     |             — |               — |         — | 202/202 `deepStrictEqual` |

## Constraints & Risks

- **Prebuilt cross-platform binaries:** All four platform binaries (`x64-linux`, `arm64-linux`, `riscv64-linux`, and `arm64-darwin`) match `qwen-session-scan.rs` SHA-256 `a99099a7be19` (`arm64-linux` and `arm64-darwin` synced from `.github/workflows/verify-session-scan-helper.yml` CI artifacts).
- **Any drift between `transcript-records.ts` and `ArtifactRecordRole`:** If a new non-conversation or non-blocking system subtype is added in `packages/core/src/utils/transcript-records.ts`, `qwen-session-scan.rs` must be updated in lockstep (pinned by dual-track parity unit tests).
- **Stdout buffering for artifact-heavy sessions:** Each result line's artifact records are bounded by `maxRetainedEstimateBytes` (`128 MiB` default) and a TS per-line cap; pathological lines fail closed to JS.

## Validation Plan & Acceptance Criteria

- [x] Unit tests in `packages/core/src/services/session-artifact-scanner.test.ts` verifying env controls, single-spawn multi-file batching, active-chain & rewound-branch parity, malformed/glued/duplicate-key/escaped-key/non-UTF-8/bare-CR/BOM/whitespace-only/gap/cycle fallbacks, symlink & FIFO non-blocking refusal, `line_too_large` & `retained_too_large` exact `measuredBytes`, `>= 4 MiB` single-file multi-threaded `pread` partition path, legacy exit-code-2 retirement, protocol validation, and `AbortSignal` cancellation.
- [x] Existing `packages/core/src/services/session-artifact-library.test.ts` (38 tests) green in both forced-Rust (`QWEN_ARTIFACT_SCAN_MIN_BYTES=0`) and JS-only (`QWEN_DISABLE_RUST_ARTIFACT_SCAN=1`) modes.
- [x] Existing and new CLI tests (`workspace-artifact-cache.test.ts`, `session-artifact-library.test.ts`, `routes/session-artifact-library.test.ts`, `process-env-guard.test.ts`) green, including single-spawn verification for `WorkspaceArtifactCache.runBatchRead`.
- [x] Real-corpus A/B `deepStrictEqual` parity verified across 100 largest sessions (`2.54 GiB`) and 202 mixed active/archived sessions with `> 20x` batch speedup (`18.8 s -> 0.93 s`).
- [x] `.github/workflows/verify-session-scan-helper.yml` extended with `scan-artifacts` cross-platform verification and `.github/workflows/.size-baseline` synchronized.
- [x] `arm64-linux` and `arm64-darwin` vendored binaries synced from CI `Verify Session Scan helper` artifacts (run `47676665237`) and verified against source SHA-256 `a99099a7be19`.
