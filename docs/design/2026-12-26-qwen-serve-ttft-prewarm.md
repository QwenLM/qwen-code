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
- `qwen serve` must never mutate external host/container management configuration or bypass external configuration receipts.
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
   - First-party clients (`@qwen-code/sdk`, Web Shell availability/provider, and daemon channel worker) normalize boolean-map `features` into `string[]` (keeping all `true` entries and excluding `false` entries) so existing feature checks operate seamlessly against `--standby-only` daemons.

### PR-2: L1 Precompiled Extension Catalog & `POST /qwen/control/compiled-index/reload`

- Add read-only `SharedCompiledExtensionCatalog` (`packages/core/src/extension/compiled-extension-catalog.ts`) parsing schema v1 `compiled-index.current.json` (handling relative symlinks, `realpath` root containment, `null` `staticToolSchemas`, and hydrating full MCP/hook configs from `casPath`).
- Add verified primary-listener Bearer-authenticated `POST /qwen/control/compiled-index/reload` (ownership: **process-global**) that validates before atomic pointer swap, stores the active index path for parked standby bind payloads, fans out reload notification to live ACP children via `SERVE_CONTROL_EXT_METHODS` without restarting ACP (rolling back notified children on failure), and returns `200 { accepted: true, rev }`.
- Hydrate `ExtensionManager`, `SkillManager`, hooks, and static MCP metadata from the L1 catalog into `workspaceSessionCache` when extension pins match; set `features.compiledExtensionIndexV1 = true` in `--standby-only`.

### PR-3: Fast `POST /session` & Non-Worktree `workingDir`/`initialCwd`

- Accept `workingDir` / `initialCwd` on `POST /session` strictly contained within `allowedRoots: [workspaceCwd]` (validated before spawn with `statSync` + `realpathSync.native` + `isWithinRoot`, forced to `sessionScope = 'thread'` when differing from `workspaceCwd`, post-spawn `changeSessionCwd` fallback with orphan rollback for older ACP children, ACP child rejection mapping, and blocked under `tools.executionSandbox` and SSH workspaces), eliminating a separate `POST /session/:id/cd` hop.
- Eliminate the 3 `git` subprocess probes (including synchronous `execFileSync('git')` in `session-control-plane.ts`) on plain `POST /session` via subprocess-free `readHeadCommitFast` (`packages/core/src/utils/git-head-fast.ts`) and `baseCommit: null` sentinel propagation, falling back to `git` only for reftable/exotic repositories.
- Defer all 6 `chokidar` watchers (`SettingsWatcher`, `registerLspHotReload`, `startAcpHooksSettingsWatcher`, per-session `SkillManager` watchers, `HookSystem` `FileChangedWatcher`, and daemon `WorkspaceSkillsStatusProvider` watchers) plus auto-skill curator and stale agent worktree scans until after Turn 1 settles in fast-start/standby mode (arming via unref'd `setImmediate` and cancelling cleanly on early shutdown); skip `prefetchBridgeTranscriptTailUuid` / sync `readTranscriptTailUuid` and sync `initializeSessionRecencyAt` archive lock on fresh 0-turn sessions while keeping `requestedSessionIdAdmission` duplicate checks intact; allow `${ENV}` settings cache reuse when no workspace env is pending and `envGeneration` / env stamps are unchanged; deduplicate `setTools()` across initial `refreshAuth` and post-session tool registration; and stamp-cache per-prompt `disableWorkflowKeywordTrigger` reads.

### PR-4: Single-Hop `POST /workspaces/:workspace/bootstrap-and-prompt` (`202`) & `GET /session/:id/turns/:promptAttemptId`

- Add `POST /workspaces/:workspace/bootstrap-and-prompt` (ownership: **selected-runtime**):
  - Validate `:workspace` (`workspaceCwd`) and body (`sessionId`, `promptAttemptId`, `workingDir` within `workspaceCwd`, 64-hex `expectedConfigDigest`, `bootstrapWaitMs` `0..300`, `model`, `mode`, `deferMcpDiscovery`, `prompt: { text, attachments }`).
  - Before workspace registry lookup, issue loopback-only `GET http://127.0.0.1:${QWEN_BOOTSTRAP_COORDINATOR_PORT:-8090}/internal/bootstrap/await` (configurable via `QWEN_BOOTSTRAP_COORDINATOR_PORT`, default `8090`) with Bearer token (`QWEN_BOOTSTRAP_COORDINATOR_TOKEN` ?? `QWEN_SERVER_TOKEN`, scrubbed from ACP children via `SCRUBBED_CHILD_ENV_KEYS`), `redirect: 'error'`, and bounded timeout/size (`<= 64 KiB`), always passing `:workspace` (`workspaceCwd`, never `workingDir`).
  - On `READY` proceed with `bootstrapHit: true`; on `SKIPPED`/`TIMEOUT`/error verify the workspace configuration receipt file (`QWEN_BOOTSTRAP_RECEIPT_REL_PATH`, default `.qwen/configuration-receipt.json`, `O_NOFOLLOW` segment walk, regular file, `<= 512 KiB`, field `configurationDigest`) + active trusted workspace for `bootstrapHit: false`, else return `409 { code: "BOOTSTRAP_DIGEST_MISMATCH", actualConfigDigest }` (64-hex or `"0".repeat(64)`).
  - Enforce atomic attempt conflicts (`409 ATTEMPT_IN_FLIGHT`, `409 SESSION_ALREADY_EXISTS`), mint `promptId` strictly distinct from `promptAttemptId`, suppress pre-prompt startup events (`suppressStartupEvents: true`) so pre-enqueue cursor is strictly `"0"` under `eventEpoch` (preserving `QWEN_SERVE_SSE_COALESCE_MS=0` sequential replay), include `clientId`, and surface integer epoch ms `t3_container_in_ms` and `t4_llm_request_sent_ms` (wired via `CHILD_NOTIFICATIONS.llmRequestDispatched` from chained `observeRequestDispatch` / `wrapFetchForRequestDispatch` without publishing to the SSE event bus, raced against early settle/error/bounded timeout — never waiting for LLM first token).
- Extend `GET /session/:id/turns/:promptId` (ownership: **live-session-owner** + bounded fused-attempt receipt store) to check fused-attempt receipts before `withOwnerReadSession` (never returning `404` while in-flight; preserving trust/draining guards and existing `promptId` turn-status behavior).
- Set `features.bootstrapAndPromptV1 = true` in `--standby-only`.

### PR-5: Deferred MCP Discovery, Async Hooks/JSONL & 2 vCPU First-Turn CPU Yield Gate

- Replace `MCP_POLL_INTERVAL_MS = 250` in `WorkspaceRuntimeCoordinator` with event-driven readiness (optional `subscribeWorkspaceMcpStatus` listener hook + immediate wakeups on drain/stop/dispose/reconcile/mutation with missed-wakeup epoch tracking) backed by fast exponential backoff `[10, 20, 40, 80, 150, 250] ms` and guaranteed `finally` timer/listener cleanup.
- Plumb `deferMcpDiscovery` (default `false`) and `modelSpec` (`{ provider?, model?, mode? }`) from `POST /qwen/control/standby/bind` and `POST /workspaces/:workspace/bootstrap-and-prompt` into `session/new` (`_meta['qwen.session.deferMcpUntilDispatch']`, distinct from `qwen.session.deferMcpDiscovery` worktree deferral) and `ConfigParameters.deferMcpDiscovery`:
  - When enabled, register static `DiscoveredMCPTool` proxies immediately from PR-2's compiled L1 catalog (`SharedCompiledExtensionCatalog.getStaticToolSchemas`) with zero MCP subprocess spawns, reporting deferred servers as `CONNECTED` / `'standby'` and `waitForMcpReady()` resolving immediately while discovery is deferred.
  - On first `tools/call` or `readResource`, lazily connect only the invoked server with per-server deduplicated in-flight connect promises (reusing `McpPoolBindings.bind` or direct `discoverMcpToolsForServer`); after `t4`, background MCP discovery upgrades proxies to live connections and reconciles/purges failed servers. Standard mode (`deferMcpDiscovery: false`) is unchanged.
- Offload `SessionStart` (`Startup` source) hooks behind the yield gate in `LlmClient.startChat()` only when `deferMcpDiscovery` is enabled and all matching enabled hooks are `async: true` command hooks (non-managed, no session-scoped `SessionStart` hooks); keep exact synchronous `await` whenever any matching hook can inject context.
- Add optional `options?: { maxWaitMs?: number }` to `StartupGitStatusCoordinator.ensureApplied()` (passing `0 ms` on Turn 1 when `deferMcpDiscovery` is enabled, applying immediately via `applyIfSettled` if ready or returning immediately without timers/abort controllers and keeping `pending` intact so Turn 2+ applies once ready).
- Defer initial `chats/` directory and `wx` JSONL file creation + prompt-title projection into `ChatRecordingService`'s async `operationTail` on fresh fast-start sessions (zero sync disk/lock syscalls before `t4`), enforcing a mandatory `flush()` barrier before first assistant chunk persistence/emit, tool execution (`nonInteractiveToolExecutor` / `acp-tool-batch`), turn settle (`Session` / `LlmClient` `finally`), and transcript path/chain reads.
- Replace pre-fetch `structuredClone(dispatchedConfig)` in `LlmChat` with shallow `{ ...dispatchedConfig }` while keeping deep-cloning inside `getDispatchedGenerationConfig()`.
- Introduce `FirstTurnYieldGate` (`idle -> armed -> released`, `.unref()`'d `2,000 ms` safety ceiling, `.unref()`'d `15 ms` post-dispatch drain timer so the Turn-1 HTTP/TLS request flushes onto the socket before spawning background work) released at `t4` via `observeRequestDispatch` and unconditionally in `finally`/shutdown, holding deferred MCP discovery, async `SessionStart` hooks, `refreshModelCatalog`, `scheduleStaleAgentWorktreeSweep`, `sendAvailableCommandsUpdate`, `startNonInteractiveOpenAILogHousekeeping`, and pausing periodic child probe ticks (`ActiveWorkReporter`, `startChildHeapProbe`, `IdleSessionHibernationManager`) during `[t3, t4]`; extend child standby preconnect target resolution to resolve provider `baseUrl` from operator-controlled `settings.json` (`System > User > SystemDefaults` only — ignoring untrusted workspace `.qwen/settings.json`) matching `modelSpec` over PR-1's shared `undici` dispatcher pool so HTTPS Turn 1 reuses the pre-warmed TLS socket.
- Eliminate Turn-1 CPU and RPC overhead discovered via 2-vCPU Docker profiling: reuse shared strict Ajv meta-schema compilers in `SchemaValidator.compileStrict` (4-entry cache keyed by `(draft2020, allowMatchingProperties)` with `removeSchema` cleanup and isolated fallback for string `$id`/`id` schemas); while parked idle in standby, preload lazy built-in tool chunks, `loadCliConfig`, `settings-cache`, `detectSystemLanguage`, and `memoryImportProcessor` (warming `processImports` / `marked` lexer JIT in-memory) / `xml-tool-call-fallback`, and pre-warm built-in tool factories + `openAIToolSchemaCache` via a side-effect-free in-memory `Config` stub; seed `settings-cache` during `standby/bind` in `llm.tsx` (`loadSettingsCached`) so the first `session/new` hits the cache; issue loopback bootstrap coordinator checks via `node:http` (`http.request` with `127.0.0.1`-only, no redirects, bounded timeout, and 64 KiB body cap) to avoid lazy `undici` initialization on Turn 1; fix `Config` extension cache hydration to key on workspace root `storage.getProjectRoot()` instead of subdirectory `targetDir`; skip throwaway bootstrap `refreshHierarchicalMemory` and `toolRegistry.warmAll()` via `lightweightBootstrap: true` under `standbyOnlyLightweightBootstrap`; and skip redundant `applyModelServiceId` / `applyApprovalMode` RPCs in `doSpawn` when `suppressStartup` is true and `session/new` already matches.

## Risks & Follow-Up Compatibility Notes

- **Consumer compatibility for `--standby-only` object `features`**: `@qwen-code/sdk`, Web Shell, and the daemon channel worker normalize boolean-map `features` into `string[]` automatically; any external legacy caller on the same pod that strictly asserts `Array.isArray(features)` should also accept boolean feature maps before enabling `--standby-only`.
- **Core gate & reviewability**: Each PR is scoped as `feat(...)` with focused core diffs (`< 500` production lines in `packages/core/src/**` per PR) and collocated sibling test files under 1,000 lines.

## Validation Plan & Acceptance Criteria

1. Per-PR `npm run build && npm run typecheck` and targeted `vitest` suites across `packages/core`, `packages/acp-bridge`, `packages/serve`, and `packages/cli`.
2. Local protocol integration harness with a loopback mock bootstrap coordinator (`127.0.0.1`) + fake streaming OpenAI-compatible LLM gateway (verifying `t4` clock accuracy within `<= 5 ms` of gateway receipt and loopback HTTPS TLS socket reuse with `0` handshakes during prompt).
3. Linux x86_64 Docker 2-vCPU / 4 GiB benchmark using bundled `dist/cli.js` (with `dist/chunks/`), 7 realistic extensions, empty and populated git workspaces, reporting fresh-container and warm-page-cache P50/P90 separately alongside `standbyBindMs`:
   - Overlapped: P50 `<= 160 ms`, P90 `<= 250 ms`.
   - Fully serial: P50 `<= 220 ms`, P90 `<= 380 ms`.
