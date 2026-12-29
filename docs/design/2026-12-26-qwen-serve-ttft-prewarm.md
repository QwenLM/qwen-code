# Qwen Serve Sub-Second Cold-Start TTFT Architecture

[English](2026-12-26-qwen-serve-ttft-prewarm.md) | [简体中文](2026-12-26-qwen-serve-ttft-prewarm.zh-CN.md)

**Status**: Proposed (PR-1 through PR-5 in progress; Tracking Issue [#22491](https://github.com/QwenLM/qwen-code/issues/22491))  
**Date**: 2026-12-26

## Problem Statement

In containerized `qwen serve` deployments (2 vCPU / 4 GiB memory, loading multiple pre-installed extensions), cold-start time from first request ingress to first LLM HTTP request dispatch (`t3_container_in_ms` -> `t4_llm_request_sent_ms`) exceeds 500–1,400 ms due to five compounding bottlenecks:

1. **Startup & standby lifecycle**: Booting an ACP child bound to a placeholder workspace or cold-spawning a new ACP child after workspace claim, followed by redundant post-bind bootstrap initialization before `session/new`.
2. **Cold extension/skill disk scans**: Scanning extension manifests, skills, hooks, and MCP declarations from disk on cold first session initialization.
3. **Per-session creation overhead**: Spawning multiple `git` subprocesses (including a synchronous `execFileSync('git')` in the daemon parent), starting synchronous `chokidar` watchers, running redundant settings/auth/tool reloads, and requiring a separate `POST /session/:id/cd` hop.
4. **Multi-hop orchestration**: Sequential HTTP hops between external configuration convergence, session creation, and first-turn prompt submission.
5. **Turn-1 contention**: Fixed 250 ms MCP discovery polling, eager background MCP server spawns starving 2 vCPUs during Turn 1, synchronous `SessionStart` hooks, and synchronous initial transcript creation before the first LLM request leaves the container.

## Goals

- Achieve cold-start container latency (`t3_container_in_ms` -> `t4_llm_request_sent_ms`) on Linux x86_64 `--cpus=2 --memory=4g` with 7 extensions:
  - **Overlapped** (pre-warmed standby bind completed before `t3`): **P50 <= 160 ms / P90 <= 250 ms**.
  - **Fully serial** (standby bind + session create + prompt dispatch): **P50 <= 220 ms / P90 <= 380 ms**.
- Preserve 100% backward compatibility for standard `qwen serve` invocations, `@qwen-code/sdk`, Web Shell, and existing session replay/turn-status contracts.
- Deliver the work in 5 independently reviewable, incremental `feat(...)` PRs under [#22491](https://github.com/QwenLM/qwen-code/issues/22491).

## Non-Goals & Constraints

- `POST /workspaces/:workspace/bootstrap-and-prompt` must always return HTTP `202 Accepted` (never upgrade to SSE).
- `qwen serve` must never mutate external host/container management configuration.
- Standby workspace binding is strictly one-way and irreversible per process to prevent cross-workspace or cross-tenant state leakage.
- All new control routes must enforce verified primary-listener Bearer authentication (never open-loopback unauthenticated bypass).
- All workspace-scoped routes must stay inside the resolved trusted runtime and never fall back to the primary runtime.

## Proposed Solution (PR-1 .. PR-5)

### PR-1: Single-Slot Tenantless Standby ACP, `POST /qwen/control/standby/bind`, and Child-Side TLS Preconnect

1. **CLI Flags & Startup Mode**:
   - Add `--standby-only` (boolean), `--standby-pool-size` (currently supports `1`), and `--standby-replenish` (`idle | always | never`, string) to `qwen serve` (`packages/serve/src/types.ts`, `support/commands/serve.ts`, `fast-path.ts`, `serve-option-validation.ts`, `managed-local-frontdoor-options.ts`, `hosted-harness-profile.ts`, `execution-sandbox/guards.ts`).
   - All three flag names appear literally in `qwen serve --help`.
   - Under `--standby-only`:
     - Disable `deferRuntimeUntilFirstHealth`, skip eager primary-workspace ACP warmup, and immediately warm a single unbound Standby ACP (`initialWarmupDelayMs: 0`, `idleTtlMs: 0`) regardless of primary workspace trust or `maxConcurrentChildren === 1`.
     - Protect the unbound Standby ACP from `--idle-acp-reclaim-after-ms 0`, idle TTL auto-eviction, and memory-pressure sweeps.
     - Under `--standby-replenish idle`, do not spawn a second standby child while a bound ACP child is live (preserving zero extra memory footprint on 2 vCPU / 4 GiB containers).
     - When the primary workspace is trusted, keep primary workspace `GET /workspaces/:primary/runtime/status` and `POST /workspaces/:primary/runtime/ensure` reporting ready (`state: "idle"`, `runtimeLive: true`, stable `runtimeEpoch`, `skills.state: "ready"`, `mcp.state: "ready"`) backed by the warmed unbound Standby ACP without consuming it, staying stable across `standby/bind` from a ready pool to a dynamically bound workspace, resetting cleanly to `starting` (`runtimeLive: false`) if a bind fails while no warm slot is ready, and lazily binding to primary only if an actual primary `reload` or `session` arrives (an untrusted primary workspace still returns `403 untrusted_workspace` via `requireTrustedWorkspaceRuntime`).
     - Skip eager startup rehydration/keepalive of bound scheduled-task sessions for the primary workspace under `--standby-only` so primary tasks do not claim the warm Standby ACP at boot.

2. **Preload & Child-Side TLS Preconnect**:
   - During standby park (`packages/cli/src/acp-integration/acp-standby-handoff.ts`), dynamically preload runtime chunks (`preloadRuntimeFetchModule`, `openaiContentGenerator`, `loggingContentGenerator`, `theme-manager`) and `canUseRipgrep()` without adding static imports to the serve fast-path closure.
   - Perform non-blocking `undici` TLS preconnect **inside the standby ACP child** using `buildRuntimeFetchOptions('openai', proxy)` with the same proxy precedence as `Config.getProxy()` (`--proxy` > settings `proxy` > `HTTPS_PROXY`/`https_proxy`/`HTTP_PROXY`/`http_proxy`, delegating `NO_PROXY` to `EnvHttpProxyAgent` so preconnect and LLM requests share the exact `dispatcherCache` entry), refresh on bind if dwell exceeds `keepAliveTimeout` (60 s) or target/proxy changes, and skip preconnect completely when `QWEN_CODE_DISABLE_PRECONNECT=1`.
   - Reduce post-bind bootstrap overhead in standby-bound ACP children (`skipSkillManager: true, lenientToolWarmup: true`, deferring `SettingsWatcher` and ACP hooks hot-reload watchers until after the first ACP `initialize` response is sent) so `standby/bind` completes ACP `initialize` cleanly without repeating full workspace scans later repeated by `session/new`, while preserving live settings/hooks hot-reload afterward.

3. **HTTP Control Route `POST /qwen/control/standby/bind`** (ownership: **process-global**):
   - Requires verified primary-listener Bearer token (`requestWasAuthenticated(req)` and primary listener; does not require browser CSRF/Origin headers).
   - Request JSON: `{ workspaceCwd, compiledIndexPath?, extensionPins?, modelSpec?, deferMcpDiscovery? }`.
   - Translates and validates `workspaceCwd` via the shared `translateAndCheckAbsoluteWorkspacePath` / `canonicalizeWorkspace` helpers and serializes transitions synchronously (`unbound -> binding -> bound`) using `realpath`-canonicalized `workspaceCwd`:
     - Same `workspaceCwd`: idempotent `200 { bound: true, workspaceCwd, acpPid, bindMs }` (`acpPid` positive integer, `bindMs` non-negative integer).
     - Different `workspaceCwd`: `409 { code: "STANDBY_ALREADY_BOUND", error }`.
   - Dynamically registers `workspaceCwd` in `workspaceRegistry` as an active, trusted, non-primary, non-removable (`removable: false`) workspace runtime (bumping `workspaceRegistry.revision`, so subsequent `POST /workspaces { cwd, persist: true }` calls return HTTP `200` idempotently while calls omitting `persist: true` return `409 workspace_exists`), pins both newly created `standby-bound` and adopted existing bound workspaces against runtime removal (`DELETE /workspaces/:workspace` -> `409`) and trust mutations across both REST (`/workspace(s)/.../trust/{request,grant}` -> `409 standby_bound_trust_fixed`) and ACP JSON-RPC (`_qwen/workspace/trust/{request,grant}` -> `INVALID_REQUEST` `standby_bound_trust_fixed`), claims the parked Standby ACP via direct bind (propagating environment deltas and lightweight bootstrap flags without fingerprint mismatch, while validating optional PR-2/PR-5 metadata fields on ingress), attaches it to the workspace's `AcpSessionBridge` with `keepAliveMs`, and awaits full ACP `initialize` before returning `200`.

4. **`GET /capabilities` Feature Advertisement**:
   - In standard `qwen serve` mode, `features` remains `ServeFeature[]` (100% backward compatible).
   - In `--standby-only` mode (both bootstrap and runtime `/capabilities` handlers, reflected in ETag `cacheKey`), `features` is emitted as a JSON object mapping every enabled serve feature to `true`, plus explicit boolean flags `standbyBind`, `bootstrapAndPromptV1`, and `compiledExtensionIndexV1`. Top-level never includes non-null `error`, `errorCode`, `code`, or non-true `success`, and retains `workspaces[]` and `qwenCodeVersion`.
   - First-party clients (`@qwen-code/sdk`, `sdk-java`, `chrome-extension`, Web Shell availability/provider, and daemon channel worker) normalize boolean-map `features` into `string[]` (keeping all `true` entries and excluding `false` entries) so existing feature checks operate seamlessly against `--standby-only` daemons.

### PR-2: L1 Precompiled Extension Catalog & `POST /qwen/control/compiled-index/reload`

- Add read-only `SharedCompiledExtensionCatalog` (`packages/core/src/extension/compiled-extension-catalog.ts`) parsing schema v1 `compiled-index.current.json` with pure CAS-pointer entries `{ name, version, sha256, casPath }` (handling relative symlinks, `realpath` root containment, and `basename === sha256`). Index fields `skills`, `mcpServers`, and `hooks` are optional: when omitted or `null`, `hydrateExt()` parses `qwen-extension.json`, `hooks/hooks.json`, and `<cas>/skills` (matching `ExtensionManager` with install-artifact filtering, per-skill parse-error skip + `skillsDiscoveryHasErrors` parity, `O_NOFOLLOW`, and `attachLazySkillBody`) directly inside `qwen-code` and derives `hookSummaries` and MCP server entries from the loaded hooks/manifest (eliminating dual-parser drift while staying backward-compatible with pre-populated index entries).
- Add verified primary-listener Bearer-authenticated `POST /qwen/control/compiled-index/reload` (ownership: **process-global**) that validates before atomic pointer swap, stores the active index path for parked standby bind payloads, fans out reload notification to live ACP children via `SERVE_CONTROL_EXT_METHODS` without restarting ACP (rolling back notified children on failure), and returns `200 { accepted: true, rev }`.
- Hydrate `ExtensionManager`, `SkillManager`, hooks, and static MCP metadata from the L1 catalog into `workspaceSessionCache` when extension pins match; set `features.compiledExtensionIndexV1 = true` in `--standby-only`.

### PR-3: Fast `POST /session` & Non-Worktree `workingDir`/`initialCwd`

- Accept `workingDir` / `initialCwd` on `POST /session` strictly contained within `allowedRoots: [workspaceCwd]` (validated before spawn with `statSync` + `realpathSync.native` + `isWithinRoot`, forced to `sessionScope = 'thread'` when differing from `workspaceCwd`, post-spawn `changeSessionCwd` fallback with orphan rollback for older ACP children, ACP child rejection mapping, and blocked under `tools.executionSandbox` and SSH workspaces), eliminating a separate `POST /session/:id/cd` hop.
- Eliminate the 3 `git` subprocess probes (including synchronous `execFileSync('git')` in `session-control-plane.ts`) on plain `POST /session` via subprocess-free `readHeadCommitFast` (`packages/core/src/utils/git-head-fast.ts`) and `baseCommit: null` sentinel propagation, falling back to `git` only for reftable/exotic repositories.
- Defer all 6 `chokidar` watchers (`SettingsWatcher`, `registerLspHotReload`, `startAcpHooksSettingsWatcher`, per-session `SkillManager` watchers, `HookSystem` `FileChangedWatcher`, and daemon `WorkspaceSkillsStatusProvider` watchers) plus auto-skill curator and stale agent worktree scans until after Turn 1 settles in fast-start/standby mode (arming via unref'd `setImmediate` and cancelling cleanly on early shutdown); skip `prefetchBridgeTranscriptTailUuid` / sync `readTranscriptTailUuid` and sync `initializeSessionRecencyAt` archive lock on fresh 0-turn sessions while keeping `requestedSessionIdAdmission` duplicate checks intact; allow `${ENV}` settings cache reuse when no workspace env is pending and `envGeneration` / env stamps are unchanged; deduplicate `setTools()` across initial `refreshAuth` and post-session tool registration; and stamp-cache per-prompt `disableWorkflowKeywordTrigger` reads.

### PR-4: Single-Hop `POST /workspaces/:workspace/bootstrap-and-prompt` (`202`) & `GET /session/:id/turns/:promptAttemptId`

- Add `POST /workspaces/:workspace/bootstrap-and-prompt` (ownership: **selected-runtime**):
  - Validate `:workspace` (`workspaceCwd`) and body (`sessionId`, `promptAttemptId`, `workingDir` within `workspaceCwd`, `model`, `mode`, `deferMcpDiscovery`, `prompt: { text, attachments }`).
  - Require `:workspace` to already be registered, active, and trusted (returning standard workspace resolution / trust error codes otherwise, never falling back to the primary runtime).
  - Enforce atomic attempt conflicts (`409 ATTEMPT_IN_FLIGHT`, `409 SESSION_ALREADY_EXISTS`), mint `promptId` strictly distinct from `promptAttemptId`, suppress pre-prompt startup events (`suppressStartupEvents: true`) so pre-enqueue cursor is strictly `"0"` under `eventEpoch` (preserving `QWEN_SERVE_SSE_COALESCE_MS=0` sequential replay), include `clientId`, and surface integer epoch ms `t3_container_in_ms` and `t4_llm_request_sent_ms` (wired via `CHILD_NOTIFICATIONS.llmRequestDispatched` from chained `observeRequestDispatch` / `wrapFetchForRequestDispatch` without publishing to the SSE event bus, raced against early settle/error/bounded timeout — never waiting for LLM first token).
- Extend `GET /session/:id/turns/:promptId` (ownership: **live-session-owner** + bounded fused-attempt receipt store) to check fused-attempt receipts before `withOwnerReadSession` (never returning `404` while in-flight; preserving trust/draining guards and existing `promptId` turn-status behavior).
- Set `features.bootstrapAndPromptV1 = true` in `--standby-only`.

### PR-5: Async Hooks/JSONL, Bounded Turn-1 Git Status & 2 vCPU First-Turn CPU Yield Gate

- Replace `MCP_POLL_INTERVAL_MS = 250` in `WorkspaceRuntimeCoordinator` with immediate lifecycle/reconcile/mutation wakeups (`notifyWorkspaceMcpChanged` / `wakeMcpWaiters()` across drain/stop/dispose/reconcile/mutation with missed-wakeup epoch tracking) paired with fast exponential backoff `[10, 20, 40, 80, 150, 250] ms` for background discovery completion (without relying on a separate discovery-completion push subscription), and guaranteed `finally` timer/waiter cleanup.
- Plumb `modelSpec` (`{ provider?, model?, mode? }`) from `POST /qwen/control/standby/bind` into the standby child bind frame so standby preconnect resolves provider `baseUrl` from operator-controlled `settings.json` (`System > User > SystemDefaults` only — ignoring untrusted workspace `.qwen/settings.json`) over PR-1's shared `undici` dispatcher pool for zero-handshake HTTPS Turn 1.
- Decouple Turn-1 fast-path optimizations from MCP deferral into independent, safe defaults:
  - Offload `SessionStart` (`Startup` source) hooks behind an armed `FirstTurnYieldGate` in `LlmClient.startChat()` whenever hooks are enabled, non-managed, no session-scoped `SessionStart` hooks exist, and all matching enabled trusted hooks are `async: true` command hooks; keep exact synchronous `await` whenever any matching hook can inject context.
  - Add optional `options?: { maxWaitMs?: number }` to `StartupGitStatusCoordinator.ensureApplied()` and pass `0 ms` on Turn 1 (applying immediately via `applyIfSettled` if ready, or returning without timers while keeping `pending` intact so Turn 2+ applies once ready).
  - Defer initial `chats/` directory and `wx` JSONL file creation + prompt-title projection into `ChatRecordingService`'s async `operationTail` on fresh local sessions (zero sync disk/lock syscalls before `t4`), enforcing a mandatory `flush()` barrier before first assistant chunk persistence/emit, tool execution (`nonInteractiveToolExecutor` / `acp-tool-batch`), turn settle (`Session` / `LlmClient` `finally`), and transcript path reads.
  - Replace pre-fetch `structuredClone(dispatchedConfig)` in `LlmChat` with shallow `{ ...dispatchedConfig }` while keeping deep-cloning inside `getDispatchedGenerationConfig()`.
  - Introduce `FirstTurnYieldGate` (`idle -> armed -> released`, `.unref()`'d `2,000 ms` safety ceiling, `.unref()`'d `15 ms` post-dispatch drain timer so the Turn-1 HTTP/TLS request flushes onto the socket before spawning background work), armed during standby fast-start `Config.initialize` (`deferBackgroundScans`) and on Turn-1 `sendMessageStream`, released at `t4` via `observeRequestDispatch` and unconditionally in `finally`/shutdown, holding async `SessionStart` hooks, `refreshModelCatalog`, `scheduleStaleAgentWorktreeSweep`, `sendAvailableCommandsUpdate`, `startNonInteractiveOpenAILogHousekeeping`, and pausing periodic child probe ticks (`ActiveWorkReporter`, `startChildHeapProbe`, `IdleSessionHibernationManager`) during `[t3, t4]`.
- Eliminate Turn-1 CPU and RPC overhead discovered via 2-vCPU Docker profiling: reuse shared strict Ajv meta-schema compilers in `SchemaValidator.compileStrict` (4-entry cache keyed by `(draft2020, allowMatchingProperties)` with guarded `removeSchema` cleanup and isolated fallback for `$id`/`id` schemas); while parked idle in standby, preload workspace-independent modules (`loadCliConfig`, `settings-cache`, `detectSystemLanguage`, `memoryImportProcessor` / `marked` lexer JIT, `xml-tool-call-fallback`, and `SchemaValidator`); seed `settings-cache` during `standby/bind` in `llm.tsx` (`loadSettingsCached`) so the first `session/new` hits the cache; fix `Config` extension cache hydration to key on workspace root `storage.getProjectRoot()` instead of subdirectory `targetDir`; skip throwaway bootstrap `refreshHierarchicalMemory` and `toolRegistry.warmAll()` via `lightweightBootstrap: true` under `standbyOnlyLightweightBootstrap`; and skip redundant `applyModelServiceId` / `applyApprovalMode` RPCs in `doSpawn` when `suppressStartup` is true and `session/new` already matches.

## Risks & Follow-Up Compatibility Notes

- **Consumer compatibility for `--standby-only` object `features`**: `@qwen-code/sdk`, `sdk-java`, `chrome-extension`, Web Shell, and the daemon channel worker normalize boolean-map `features` into `string[]` automatically; any external legacy caller on the same pod that strictly asserts `Array.isArray(features)` should also accept boolean feature maps before enabling `--standby-only`.
- **Core gate & reviewability**: Each PR is scoped as `feat(...)` with focused core diffs (`< 500` production lines in `packages/core/src/**` per PR) and collocated sibling test files under 1,000 lines.

## Validation Plan & Acceptance Criteria

1. Per-PR `npm run build && npm run typecheck` and targeted `vitest` suites across `packages/core`, `packages/acp-bridge`, `packages/serve`, and `packages/cli`.
2. Local protocol integration harness with a fake streaming OpenAI-compatible LLM gateway (verifying `t4` clock accuracy within `<= 5 ms` of gateway receipt and loopback HTTPS TLS socket reuse with `0` handshakes during prompt).
3. Linux x86_64 Docker 2-vCPU / 4 GiB benchmark using bundled `dist/cli.js` (with `dist/chunks/`), 7 realistic extensions, empty and populated git workspaces, reporting fresh-container and warm-page-cache P50/P90 separately alongside `standbyBindMs`:
   - Overlapped: P50 `<= 160 ms`, P90 `<= 250 ms`.
   - Fully serial: P50 `<= 220 ms`, P90 `<= 380 ms`.
