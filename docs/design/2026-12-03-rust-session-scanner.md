# Rust Dual-Track Session Directory Scanner & Event-Driven Catalog Cache

[English](2026-12-03-rust-session-scanner.md) | [简体中文](2026-12-03-rust-session-scanner.zh-CN.md)

- **Status:** Implemented (PR #19011, commit `d98e19cb2b27`; follow-up hardening tracked in #19116)
- **Date:** 2026-12-03
- **Related Prior Art:** PR #18991 (`perf(lint): adopt Oxlint dual-track with ESLint concurrency and CI cache`), `packages/core/vendor/landlock-run/`

## Problem Statement

Production daemon traces (`~/.qwen/debug/daemon/daemon.log` and archived logs on a heavy developer workspace with 1,435 active `.jsonl` transcripts and 4,266 total files / 3.9 GB under `chats/`) show that persisted session directory scanning accounts for over 80% of total daemon request time:

- `GET /workspace/:ws/sessions`: P50 `5,000–8,000 ms`, P95 `8,571 ms`, max `20,431 ms` (61,813 s cumulative across sampled logs).
- `POST /sessions/recovery`: P50 `1,399 ms`, P95 `4,398 ms` because each member workspace first calls `SessionService.listAllProjectSessionIds('active')`, reading the first line of every `.jsonl` file sequentially.

Three compounding bottlenecks explain this latency:

1. **87% fallback rate in `readCatalogTranscript`:** Almost every real session writes a `41–53 KiB` `memory_catalog_snapshot` system record at line 4, immediately after `session_source` (line 0) and the first `user` prompt (lines 2–4). Because fewer than `MAX_PROMPT_SCAN_LINES` (`10`) complete lines fit inside the `64 KiB` (`LITE_READ_BUF_SIZE`) head window, `readCatalogTranscript` discards the parsed records and falls back to `readCatalogTranscriptFallback` (re-opening the file, re-reading the tail, streaming via `readline`, and `JSON.parse`-ing the 52 KiB snapshot). On the sampled 1,435-session directory, **1,248 sessions (87%)** hit fallback even though **1,209 (96.9%)** already had both a non-empty user prompt and a non-empty `session_source` inside the first `64 KiB`.
2. **Single-threaded V8 parsing bottleneck:** Even after eliminating ENOENT sidecar syscalls and raising Node.js file concurrency to 16, scanning 1,435 transcripts only improves from `2,248 ms` to `2,089 ms` (`1.1x`) while raising V8 heap delta to `67.2 MB`, because UTF-8 decoding and `JSON.parse` remain CPU-bound on the single V8 thread.
3. **2-second hard cache expiry:** `PersistedSessionListCache` expires every cached workspace snapshot unconditionally after `PERSISTED_SESSION_LIST_CACHE_TTL_MS = 2_000 ms`, causing periodic sidebar polls (e.g. every ~19 s) to re-scan unchanged directories repeatedly.

## Goals

- Cut full workspace session catalog scans (`listSessions({ forCatalog: true })`) and project ID enumeration (`listAllProjectSessionIds`) from multi-second latency to `< 100 ms` on 1,400+ session directories while keeping Node.js event-loop lag near baseline and V8 heap churn minimal.
- Preserve **100% behavioral and security parity** with the TypeScript implementation: `O_NOFOLLOW` symlink rejection, regular-file verification, TOCTOU size/mtime/ctime re-stat verification, managed-session fallback, `}{`-glued JSONL fallback, cursor ordering (`mtime desc, name asc`), project ownership checks, title/source precedence, and `AbortSignal` cancellation.
- Keep **zero third-party Rust crate dependencies** (pure Rust standard library, Edition 2021) so the helper builds offline in `< 1 s` with minimal supply-chain surface, mirroring `packages/core/vendor/landlock-run/`.
- Ensure **zero regressions** on platforms or environments without a prebuilt binary by retaining an improved JS fallback track (with the 87% `memory_catalog_snapshot` fallback bug fixed).
- Extend `PersistedSessionListCache` freshness from `2_000 ms` to `30_000 ms` when monitored by a non-persistent directory watcher (`fs.watch`) on non-macOS platforms or by asynchronous stat-based directory fingerprinting on macOS, failing closed back to `2_000 ms` whenever monitoring is unavailable, exceeds the `50,000`-file fingerprint cap, or reports an error.

## Non-Goals

- Replacing `SessionTranscriptReader.buildIndex` for single large transcripts (`turn-index` / `load` / `transcript`) — tracked separately because SHA-256 hashing accounts for 40–50% of its cost and requires a hashing strategy change (e.g., `blake3`).
- Replacing `searchSessionContent` or `WorkspaceFileSystem.glob` with `ripgrep` — tracked separately.
- Introducing a persistent SQLite metadata index or background daemon indexing thread in this slice.
- Changing any public REST or ACP response schema.

## Proposed Architecture

### 1. JS Fast-Path Fix (`readCatalogTranscript` / `readCatalogHeadWindow`)

In `packages/core/src/services/sessionService.ts` (`readCatalogTranscript` / `hasSufficientCatalogHead`) and `packages/core/src/services/session-scanner.ts` (`readCatalogHeadWindow`), when `!headComplete && records.length < MAX_PROMPT_SCAN_LINES`, keep the single-open fast path if all catalog-relevant head metadata is already resolved:

- `records.length > 0`, AND
- `this.extractFirstPromptFromRecords(records) !== ''` (first non-empty user prompt found), AND
- `this.extractCreationMetadataFromRecords(records).sourceType !== undefined` (non-empty `session_source.sourceType` already found).

Rationale: `records[0]` provides `sessionId`/`cwd`/`timestamp`/`gitBranch`; built-in sub-session creation writes `parent_session` at session creation before the first user prompt (note: when both the first user prompt and a non-empty `session_source` already appear inside the initial `64 KiB` window, the fast path stops at `64 KiB`, so non-standard transcripts that write `parent_session` only _after_ a `> 64 KiB` snapshot following an in-window `session_source` remain outside the `64 KiB` early-complete assumption; when `session_source` or `prompt` is _not_ yet resolved inside the first `64 KiB`, bounded continuation scans all lines through `MAX_PROMPT_SCAN_LINES` or EOF up to `MAX_CATALOG_HEAD_BYTES` and therefore preserves any post-snapshot `parent_session` and `session_source`); `extractCreationMetadataFromRecords` keeps the first `parent_session` and first `session_source`; `extractFirstPromptFromRecords` keeps the first non-empty user prompt; `custom_title` is already scanned from the tail (then the initial `64 KiB` head window); and `goalObjective` is omitted when `forCatalog: true`.

When `records.length > 0` inside the initial `64 KiB` window, `< MAX_PROMPT_SCAN_LINES` complete lines were read, and early-complete metadata (`prompt` + non-empty `sourceType`) is not yet resolved (for example, ordinary sessions without `session_source` whose early `attribution_snapshot` or `memory_catalog_snapshot` pushes the first `10` records past `64 KiB`), `readCatalogHeadWindow` in `packages/core/src/services/session-scanner.ts` continues scanning forward on the already-open handle up to `MAX_CATALOG_HEAD_BYTES` (`1 MiB`) until `MAX_PROMPT_SCAN_LINES` (`10`) lines or EOF is reached (reusing the `128 KiB` combined buffer without extra disk reads when `size <= 128 KiB`, or reading incremental `64 KiB` chunks split on raw line-break bytes for larger files). Files where line 0 exceeds `64 KiB`, where `MAX_CATALOG_HEAD_BYTES` (`1 MiB`) is reached before `MAX_PROMPT_SCAN_LINES` or EOF, or where any scanned line is malformed/glued/managed still fall back cleanly to `readCatalogTranscriptFallback`.

### 2. Pure-Stdlib Rust Helper (`packages/core/vendor/session-scan/`)

Following the `packages/core/vendor/landlock-run/` layout:

- Source: `packages/core/vendor/session-scan/src/qwen-session-scan.rs`
- Build script: `scripts/build_session_scan.mjs`
- Prebuilt binaries: `packages/core/vendor/session-scan/<arch>-<platform>/qwen-session-scan[.exe]` (shipping `x64-linux`, `arm64-linux`, `riscv64-linux`, and `arm64-darwin`; other platforms automatically fall back to the JS track until built in CI/release).
- Packaging & permissions:
  - `scripts/copy_bundle_assets.js` already copies `packages/core/vendor/` to `dist/vendor/`.
  - `packages/core/scripts/postinstall.js` and `packages/cli/src/utils/managed-npm-update.ts` restore `0o755` executable bits on `vendor/session-scan/*/qwen-session-scan` (and clear macOS quarantine when applicable), with lazy self-healing in `resolveSessionScanner()`, and `scripts/check-release-tarball-exec-bits.mjs` enforces `0111` in packed release tarballs.
  - `scripts/build_session_scan.mjs` stamps each compiled helper with `QWEN_SESSION_SCAN_SOURCE_SHA256` (printed via `--source-sha256`) and remaps local checkout/home paths via `--remap-path-prefix`. `.github/workflows/verify-session-scan-helper.yml` rebuilds `x64-linux`, `arm64-linux`, `riscv64-linux` (cross-compiled static musl tested via `qemu-riscv64`), and `arm64-darwin`, checks `--source-sha256` against committed `qwen-session-scan.rs`, and verifies committed vs rebuilt behavioral parity on security/edge fixtures.

#### CLI Subcommands & Wire Protocol

The helper accepts only read-only directory paths and bounded numeric options, writing a single JSON object to stdout:

1. `qwen-session-scan scan-catalog <chats_dir> [--threads N] [--max-files N] [--cursor-mtime M] [--cursor-inclusive]`
   - Lists `<chats_dir>` once, filters filenames matching `/^[0-9a-fA-F-]{32,36}\.jsonl$/`, collects existing `*.title.json` filenames in a `HashSet`, stats matching `.jsonl` files, sorts by `(mtimeMs desc, name asc)`, applies optional cursor bound (`mtime < cursorMtime`, or `mtime <= cursorMtime` when `--cursor-inclusive` is passed so TypeScript applies the exact `localeCompare` tie-break across equal-mtime boundary groups), and processes entries in parallel with `std::thread::scope`.
   - For each file:
     - Refuses symlinks and non-regular files (`lstat` + Unix `O_NOFOLLOW | O_NONBLOCK` + `fstat` `is_file()` + `dev/ino` match) -> emits `status: "skip"` so TS never reopens a symlink through the legacy path.
     - Empty files -> `status: "skip"`.
     - Reads head `64 KiB` (or full file when `<= 128 KiB`), strictly validates up to `MAX_PROMPT_SCAN_LINES` (`10`) complete single-object JSON lines:
       - Any parse failure, trailing non-whitespace tokens (`}{` glued line), missing `sessionId`/`cwd`, line 0 exceeding `64 KiB`, or managed first record (`subtype == "managed_session_header_v1"` or `type == "system" && subtype == "session_execution_engine" && systemPayload.engine == "managed"`) -> emits `status: "fallback"`.
       - Incomplete head (`size > 64 KiB`, `1..9` complete lines) without both non-empty prompt and non-empty `sourceType` -> continues reading forward on the already-open fd up to `MAX_CATALOG_HEAD_BYTES` (`1 MiB`) until `MAX_PROMPT_SCAN_LINES` (`10`) lines or EOF is reached (keeping `head_title` strictly within the initial `64 KiB` window to match `readSessionTitleInfoFromFileSync`); emits `status: "fallback"` if `MAX_CATALOG_HEAD_BYTES` is reached before `MAX_PROMPT_SCAN_LINES` or EOF, or if any continued line fails strict validation.
     - Reads tail `64 KiB + 1` bytes (when `size > 128 KiB`) to preserve the preceding-byte boundary check.
     - Re-stats open fd (`size`, `mtime` nanos, and Unix `ctime` nanos); any change mid-read -> emits `status: "fallback"`.
     - Extracts `sessionId`, `cwd`, `startTime`, `gitBranch`, `parentSessionId`, `sourceType`, `sourceId`, `promptText` (matching `displayText` / `message.parts[].text` precedence), `customTitle`, `titleSource`, and optional `.title.json` sidecar fields (opened via `open_regular_nofollow` so FIFO/symlink sidecars are refused) when `promptText` or `customTitle` is absent. Missing `timestamp`, non-string `gitBranch`, or lone UTF-16 surrogates in tail `custom_title` escalate to `"fallback"`, and zero-byte transcripts return `null` on JS and `"skip"` on Rust (`catalogReadFallbacks = 0` on both tracks).
   - Emits `{ "version": 1, "truncated": boolean, "entries": [...] }`.

2. `qwen-session-scan scan-project-ids <chats_dir> [--threads N] [--max-files N]`
   - Lists `<chats_dir>` matching `/^[0-9a-fA-F-]{32,36}\.jsonl$/`, sorts ascending by filename, caps at `maxFiles` (`10,000`), opens with `O_NOFOLLOW | O_NONBLOCK`, parses the first non-empty line in parallel, and emits `{ "version": 1, "entries": [{ "name", "status", "sessionId", "cwd" }] }`.

#### TypeScript Integration (`packages/core/src/services/session-scanner.ts` & `sessionService.ts`)

- **Dual-track ownership split:** Rust performs only parallel filesystem I/O and bounded JSON metadata extraction. TypeScript remains the single authority for:
  - `sessionBelongsToCurrentProject(sessionId, cwd, signal)` (project hash, `worktreeRoot`, `.qwen/worktrees` inference, runtime status fallback)
  - `excludeSourceTypes` filtering
  - `truncateTitleForList` (code-point safe truncation)
  - title sidecar reading and validation (`readSessionTitleSidecar` uses `openSyncNoFollow(..., { nonBlocking: true })` + `fstatSync(fd).isFile()` so fallback and JS paths also refuse symlinks and FIFOs; validates `version === 1`, `MAX_DISPLAY_NAME_CHARS`, allowed sources)
  - cursor formatting (`formatSessionCursor`) and pagination — `listSessionsWithRustCatalog` requests `MAX_FILES_TO_PROCESS + 1` (`10,001`) entries from Rust so it can inspect the boundary pair: if the `10,000`th and `10,001`st entries share the same `mtimeMs` (meaning Rust's byte-order truncation `'B' < 'a'` may split an equal-mtime group differently from JS `localeCompare` `'a' < 'B'`), TypeScript delegates that page cleanly to the JS path so pagination never skips entries; otherwise the top `10,000` set is identical under both orders and stays on the Rust fast path.
  - legacy fallback (`readCatalogTranscriptFallback` / `jsonl.readLines`) for every `"fallback"` entry
- **Small-directory bypass threshold:** When a directory has fewer than `RUST_SCAN_MIN_FILES` (`32`) session files, stay on the in-process JS fast path to avoid subprocess spawn latency on small workspaces (overrideable via `QWEN_SESSION_SCAN_MIN_FILES` for testing).
- **Kill-switch & override:** `QWEN_DISABLE_RUST_SESSION_SCAN=1` disables the Rust track; `QWEN_SESSION_SCAN_BIN` overrides binary lookup. Any spawn/exit/JSON validation error returns `undefined` and transparently falls back to JS (caching permanent missing/unexecutable binary failures).
- **Transient-failure cooldown & external `SIGKILL` circuit breaker:** Transient cooldown is scoped per `(resolvedBinary, subcommand, targetDir)` (bounded map, max `256` entries) so sibling workspaces or `scan-project-ids` calls cannot clear a slow directory's `scan-catalog` cooldown. After `2` consecutive transient failures (`killed`/`signal`, `ENOBUFS`, `ERR_CHILD_PROCESS_STDIO_MAXBUFFER`, or `ETIMEDOUT`), scans short-circuit to the JS path for `60 s`. When the cooldown expires, an owner-token guard admits at most one concurrent probe (preventing stampedes and ignoring stale pre-cooldown in-flight completions): a successful probe clears the state; a probe ending in a transient or unclassified non-zero error immediately re-arms the `60 s` cooldown; a synchronous exec throw or caller `AbortSignal` releases the probe slot without arming cooldown. Separately, if a binary suffers `2` consecutive external `SIGKILL` exits with empty stdout (without caller abort or internal timeout/protocol abort — e.g. macOS EDR / Gatekeeper blocking an ad-hoc-signed helper), that resolved binary path is permanently retired into `failedBinaryPaths` for the remainder of the process lifetime (clearing all transient entries for that binary, emitting a warning log, switching all callers directly to JS, and flipping `inspectSessionScannerHealth().available` to `false`); a single empty-stdout external `SIGKILL` followed by a healthy exit or any non-qualifying failure (non-`SIGKILL` exit, partial-stdout `SIGKILL`, internal timeout, or protocol abort) resets the streak. Permanent spawn errors clear all transient entries for that binary; caller aborts never count toward cooldown or retirement.
- **Cancellation:** Passes `AbortSignal` to `execFile`, killing the helper on abort and rethrowing `signal.reason`.

### 3. Event-Driven `PersistedSessionListCache`

In `packages/cli/src/serve/server/persisted-session-list-cache.ts` and `session-list.ts`:

- Keep the existing `ttlMs = 2_000 ms` contract unchanged when no `watchDir` is supplied or when watching fails.
- Add optional `watchedTtlMs` (`30_000 ms` in `session-list.ts`) and optional `watchDir` on `lookup(scope, loader, { signal, watchDir })`.
- Attach a non-persistent `fs.watch(watchDir, { persistent: false })` **before** starting `loader` on non-macOS platforms, paired with stat-based directory fingerprinting (and on macOS `darwin`, skip `fs.watch` and rely solely on stat-based directory fingerprinting because libuv multiplexes directory `fs.watch` handles onto one shared FSEvents CFRunLoop thread and synchronously blocks the JS main thread in `uv_sem_wait()` during `FSWatcher.close()`, which can freeze multi-workspace daemons for minutes whenever `fseventsd` slows down):
  - Only events for relevant filenames (`*.jsonl` excluding `*.ledger.jsonl`, `*.title.json`, `path.basename(watchDir)`, or `filename === null`) trigger invalidation; once cached (`cache_hit`), noisy writes to `.ledger.jsonl`, `.prompt-time.json`, or atomic `.artifacts.json` do not thrash the catalog cache (on watcherless macOS, if a directory-entry timestamp change happens during the short window while a scan is actively running, the cache conservatively skips installing that snapshot and coalesces concurrent lookups into a single deferred follow-up rescan so transient ABA create+delete sessions cannot be pinned for `30 s`).
  - Within `ttlMs` (`2_000 ms`) of the last verification, each `cache_hit` runs an asynchronous single-flighted directory freshness check off the main thread (`fs.promises.stat(watchDir)` + `fs.promises.readdir(watchDir)` relevant-filename membership/count check, skipping per-file `lstat` once the directory timestamp has settled past the 50 ms coarse-clock tick and has not moved; whenever the directory clock changes or has not yet settled past the coarse tick, verifies bounded-concurrency `fs.promises.lstat` stamps (`ino`, `size`, `mtimeMs`, `ctimeMs`) so atomic `.artifacts.json` updates stay cached while atomic `.title.json` replacements invalidate immediately even alongside new `.ledger.jsonl` files).
  - Once `ttlMs` (`2_000 ms`) elapses while under `watchedTtlMs` (`30_000 ms`), the next lookup runs an asynchronous bounded-concurrency relevant-file `lstat` fingerprint check (`ino`, `size`, `mtimeMs`, `ctimeMs`, counting relevant filenames in memory before any `lstat` and failing closed to `2_000 ms` above `50,000` relevant files with zero `lstat` calls while retaining the directory `(dev, ino)` identity so replacing an oversized directory still invalidates immediately), catching external in-place appends without opening or parsing any transcript and refreshing `lastVerifiedAt` when unchanged.
  - Pre-scan vs post-scan fingerprint comparison (including scan-start directory `(mtimeMs, ctimeMs)` checks on watcherless macOS paths to block ABA create-then-delete transient sessions), in-flight starting-fingerprint, `stat_failed`, and directory-identity checks before `single_flight` coalescing (immediately launching a fresh scan on confirmed relevant changes or when a `stat_failed` directory becomes readable again, while coalescing directory-timestamp-only updates such as mid-scan `.artifacts.json` rewrites or persistent same-inode `stat_failed` errors into one deferred follow-up rescan after the active scan settles), and `slot.generation` bumps prevent both installing stale snapshots and joining stale in-flight scans without parallel scan storms.
  - Row-level sidecar metadata (`PersistedSidecarLoad`: `.artifacts.json`, `.pr.json`, `.goal.json`, `.worktree.json`, `.ledger.jsonl`) keeps an independent `PERSISTED_SIDECAR_TTL_MS = 2_000 ms` TTL so displayed rows refresh external sidecar updates every `2 s` without rescanning transcripts.
  - On platforms where native `fs.watch` is active, same-directory file mutations (including external creates/appends/renames/unlinks, `.title.json` replacements, mid-scan changes, and explicit `invalidate()`) invalidate the cached snapshot while reusing the active `fs.watch` handle on the same directory `(dev, ino)` to avoid churn. Replacing or deleting the watched directory itself (inode change or `ENOENT`), omitting/changing `watchDir`, watcher errors, eviction, `cache.clear()`, or an idle timeout (`watchedTtlMs`, armed once when the slot first becomes idle and not extended by subsequent background writes or `invalidate()` calls without a follow-up `lookup()`) cleanly closes and rebinds or releases the watcher.
  - Any watcher `error` or `fs.watch` failure closes the watcher and fails closed to the `2_000 ms` `ttlMs`; all watchers close cleanly on slot expiry, eviction, or `cache.clear()`.

## Design Decisions & Rationale

| Decision                     | Chosen Approach                                                                                                      | Rationale                                                                                                                                                                                                                                                                 |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Distribution format          | `vendor/session-scan/` single binary CLI                                                                             | Matches `vendor/landlock-run/` and `vendor/ripgrep/`; zero external crates; `copy_bundle_assets.js` already copies `vendor/`; no `napi-rs` toolchain or native ABI coupling across Node versions.                                                                         |
| Where business rules live    | Stay in TypeScript; Rust returns raw extracted fields                                                                | Prevents semantic drift on project hashing, worktree roots, surrogate-pair truncation, managed sessions, and `}{` corruption recovery.                                                                                                                                    |
| Small-directory threshold    | `RUST_SCAN_MIN_FILES = 32`                                                                                           | Subprocess spawn takes `~3–5 ms`, whereas reading `< 32` files in-process after the fallback fix takes `< 3 ms`.                                                                                                                                                          |
| Cache invalidation mechanism | Non-persistent `fs.watch` (non-macOS) + stat-based directory fingerprinting (all platforms; sole mechanism on macOS) | Zero new dependencies, captures external creates/renames/deletes AND in-place appends across Linux/macOS/Windows with `30 s` ceiling and `2 s` fail-closed fallback, while avoiding macOS libuv FSEvents `FSWatcher.close()` main-thread `uv_sem_wait()` stalls entirely. |

## Constraints & Risks

- **Prebuilt binary coverage:** `x64-linux`, `arm64-linux`, `riscv64-linux`, and `arm64-darwin` are built and vendored (with `riscv64-linux` distributed via `@qwen-code/native-linux-riscv64`); macOS `x64-darwin` and `x64-win32` automatically use the improved JS track until built in CI/release with `scripts/build_session_scan.mjs`.
- **JSON escape & Unicode fidelity:** Rust must accurately decode JSON escapes including `\uXXXX` UTF-16 surrogate pairs (e.g., emoji in prompts/titles) so output matches `JSON.parse` byte-for-byte.
- **Platform `O_NOFOLLOW` constants:** Linux `aarch64` uses `O_NOFOLLOW = 0x8000` (`0o100000`) while Linux `x86_64` and `riscv64` use `0x20000` and macOS uses `0x0100`; compile-time `#[cfg]` definitions plus `lstat`/`fstat` `dev/ino` verification guard all targets.
- **inotify / watcher limits (non-macOS):** On Linux and Windows, using one non-recursive watcher per cached workspace `chats/` directory (and closing it upon expiry/eviction) keeps fd/watch usage negligible, and any `EMFILE`/`ENOSPC` error fails closed to the `2 s` TTL. On macOS (`darwin`), `PersistedSessionListCache` creates zero `fs.watch` handles per cached `chats/` directory, eliminating libuv FSEvents `FSWatcher.close()` main-thread `uv_sem_wait()` stalls.
- **macOS in-place append visibility bound:** Because macOS relies on stat-based directory fingerprinting without `fs.watch`, external out-of-process in-place appends to an existing transcript without a directory-entry change are detected after the `2_000 ms` revalidation window rather than via immediate FSEvents callbacks (daemon-local writes and external creates/renames/deletes/atomic `.title.json` replacements/directory replacements still invalidate immediately).

## Validation Plan & Acceptance Criteria

1. **Unit & contract tests:**
   - `packages/core/src/services/session-catalog-read.test.ts`: existing suite passes unchanged, plus new regression test proving a 52 KiB `memory_catalog_snapshot` at line 4 stays on the single-open fast path (`catalogReadFallbacks === 0`).
   - `packages/core/src/services/session-scanner.test.ts`: direct parity tests comparing Rust vs JS on CRLF, Unicode/CJK/emoji surrogate pairs, `displayText: ""`, `memory_catalog_snapshot`, legacy empty `sourceType`, `}{`-glued lines, managed headers/owners, symlink `O_NOFOLLOW` skip without reopen, TOCTOU growth fallback, `AbortSignal`, cursor pagination, missing binary fallback, and `listAllProjectSessionIds`.
   - `packages/cli/src/serve/server/persisted-session-list-cache.test.ts`: existing watcher-seam tests pass across all platforms (the real-`fs.watch` idle-reclaim test is skipped on `darwin` via `it.skipIf(process.platform === 'darwin')`, while the fake-timer harness covers idle reclamation on all platforms), plus tests for `darwin` fingerprint-only `30 s` freshness with zero `fs.watch` calls, non-`darwin` default `fs.watch` attachment, watcherless ABA create+delete rejection, async freshness beyond `5,000` relevant files with zero sync filesystem calls, oversized (`> 50,000` files) directory `(dev, ino)` identity preservation with zero `lstat` calls, single-flight async revalidation with waiter-abort isolation, coarse-tick same-timestamp invalidation, `stat_failed` (`EACCES` / mid-capture vanish) revalidation and shared retry, mid-scan atomic `.artifacts.json` coalesced follow-up rescans with first-wins settlement on late caller abort, fail-closed on watcher error, and watcher cleanup on expiry/clear/eviction.
2. **Real-data parity & performance verification:**
   - Run compiled `SessionService.listSessions({ forCatalog: true, size: 10_000 })` and `listAllProjectSessionIds('active')` on the local 1,435-session `qwen-code/chats` directory with Rust enabled vs disabled (`QWEN_DISABLE_RUST_SESSION_SCAN=1`): assert **deep equality** across every returned item/ID and confirm multi-fold wall-time improvement.
3. **Repo gates:**
   - `npm run build`, `npm run typecheck`, `npm run lint`, and affected Vitest suites pass with zero errors.
