# Bundled MCP Status Accuracy and Pool Observability

[English](mcp-bundled-status-and-pool-observability.md) | [简体中文](mcp-bundled-status-and-pool-observability.zh-CN.md)

Status: Implemented (2026-12-22)

## Problem Statement

Live verification of the bundled `generated-ui` MCP server on `qwen serve` exposed five concrete gaps between runtime behavior and the status / error surfaces:

1. **Misclassified bundled origin**: In `buildWorkspaceMcpStatus`, the bundled `generated-ui` server has no `extensionName`, is not in runtime/top-tier maps, and has no `scope`, so it falls through to the fallback `'user_settings'` origin. Session snapshots (`GET /session/:id/resources`) therefore report `configOrigin: 'user_settings'`, `source: 'user'`, and `removable: true` for a built-in feature controlled by `experimental.generatedUi`.
2. **Missing pooled connections in manager accounting**: `McpClientManager.getMcpClientAccounting()` iterates only `this.clients` and skips `this.pooledConnections`. In pool mode, `GET /session/:id/resources` reports `clientCount: 0` (and manager `subprocessCount: 0`) even while the session holds live pooled MCP transports.
3. **Observability blind spot for lazy bundled servers and pool sharing**:
   - Bundled `generated-ui` uses lazy startup (`registerLazyBundledGeneratedUi`) and intentionally reports `mcpStatus: 'connected'` before spawning a subprocess so existing dashboards do not mark it unhealthy. However, callers have no way to distinguish a dormant static registration (0 subprocesses) from an active backing transport (1 subprocess).
   - `GET /workspace/mcp` builds its server list from bootstrap `Config.getMcpServers()`, which intentionally sets `disableBundledGeneratedUi: true`. As a result, `McpTransportPool.getSnapshot().byName['generated-ui']` is silently dropped even when live sessions share a pooled `generated-ui` subprocess.
   - `packages/sdk-typescript/src/daemon/types.ts` omitted `entryCount` and `entrySummary` on `DaemonWorkspaceMcpServerStatus`, drifting from `packages/acp-bridge/src/status.ts`.
4. **Undocumented ACP shard boundary**: `McpTransportPool` is owned per `QwenAgent` (per ACP child shard), not across all shards of a workspace. Under sharding, a busy workspace can run multiple ACP workers and therefore up to one `generated-ui` subprocess per active shard.
5. **Minor contract hygiene**:
   - `packages/cli/src/acp-integration/acpAgent.ts` referenced a non-existent `--no-mcp-pool` CLI flag in a comment; only `QWEN_SERVE_NO_MCP_POOL=1` exists.
   - `POST /session/:id/mcp-app/tools/call` rejected duplicate calls, unavailable resources, and model-only tools (such as `generated_ui_show`) by throwing plain `Error` instances, surfacing as HTTP `500 Internal error` and polluting daemon 5xx logs.

## Goals

- Classify bundled `generated-ui` accurately (`configOrigin: 'bundled'`, `removable: false`, omitted `source`) across `acp-bridge`, `sdk-typescript`, CLI status projection, and Web Shell.
- Count live `this.pooledConnections` in `McpClientManager.getMcpClientAccounting()` without altering `reservedSlots` or budget enforcement semantics.
- Expose a clean, additive `transportState?: 'live' | 'standby'` field so callers can distinguish live transports from dormant lazy registrations without breaking `mcpStatus: 'connected'`.
- Surface active pooled servers absent from bootstrap config (specifically `generated-ui` while held or draining in `McpTransportPool`) on `GET /workspace/mcp`, carrying `entryCount`, `entrySummary`, and `transportState`.
- Lock wire parity between `ServeWorkspaceMcpServerStatus` and `DaemonWorkspaceMcpServerStatus` at compile time.
- Map `POST /session/:id/mcp-app/tools/call` precondition rejections to 4xx (`409` / `404` / `403`) with explicit `code` values.
- Document the per-ACP-shard pool boundary in `docs/developers/daemon/05-mcp-transport-pool.md`.

## Non-Goals

- Cross-process MCP pooling across multiple ACP shards. Lazy startup plus 5-minute idle reclaim already bounds steady-state subprocess overhead; cross-shard IPC would add complexity disproportionate to the gain.
- Adding `entryCount` / `entrySummary` to `GET /session/:id/resources`. Existing session-isolation tests explicitly pin that session snapshots do not expose workspace-wide pool aggregates.
- Listing dormant (unspawned) bundled `generated-ui` on `GET /workspace/mcp` for idle workspaces, which would break empty-workspace expectations and contradict `disableBundledGeneratedUi: true` on bootstrap configs.

## Proposed Solution

### 1. Wire Contract (`acp-bridge` & `sdk-typescript`)

Additively extend `ServeWorkspaceMcpServerStatus` (`packages/acp-bridge/src/status.ts`) and `DaemonWorkspaceMcpServerStatus` (`packages/sdk-typescript/src/daemon/types.ts`):

- Add `'bundled'` to `configOrigin`.
- Add `ServeMcpTransportState` / `DaemonMcpTransportState = 'live' | 'standby'` and optional `transportState?` on the server status cell.
- Sync `entryCount?` and `entrySummary?` onto `DaemonWorkspaceMcpServerStatus`.
- Pin field parity in `packages/sdk-typescript/src/daemon/types-sync.ts` via a compile-time assertion (`mcpServerStatusWireTypesInSync`).

### 2. Core Accounting and Transport State (`packages/core`)

- **`McpClientManager.getMcpClientAccounting()`** (`packages/core/src/tools/mcp-client-manager.ts`): iterate both `this.pooledConnections` and `this.clients` (deduplicating by server name) when tallying `CONNECTED` entries into `total`, `byTransport`, and `subprocessCount`. Leave `reservedSlots` and `refusedServerNames` untouched so `enforce`-mode budget checks remain unchanged.
- **`McpClientManager.getMcpDirectClientCount()`** (`packages/core/src/tools/mcp-client-manager.ts`): counts connected direct clients in `this.clients` that are not already represented by connected pooled entries, so workspace-level accounting can combine it with the shared pool snapshot without double-counting shared connections.
- **`McpClientManager.getServerTransportState(serverName)`**: return `'live'` when `pooledConnections` or `clients` holds a `CONNECTED` client; `'standby'` when no live client exists for `BUNDLED_GENERATED_UI_SERVER` while `bundledLazyRegistered && !bundledLastSpawnFailed`; `undefined` otherwise.
- **`McpPoolSnapshot.byName[name]`** (`packages/core/src/tools/mcp-transport-pool.ts`): include `transport?: McpTransportKind` aggregated across live (`CONNECTED`) entries — collapsing mixed transport kinds to `'unknown'` so the result is independent of entry insertion order — plus `bundledGeneratedUi?: boolean`, set true only when every entry under that name was acquired with the bundled provenance flag. `McpTransportPool.acquire(..., { bundledGeneratedUi: true })` is passed only by the bundled `generated-ui` manager path; session-injected same-name servers leave the flag unset.

### 3. CLI Status Projection (`packages/cli`)

Extract pure projection helpers into `packages/cli/src/acp-integration/mcp-status-projection.ts` (keeping `acpAgent.ts` net line growth ≤ 0 under the file-size ratchet):

- **`classifyMcpServerOrigin`**: checks `extensionName`, then `config.isBundledGeneratedUiServer?.(name)` (`configOrigin: 'bundled'`, omitted `source`, `removable: false`), then transient/scoped/user/system origins.
- **`resolveMcpTransportState`**: when `rawStatus === CONNECTED`, emits `'live'` for active pool rows or delegates to `manager.getServerTransportState(name)` (defaulting to `'live'` for legacy test mocks without the method); omits `transportState` when not connected.
- **`projectPoolOnlyMcpServers`**: for `scope === 'workspace'` only, projects any `poolByName` entry absent from `config.getMcpServers()` (e.g., active `generated-ui`) with `configOrigin: 'bundled'` **only when `poolRow.bundledGeneratedUi === true`** (session-injected same-name ordinary servers project as `'runtime'`), `removable: false`, `entryCount`, `entrySummary`, and `transportState`.
- **Workspace `clientCount` without a budget controller**: combines the shared pool snapshot `total` with `manager.getMcpDirectClientCount()`, so a pooled entry shared by multiple sessions counts once and returns to `0` after pool drain, while objects owned by the workspace Config manager that bypass the pool stay counted.
- **Bridge detail prefetch**: `cacheWorkspaceMcpDetails` skips `configOrigin === 'bundled'` diagnostic-only rows because they are absent from the workspace Config and detail queries would only cache `MCP server not configured` errors.
- Update the stale `--no-mcp-pool` comment in `acpAgent.ts` to document `QWEN_SERVE_NO_MCP_POOL=1`.

### 4. MCP App Call Error Mapping (`packages/cli`)

- Extract `assertUniqueMcpAppCall` and `resolveMcpAppCallTool` into `packages/cli/src/acp-integration/session/mcp-app-call-guard.ts` (keeping `Session.ts` net line growth ≤ 0).
- Throw `RequestError.invalidParams({ errorKind }, message)` with:
  - `mcp_app_call_duplicate` → HTTP `409`
  - `mcp_app_resource_unavailable` → HTTP `404`
  - `mcp_app_tool_unavailable` → HTTP `403`
- Map all three `errorKind` values in `packages/cli/src/serve/server/error-response.ts` via `recordExpectedBridgeError` instead of `500` + `reportBridgeError`.

### 5. Web Shell Display (`packages/web-shell`)

- `McpManagerPage.tsx`: `isManagedServerVisible` already allows only `extension`, `workspace_settings`, and `user_settings`, so `configOrigin: 'bundled'` is automatically excluded from editable/removable MCP settings management.
- `mcp-status-row-filter.ts` (shared by `useAtMentionSources.ts`, `workspaceOverviewModel.ts`, and `ScheduledTasksDialog.tsx`): a row is a diagnostic pool row when `configOrigin === 'bundled'`, or when `configOrigin === 'runtime'`, display `config` is absent, `entryCount` is present, and `resourceCount` is absent. Enabled configured rows always carry `resourceCount` (including `0`), so configured runtime WebSocket servers whose `tcp` field is omitted from display `config` stay visible.
- `useAtMentionSources.ts`: the `@` MCP resource provider skips disabled rows and diagnostic pool rows so it never exposes an empty expandable resource directory for a server absent from the workspace Config. Configured extension and runtime servers whose display `config` was stripped still stay selectable.
- `workspaceOverviewModel.ts`: `summarizeMcp` excludes diagnostic pool rows from configured/connected/failed/disabled counts, keeping the sidebar summary aligned with the MCP management page for the bundled/runtime pool-only diagnostic classes (pre-existing origin-class differences such as `project_mcp_json`/`system_settings` remain unchanged) and stable while a built-in or session-injected pooled process starts or drains.
- `ScheduledTasksDialog.tsx`: the scheduled-task prompt MCP reference picker uses the same shared filter, so diagnostic rows are not offered as `@mcp:` references there either.
- `McpStatusMessage.tsx`:
  - Render `t('mcp.source.bundled')` for `configOrigin === 'bundled'`.
  - Render `t('mcp.status.standby')` when `mcpStatus === 'connected'` and `transportState === 'standby'`.
  - Hide OAuth actions (`authenticate`, `clear-auth`) for `configOrigin === 'bundled'` while preserving `enable`/`disable` (consistent with `disabledMcpServers` backend support).
- Add `mcp.source.bundled` and `mcp.status.standby` across all five Web Shell locale catalogs (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`).

## Design Decisions and Rationale

- **Two-state `transportState: 'live' | 'standby'` rather than boolean `standby?: true`**: Omitting a boolean for the active case makes a live new daemon indistinguishable from an older daemon that does not emit the field. Emitting `'live'` or `'standby'` on every connected server row gives consumers a strict three-way distinction (`'live'` vs `'standby'` vs legacy `undefined`).
- **Omit `source` for `'bundled'` instead of widening `source`**: `source` is an optional legacy compatibility field typed as `'user' | 'project' | 'extension'`. Omitting it avoids breaking older SDK consumers while preventing `'bundled'` servers from displaying as `'user'`.
- **Pool-only projection on `GET /workspace/mcp` only when entries exist**: Preserves `servers: []` on idle workspaces and keeps session snapshots isolated from workspace-wide pool metrics.

## Constraints and Risks

- **File-size ratchets**: `acpAgent.ts` and `Session.ts` exceed 5,000 lines and must remain net ≤ 0 lines changed; extracting pure helpers satisfies the ratchet cleanly.
- **Older daemons / clients**: All protocol changes are strictly additive. Older clients ignore `transportState` and `'bundled'`; Web Shell falls back gracefully when `transportState` is absent.
- **Sharded workspaces**: `GET /workspace/mcp` reflects the pool of the serving ACP shard. This boundary is explicitly documented in `docs/developers/daemon/05-mcp-transport-pool.md`.

## Validation Plan

1. **Core unit tests**: verify `getMcpClientAccounting()` counts pooled connections in pool mode (including lazy bundled `generated-ui` transitioning `0 → 1 → 0`) without touching `reservedSlots`, and verify `getServerTransportState()` transitions `'standby' → 'live' → 'standby'`.
2. **SDK compile-time sync**: build `core → acp-bridge → sdk-typescript` and verify `types-sync.ts` compiles cleanly.
3. **CLI unit tests**: test `mcp-status-projection.ts`, `acp-agent-runtime-mcp.test.ts`, `acp-agent-session-source.test.ts`, `mcp-app-call-guard.ts`, and `error-response.test.ts` (409/404/403 mapping).
4. **Web Shell unit tests**: test `McpStatusMessage` (`bundled` source label, `standby` status label, OAuth actions hidden, `enable`/`disable` preserved), `McpManagerPage` (`bundled` excluded), and `i18n.test.ts` locale parity.
5. **Live isolated `qwen serve` verification**: start a fresh daemon against the built `packages/cli/dist/index.js`, confirm `GET /session/:id/resources` emits `configOrigin: 'bundled'`, `removable: false`, `transportState: 'standby'`, `clientCount: 0`, and confirm `POST /session/:id/mcp-app/tools/call` for `generated_ui_show` returns HTTP `403` with `code: 'mcp_app_tool_unavailable'`.

## Acceptance Criteria

- `GET /session/:id/resources` reports `configOrigin: 'bundled'`, `removable: false`, omitted `source`, `transportState: 'standby'` (dormant) / `'live'` (spawned), and accurate `clientCount` under pool mode.
- `GET /workspace/mcp` emits `generated-ui` with `entryCount`, `entrySummary`, `configOrigin: 'bundled'`, and `transportState: 'live'` whenever pooled entries exist, and keeps idle workspaces empty.
- `POST /session/:id/mcp-app/tools/call` returns `409` / `404` / `403` for duplicate / missing-resource / non-app-visible tool calls.
- `npm run build`, `npm run typecheck`, `scripts/tests/ts-file-size-ratchet.test.js`, and all targeted unit tests pass.
