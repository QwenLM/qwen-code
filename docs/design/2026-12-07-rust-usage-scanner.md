# Rust Dual-Track Usage Replay and Token Ledger Aggregation (`summarize-usage` & `aggregate-token-ledger`)

[English](2026-12-07-rust-usage-scanner.md) | [简体中文](2026-12-07-rust-usage-scanner.zh-CN.md)

- **Status:** Implemented (PR #19321, commit `03075499867`; updated in PR #19421 and PR #19464 for #19402)
- **Date:** 2026-12-07
- **Related PRs / Issues:** Implemented in PR #19321 (`03075499867`); post-merge follow-ups #19364 (closed via #19368) and #19402 (partly addressed in PR #19421: row-level top-level `forkedFrom` filtering, nested-before-top `"timestamp"` support, and async Phase-1 discovery; in PR #19464: required discovery-candidate stats with a single hoisted stat-failure guard and the unreachable uncapped stat retry removed, plus 2 regression tests; and in PR #19479: a per-path discovery stat count on the stat-failure path). Follows PR #19011 (`qwen-session-scan` directory scanner), PR #19163 (transcript indexing), PR #19167 (cross-session content search), and PR #19268 (per-platform optional native packages); parallel follow-up issues #19307 (closed via #19319), #19308, #19309, #19310 (closed), #19311 (closed via #19325)

## Problem Statement

`GET /usage/dashboard` (backed by `usageHistoryService.ts` and `tokenUsageService.ts`) is the largest remaining daemon latency and event-loop bottleneck on `origin/main`:

1. **Transcript usage replay (`usageHistoryService.ts` → `rebuildFromSessionJsonl` / `summarizeTranscriptFile`)**:
   - On a real developer `~/.qwen/projects` directory (8,013 project directories, 6,353 session JSONL files totaling **13.50 GiB**, largest single session **447.6 MiB**), even with the trailing `LIVE_REBUILD_WINDOW_DAYS = 35` window, cold replay hits **5,235 files (12.25 GiB / 4,917,855 lines)**.
   - The selective JS scan assumed `"ui_telemetry"` lines are sparse, but sampling reveals **71.4% of lines (3,513,664 lines)** carry `"ui_telemetry"`, and **68.4%** of those are lifecycle events (`request_lifecycle`, `tool_lifecycle`, `hook_lifecycle`) that JS fully parses via `JSON.parse` only to discard immediately.
   - Pure Node.js replay (concurrency 8) measured **67,976 ms (~68 s)** for scanning + parsing alone (excluding `UiTelemetryService` accumulation), saturating the libuv thread pool and stalling concurrent daemon requests.
2. **Per-request token ledger aggregation (`tokenUsageService.ts` → `loadTokenUsageDailyByModel` / `accumulateMonthByDay`)**:
   - Three months of `~/.qwen/usage/token-usage-YYYY-MM.jsonl` total **233.4 MiB** (a single busy month reaches **186.42 MiB / 487,682 rows**).
   - Pure Node.js `readline` + `JSON.parse` takes **1,211.7 ms** for that single month (`2026-11`), **215.9 ms** for `2026-10`, and **113.7 ms** for 6 days of `2026-12`. Because the current month is never cached in `completedMonthCache`, every 60 s dashboard TTL refresh re-parses the entire current month file from line 1 on the Node.js event loop.

## Goals

1. Cut cold transcript usage replay across multi-GiB histories by **an order of magnitude on the parse/scan layer** (measured **16.3x**: 67,976 ms → 4,179.7 ms on 12.26 GiB) and substantially reduce end-to-end live history latency (measured **5.5x**: 85,500.6 ms → 15,563.5 ms including ~1.85 GiB of corrupt/forked fallback files), while moving heavy file I/O and JSONL parsing off the Node.js main thread and libuv thread pool.
2. Cut large monthly token ledger aggregation (`186.4 MiB`, 487,682 rows) by **~5x** (measured **5.3x**: 1,211.7 ms → 229.9 ms; 3-month 233.4 MiB end-to-end **4.3x**: 1,820.9 ms → 426.0 ms).
3. Preserve **100% behavioral parity** with `usageHistoryService.ts` and `tokenUsageService.ts`:
   - Exact `UsageSummaryRecord` counters (`models` in first-seen insertion order, `tools`, `files`, `totalLatencyMs`, `durationMs`, `requestExecutionIds`, `successfulRequestExecutionIds` including the `MAX_TRACKED_EXECUTION_IDS = 10_000` overflow reset).
   - Exact `TokenUsageDailyByModel` counters (including `outputIncludesThoughts` provider normalization and `componentTotal || record.totalTokens`), `sessionIds`, `unidentifiedSessionIds`, `MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS = 10_000` execution-evidence budget (preserving raw parsed JSON records including unknown fields and key order), `latestLedgerDayEvidence`, and `dropped` warning behavior.
   - Exact fail-closed symlink / FIFO / non-regular refusal, exact row-level dropping of raw top-level `forkedFrom` records, and exact fallback to JS on any malformed, glued (`}{`), nested/escaped/malformed `forkedFrom`, hard-bounded, or edge-case input.
4. Reuse the existing zero-dependency `qwen-session-scan` binary and per-platform distribution pipeline (`#19011`, `#19268`) with **zero new binaries or external crates**, keeping `usageHistoryService.ts` and `tokenUsageService.ts` thin via a new sibling module `usage-scanner.ts`.

## Non-Goals

- Changing `LIVE_REBUILD_WINDOW_DAYS = 35` or altering deduplication/reconciliation semantics in `usageHistoryService.ts` or `usage-dashboard-service.ts` (widening the trailing window can be evaluated independently once the scan is fast).
- Introducing a persistent on-disk usage cache or changing `~/.qwen/usage_record.jsonl` / `token-usage-YYYY-MM.jsonl` schemas.
- Moving complex hard temporal boundary / future-ownership replay logic (`beforeMs`, `futureWindows`, `futureOwnedRequestIds`) into Rust — those hard-bounded files stay on the authoritative TypeScript path, while common run-scoped `afterMs` transcripts run on the Rust batch track.

## Proposed Solution

### 1. Rust Helper Subcommand 1: `summarize-usage`

Extend `packages/core/vendor/session-scan/src/qwen-session-scan.rs` with:

```text
qwen-session-scan summarize-usage --files-stdin [--threads N]
```

- **Input via stdin (`--files-stdin`)**: newline-delimited absolute transcript file paths indexed `0..N-1`, optionally followed by `\t<afterMs>` for run-scoped post-run replay (avoids `ARG_MAX` limits and keeps user paths out of `ps` argv; TypeScript routes any path containing `\n`, `\r`, or `\t` directly to JS).
- **Parallel work-stealing scan + streaming NDJSON output**:
  - Worker threads (`std::thread::scope`, default `clamp(available_parallelism, 2, 16)`) pull indices from an `AtomicUsize` work queue so 200–450 MiB transcripts never stall smaller files.
  - Emits NDJSON lines via a mutex-guarded `BufWriter`, flushing after every completed file frame so the client inactivity watchdog observes continuous progress even on slow storage:
    - Header: `{"version":1,"type":"header"}`
    - Per-file result: `{"type":"file","idx":<usize>,"status":"ok"|"empty"|"skip"|"fallback", ...}`
    - Completion sentinel: `{"type":"done"}`
- **File safety and strict fail-closed fallback**:
  - Opens each path via `open_regular_nofollow` (`O_NOFOLLOW | O_NONBLOCK` + `fstat().is_file()` + Unix `dev/ino` match): symlinks, FIFOs, directories, and `ENOENT` return `"skip"`; other I/O errors return `"fallback"` so TypeScript preserves its exact rethrow-without-caching error handling.
  - Buffered 256 KiB physical line splitting matching Node `readline` (`crlfDelay: Infinity`, splitting `\n`, `\r\n`, and standalone `\r`), capping single lines at `64 MiB` (oversized line → `"fallback"`). Lines containing raw UTF-8 `U+2028` (Line Separator) or `U+2029` (Paragraph Separator) also return `"fallback"` because Node.js `readline` splits on `U+2028`/`U+2029` in newer runtimes (verified on Node v26.12.1: 3 lines) whereas Node v22 keeps them as 1 line; falling back guarantees runtime-exact parity across Node versions (across the 5,240 real transcripts in the 35-day window, 1 file hit this guard alongside 24 forked or syntax-corrupt fallbacks — 25 total).
  - Before per-line parsing, a depth-1 `line_fork_check` mirrors JS `retainTranscriptRows` / `hasTopLevelForkedFrom`: a single well-formed JSON object carrying a raw top-level `"forkedFrom"` key (framed by `{` or `,` and `:`) skips just that row while keeping the rest of the file on the fast path. Any line with a nested-only, malformed, or `}{`-glued `"forkedFrom"` marker, glued top-level objects (`}{` or trailing tokens after closing `}`), escaped top-level critical keys (such as `"forked\u0046rom"` or `"timest\u0061mp"`), non-object/corrupt JSON, lone UTF-16 surrogates, duplicate critical keys, non-strict ISO-8601 timestamps (outside `YYYY-MM-DDTHH:MM:SS(.d{1,3})?(Z|[+-]HH:MM)`), invalid escapes in a matched raw `"timestamp"` value, missing/non-finite numeric telemetry fields, or `Object.prototype` model/tool names returns `"fallback"` for that single file so TypeScript runs `summarizeTranscriptFile`.
- **Two-tier per-line speed path**:
  - **Non-telemetry lines (~90%+ of bytes, including multi-MB `tool_result` payloads)**: single-pass SWAR-accelerated (`find_quote_or_backslash`) scanner verifies a single top-level JSON object with no glued tail and extracts the top-level `"timestamp"` string (`JSON.parse` / `extractLastTopLevelTimestamp` semantics, used as the end timestamp) without allocating a DOM. When a nested `"timestamp"` substring precedes the top-level key (or appears with no top-level key), the row time is resolved separately via `first_timestamp_field` (mirroring JS `extractJsonStringField`'s depth-blind first raw match) so both timestamp notions stay byte-identical to JS without adding a second scan to common lines.
  - **`"ui_telemetry"` lines**: zero-DOM streaming `JsonParser` extracts only the scalar fields needed by `UiTelemetryService`:
    - Skips `request_lifecycle`, `tool_lifecycle`, and `hook_lifecycle` immediately without allocating event objects.
    - Accumulates `qwen-code.api_response`, `qwen-code.api_error`, and `qwen-code.tool_call` (plus `metadata.model_added_lines` / `metadata.model_removed_lines`, ignoring literal `null` values to match `UiTelemetryService`) into compact per-file counters and tracks `requestExecutionIds` / `successfulRequestExecutionIds` with exact `MAX_TRACKED_EXECUTION_IDS = 10_000` overflow clearing.
    - When `afterMs` is supplied, skips `qwen-code.tool_call` events with finite `effectiveTime >= afterMs` and collects compact `postRunApiEvents` (`effectiveTime > afterMs` with non-empty `execution_id`, capped at `20_000`) so TypeScript filters against `excludedRequestIds` and builds `transcriptSupplement` records identically.
    - Emits `models` and `tools.byName` in first-seen insertion order as JSON arrays of `[name, counters]` pairs to preserve dashboard ordering and eliminate `__proto__` object-key hazards on JS deserialization.

### 2. Rust Helper Subcommand 2: `aggregate-token-ledger`

Extend `qwen-session-scan.rs` with:

```text
qwen-session-scan aggregate-token-ledger <file_path> [--since <YYYY-MM-DD>] [--threads N]
```

- **Parallel byte-range chunking on Unix**:
  - Opens the ledger with `O_NONBLOCK` on Unix (without `O_NOFOLLOW`, matching `fs.createReadStream`'s symlink-following behavior while never blocking on FIFOs) and immediately returns `{"version":1,"status":"fallback"}` for non-regular files.
  - Files `< 1 MiB` (or non-Unix) stream on 1 thread; larger Unix files are partitioned on `\n` boundaries into `T` chunks and scanned concurrently via `pread` (`FileExt::read_at`), then reduced deterministically in chunk order `0..T-1` while preserving first-seen `localDate` and per-day `model` insertion order across chunk merges (matching JS `Map` order for tied dashboard models). If any input value is negative, fractional, or outside `[0, 2^53 - 1]` — or if any merged bucket sum leaves `[0, 2^53 - 1]` — Rust re-runs sequentially on 1 thread so IEEE-754 addition is bit-identical to JS regardless of CPU core count. If any JSON parser depth limit (`> 256`), invalid UTF-8 sequence, or non-finite `f64` overflow is encountered, both subcommands emit clean fail-closed fallback JSON (`status: "fallback"`) rather than silently dropping rows or emitting invalid JSON tokens.
  - Any top-level glued line (`}{`), non-`{` line containing a recoverable `{` fragment, raw `U+2028`/`U+2029`, lone surrogate, non-ASCII `localDate`, duplicate critical key, future `schemaVersion > LEDGER_SCHEMA_VERSION`, or line `> 16 MiB` sets an atomic fallback flag and emits `{"version":1,"status":"fallback"}` so TypeScript runs `accumulateMonthByDay`.
  - Non-glued truncated/syntax-corrupt lines (without recoverable `{` objects) and non-object JSON primitives/arrays (`null`, `12345`, `[1,2]`) are silently skipped just like `jsonl.parseLineTolerant` (not counted in `dropped`), whereas syntactically valid JSON objects that fail `isTokenUsageRecord` (such as `{}` or `executionId: null`) increment `dropped` identically to TypeScript.
- **Exact accounting & bounded evidence**:
  - Mirrors `isTokenUsageRecord` (`1..=LEDGER_SCHEMA_VERSION`, pinned to `tokenUsageService.ts`'s `SCHEMA_VERSION` in both `usage-scanner.test.ts` and CI), `normalizedOutputTokens` / `outputIncludesThoughts` (`openai`, `openai-responses`, `qwen-oauth`, `qwen-subscription`), and `componentTotal || record.totalTokens`.
  - Tracks per-`(localDate, model)` counters, `sessionIds`, `unidentifiedSessionIds` (missing or empty `executionId`), `validCount` + `executionRecords` (dropped as `incompleteEvidence: true` once a shared cross-chunk counter exceeds `10_000`, keeping multi-threaded peak RSS bounded), and `latestDay` + `latestDayRecords` (omitted once that day's count exceeds `10_000`). Retained records are emitted as verbatim validated JSON objects so unknown fields and key order match JS identically.
  - For busy monthly ledgers (>10,000 rows), `executionRecords` is omitted; stdout is tens of KiB when the latest day also exceeds 10,000 rows, or a few MiB when `latestDayRecords` retains up to 10,000 latest-day rows for `reusableLatestDayEvidence` parity (e.g., ~2.9 MiB for 6,019 latest-day rows on the 186.4 MiB `2026-11` ledger).

### 3. TypeScript Orchestration Module (`usage-scanner.ts`)

Add `packages/core/src/services/usage-scanner.ts` (avoiding bloat in `usageHistoryService.ts` and `tokenUsageService.ts`):

- **Two-stage bounded async Phase-1 discovery (`rebuildFromSessionJsonl`)**:
  - Top-level `projectsDir` access (`fs.promises.access`) and listing (`fs.promises.readdir`) run asynchronously once per call, outside the cap; per-project `chats/` enumeration (`fs.promises.readdir`) and flattened candidate `fs.promises.stat` then run through two bounded async pools backed by a shared module-level `async-mutex` `Semaphore` (`DISCOVERY_CONCURRENCY = 16`). The 16-op in-flight cap covers those two pools, so neither thousands of project directories, a single project with thousands of transcripts, nor concurrent multi-root dashboard loads (`loadUsageDashboardSources`) block the event loop or scale the pooled discovery I/O by root count. Each candidate is stat-ed exactly once inside the pool: `candidates` carries a required `fs.Stats`, so no later phase re-stats it outside the cap.
  - Per-directory `readdir` errors are isolated to their directory slot (logged as `cannot read chatsDir`) without aborting sibling directories. Candidates are appended in readdir order into per-directory arrays (only the directory array is pre-allocated) and populated in place by the stat pool; selection then walks directories and files sequentially so candidate order, `pathsBySessionId`, and `TranscriptScope` match the synchronous scan identically.
- **Double boundary guard for `summarize-usage`**:
  - Before invoking Rust, `rebuildFromSessionJsonl` partitions uncached `replayCandidates`: files whose filename `sessionId` appears in hard temporal/ownership maps (`beforeMsBySession`, `futureOwnedRequestIdsBySession`, `futureWindowsBySession`, `beforeMsByCallerSession`) go directly to `summarizeTranscriptFile`. Run-scoped files that only carry `afterMs` / `excludedRequestIds` (including `usedSupplementalExemption` candidates) stay on the Rust batch track; `afterMsByExpectedPath` keys expected transcript paths by `Storage(project).getProjectDir()/chats/<sid>.jsonl` so sessions that `/cd` into a worktree do not misapply the worktree's `afterMs` to the main-repo transcript.
  - After Rust returns `"ok"` with the authoritative `header.sessionId` and `header.cwd`, TypeScript recomputes `projectKey = "${sessionId}\0${cwd}"`, enforces `expectedSupplementalKey` rejection when `usedSupplementalExemption` is set, and rechecks all hard boundary maps plus `expectedAfterMs === sentAfterMs`. Any mismatch transparently re-runs through `summarizeTranscriptFile`.
  - `"skip"` entries behave identically to a refused `openNoFollow` in Phase 2 (omitted from both `summarizedByPath` and `nextCache`); `"empty"` entries map to `null`; `"fallback"` entries re-run through `summarizeTranscriptFile`.
- **Clean table merge for `aggregate-token-ledger`**:
  - `tokenUsageService.ts` calls `aggregateTokenUsageMonthWithRust` at the start of `accumulateMonthByDay` only after checking file size `>= minBytes` (preserving `ENOENT`/I/O error propagation from `fs.promises.stat`).
  - Only upon a complete `"ok"` payload does TypeScript apply counters, session sets, execution evidence (respecting prior rows already accumulated in `table`), `latestLedgerDayEvidence`, and the identical `Dropped N invalid record(s)` debug log.
- **Thresholds, kill switches, and resilience**:
  - Global `QWEN_DISABLE_RUST_SESSION_SCAN=1` or targeted `QWEN_DISABLE_RUST_USAGE_SCAN=1` disables both subcommands.
  - Small-input bypass thresholds keep tiny unit tests and trivial workspaces in-process without ~2 ms spawn overhead:
    - Replay: `fileCount < QWEN_USAGE_REPLAY_MIN_FILES` (default `16`) **and** `totalBytes < QWEN_USAGE_REPLAY_MIN_BYTES` (default `1 MiB`).
    - Token ledger: `fileSize < QWEN_TOKEN_LEDGER_MIN_BYTES` (default `256 KiB`).
  - Activity timeout (`30 s` shared inactivity watchdog reset only on valid monotonic protocol progress — never on blank lines, with duplicate `header`/`done` and post-`done` frames rejected immediately), broken/truncated stream detection (requiring `{"type":"done"}`), ledger `64 MiB` stdout cap, and exit-code `2`/`126`/`127`/permanent-spawn-error binary retirement mirror `session-search-scanner.ts`.

## Design Decisions and Rationale

| Decision                  | Choice                                                                                      | Rationale                                                                                                                                                                                                                   |
| ------------------------- | ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Binary packaging          | Add two subcommands to `qwen-session-scan`                                                  | Reuses `resolveSessionScanner`, PR #19268 per-platform packages, and `verify-session-scan-helper.yml` with zero new crates.                                                                                                 |
| Bounded/scoped replays    | Keep `beforeMs`/`futureWindows`/`futureOwned` files on TypeScript; handle `afterMs` in Rust | Common `runScoped` transcripts carry only `afterMs` and represent ~26% of cold bytes; keeping only hard temporal/future-ownership files on TS avoids duplicating complex reconciliation while keeping active sessions fast. |
| Timestamp parsing         | Strict RFC-3339/ISO-8601 in Rust; fallback on anything else                                 | Guarantees bit-exact equivalence with V8 `Date.parse` without re-implementing non-standard JS date quirks.                                                                                                                  |
| Map serialization         | Emit `[key, value]` tuples instead of JSON objects for models/tools                         | Eliminates `__proto__` / `Object.prototype` deserialization hazards when transferring arbitrary model/tool names.                                                                                                           |
| Small-input bypass        | Skip spawn below `16 files && 1 MiB` (replay) / `256 KiB` (ledger)                          | Avoids subprocess overhead on small workspaces while keeping existing `fs` spy/fault-injection unit tests completely untouched.                                                                                             |
| Trailing window unchanged | Keep `LIVE_REBUILD_WINDOW_DAYS = 35`                                                        | Preserves existing contract and unit tests; widening the window can be evaluated cleanly in a separate follow-up.                                                                                                           |

## Constraints and Risks

- **Multi-platform binaries**: Local Linux builds refresh `x64-linux` and `riscv64-linux`; `arm64-linux` and `arm64-darwin` prebuilt binaries must be synchronized from CI (`verify-session-scan-helper.yml`) before merge. Stale or unsupported binaries safely exit `2` and retire to JS after one warning log.
- **Floating-point precision**: Token and latency counters use IEEE-754 `f64` matching JS `number`, with strict finite-number validation and integer formatting for exact safe integers.
- **Symlink / FIFO parity**: `summarize-usage` uses `open_regular_nofollow` (`O_NOFOLLOW | O_NONBLOCK` + `is_file()` + Unix `dev/ino`), matching `summarizeTranscriptFile`; `aggregate-token-ledger` preserves `fs.createReadStream`'s symlink behavior while refusing non-regular files (FIFOs/sockets) via fallback.

## Validation Plan and Acceptance Criteria

1. **Unit & dual-track parity tests (`usage-scanner.test.ts`)**:
   - Force Rust (`MIN_FILES=0`, `MIN_BYTES=0`) vs force JS (`QWEN_DISABLE_RUST_USAGE_SCAN=1`) and assert `deepStrictEqual` (with explicit spawn/direct-`ok` execution witnesses) across: multi-model `api_response` & `api_error` (`errorLatencyMs`), `tool_call` + `model_added_lines`/`model_removed_lines` (including literal `null`), first-seen model and tool insertion order, `MAX_TRACKED_EXECUTION_IDS = 10_000` overflow, lifecycle telemetry skipping, large `tool_result` lines, escaped top-level `"timest\u0061mp"`, top-level `forkedFrom` row filtering (middle row, first-line header, all-forked `empty`) alongside nested-only/escaped/glued `forkedFrom` fallback, nested-before-top `"timestamp"` (non-telemetry, telemetry with empty `event.timestamp`, nested-only tail, `> 64 KiB` tail, and invalid-escape fallback), `}{` glued fallback, `U+2028`/`U+2029` fallback, non-ISO timestamp fallback, lone surrogate fallback, `Object.prototype` tool name fallback, symlink/FIFO refusal, `afterMs` post-run filtering & `/cd` worktree separation, warm-cache header `cwd` rewrite, all `AuthType` `outputIncludesThoughts` branches, `MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS = 10_000` exact boundary (`10_000` kept vs `10_001` discarded), fractional and negative near-`2^53` parallel ledger bit-parity, non-finite `1e308` accumulation overflow fallback, verbatim extra fields and key order, truncated syntax-error lines vs schema-invalid object `dropped` rows vs non-object skips, non-`{` prefixed recoverable ledger lines, closed unparseable-head glued lines, future `schemaVersion` fallback, multi-month `table` accumulation, and binary-independent client resilience (kill switches, small-input bypass, `exit 1`/`exit 2` retirement, permanent vs transient `child.on('error')`, `30 s` inactivity watchdog & monotonic frame validation, wrong-arity malformed payloads, `64 MiB` ledger stdout overflow, truncated output, and cross-language `SCHEMA_VERSION` pin).
2. **Existing test suites**:
   - `usageHistoryService.test.ts` (including zero-sync-I/O discovery guards, bounded multi-dir and single-dir concurrency + out-of-order completion order-preservation tests, per-dir `readdir` rejection isolation, and `QWEN_DISABLE_RUST_USAGE_SCAN=1` pinned in the JS large-tail `JSON.parse` guard test), `statsDataService.history.test.ts` (async `fs.promises.readdir` spies), `tokenUsageService.test.ts`, and `usage-dashboard-service.test.ts` (including multi-root `<= 16` `stat` concurrency bound) all pass.
3. **Real-world A/B parity & benchmark**:
   - Measure `loadTokenUsageDailyByModel` across real `~/.qwen/usage/token-usage-2026-{10,11,12}.jsonl` (233.4 MiB) and `loadUsageHistoryWithLive` across real `~/.qwen/projects` transcripts comparing Rust vs `QWEN_DISABLE_RUST_USAGE_SCAN=1`, asserting 100% deep equality and recording wall-clock speedup below.
4. **Repository & CI gates**:
   - Extend `.github/workflows/verify-session-scan-helper.yml` with parity and symlink/FIFO assertions for `summarize-usage` and `aggregate-token-ledger`, update `.github/workflows/.size-baseline`, and pass `npm run build`, `npm run typecheck`, `npm run lint`, and TS file-size ratchet checks.

## Verified Results

Measured on real `~/.qwen` production data on Linux `x64` (`source sha256: bf6adc7c556f`):

| Workload                                                                                                                    | Pure JS (`QWEN_DISABLE_RUST_USAGE_SCAN=1`) |                                                                 Rust Dual-Track |   Speedup | Parity (`deepStrictEqual`)        |
| --------------------------------------------------------------------------------------------------------------------------- | -----------------------------------------: | ------------------------------------------------------------------------------: | --------: | --------------------------------- |
| Raw `summarize-usage` across 5,240 transcripts (35d, **12.26 GiB**)                                                         |            67,976 ms (parse-only baseline) | **4,179.7 ms** (5,213 ok, 2 empty, 25 fallback: 1 `U+2028` + 24 forked/corrupt) | **16.3x** | 99.52% fast-track hit             |
| End-to-end `loadUsageHistoryWithLive` (35d default, **12.26 GiB**, incl. 25 corrupt/forked/U+2028 fallback files ~1.85 GiB) |                                85,500.6 ms |                                        **15,563.5 ms** cold / **492.5 ms** warm |  **5.5x** | 100% exact on all static sessions |
| End-to-end `loadUsageHistoryWithLive` (3d window, 3,111 static sessions verified)                                           |                                11,509.4 ms |                                                                  **5,500.4 ms** |  **2.1x** | **0 diffs** (100% exact)          |
| End-to-end `loadTokenUsageDailyByModel('2026-10-01')` (3 months, **233.4 MiB**)                                             |                                 1,799.3 ms |                                                                    **264.6 ms** |  **6.8x** | **0 diffs** (100% exact)          |
| End-to-end `loadTokenUsageDailyByModel('2026-11-25')` (**205.9 MiB**)                                                       |                                 1,275.9 ms |                                                                    **305.0 ms** |  **4.2x** | **0 diffs** (100% exact)          |
| End-to-end `loadTokenUsageDailyByModel('2026-12-06')` (**19.5 MiB**, `complete=true`)                                       |                                   126.8 ms |                                                                     **45.7 ms** |  **2.8x** | **0 diffs** (100% exact)          |
| Single-month `aggregate-token-ledger` (`2026-11`, **186.4 MiB**, 487,682 rows)                                              |                                 1,211.7 ms |                                                                    **229.9 ms** |  **5.3x** | **0 diffs** (0 fallback)          |

Unit tests (initial PR #19321 landing): `367 / 367` passing across `usage-scanner.test.ts` (24: 18 binary-backed + 6 binary-independent), `usageHistoryService.test.ts` (196), `tokenUsageService.test.ts` (50), and `usage-dashboard-service.test.ts` (97), plus Rust unit tests (`rustc --test`). Prebuilt binaries for all four supported targets (`x64-linux`, `arm64-linux`, `riscv64-linux`, and `arm64-darwin`) were synced to source digest `bf6adc7c556f` and verified via `.github/workflows/verify-session-scan-helper.yml`.

PR #19421 incremental update (Part of #19402): reclaimed 9 `forkedFrom` transcripts (`358.8 MiB`, fallback count `39 → 30` across 5,211 transcripts / 12.41 GiB, saving ~3.0 s of serial JS replay while staying performance-neutral on already-`ok` files), eliminated synchronous Phase-1 discovery stalls (`8,601` `readdirSync` + `8,600` `statSync` → `0 / 0`), and expanded the suites to `372 / 372` in `packages/core` (`usage-scanner.test.ts` 25, `usageHistoryService.test.ts` 200, `tokenUsageService.test.ts` 50, `usage-dashboard-service.test.ts` 97) plus `10 / 10` in `statsDataService.history.test.ts` and `8 / 8` Rust unit tests (5 usage/ledger tests plus 3 PR backfill tests from `main`), with all four platform helpers re-synced via `.github/workflows/verify-session-scan-helper.yml`.

PR #19464 incremental update (Part of #19402): made the discovery candidate's stat result required, collapsing the duplicated stat-failure guard into one hoisted check and deleting the unreachable uncapped stat fallback, and added 2 permanent tests (stat-failure skip parity across cache-covered and ordinary entries; exactly one discovery stat per transcript per load). Suite counts became `374 / 374` in `packages/core` (`usageHistoryService.test.ts` 202; the other three files unchanged). The Rust helper source was untouched, so the four platform binaries stayed valid.

PR #19479 follow-up (Part of #19402): added a per-path discovery stat count on the stat-failure path, so the canonical `if (!stats)` retry re-added at the selection-loop guard is caught; a retry gated on a different condition is not (the fixture fails stats with `EACCES` only). In the later replay loop such a retry is unreachable dead code because the hoisted guard guarantees a defined stat, not because the type forbids writing it. Also pinned the cached-transcript push as a distinct path: on a warm load the covered entry calls `stats.isFile()` zero times (cached push plus warm cache hit skip both prefilters) while the ordinary entry calls it twice. Suite counts stayed at `374 / 374` (`usageHistoryService.test.ts` 202); no production code changed.
