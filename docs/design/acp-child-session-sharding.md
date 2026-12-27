# ACP Child Session Sharding

[English](acp-child-session-sharding.md) | [简体中文](acp-child-session-sharding.zh-CN.md)

Status: Implemented (Slice S9; landed in #19983)  
Date: 2026-12-12

## Problem Statement

In production `qwen serve` (`0.29.9`, 7.6h observation window), all 41 active sessions in the primary workspace shared a single Node.js ACP child process:

- The single child process held **3.03 GiB RSS** (`peakOldGenerationBytes = 2.67 GiB`, `peakLiveSetBytes = 2.45 GiB`), sustained **51.3% CPU**, and ran **691 major GCs** totaling **110.5 s** of stop-the-world pauses.
- `POST /session/:id/load` P95 latency regressed from `7.9 s` (`0.29.8`) to **`39.1 s`**, causing **10** 60 s `504` timeouts; `POST /session/:id/resume` hit **3** 60 s `504` timeouts; `GET /session/:id/context` hit **10** 10 s `500` timeouts.
- When one slow or wedged session timed out on that single child, channel quarantine fired **63** `BridgeChannelQuarantinedError` (`503`) rejections, blocking every subsequent session create/load across the entire workspace.

## Goals

1. Bound the number of live sessions hosted inside any single ACP child process for a workspace via configurable sharding (`maxSessionsPerChild`, default `8` in `qwen serve`).
2. Route fresh session creation and cold restore (`loadSession` / `resumeSession`) to the least-loaded healthy shard, automatically overflowing to a new ACP child shard when existing shards are full, above memory high-water mark, draining, or quarantined.
3. Isolate single-shard stalls and quarantines so a wedged or quarantined shard stops accepting fresh sessions while new requests succeed on a healthy shard after at most one bounded retry, with latency bounded by the init/liveness timeout rather than by the wedged shard's recovery.
4. Preserve strict session affinity (all session-scoped operations route to the owning shard), fan out workspace-level reloads to every live shard, automatically reap empty overflow shards, and expose accurate multi-shard counts in `/daemon/status`.
5. Respect global capacity constraints (`maxSessions`, `maxTotalSessions`, `acpConnectionCap`, and `childHeapPolicy` / `ProcessRegistry` concurrency limits).

## Scope and Orthogonal Boundaries

- **Single-factory mode only**: Sharding applies when `executionEngines` is not configured (the default `qwen serve` path). Paired execution engines (`experimentalPairedEngines`) keep their existing per-engine single-channel quarantine fence (`#12737 Q3`).
- **Orthogonal to `#19944` and `#19967`**: This change does not rewrite the internal quarantine settlement or drain state machine (`syncChannelQuarantine`, `armRestoreSettlementGrace`, `armNewSessionSettlementGrace`). It only changes shard selection and multi-channel lifecycle routing so quarantined shards stop admitting fresh work without taking down sibling shards.
- **Direct embedder compatibility**: `BridgeOptions.maxSessionsPerChild` defaults to `undefined` (sharding disabled / single-channel mode) so direct `@qwen-code/acp-bridge` embedders and existing single-channel contract tests keep unchanged behavior unless opted in. `qwen serve` defaults to `DEFAULT_SERVE_MAX_SESSIONS_PER_CHILD = 8` and accepts `--max-sessions-per-child 0` for immediate rollback.

## Architecture and Design

### 1. Configuration and Layered Defaults

- `BridgeOptions.maxSessionsPerChild?: number` (`packages/acp-bridge/src/bridgeOptions.ts`):
  - Positive integer `>= 1`: enables sharding with that per-child session cap.
  - `undefined`, `0`, or `Infinity`: disables sharding (single-channel mode).
  - Negative, `NaN`, or non-integer finite values: fail-closed `TypeError`.
- `BridgeOptions.shardMemoryHighWaterBytes?: number`:
  - Optional per-child RSS high-water mark in bytes. When a live shard already hosts at least one session and its sampled RSS reaches or exceeds this mark, fresh sessions overflow to a new shard.
  - `qwen serve` derives a default high-water mark from `childHeapPolicy.perChildCeilingMb` (`85%` of the per-child ceiling when modeled, or `1536 MiB` when no ceiling is modeled) when sharding is enabled.
- `ServeOptions.maxSessionsPerChild?: number` and CLI flag `--max-sessions-per-child <n>`:
  - Defaults to `8` in `qwen serve` (omitted when `experimentalPairedEngines` is enabled).
  - Exposed in `BridgeDaemonStatusLimits.maxSessionsPerChild` and `/daemon/status` `limits.maxSessionsPerChild` (both runtime and bootstrap status builders).

### 2. Multi-Shard Lifecycle (`channel-lifecycle.ts`, `channel-harness.ts`, `channel-startup.ts`)

- `aliveChannels` remains the authoritative set of all non-exited physical ACP children for `killAllSync`, `shutdown`, `stopWorkspaceRuntime`, and resource sampling.
- `channels` maps each engine to its current **primary workspace-control channel**. When `publish(info)` runs for an overflow shard while a live primary already exists, the existing primary stays anchored; when the primary exits or is reaped, `remove(info)` promotes the earliest remaining live healthy shard so workspace-level control operations stay uninterrupted.
- **Per-shard idle timers and liveness monitors**:
  - `channel-harness.ts` runs `startIdleTimer` / `cancelIdleTimer` for _every_ live shard (not only `currentFor(engine)`), ensuring overflow shards whose sessions all close are reaped immediately when `channelIdleTimeoutMs === 0` or after `channelIdleTimeoutMs` when positive.
  - `channel-startup.ts` keeps `channelLiveness` active for every live shard in `channelLifecycle.has(info)` rather than only `currentFor(engine)`.
  - The channel leak warning threshold in `channel-startup.ts` counts dying/overlapping channels rather than falsely warning on healthy live shards.

### 3. Slot Selection and Concurrency Coalescing (`channel-sharding.ts`)

For a fresh session (`doSpawn`) or cold restore (`restoreSessionWithReplay`) under single-factory sharding:

1. Compute each live shard's load:
   `slotLoad(ci) = |ci.sessionIds ∪ ci.pendingRestoreIds| + ci.sessionSpawnsInFlight + (ci.harness.shardReservations ?? 0)`.
   Taking the union over `sessionIds` and `pendingRestoreIds` avoids double-counting a session that is being rewound in place, while distinct concurrent cold restores still count individually.
   A selected live shard stays reserved until its caller registers the session
   counter, so concurrent selections cannot over-admit past the cap — the same
   accounting the starting-shard coordinator uses.
2. Filter eligible shards:
   - `handshakeComplete && !isDying && !retireWhenSessionsDrain && !emptyReapPending`
   - Healthy: `channelUnavailableReason(ci) === undefined`, `unsettledAbandonedRestores.size === 0`, `unsettledAbandonedNewSessions.size === 0`
   - Below session cap: `slotLoad(ci) < maxSessionsPerChild`
   - Below RSS high-water mark: either `slotLoad(ci) === 0` or `childRssBytes < shardMemoryHighWaterBytes` (when configured and sampled)
3. Pick the eligible shard with the smallest `slotLoad` (tie-breaking by primary first, then earliest created).
4. If no eligible live shard exists:
   - Check `ShardStartupCoordinator` for an in-flight shard startup whose `reserved < maxSessionsPerChild`. If found, coalesce onto it and hold a reservation until the caller increments `sessionSpawnsInFlight` or `pendingRestoreIds`. This prevents a burst of `N <= maxSessionsPerChild` concurrent requests from spawning `N` children (thundering herd). `ensureChannel` (used by `preheat` and ensured workspace control) also joins an in-flight shard startup registered by a fresh-session acquisition, so `spawn → preheat` does not spawn a second child.
   - Otherwise spawn a new shard and register it with `ShardStartupCoordinator` (`reserved = 1`).

### 4. Fault Isolation and Quarantine Behavior

- When shard 1 experiences a restore/new-session timeout (`unsettledAbandonedRestores` / `unsettledAbandonedNewSessions`) or enters quarantine (`isQuarantined` / `overdueAbandonedRestores` / `newSessionCleanupFailed` / `overdueAbandonedNewSessions`), shard 1 becomes ineligible for fresh sessions immediately.
- Under single-factory sharding, `assertFreshSessionsAvailable` does **not** reject workspace-wide fresh sessions solely because one shard is quarantined; new requests route to another healthy shard or spawn a fresh shard.
- Bridge-level `inFlightRestores` and `byId` remain shared across all shards, so retrying the _same_ wedged `sessionId` still hits `RestoreInProgressError(awaiting_abandoned_cleanup)` and never double-loads the session onto shard 2.
- Shard 1 continues serving its already-attached sessions and is automatically reaped once its visible sessions drain (`channelShouldReapWhenIdle`).
- **A wedge that has not been detected yet.** A child frozen before any probe fires has no `channelUnavailableReason`, so it can still win least-loaded selection. Two mechanisms bound that window rather than promising zero latency:
  - Sharded bridges run the liveness monitor on a faster interval (`SHARD_CHANNEL_LIVENESS_INTERVAL_MS` 6 s / `SHARD_CHANNEL_LIVENESS_PROBE_TIMEOUT_MS` 10 s) than the single-channel default (15 s / 10 s), because one wedged child otherwise stalls work healthy siblings could serve. Both values must stay strictly above `NDJSON_QUEUE_SATURATION_GRACE_MS` (5 s): the probe response travels over that same stream, so at parity a backpressure episode burns a probe and two episodes inside two intervals tear down a healthy child as a liveness timeout. The busy-extension accounting still spares a child that is merely busy and advancing CPU, but that grace is bounded (6 extensions) and its CPU evidence is Linux-only (`/proc`); on other platforms a healthy child that makes no CPU progress for two probes is failed sooner (bounded by interval + 2 × probe ≈ 26 s, against ≈ 35 s single-channel).
  - If a fresh create is routed to such a child and its `newSession` fails with a closed channel or timeout, `planWedgedShardRetry` retries the create **once** on a healthy sibling or a new child. The create therefore succeeds instead of returning 500/504; its latency is bounded by the failing attempt's init timeout plus the retry, not zero. At the shipped default init timeout (10 s) the init timer fires long before liveness detection (≈ 26 s), so the attempt is **abandoned**: an anonymous create is still retried, because the abandoned shard is already excluded from selection by its unsettled abandoned newSession and the retry takes its own admission slot. A create carrying a **requested sessionId** is not retried in-bridge — its id reservation is released only at settlement, so the caller gets the retryable in-progress error and retries after settlement. The retry gate is deliberately wider than the exclusion guarantee: a failure raised before `newSession` (e.g. during runtime-MCP replay) does not mark the shard, so that one retry may re-pick the same shard and fail again — bounded, never a loop.
- Workspace-wide commands still fan out to every live shard, so a wedged sibling delays them by the per-call fan-out timeout (≈ 10 s) rather than by the liveness detection window; the operation still completes on the healthy shards. Shortening that bound further would require a per-shard fan-out timeout below the ordinary call budget. Security-relevant fan-out remains fail-closed. The RSS high-water refresh kicked from shard selection is fire-and-forget: it warms the cache for subsequent selections, so with no watcher and creates spaced beyond the cache freshness window the session-count cap remains the effective bound.

### 5. Memory Budget and Global Capacity Enforcement

- Every new shard spawn goes through the shared `createSpawnChannelFactory` and `ProcessRegistry` + `childHeapPolicy`.
- When `childHeapPolicy` refuses an additional child (`AcpChildCapacityExceededError`, after `reclaimIdleChild` has already attempted to free an idle child):
  - If the workspace has at least one **healthy, non-dying, non-retiring** live shard (even if at soft `maxSessionsPerChild` or RSS high-water mark), the bridge degrades gracefully by reusing the least-loaded healthy shard instead of failing the user request, while keeping `committedProcessCount <= maxConcurrentChildren`.
  - If the workspace has **no** healthy live shard (e.g., all existing shards are quarantined), the error is propagated so fresh work is never placed onto a quarantined child.
- `getIdleChannelCandidate` and `reclaimIdleChannel` allow reclaiming an individual completely idle overflow shard even while sibling shards in the same workspace still host active sessions, and `idle-acp-reclamation.ts` can reclaim such an idle overflow shard before rejecting new spawns.

### 6. Session Routing and Workspace-Level Broadcast Fan-Out

- **Session affinity**: Every `SessionEntry` holds its owning `entry.channel` and `entry.connection`. All session-scoped operations (`sendPrompt`, `cancelSession`, `getSessionContext`, `setSessionModel`, `setSessionApprovalMode`, `closeSession`, `detachClient`, SSE subscription, etc.) resolve through `entry.connection` / `channelInfoForEntry(entry)`.
- **Workspace reload fan-out**:
  - `setUserLanguage` and `refreshExtensionsForAllSessions` already fan out across all live channels / connections.
  - `workspaceCommand` fans out `workspaceReload`, `workspaceModelProvidersReload`, `workspaceSkillsRefresh`, `workspaceSessionWorkflow`, `workspaceMcpRestart`, `workspaceDirectories`, and `projectHooksApprove` to all sibling live shards alongside the primary shard. For `qwen/permissions/setRules` and `workspaceDirectories`, the primary persists to disk first and siblings receive a non-cancelling `workspaceChange` (`kind: 'permissions'` / `'directories'`, `tightening: false`) to reload from disk or replay the single directory mutation without concurrent file writes; `projectHooksApprove` only mutates in-memory approval state and is broadcast directly. Broadcast results (including skills refresh) aggregate `configsRefreshed/Failed`, `sessionsRefreshed/Failed`, `sessionsSkipped`, `warnings`, and `errors` across shards so a primary success cannot hide sibling partial failures.
  - Security-relevant and settings fan-out (`permissions`, `directories`, `projectHooksApprove`, settings `workspaceReload` excluding `generatedUiOnly`, MCP `manage`, and runtime MCP `remove`) is **fail-closed**: if any sibling rejects or times out, the bridge terminates that unacknowledged shard (`retireUnacknowledged`) so its sessions cannot keep using stale permissions/settings/tools, and returns `WorkspaceChangePartiallyAppliedError`. Ordinary reload fan-out remains best-effort.
  - `reloadWorkspaceMcp` fans out `workspaceMcpReload` to every sibling live shard.
  - `manageMcpServer` (`approve` / `enable` / `disable` / `authenticate` / `clear-auth`) fans out a runtime-only `workspaceChange` (`kind: 'mcpManage'`) to siblings after the primary completes, so siblings reconcile live tool state without re-persisting settings or launching a second OAuth flow. The primary's status refresh and `mcp_server_changed` broadcast are published **before** that fan-out, so a partially-failed fan-out still tells clients what the primary applied. Because OAuth completes asynchronously, the request-time reconcile reaches siblings while the server is still `pending`; when a later status refresh observes it leaving `pending`, the bridge fans the same reconcile out again (best-effort, warnings only) so siblings converge against the shared credentials instead of holding no tools until their next fresh session. The internal runtime-change handler requires a trusted daemon parent and reuses the agent's live MCP config enumerator (bootstrap + discovery + active sessions), so it also converges when a shard has no active session. A sibling directory change applies to the shard's own agent config as well as its session configs, and reports the same "a session keeps this directory" warning the primary does.
  - A rejected sibling counts into `sessionsFailed` / `configsFailed` for skills refresh, so the caller's partial-failure gate does not advance applied-state bookkeeping for a shard that never refreshed. Merged results key on the primary's observed value type, so `sessionsRefreshed` merges as an id array for reload and as a numeric counter for skills.
  - A brand-new shard with nothing to replay (no desired runtime MCP config, or all of it disabled) short-circuits before enqueueing, so an unrelated slow MCP mutation cannot head-of-line block its first session.
  - `addRuntimeMcpServer` / `removeRuntimeMcpServer` propagate runtime MCP mutations to live sibling shards when sharding is active. They also maintain a versioned desired configuration per workspace: a later overflow shard replays that configuration before accepting `session/new` or `session/load`; a replay that is skipped, errors, or returns an invalid add response rejects that fresh request (and does not stamp the revision as synced) so the next fresh request retries on a healthy shard; removal clears the desired configuration even when the current primary shard reports `not_present`, and a sibling that refuses removal is terminated, so removed servers cannot reappear on future shards. All runtime-MCP desired-state mutations (`add` / `remove` / `manage`) and shard replays are serialized per workspace, so a slow add cannot land after a concurrent remove returned `not_present` and resurrect a deleted server. Servers disabled via `manageMcpServer('disable')` are tracked in a separate disabled set and never replayed (adding an excluded server would be rejected by the child and poison new-shard admission); `enable` clears the flag and restores replay.
  - `branchSession` records the actual restore-owner shard via an internal `onRestoreChannel` callback so a failed cross-shard restore cleans up partial live state on the shard that ran the restore, not the prior primary.

### 7. Observability (`/daemon/status`)

- `runtime.memory.activeAcpChildren` sums `bridge.liveChannelCount` across all managed workspaces, accurately reflecting multiple shards per workspace.
- `runtime.memory.children` (`rssBytes`, `sampled`, `heap`) aggregates `getChildResourceSnapshot()` across every live shard.
- `limits.maxSessionsPerChild` reports the active per-child shard cap (`number | null`).
- `BridgeDaemonStatusSnapshot` exposes `liveChannelCount` and `limits.maxSessionsPerChild`. `full.acpMounts` keeps its existing per-workspace HTTP ACP mount fields and **adds** an `activeAcpChildren` count per mount (additive: absent on the base build, present here); `runtime.memory.activeAcpChildren` and `runtime.channel` likewise reflect live child shards.

## Risks and Mitigations

- **Extra baseline RSS per shard**: Spawning more ACP children increases fixed V8/runtime overhead (~120–180 MiB per child). Mitigated by `DEFAULT_SERVE_MAX_SESSIONS_PER_CHILD = 8` (41 sessions → 6 shards instead of 41), automatic empty-shard reaping, and hard enforcement via `childHeapPolicy.maxConcurrentChildren`.
- **Concurrent startup burst**: Mitigated by `ShardStartupCoordinator` reservation coalescing.
- **Workspace reload consistency**: Mitigated by explicit fan-out for reload/MCP/permission methods and disk-authoritative reload on newly spawned shards.
- **Rollback**: Pass `--max-sessions-per-child 0` to `qwen serve` (or omit `maxSessionsPerChild` in `BridgeOptions`) to immediately revert to single-channel behavior with zero data migration.

## Validation Plan

1. **Unit tests (`packages/acp-bridge`, `packages/cli`)**:
   - `channel-sharding.test.ts`: parameter validation, least-loaded selection, quarantine/retiring/RSS-high-water overflow, fallback reuse under capacity cap, startup reservation coalescing.
   - `bridge-sharding.test.ts`: spawning past `maxSessionsPerChild` creates shard 2; strict per-session routing across shards; shard 1 quarantine/stall isolation lets shard 2 serve new create/load immediately; same-`sessionId` abandoned restore fence still blocks duplicate load; workspace reload / MCP / permissions / directories / hooks fan-out to all live shards with aggregated results; fail-closed termination of unacknowledged security mutations; runtime MCP replay before fresh work and fail-closed on skipped/error/invalid responses; runtime MCP removal no-replay and sibling termination; cross-shard branch restore cleanup on the actual owner; `spawn → preheat` coalescing; empty overflow shard auto-reaping on idle; `childHeapPolicy` cap compliance + graceful fallback; `/daemon/status` multi-shard reporting.
   - `workspace-runtime-change.test.ts`: trusted-parent gate, bootstrap live-MCP enumeration with zero active sessions, single-directory mutation preserving initial roots and other-scope directories, and MCP runtime-only reconcile for approve/enable/disable/clear-auth/authenticate.
   - `cli/serve` tests: `--max-sessions-per-child` parsing, validation, default `8` wiring, `0` rollback, bootstrap + runtime `/daemon/status` limits parity, and idle overflow shard reclamation.
2. **Real `--acp` child process integration & A/B benchmark**:
   - Isolated harness spawning real `packages/cli/dist/index.js --acp` children comparing single-child (`maxSessionsPerChild: 0`) vs sharded (`maxSessionsPerChild: 2` / `8`) under concurrent session creation/load and simulated shard-1 stall/quarantine.
3. **Gates**: `npm run build && npm run typecheck`, vitest suites, eslint/prettier, and `scripts/tests/ts-file-size-ratchet.test.js`.
