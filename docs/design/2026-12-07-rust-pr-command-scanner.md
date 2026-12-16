# Rust Dual-Track PR Command Scanner & Streaming Backfill Fallback (`scan-pr-commands`)

[English](2026-12-07-rust-pr-command-scanner.md) | [简体中文](2026-12-07-rust-pr-command-scanner.zh-CN.md)

- **Status:** Implemented (PR #19411, `d1af0a9d51b`)
- **Date:** 2026-12-07
- **Related PRs / Issues:** Follows PR #19011 (`qwen-session-scan` directory scanner), PR #19163 (transcript indexing), PR #19167 (cross-session content search), PR #19268 (per-platform optional native packages), PR #19318 (cold artifact scanning), PR #19321 & PR #19368 (usage replay and token ledger aggregation); parallel follow-up issues #19401, #19402, #19403

## Problem Statement

`POST /sessions/backfill-prs` (backed by `packages/cli/src/serve/routes/session-pr-backfill.ts` → `backfillWorkspaceSessionPrs`) scans every active and archived transcript in a workspace to discover `/review` and `/verify-pr` command invocations:

1. **Whole-file UTF-8 string buffering on the Node.js event loop:** `backfillWorkspaceSessionPrs` serially calls `await fs.readFile(path.join(dir, '${sessionId}.jsonl'), 'utf8')` and `raw.split('\n')` for every session in the workspace.
2. **Severe wall-clock latency and event-loop stalls on active workspaces:** On a real `qwen-code` workspace directory (**3,425 session JSONL files totaling 4.03 GiB**), the original `fs.readFile` + `split('\n')` loop takes **32,581.9 ms (~32.6 s)** and triggers **2,220.0 ms** maximum Node.js event-loop freezes due to V8 multi-hundred-MB string allocation, UTF-8 decoding, and GC pauses.
3. **Silent failure past V8's 512 MiB string ceiling:** Transcripts exceeding V8's ~512 MiB string limit fail inside `fs.readFile(..., 'utf8')` with `ERR_STRING_TOO_LONG` / `RangeError: Invalid string length`; the catch block swallows the error into `transcriptRaw = ''`, silently dropping PR bindings for large sessions.

## Goals

1. Cut workspace transcript PR-command scanning by **an order of magnitude** (measured **19.2x–20.6x**: 32,581.9 ms → 1,580.8–1,698.2 ms on 3,425 files / 4.03 GiB; **3,805.6 ms** across all 9,500 files / 13.85 GiB across every local project) while eliminating multi-second Node.js event-loop freezes (measured **2,220.0 ms → 2.4 ms** max lag).
2. Replace whole-file `fs.readFile(..., 'utf8')` on the JS fallback track with a **256 KiB chunked streaming scanner** (`extractPrCommandPromptsStreaming`) so fallback and non-binary platforms (e.g. Windows) never allocate whole-file strings, run **~2.2x faster** than `fs.readFile`, and handle `>512 MiB` transcripts cleanly.
3. Preserve **behavioral parity** on regular transcript files with `session-pr-backfill.ts` (while deliberately hardening against symlinks and FIFOs):
   - Rust extracts only candidate `/review` and `/verify-pr` prompt strings; TypeScript's `parsePrCommand` and `collectCommandPrNumbersFromPrompts` remain the sole authority for regex grammar, `--repo` / `-R` qualification, Aone vs GitHub URL handling, mention deduplication, and ordering.
   - Exact extraction of `system` (`subtype: 'slash_command'`, `systemPayload.phase === 'invocation'`, string `rawCommand`) and `user` (`message.parts[0].text` with JavaScript-falsy `functionResponse`), plus strict RFC 8259 trailing-comma rejection, the 16 KiB UTF-16 length guard, and Unicode/BOM leading whitespace check (`\s` excluding `U+0085`).
   - Deliberate fail-closed symlink / FIFO / non-regular file refusal on both tracks (unlike prior `fs.readFile`, symlinked transcripts intentionally stop contributing PR bindings), and per-file fail-closed fallback to streaming JS on edge cases (`>4 MiB` matching line, duplicate JSON keys, object-shaped `message.parts`, lone surrogates, deep nesting, invalid UTF-8) so both tracks produce identical bindings (with one re-scan on the Rust track for affected files).
4. Reuse the existing zero-dependency `qwen-session-scan` binary and per-platform packaging pipeline (`#19011`, `#19268`) with **zero new binaries or external crates**.

## Non-Goals

- Porting `parsePrCommand`, `--repo`/`-R` qualifier parsing, GitHub/Aone API resolution, or sidecar cap/eviction logic into Rust.
- Changing the live prompt-admission fast path (`options.liveCommand`), which already parses a single in-memory prompt without reading disk transcripts.
- Introducing a persistent on-disk PR-command index or altering `.pr.json` sidecar schemas.

## Proposed Solution

### 1. Rust Helper Subcommand: `scan-pr-commands`

Added `scan-pr-commands --files-stdin [--threads N]` to `packages/core/vendor/session-scan/src/qwen-session-scan.rs`:

- **Input:** Newline-delimited absolute transcript file paths on `stdin`.
- **Execution:** Work-stealing thread pool (`threads.clamp(1, 32).min(files.len())`, default `available_parallelism().clamp(2, 16)`). Each worker opens files with `open_regular_nofollow` (`SafeOpen::Skip` for missing files, symlinks, FIFOs, and non-regular files; `SafeOpen::Fallback` on unreadable metadata/I/O).
- **Streaming & O(1) chunk-level fast skip:** Reads in `64 KiB` buffers, splitting strictly on `\n` (`0x0A`) while tracking a sticky `line_has_marker` flag in O(1) per chunk (avoiding quadratic prefix re-scans on long marker-free records). When neither the 64 KiB chunk, its 10-byte boundary overlap with the pending prefix, nor `line_has_marker` indicates `/review` or `/verify-pr` (checked via SWAR `contains_bytes_anchored`), the scanner jumps directly past the chunk's final `\n` without per-line splitting or JSON parsing. Non-matching lines exceeding `4 MiB` are discarded with O(1) memory; matching lines exceeding `4 MiB` emit `status: "fallback"`.
- **Fail-closed JSON extraction:** Candidate lines are validated as UTF-8 and parsed with the existing zero-copy `JsonParser` (strictly rejecting trailing commas at every object level), checking `type === "system"` (`subtype === "slash_command"`, `systemPayload.phase === "invocation"`) and `type === "user"` (`message.parts[0].text` when `functionResponse` is JS-falsy: absent, `null`, `false`, `0`, `-0`, `""`). Duplicate keys, object-shaped `message.parts`, parser depth limits, `\u` escapes causing parse failures (e.g. lone surrogates), or non-finite numbers escalate per-file to `status: "fallback"`; truncated/invalid JSON lines are skipped (`Ok(None)`) matching JS `JSON.parse` `try/catch`. Extracted prompts are filtered by `encode_utf16().count() <= 16384` and BOM/Unicode-whitespace-trimmed prefix `/review` or `/verify-pr`.
- **Streaming NDJSON output:** Emits `{"version":1,"type":"header"}`, one immediately-flushed `{"type":"file","idx":N,"status":"ok"|"skip"|"fallback",...}` frame per file, and `{"type":"done"}`.

### 2. TypeScript Dual-Track Orchestrator & Streaming Fallback (`packages/core/src/services/pr-command-scanner.ts`)

- **`scanPrCommandsWithRust(filePaths)`:**
  - Respects `QWEN_DISABLE_RUST_PR_COMMAND_SCAN` and global `QWEN_DISABLE_RUST_SESSION_SCAN`.
  - Deduplicates paths and skips any path containing `\n` or `\r` (leaving them for streaming JS fallback).
  - Splits raw UTF-8 `Buffer` chunks on `0x0A` (`\n`) in O(n) with a true `64 MiB` byte cap (`MAX_STDOUT_LINE_BYTES`) instead of `readline.createInterface`, so raw `U+2028` / `U+2029` never bisect NDJSON frames, multi-byte UTF-8 split across chunks decodes intact, and ASCII/multi-byte frames share the same byte ceiling.
  - Reuses the shared 30 s inactivity watchdog (`createSessionScanInactivityWatchdog` / `MAX_EMPTY_STDOUT_LINES = 1024` in `session-scanner.ts`), logs helper `stderr` on protocol aborts and timeouts, enforces strict monotonic frame ordering (`header` → unique in-range `file` → `done`), permanent (`ENOENT`/`EACCES`/`ENOEXEC`/`EPERM` or exit `2`/`126`/`127`) vs transient error retirement, and raced `close(2)` non-retirement after protocol abort or timeout.
- **`extractPrCommandPromptsStreaming(filePath)`:**
  - Opens regular non-symlink files safely (`lstat` + `O_NOFOLLOW | O_NONBLOCK` + `fstat` dev/ino match) and streams `256 KiB` `Buffer` chunks with exact 10-byte cross-chunk tail-overlap tracking, chunk-level fast skipping, and a per-line cap matching V8's `buffer.constants.MAX_STRING_LENGTH` (~512 MiB).
  - Extracts candidate prompts using `extractPrCommandPromptFromLine`, matching original `JSON.parse` behavior on every valid line V8 can hold in a string (including >64 MiB single lines) while supporting `>512 MiB` multi-line transcripts in O(chunk) memory; if an individual marker-bearing line itself exceeds `MAX_STRING_LENGTH` (~512 MiB, also unparseable by `fs.readFile`), it logs a warning with the transcript path and byte count.

### 3. Route Integration (`packages/cli/src/serve/routes/session-pr-backfill.ts`)

- Refactors `collectCommandPrNumbers(raw)` into `collectCommandPrNumbersFromPrompts(prompts)` without altering `parsePrCommand`, mention accumulation, or URL form collection.
- In `backfillWorkspaceSessionPrs`, collects active and archived session entries first, shares `PR_COMMAND_MAX_LENGTH` from `pr-command-scanner.ts`, invokes `scanPrCommandsWithRust` once per workspace for all non-live transcripts, consumes `status === 'ok'` prompts directly, treats `status === 'skip'` as `[]` (logging the skipped path at debug), and falls back per-file to `extractPrCommandPromptsStreaming` on `fallback` or when Rust returns `null`.
- Removes whole-file `fs.readFile(..., 'utf8')` entirely.

## Measured Performance & Parity

Measured on a real developer workstation (`x64-linux`, Node.js, cold/warm page cache):

| Workload / Metric                                                    | Original `fs.readFile` + `split('\n')`      | Streaming JS Fallback (`256 KiB`) | Rust `scan-pr-commands`                    | Delta                              |
| -------------------------------------------------------------------- | ------------------------------------------- | --------------------------------- | ------------------------------------------ | ---------------------------------- |
| `qwen-code` workspace (3,425 files / 4.03 GiB)                       | `32,581.9 ms`                               | `14,652.3 ms` (`2.22x`)           | `1,580.8–1,698.2 ms`                       | **~20x faster (`19.2x–20.6x`)**    |
| Max Node.js event-loop freeze during scan                            | `2,220.0 ms`                                | bounded per 256 KiB chunk         | `2.4 ms`                                   | **925x lower stall**               |
| All local projects (9,500 files / 13.85 GiB, 750 matched)            | —                                           | —                                 | `3,805.6 ms` (`3.64 GiB/s`, `0` fallbacks) | —                                  |
| 3-way parity (all 750 matched files + 200 largest files = 950 files) | baseline                                    | `0` mismatches                    | `0` mismatches                             | **100% parity on 950-file corpus** |
| Isolated daemon E2E (`536.7 MiB` transcript + 5 sibling sessions)    | fails (`RangeError: Invalid string length`) | `2,748.5 ms` (`4/4` bound)        | `1,112.1 ms` (`4/4` bound, `2.47x`)        | **Unblocks `>512 MiB` sessions**   |

## Constraints & Acceptance Criteria

1. All 4 shipped `qwen-session-scan` binaries (`x64-linux`, `arm64-linux`, `riscv64-linux`, `arm64-darwin`) embed the exact source SHA-256 and pass `.github/workflows/verify-session-scan-helper.yml` (including Rust unit tests, Windows `x86_64-pc-windows-msvc` metadata check, and `scan-pr-commands` `--threads 1`/`--threads 4` parity, trailing-comma, duplicate-key/object-parts fallback, and symlink/FIFO assertions).
2. `packages/core/src/services/pr-command-scanner.test.ts` passes both binary-backed parity tests and binary-independent protocol/watchdog/retirement/UTF-8-chunking/frame-cap resilience tests (and skips the binary parity suite cleanly when `QWEN_DISABLE_RUST_PR_COMMAND_SCAN=1`).
3. `packages/cli/src/serve/routes/session-pr-backfill.test.ts` passes all tests (including dedicated `status: 'skip'` and dual-track `QWEN_DISABLE_RUST_PR_COMMAND_SCAN=1` cases) under both default (Rust-enabled) and `QWEN_DISABLE_RUST_PR_COMMAND_SCAN=1` (streaming JS) tracks, and `packages/cli/src/serve/process-env-guard.test.ts` stays green.
4. Real isolated daemon E2E (`POST /sessions/backfill-prs`) binds PRs identically across both tracks, including a `>512 MiB` transcript file where the prior `fs.readFile` implementation failed with `ERR_STRING_TOO_LONG`.
