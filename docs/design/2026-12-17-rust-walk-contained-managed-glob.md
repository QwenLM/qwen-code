# Rust `walk-contained` Operator for Managed Session `GlobTool`

[English](2026-12-17-rust-walk-contained-managed-glob.md) | [简体中文](2026-12-17-rust-walk-contained-managed-glob.zh-CN.md)

- **Status:** Implemented; S3 (2026-12-19) extends prebuilt coverage to `x64-darwin`/`x64-win32` and removes the per-child `canonicalize` (source digest `59150ae60f7a`; `arm64-*`/`x64-darwin`/`x64-win32` binaries pending CI backfill — see [S3 design](2026-12-19-rust-session-scan-s3-targets-review.md))
- **Date:** 2026-12-17
- **Baseline commit:** `4c2fcd2aeec5bc9842a42b69106b2248897a41ae`

---

## 1. Problem Statement & Current State

PR #19840 accelerated ordinary `GlobTool` calls via `ripgrep --files` (`packages/core/src/tools/glob-native.ts`), leaving two constrained paths intentionally on pure JavaScript:

1. **`containmentRoot !== undefined`** (Managed Sessions and confined workspaces): `buildNativeWalkPlan` explicitly returned `null` because `ripgrep --files` cannot enforce canonical `containmentRoot` bounds, omits symlinks (breaking `glob`'s in-root listing of outward symlinks such as `session/peek` or venv `bin/python`), and lacks per-entry `lstat` `mtimeMs`.
2. **`executionTimeoutMs !== undefined`** (Managed Session runtime uses `new GlobTool(config, { containmentRoot: directory, executionTimeoutMs: 5_000 })`): `GlobToolInvocation.globInDirectory` unconditionally spawned a fresh Node.js `worker_threads.Worker` (`glob-search-worker.js`) executing JS `globStream` + synchronous `FileDiscoveryService` traversal.

On large repositories (~24,800 tracked/unignored files plus large ignored `node_modules`/`.git`/`dist` subtrees), every Managed `GlobTool` call therefore pays:

- Cold `worker_threads.Worker` startup (~65–80 ms even for a 4-file `*.json` query);
- Single-threaded JS filesystem traversal (`globStream`) plus synchronous `realpathSync` / `GitIgnoreParser` overhead (~950–1,300 ms for `**/*.ts`, `**/*session*`, and `**/*.nonexistent`).

---

## 2. Goals & Scope Boundaries

### Goals

- Add a zero-dependency Rust `walk-contained` operator to `packages/core/vendor/session-scan` (both standalone CLI subcommand and persistent `worker` op advertised in `WORKER_CAPABILITIES`, reusing the shared `thread_pool.rs` worker pool).
- Wire `GlobToolInvocation.globInDirectory` (`packages/core/src/tools/glob.ts` + focused `packages/core/src/tools/glob-contained-native.ts`) so `containmentRoot` and `executionTimeoutMs` calls execute via Rust `walk-contained` first, while transparently falling back to JS (`searchGlobDirectory` / `glob-search-worker`) on unsupported patterns, non-UTF-8 paths, or missing/legacy binaries.
- Preserve 100% of `glob-search.ts` containment invariants, symlink semantics, ignore semantics, `entryLimit` N vs N+1 truncation semantics, `executionTimeoutMs` hard deadlines, and `AbortSignal` cancellation semantics.
- Keep main-thread `monitorEventLoopDelay` bounded via cooperative 4 ms stream-drain yielding so TUI/Web Shell/HTTP servers stay responsive.

### Non-Goals & Strict Boundaries

- Ordinary CLI `GlobTool` calls (`containmentRoot === undefined && executionTimeoutMs === undefined`) stay on `glob-native.ts` (`ripgrep --files`) unchanged.
- `packages/cli/src/llm.tsx`, `packages/cli/src/serve/managed-runtime-attestation-worker.ts`, `.github/workflows/verify-session-scan-helper.yml`, and `scripts/release-packages.mjs` are untouched in this slice.
- `packages/core/vendor/session-scan/Cargo.toml` remains strictly zero external dependencies.

---

## 3. Proposed Solution & Design Decisions

### 3.1 Rust `walk-contained` Operator (`packages/core/vendor/session-scan/src/walk_contained.rs`)

#### CLI & Worker Interface

Subcommand and persistent worker op name: `walk-contained`.

```text
qwen-session-scan walk-contained
  --search-dir <abs>
  [--containment-root <abs>]
  [--project-root <abs>]
  [--respect-git-ignore]
  [--ignore-file <abs>]...
  [--skip-dir-name <name>]...
  [--max-depth <n>]
  [--max-entries <n>]
  [--threads <n>]
  [--fallback-on-dir-symlink]
```

- `worker.rs` adds `"walk-contained"` to `WORKER_CAPABILITIES` and routes requests through `runtime.acquire_task_threads(parsed.threads)` and `walk_contained_to_writer(..., &mut output_sink, &cancel)`.
- Parallel directory traversal uses a work-stealing `VecDeque<DirWorkItem>` coordinated by `Mutex` + `Condvar` (10 ms poll for prompt cancel responsiveness) on top of `thread_pool::parallel_workers`, inheriting the caller-helps deadlock-freedom guarantee.

#### Containment & Symlink Invariants (1:1 parity with `glob-search.ts`)

1. **Root canonicalization & escape rejection:** When `--containment-root` is set, both `containment_root` and `search_dir` are canonicalized (`fs::canonicalize`). If `!canonical_search.starts_with(&canonical_root)` (component-wise check, immune to sibling prefix collisions such as `/session-2` vs `/session`), zero entries are emitted and the done frame carries `"escaped":true`.
2. **Never descend into directory symlinks:** Every directory entry is inspected with `fs::symlink_metadata` (`lstat`). Only genuine directories (`ft.is_dir() && !ft.is_symlink()`) are enqueued for recursion (blocking both symlink escapes and directory symlink loops). Their paths are canonical by induction — the root is canonicalized once and each descended child is a real directory joined onto a canonical parent — so a `starts_with(&canonical_root)` prefix check preserves containment without a per-child `fs::canonicalize()` (S3 removed that re-resolution, which cost O(depth) extra syscalls per directory on the hot path). With `--fallback-on-dir-symlink`, encountering an inward symlinked directory that JS `glob` can traverse aborts the walk with `{"version":1,"kind":"unsupported","reason":"dir_symlink"}` so TypeScript falls back to JS instead of returning an incomplete set.
3. **Preserve regular files and symlink entries themselves:** Non-directory entries (regular files, outward file/directory symlinks such as `session/peek` or venv `bin/python`, inward symlinks, dangling symlinks) are admitted because their parent directory's canonical path is already verified inside `canonical_root`. Each entry carries its `lstat` `mtimeMs` directly (avoiding per-entry `lstat` calls in Node.js).
4. **Unreadable subdirectories:** `fs::read_dir` errors (e.g., `0o000` directories) are skipped silently without aborting sibling subtrees.
5. **Non-UTF-8 fail-closed fallback:** Any entry name where `OsStr::to_str()` returns `None` immediately signals stop across workers and emits `{"version":1,"kind":"unsupported","reason":"non_utf8_path"}` so TypeScript transparently falls back to JS for the entire query.

#### Sound Conservative Ignore Directory Pruning

Large workspaces contain hundreds of thousands of ignored entries under `.git`, `node_modules`, `dist`, `target`, and `.qwen/worktrees`. To avoid enumerating ignored subtrees while guaranteeing zero false-positive pruning:

- **Independent OR chains:** Git rules (`.git`, `.git/info/exclude`, plus top-down nested `.gitignore` files stored in an immutable `Arc<IgnoreLayer>` persistent stack) form one chain; each root `--ignore-file` (`.qwenignore`, `.agentignore`, `.aiignore`, or `customIgnoreFiles`) forms its own independent root chain, matching `FileDiscoveryService` OR semantics.
- **Directory-only pruning with authoritative TS post-filter:** Rust only prunes directories and never drops files on file-level rules; every pattern-matched candidate still passes authoritative `FileDiscoveryService.filterFiles` in TypeScript.
- **Fail-open soundness guard:** Matching uses ASCII case-insensitive comparison (matching JS `ignore@7` default `ignorecase: true`) with O(P \* S) DP segment matching (trailing `/**` requires `>= 1` segment, matching `ignore@7`). Any rule containing `[` (where `[!a]` diverges between git and `ignore@7`), `\`, `\t`, non-ASCII bytes, empty segments, or partial `**` segments, as well as any symlinked/unreadable/oversized (`> 2 MiB`) `.gitignore` file, never prunes positively and conservatively emits `NegateAll` when negated/opaque.

#### Streaming Wire Protocol & Cooperative Cancellation

- **Fast unquoted entry line:** `rel/posix/path\tmtimeMs\n` when `rel_path` does not start with `[` or `{` and contains no `\t`, `\n`, or `\r`. Avoiding double quotes eliminates ~50,000 `\"` escape sequences inside persistent worker `chunk` frames and eliminates per-line `JSON.parse` in Node.js.
- **JSON fallback entry line:** `["<escaped>",mtimeMs]\n` for paths starting with `[` or `{` (e.g., Next.js `[id].tsx`) or containing `\t`, `\n`, or `\r`.
- **Control frames (always `{`-prefixed JSON objects):**
  - Normal completion / `--max-entries` cap: `{"version":1,"kind":"done","truncated":<bool>,"emitted":<usize>}` (plus optional `"escaped":true`).
  - Unsupported non-UTF-8 path: `{"version":1,"kind":"unsupported","reason":"non_utf8_path"}`.
- **Early stop & cancel:** Output flushes every 16 KiB so TypeScript can stop immediately at `entryLimit + 1`. On `cancel` or `BrokenPipe`, traversal terminates promptly without emitting a `done` frame.

### 3.2 Core TypeScript Integration (`glob-contained-native.ts` & `glob.ts`)

- **Worker-first execution (`session-scanner-worker.ts` + `glob-contained-native.ts`):** Adds `'walk-contained'` to `SessionScannerWorkerOp`. When persistent worker mode is active (`isSessionScannerWorkerEnabled()`), calls `tryOpenWorkerBackedChild({ op: 'walk-contained', ... })`; otherwise runs one-shot `spawn(binaryPath, ['walk-contained', ...])`.
- **Pattern & symlink pre-checks:** Reuses `prepareNativeGlobPattern` (`glob-native.ts`) to compile `Minimatch` once, derive `maxDepth`, and route climbing/dot-relative/absolute/over-expanded patterns to JS. Literal directory prefixes are resolved case-insensitively through directory listing using Unicode simple case folding (`/iu`, matching `minimatch` `nocase: true`, not lowercase equality): ambiguous case-variant siblings and inward symlinked prefixes (or any symlinked prefix when uncontained) fall back to JS, while an unambiguous outward symlink prefix (`peek/**/*`) stays on the fast native path and returns empty. Passes `--fallback-on-dir-symlink` whenever a directory segment is a wildcard, follows `**`, or is a non-leading `**` even when only the final segment remains (`a/**/*.ts`, `{a,top}/**/*.ts`); leading/trailing globstars (`**/*.ts`, `a/**`) keep JS parity without the flag. Because the Rust signal is pattern-free, any inward directory symlink anywhere in the walk makes a traversal-capable pattern fall back to JS for that query; repositories with no tracked directory symlinks keep the native fast path.
- **Strict `executionTimeoutMs` & `AbortSignal` enforcement:** A single deadline timer spans worker handshake and stream consumption. On timeout or outer abort, streams are resumed (preventing paused `PassThrough` backpressure from stalling `WorkerChildAdapter` close), the child/request is terminated immediately (`SIGKILL` / worker `cancel`), and the exact timeout (`Glob search exceeded <N> seconds. Narrow the pattern or path and retry.`) or `signal.reason` error is rejected directly — **never masked by JS fallback**. When a pre-deadline fallback to JS `glob-search-worker` occurs (e.g., legacy binary or climbing pattern), `glob.ts` passes `remainingTimeoutMs = deadline - Date.now()` to the JS worker so end-to-end execution stays within `executionTimeoutMs`.
- **Cooperative 4 ms drain yielding:** `consumeContainedWalkChild` uses `StringDecoder('utf8')` (safe across multi-byte UTF-8 chunk splits) and cursor-based scanning (`pendingOffset`) with a 4 ms per-tick budget, pausing stdout and scheduling `setImmediate` when needed, while unconditionally resuming stdout/stderr on `terminate()` to avoid `PassThrough` drain deadlocks.
- **Legacy binary negotiation:** If a legacy binary lacks `walk-contained` (worker capabilities omit it and one-shot exits with code 2 `unknown subcommand`), the binary path is cached in `unsupportedWalkContainedBinaries` so subsequent queries fall back to JS immediately with zero spawn overhead.

---

## 4. Constraints, Risks & Mitigations

| Risk / Constraint                                                                                                          | Mitigation                                                                                                                                                                                                                                                                                                        |
| -------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Paused `PassThrough` deadlocking `WorkerChildAdapter.waitStreamDrain` when `hitLimit` fires right after a 4 ms drain yield | `terminate()` unconditionally resumes `child.stdout` and `child.stderr` before cancelling/killing; pinned by dedicated burst regression test in `glob-contained-native.test.ts`.                                                                                                                                  |
| `unref()` on one-shot child allowing short-lived CLI processes to exit before `GlobTool` resolves                          | One-shot child and deadline timer stay referenced during active search and are always cleaned up in `finally` / `terminate()`.                                                                                                                                                                                    |
| Cross-platform compilation & `x86_64-pc-windows-msvc` warnings                                                             | All Unix-specific code gated under `#[cfg(unix)]`; `ft.is_dir() && !ft.is_symlink()` + canonical-by-induction prefix containment guard; verified across all 6 Rust targets with `-D warnings` (S3 added `x86_64-apple-darwin`).                                                                                   |
| Prebuilt binaries across 6 shipped targets                                                                                 | S3 extends coverage to `x64-darwin` and `x64-win32`. Source digest `59150ae60f7a`; `x64-linux`/`riscv64-linux` rebuilt locally, `arm64-linux`/`arm64-darwin`/`x64-darwin`/`x64-win32` pending CI backfill from `Verify Session Scan helper` (see [S3 design](2026-12-19-rust-session-scan-s3-targets-review.md)). |
| Ignore rule divergence on complex syntax (`[!a]`, escapes, non-ASCII)                                                      | Rust pruner fails open on unsafe syntax; TS `FileDiscoveryService.filterFiles` always performs authoritative post-filtering on matched paths.                                                                                                                                                                     |

---

## 5. Verification & Real Interleaved A/B Benchmark

### 5.1 Test & Static Gate Coverage

- **Rust unit tests (`RUSTFLAGS="-D warnings" cargo test --offline`):** 178 passed, 0 failed (covering containment escape, sibling prefix collision, outward/inward/dangling symlinks, loop prevention, `--fallback-on-dir-symlink` parity guard, nested/negated `.gitignore`, `.qwenignore`, trailing `**` + nested negation, bracket/escape soundness guard, `max_depth`/`max_entries` N vs N+1, `0o000` unreadable subdir, non-UTF-8 unsupported frame, special `[id].tsx`/`{slug}.ts` framing, cancel early stop, and worker parity).
- **5-target Rust cross-check (`CARGO_ENCODED_RUSTFLAGS="-D\x1fwarnings" cargo check --offline --target <t>`):** All 5 targets (`x86_64-unknown-linux-gnu`, `aarch64-unknown-linux-gnu`, `aarch64-apple-darwin`, `riscv64gc-unknown-linux-musl`, `x86_64-pc-windows-msvc`) passed with zero warnings.
- **Core & CLI unit tests:**
  - `packages/core`: `glob.test.ts` (79), `glob-native.test.ts` (46), `glob-search-worker.test.ts` (7), `glob-dependency-security.test.ts` (3), `glob-contained-native.test.ts` (11), all 10 `session-scanner*.test.ts` suites (135) — 281 passed, 0 failed.
  - `packages/cli`: `managed-context-worker.test.ts` — 816 passed, 1 skipped, 0 failed.
- **Script & size guards:** `session-scan-prebuilt-targets.test.js` (1/1 passed), `session-scan-split-audit.test.js` (17/17 passed), `session-scan-build.test.js` (14/14 passed across all 4 targets). `ts-file-size-ratchet.mjs`, `npm run build`, `npm run typecheck`, ESLint, and Prettier checked cleanly.

### 5.2 Real Interleaved A/B Performance Benchmark

**Measurement methodology & disclosure:**

- **Repository:** This `qwen-code` worktree (`24,829` unignored files across 28 `.gitignore` files, alongside ignored `.git`, `node_modules`, and `dist` directories).
- **Runtime:** Compiled `packages/core/dist` artifacts on Linux x86_64 (`Node v26.12.1`, `qwen-session-scan` release binary `045c7a7f3270`).
- **Tool invocation:** `new GlobTool(config, { containmentRoot: repoRoot, executionTimeoutMs: 5_000 })` (`MAX_GLOB_COLLECTED_ENTRIES = 1000`).
- **Interleaving:** ABBA x 3 (`6` samples per arm after warmup) for each `(JS worker vs Rust one-shot)` and `(JS worker vs Rust persistent worker)` pair. Event-loop responsiveness measured via `perf_hooks.monitorEventLoopDelay({ resolution: 1 })` (reporting max observed delay across the 6 samples).
- **Two `FileDiscoveryService` scopes reported explicitly:**
  1. _Session-reused `FileDiscoveryService`_ (matches production Managed Session where `config.getFileService()` persists across tool calls within a session).
  2. _Cold `FileDiscoveryService` per call_ (worst-case cold `.gitignore` parse cache on first call).
- **Set-equality parity scope:** Because `**/*.ts` (`13,490` matches) and `**/*session*` (`2,164` matches) early-stop at `entryLimit = 1000` in concurrent traversal order, exhaustive sorted path set equality was verified separately with `entryLimit = 100_000` (no early stop) across all 4 patterns plus `**/*`.

#### Exhaustive Sorted Path Set Equality (`entryLimit = 100,000`)

| Pattern            | JS `glob-search` Count | Rust `walk-contained` Count | Exact Sorted Set Match |
| ------------------ | ---------------------: | --------------------------: | :--------------------: |
| `**/*`             |                 24,829 |                      24,829 |   **100% (0 diff)**    |
| `**/*.ts`          |                 13,490 |                      13,490 |   **100% (0 diff)**    |
| `**/*session*`     |                  2,164 |                       2,164 |   **100% (0 diff)**    |
| `*.json`           |                      4 |                           4 |   **100% (0 diff)**    |
| `**/*.nonexistent` |                      0 |                           0 |   **100% (0 diff)**    |

#### Interleaved ABBA — Production Scope (Session-Reused `FileDiscoveryService`)

| Pattern            | JS Worker Median (Max ELD) | Rust One-Shot Median (Max ELD) | One-Shot Speedup | JS Worker Median (Max ELD) | Rust Persistent Worker Median (Max ELD) | Worker Speedup |
| ------------------ | -------------------------- | ------------------------------ | ---------------: | -------------------------- | --------------------------------------- | -------------: |
| `**/*.ts`          | 1,060.76 ms (4.50 ms)      | **38.62 ms** (28.69 ms)        |       **27.47x** | 1,158.14 ms (12.87 ms)     | **34.80 ms** (3.99 ms)                  |     **33.28x** |
| `**/*session*`     | 998.94 ms (18.56 ms)       | **54.01 ms** (28.57 ms)        |       **18.50x** | 986.71 ms (23.77 ms)       | **69.27 ms** (30.95 ms)                 |     **14.25x** |
| `*.json`           | 77.90 ms (1.70 ms)         | **6.59 ms** (1.05 ms)          |       **11.81x** | 77.53 ms (4.33 ms)         | **1.25 ms** (0.00 ms)                   |     **61.80x** |
| `**/*.nonexistent` | 1,181.66 ms (12.67 ms)     | **26.80 ms** (16.38 ms)        |       **44.09x** | 1,136.10 ms (9.46 ms)      | **93.32 ms** (7.02 ms)                  |     **12.17x** |

#### Interleaved ABBA — Worst-Case Cold Scope (Fresh `FileDiscoveryService` Per Call)

| Pattern            | JS Worker Median (Max ELD) | Rust One-Shot Median (Max ELD) | One-Shot Speedup | JS Worker Median (Max ELD) | Rust Persistent Worker Median (Max ELD) | Worker Speedup |
| ------------------ | -------------------------- | ------------------------------ | ---------------: | -------------------------- | --------------------------------------- | -------------: |
| `**/*.ts`          | 1,077.29 ms (11.25 ms)     | **140.98 ms** (13.12 ms)       |        **7.64x** | 1,064.58 ms (2.35 ms)      | **132.57 ms** (16.20 ms)                |      **8.03x** |
| `**/*session*`     | 918.72 ms (10.17 ms)       | **135.14 ms** (11.57 ms)       |        **6.80x** | 1,093.19 ms (13.19 ms)     | **124.67 ms** (30.77 ms)                |      **8.77x** |
| `*.json`           | 79.87 ms (9.69 ms)         | **10.21 ms** (3.05 ms)         |        **7.82x** | 78.76 ms (1.71 ms)         | **2.28 ms** (0.00 ms)                   |     **34.48x** |
| `**/*.nonexistent` | 1,300.11 ms (17.79 ms)     | **33.02 ms** (18.02 ms)        |       **39.38x** | 1,189.47 ms (13.03 ms)     | **95.50 ms** (2.16 ms)                  |     **12.46x** |

> **Note:** On a full 24,829-entry zero-match sweep (`**/*.nonexistent`), one-shot reads raw UTF-8 stdout directly while the persistent worker wraps stdout inside JSON `chunk` frames (one extra JSON string decode in `session-scanner-worker.ts`). Both remain **12x–44x faster** than the JS worker baseline while keeping worker `maxEldMs` at `2–7 ms`; shallow queries (`*.json`) benefit substantially from persistent worker zero-spawn (`1.25 ms`, **61.8x**).

---

## 6. Acceptance Criteria & Follow-Up

- [x] Zero-dependency Rust `walk-contained` CLI subcommand + `worker.rs` op (`WORKER_CAPABILITIES`) reusing `thread_pool.rs`.
- [x] Strict containment invariants, symlink semantics, conservative sound ignore pruning, non-UTF-8 fallback, and cooperative cancel verified by Rust + Core + CLI tests.
- [x] `GlobTool` wired for `containmentRoot` and `executionTimeoutMs` with strict deadline/abort propagation (no JS fallback masking timeouts) and legacy binary capability negotiation.
- [x] 5-target Rust `-D warnings` check passed; `x64-linux` and `riscv64-linux` prebuilts updated locally.
- [x] `packages/core/vendor/session-scan/arm64-linux/qwen-session-scan` and `packages/core/vendor/session-scan/arm64-darwin/qwen-session-scan` backfilled from `Verify Session Scan helper` run `50233758820` so all 4 shipped targets embed source digest `7ee80d0fea63...` (`session-scan-build.test.js` 14/14 passed).
- [x] **Slice S3 (2026-12-19):** `x64-darwin` / `x64-win32` prebuilt delivery in `verify-session-scan-helper.yml` plus the four deferred Rust review items (per-child `canonicalize` removal, symlinked-ignore fail-open fixture, consolidated bracket/escape/tab/non-ASCII soundness fixture, `--fallback-on-dir-symlink` parser test) — see [S3 design](2026-12-19-rust-session-scan-s3-targets-review.md).
- [ ] **Follow-up:** backfill the `arm64-linux` / `arm64-darwin` / `x64-darwin` / `x64-win32` binaries from the `Verify Session Scan helper` CI artifacts and extend the digest guard to all 6 targets; add `walk-contained` parity checks to the helper battery.
