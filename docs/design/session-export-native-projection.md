# Native Streaming Export Projection for Large Sessions

[English](session-export-native-projection.md) | [简体中文](session-export-native-projection.zh-CN.md)

**Status:** Merged (2026-12-09 via [#19624](https://github.com/QwenLM/qwen-code/pull/19624), closing [#19607](https://github.com/QwenLM/qwen-code/issues/19607))

## Problem Statement

Exporting a large persisted session via `GET /session/:id/export` (`html`, `md`, `json`, `jsonl`) previously called `SessionService.loadSession()` / `loadArchivedSession()`, deserializing the entire JSONL transcript into `ChatRecord[]` on the Node.js V8 heap before any filtering, projection, or formatting began.

Empirical profiling on real production transcripts (baseline `origin/main` `cd3c53c00f5`) showed why a size cap or HTML-only chunking alone cannot solve the bottleneck:

1. **Internal non-exported system records dominate large transcripts.**
   - On a 269.3 MiB transcript (`62,468` lines), `52,727` records lie on the active chain, of which `47,308` (`177.0 MiB`, **67%**) are internal non-exported `system` records (`attribution_snapshot` 103.8 MiB, `ui_telemetry` 57.8 MiB, `file_history_snapshot` 13.3 MiB, `memory_catalog_snapshot`, etc.). `loadSession` alone took `6,732 ms` and spiked V8 heap by `+400 MiB` (`615.7 MiB` RSS).
   - On a 447.6 MiB transcript (`99,590` lines), `57,636` active records (`239.4 MiB`) plus off-chain records (`13.7 MiB`) are never exported. `loadSession` alone took `8,996 ms` and `700.4 MiB` V8 heap (`838.4 MiB` RSS).
2. **HTML output is already small (`1.7–2.6 MiB`), while `toHtmlAsync` suffered an O(N²) eviction bottleneck.**
   - In `packages/sdk-typescript/src/daemon/ui/transcript.ts`, `trimTranscriptState` and `pruneTrimmedToolIndexes` scanned all `toolBlockByCallId` / `permissionBlockByRequestId` entries and rebuilt `keptIds` on every block eviction past `maxBlocks` (`1,000`). On the 447.6 MiB transcript (~20k tool/message events), `toHtmlAsync` took `21,530 ms` (total `30.5 s`, `1,001 MiB` RSS) to produce only `2.59 MiB` of HTML.
3. **Markdown / JSON / JSONL exports previously materialized multiple full copies simultaneously.**
   - `ChatRecord[]` (`700 MiB`) stayed live alongside `ExportSessionData` (`110+ MiB`), `lines.join('\n')` / `JSON.stringify` (`72–111 MiB`), and Express `res.send()` UTF-8 buffers (`72–111 MiB`), pushing peak V8 heap to `1,110 MiB` (`1,257 MiB` RSS).
4. **Shipped size-cap contracts prevent capping active exports.**
   - Per `docs/design/daemon-archived-session-export.md`, archived export enforces `ARCHIVED_EXPORT_MAX_TRANSCRIPT_BYTES` (`256 MiB`, HTTP `413 transcript_too_large`), whereas active export retains its no-cap contract so legitimate 269–448 MiB sessions remain exportable.

## Goals & Scope Boundaries

### Goals

- Eliminate full-file raw `ChatRecord[]` materialization in V8 heap for large session exports (`html`, `md`, `json`, `jsonl`) on both active and archived routes (`GET /session/:id/export`, workspace-qualified export, standalone conversation export).
- Preserve the existing JS export pipeline (`session-export.ts` + `packages/cli/src/ui/utils/export/`) as the single authoritative formatting oracle, following the dual-track fail-closed fallback pattern established by `scanArtifactLibraryRecordsDualTrack` and `scanCatalogWithRust`.
- Fix the O(N²) `trimTranscriptState` / `pruneTrimmedToolIndexes` eviction hotspot in `packages/sdk-typescript`.
- Stream formatted export responses (`html`, `md`, `json`, `jsonl`) to HTTP `res` in bounded ~64 KiB chunks with `drain` backpressure, preserving byte-for-byte parity with `toMarkdown`, `toJson`, `toJsonl`, and `toHtmlAsync`.

### Non-Goals

- Rewriting the Ajv schema-validated HTML renderer or Markdown/JSON/JSONL formatters in Rust.
- Changing archived export's `256 MiB` limit (`ARCHIVED_EXPORT_MAX_TRANSCRIPT_BYTES`) or active export's no-cap contract.
- Changing `SessionArchiveCoordinator` locking semantics or workspace isolation boundaries.

## Architecture & Design Decisions

### 1. Native Two-Pass Streaming Projection (`qwen-session-scan project-export`)

Added subcommand `project-export` to `packages/core/vendor/session-scan/src/export.rs`:

- **Safe Open & Pre-Check:** Opens the transcript via `open_regular_nofollow`, records pre-read `(len, mtime, dev, ino)`, verifies optional `--expected-size` / `--expected-dev` / `--expected-ino` (`changed`) and `--max-bytes` (`too_large`).
- **Pass 1 (Streaming Index, ~20–30 MiB RSS):** Reads the file in 256 KiB chunks with zero raw-payload retention. Strictly validates UTF-8 and RFC 8259 top-level object syntax via `p_parse_object_members_with_stack`. Extracts only lightweight metadata (`offset`, `len`, `uuid`, `parentUuid`, `is_droppable_internal_system`) and resolves the active branch using the exact `selectTranscriptLeaf` + `walkTranscriptUuidChain` rules (`NON_CONVERSATION_RECORD_SUBTYPES` excluded from leaf/chain).
- **Fail-Closed Fallback:** Any non-regular file, malformed/glued JSON line, invalid UTF-8, lone surrogate in identity fields, unknown `type` or `subtype`, mixed `sessionId`, duplicate `uuid`, `history_gap`, or `parent_cycle` emits `s\t{"status":"fallback","reason":"..."}` and exits `0`, delegating transparently to the authoritative JS `SessionService.loadSession` / `loadArchivedSession` path.
- **Pass 2 (Streaming Filtered Emission):**
  - Emits header `h\t{version:1, sessionId, firstCwd, firstTimestamp, excludedInternalSystemCount, activeRecordCount, emittedRecordCount, fileSize}`.
  - Keeps active-chain index `0` so `collectSessionMetadata` preserves `cwd` and `gitBranch` (stripping `systemPayload` if index `0` is a droppable internal system record).
  - Omits the 27 known non-replayable internal `system` subtypes (`attribution_snapshot`, `ui_telemetry`, `file_history_snapshot`, `chat_compression`, `microcompaction`, `memory_catalog_snapshot`, etc.) when clean (no `message` field, valid/absent ISO-8601 timestamp), counting them in `excludedInternalSystemCount` and stitching `parentUuid` across dropped records.
  - Preserves all conversation records (`user`, `assistant`, `tool_result`, including `backgroundTurn` and `toolCallResult.artifacts`) and all 12 visible/replayable `system` subtypes (`slash_command`, `notification`, `cron`, `mid_turn_user_message`, `realtime_message`, `goal_state`, `goal_runtime`, `agent_mention`, `agent_message`, `turn_result`, `background_task_completed`, `agent_session_ready`), stripping only unused top-level keys (`provenance`, `version`, and `cwd`/`gitBranch` after index `0`).
  - Re-checks `file_stamp` after emission and writes trailer `t\t{"status":"ok"}` or `t\t{"status":"changed"}`.

### 2. Core TypeScript Streaming Bridge (`session-export-scanner.ts` + `SessionService.streamSessionForExport`)

- `packages/core/src/services/session-export-scanner.ts` spawns `qwen-session-scan project-export` with byte-level `0x0a` framing (avoiding Node 26 `readline` splitting raw `U+2028`/`U+2029`), inactivity watchdog (`createSessionScanInactivityWatchdog`), `AbortSignal` cleanup, and bounded stdout line caps.
- Environment controls (isolated in `packages/core`):
  - `QWEN_DISABLE_RUST_EXPORT_PROJECTION=1` (and global `QWEN_DISABLE_RUST_SESSION_SCAN=1`) forces the JS oracle path.
  - `QWEN_EXPORT_PROJECTION_MIN_BYTES` (default `2 * 1024 * 1024`, 2 MiB) gates native activation so small sessions and existing test spies keep the in-process JS path.
- `SessionService.streamSessionForExport` verifies `maxBytes` (throwing `SessionTranscriptTooLargeError` immediately), checks `sessionBelongsToCurrentProject` on the header before any record is processed, and validates `archiveReadIdentity` after completion.

### 3. Streaming Consumers & Chunked HTTP Formatters (`packages/sdk-typescript` + `packages/cli`)

- **O(evicted) `trimTranscriptState`:** Tracks `TRIMMED_TOOL_BLOCK_ID` and `TRIMMED_PERMISSION_BLOCK_ID` keys in insertion-ordered `Set<string>` WeakMaps per `DaemonTranscriptState`, updating and capping trimmed indexes in O(evicted) instead of O(all entries) on every eviction (falling back to a one-time full scan for externally deserialized states).
- **Streaming HTML Export:** `createStreamingChatRecordProjector` + `SessionMetadataAccumulator` + `createStreamingHtmlExporter` consume one projected record at a time with 12 ms cooperative yielding. `ChatRecord[]` is never accumulated in V8 heap, and `excludedInternalSystemCount` is folded directly into `record_internal_excluded` diagnostics.
- **Streaming MD / JSON / JSONL Export:** `StreamingExportCollector` drives `HistoryReplayer.replayRecord` + incremental `normalize` (`mergeToolCallData` / `buildToolCallMessageFromResult`) one record at a time without retaining `ChatRecord[]`.
- **Chunked HTTP Body Streaming:** `iterateMarkdownChunks`, `iterateJsonChunks`, `iterateJsonlChunks`, and `finishChunks` (HTML) yield ~64 KiB chunks written by `writeSessionExportBody` with `drain` backpressure and early stop on client disconnect, while keeping `exportSessionTranscript` backwards-compatible for callers expecting `result.content`.

## Verified Measurements (2026-12-09, Node v22.23.4, Linux x64)

Measured in isolated fresh Node processes on real production transcripts, comparing `origin/main` (`cd3c53c00f5`), branch JS-only (with `trimTranscriptState` fix), and branch Rust streaming (`preferStream: true`):

| Transcript             | Format |     Output |     `origin/main` Latency / Heap / RSS |  Branch JS-only Latency / Heap / RSS | Branch Rust-Stream Latency / Heap / RSS | Improvement vs `origin/main`                                       |
| ---------------------- | ------ | ---------: | -------------------------------------: | -----------------------------------: | --------------------------------------: | ------------------------------------------------------------------ |
| 269.3 MiB (`89ab9fba`) | HTML   |   1.71 MiB |         12,455 ms / ~550 MiB / 688 MiB |     6,982 ms / 546.9 MiB / 698.1 MiB |    **4,256 ms / 150.6 MiB / 298.0 MiB** | **2.9× faster**, **-73% heap**, **-57% RSS**                       |
| 269.3 MiB (`89ab9fba`) | MD     |  17.03 MiB |       7,254 ms / 543.2 MiB / 676.0 MiB |     5,161 ms / 543.2 MiB / 676.0 MiB |    **1,971 ms / 152.3 MiB / 272.0 MiB** | **3.7× faster**, **-72% heap**, **-60% RSS**                       |
| 269.3 MiB (`89ab9fba`) | JSON   |  31.34 MiB |      ~7,021 ms / 557.4 MiB / 695.0 MiB |     5,123 ms / 557.4 MiB / 695.0 MiB |    **1,984 ms / 140.6 MiB / 273.8 MiB** | **3.5× faster**, **-75% heap**, **-61% RSS**                       |
| 269.3 MiB (`89ab9fba`) | JSONL  |  29.91 MiB |      ~6,994 ms / 592.8 MiB / 731.4 MiB |     5,243 ms / 592.8 MiB / 731.4 MiB |    **2,013 ms / 142.9 MiB / 277.8 MiB** | **3.5× faster**, **-76% heap**, **-62% RSS**                       |
| 447.6 MiB (`56a55f2b`) | HTML   |   2.59 MiB |        30,526 ms / 828 MiB / 1,001 MiB |  15,291 ms / 858.0 MiB / 1,019.5 MiB |   **10,123 ms / 192.8 MiB / 339.7 MiB** | **3.0× faster**, **-77% heap**, **-67% RSS**                       |
| 447.6 MiB (`56a55f2b`) | MD     |  72.64 MiB |    10,749 ms / 929.9 MiB / 1,072.5 MiB |   8,160 ms / 929.9 MiB / 1,072.5 MiB |    **3,834 ms / 258.2 MiB / 399.8 MiB** | **2.8× faster**, **-72% heap**, **-63% RSS**                       |
| 447.6 MiB (`56a55f2b`) | JSON   | 111.36 MiB |   ~10,016 ms / 942.7 MiB / 1,079.4 MiB |   8,254 ms / 942.7 MiB / 1,079.4 MiB |    **4,497 ms / 279.2 MiB / 417.8 MiB** | **2.2× faster**, **-70% heap**, **-61% RSS**                       |
| 447.6 MiB (`56a55f2b`) | JSONL  | 106.23 MiB | ~10,079 ms / 1,110.3 MiB / 1,257.3 MiB | 8,890 ms / 1,110.3 MiB / 1,257.3 MiB |    **5,061 ms / 272.0 MiB / 403.2 MiB** | **2.0× faster**, **-76% heap (-838 MiB)**, **-68% RSS (-854 MiB)** |

Parity verified across all 8 combinations (269.3 MiB and 447.6 MiB × `html`/`md`/`json`/`jsonl`): exact deep-equality on HTML documents (including `record_internal_excluded = 58259` and all 7 diagnostic codes) and exact byte/structure parity on Markdown (72.6 MiB), JSON (113.6M chars), and JSONL (108.2M chars).

## Constraints, Risks & Follow-Up

- **Cross-platform vendored binaries:** All four vendored helpers (`x64-linux`, `riscv64-linux`, `arm64-linux`, `arm64-darwin`) are built from the same Cargo source-tree SHA-256 (`Cargo.toml`, `Cargo.lock`, `src/**/*.rs`) and verified by `verify-session-scan-helper.yml`, with Windows compilation verified via `cargo check --manifest-path packages/core/vendor/session-scan/Cargo.toml --release --frozen --target x86_64-pc-windows-msvc`. That lane asserts the embedded digest on every target and compares committed-vs-rebuilt output for the subcommands in its parity battery — including `scan-catalog`, `scan-project-ids`, `prune-transcript`, `scan-pr-commands` and `project-export` — so the export projection itself is compared on all four targets (riscv64 under qemu-user) rather than only digest-pinned.
- **Subtype table synchronization:** `src/export.rs` mirrors `KNOWN_RECORD_SUBTYPES`, `NON_CONVERSATION_RECORD_SUBTYPES`, and `ARTIFACT_RECORD_SUBTYPES`. Unknown future subtypes fail closed to the JS oracle (never silently dropped), and `session-export-scanner.test.ts` imports those authoritative sets directly so any drift fails unit tests immediately.
- **Follow-up:** The multi-module Cargo layout landed in #19611 (Phase 1 of `#19608`); the persistent native worker remains tracked in `#19608` as Phase 2.
