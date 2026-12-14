# Persistent Rust `qwen-session-scan worker`: High-Frequency Op Coverage & Bounded Shared Thread Pool

[English](2026-12-14-rust-session-scan-worker-pool-and-ops.md) | [简体中文](2026-12-14-rust-session-scan-worker-pool-and-ops.zh-CN.md)

**Status:** Implemented and verified on `x64-linux` / `riscv64-linux` (2026-12-14; `arm64-linux` and `arm64-darwin` prebuilt helpers sync via the `Verify Session Scan helper` CI lane after push)

## Problem Statement

Production telemetry from a 7.24-hour live `qwen serve` (0.30.0) run exposed two structural bottlenecks in the native Rust scanner (`packages/core/vendor/session-scan/`):

1. **Persistent worker capability gap:** `WORKER_CAPABILITIES` in `src/worker.rs` only covered 7 legacy operations (`scan-catalog`, `scan-project-ids`, `verify-prefix`, `scan-prompt-time`, `scan-pr-commands`, `scan-artifacts`, `aggregate-token-ledger`). Seven high-frequency native subcommands introduced across W7–W10 and search (`dir-fingerprint`, `prune-transcript` including `--compact-turn-projection` and `--collapse-turn-projection`, `select-restore`, `select-transcript-page`, `summarize-usage`, `search-sessions`, and `search-sessions-text`) remained outside the worker protocol and spawned a short-lived OS subprocess on every request.
2. **Per-request OS thread creation/teardown storm:** A live persistent `qwen-session-scan worker` process (PID `1535203`) ran for 4.73 hours and accumulated `2,944s` of process CPU while its 9 live threads accounted for only `127s`. The remaining `2,817s` (`95.7%`) was spent in short-lived OS threads repeatedly created and torn down via `std::thread::scope` inside `verify_prefix.rs`, `prompt_time.rs`, `catalog.rs`, `dir_fingerprint.rs`, and sibling scan modules on every request.

## Goals & Non-Goals

### Goals

- Multiplex all 7 missing high-frequency operations over the existing NDJSON worker protocol (`WORKER_PROTOCOL_VERSION = 1`) with byte-for-byte parity against one-shot execution, preserving streaming output, cooperative cancellation, `--initial-state-stdin` / `--files-stdin` / `--manifest-stdin` / `--query-stdin` payloads, and `EXIT_CODE_LINE_TOO_LARGE` (`3`) semantics.
- Replace per-request `std::thread::scope` spawning across all parallel scan modules in `qwen-session-scan` with a zero-dependency, bounded, persistent compute thread pool (`src/thread_pool.rs`) that is mathematically deadlock-free under concurrent requests and nested parallelism.
- Route all corresponding TypeScript call sites in `packages/core/src/services/` through the persistent worker when enabled, with automatic capability negotiation and seamless fallback to one-shot `spawn()` / JS paths for legacy binaries or error conditions.
- Stay strictly within orthogonal boundaries and satisfy all TS file-size ratchets and diff-scoped test size guards.

### Non-Goals

- Changing daemon HTTP routes, session list orchestration (`session-list*`, `session-catalog.ts`), ACP bridges (`acp-bridge`, `acpAgent.ts`), restart recovery (`session-restart-recovery*`), PR watch/worktree services, or `packages/web-shell/`.
- Adding external Rust crate dependencies (`Cargo.toml` remains strictly zero-dependency).
- Moving low-frequency `project-export` or background fire-and-forget `build-search-text` into the worker.

## Architecture & Design Decisions

### 1. Zero-Dependency Caller-Helps Bounded Thread Pool (`src/thread_pool.rs`)

#### Why a Caller-Helps Work-Sharing Pool

A naive fixed-size thread pool deadlocks under two patterns present in `qwen-session-scan`:

- **Nested parallelism:** `usage.rs` dispatches files across an outer pool (`run_usage_worker_pool`) and partitions `>= 16 MiB` single files across an inner pool (`scan_usage_file_parallel_unix`). If outer tasks occupy every pool thread and block waiting on inner tasks queued behind them, the pool deadlocks.
- **Producer-consumer bounded channels:** `verify_prefix.rs` (Mode B `--expected-sha256`), `prune.rs`, and `turn_projection.rs` previously wired reader, linear SHA-256, and chunk workers together via bounded `mpsc::sync_channel` queues. Placing mutually dependent stages on a bounded pool deadlocks whenever consumers wait in the queue behind blocked producers.

#### Deadlock-Free Design

1. **Pool lifecycle:** `run_worker_loop_with_budget` acquires a ref-counted `GlobalPoolGuard` via `acquire_global_pool(total_budget.saturating_sub(1))` before spawning request dispatcher threads and drops it only after all dispatcher threads have joined on shutdown. Total OS threads in persistent worker mode are hard-capped at `1 (stdin reader) + pool_threads (<= 8) + (total_budget - 1) (<= 15) <= 24`. One-shot CLI invocations leave the global pool inactive and fall back to a lightweight scoped group that explicitly joins every `ScopedJoinHandle`.
2. **Caller-Helps execution (`parallel_workers`):**
   - Each call advertises up to `(max_workers - 1).min(pool.worker_count)` helper slots in a shared `BatchSlot` pushed onto `pool.queue`.
   - The calling thread always executes `f()` inline as worker 0.
   - Idle pool threads claim remaining slots under strict lock order `pool.state -> batch.state` (incrementing `active_helpers` while `closed == false`) and execute `f()` inside `panic::catch_unwind`.
   - When the caller finishes `f()` (or unwinds), `BatchGuard::drop` sets `closed = true`, clears `remaining_slots = 0`, and blocks on `batch.done_cv` until `active_helpers == 0` before allowing the stack-owned closure to drop.
   - Because every parallel workload is formulated as a work-sharing pull loop (atomic index claiming or queue draining), a single thread (the caller itself) can always drive the batch to completion even if all pool threads are saturated by concurrent or outer nested calls.
3. **Bounded Wave Refactor for Pipeline Stages:**
   - `verify_prefix.rs` (Mode B), `prune.rs` (both `--emit-hash` and unhashed streaming), and `turn_projection.rs` replace `mpsc::sync_channel` producer-consumer pipelines with bounded waves (up to `worker_count` blocks capped at `<= 8 MiB` raw memory per wave).
   - Each wave reads a single snapshot into memory once (preserving zero-TOCTOU equivalence between linear SHA-256 and chunk hashing), processes linear hashing alongside per-chunk work in `parallel_workers`, and consumes ordered outputs deterministically (preserving `LineTooLarge` and fail-closed fallback precedence).
4. **Cancellation Responsiveness:**
   - `search.rs` and `search_text.rs` replace unbounded `Condvar::wait` with `wait_timeout(20ms)` so external worker cancellation wakes waiting helpers promptly without burning CPU.

### 2. Extended Worker Protocol (`src/worker.rs`)

`WORKER_CAPABILITIES` expands from 7 to 14 operations:

| Operation                | Streaming                        | Stdin Payload                              | Special Semantics                                                                                                                                                                                                                        |
| ------------------------ | -------------------------------- | ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dir-fingerprint`        | Optional / chunked               | None                                       | Default `--max-files = 50_000`; NDJSON header + tuples                                                                                                                                                                                   |
| `prune-transcript`       | Yes                              | Optional `--initial-state-stdin` JSON line | Supports `--compact-turn-projection`, `--collapse-turn-projection`, `--emit-hash`, `--chunk-only`; `PruneError::LineTooLarge(n)` maps to `code: "line_too_large"`, `exitCode: 3`, `message: {"code":"line_too_large","measuredBytes":n}` |
| `select-restore`         | Buffered / auto-chunked          | None                                       | Reuses `parse_select_restore_args`; cooperative `cancel`                                                                                                                                                                                 |
| `select-transcript-page` | Buffered / auto-chunked          | None                                       | Reuses `parse_select_transcript_page_args`; cooperative `cancel`                                                                                                                                                                         |
| `summarize-usage`        | Yes                              | `--files-stdin` or `--manifest-stdin`      | All 19 `std::process::exit(2)` validation paths refactored into `UsageScanError::Usage(String)` so invalid requests return `exitCode: 2` without terminating the persistent worker                                                       |
| `search-sessions`        | Yes (flushed per match/progress) | `--query-stdin`                            | Generic `SearchOutState<W>`; early `cancel` on `maxResults`                                                                                                                                                                              |
| `search-sessions-text`   | Yes (flushed per match/progress) | `--query-stdin`                            | Requires `--text-cache-dir`; honors `--max-raw-files`                                                                                                                                                                                    |

### 3. TypeScript Integration & Ratchet Discipline (`packages/core/src/services/`)

To avoid duplicating hundreds of lines of battle-tested frame parsing, ownership confirmation, and watchdog logic—and to stay safely under file-size ratchets (`session-transcript-native-select.ts` had only 7 lines of headroom)—the TypeScript side adds a dedicated adapter module `session-scanner-worker-ops.ts`:

- `prepareSessionScannerWorkerOp` in `session-scanner-worker.ts` verifies worker readiness, advertised capability, absence of lone surrogates, concurrency headroom, and request frame size before opening a stream, returning `false` to fall through cleanly to one-shot `spawn()`.
- `tryOpenWorkerBackedChild` exposes a minimal `ChildProcess`-like adapter (`PassThrough` `stdout`/`stderr`, `kill()`, `close` emitted strictly after stream drain; on early `kill()` such as `search` hitting `maxResults`, `stdout.resume()` prevents `PassThrough` backpressure from stalling the `'end' -> 'close'` chain).
- `tryRunNativeSelectViaWorker` handles buffered JSON responses for `select-restore` and `select-transcript-page`.
- Minimal call-site wiring:
  - `session-scanner.ts`: adds `'dir-fingerprint'` to `runSessionScanner` worker allowlist (+1 line) and routes `forEachPrunedTranscriptLine` through `tryOpenWorkerBackedChild`.
  - `session-transcript-native-select.ts`: delegates `spawnSelector` to `tryRunNativeSelectViaWorker` when `spawnImpl === spawn`.
  - `usage-scanner.ts`: routes both `summarizeUsageTranscriptsWithRust` and `discoverAndSummarizeUsageWithRust` through `tryOpenWorkerBackedChild`.
  - `session-search-scanner.ts`: routes foreground `search-sessions` and `search-sessions-text` through `tryOpenWorkerBackedChild`.
- Test-injected custom `spawnImpl` / `execFileImpl` bypass the worker automatically, preserving 100% compatibility with existing unit test mocks.

## Constraints, Risks & Mitigations

- **Cross-platform compilation:** `Verify Session Scan helper` runs `not(unix)` typechecks against `x86_64-pc-windows-msvc`. All 5 Rust targets (`x86_64-unknown-linux-gnu`, `aarch64-unknown-linux-gnu`, `aarch64-apple-darwin`, `riscv64gc-unknown-linux-musl`, `x86_64-pc-windows-msvc`) are verified with `RUSTFLAGS="-D warnings" cargo check --offline`.
- **Single trailing `#[cfg(test)]` invariant:** `scripts/build_session_scan.mjs` hashes only the production prefix before a single trailing `#[cfg(test)] mod tests` per `.rs` file. All test-only wrappers reside inside each module's trailing `mod tests`.
- **Vendored binary synchronization:** Local Linux x64 builds produce `x64-linux` and `riscv64-linux` (`source sha256: f8c2ec216772894ee3484eddf05e9e257e02df18be8e21940310b843b0456c0e`). Because the local host lacks ARM64 cross-linkers, `arm64-linux` and `arm64-darwin` remain at the baseline digest until rebuilt by the `Verify Session Scan helper` CI lane and synced from its artifacts. Legacy binaries continue to work seamlessly via capability fallback.

## Validation & Measured Results

### Automated Checks

- **Rust unit tests (`RUSTFLAGS="-D warnings" cargo test --offline`):** `156/156` passed, including new `thread_pool::tests` (thread reuse, saturated nested parallelism, panic recovery, ref-counted global guard) and new `worker::tests` (byte-for-byte parity across all 7 new ops, `line_too_large` exit code 3, invalid `summarize-usage` stdin returning exit code 2 without terminating the worker).
- **Cross-target `cargo check` (`-D warnings`):** 5/5 targets passed (`x86_64-unknown-linux-gnu`, `aarch64-unknown-linux-gnu`, `aarch64-apple-darwin`, `riscv64gc-unknown-linux-musl`, `x86_64-pc-windows-msvc`).
- **Core TS unit tests:** `190/190` passed (`6/6` new `session-scanner-worker-ops.test.ts` including Linux `/proc/<pid>/task` thread-reuse witness + `184/184` across 8 existing scanner suites).
- **Mutation witness (`4/4 KILLED`):**
  - `M1` (drop `"dir-fingerprint"` from Rust `WORKER_CAPABILITIES` + rebuild binary): **KILLED**
  - `M2` (bypass `current_global_pool()` in Rust `thread_pool.rs` + rebuild binary): **KILLED** (`108` unique TIDs observed vs `24` fixed pool)
  - `M3` (disable `tryRunNativeSelectViaWorker` in TS): **KILLED** (`completedRequests` dropped from `>= 9` to `8`)
  - `M4` (remove abort `PassThrough.resume()` drain in TS): **KILLED** (`close` timed out after early `kill()`)

### Interleaved Real A/B Benchmark (5 Rounds: `B-A, A-B, B-A, A-B, B-A`)

Measured in an isolated `mkdtemp` `HOME` (leaving the live daemon untouched) on a 200-session real-format corpus (`9.45 MiB`, including 4 multi-turn `1.59 MiB` transcripts), comparing baseline `d5c5d3df4627` binary (`4572835a158e...`) against the new `x64-linux` binary (`f8c2ec216772...`), 106 logical operations per round:

| Metric                                        | Before (`d5c5d3df4627`)      | After (This PR)                                               | Delta                  |
| --------------------------------------------- | ---------------------------- | ------------------------------------------------------------- | ---------------------- |
| Worker capability coverage                    | 7 ops                        | 14 ops                                                        | +7 high-freq ops       |
| One-shot OS spawns / round (106 ops)          | 66                           | **0**                                                         | **-100%**              |
| `dir-fingerprint` x30 median                  | 106.3 ms                     | **27.4 ms**                                                   | **-74.2% (3.88x)**     |
| `search-sessions` x10 median                  | 52.8 ms                      | **27.5 ms**                                                   | **-47.9% (1.92x)**     |
| `summarize-usage` x6 median                   | 127.5 ms                     | **108.0 ms**                                                  | **-15.3% (1.18x)**     |
| `select-restore` x12 median                   | 443.3 ms                     | **393.1 ms**                                                  | **-11.3% (1.13x)**     |
| `collapse-turn-projection` x8 median          | 136.4 ms                     | **138.0 ms**                                                  | +1.2% (0 spawns)       |
| `verify-prefix` x40 (4T) median               | 159.3 ms                     | **170.1 ms**                                                  | +6.7% (0 thread churn) |
| Total 106-op round median                     | 1,039.3 ms                   | **860.0 ms**                                                  | **-17.3%**             |
| Unique OS TIDs observed (40x `verify-prefix`) | 89 (9 live + **80 churned**) | **24** (24 fixed + **0 churned**)                             | **-100% thread churn** |
| Exited-thread CPU share (40x `verify-prefix`) | **100.0%** (25/25 ticks)     | **3.8%** (1/26 ticks `/proc` read skew; **0 exited threads**) | **Eliminated**         |

_Measurement scope:_ Wall-clock timings depend on host CPU count (32 vCPU Linux x64), local NVMe/page-cache warmth, and corpus size. Zero one-shot subprocess spawns (`66 -> 0`) and zero ephemeral thread churn (`+80 -> +0` TIDs) are deterministic structural improvements.

## Acceptance Criteria & Follow-Up

- [x] All 7 missing high-frequency ops advertised in `WORKER_CAPABILITIES` and routed through the persistent worker with full one-shot/JS fallback compatibility.
- [x] Persistent bounded `ScanThreadPool` eliminates per-request `thread::scope` thread creation across all parallel scan paths with zero deadlocks under concurrent and nested workloads.
- [x] Rust tests (`156/156`), 5-target `-D warnings` cross-checks, core TS tests (`190/190`), mutation witness (`4/4 KILLED`), build, typecheck, ratchet, and lint checks pass.
- [ ] Sync `arm64-linux` and `arm64-darwin` vendored binaries from the `Verify Session Scan helper` CI lane artifacts after PR creation (verified for ELF `EM_AARCH64` / Mach-O `arm64` headers and embedded source digest `f8c2ec216772...`).
