# Managed Agent `/acp` P2-a Alignment: Core `_qwen/*` Session Extensions & Capability Advertisement

[English](2026-12-08-managed-agent-acp-p2-session-extensions.md) | [简体中文](2026-12-08-managed-agent-acp-p2-session-extensions.zh-CN.md)

**Status**: Implemented (verified locally on H2, Checkstyle, SpotBugs, OpenAPI contract checks, and TypeScript SDK unit tests; MySQL 8.4 pending CI)
**Date**: 2026-12-08
**Tracking Issue**: [#19386](https://github.com/QwenLM/qwen-code/issues/19386)
**Builds On**: P0 ([#19391](https://github.com/QwenLM/qwen-code/pull/19391)), P1 ([#19396](https://github.com/QwenLM/qwen-code/pull/19396)), P1 Follow-up / SDK Interop ([#19480](https://github.com/QwenLM/qwen-code/pull/19480))

## Problem Statement

After P0, P1, and #19480, Managed Agent Server's `/acp` endpoint supports the standard ACP v1 lifecycle, multimodal prompts, permissions and structured user questions, usage telemetry, SQL-backed pre-attach buffering, and multiplexed WebSocket transport. However, it still implements **0** of Daemon's `_qwen/*` vendor extension methods and does not advertise `_meta.qwen.methods` in `initialize`.

Meanwhile, `DaemonClient` in `@qwen-code/sdk` routes higher-level session operations (`health`, `heartbeat`, `detach`, `updateSessionMetadata`, bulk `archive`/`unarchive`/`delete`, `sessionContext`, `sessionContextUsage`, `listSessionArtifacts`, `sessionTasks`, `sessionTaskCancel`) through `acpRouteTable.ts` onto control-stream `_qwen/*` JSON-RPC methods, and Managed Agent Server already implements the backing durable services for these operations (`ManagedAgentService`, `SessionLifecycleService`, `ManagedSessionDiagnosticsService`, `ManagedArtifactService`, `ManagedTaskService`, `ManagedTaskCancelService`).

## Goals

1. Advertise implemented `_qwen/*` methods in `initialize` under `agentCapabilities._meta.qwen.methods` using a single authoritative constant shared with dispatch.
2. Bridge **12 synchronous, SQL-backed session & health `_qwen/*` methods** onto `/acp` control-stream delivery (over both HTTP/SSE and WebSocket) without duplicating business logic or weakening Managed Agent authorization, tenant isolation, or durability invariants.
3. Preserve full multi-replica stateless durability via `ma_acp_control_request` and deterministic per-request idempotency keys.
4. Keep wire shapes compatible with Daemon `/acp` and TypeScript SDK `DaemonClient` (`AcpHttpTransport` and `AcpWsTransport`).

## Scope Boundaries

### In Scope (P2-a)

All 12 methods below route replies on the **control (connection) stream**, matching Daemon's `CONN_ROUTED_METHODS` and `AcpHttpTransport`'s `SESSION_STREAM_REPLY_METHODS` split:

| Method                          | Header Policy (`Acp-Session-Id`) | Backing MA Service                                                                          | Result Shape                                                                                                        |
| ------------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `_qwen/health`                  | Forbidden                        | Connection auth gate                                                                        | `{ "status": "ok" }`                                                                                                |
| `_qwen/session/heartbeat`       | Optional (cross-checked)         | `ManagedAcpStore.requireOpenBinding` + `ManagedAgentService.requireReadableSession`         | `{ "sessionId", "lastSeenAt" }`                                                                                     |
| `_qwen/session/detach`          | Optional (cross-checked)         | `ManagedAcpStore.closeSessionBinding` (leaves underlying Session intact)                    | `{ "ok": true }`                                                                                                    |
| `_qwen/session/update_metadata` | Optional (cross-checked)         | `ManagedAgentService.renameSession` (or `getPublicSessionMetadata` when no-op)              | `{ "displayName"? }`                                                                                                |
| `_qwen/sessions/archive`        | Forbidden                        | `SessionLifecycleService.admitPublic(..., ARCHIVE)`                                         | `{ "archived", "alreadyArchived", "resolvedConflicts", "notFound", "errors" }`                                      |
| `_qwen/sessions/unarchive`      | Forbidden                        | `ManagedAgentService.unarchiveSession`                                                      | `{ "unarchived", "alreadyActive", "resolvedConflicts", "notFound", "errors" }`                                      |
| `_qwen/sessions/delete`         | Forbidden                        | `SessionLifecycleService.admitPublic(..., DELETE)`                                          | `{ "removed", "notFound", "errors" }`                                                                               |
| `_qwen/session/context`         | Optional (cross-checked)         | `ManagedAgentService.getPublicSessionMetadata` + `loadConfigOptions`                        | `DaemonSessionContextStatus` (`v: 1`, `sessionId`, `workspaceCwd`, `state`)                                         |
| `_qwen/session/context_usage`   | Optional (cross-checked)         | `ManagedAgentService.getPublicSessionMetadata` + `ManagedSessionDiagnosticsService.context` | `DaemonSessionContextUsageStatus` (`v: 1`, `sessionId`, `workspaceCwd`, `workspaceRoot?`, `usage`, `formattedText`) |
| `_qwen/session/artifacts`       | Optional (cross-checked)         | `ManagedAgentService.getPublicSessionMetadata` + `ManagedArtifactService.page`              | `DaemonSessionArtifactsEnvelope` (`v: 1`, `sessionId`, `artifacts`, `generatedAt`, `limits`)                        |
| `_qwen/session/tasks`           | Optional (cross-checked)         | `ManagedTaskService.listPublicTasks` + `ManagedAgentService.getPublicSessionMetadata`       | `DaemonSessionTasksStatus` (`v: 1`, `sessionId`, `now`, `tasks`)                                                    |
| `_qwen/session/tasks/cancel`    | Optional (cross-checked)         | `ManagedTaskCancelService.cancelPublic`                                                     | `{ "cancelled": boolean }`                                                                                          |

### Explicitly Deferred to P2-b

- **`_qwen/session/btw` and `_qwen/session/recap`**: `ManagedSideQueryService.create` executes asynchronously on the Hosted Harness with a 300 s deadline. Because `ma_acp_control_request` currently enforces strict FIFO `id`-ordered delivery with `ADMITTING_STALE_MILLIS = 15s` and a 1-pending control gate, placing long-running LLM side-queries directly on `ma_acp_control_request` would head-of-line block all subsequent control RPCs on the connection. These methods require a dedicated non-blocking async completion mechanism in P2-b.
- **`_qwen/session/artifacts/add` and `_qwen/session/artifacts/remove`**: Managed Agent artifacts are durable tool-execution outputs and are read-only; mutating endpoints are deliberately omitted rather than faked.
- **Workspace/file/MCP/memory/agent-definition `_qwen/workspace/*`, `_qwen/file/*`, and Client-MCP WebSocket multiplexing**: Tracked for P2-b to keep PR scope cohesive and reviewable.

## Proposed Design & Key Decisions

### 1. `initialize` Capability Advertisement

`ManagedAcpFrames.initializeResult()` adds `_meta.qwen.methods` under `agentCapabilities`, populated from the single authoritative sorted list `ManagedAcpFrames.QWEN_VENDOR_METHODS`:

```json
{
  "protocolVersion": 1,
  "agentCapabilities": {
    "loadSession": true,
    "configOptions": true,
    "promptCapabilities": { "image": true, "embeddedContext": true },
    "sessionCapabilities": { "list": {}, "resume": {} },
    "_meta": {
      "qwen": {
        "methods": [
          "_qwen/health",
          "_qwen/session/artifacts",
          "_qwen/session/context",
          "_qwen/session/context_usage",
          "_qwen/session/detach",
          "_qwen/session/heartbeat",
          "_qwen/session/tasks",
          "_qwen/session/tasks/cancel",
          "_qwen/session/update_metadata",
          "_qwen/sessions/archive",
          "_qwen/sessions/delete",
          "_qwen/sessions/unarchive"
        ]
      }
    }
  }
}
```

We intentionally do **not** put `connectionId` inside `initializeResult()` so WebSocket connections never disclose their private server-side connection identifier; HTTP `POST /acp` `initialize` already returns `Acp-Connection-Id` in the response header.

### 2. Shared Control-Request Helper & Stream Routing

- `ManagedAcpController` adds a `runControlRequest(Connection, String rpcIdJson, String method, String sessionId, ControlRequestAction)` helper (mirroring `runSessionRequest`) that reserves a `CONTROL`-scoped row in `ma_acp_control_request`, passes the `ControlReservation` to the synchronous action, records `COMPLETED` (logging a warning if the row was already fenced) or `FAILED` with safe error details, and calls `signalControl(connection.hash())`.
- Pending request staleness in `serveControlStream` and `deliverSessionRequests` is measured against `gmt_modified` rather than `gmt_create`. `ManagedAcpStore.touchControlRequest(long id)` updates `gmt_modified` while `state = 'PENDING'` and returns `false` once another node has transitioned the row; long-running bulk handlers call it before each item so healthy multi-item batches do not trip the 15 s timeout and fenced batches halt immediately before mutating remaining Sessions.
- Connection-level methods (`_qwen/health`, `_qwen/sessions/*`) reject a supplied `Acp-Session-Id` header with `400 acp_invalid_params`.
- Session-targeted `_qwen/session/*` methods accept `params.sessionId` (with optional matching `Acp-Session-Id` header, or `Acp-Session-Id` fallback; IDs longer than 64 characters are rejected synchronously with `400 acp_invalid_params`) and still deliver replies on the control stream.
- `_qwen/session/detach` calls `store.closeSessionBinding(connection.hash(), targetSessionId)` without invoking `SessionLifecycleService`, and `deliverControlReply` invokes `sink.onSessionClosed(row.sessionId())` so WebSocket connections stop the detached session pump cleanly. On the SDK side, `acpRouteTable.ts` sets `responseStatus: 204` on `POST /session/:id/detach` and both `AcpHttpTransport` and `AcpWsTransport` synthesize an empty HTTP `204` (`synthesizeResponse(204, null)`) on success so `DaemonClient.detachSession()` resolves cleanly instead of throwing on HTTP `200`.

### 3. Wire Compatibility Details

- **`_qwen/session/update_metadata`**: Daemon `dispatch.ts` expects `{ sessionId, metadata: { displayName } }`, whereas SDK `acpRouteTable.ts` currently forwards flat `{ sessionId, displayName }`. Managed Agent `/acp` accepts both shapes (rejecting non-object `metadata`, conflicting values when both are given, or unsupported `pr` metadata with `400 acp_invalid_params`). When `displayName` is present, it delegates to `sessions.renameSession(...)` (atomic SQL update, `OPERATOR` + submitter/creator authorization, `session.updated` event projection into `session_info_update`, idempotent under `reservation.requestKey()`). When `displayName` is omitted, it verifies read access and returns the current `{ displayName }` (or `{}`).
- **`_qwen/sessions/{archive,unarchive,delete}`**: Validates `sessionIds` as an array of 1..100 non-blank strings of at most 64 characters each (deduplicated in input order), validates optional boolean flags `resolveConflicts` and `requireIdle`, renews `gmt_modified` via `store.touchControlRequest(reservation.id())` before each item (halting immediately if fenced), and derives a deterministic per-item UUID idempotency key from `(reservation.requestKey(), sessionId)`.
  - `archive`: unreadable/deleted sessions → `notFound`; already `archived` → `alreadyArchived`; active turn (`current.activeTurn() != null`) when `requireIdle == true` → `errors`; otherwise calls `lifecycle.admitPublic(..., ARCHIVE)` and closes any matching ACP binding on the current connection. Note that Managed Agent requires a Session to be `CLOSED` before archiving; an `ACTIVE` Session fails cleanly into `errors` with MA's `session_state_conflict` message rather than silently force-closing active execution.
  - `unarchive`: unreadable/deleted → `notFound`; `active` or `closed` → `alreadyActive`; otherwise calls `sessions.unarchiveSession(...)`.
  - `delete`: unreadable/deleted → `notFound`; active turn (`current.activeTurn() != null`) when `requireIdle == true` → `errors`; otherwise calls `lifecycle.admitPublic(..., DELETE)` and closes any matching ACP binding on the current connection.
- **`_qwen/session/context`**: Calls `sessions.getPublicSessionMetadata` and reuses `loadConfigOptions` + `ManagedAcpFrames.attachSessionState` to populate `state: { configOptions, models, modes }` plus virtual `workspaceCwd`.
- **`_qwen/session/context_usage`**: Calls `sessions.getPublicSessionMetadata` and `diagnostics.context`, mapping `ManagedModelDiagnostics` categories (`systemPrompt`, `builtinTools`, `mcpTools`, `instructionFiles`, `memoryFiles`, `skills`, `startupContext`, `messages`), `cachedTokens`, `thresholds.auto` (`autocompactBuffer`), `freeSpace`, and `unattributed` into `DaemonSessionContextUsageStatus`. The five per-item detail arrays (`builtinTools`, `mcpTools`, `instructionFiles`, `memoryFiles`, `skills`) are populated only when `detail == true` (otherwise returned empty with `showDetails: false`). When context diagnostics are `not_recorded` or `unsupported`, returns a valid zeroed envelope with `isEstimated: true` and an explanatory `formattedText`.
- **`_qwen/session/artifacts`**: Calls `sessions.getPublicSessionMetadata` followed by `artifacts.page(tenant, sessionId, null, 100)`. If the session is readable and not deleting, a `404 artifact_not_found` caused by disabled/unsupported artifact storage on the deployment maps to an empty `DaemonSessionArtifactsEnvelope` (`artifacts: []`). Stored tool-result artifacts map to `DaemonSessionArtifact` (`kind: "other"`, `storage: "managed"`, `source: "tool"`, `status: "available"|"missing"`, `retention: "restorable"`, `clientRetained: false`, `managedId: id`, ISO-8601 `createdAt`/`updatedAt`).
- **`_qwen/session/tasks` & `_qwen/session/tasks/cancel`**:
  - `tasks`: calls `tasks.listPublicTasks(tenantId, actorId, sessionId, null, 100)` and projects MA task kinds (`child_agent` → `agent`, `background_shell` → `shell`, `monitor` → `monitor`) and lifecycle states into `DaemonSessionTasksStatus`: for `agent`, `waiting` maps to `paused`, `recovery_blocked` maps to `paused` with `resumeBlockedReason: "recovery_blocked"` and `error: "recovery_blocked"`, and `degraded` maps to `running` with `error: "degraded"`; for `shell`/`monitor`, `degraded` and `recovery_blocked` map to `running` with `error` set to the raw MA state; `pending|running` map to `running`, and terminal states map 1:1 (`completed`, `failed`, `cancelled`).
  - `tasks/cancel`: validates `taskId`, optional `kind` (`agent|shell|monitor|workflow|cron`), and optional `source` (`cron|wakeup`, valid only when `kind == "cron"`). `kind == "cron"` verifies readable access and returns `{ "cancelled": false }`. Otherwise delegates to `taskCancels.cancelPublic(...)`: admission returns `{ "cancelled": true }`; `409 task_action_unavailable` (already terminal) returns `{ "cancelled": false }`; `403`/`404`/other `409` propagate as JSON-RPC errors with `data.{code, httpStatus}`.

### 4. SQL Schema & OpenAPI Contract

- Per `packages/managed-agent-server/AGENTS.md`, `V1__managed_schema.sql` is edited in place (no V2 migration): widen `ma_acp_control_request.method` from `VARCHAR(32)` to `VARCHAR(64)` and extend `ck_ma_acp_control_request_method` to allow all 12 P2-a `_qwen/*` methods alongside the 11 existing methods.
- Update `/acp` `post` description in `managed-agent-public-api.openapi.json` to document `_meta.qwen.methods` and the 12 `_qwen/*` control-stream extensions, and bump `info.version` from `1.138.0` to `1.139.0`.

## Constraints & Risks

- **Authorization Parity**: Every `_qwen/*` method delegates to the existing Managed Agent service boundary (`requireReadableSession`, `renameSession`, `admitPublic`, `unarchiveSession`, `diagnostics.context`, `artifacts.page`, `listPublicTasks`, `cancelPublic`), preserving tenant isolation, actor grants, and 404 invisibility for unauthorized Sessions.
- **Database Constraint Parity**: H2 (in MySQL compatibility mode) and real MySQL 8.4 both enforce `ck_ma_acp_control_request_method`. Exact string lengths in `CASE method WHEN ... THEN <len> ... END = CHAR_LENGTH(method)` must match byte/char lengths identically.
- **No Unintended Side Effects on `detach`**: `_qwen/session/detach` must never invoke `SessionLifecycleService.admitPublic(..., CLOSE)`.

## Validation Plan & Acceptance Criteria

1. **Unit & Contract Tests**:
   - `ManagedAcpStoreTest`: verify control-request reservation, completion, and `touchControlRequest` `gmt_modified` renewal / post-settlement fencing for `_qwen/*` methods (including >25-char names such as `_qwen/session/update_metadata`).
   - `ManagedAgentApiContractTest` & `SurfaceRegistryGateTest`: verify updated OpenAPI contract (`1.139.0`) and route bijection.
   - `node scripts/check-contract-version.js`: verify contract version uniqueness against `main`.
   - TypeScript SDK unit tests (`acpRouteTable.test.ts`, `AcpHttpTransport.test.ts`, `AcpWsTransport.test.ts`): verify `POST /session/:id/detach` synthesizes HTTP `204` with empty body so `DaemonClient.detachSession()` resolves over both HTTP and WebSocket ACP transports.
2. **H2 Integration Tests (`ManagedAgentAcpIntegrationTest`)**:
   - `initialize` advertises `agentCapabilities._meta.qwen.methods` matching the 12 implemented methods (both HTTP and WebSocket) without leaking WS `connectionId`.
   - `_qwen/health`, `_qwen/session/heartbeat` (bound vs unbound vs revoked), `_qwen/session/detach` (binding closed, underlying session NOT closed, WS pump stops).
   - `_qwen/session/update_metadata` (both nested `metadata.displayName` and flat `displayName`, conflict rejection, unsupported `pr` rejection, no-op read).
   - `_qwen/sessions/archive`, `_qwen/sessions/unarchive`, `_qwen/sessions/delete` (mixed batch: success, `alreadyArchived`/`alreadyActive`, `notFound`, `errors`, `requireIdle` rejection without redundant turn query, distinct per-item idempotency keys, validation for empty/>100/>64-char `sessionIds`, ACP binding cleanup on archive/delete, per-item freshness renewal beyond the stale window, and halt-on-fence when settled mid-batch).
   - `_qwen/session/context` & `_qwen/session/context_usage` (recorded breakdown + `detail: true` vs `detail: false` detail-array gating and `not_recorded` fallback with `isEstimated: true`).
   - `_qwen/session/artifacts` (mapped artifacts + disabled/unsupported empty fallback).
   - `_qwen/session/tasks` & `_qwen/session/tasks/cancel` (agent/shell/monitor projection including `waiting`/`recovery_blocked`/`degraded` states, cancel admitted `true`, `task_action_unavailable` → `false`, `cron` → `false` and `404` when revoked, `403`/`404` error propagation).
   - WebSocket multiplexed dispatch for `_qwen/*` methods.
3. **Code Quality**:
   - Maven `checkstyle:check` and `spotbugs:check` pass cleanly across all modules.
4. **MySQL Evidence**:
   - `V1__managed_schema.sql` schema edit verified via `ManagedAcpStoreMySqlIT` (locally if MySQL 8.4 is available within budget, and via CI `mysql-integration` gate).
