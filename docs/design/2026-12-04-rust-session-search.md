# Rust Dual-Track Cross-Session Content Search (`searchSessionContent`)

[English](2026-12-04-rust-session-search.md) | [简体中文](2026-12-04-rust-session-search.zh-CN.md)

- **Status:** Implemented (merged via PR #19167 in `4e48cc22f75e`; `x64-linux`, `arm64-linux`, `riscv64-linux`, and `arm64-darwin` binaries verified by `.github/workflows/verify-session-scan-helper.yml`)
- **Date:** 2026-12-04
- **Related PRs / Issues:** PR #19167 (merged `4e48cc22f75e`), follow-up issue #19200 (PR #19271); follow-up to PR #19011 (`qwen-session-scan` directory scanner); orthogonal to PR #19163 (transcript indexing)

## Problem Statement

`SessionService.searchSessionContent()` powers `GET /workspace/:id/sessions/search` and `GET /workspaces/:workspace/sessions/search` for Web Shell sidebar search. After PR #19011 accelerated catalog listing, profiling on a live production `qwen serve` daemon (0.29.4) showed that cross-session content search remains a major latency and event-loop bottleneck:

- On a real `qwen-code` chats directory (1,683 active sessions, top 200 newest files totaling **1,036.9 MiB**, single file up to **216.0 MiB**), `GET /workspace/qwen-code/sessions/search?q=verify-pr&maxResults=20` took **13,496.5 ms** to return a 4.3 KiB payload.
- Byte-level profiling of the top 20 newest files (351.1 MiB) revealed why:
  - `system` (with `subtype`): **66.6%** of bytes (58,936 lines) — never searched.
  - `tool_result`: **28.0%** of bytes (6,235 lines) — never searched.
  - `assistant` non-text & `user` with `subtype`: **0.7%** of bytes — never searched.
  - Searchable `assistant` + `user` text records: only **4.6%** of bytes (~48 MiB across 1.04 GiB).
- The current pure-JavaScript path runs `fs.readdirSync` + per-file `fs.statSync`, then streams up to `maxFiles` (default `200`) files **serially** on the Node.js event loop, decoding every line into V8 UTF-16 strings and calling `JSON.parse()` on the ~95.3% of bytes that `extractRecordSearchText()` immediately discards.

## Goals

1. Cut cross-session content search latency on large workspaces (~1 GiB across top 200 files) from **~13.5 s to ~100–300 ms** while moving CPU and I/O off the Node.js main thread.
2. Preserve **100% behavioral parity** with `SessionService.searchSessionContent()`:
   - Exact `mtime DESC` hit ordering and `maxFiles` / `maxResults` bounds.
   - Exact `sessionBelongsToCurrentProject(sessionId, cwd, signal)` ownership filtering without letting foreign-project matches consume `maxResults`.
   - Exact `extractRecordSearchText` / `projectUserTranscriptForDisplay`, ECMA-262 whitespace collapsing, per-code-point Unicode case folding (including Greek final sigma `ς → σ`, length-changing `U+0130`, supplementary planes such as Deseret), and surrogate-safe `buildSearchSnippet`.
   - Exact `AbortSignal` cancellation semantics.
3. Reuse the existing zero-dependency `qwen-session-scan` binary and distribution pipeline from PR #19011 with **zero new binaries or external crates**, and minimize merge surface with concurrent PR #19163.

## Non-Goals

- Adding a persistent inverted / full-text index on disk.
- Searching archived sessions (current scope remains `active`, matching existing `searchSessionContent`).
- Changing the REST API contract or snippet formatting.
- Modifying `session-scanner.ts` or `session-scanner.test.ts`. PR #19167 kept to this so that it would not collide with PR #19163; a follow-up may touch `session-scanner.ts` only for an additive, read-only surface, as PR #19271 does with `isSessionScannerPathRetired`. `session-scanner.test.ts` stays untouched.

## Proposed Solution

### 1. Rust Helper Subcommand: `search-sessions`

Extend `packages/core/vendor/session-scan/src/qwen-session-scan.rs` with a new subcommand:

```text
qwen-session-scan search-sessions <chats_dir> --query-stdin [--threads N] [--max-files N]
```

- **Query passing via stdin (`--query-stdin`)**: avoids leaking user queries in process argv (`ps`), prevents flag injection (queries starting with `-`), and handles arbitrary query length/characters.
- **Directory scan and safe file opening**:
  - Reads `<chats_dir>` (`ENOENT` yields empty stream + exit 0; other errors exit 1 so TypeScript falls back to JS and rethrows).
  - Filters entries matching `/^[0-9a-fA-F-]{32,36}\.jsonl$/`.
  - Uses `symlink_metadata` (`lstat`) and `open_regular_nofollow` (`O_NOFOLLOW | O_NONBLOCK` + `fstat().is_file()` + Unix `dev/ino` check) so symlinks, FIFOs, sockets, and directories are skipped safely without blocking or disclosing files outside `chats_dir`.
  - Sorts regular files deterministically by `(mtimeMs DESC, filename ASC)` (matching the TypeScript comparator) and truncates to `max_files.max(1)`.
- **Parallel work-stealing scan with ordered NDJSON streaming**:
  - Worker threads (`std::thread::scope`, bounded 2–16) pull file indices `0..total` dynamically via an `AtomicUsize` work queue so large 100–450 MiB files do not stall other threads.
  - Results flow through a lightweight `Mutex<BTreeMap<usize, FileSearchResult>>` reorder buffer that emits NDJSON lines in strict `mtime DESC` order and flushes stdout after each contiguous batch:
    - Header: `{"version":1,"type":"header"}`
    - Match: `{"type":"match","name":"<file>","sessionId":"<firstSid>","cwd":"<firstCwd>","lineOffset":<u64>,"lineLength":<usize>,"fileSize":<u64>,"dev":"<u64>","ino":"<u64>"}`
    - Fallback: `{"type":"fallback","name":"<file>"}`
    - Completion sentinel: `{"type":"done"}`
  - Non-matching and skipped files emit nothing (keeping stdout to a few kilobytes even across hundreds of files).
  - If stdout closes (`BrokenPipe`, e.g., TypeScript already confirmed `maxResults` hits or aborted), workers observe a shared `AtomicBool` stop flag and exit promptly.
- **Per-file sound two-tier line scanner**:
  1. **Physical line reader**: buffered 256 KiB chunk reader splitting on `\n`, `\r\n`, and standalone `\r` (matching Node `readline` with `crlfDelay: Infinity`), tracking exact byte `(lineOffset, lineLength)`. Lines exceeding `64 MiB` trigger file-level `fallback`.
  2. **First parseable record header**: parses the first non-empty line strictly to extract `(sessionId, cwd)`. Corrupt, glued (`}{`), non-object, lone-surrogate, or missing-header first lines trigger file-level `fallback` so TypeScript runs `jsonl.parseLineTolerant`.
  3. **Zero-allocation fast-skip for non-searchable lines (~95.3% of bytes)**: for lines after the first record, peeks top-level keys (up to 16 keys / 4 KiB) for a disqualifying `"type"` (anything other than `"user"` / `"assistant"`) or `"subtype"`. Once disqualified, walks the remaining line bytes with a tight SWAR-accelerated `in_string` / `escape` / `depth` scanner verifying:
     - `depth` stays `>= 1` until the final byte `}` (rejecting `}{` glued records or `}GARBAGE{` tails), and
     - no subsequent top-level (`depth == 1`) `"type"` or backslash-escaped key appears (rejecting duplicate/escaped `"type"` overrides).
       If either guard triggers, the line falls through to the full strict parser (which emits file-level `fallback` on malformed/glued syntax).
  4. **Exact text extraction & Unicode matching for searchable lines (~4.6% of bytes)**:
     - Strictly parses `user`/`assistant` records without `subtype`, mirroring `projectUserTranscriptForDisplay` (`systemPayload` plain-object check, `hookContext` / final `<qwen:user-prompt-submit-context>` part detection, authoritative `displayText` including `""`, and stripping a legacy trailing hook-context part when `systemPayload` is absent/non-object).
     - Collapses the exact 25 ECMA-262 `/\s/` whitespace code points (explicitly excluding `U+0085` NEL) to `' '` and folds each `char` with `char::to_lowercase()` + `'ς' → 'σ'` (verified 0 differences across all 1,114,112 Unicode code points against Node 26).
     - Stops scanning the file at the first matching record and emits its exact `(lineOffset, lineLength)`.

### 2. TypeScript Orchestration Module (`session-search-scanner.ts`)

To comply with `scripts/ts-file-size-ratchet.json` (lowering the `sessionService.ts` ceiling from `7,693` to `7,473` lines after extraction), and at the time also to keep clear of `session-scanner.ts` while PR #19163 was open (the current rule is the non-goal above), all search helpers and dual-track orchestration live in a dedicated sibling module `packages/core/src/services/session-search-scanner.ts`:

- **Authoritative business predicates remain in TypeScript**:
  - `sessionBelongsToCurrentProject(sessionId, cwd, signal)` is evaluated in TS on every Rust `"match"` entry before opening the file; foreign-project hits are discarded without counting toward `maxResults`.
  - For each belonging `"match"`, TS opens the file via `openNoFollow` (failing closed and skipping the file on `EUNVERIFIABLE` / `ELOOP` / non-regular files without a path-based re-open), checks `dev`/`ino` (when verifiable) and `size >= lineOffset + lineLength`, reads the exact physical line plus 1-byte boundary sentinels before/after (`\n` or `\r`), and runs the authoritative TS `jsonl.parseLineTolerant` → `extractRecordSearchText` → whitespace collapse → `indexOfCaseInsensitive` → `buildSearchSnippet`.
  - Any boundary mismatch, concurrent truncation/rewrite, parse/match disagreement, or Rust `"fallback"` entry transparently falls back to `searchSessionFileForQuery` for that single file.
  - Once `hits.length >= maxResults`, TS terminates the Rust child process immediately and returns `hits`.
  - If the Rust process exits abnormally, closes stdout before emitting `{"type":"done"}` (and before `hits.length >= maxResults`), emits a malformed stream line, or stalls without producing output or exiting for `30 s` (a helper-only inactivity guard that is paused while TS awaits confirmation/ownership I/O and disarmed once the helper exits, logged via `debugLogger.warn`), TS falls back cleanly to the pure JS directory scan. Incompatible binaries that exit with usage code `2` (or `126`/`127`, or permanent spawn errors `ENOENT`/`EACCES`/`ENOEXEC`/`EPERM`) are retired in-process with a `debugLogger.warn` line so subsequent searches do not repeatedly respawn them, while I/O exit code `1` stays transient.
- **Activation thresholds and kill switches**:
  - `QWEN_DISABLE_RUST_SESSION_SEARCH=1` (or global `QWEN_DISABLE_RUST_SESSION_SCAN=1`) forces the pure JS path.
  - Queries containing lone UTF-16 surrogates bypass Rust directly (UTF-8 stdin cannot losslessly encode lone surrogates).
  - Small-workspace fast bypass: when active session file count `< RUST_SESSION_SEARCH_DEFAULT_MIN_FILES` (default `16`, env `QWEN_SESSION_SEARCH_MIN_FILES`) **and** total bytes `< RUST_SESSION_SEARCH_DEFAULT_MIN_BYTES` (default `1 MiB`, env `QWEN_SESSION_SEARCH_MIN_BYTES`), stays in-process in JS using the already-collected `lstat` metadata (avoiding ~2–3 ms subprocess spawn overhead on tiny test/empty workspaces, while still accelerating workspaces with even a single multi-MB session).
  - JS fallback `searchSessionFileForQuery` also adopts `openNoFollow` (`O_NONBLOCK` + `isFile()`) so both tracks uniformly refuse symlinks and non-regular files (FIFOs) without hanging.

## Design Decisions and Rationale

| Decision            | Choice                                                                                      | Rationale                                                                                                                                                                                               |
| ------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Helper binary       | New `search-sessions` subcommand in `qwen-session-scan`                                     | Zero new binary distribution/packaging pipelines; reuses `resolveSessionScanner` and `verify-session-scan-helper.yml`.                                                                                  |
| TS module placement | New `session-search-scanner.ts` + thin delegation in `sessionService.ts`                    | Lowers the `sessionService.ts` TS ratchet ceiling from 7,693 to 7,473 lines; it also kept PR #19167 clear of `session-scanner.ts` while PR #19163 was open (historical reason, see the non-goal above). |
| Query transport     | `--query-stdin`                                                                             | Prevents leaking query text in `ps` argv, avoids flag parsing ambiguity and `ARG_MAX` limits.                                                                                                           |
| Output transport    | Ordered streaming NDJSON with `(lineOffset, lineLength)`                                    | Enables immediate early-stop when TS reaches `maxResults`, avoids stdout buffer blowup on huge lines, and keeps snippet construction 100% authoritative in TS.                                          |
| Unicode parity      | Exact 25-char ECMA-262 whitespace + `char::to_lowercase()` + `ς→σ`, TS confirms every match | Proven 0-diff across all 1,114,112 code points; TS re-confirmation guarantees byte-identical snippets even if future Unicode versions diverge.                                                          |

## Constraints and Risks

- **Multi-platform prebuilt binaries**: `x64-linux`, `arm64-linux`, `riscv64-linux`, and `arm64-darwin` prebuilt binaries are all synced to the current source digest and verified by `.github/workflows/verify-session-scan-helper.yml` (unsupported or stale targets automatically fall back to JS, and incompatible exit-2 helpers are retired after one warning log).
- **No-progress inactivity fallback**: A 30 s helper-only inactivity timer runs only while waiting for the next parsed helper stream event or helper exit (paused during TS confirmation/ownership I/O and disarmed as soon as the helper exits), so neither streaming progress on slow disks nor slow TS confirmation I/O prematurely aborts a healthy helper; only a silent 30 s helper stall terminates the helper, logs a debug warning, and falls back to JS.
- **Concurrent PR #19163 coordination**: Both PRs touch `qwen-session-scan.rs`, `verify-session-scan-helper.yml`, `.github/workflows/.size-baseline`, and prebuilt binaries; keeping `search-sessions` self-contained in `qwen-session-scan.rs` minimizes conflict to the `main()` dispatch match arm and a binary rebuild after merge.
- **Symlink/FIFO safety**: Both Rust and JS tracks refuse symlinks, non-regular files (`O_NOFOLLOW | O_NONBLOCK` + `isFile()`), and `EUNVERIFIABLE` file identities fail-closed without re-opening by path.

## Validation Plan and Acceptance Criteria

1. **Unit & contract tests**:
   - All existing tests in `packages/core/src/services/sessionService.search.test.ts` pass both under default thresholds and forced through Rust (`QWEN_SESSION_SEARCH_MIN_FILES=0`) and forced through JS (`QWEN_DISABLE_RUST_SESSION_SEARCH=1`).
   - New `packages/core/src/services/session-search-scanner.test.ts` covering: dual-track parity across ASCII, CJK, emoji surrogate pairs, `U+0130`, Deseret supplementary case pairs, Greek final sigma (`Σ`/`σ`/`ς`), `U+0085` NEL non-whitespace vs `\uFEFF`/`\u3000` whitespace, multi-part whitespace collapse, `displayText` (`""` and non-empty), legacy trailing hook-context stripping, `subtype` skipping (`string` and `null`), duplicate/escaped `"type"` keys, `}{`-glued and `}GARBAGE{`-corrupt lines, lone UTF-16 surrogates in query and transcript, foreign-project filtering not starving `maxResults`, symlink/FIFO refusal without hanging, `AbortSignal` mid-scan cancellation, truncated/crashed helper fail-closed fallback to JS, and CLI query `-` flag injection safety.
2. **Real-world A/B parity & benchmark**:
   - Run `SessionService.searchSessionContent` against the real local `qwen-code/chats` directory (1,683 files, ~1.04 GiB top 200) across multiple queries (high-hit, partial-hit, zero-hit, CJK/Unicode) with Rust enabled vs `QWEN_DISABLE_RUST_SESSION_SEARCH=1`, asserting **100% deep equality** of returned `{ sessionId, snippet }[]` and recording wall-clock speedup.
3. **CI & repo gates**:
   - Extend `.github/workflows/verify-session-scan-helper.yml` with `search-sessions` committed-vs-rebuilt parity and symlink/FIFO security assertions, updating `.github/workflows/.size-baseline`.
   - `npm run build`, `npm run typecheck`, `npm run lint`, TS file-size ratchet, workflow budget/size gates, and affected Vitest suites all pass.

## Verified Results (Linux x64 Local Benchmark)

Measured on Linux x64 (`rustc 1.99.1`, Node.js v26.12.1) against the local `qwen-code/chats` directory (1,683 active sessions, top 200 files totaling 1,036.9 MiB, single file up to 216.0 MiB), asserting 100% `assert.deepStrictEqual` between Rust enabled and `QWEN_DISABLE_RUST_SESSION_SEARCH=1`:

| Query Class                                      | Hits | JS (Before) | Rust (After) | Speedup | Parity |
| ------------------------------------------------ | ---: | ----------: | -----------: | ------: | :----: |
| High-hit ASCII (`verify-pr`, `maxResults=20`)    |   20 |  1,173.7 ms |     113.0 ms |   10.4x | EXACT  |
| Common word early-stop (`test`, `maxResults=20`) |   20 |    168.5 ms |      45.8 ms |    3.7x | EXACT  |
| Medium-hit CJK (`过载诊断`)                      |    3 |  8,139.6 ms |     508.2 ms |   16.0x | EXACT  |
| Multi-word whitespace (`session  scanner`)       |    5 |  7,900.6 ms |     498.4 ms |   15.9x | EXACT  |
| Zero-hit full scan (1.04 GiB)                    |    0 |  8,856.0 ms |     499.8 ms |   17.7x | EXACT  |
