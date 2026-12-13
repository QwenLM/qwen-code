# Pre-warmed Workspace-Unbound ACP Standby Worker

[English](acp-standby-worker.md) | [简体中文](acp-standby-worker.zh-CN.md)

## Problem and goal

In `qwen serve`, every cold workspace that starts its first session (`POST /session` or `POST /session/:id/load`), or recovers after its ACP channel exits or is reclaimed, must spawn a fresh `qwen --acp` child process and wait for Node boot, ESM/bundle evaluation, CLI bootstrap, and the ACP `initialize` handshake before `session/new` or `session/load` can run. Issue `#19444` measured 1.1–1.4 s of cold child boot on Linux hosts; local profiling via `qwen.daemon.channelStartupProfile` on Apple Silicon (`packages/cli/dist/index.js --acp`) shows ~620 ms total, of which **84%+ (~506 ms)** is workspace-independent process startup and heavy module import (`processToProfilerReadyMs` + `geminiImportMs` + `acpImportMs`), while workspace-specific config and initialization take ~82 ms.

Issue `#19459` landed Direction 1 of `#19444` (eliminating double worktree initialization). This design implements Direction 2: keep at most one workspace-unbound, module-warm ACP standby child in `qwen serve` so any compatible cold workspace can claim it in sub-millisecond handoff time and skip Node boot and module loading, while preserving strict workspace isolation and respecting the idle-RSS reclamation goals of `#19448`.

## Architecture: Pre-Bind Module-Warm Standby

### Why Pre-Bind instead of Post-Initialize Rebind

An ACP child that has already completed `loadSettings()`, `loadCliConfig()`, `initializeApp()`, and `runAcpAgent()` binds `this.config.getTargetDir()`, `this.settings`, `SettingsWatcher`, bootstrap MCP/extension/hook/skill/memory discovery, folder trust, and `initialize`-time capabilities (`privateParentCapability`, `sameHostStaging`, `delegateReadTextFileToClient`) to its boot directory. Rebinding those surfaces after `initialize` would require mutating dozens of target-dir readers in `acpAgent.ts` and would hold a heavier RSS footprint while idle.

Instead, the standby child parks **after heavy module imports and before any workspace-specific bootstrap**:

1. `cli.ts` loads `llm.js` (`geminiImportMs`).
2. At the top of `llm.tsx:main()` — before `preResolveHomeEnvOverrides()`, `parseArguments()`, `loadSettings()`, `loadCliConfig()`, `initializeApp()`, and `runAcpAgent()` — when `QWEN_CODE_PRIVATE_ACP_STANDBY_TOKEN` is present and scrubbed from `process.env`, the child pre-imports `./core/initializer.js` and `./acp-integration/acpAgent.js`.
3. The child emits a single ready frame on `stdout` (`{"qwenAcpStandbyReady":1,"pid":<pid>}\n`) and waits on `stdin` for a single authenticated bind frame.
4. No workspace `.qwen/settings.json`, `.env`, hooks, skills, MCP servers, git metadata, folder trust, `$/auth` credentials, or file watchers are loaded while parked.
5. On claim, the daemon sends one bind frame carrying the target `cwd` and fresh per-channel private capabilities. The child verifies the standby token with constant-time comparison, calls `process.chdir(cwd)`, resets the ACP startup profiler anchor so standby dwell time is excluded from startup telemetry, emits `{"qwenAcpStandbyBound":1}\n`, cleanly hands `stdin`/`stdout` back to normal execution, and runs the exact unmodified `preResolveHomeEnvOverrides() -> parseArguments() -> loadSettings() -> loadCliConfig() -> initializeApp() -> runAcpAgent()` flow.

Because `cli.ts` and the production module graph in `packages/cli/src` and `packages/core/src` hold no top-level `process.cwd()` constants, post-bind execution is behaviorally identical to spawning directly in the target workspace.

## Protocol and Handshake

All constants live in `packages/acp-bridge/src/standby-channel-pool.ts` (`@qwen-code/acp-bridge/standbyChannelPool`):

- Environment trigger (daemon-private, immediately scrubbed on read): `QWEN_CODE_PRIVATE_ACP_STANDBY_TOKEN` (32-byte random hex).
- Child -> Parent ready line: `{"qwenAcpStandbyReady":1,"pid":<number>}\n`
- Parent -> Child bind line:
  ```json
  {
    "qwenAcpStandbyBind": 1,
    "token": "<32-byte-hex>",
    "cwd": "<canonical-workspace-cwd>",
    "privateParentCapability": "<fresh-32-byte-base64url>",
    "conversationsRuntime": false,
    "externalToolGuard": "required-v1",
    "externalToolGuardProvider": "attached-v1"
  }
  ```
- Child -> Parent ack line: `{"qwenAcpStandbyBound":1}\n` (or `{"qwenAcpStandbyBound":0,"error":"<reason>"}\n` before exiting non-zero).

### Fail-Closed and Stream-Handoff Invariants

- Token validation uses `crypto.timingSafeEqual` on equal-length UTF-8 buffers. Any missing, oversized (> 16 KiB), malformed, or unauthorized bind frame exits the child immediately with code `1`.
- While parked, the child installs temporary `SIGTERM` and `SIGINT` handlers that call `process.exit(0)` (and exits `0` on `stdin` EOF) so `ProcessRegistry.shutdown()` cleanly reaps an unclaimed standby without raising `ProcessExitError`. Those temporary handlers are removed before normal bootstrap resumes.
- The child reads `process.stdin` via `readable`/`read()` up to the first `\n`, unshifts any leftover bytes back into `process.stdin`, detaches its listener, and pauses `process.stdin` before writing `qwenAcpStandbyBound`. The parent does not wrap `child.stdin`/`child.stdout` in `ndJsonStream` or send ACP `initialize` until `qwenAcpStandbyBound` arrives, preventing frame loss or stream corruption.
- Any claim error (timeout, early exit, `chdir` failure) terminates the standby child and transparently falls back to normal on-demand cold spawn. An aborted claim signal is rethrown instead, so the cancelled spawn rejects and no cold spawn is attempted.

## Isolation and Compatibility Matrix

`computeStandbyFingerprint()` produces a deterministic SHA-256 digest over:

- `execPath` (`process.execPath`)
- `cliEntry` (resolved CLI entry script)
- `nodeArgs` (filtered `process.execArgv` plus heap/GC flags from `childHeapPolicy` or `getAcpMemoryArgs()`)
- `cliArgs` (`['--acp', ...extraArgs]`)
- `pipeLimits` (all `NdJsonStreamLimits` numeric fields)
- `scrubbedEnv` (full sorted key/value map after `scrubChildEnv()`, excluding only the 5 per-channel private keys: `PRIVATE_ACP_CAPABILITY_ENV`, `PRIVATE_CONVERSATIONS_RUNTIME_ENV`, `PRIVATE_EXTERNAL_TOOL_GUARD_ENV`, `PRIVATE_EXTERNAL_TOOL_GUARD_PROVIDER_ENV`, and `PRIVATE_ACP_STANDBY_TOKEN_ENV`)

Claim succeeds **only** when `standby.fingerprint === targetFingerprint`.

Warmup applies the daemon's **shared** `childEnvOverrides` (MCP client budget, MCP budget mode, CDP tunnel flag, external-tool-guard flags) through the same `prepareAcpChildLaunch()` helper the cold path uses. Without this, a key the shared overrides delete (for example an ambient `QWEN_SERVE_MCP_BUDGET_MODE`) would survive in the standby env but not in the claim env, and the fingerprints would never agree — standby would be a dead switch. Per-channel private keys stay excluded from the digest and travel in the bind frame.

### Relationship to the existing bridge preheat

`qwen serve` already preheats one channel for its **bound** workspace (`startBridgePreheat`), so the first session in that workspace never pays cold-start cost with or without standby. Standby targets the cases preheat does not cover: a second or dynamically registered workspace, and a workspace whose channel exited or was reclaimed. On a single-workspace daemon standby therefore adds one extra idle child; the idle TTL and the capacity-deference rules below bound that cost.

| Dimension                                                                                                               | Behavior on Mismatch / Variation                                                                                                                                                                                                           |
| ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Workspace `.env` overrides (proxy, API keys, `QWEN_HOME`, `QWEN_RUNTIME_DIR`, `QWEN_CODE_MEMORY_BASE_DIR`, custom vars) | Full scrubbed-env SHA-256 differs -> automatic fallback to on-demand cold spawn                                                                                                                                                            |
| User/system-scope `advanced.runtimeOutputDir` set to a **relative** path                                                | Resolves against the neutral pre-warm dir here but against each workspace on claim, so `QWEN_RUNTIME_DIR` could never match: pre-warming is skipped at pool construction with an `info` diagnostic instead of parking an unclaimable child |
| `extraArgs` / execution engine (e.g. `--acp-execution-engine managed`)                                                  | `cliArgs` differs -> automatic fallback to cold spawn                                                                                                                                                                                      |
| `childHeapPolicy` ceiling / `NODE_OPTIONS` / `execArgv`                                                                 | `nodeArgs` or env differs -> automatic fallback to cold spawn                                                                                                                                                                              |
| `pipeLimits`                                                                                                            | Fingerprint differs -> automatic fallback to cold spawn                                                                                                                                                                                    |
| `privateParentCapability`, `conversationsRuntime`, `externalToolGuard`, `externalToolGuardProvider`                     | Passed per-claim in the authenticated bind frame and never written to `process.env`                                                                                                                                                        |
| `delegateReadTextFileToClient`, `sameHostStaging`                                                                       | Negotiated later during standard ACP `initialize` RPC on the claimed channel                                                                                                                                                               |
| `cwd` / workspace trust / `.qwen/settings.json` / skills / MCP / hooks / git                                            | Loaded only after `process.chdir(targetCwd)` during normal post-bind bootstrap                                                                                                                                                             |
| Child `stderr` diagnostic prefix `[serve pid=... cwd=...]`                                                              | Switched atomically from standby prefix to `[serve pid=... cwd=<targetCwd>]` and caller's `onDiagnosticLine` on claim                                                                                                                      |
| Concurrent cold starts racing one standby                                                                               | Synchronous state transition `ready -> claiming`; only the first caller claims it, all other concurrent callers immediately fall back to cold spawn                                                                                        |

## Lifecycle, Capacity, Reclaim, and Fault Tolerance

- **Single-slot cap**: Pool holds at most **1** standby process (`maxStandby = 1`).
- **Neutral standby cwd**: Spawned in an isolated daemon-owned empty temp directory (`0700`) under `os.tmpdir()`, removed on pool disposal; never touches any user workspace directory.
- **ProcessRegistry ownership**: Standby spawns reserve and attach directly through the daemon's shared `ProcessRegistry` (`ownsProcessTree: true`). Daemon `shutdown()` and double-signal `killAllSync()` guarantee zero orphan or zombie processes. On claim, ownership of the existing `TrackedChildProcess` transfers to the returned `AcpChannel` with zero extra `committedProcessCount`.
- **Memory & capacity deference (`#19448`)**:
  - Prewarm is skipped when `childHeapPolicy` models `maxConcurrentChildren <= 1` or when `committedProcessCount + 1 > maxConcurrentChildren`.
  - When an on-demand cold spawn (for an incompatible workspace or while standby is warming) hits `childHeapPolicy` refusal, `createSpawnChannelFactory` evicts the standby child and awaits its `registryReleased` **before** calling `reclaimIdleChild` on live workspaces or failing with `AcpChildCapacityExceededError`.
  - The eviction happens inside `createSpawnChannelFactory` before it invokes `reclaimIdleChild`; `idle-acp-reclamation.ts` itself is unchanged, and its only caller is that `reclaimIdleChild` hook.
  - An idle ready standby self-terminates after `idleTtlMs` (default 5 minutes) so an idle daemon does not retain warm standby RSS indefinitely.
- **Delayed warmup and async replenishment**:
  - Initial warmup starts after `initialWarmupDelayMs` (default 1,500 ms) once the serve runtime is ready, avoiding contention with daemon startup and `/health`.
  - After a successful claim, replenishment schedules asynchronously after `replenishDelayMs` (default 500 ms).
- **Failure backoff and circuit breaker**:
  - Consecutive warmup failures (spawn error, ready timeout, premature exit, launch-spec or stderr-sink throw) apply exponential backoff (`2 s -> 4 s -> 8 s -> 16 s`) and trip a circuit breaker on the 5th consecutive failure; `32 s`/`60 s` are only reachable if `maxConsecutiveFailures` is raised.
  - The breaker clears when a standby reaches ready or is claimed, and a successful on-demand cold spawn can arm one rate-limited recovery probe (`recoveryProbeCooldownMs`, default 60 s) — a cold spawn proves the CLI boots, not that this standby can warm, so an unclaimable spec is not retried on every session. Failure never propagates into session creation or daemon health.

## Runtime and Test Controls

- `createSpawnChannelFactory()` does **not** create a standby pool unless `standbyPool` is explicitly provided, keeping all existing unit tests and single-child consumers (CLI, IDE, channels) completely untouched.
- In `runQwenServe`:
  - Enabled only when `!deps.bridge`, `opts.profile !== 'hosted-harness'`, `shouldPreheat` is true (which defaults to `false` under `VITEST_WORKER_ID` or when `deps.preheatBridge === false`), and `QWEN_SERVE_ACP_STANDBY` is not set to `'0'`, `'false'`, `'off'`, or `'no'`.
  - Can be forced off in production or A/B benchmarks with `QWEN_SERVE_ACP_STANDBY=0`.

## Scope and Consumers

- `packages/acp-bridge/src/standby-channel-pool.ts` (new, exported as `@qwen-code/acp-bridge/standbyChannelPool`)
- `packages/acp-bridge/src/spawnChannel.ts` (optional `standbyPool` integration + shared channel builder helper)
- `packages/cli/src/acp-integration/acp-standby-handoff.ts` (new, child-side pre-import and bind handshake; lives in the ACP domain directory because `utils/` must not import upward)
- `packages/cli/src/utils/acp-startup-profiler.ts` (standby claim timestamp reset)
- `packages/cli/src/llm.tsx` (early standby park/bind call before `preResolveHomeEnvOverrides`)
- `packages/cli/src/serve/acp-standby-controller.ts` (new, serve-side pool wiring, neutral temp dir, lifecycle, and shutdown/killAllSync integration)
- `packages/cli/src/serve/run-qwen-serve.ts` (minimal wiring into the three `createSpawnChannelFactory` sites, `reclaimIdleChild`, runtime ready, and shutdown/killAllSync)
- `packages/acp-bridge/src/session-control-plane.ts`: **unchanged** (0 lines added).

## Validation and Acceptance

1. Unit tests (`standby-channel-pool.test.ts`, `acp-standby-handoff.test.ts`, `acp-standby-controller.test.ts`):
   - Ready/claim/replenish happy path, `cwd` switch, and per-channel capability delivery.
   - Fingerprint mismatch fallback (env override, extraArgs, pipeLimits, execution engine).
   - Concurrent claims racing a single standby slot (exactly one wins, others fall back cleanly).
   - Fail-closed token rejection, oversized/malformed bind frame, `chdir` failure fallback, claim timeout fallback.
   - Capacity deference: standby evicted before live workspace reclamation under `childHeapPolicy`.
   - Backoff + circuit breaker on repeated child crashes; idle TTL auto-eviction; clean `shutdown()` and synchronous `killAllSync()` during warming/ready/claiming states.
2. Real-process A/B verification (no mocks) via `node packages/cli/dist/index.js serve`:
   - Compare cold workspace first `POST /session` wall-clock latency with `QWEN_SERVE_ACP_STANDBY=0` (baseline) vs enabled (standby warm).
   - Verify consecutive session creations, incompatible workspace `.env` fallback, and zero surviving child processes after `SIGTERM`.
