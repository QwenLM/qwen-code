# Daemon startup module graph slimming (batch 2-A)

[English](2026-12-11-daemon-startup-module-graph-slimming.md) | [简体中文](2026-12-11-daemon-startup-module-graph-slimming.zh-CN.md)

Status: implemented and measured on this branch.

## Problem

`qwen serve` pays for a module graph that its startup path never uses. Under
`http-bridge` mode inference and tool execution both run inside the `qwen --acp`
child process, so the daemon itself does not need the LLM SDKs, the full tool
registry, tree-sitter, or the file watcher. They are nevertheless reachable from
the daemon's static import graph, and every one of those modules is resolved,
read, wrapped, and linked before the listener can answer its first request.

Measured on `origin/main` (`f6db90d2ba0`), the static closures of the three
lazy entry chunks are:

| Entry chunk      | Static closure | Chunk files |
| ---------------- | -------------- | ----------- |
| `run-qwen-serve` | 4,152.2 KB     | 130         |
| `core-runtime`   | 10,906.9 KB    | 206         |
| `server`         | 21,526.9 KB    | 421         |

Enabling `NODE_COMPILE_CACHE` does not remove this cost: the per-module
`resolve`/`stat`/`read`/`ModuleWrap`/`link` work still scales with the file count.

## Current state

Six distinct mechanisms feed unrelated code into those closures.

1. **Root barrel value imports.** `packages/cli/src/serve/core-runtime.ts`
   re-exported its runtime surface from `@qwen-code/qwen-code-core`, which
   evaluates all of core. Across the `server` closure, 55 further modules did
   the same.
2. **Inline type-only imports kept as side effects.** With
   `verbatimModuleSyntax`, `import { type X } from './m.js'` is emitted as a bare
   `import './m.js'`. Two instances were load-bearing:
   `run-qwen-serve.ts` importing `ChannelWorkerGroupSnapshot` pulled
   `channel-worker-group` → `@agentclientprotocol/sdk` → `zod` (614 KB) into the
   pre-listen path even though the module was already loaded dynamically;
   `chatRecordingService.ts` importing `type Config` pulled `config.ts` and its
   ~19 MB source closure into every route that touches `SessionService`.
3. **Constants and small error classes hosted in heavy modules.**
   `telemetry/config.ts` imported `TelemetryTarget` from `telemetry/index.ts`,
   creating a cycle whose closure equalled the whole telemetry barrel.
   `TrustGateError`, `isValidAdvisorMaxUses`, the three `DEFAULT_TOOL_OUTPUT_*`
   limits, and `parseVisionModelSetting` lived in `config/config.ts`;
   `RUNTIME_MCP_IF_ABSENT_CONFIG_FLAG` lived in `tools/mcp-client-manager.ts`;
   the web-search limits lived in `tools/web-search.ts`;
   `isRecordableDerivedChild` lived in `tools/record-artifact.ts`;
   `sanitizeMonitorLine` lived in `tools/monitor.ts`. Each import dragged the
   host module's whole graph along.
4. **SDK and channel root barrels.** `capabilities.ts` re-exported from
   `@qwen-code/sdk/daemon`, pulling `DaemonClient` plus the UI normalizer
   (~469 KB). Eight serve modules imported `sanitizeLogText`, and several
   imported small pure helpers, from the `@qwen-code/channel-base` root barrel,
   pulling `ChannelBase` (~370 KB).
5. **Pre-listen eager imports.** `run-qwen-serve.ts` statically imported
   worktree recovery, the update restarter, the native scanner health probe,
   the device-flow registry, and the voice coordinator, none of which run before
   `listen()`. `loadServeRuntimeModules()` also eagerly loaded
   `workspace-skills-status.ts`, which reaches `ExtensionManager` and `chokidar`.
6. **Low-frequency routes mounted eagerly.** `server.ts` statically imported
   the hosted-harness subsystem, A2A, voice, Weixin/subscription auth, memory
   import, workspace generation, remote access, the MCP app sandbox, extension
   and skill management, usage stats, brand, GitHub PR helpers, and the session
   export renderers (which reach `katex` and `web-templates`).

## Goals

- Remove every non-type-only import of the `@qwen-code/qwen-code-core` root
  barrel reachable from the `core-runtime` and `server` static closures.
- Shrink the `run-qwen-serve` pre-listen closure and the `server` closure by
  deferring work that is not needed to bind and answer the first request.
- Keep behavior identical: route order, auth/CORS/rate-limit middleware order,
  error response shapes, capability advertisement, and shutdown/drain semantics.

## Scope boundaries

- No change to batch 1-A (`deferredChannelWebhookAuth`, multi-`--workspace`
  fast path) or batch 1-B (channel worker / `runtimeReady` decoupling).
- No change to inference or tool execution; those stay in the ACP child.
- Core package changes are limited to moving existing declarations into leaf
  modules and re-exporting them from their original locations. No behavior
  change and no new public core surface.

## Proposed solution

### Precise subpath imports

Rewrite the root-barrel value imports in the serve closure to the module that
defines each symbol, resolved through the TypeScript checker rather than by
name matching. Type-only imports of the barrel stay where the repository explicitly exempts
them; that lint exemption is not a claim of erasure. In bundled output,
`import { type X } from './m.js'` can instead survive as a side-effect import,
so the two load-bearing cases below use top-level `import type`.

Drop the corresponding entries from `eslint.legacy-core-barrel-imports.mjs` as
each file moves off the root, per `AGENTS.md`.

### Leaf modules for shared constants

Extract the declarations listed in "Current state" item 3 into leaf modules and
re-export them from their original hosts so every existing consumer keeps
working:

- `telemetry/constants.ts` gains `TelemetryTarget`,
  `DEFAULT_TELEMETRY_TARGET`, `DEFAULT_OTLP_ENDPOINT`.
- `config/subagent-limits.ts` gains the sub-agent nesting cap helpers, mirroring
  the existing `config/goal-limits.ts`.
- `config/config-constants.ts` gains the tool-output limits,
  `isValidAdvisorMaxUses`, and `parseVisionModelSetting`.
- `config/approval-mode.ts` gains `TrustGateError`.
- `config/mcp-server-config.ts` gains `RUNTIME_MCP_IF_ABSENT_CONFIG_FLAG`.
- `tools/web-search-constants.ts`, `tools/artifact/derived-child.ts`, and
  `tools/monitor-sanitize.ts` gain the corresponding pure helpers.
- `serve/hosted-harness-contract.ts` hosts `HOSTED_TURN_RECEIVED_HEADER`
  (re-exported from `serve/hosted-turn-timing.ts`) so `hosted-harness-work-poll`
  no longer drags `managed-session-store-fetch` and `undici` (~766 KB) into the
  local `run-qwen-serve` and `server` static closures.

Convert the two load-bearing inline type imports to `import type`.

### Minimal subpath exports

Add the smallest export entries needed, following each package's existing
convention:

- `@qwen-code/channel-base`: `./sanitize`, `./paths`, `./output-mode`,
  `./private-policy`, `./channel-agent-bridge`, `./bound-session-prompt`,
  `./types`.
- `@qwen-code/sdk`: `./daemon/capabilities` and `./daemon/pwa-assets`, built by
  the SDK build script with the same browser-safe assertion the other daemon
  subpaths use.

### Pre-listen deferral

In `run-qwen-serve.ts`, move worktree recovery, the update restarter, the native
scanner probe, and the voice coordinator out of the pre-listen static closure to
`import()` at their post-listen call sites (note that `server.js` still
evaluates worktree recovery and the voice coordinator post-listen when
`loadServeRuntimeModules()` runs, so those two changes shrink the pre-listen
closure rather than the post-listen server closure). `prRefreshBoot` starts only
after `createServeApp()` initializes `app` (and `daemonMetricsSampler` reads
`app` via `createdAppRef.current`), making `app` temporal-dead-zone crashes
structurally impossible in bundled output or on failed `createServeApp()` calls.
The device-flow registry accessor moves into a zero-dependency leaf module
(`auth/device-flow-locals.ts`, re-exported from `auth/device-flow.ts`) so
pre-listen shutdown keeps using the typed `getDeviceFlowRegistry(app)` helper
without pulling `auth/device-flow.ts`. Provider installation moves behind
`loadProviderInstallRuntime()` in `core-runtime.ts`, which also builds the
provider setup inputs so the request-shaping helpers leave the pre-listen
closure. `loadServeRuntimeModules()` takes the lazy skills-status provider
(which disposes at most once via `disposeLoadedOnce` even when closed while an
import is in flight or called after shutdown) instead of the eager one, and only
loads the hosted-harness mount when `profile === 'hosted-harness'`.

### Route-level lazy mounting

`server/lazy-route.ts` provides `mountLazyRoutes(app, { match, register })`. It
installs one synchronous middleware at the route's original position. Requests
whose path does not match call `next()` immediately, so ordering and fallthrough
are unchanged. The first matching request awaits a cached module promise,
registers handlers onto an `express.Router()`, and dispatches through it. The
router forwards `app.locals` to the parent application so registrars that read
or populate locals behave as before. A rejected load clears the cache so a later
request can retry.

The handle exposes `stop()` and `stopSync()`. `stop()` awaits an in-flight load
before tearing down, so a subsystem that finishes loading during shutdown does
not leak timers; `stopSync()` serves the existing synchronous
`app.locals.stop*` hooks. Both are no-ops when the module was never loaded.
`mountLazyRemoteAccessRoutes()` tears down `RemoteAccessService.dispose()`
fire-and-forget so a wedged dispose cannot hang app drain.
`createLazyVoiceWsConnectionHandler()` buffers WebSocket frames received while
`voice-ws.ts` is loading (with a cumulative 1 MiB cap across buffered frames),
drops buffered frames and skips attachment (preventing voice lease leaks) if the
socket closes during the import, and memoizes one handler per mount.

Applied to: hosted harness, A2A (case-insensitive with optional trailing slash),
A2UI action, workspace extensions, workspace skills, channel management
(including `channel-qr-logins`), daemon link, brand, usage stats, Weixin auth,
subscription auth, memory import, workspace generation, workspace agents, remote
access, the MCP app sandbox, GitHub PR and git remote helpers, setup GitHub, and
voice (HTTP routes plus the WebSocket connection handler). In
`acp-http/dispatch.ts`, `setup-github`, `workspace-setup-github`,
`workspace-voice`, and `workspace-agents` also load dynamically at their RPC
call sites so `server.ts`'s lazy mounts genuinely defer those modules.
`session-export.ts` loads the export renderers on demand.

Three cases need explicit care:

- **Extension generation reconciler.** The 30-second external-generation poller
  must still run without any HTTP traffic and must still reconcile at the first
  30-second mark even if an HTTP request loaded the routes earlier. `server.ts`
  keeps a lightweight 30-second bootstrap timer that either triggers the first
  load with `runInitialReconcile: true` or invokes the loaded reconciler's
  `reconcileNow()` callback; if the bootstrap load fails it logs to stderr and
  retries with a 30-second backoff, stopping that automatic bootstrap after
  three failed loads rather than monitoring a permanent module failure forever.
  Later matching HTTP requests can still retry the load and recover the
  reconciler, and `stop()` clears the bootstrap timer and waits for an in-flight
  load. `registerWorkspaceExtensionRoutes` suppresses
  reconciliation once stopped, and
  `app.locals.stopExtensionGenerationReconciler` clears both the bootstrap timer
  and the loaded poller.
- **Memory-import startup recovery.** `createServeApp()` kicks off
  `memoryImportHandle.ensureLoaded()` asynchronously at boot so queued/running
  import batches recover across daemon restarts while keeping `memory-import.ts`
  out of `server.ts`'s static closure.
- **Capability advertisement.** `workspaceGenerationAvailable` and
  `workspaceGenerationOptionsAvailable` read the active runtime directly instead
  of importing `workspace-generation.ts`, so `/capabilities` stays synchronous
  and accurate before any generation request arrives.

The hosted-harness mount lives in `hosted-harness-mount.ts`. `runQwenServe`
preloads it only for the hosted profile and injects it; a direct
`createServeApp({ profile: 'hosted-harness' })` caller validates
`configuredWorkUrl` synchronously via `resolveHostedHarnessWorkUrl`, loads the
mount lazily with one memoized promise, tears down `stopHostedMountHandbacks`
during non-pull lazy drain without double-calling in pull mode, and starts pull
mode eagerly so work polling does not wait for an HTTP hit.

## Design decisions and rationale

- **Match on request path, not on route pattern.** A synchronous predicate keeps
  non-matching requests on the original synchronous path, which is what
  preserves middleware order and 404 fallthrough.
- **Cache the module promise, not the router.** Concurrent first requests share
  one load; a failed load must not poison the route permanently.
- **Keep re-exports when extracting constants.** Moving a declaration without
  re-exporting would be a breaking change for every existing consumer, including
  consumers outside this diff.
- **Keep batch behavior unchanged across upstream merges.** Batches 1-A and 1-B
  retain their lifecycle and admission behavior; import paths in newly merged
  files are normalized only as needed to keep the declared closures intact.

## Constraints

- `scripts/tests/ts-file-size-ratchet.test.js` ceilings must hold. At the
  original measurement merge base (`f6db90d2ba0`), `run-qwen-serve.ts` stood at
  12,329 lines (ceiling 12,343) and `server.ts` stood at 4,986 lines (ceiling
  5,001). After merging batches 1-A and 1-B from `origin/main`, the ceilings
  stand at 11,878 for `run-qwen-serve.ts`, 4,962 for `server.ts`, and 6,755 for
  `acp-http/dispatch.ts`; this branch keeps all three under their ceilings
  (`run-qwen-serve.ts` at 11,754 lines, `server.ts` at 4,962 lines, and
  `acp-http/dispatch.ts` at 6,753 lines). Voice HTTP mounting is co-located with
  Voice WebSocket mounting in `server/lazy-route.ts`, preserving the same
  predicate, dependency set, registration order, and usage callbacks.
- `process-env-guard` still passes: no new direct `process.env` reads were added
  to guarded modules.

## Risks

- A lazy route whose predicate misses a path would silently 404. Mitigated by
  extracting every registered route directly from each lazy module's Express
  `router.stack` and exercising all 21 lazy mounts end-to-end through
  `createServeApp` in `lazy-route-wiring.test.ts` (in addition to AST path
  audits and the existing route suites).
- A subsystem that starts timers at registration could leak if it loads during
  shutdown. Mitigated by `stop()` awaiting the in-flight load and by
  `createLazyVoiceWsConnectionHandler()` aborting attachment if the socket
  closes during import.
- Deferring a module moves its first Vitest transform from collection into the
  test body, where `testTimeout` applies. The hosted-harness listener-less,
  Live discovery, load-admission, and skill-snapshot regression suites preload
  the modules they drive at module scope to keep that transform in collection.

## Validation plan

- `npm run build && npm run bundle && npm run typecheck`.
- Unit suites: `packages/cli` fast path, `server`, `run-qwen-serve` and its
  sibling suites, `lazy-route.test.ts` and `lazy-route-wiring.test.ts`, the
  lazily mounted route suites, all barrel-migrated non-serve CLI suites, and
  `process-env-guard`; `packages/core` config, telemetry, agent transcript, chat
  recording, cron gate, monitor, record artifact, web search; the whole
  `packages/acp-bridge` and `packages/channels/base` suites; the SDK daemon
  public-surface suite.
- `node scripts/ts-file-size-ratchet.mjs` and
  `npm run test:scripts:unit -- scripts/tests/ts-file-size-ratchet.test.js`.
- `npm run lint` and `npx prettier --check <changed-files>`.
- A/B against the merge base, both arms built with `npm run build && npm run
bundle`: static closure bytes and chunk counts from the esbuild metafile;
  cold and warm `NODE_COMPILE_CACHE` `import()` latency in isolated processes;
  real `dist/cli.js serve --port 0 --no-web` under a temporary `HOME`, reporting
  `processToListenMs` and `runQwenServeToListenMs` from the CLI's stderr timing
  line plus harness-measured `listenToReadyMs` (wall-clock interval from the
  `listening on` stdout line until `GET /health` followed by
  `GET /workspace/acp/status` returns HTTP 200), interleaved across arms with
  medians over repeated rounds.

## Acceptance criteria

- No non-type-only `@qwen-code/qwen-code-core` root barrel import remains in the
  `core-runtime` or `server` static closures.
- Neither closure contains `openai`, `@google/genai`,
  `@modelcontextprotocol/client`, the tool registry, LSP, `chokidar`, `katex`,
  `ChannelBase`, or `DaemonClient`.
- All three closures shrink materially in both bytes and file count.
- Route behavior, middleware order, capability advertisement, PR-refresh boot,
  and shutdown semantics are unchanged, evidenced by unit suites and real
  bundled `dist/cli.js serve` verification.
- All ratchet-measured files changed by this change stay under their ceilings.

## Measured results

The A/B below was measured with both arms built by `npm run build && npm run
bundle` at merge base `f6db90d2ba0`. Static closures come from each arm's esbuild
metafile. Latency is the median of five interleaved rounds on one host, each
sample in a fresh process; the end-to-end rows run the real bundled CLI under a
temporary `HOME`.

Static closures at that measurement point:

| Entry chunk      | Before                  | After                   | Change                   |
| ---------------- | ----------------------- | ----------------------- | ------------------------ |
| `run-qwen-serve` | 4,152.2 KB / 130 files  | 1,918.4 KB / 110 files  | −53.8% bytes, −20 files  |
| `core-runtime`   | 10,906.9 KB / 206 files | 353.9 KB / 28 files     | −96.8% bytes, −178 files |
| `server`         | 21,526.9 KB / 421 files | 10,977.0 KB / 380 files | −49.0% bytes, −41 files  |

After merging later upstream work (including batch 1-A `#19893`, batch 1-B
`#19895`, and `#19933`) the before-arm was **not** rebuilt, so the percentages
above stay pinned to `f6db90d2ba0` rather than being restated against a newer
base. Re-measuring only the current head after hoisting
`HOSTED_TURN_RECEIVED_HEADER` into `hosted-harness-contract.ts`, migrating
`channel-startup.ts` to `@qwen-code/channel-base/sanitize`, and deferring
`setup-github` / `workspace-voice` in `acp-http/dispatch.ts` gives
`run-qwen-serve` 1,926.4 KB / 111 files, `core-runtime` 356.6 KB / 28 files, and
`server` 10,972.1 KB / 378 files — preserving the same slim closure with zero
forbidden dependencies (including zero `undici`, `ChannelBase`, `setup-github`,
or `workspace-voice`).

The two pre-listen deferrals of worktree recovery and the voice coordinator are
effective for the closure this PR measures: both modules are absent from the
`run-qwen-serve` static closure. They are still present in the post-listen
`server` closure, so they do not shrink that one.

`import()` latency of each entry chunk, in milliseconds. "Warm" means a
populated `NODE_COMPILE_CACHE`; "cold" means none.

| Entry chunk      | Cold before | Cold after | Warm before | Warm after |
| ---------------- | ----------- | ---------- | ----------- | ---------- |
| `run-qwen-serve` | 495.3       | 215.6      | 356.2       | 194.2      |
| `core-runtime`   | 1,120.5     | 83.8       | 651.4       | 81.5       |
| `server`         | 1,798.4     | 955.4      | 981.2       | 629.7      |

End-to-end `serve --port 0 --no-web`, in milliseconds:

| Metric                   | Cold before | Cold after | Warm before | Warm after |
| ------------------------ | ----------- | ---------- | ----------- | ---------- |
| `processToListenMs`      | 1,154.0     | 402.0      | 782.0       | 382.0      |
| `runQwenServeToListenMs` | 743.0       | 156.0      | 435.0       | 120.0      |
| `listenToReadyMs`        | 814.7       | 1,186.5    | 567.1       | 780.3      |
| total to ready           | 1,985.0     | 1,596.2    | 1,235.0     | 1,174.1    |

`listenToReadyMs` regresses by 45.6% cold and 37.6% warm. That is the intended
trade: work that used to block the listener now happens after it, so the socket
accepts connections and `/health` answers far sooner while full readiness moves
later. Total time to ready still improves in both cache states (−19.6% cold,
−4.9% warm), so the deferral does not merely relocate the same cost.

## Deferred-review follow-up

A new scan of the current tree, after the deferred-review fixes and upstream merges through `95cc58ece57`, gives these static-closure measurements. They describe this tree only: they do not re-baseline or replace the historical `f6db90d2ba0` A/B above.

| Closure          | Emitted output bytes | Followed chunks |
| ---------------- | -------------------: | --------------: |
| pre-listen       |           1,938.3 KB |             107 |
| `run-qwen-serve` |           1,920.6 KB |             105 |
| `core-runtime`   |             365.2 KB |              28 |
| `server`         |          11,235.2 KB |             380 |

These are emitted output bytes and chunk counts from `dist/esbuild.json`, following static imports and excluding dynamic and external imports. The raw `openai` text matches in this `server` closure come only from `packages/core/src/core/openaiContentGenerator/provider/openrouter.ts` and `packages/core/src/core/openaiContentGenerator/constants.ts`; there is no `node_modules/openai` input in the measured closure. Moving the active-runtime selector into `workspace-registry.ts` does not add a new runtime edge to `server`: the registry was already value-imported there.

Both worktree-recovery dynamic imports remain inside their catch scopes. Their warnings preserve the deepest nested `Error.cause`, and the regression fixture covers both initial startup and dynamic primary-runtime reconstruction. Four point mutations—moving each import outside its catch and dropping each nested cause—were killed, with the production source restored byte-identically after every run. The SDK daemon barrel guard covers both source (`src/daemon/index.ts`) and built (`dist/daemon/index.js`) input forms, because a real bundle can emit either form. This guard distinction is independent of the TypeScript type-import lint exemption.

Validation at this stage includes the complete repository typecheck, full lint, 17 affected CLI suites with 3,079 passing tests, the separately run three-test process-environment guard, and 90 passing script tests with one platform-specific skip. Bundled real-environment results, including hosted-profile coverage and its limitations, are recorded separately rather than inferred from these gates.

## Open questions

- The remaining `server` closure is dominated by session transcript reading,
  the ACP session control plane, and `zod`. Whether those can be deferred
  without changing session semantics is left to a later slice.

## Current merge-base A/B and hardening (2026-12-12)

This is a new measurement point, not a restatement of the historical `f6db90d2ba0` or `95cc58ece57` data above. The compared source trees are merge base `f197feea1c4` and the merged PR tree `3637d53e4ef`; the earlier baselines remain unchanged. Both bundles used `DEV=true npm run bundle` under Node 22.23.5 in `node:22-bookworm`. The base was exported from that exact Git object into this worktree's ignored scratch directory, with private detached-HEAD metadata validated against the shared object store. Root and 32 package-level dependency directories were bound read-only, so normal workspace package links resolve into the appropriate source tree without modifying either checkout or installing different dependencies.

### Static closure comparison

The traversal follows emitted chunks and their static imports, excluding dynamic and external imports. Each cell is emitted bytes / followed chunks / unique source inputs. These are graph and emitted-size measurements, not an RSS measurement.

| Closure          |            `f197feea1c4` |            `3637d53e4ef` | Change in emitted bytes |
| ---------------- | -----------------------: | -----------------------: | ----------------------: |
| pre-listen       |    4,225,467 / 130 / 639 |    1,941,204 / 107 / 354 |     −2,284,263 (−54.1%) |
| `run-qwen-serve` |    4,207,687 / 128 / 637 |    1,923,424 / 105 / 352 |     −2,284,263 (−54.3%) |
| `core-runtime`   | 11,203,682 / 209 / 1,577 |        370,763 / 28 / 99 |    −10,832,919 (−96.7%) |
| `server`         | 22,907,648 / 426 / 3,020 | 11,273,444 / 380 / 1,519 |    −11,634,204 (−50.8%) |
| ACP agent        | 14,815,311 / 337 / 2,134 | 14,832,685 / 418 / 2,138 |         +17,374 (+0.1%) |

Both arms passed their corresponding fast-path bundle checker at build time. The current tree additionally passes the SDK daemon-root boundary tests for both `packages/sdk-typescript/src/daemon/index.ts` and `packages/sdk-typescript/dist/daemon/index.js`. Type-only consumers of a public barrel do not imply a runtime edge. The ACP agent's small byte increase and 81 additional followed chunks are also measured, not hidden as a win: that post-listen splitting is part of preserving on-demand behavior and is not claimed to reduce every emitted chunk closure.

### Startup comparison

Each arm was driven six times, alternating which arm starts first (AB, BA, ...), with a fresh daemon container, isolated `HOME`/`QWEN_HOME`/`QWEN_RUNTIME_DIR`, and a newly created workspace each round. Inherited `QWEN_*` variables were removed other than these explicit fixtures, and proxies pointed at unused loopback ports. The process had to listen, respond to `/health`, and report `channelLive: true` on the real `/workspace/acp/status` endpoint. All twelve daemon containers exited with code 0 after graceful `docker stop` signaling. The following values are medians with the observed range in parentheses, in milliseconds.

| Metric                            |                Base |               Current |
| --------------------------------- | ------------------: | --------------------: |
| CLI `processToListenMs`           |     519.5 (480–609) |       388.5 (359–500) |
| CLI `runQwenServeToListenMs`      |       75.5 (65–133) |        108.5 (99–116) |
| listening → actual ACP ready      | 3,735 (3,173–3,926) |   2,958 (2,770–3,629) |
| external spawn → actual ACP ready | 4,558 (3,996–6,710) | 3,599.5 (3,349–4,313) |

The process-listen median falls by 131 ms (25.2%), listen-to-ACP-ready falls by 777 ms (20.8%), and total spawn-to-ACP-ready falls by 958.5 ms (21.0%). The inner entry-to-listen measurement is 33 ms slower (43.7%); that cost is included rather than hidden behind a favorable outer boundary. At this base, neither listen-to-ready nor total ready regresses, so this measurement does not repeat the older historical trade uniformly. The external timings include container startup; the inner timings come from the actual CLI output. Alternating the order avoids giving one arm every first-cold and every warmed-page-cache slot, but this is still a six-round local observation, not a cross-platform benchmark or a claim of confidence bounds.

### Lifecycle and validation follow-up

The extension adapter's returned `stop()` now synchronously invokes the shared reconciler stopper before waiting for the generic lazy mount to drain. This closes both the early bootstrap timer and a poller registered during late loading, while retaining the existing app.locals stop hook and idempotence. The real production registration probe changed from one poller created after stop to zero. Its timeout and retry bound remain unchanged: only the bootstrap backoff gives up after three failed attempts; a later HTTP request can still reload and recover.

Realtime terminal handling now rejects an anonymous duplicate completed frame before deleting the next response's timing or consuming its lifecycle. An anonymous VAD `cancelled/turn_detected` is recognized before any active-response fallback, so its usage and cancellation notification stay separate and cannot finish or occupy the billing slot of a different active response. For the inherently ambiguous case after a prior completed response, the selected contract intentionally rejects an anonymous `completed` as stale until a new committed input resets ownership; before the first completion and after that reset, the existing active-response fallback is retained. A stale retry cannot prematurely finish the next response or discard its real output, and the next response retains its own terminal event, usage, and duration. This deliberate ambiguity policy is a hardening choice, not a claim that every anonymous provider payload can be perfectly attributed.

The Web Shell generated-UI owner compares the SDK's public `version`, `enabled`, and `reason` fields rather than object identity, so an equivalent newly reconstructed status does not revoke ownership while a real policy/session/epoch change still does. Selection-driven `scrollIntoView({block:'nearest'})` no longer clears detail whose hover anchor is still visible; scrolling the anchor outside the list still closes it. These are focused behavior corrections, not changes to the visual design.

Verification includes full typecheck, full OXLint/ESLint, the file-size ratchet, 61 Live/lazy-route tests, seven real hosted wiring tests, 58 bundle-checker tests, three SDK boundary tests, and three complete Web Shell suites totaling 944 tests with isolated Node 26 localStorage and a single fork. The merged core hook delta adds 140 passing tests; the ACP bridge delta adds 1,174 passing and one skipped. The real bundle rig additionally proved five cold daemon/ACP starts, 24 low-frequency routes, early Voice WebSocket failure, Web Shell and sandbox CSP, and hosted negative-400/live-positive-200 protocol handling, followed by code-0 SIGTERM for all eight daemons. Browser skill-detail E2E passed 2/2 with the original timeout and no retries. Audits following the last product fix produced no supported finding in both undirected and adversarial passes, followed by another independent undirected pass.

A broad serve sweep is deliberately not described as all-green: the first Node 26 default-concurrency run covered 580 files and 22,785 tests, producing 33 failures in 14 files, with 22,685 passes and 67 skips. Re-running those 14 files under Node 22 with at most four forks yielded 1,085 passes and seven failures in three files; those three files then passed all 122 tests in an isolated host run with the original per-test timeouts. The initial failures, including actual runtime and worker process-group differences in Docker, are recorded rather than hidden behind a retry or a widened timeout. The container entry process was observed with `pid=1, pgid=1`; its Managed process-group limitation is not used as a waiver for the successful host coverage. No real remote model, audio upstream, hosted work-poll, or subscription control plane was exercised. macOS and Windows remain unverified locally.
