# Decouple Automatic Channel Restore from Daemon Startup Readiness & Parallelize Worker Connects

[English](daemon-startup-channel-decouple.md) | [简体中文](daemon-startup-channel-decouple.zh-CN.md)

## Problem and Goal

During `qwen serve` startup, `completeRuntimeStartup()` previously awaited `manager.startInitial(opts.channelSelection)` before calling `markServeAppStartupReady()`, `publishLiveDiscovery()`, `clearRuntimeStartupTimer()`, and `markRuntimeReady()`. Because channel worker initialization spawns a child process, restores dormant session routes, and completes external platform authentication and `channel.connect()` calls before sending IPC `ready`, the entire HTTP/Web Shell/ACP daemon stayed in `daemon_runtime_starting` for the full external network latency window (14.7 s observed in production TLS daemon restarts). This blocked `qwen daemon start --wait`, exhausted the 3 s settle window in `qwen daemon start`, and delayed early HTTP/Web Shell/ACP requests.

Inside the channel daemon worker (`packages/cli/src/commands/channel/daemon-worker.ts`), multi-channel startup also executed `channel.connect()` sequentially in a `for` loop, summing remote platform RTTs linearly across all configured channels.

The goal of this slice is to:

1. Decouple automatic `serve.channels` restoration (`channelSelectionFromSettings === true`) from daemon `runtimeReady` so HTTP, Web Shell, and ACP become available immediately once the core runtime mounts, while exposing `starting` → `running` (or failure degradation) through `/daemon/status`.
2. Preserve strict fail-fast startup semantics for explicit CLI `--channel` selections (`channelSelectionFromSettings === false`).
3. Parallelize `channel.connect()` inside the channel worker while strictly preserving abort semantics, deterministic `connected` ordering, best-effort `disconnect()` cleanup, and serialized IPC startup-failure reporting with the 64-entry truncation protocol.

## Design Decisions

### 1. Decoupled Background Startup for `serve.channels`

- **Split by selection provenance**:
  - Explicit CLI `--channel` (`channelSelectionFromSettings === false`) retains its synchronous blocking path inside `completeRuntimeStartup()`, including `closeServerAfterChannelWorkerStartupFailure = true` and `runtimeStartupTimeout` enforcement.
  - Settings-driven `serve.channels` (`channelSelectionFromSettings === true`), whose existing contract is already non-fatal degradation into `channelRestoreFailures`, now kicks off background channel startup right before `markServeAppStartupReady()` (closing any window where early requests during `publishLiveDiscovery()` could observe `disabled` or race ahead of the initial restore) and proceeds without awaiting channel connect through `publishLiveDiscovery()`, `runtimeStartupSettled`, `clearRuntimeStartupTimer()`, and `markRuntimeReady()`.
- **Startup timeout isolation**: Because `clearRuntimeStartupTimer()` runs before background channel startup awaits external network connect, `runtimeStartupTimeout` cannot kill an already-ready HTTP runtime; channel startup remains bounded by the supervisor's own `startupTimeoutMs`.
- **Starting-state visibility**: Before `channelWorkerManager` or its initial `ChannelWorkerGroup` produces a live supervisor snapshot, `/daemon/status` (`runtime.channelWorker`, `runtime.channelWorkers`) and `/workspace/channel` project `state: 'starting'` (`transition: 'starting'`, `pendingSelection`) from the active background selection and boot-resolved workspace groups. Once supervisors spawn and connect, live snapshots seamlessly take over (`starting` → `running`, or `disabled` + `channel_restore_failed` issues on failure).
- **Cohesive helper extraction**: Pending-state builders, restore-failure attribution, the worker TLS trust check, and the background startup lifecycle controller live in `packages/cli/src/serve/channel-startup.ts`, keeping `run-qwen-serve.ts` below its file-size ratchet ceiling.

### 2. Concurrency, Serialization, and Shutdown Invariants

- **Strict FIFO ordering against concurrent control APIs**: Inside `ensureChannelWorkerManager()`, as soon as `channelWorkerManager` is instantiated and before the shared `ensureChannelWorkerManager()` promise resolves to any concurrent caller (`PUT /workspace/channel`, `DELETE /workspace/channel`, `POST /workspace/channel/reload`, or late `POST /workspaces` registration), `startInitial(selection, { releaseLeaseOnFailure: true })` is synchronously enqueued as the first operation on the manager's serialized control lane.
- **Atomic failure lease release inside the control lane**: Passing `{ releaseLeaseOnFailure: true }` to `startInitial()` ensures that if background startup fails during group resolution, group construction, or `candidate.start()`, candidate shutdown and pidfile lease release complete atomically inside the same lane slot before any queued operator mutation runs. Failed background startup therefore cannot clobber a subsequent `PUT /workspace/channel` by issuing an out-of-band `stopSelection()`, and any restore failures recorded on that rejection are immediately cleared once the queued operator mutation succeeds and calls `channelRestoreFailures.clearAll()`.
- **Prompt, leak-free shutdown during background startup**:
  - `ensureChannelWorkerManager()` checks `shuttingDown || channelControlDraining || runtimeStartupError !== undefined` after every `await` and before assigning `channelWorkerManager`, rejecting with `{ code: 'daemon_draining' }` so concurrent control routes map it to HTTP 503 rather than 500.
  - `ChannelWorkerManager.shutdown()` immediately triggers `stop()` on any in-flight `startInitial` group (`initialStartingGroup`) so `handle.close()` terminates starting worker child processes in milliseconds instead of waiting for `startupTimeoutMs`, and `applySelection` aborts without committing if `draining` latches during `resolveGroups()` or `candidate.start()`.
  - `handle.close()` awaits any in-flight `channelWorkerManagerStarting`, runs `channelWorkerManager.shutdown()` (or removes an unowned pidfile), and awaits background startup settlement so no stray failure handler or pidfile write runs after `close()` returns. Draining rejections do not record bogus `channelRestoreFailures`.
  - Non-shutdown workspace disposal (`disposeRuntime`) awaits any in-flight `channelWorkerManagerStarting` before running workspace channel cleanup.

### 3. Concurrent `channel.connect()` Inside the Channel Worker

- **Parallel connection with deterministic output**: `runChannelDaemonWorker()` connects all instantiated channels concurrently with `Promise.allSettled` and materializes `connected` in the original configured `channels` map order after settlement, independent of platform RTT jitter.
- **Serialized IPC failure-report lane**: `reportStartupToSupervisor()` correlates acknowledgements via unnumbered `channel_startup_report_ack` messages, and `channel-worker-supervisor.ts` enforces that `channel_startup_failures_truncated` arrives strictly after exactly `MAX_CHANNEL_STARTUP_FAILURES` (64) `channel_startup_failure` reports. Therefore, while `channel.connect()` runs concurrently, `opts.reportStartup(...)` calls are serialized one-at-a-time on a dedicated `reportLane`, guaranteeing single in-flight acks, immediate reporting of fast failures even when a sibling channel hangs, and strict 64-before-truncated ordering.
- **Linked abort controller**: An internal `AbortController` mirrors `startupSignal` and also aborts all remaining in-flight `channel.connect()` calls immediately if `opts.reportStartup` rejects fatally, triggering full startup rollback (`disconnectWorkerChannels`, `bridge.stop()`, `router.dispose()`). All-failed startup continues to throw `No channels connected.`.

## Verification and Measured A/B Performance

### Functional Verification

- Unit tests in `packages/cli/src/serve/channel-startup.test.ts` and `packages/cli/src/serve/channel-worker-manager.boot-restore.test.ts` cover pending snapshot projection (including primary and registry branches), boot/late restore failure attribution (including `all`-mode log-only handling), atomic lane-local lease release on failure (including dropping a stopped candidate when rollback lease release throws so later mutations stay recoverable, and keeping `daemon_draining` when a throwing lease release fires on draining aborts), and immediate shutdown interruption during `resolveGroups()` and `candidate.start()`.
- Integration tests in `packages/cli/src/serve/run-qwen-serve.channel-decouple.test.ts` and `packages/cli/src/serve/run-qwen-serve.test.ts` cover decoupled `serve.channels` readiness (`starting` → `running`, `/workspace/channel` starting projection, surviving past `runtimeStartupTimeoutMs`), failure degradation (`channelRestoreFailures` + lease release), prompt `close()` with both mock supervisors (checking both stderr and empty restore-failure records) and a real spawned worker child process (`ESRCH` zero-orphan check), mid-construction 503 draining without constructing a manager, deterministic `PUT`/`DELETE`/`POST reload` serialization behind in-flight background startup, and unchanged strict failure/timeout semantics for explicit `--channel`.
- Worker tests in `packages/cli/src/commands/channel/daemon-worker.parallel-connect.test.ts` and `packages/cli/src/commands/channel/daemon-worker.test.ts` verify causal 3-channel concurrent connect overlap and deterministic configured ordering, serialized single-in-flight `reportStartup` acks across 65+ concurrent failures with strict truncation ordering, partial-failure disconnect cleanup, `startupSignal` abort suppression at both catch-entry and report-lane boundaries, and fatal report-failure rollback.

### Interleaved A/B Benchmark Results

Measured across 5 interleaved AB/BA pairs (`origin/main` at `f52a79d5ab5` vs. this branch, fresh isolated Node `v26.12.1` subprocess per trial, identical `packages/cli/` resolution depth):

1. **Daemon `serve.channels` startup with a real spawned worker taking 2,500 ms before IPC `ready`**:
   - `listen → runtimeReady` median (mean): **2,549.5 ms** (2,548.5 ms) → **0.0 ms** (0.0 ms; settled before listener handle return; **-2,549.5 ms**).
   - `listen → first ready /daemon/status` (HTTP 200 without `daemon_runtime_starting`) median (mean): **2,607.7 ms** (2,648.8 ms) → **77.4 ms** (77.6 ms; **-2,530.3 ms / -97.0%**).
   - `runtime.channelWorker.state` at `runtimeReady`: `running` (5/5) → `starting` (5/5), converging to `running` in 2,588.8 ms median (5/5).
2. **Worker multi-channel `connect()` with 3 channels hitting a local HTTP server with 300 ms per-request RTT**:
   - Connect phase (`first HTTP hit → sendReady`) median (mean): **929.8 ms** (941.3 ms) → **321.5 ms** (321.3 ms; **-608.3 ms / -65.4% / 2.89× faster**).
   - Total `runChannelDaemonWorker()` startup median (mean): **1,652.1 ms** (1,567.8 ms) → **824.5 ms** (826.4 ms; **-827.6 ms / -50.1% / 2.00× faster**).
   - Observed server-side max concurrent `connect()` requests: **1** (5/5) → **3** (5/5); `connected` channel order remained `['bench-a', 'bench-b', 'bench-c']` in all trials.

_Scope note_: Loopback synthetic delays isolate the scheduling and concurrency gains deterministically; absolute production wall-clock savings scale with the actual remote platform handshake latency and number of configured channels.

## Status

Implemented and verified with unit tests, integration tests, real child-process orphan checks, interleaved A/B benchmarks, build, bundle, typecheck, lint, and file-size ratchet checks.
