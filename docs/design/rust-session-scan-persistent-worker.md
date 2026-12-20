# Persistent Rust `qwen-session-scan` Worker (Issue #19608 Phase 2a)

[English](rust-session-scan-persistent-worker.md) | [简体中文](rust-session-scan-persistent-worker.zh-CN.md)

- **Status**: Merged in `#20147` (squash commit `a0f0a2703b9f`, 2026-12-13). Phase 2a of `#19608`: worker transport; native residency deferred. Item R1-2 from that PR's **review thread** (not from this document) — consolidating the hand-copied frame validators — was deferred to [Shared NDJSON frame parser](session-scan-ndjson-frame-parser.md).
- **Date**: 2026-12-12 (merged 2026-12-13)
- **Related Issue**: `#19608` (Phase 1 Cargo crate modularization landed in `#19611`). **`#19608` is not closed by this slice.** Its measured payload half — `prune-transcript` piping 39.73 MiB of TSV and `summarize-usage` 38.71 MiB of JSON into V8, and hot indexes/caches residing in native memory — remains open: both ops are Non-Goals here and in-worker residency is deferred to the Evolution Roadmap below.

## Problem Statement

`qwen-session-scan` now hosts 13 high-frequency native subcommands inside a
single zero-dependency multi-module Rust binary (~1.5–1.6 MiB):
`scan-catalog`, `scan-project-ids`, `prune-transcript`, `verify-prefix`,
`search-sessions`, `search-sessions-text`, `build-search-text`,
`scan-artifacts`, `scan-prompt-time`, `summarize-usage`,
`aggregate-token-ledger`, `scan-pr-commands`, and `project-export`.

Before this change, every TypeScript invocation spawned a short-lived
`fork+exec` child process:

1. **Per-call process spawn overhead**: Every request paid 4–8 ms of process
   creation, dynamic loader / allocator startup, and inner thread-pool setup.
2. **Multi-workspace CPU oversubscription**: When multiple workspaces in a
   long-lived `qwen serve` daemon refreshed concurrently, N independent helper
   processes each spawned up to `default_threads()` inner worker threads,
   competing for the same CPU cores.
3. **No durable native memory boundary**: Short-lived processes cannot retain
   warm native state across calls, forcing repeated full-JSON serialization over
   pipes and amplifying V8 GC pressure (observed on a live daemon: `V8Worker`
   accumulated `958s` CPU over 4.5 h with `1.20 GiB` peak `heapUsed`).

## Goals and Scope Boundaries

### Goals

- Add a `worker` subcommand to `qwen-session-scan` speaking a compact,
  multiplexed NDJSON protocol over stdin/stdout with a bounded shared thread
  pool.
- Reuse existing subcommand implementations via minimal `Write`-sink /
  stdin-slice / cooperative-cancel signature pass-through — zero business logic
  rewrites, preserving one-shot output: byte-identical for the deterministic
  ops, and per-record identical for the multi-target streaming ops (see
  "Output parity scope" below).
- Provide a lazy, per-binary TypeScript worker client
  (`packages/core/src/services/session-scanner-worker.ts`) enabled for
  long-lived daemon hosts (`qwen serve`), with full fault tolerance, seamless
  one-shot fallback, idle auto-reaping, and zero CLI exit hangs.
- Establish the long-lived process boundary required for future native
  in-worker indexes and caches.

### Non-Goals and Orthogonal Boundaries

- Do **not** rewrite scanning/pruning/usage business logic inside `catalog.rs`,
  `prune.rs`, or `usage.rs`.
- Do **not** route large bespoke streaming subcommands (`prune-transcript`,
  `search-sessions`, `search-sessions-text`, `build-search-text`,
  `summarize-usage`, `project-export`) through the worker in Phase 2; they stay
  on their existing one-shot paths via explicit capability advertisement.
- Do **not** modify `session-list.ts`, `packages/acp-bridge/`, or
  `packages/cli/src/acp-integration/`.
- Do **not** add in-worker persistent caches in this slice (covered in the
  Evolution Roadmap below).

## Wire Protocol Specification

`qwen-session-scan worker [--threads N]` communicates via UTF-8 NDJSON (one
JSON object per `\n`-terminated line) on stdin and stdout. Maximum incoming
request line size is capped at `32 MiB`; oversized lines return an
`invalid_request` error frame and recover cleanly at the next newline.

### 1. Startup Handshake (Worker → Parent)

Immediately after startup, the worker writes a single `ready` frame:

```json
{
  "id": 0,
  "type": "ready",
  "version": 1,
  "sourceSha256": "<64-hex>",
  "poolThreads": 8,
  "capabilities": [
    "scan-catalog",
    "scan-project-ids",
    "verify-prefix",
    "scan-prompt-time",
    "scan-pr-commands",
    "scan-artifacts",
    "aggregate-token-ledger"
  ]
}
```

If an older helper binary does not recognize `worker` (exits with status `2`
before emitting `ready`), the TypeScript client permanently marks that binary
path as worker-unsupported for the process lifetime and serves subsequent calls
directly via one-shot with zero retry overhead.

### 2. Request Frames (Parent → Worker)

- **Task execution** (`id >= 1`, unique among in-flight requests):

```json
{
  "id": 1,
  "op": "scan-catalog",
  "args": ["/path/to/chats", "--max-files", "100"],
  "stdin": "",
  "stream": false
}
```

- `args` matches one-shot `argv[2..]` verbatim, keeping flag parsing aligned
  with `main.rs`.
- `stdin` carries optional payload text for stdin-driven ops
  (`scan-prompt-time`, `scan-pr-commands`, `scan-artifacts`).
- `stream: true` instructs `WorkerOutputSink` to flush UTF-8-aligned `chunk`
  frames incrementally on every subcommand `flush()` or at `64 KiB`.
- **Cooperative cancellation**: `{"id": 1, "op": "cancel"}` sets the task's
  `Arc<AtomicBool>` flag. Queued tasks skip execution; active tasks abort at
  cooperative checkpoints or on their next `WorkerOutputSink::write`/`flush`.
  **Scope**: the three streaming ops (`scan-prompt-time`, `scan-artifacts`,
  `scan-pr-commands`) check the flag inside their per-file loops and return
  early. The four request/response ops (`scan-catalog`, `scan-project-ids`,
  `verify-prefix`, `aggregate-token-ledger`) check it before starting and emit
  `cancelled` as their terminal frame, but their scan/hash phase runs to
  completion because it has no interior checkpoint. Callers are never blocked by
  this: `cancelInFlight` settles the request promise _before_ sending the frame,
  and the per-request timeout plus the hung-worker SIGTERM/SIGKILL path bound the
  wait. The residual is worker CPU and thread-budget occupancy until the op
  finishes. Threading a stop flag through those four scan loops is deferred: it
  would modify the catalog/verify/ledger business logic this slice deliberately
  leaves untouched.
- **Health ping**: `{"id": 0, "op": "ping"}` (any `id >= 0`) is answered
  immediately on the reader loop with `{"id": <id>, "type": "pong"}`, allowing
  liveness checks even when all worker threads are busy.
- **Graceful shutdown**: `{"id": 0, "op": "shutdown", "force": false}` stops
  accepting new tasks, drains (or cancels all in-flight tasks when
  `force: true`), joins all worker threads, emits
  `{"id": 0, "type": "shutdown_ack"}` as the final frame, and exits `0`.

### 3. Response Frames (Worker → Parent)

All stdout writes are serialized through a single `Mutex<W>` (`FrameSink`)
after formatting each frame into a thread-local buffer, guaranteeing atomic
NDJSON framing across concurrent out-of-order completions:

- Compact completion (`!stream` and payload `<= 256 KiB`):
  `{"id": 1, "type": "ok", "stdout": "..."}`
- Streaming or auto-upgraded large response (`stream: true` or payload
  `> 256 KiB`):
  one or more `{"id": 1, "type": "chunk", "data": "..."}` frames (split only on
  valid UTF-8 character boundaries, never bisecting multi-byte code points),
  terminated by `{"id": 1, "type": "done"}`.
- Cancellation completion: `{"id": 1, "type": "cancelled"}`
- Error completion:
  `{"id": 1, "type": "error", "code": "usage"|"io"|"unsupported_op"|"invalid_request"|"busy", "exitCode": 1|2, "message": "..."}`

Every accepted task `id >= 1` produces **exactly one** terminal frame (`ok`,
`done`, `cancelled`, or `error`) unless stdout hits `BrokenPipe`.

## Concurrency Multiplexing and Fair Thread Budgeting

1. **Bounded worker pool**: `worker` spawns `pool_threads` fixed worker threads
   (`available_parallelism().clamp(2, 8)` by default, or explicit `--threads N`
   clamped to `1..=32`) consuming from a bounded queue (`MAX_QUEUED_TASKS = 256`).
   When full, new requests immediately receive `{"code": "busy"}` so the caller
   falls back to one-shot instead of growing unbounded memory.
2. **Fair shared `ThreadBudget`**: Individual subcommands internally fan out
   via `std::thread::scope`. To prevent N concurrent requests from spawning
   `N × default_threads()` threads while still letting a solo request run at
   full speed, the runtime maintains an atomic `ThreadBudget` capped at
   `default_threads()` (`available_parallelism().clamp(2, 16)`, or the explicit
   `--threads` value). Each task acquires a fair share
   `min(desired, max(1, total_cap / active_tasks))` via an RAII guard, so:
   - A solo request uses the full budget (parity with one-shot).
   - An 8-way concurrent burst shares the budget evenly with zero starvation
     and bounded CPU subscription.

## Lifecycle, Fault Tolerance, and Zero-Orphan Guarantees

### TypeScript Client (`session-scanner-worker.ts`)

- **Per-binary lazy singleton with single-flight handshake**: Workers are keyed
  by resolved `binaryPath` (bounded to 16 entries). Concurrent callers arriving
  before `ready` share a single spawn/handshake promise, preventing spawn
  stampedes.
- **Explicit daemon opt-in and env controls**:
  - All three long-lived hosts — the interactive CLI, Managed runtime
    attestation/CSI workers, and the `qwen serve` daemon — acquire through the
    shared `acquireSessionScannerWorkerLifecycle()` helper
    (`session-scanner-worker-lifecycle.ts`). It ref-counts
    `acquireSessionScannerWorkerMode()` so overlapping hosts in one process do
    not disable each other, and returns an idempotent cleanup that releases this
    host's hold and calls `shutdownSessionScannerWorkers()` once
    `hasActiveSessionScannerWorkerOwners()` is false — including when
    `QWEN_SESSION_SCAN_WORKER=1` forces worker mode, where the env-sensitive
    `isSessionScannerWorkerEnabled()` would still report `true`. The CLI
    registers that cleanup via `registerCleanup` (interactive, non-Zed only),
    Managed workers run it from `close()`, and the daemon registers it directly
    as a `serveAppLifecycle.addAppDrain` step.
  - Opt-in override: `QWEN_SESSION_SCAN_WORKER=1`.
  - Kill switches: `QWEN_DISABLE_RUST_SESSION_SCAN=1`,
    `QWEN_SESSION_SCAN_DISABLE=1`, `QWEN_DISABLE_RUST_SESSION_SCAN_WORKER=1`,
    or `QWEN_SESSION_SCAN_WORKER=0`.
  - Existing health probes (`inspectSessionScannerHealth`), cooldown gate
    (`admitSessionScan`), and binary retirement (`retireSessionScannerBinary`)
    remain authoritative; retiring a binary also shuts down its worker.
  - Test mocks injecting `setSessionScannerExecFileForTesting` /
    `set*SpawnForTesting` bypass the worker automatically so existing unit
    suites observe zero behavioral drift.
- **CLI exit safety (`.unref()` / `.ref()` discipline)**:
  - While at least one request is in flight or handshaking, the child and
    stdout handles are `.ref()`'d so the event loop waits for completion.
  - When `inFlight.size === 0`, `child`, `stdin`, `stdout`, `stderr`, and the
    5-minute idle timer are all `.unref()`'d so a short-lived CLI process exits
    immediately upon completing its work.
  - During explicit `shutdown()`, `child.ref()` is temporarily restored until
    the worker exits so hosts with no other active handles do not exit with an
    unsettled top-level `await`.
  - A `process.on('exit')` hook is attached only while at least one worker is
    alive and removed as soon as all workers exit.
- **Zero-orphan guarantee**:
  - On normal exit, the parent sends `{"id": 0, "op": "shutdown", "force": true}`
    and closes `stdin`.
  - On parent crash / `SIGKILL`, the OS closes `stdin` (EOF) and `stdout`
    (`BrokenPipe`). Unexpected `stdin` EOF without a preceding `shutdown` frame
    immediately triggers `cancel_all()` (in addition to `FrameSink`'s
    `BrokenPipe` cancellation), draining all worker threads and exiting cleanly
    without burning CPU on queued work or leaving orphan processes.
- **Request timeout, liveness ping, crash draining, and exponential backoff**:
  - Each in-flight request carries an inactivity timer (reset on every `chunk`
    frame). On request execution timeout, the client immediately returns
    `fallback: 'timeout'`, sends a `cancel` frame, and probes worker health
    with a `ping` frame (`1.5 s` timeout). Healthy workers stay alive; hung
    workers that miss `pong` are killed (`SIGTERM` → `200 ms` → `SIGKILL`),
    drained, and placed in crash backoff. Upper-layer callers distinguish
    execution `'timeout'` (settle directly without stacking a second 30 s
    one-shot wait) from `'handshake_timeout'` (which safely falls back to
    one-shot).
  - Pre-send request guards intercept oversized frames (`> 16 MiB`, well below
    the Rust `32 MiB` line limit, returning `'request_too_large'`) and lone
    UTF-16 surrogates (which Rust's strict JSON string parser rejects, returning
    `'unsupported'`) client-side so healthy workers are never killed by edge
    inputs. Unexpected `id: 0` protocol errors and malformed `chunk`-then-`ok`
    sequences fail fast with `'protocol_error'`, and permanent exit codes
    `126`/`127` before `ready` mark the binary permanently unsupported without
    crash-retry loops.
  - When a worker crashes or violates protocol, every in-flight request is
    immediately settled as `fallback`, allowing callers to complete seamlessly
    via one-shot. Streaming callers with `onResult` callbacks only replay
    unseen keys to one-shot, preventing duplicate callbacks.
  - Repeated crashes apply exponential backoff (`1 s → 2 s → 4 s → ... → 60 s`)
    during which callers go straight to one-shot without respawning, preventing
    crash storms. A healthy completion resets the streak.

## Zero-Behavior-Drift Integration

Phase 2 wires 7 high-frequency call sites into the persistent worker:

| Subcommand               | Rust Entrypoint                 | TS Caller                             | Streaming              |
| ------------------------ | ------------------------------- | ------------------------------------- | ---------------------- |
| `scan-catalog`           | `cmd_scan_catalog_to`           | `scanCatalogWithRust`                 | auto-chunk `> 256 KiB` |
| `scan-project-ids`       | `cmd_scan_project_ids_to`       | `scanProjectIdsWithRust`              | auto-chunk `> 256 KiB` |
| `verify-prefix`          | `cmd_verify_prefix_to`          | `verifyTranscriptPrefixWithRust`      | compact `ok`           |
| `scan-prompt-time`       | `cmd_scan_prompt_time_with_io`  | `scanSessionPromptTimesBatchWithRust` | `stream: true`         |
| `scan-pr-commands`       | `cmd_scan_pr_commands_with_io`  | `scanPrCommandsWithRust`              | `stream: true`         |
| `scan-artifacts`         | `cmd_scan_artifacts_with_io`    | `scanSessionArtifactsBatchWithRust`   | `stream: true`         |
| `aggregate-token-ledger` | `cmd_aggregate_token_ledger_to` | `aggregateTokenUsageMonthWithRust`    | auto-chunk `> 256 KiB` |

## Output parity scope

Measured against the real helper on the same corpus:

- **Byte-identical**: `scan-catalog`, `scan-project-ids`, `verify-prefix`,
  `aggregate-token-ledger`.
- **Per-record identical**: `scan-prompt-time`, `scan-artifacts` and
  `scan-pr-commands` emit the same records, but their order follows thread
  completion and varies run to run — including between two consecutive
  **one-shot** runs. With `--threads 1` these three are byte-identical as well.
  This ordering is pre-existing one-shot behaviour, not something the worker
  changes; callers key results by `key` (or by `idx` for `scan-pr-commands`), so
  ordering carries no meaning.

## Concurrency cap tradeoff

`maxInFlight` defaults to 64. Requests beyond that cap return
`fallback: 'concurrency_limit'` and are served by the existing one-shot path, so
a very large burst (measured: 200 concurrent catalog scans → 64 worker requests
plus 136 one-shot spawns) briefly reintroduces per-call spawns for the excess,
each with its own inner thread pool. Ordinary daemon bursts stay far below the
cap (an 8-way burst uses exactly one worker process). The cap is configurable via
`SessionScannerWorkerConfig.maxInFlight`; raising it trades queue memory for
fewer spilled spawns.

## Evolution Roadmap: Native In-Worker Indexes and Caches

With the persistent worker lifecycle, multiplexing, cancellation, and fault
isolation established in this slice, subsequent slices can safely move hot
read-side state into native memory without changing the transport layer:

1. **Stat-validated catalog metadata cache**: Retain parsed `CatalogEntry`
   records keyed by `(dev, ino, size, mtime, ctime)` + sidecar stamps inside
   the worker, serving unchanged entries without re-opening `.jsonl` files and
   returning compact delta/ETag responses.
2. **Prompt-time & prefix-hash native cache**: Keep warm chunk-hash midstates
   and prompt-time leaves in native memory so append-only refreshes hash only
   the delta tail without shipping full chunk-hash hex arrays back to V8.
3. **Incremental search-text / artifact projection cache**: Maintain bounded
   LRU byte-budgeted projections in Rust (outside the V8 heap) to directly
   reduce daemon `V8Worker` CPU and peak `heapUsed`.

## Validation and Benchmark Results

### Automated Coverage

- **Rust unit tests (`cargo test --release --frozen`)**: protocol framing,
  `ready`/`ping`/`shutdown`, invalid/oversized request recovery, UTF-8
  multi-byte split safety, `> 256 KiB` auto-chunk upgrade, pre-cancelled sink,
  fair `ThreadBudget` allocation/restoration, unexpected-EOF cancellation, and
  byte-for-byte parity against one-shot for all 7 worker ops on single-threaded
  fixtures.
- **Cross-target check**: `cargo check --target x86_64-pc-windows-msvc` under
  `-D warnings`.
- **CI parity battery**: `.github/scripts/verify-session-scan-helper-parity.cjs`
  verifies `worker` handshake, `ping`/`pong`, `scan-catalog` byte-for-byte
  parity, and `shutdown_ack` across committed and rebuilt binaries.
- **TypeScript real-subprocess suites (`session-scanner-worker.test.ts`,
  `session-scanner-worker.adversarial.test.ts`)**: out-of-order multiplexing,
  concurrency limits, `AbortSignal` cancel propagation, mid-flight crash
  one-shot fallback, exponential crash backoff & recovery, hung-worker ping
  kill, legacy exit-2 and permanent exit-126/127 detection, handshake timeout
  fallback, oversized request pre-send fallback, `id: 0` protocol error
  fail-fast, malformed `chunk`-then-`ok` rejection, lone UTF-16 surrogate
  bypass, mid-batch streaming `onResult` replay without duplicates for both the
  prompt-time and artifact paths, the exact `handshake_timeout` classification,
  idle auto-reap & lazy respawn, parent `SIGKILL` stdin-EOF zero-orphan exit, CLI
  `.unref()` non-hanging exit with a 5-minute idle timeout, top-level
  `await shutdownSessionScannerWorkers()` settlement, disable env vars, and
  output parity across all 7 ops (byte-identical for the deterministic ops,
  per-record for the multi-target streaming ops — see "Output parity scope").

### Daemon Wiring and Backoff Classification Coverage

A later increment added two committed fixtures that close the coverage gaps
reported by the sandbox verification rounds, each with a mutation witness:

- **`packages/cli/src/serve/run-qwen-serve.scanner-worker-shutdown.test.ts`**
  (3 tests) drives the real `runQwenServe` setup and `ServeAppLifecycleController`
  close path. It pins that worker mode is acquired once at startup, that closing
  the daemon releases the mode ref and shuts the workers down, that the worker
  cleanup still runs when the _first_ `addAppDrain` entry (disk-space dispose /
  PR-watch stop) throws, and that the shutdown is skipped while another owner
  still holds worker mode. Merging the two drains back into one callback kills
  the throwing-drain test; dropping the `isSessionScannerWorkerEnabled()` guard
  kills the shared-owner test. The lifecycle controller starts every drain
  independently and awaits them with `Promise.allSettled`, which is the property
  the split relies on.
- **`session-scanner-worker.adversarial.test.ts`** gained a same-tick sibling
  fixture for the outer backoff fast-path in `run()`. A binary path containing a
  NUL makes `spawn()` throw synchronously, so `recordCrash()` arms
  `restartBlockedUntil` while `ensureReady()`'s start promise is still settling
  in the same tick. A second request issued in that tick must be classified
  `backoff`; without the outer gate `ensureReady()` hands it the in-flight start
  promise and it is classified `spawn_error` instead. Removing the outer gate
  therefore kills this fixture. The fast-path is **not** redundant defence: it
  is load-bearing for failure-reason classification whenever a start is in
  flight, which the quiescent-state mutation alone cannot observe.

### Review-Driven Assertion Hardening

A subsequent review round found that several assertions added by this slice
could not fail, and that two fixtures did not exercise the surface they named.
Each was made distinguishing and witnessed by mutation:

- Fixture temp dirs are canonicalised with `realpathSync`, matching the key
  production uses (`resolveSessionScanner`), so a symlinked `TMPDIR` (macOS
  `/var`) no longer hides the worker from `getWorkerStats`.
- The 7-op parity fixture now writes a real `session_artifact_event` record
  (the previous `artifact_recorded` subtype is recognised by neither scanner, so
  that leg compared empty to empty), and the one-shot arm is asserted non-empty
  and discriminating before any comparison.
- `scan-pr-commands` worker coverage now delivers `skip` / `fallback` / `ok`
  frames **out of `idx` order** and compares the map key-for-key against the
  one-shot arm, plus an exit-2 retirement case. Keying by arrival position or
  collapsing `fallback` into `skip` both kill it.
- Mid-batch crash replay is covered for **both** caller shapes: with `onResult`
  (only unseen keys replayed) and without it (the whole batch replayed). Deleting
  either `seenResultKeys` clear kills its twin.
- The backoff test now drives four crashes so the `maxBackoffMs` clamp is
  actually reached; a separate fixture pins that a healthy completion zeroes both
  the crash streak and the backoff window. The cancel test asserts the logged id
  matched a real in-flight task, not merely that a log line exists.
- Rust: the id-0 rejection is counted (two distinct rejections) and no id-0
  result frame may exist; unexpected EOF asserts one terminal frame per queued id
  with the queue tail cancelled; new tests cover `cancel` of a queued request and
  `shutdown` with `force: true`.
- The real-daemon burst now targets workspaces that have never been listed and
  asserts the reused worker's `/proc` CPU ticks increased, so a burst served
  entirely from the session-list snapshot cannot pass it.
- The CI parity battery asserts `pong` and `shutdown_ack` on the rebuilt arm as
  well as the committed one.

The `stableWindowMs` forgiveness branch in `recordCrash` is retained as defensive
code: a served lifetime zeroes the streak on every healthy completion, so the
branch is only reachable through a transient spawn failure after a served
lifetime, which the current fixtures cannot construct. It is reported as a
coverage residual rather than removed.

This increment brings the suites to `cargo test` **126** (124 at the merge plus
the queued-cancel and force-shutdown tests), core worker suites **23** (10
lifecycle + 13 adversarial, three consecutive green runs), and the real-daemon
integration suite **2/2**.

After the later `#20214` and `#20210` merges the counts are `cargo test` **141**,
core worker + affected scanner suites **201** across 8 files, the CLI lifecycle
suite **3/3**, the real-daemon integration suite **2/2**, and the three repository
guard suites **136**. All seven helper ops remain byte-identical to a freshly-run
one-shot, and the TS line-count ratchet and the diff-scoped test-file-size gate
both pass (6 tracked test files, 0 red / 0 yellow).

### Real-Daemon Integration Verification

`integration-tests/cli/qwen-serve-session-scan-worker.test.ts` drives actual
`qwen serve` processes over HTTP with isolated storage and asserts on the real
process tree: one worker reused across an 8-way multi-workspace burst, a
worker-disabled control daemon returning identical rows with zero worker
processes, one-shot fallback serving a cold workspace after the live worker is
`SIGKILL`ed, lazy respawn with a new pid after the crash backoff, and zero
orphan workers after both graceful daemon shutdown and daemon `SIGKILL`.

**Measured scope note**: a repeat listing of an already-scanned workspace is
served from the daemon's metadata/snapshot path without any native scan. This
was established with a no-kill control arm sampling the worker's `/proc` CPU
time: appending fresh transcripts (even 40 new sessions) produced a zero CPU
delta. The persistent-worker win therefore applies to cold native scans
(first listing of a workspace, catalog refreshes that reach the scanner,
prompt-time and prefix-verification work), not to every HTTP listing. Crash
recovery is consequently witnessed against workspaces whose catalog is still
cold.

### Same-Host Interleaved A/B Benchmark

Measured on Linux x64 (`32` logical CPUs, Node.js `v26.12.1`) using
6 alternating `AB / BA` rounds (median reported) against a warm-page-cache
corpus (`64` catalog `.jsonl` files + `.title.json` sidecars, a `2,183,713`-byte
transcript for `verify-prefix`, and an 8-file batch for `scan-prompt-time`).
The worker arm **includes** the initial lazy spawn + `ready` handshake inside
each measured round.

| Scenario                                                | Calls | Spawns (One-shot → Worker) | Total (One-shot → Worker) | Speedup | P50 (One-shot → Worker) | P95 (One-shot → Worker) |
| ------------------------------------------------------- | ----: | :------------------------: | :-----------------------: | ------: | :---------------------: | :---------------------: |
| `scan-catalog` (50× sequential, 64 files)               |    50 |     `50 → 1` (`-98%`)      |   `237.8 ms → 128.4 ms`   | `1.85×` |   `4.45 ms → 2.33 ms`   |   `6.61 ms → 3.95 ms`   |
| `verify-prefix` (`chunkRoot`, 50× sequential, 2.08 MiB) |    50 |     `50 → 1` (`-98%`)      |   `377.1 ms → 230.8 ms`   | `1.63×` |   `7.24 ms → 4.34 ms`   |   `9.16 ms → 5.86 ms`   |
| `scan-prompt-time` (50× sequential, 8-file batch)       |    50 |     `50 → 1` (`-98%`)      |   `142.1 ms → 34.3 ms`    | `4.14×` |   `2.69 ms → 0.58 ms`   |   `3.59 ms → 1.51 ms`   |
| 8-way concurrent mixed (5 waves × 8)                    |    40 |    `40 → 1` (`-97.5%`)     |    `77.6 ms → 62.4 ms`    | `1.24×` |   `7.66 ms → 2.78 ms`   |  `12.56 ms → 12.35 ms`  |

**Scope disclaimer**: Wall-clock savings depend on host CPU count, disk/page
cache residency, and per-call payload size; the deterministic, hardware-independent
win is eliminating per-call `fork+exec` spawns (`50 → 1` / `40 → 1`) and capping
concurrent inner-thread oversubscription.

### Vendored Binary Synchronization Note

All four vendored targets embed the exact production source digest
(`e5b7ef53b735`). `x64-linux` and `riscv64-linux` are rebuilt locally;
`arm64-linux` and `arm64-darwin` cannot be cross-linked on this x64 Linux host
and were taken from the `Verify Session Scan helper` lane artifacts, with each
artifact's embedded digest verified against `--print-source-sha256` before
installation.

The digest moved from `1f1e9c305eb9` to `9c11e5124560` when `#20209` (native
turn-projection collapse) landed on `main` and added `src/turn_projection.rs`.
The merge keeps both sides: `main.rs` declares `mod turn_projection;` and
`mod worker;`, the module-count guard expects 19 tracked files (17 modules plus
`Cargo.toml` and `Cargo.lock`), and `cargo test` runs 124 tests across both
features. All four binaries were rebuilt from the merged source.

It then moved to `2ae0ee92679b` when `#20214` (catalog sidecar masks and directory
fingerprints) added `src/dir_fingerprint.rs` and extracted the catalog scan/write
body into `scan_catalog_to_writer(out: &mut W)`. The textual auto-merge spliced
this slice's `sink: W` signature onto upstream's body and left the writer ignoring
its own `out` parameter, which produced 14 compile errors; the resolution keeps
upstream's writer verbatim and reduces `cmd_scan_catalog_to(sink)` to a thin
`BufWriter` wrapper that delegates with `&mut out` and flushes. The guard moved to
20 tracked files (18 modules) and `cargo test` to 132.

It is now `e5b7ef53b735` after `#20210` (Rust cold restore and transcript page
selection) added `src/transcript_select.rs`. `main.rs` keeps both the `worker`
argv branch and the `select-restore` / `select-transcript-page` dispatch, the
usage string lists all of them, the guard expects **21** tracked files (19
modules plus `Cargo.toml` and `Cargo.lock`), and `cargo test` runs **141** tests.
The CI parity battery keeps both appended blocks — upstream's select-restore /
select-transcript-page 1T-vs-4T and committed-vs-rebuilt parity, and this slice's
worker session with `pong`/`shutdown_ack` asserted on both arms.
