# Daemon (`qwen serve`) Startup Fast-Path & Pre-Listen Optimization (Slice 1A)

[English](2026-12-10-daemon-startup-fastpath-prelisten.md) | [简体中文](2026-12-10-daemon-startup-fastpath-prelisten.zh-CN.md)

**Status:** Implemented and verified locally (2026-12-10)

## Problem Statement & Motivation

`qwen serve` ships a fast path (`packages/cli/src/serve/fast-path.ts`) and a
deferred-runtime boot mode (`deferRuntimeUntilFirstHealth: true`) so the daemon
can bind its listening socket and answer `/health` quickly before evaluating the
full runtime module graph. In practice, five pre-listen regressions and gaps
blunted that design:

1. **Unconditional pre-listen load of channel runtime and `@qwen-code/qwen-code-core` root barrel:**
   - Before calling `server.listen()`, `packages/cli/src/serve/run-qwen-serve.ts`
     unconditionally executed `await loadChannelWebhookConfigRuntime()` whenever
     `deferRuntimeUntilFirstHealth` was enabled, even with zero configured
     channels. That dynamic import loaded
     `packages/cli/src/commands/channel/runtime.ts`, which statically imported
     the `@qwen-code/qwen-code-core` root barrel, `config/settings.ts`, and
     `commands/extensions/utils.ts`.
   - A second dynamic pre-listen import
     (`await import('./server/pr-watch-config.js')`) pulled in
     `packages/cli/src/serve/server/pr-watch-store.ts` solely for the 4-entry
     `PR_TRANSITION_TYPES` set; `pr-watch-store.ts` in turn imported
     `packages/cli/src/commands/channel/pidfile.ts`, which also statically
     imported the `@qwen-code/qwen-code-core` root barrel.
   - Because both edges were dynamic `import()` calls, the static fast-path
     bundle closure check did not catch them. On `origin/main` (`0ab0c3743e0`),
     a 1-workspace `qwen serve` process loaded **314 chunks (13.95 MiB)** before
     `listen()`, including the 5.34 MiB core root barrel chunk.
2. **Repeatable `--workspace` arguments fell back off the fast path:**
   - Multi-workspace production daemons commonly pass many `--workspace` flags
     (for example, 23 workspaces). `parseServeFastPathArgs()` returned
     `{ kind: 'fallback' }` whenever `--workspace` appeared more than once,
     forfeiting `bootSettings` and `deferRuntimeUntilFirstHealth` and loading
     **345 chunks (14.41 MiB)** before `listen()`.
3. **Direct `node dist/cli.js serve` launches bypassed V8 compile cache:**
   - `packages/cli/src/cli.ts` only called `nodeModule.enableCompileCache?.()`
     on the slow path before importing `./llm.js`. Direct `node dist/cli.js
serve` launches that matched the fast path never enabled Node's compile
     cache.
4. **Synchronous `git --version` probe and duplicate host capability probes:**
   - `packages/cli/src/serve/git-availability.ts` probed `git` with blocking
     `execFileSync('git', ['--version'])`, and `run-qwen-serve.ts` probed
     `isNativeDirectoryPickerAvailable()`, `isLocalPathOpenAvailable()`, and
     `isLocalTerminalAvailable()` during bootstrap without passing those results
     to `createServeApp()`, causing `server.ts` to re-scan `PATH` / host state
     when building the runtime app.
5. **Conservative 1,000 ms fallback wait when no `/health` probe arrives:**
   - `FAST_PATH_RUNTIME_START_FALLBACK_MS` waited a full `1_000 ms` after
     `listen()` before starting the deferred runtime when started manually
     without an external `/health` probe.

## Scope Boundaries

### In scope

- Keep pre-listen execution free of `@qwen-code/qwen-code-core` root barrel,
  `config/settings.ts`, `serve/server.ts`, and `commands/channel/runtime.ts`,
  protected by a runtime regression guard test.
- Support multiple `--workspace` flags on the serve fast path with full parity
  against `packages/cli/src/commands/serve.ts`.
- Enable V8 compile cache before entering the `serve` fast path in
  `packages/cli/src/cli.ts`.
- Replace synchronous `git` probing on the daemon lifecycle with non-blocking
  async priming + shared caching, and pass bootstrap-probed host capabilities
  through to `createServeApp()`.
- Tighten `FAST_PATH_RUNTIME_START_FALLBACK_MS` from `1_000 ms` to `500 ms`
  while preserving `FAST_PATH_RUNTIME_START_AFTER_HEALTH_MS` (`50 ms`) and all
  existing deferred-runtime test contracts.

### Out of scope

- Post-listen runtime initialization phases (ACP bridge startup, workspace
  recovery, session scan indexing, or MCP pool warmup).
- Splitting the remaining static `run-qwen-serve.ts` pre-listen chunks (4.29 MiB
  across 147 chunks) into further sub-slices.
- Changing the public `ServeOptions['workspace']` API contract for embedded
  callers (it remains `string | undefined`).

## Proposed Solution

### 1. Lazy channel webhook auth runtime & eliminating pre-listen core barrel leaks

- Update `createDeferredChannelWebhookAuth()` in
  `packages/cli/src/serve/deferred-channel-webhook-auth.ts` to accept
  `loadRuntime: () => Promise<ChannelWebhookConfigRuntime>` and return an async
  authenticator `(req, res) => Promise<boolean>`.
- Move `loadChannelWebhookConfigRuntime()` (with its single-flight cached
  promise and reject-clearing recovery) into `deferred-channel-webhook-auth.ts`.
- In `createDelegatingServeApp()`, `await` the deferred webhook authenticator
  only when an actual `POST /channels/:channelName/webhooks/:source` request
  arrives during the deferred window; invalid URL path segments still reject
  with HTTP `401` before calling `loadRuntime()`.
- Migrate `packages/cli/src/commands/channel/runtime.ts` and
  `packages/cli/src/commands/channel/pidfile.ts` off the
  `@qwen-code/qwen-code-core` root barrel onto fine-grained subpaths
  (`@qwen-code/qwen-code-core/config/storage.js`,
  `@qwen-code/qwen-code-core/telemetry/daemon-tracing.js`, and
  `@qwen-code/qwen-code-core/utils/process-liveness.js`), and remove both entries
  from `eslint.legacy-core-barrel-imports.mjs`.
- Lazy-import `../extensions/utils.js` inside `loadChannelsFromExtensions()` in
  `commands/channel/runtime.ts` so `loadChannelsConfig()` does not eagerly pull
  the extensions manager graph.
- Define `PrTransitionType` and `PR_TRANSITION_TYPES` directly in
  `packages/cli/src/serve/server/pr-watch-config.ts` and re-export them from
  `packages/cli/src/serve/server/pr-watch-store.ts` so the pre-listen config
  validation import stays pure (zero I/O and no `pr-watch-store` / `pidfile`
  dependency).
- Add a runtime regression guard test in `packages/cli/src/serve/fast-path.test.ts`
  that resets modules, registers throwing `vi.doMock` traps for
  `@qwen-code/qwen-code-core`, `../config/settings.js`, `./server.js`, and
  `../commands/channel/runtime.js`, and verifies `runQwenServe()` with
  `deferRuntimeUntilFirstHealth: true` reaches `listen()` and serves
  `GET /health` with zero forbidden imports.

### 2. Multi-`--workspace` support on the serve fast path

- Keep the public `ServeOptions['workspace']` type unchanged and introduce an
  internal `ServeFastPathOptions = Omit<ServeOptions, 'workspace'> & { workspace?: string | string[] }`
  in `packages/cli/src/serve/fast-path.ts`.
- Handle `--workspace` in `parseServeFastPathArgs()` by accumulating repeated
  occurrences in declaration order: a single occurrence stores `string`
  (preserving existing expectations), and two or more occurrences store
  `string[]` matching yargs's `array: true` output.
- Empty or whitespace-only values (`--workspace=`, `--workspace ''`,
  `--workspace '   '`) in any position return `{ kind: 'fallback' }`, preserving
  yargs + `resolveWorkspaceInputs()` error handling.
- Update `bootstrapServeFastPathEnvironment()` to resolve the primary workspace
  via `primaryWorkspaceArg(workspace) ?? process.cwd()`, matching
  `packages/cli/src/commands/serve.ts`.

### 3. Early V8 compile cache, async `git` probe, host probe reuse, and tighter fallback timer

- **Early compile cache (`packages/cli/src/cli.ts`):** Call
  `nodeModule.enableCompileCache?.()` once before entering `route === 'serve'`
  (for `route === 'serve' || route === 'default'`), removing the duplicate call
  before `import('./llm.js')`. `version`, `help`, `mcp`, `memory`,
  `managed-runtime-worker`, and `session-send-mcp` remain untouched by this
  change (the later Managed Runtime worker slimming enables the cache for
  `managed-runtime-worker` and `managed-runtime-bootstrap-worker` without
  publishing it to workspace shells); Node's native
  `NODE_DISABLE_COMPILE_CACHE` and `NODE_COMPILE_CACHE` semantics are
  preserved.
- **Non-blocking `git` availability (`packages/cli/src/serve/git-availability.ts`):**
  Add `primeGitAvailability()` and `getGitAvailability()` backed by a single-flight
  async `execFile('git', ['--version'], { timeout: 3000, windowsHide: true })`
  that populates the shared process cache read by synchronous `isGitAvailable()`.
  Call `void primeGitAvailability()` inside `handleListening` (after `listen()`,
  zero T1 cost), `await getGitAvailability()` inside async bootstrap
  `/capabilities` and `/daemon/status` handlers as well as `buildRuntime()`'s
  `Promise.all`, and pass `gitWorkspaceCloneAvailable` into `createServeApp()`
  via `ServeAppDeps`.
- **Host capability probe reuse (`packages/cli/src/serve/run-qwen-serve.ts` & `server.ts`):**
  Evaluate `isNativeDirectoryPickerAvailable()`, `isLocalPathOpenAvailable()`,
  and `isLocalTerminalAvailable()` once in `runQwenServe()`, cache them in a
  `HostCapabilities` object, and pass that object to both
  `createBootstrapServeApp()` and `createServeApp()`.
- **Tighten `FAST_PATH_RUNTIME_START_FALLBACK_MS`:** Reduce from `1_000 ms` to
  `500 ms` while keeping `FAST_PATH_RUNTIME_START_AFTER_HEALTH_MS = 50 ms`.

## Design Decisions & Trade-offs

- **500 ms vs. shorter fallback timer:** Existing deferred-runtime tests wait
  `250 ms` after `listen()` and then verify `/capabilities` still hits bootstrap
  and `/health` triggers the `50 ms` health timer rather than the fallback timer.
  Setting the fallback to `500 ms` cuts 500 ms off non-probed manual starts
  while keeping a 2x safety margin over the 250 ms test window to prevent CI
  timing flakes.
- **No speculative pre-listen chunk prefetch:** Speculatively importing the
  runtime graph right after `listen()` would contend with the first `/health`
  response and violate the deferred-runtime isolation invariant. Keeping the
  `50 ms` post-health delay preserves sub-25 ms first-`/health` latency.
- **Async `getGitAvailability()` instead of returning `false` while pending:**
  Bootstrap `/capabilities` and `/daemon/status` are already async handlers;
  awaiting the shared in-flight probe avoids transiently misreporting
  `git_workspace_clone` as unavailable while never blocking the event loop or
  `listen()`.
- **Multi-workspace non-probed `listenToReadyMs` trade-off:** Previously,
  23-workspace daemons fell back to yargs with
  `deferRuntimeUntilFirstHealth: false`, starting runtime work immediately on
  listen (at the cost of a 671–1,445 ms `processToListenMs` and a 260 ms first
  `/health`). With multi-workspace fast-path enabled, `processToListenMs` drops
  by 47.5–62.0% and launcher-probed `/health` drops from 260.3 ms to 16.6 ms
  (and `spawnToReadyMs` drops by 15.1%); when no `/health` probe arrives at all,
  the daemon intentionally waits the 500 ms fallback window before starting the
  runtime.
- **TS file-size ratchet compliance:** Consolidating the three host capability
  booleans into `HostCapabilities` and co-locating
  `loadChannelWebhookConfigRuntime()` in `deferred-channel-webhook-auth.ts`
  brought `run-qwen-serve.ts` to 12,343 lines — exactly at its 12,343 pin, with
  no headroom — and kept `server.ts` at 4,992 lines (below the 5,001 ceiling).
  The ratchet compares `lines > ceiling`, so the first added line would fail.
  Round 2 below buys that headroom back.

## Constraints & Risks

- **File-size ratchet (`scripts/ts-file-size-ratchet.json`):** Both
  `run-qwen-serve.ts` (ceiling 12,343) and `server.ts` (ceiling 5,001) are
  pinned, and ceilings only ever go down. At the first reviewed head they
  measured 12,343 (at the pin, zero headroom) and 4,992 lines; after round 2
  and the merge of `origin/main` they measure 12,321 and 4,988.
- **Fast-path bundle closure check (`scripts/check-serve-fast-path-bundle.js`):**
  `deferred-channel-webhook-auth.ts` statically imports only lightweight modules
  (`node:crypto`, `@qwen-code/channel-base`, `stdioHelpers.js`) and loads
  `commands/channel/runtime.ts` dynamically; verified passing on `DEV=true npm run bundle`.
- **Vitest mock coupling for core subpath imports:** Migrating `channel/runtime.ts`
  and `channel/pidfile.ts` off the root barrel required updating their unit
  tests (`runtime.test.ts`, `pidfile.test.ts`) to mock the subpath specifiers.
  All 37 channel test files (803 tests) were executed and passed.

## Validation Plan & Measured A/B Results

### Measurement methodology

- **Arms:** Built identically from merge-base `origin/main` (`0ab0c3743e0`) in an
  isolated detached worktree (Base) vs. this branch (New), using `npm run build`
  and `npm run bundle` on Node `v26.12.1` (`linux-x64`, 32 vCPU).
- **Isolation:** Every child ran `node <arm>/dist/cli.js serve --port 0 --hostname 127.0.0.1 --no-web`
  with stripped `QWEN_*` / `NODE_*` env vars and fresh temporary `HOME`,
  `QWEN_HOME`, `TMPDIR`, and workspace directories.
- **Interleaving:** Timing scenarios ran **7 rounds** in strictly alternating
  order (even rounds Base → New, odd rounds New → Base) to eliminate OS page
  cache ordering bias. Readiness was observed by polling `GET /daemon/status`
  (a bootstrap route that does not trigger deferred startup) until
  `runtime.loading !== true`.
- **Pre-listen chunk accounting:** Measured in a separate pass (never mixed into
  timing runs) via a Node `module.register` `load()` hook cut off at the exact
  `qwen serve listening on ` line.

### Pre-listen loaded chunks & bytes (deterministic)

| Scenario         | Base (`0ab0c3743e0`)                 | New (branch)                       | Delta                                         |
| ---------------- | ------------------------------------ | ---------------------------------- | --------------------------------------------- |
| 1 `--workspace`  | 314 files / 14,631,235 B (13.95 MiB) | 147 files / 4,495,908 B (4.29 MiB) | **-167 files (-53.2%) / -9.67 MiB (-69.3%)**  |
| 23 `--workspace` | 345 files / 15,112,731 B (14.41 MiB) | 147 files / 4,495,908 B (4.29 MiB) | **-198 files (-57.4%) / -10.12 MiB (-70.3%)** |

### Startup timing A/B (median of 7 interleaved rounds)

| Scenario                             | Metric                           | Base (ms) | New (ms) |                                Delta |
| ------------------------------------ | -------------------------------- | --------: | -------: | -----------------------------------: |
| `1-ws / cold-cache`                  | `processToListenMs`              |   1,019.0 |    520.0 |                           **-49.0%** |
| `1-ws / cold-cache`                  | `runQwenServeToListenMs`         |     644.0 |     90.0 |                           **-86.0%** |
| `1-ws / cold-cache`                  | `listenToReadyMs` (no `/health`) |   1,646.8 |  1,505.3 |                            **-8.6%** |
| `1-ws / cold-cache`                  | `spawnToReadyMs`                 |   2,716.5 |  2,074.8 |                           **-23.6%** |
| `1-ws / warm-direct`                 | `processToListenMs`              |   1,068.0 |    354.0 |                           **-66.9%** |
| `1-ws / warm-direct`                 | `runQwenServeToListenMs`         |     679.0 |     70.0 |                           **-89.7%** |
| `1-ws / warm-direct`                 | `listenToReadyMs` (no `/health`) |   1,727.9 |    960.7 |                           **-44.4%** |
| `1-ws / warm-direct`                 | `spawnToReadyMs`                 |   2,884.0 |  1,328.8 |                           **-53.9%** |
| `1-ws / warm-explicit-cache`         | `processToListenMs`              |     647.0 |    375.0 |                           **-42.0%** |
| `1-ws / warm-explicit-cache`         | `runQwenServeToListenMs`         |     399.0 |     75.0 |                           **-81.2%** |
| `1-ws / warm-explicit-cache`         | `listenToReadyMs` (no `/health`) |   1,525.9 |  1,039.1 |                           **-31.9%** |
| `1-ws / warm-explicit-cache`         | `spawnToReadyMs`                 |   2,265.4 |  1,426.1 |                           **-37.0%** |
| `1-ws / warm-direct + /health`       | `processToListenMs`              |   1,138.0 |    395.0 |                           **-65.3%** |
| `1-ws / warm-direct + /health`       | `firstHealthMs`                  |      11.1 |     20.6 |                              +9.5 ms |
| `1-ws / warm-direct + /health`       | `spawnToReadyMs`                 |   1,894.8 |  1,396.4 |                           **-26.3%** |
| `23-ws / cold-cache`                 | `processToListenMs`              |   1,445.0 |    549.0 |                           **-62.0%** |
| `23-ws / cold-cache`                 | `spawnToReadyMs` (no `/health`)  |   2,289.7 |  2,163.1 |                            **-5.5%** |
| `23-ws / warm-direct + /health`      | `processToListenMs`              |     696.0 |    342.0 |                           **-50.9%** |
| `23-ws / warm-direct + /health`      | `firstHealthMs`                  |     260.3 |     16.6 |                           **-93.6%** |
| `23-ws / warm-direct + /health`      | `spawnToReadyMs`                 |   1,407.8 |  1,195.1 |                           **-15.1%** |
| `23-ws / warm-direct` (no `/health`) | `processToListenMs`              |     671.0 |    352.0 |                           **-47.5%** |
| `23-ws / warm-direct` (no `/health`) | `listenToReadyMs`                |     521.9 |  1,021.4 | +499.5 ms (deferred fallback window) |

**Caveats:** Loopback wall-clock milliseconds vary with host CPU speed and OS
load. The deterministic gains are the 69.3–70.3% drop in pre-listen loaded
bytes, the elimination of 167–198 pre-listen chunks (including the 5.34 MiB core
root barrel), the default V8 compile cache activation on direct
`node dist/cli.js serve` (`baseCreatedDefaultCompileCache=false`,
`newCreatedDefaultCompileCache=true`), and the elimination of duplicate host
capability and synchronous `git` probes.

## Acceptance Criteria

- [x] `deferRuntimeUntilFirstHealth` no longer loads `@qwen-code/qwen-code-core`
      root barrel, `config/settings.ts`, `serve/server.ts`, or
      `commands/channel/runtime.ts` before `listen()`, enforced by a runtime
      regression guard test in `fast-path.test.ts` (confirmed via mutation test).
- [x] `parseServeFastPathArgs()` and `tryRunServeFastPath()` support multiple
      `--workspace` arguments with yargs parity, primary workspace settings
      bootstrap, and fallback on empty/blank values.
- [x] `cli.ts` enables Node's V8 compile cache once before entering `route === 'serve'`
      without duplicating calls on fallback or affecting `version` / `help`.
- [x] `git` availability is primed asynchronously after `listen()`, awaited in
      async capability/status/runtime paths, and all four host capability flags are
      reused in `createServeApp()`.
- [x] `FAST_PATH_RUNTIME_START_FALLBACK_MS` is tightened to `500 ms` with all
      deferred-runtime tests passing.
- [x] Build, bundle, fast-path bundle check, typecheck, lint, format,
      `ts-file-size-ratchet`, unit tests, and interleaved A/B benchmarks all pass.

## Round 2 — review follow-ups

Nine review findings landed in this PR. Two change behaviour, one corrects this
document, and six close coverage gaps that let a regression pass green.

**Behaviour**

- **Compile cache reaches spawned children.** The first round discarded
  `enableCompileCache()`'s result, so a direct `node dist/cli.js serve` cached
  only the parent while every ACP/tool child recompiled the graph.
  `publishEntryCompileCache()` in `config/compile-cache.ts` now mirrors the
  launcher gate in `scripts/cli-entry.js` and publishes
  `QWEN_CODE_PENDING_COMPILE_CACHE` only when this call enabled the cache, a
  directory was returned, and `NODE_COMPILE_CACHE` is unset. The existing
  `publishPendingCompileCache()` consumers turn that into `NODE_COMPILE_CACHE`
  for children. The env key now has one owner instead of a third literal copy.
- **A secret-authenticated webhook sees the startup failure, not a 401.** When
  the deferred runtime rejected, a webhook POST that had already passed the
  secret check fell through to the bootstrap bearer wall and got `401`, telling
  a correctly authenticated provider its credentials were wrong. The delegating
  app now tracks `webhookPassed` and answers `503` with
  `RUNTIME_STARTUP_FAILED_ENVELOPE`, exactly as the adjacent pre-auth branch
  does. Bearer-authenticated requests still fall through to the bootstrap app
  so its host/CORS gates keep running.

**Ratchet headroom**

`run-qwen-serve.ts` sat exactly at its 12,343 pin, so the webhook fix had no
room. The three host probes and their per-run cache moved into
`serve/host-capabilities.ts` (`createHostCapabilitiesProbe()`), which keeps the
same static closure — both probe modules were already in it. That bought 8
lines back; after merging `origin/main` the file measures 12,321 lines (22 below
the pin) and `server.ts` 4,988.

**Coverage**

- The pre-listen import guard runs for both a single workspace and repeated
  `--workspace`, and a third case pins a branch only repeated `--workspace` can
  reach: the registration-count guard must reject before `listen()` without
  loading the runtime graph. The guard deliberately issues no HTTP request other
  than `/health` — answering `/capabilities` starts lazy settings/core imports
  whose in-flight promises land in the _next_ case's mock registry and would be
  misattributed to it.
- The compile-cache test covers the `default` route, an explicit
  `NODE_COMPILE_CACHE`, and a non-`ENABLED` status, and skips visibly on Node
  22.0.x where `module.enableCompileCache` does not exist yet.
- The webhook authenticator has arms for an already-committed response
  (`headersSent`, `writableEnded`) and for the loader's reject-clearing retry
  and single-flight sharing.
- `loadChannelsFromExtensions()` is exercised with a real extension-declared
  plugin, an unresolvable entry, inactive/channel-less extensions, and a failing
  extension manager. The module load itself moved **outside** the reporting
  `try`: a broken build now propagates to the caller and fails startup loudly
  instead of reporting a successful start with zero extension channels. All
  three call sites await it unguarded, so the rejection surfaces as a startup
  error; the per-entry `try` still isolates one bad extension from the others.
- The compile-cache publish gate has direct per-clause unit coverage: explicit
  cache wins, refused status, unknown enabled sentinel, missing directory,
  missing probe result, a zero-valued sentinel, and the hand-off to children
  including the disable switch.
- A git-less host arm asserts neither bootstrap envelope advertises
  `git_workspace_clone`.
- The probe-reuse test holds the `git` probe pending until after `listen()`
  resolves, so awaiting or moving the prime before `listen()` hangs the boot
  instead of passing.

**Re-measured after round 2.** The tables above are the round-1 measurement at
their own base (`0ab0c3743e0`) and are kept as that round's record. Round 2 was
re-measured against the current merge-base `635a76be0bb`, same toolchain, same
7-round interleaving, baseline arm verified to contain none of this change:

| Scenario      | Pre-listen base          | Pre-listen new          | Delta                            |
| ------------- | ------------------------ | ----------------------- | -------------------------------- |
| 1 workspace   | 314 files / 14,637,450 B | 149 files / 4,500,132 B | -165 files / -9.67 MiB (-69.3%)  |
| 23 workspaces | 345 files / 15,118,946 B | 149 files / 4,500,132 B | -196 files / -10.13 MiB (-70.2%) |

Process-to-listen medians: 1 ws cold 887→438 ms (-50.6%), 1 ws warm direct
1,297→432 ms (-66.7%), 1 ws warm explicit cache 769→453 ms (-41.1%), 1 ws warm
probed 1,204→413 ms (-65.7%), 23 ws cold 1,436→578 ms (-59.7%), 23 ws warm probed
853→433 ms (-49.2%). First `/health` with 23 workspaces: 308.7→23.1 ms (-92.5%).
Spawn-to-ready improved in every scenario.

Three regressions are disclosed rather than smoothed over: with 23 workspaces
the baseline was not deferred and started runtime work at listen, so its
listen-to-ready is shorter (cold 1,027→1,738.6 ms, warm probed 655.4→984.8 ms)
while its process-to-listen is 2–3x slower; serve-entry-to-listen rises for 23
workspaces because the baseline's figure excludes the full-parser work paid
before that measurement began; and in the 1 ws probed case listen-to-ready rose
831.8→928 ms with first `/health` 11.5→20.9 ms. On a direct single-workspace
launch the baseline created no compile cache and this change does; with 23
workspaces both created one because the baseline fell back to the slow path,
which enables it.

**Documented correction:** the first round reported 12,340 lines for
`run-qwen-serve.ts`; the measured value at that head was 12,343 — at the pin,
not below it. Both language versions are corrected above.
