# Managed Agent `/acp` P2-c Alignment: Browser WebSocket Ticket Auth, `local-files` Client-MCP Multiplexing, and Session `_qwen/notify`

[English](2026-12-13-managed-agent-acp-p2c-ws-ticket-mcp-notify.md) | [简体中文](2026-12-13-managed-agent-acp-p2c-ws-ticket-mcp-notify.zh-CN.md)

**Status**: Implemented (verified locally on H2, disposable MySQL 8.4.13, Checkstyle, SpotBugs, WebShell codegen/typecheck, and OpenAPI contract checks; full CI gates pending)
**Date**: 2026-12-13
**Tracking Issue**: [#19386](https://github.com/QwenLM/qwen-code/issues/19386)
**Builds On**: P0 ([#19391](https://github.com/QwenLM/qwen-code/pull/19391)), P1 ([#19396](https://github.com/QwenLM/qwen-code/pull/19396)), P1 Follow-up / SDK Interop ([#19480](https://github.com/QwenLM/qwen-code/pull/19480)), P2-a ([#19543](https://github.com/QwenLM/qwen-code/pull/19543)), P2-b ([#20208](https://github.com/QwenLM/qwen-code/pull/20208))

## Problem Statement

After P2-b (#20208), Managed Agent Server's `/acp` endpoint supports non-blocking asynchronous control-stream completion and 17 `_qwen/*` vendor methods across both HTTP/SSE and WebSocket. Three concrete server-side protocol gaps remain where Managed Agent Server already owns the backing services, alongside several broader Daemon capabilities that require explicit architectural evaluation:

1. **Browsers cannot directly open `/acp` WebSocket connections**: `/acp` is protected by `SignatureAuthFilter` (in `SIGNED` mode) and `TenantContextFilter` (`X-Qwen-Tenant-Id` + authenticated actor principal), and `ManagedAcpWebSocketHandler` does not implement `SubProtocolCapable`. Because browser `WebSocket` APIs cannot set custom authentication headers, browser clients cannot upgrade to `ws(s)://.../acp` directly — even though Managed Agent Server already implements a SQL-backed single-use bearer-subprotocol ticket pattern for Managed Web Terminal (`TerminalTicketStore` / `TerminalTicketController` / `TerminalRelayHandler`).
2. **Client-files MCP is not multiplexed over `/acp` WebSocket**: Daemon multiplexes `local-files` Client-MCP (`mcp_register` / `mcp_registered` / `mcp_unregister` / `mcp_unregistered` / `mcp_message` / `mcp_error`) over the `/acp` WebSocket, whereas Managed Agent Server only exposes client-files through the proprietary `/api/agent/web-shell/v1/client-files/*` HTTP+SSE relay — even though `ClientFilesRelayService`, `ma_client_files_*`, and `HostedClientFilesSession` already back the exact `local-files` session relay.
3. **Session-scoped `_qwen/notify` signals are silently dropped**: Managed Agent `/acp` session streams currently drop resolved/cancelled/expired `action.updated` events, silently close on `stream.reconciled` and `ReplayCursorExpired` without signaling `state_resync_required`, drop `session.closed` / `session.archived` / `session.deleted` lifecycle transitions, and close without `stream_error` on transient stream failures.

## Goals

1. Enable **browser-safe single-use ticket authentication** on `GET /acp` WebSocket upgrades (`POST /api/agent/web-shell/v1/acp/ticket` + `Sec-WebSocket-Protocol: qwen-ws, qwen-bearer.<ticket>`), while keeping existing header-authenticated `/acp` HTTP/SSE and WebSocket paths completely intact.
2. Bridge **session-scoped `local-files` Client-MCP multiplexing** onto `ManagedAcpWebSocketHandler` using the existing `ClientFilesRelayService`, matching Daemon's wire frames and deadlock-free off-queue discovery dispatch, and conditionally advertising `agentCapabilities._meta.qwen.clientMcpOverWs: true` when enabled.
3. Emit **session-scoped `_qwen/notify` notifications** (`permission_resolved`, `session_closed`, `state_resync_required`, `stream_error`) on `/acp` session streams (HTTP SSE and WebSocket) while preserving monotonic `Last-Event-ID` resume invariants.
4. Record clear, code-verified architectural evaluation and deferral decisions for the remaining P2-c items (`session/fork`, `available_commands_update`, `_qwen/workspace/*`, multi-server Client-MCP, and WebShell/SDK TypeScript follow-up).

## Scope Boundaries

### In Scope (P2-c Server)

| Capability                              | Surface / Wire Protocol                                                                                                                           | Backing MA Service / Pattern                                                                     | Advertisement / Gate                                                                                     |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| Browser `/acp` WS ticket auth           | `POST /api/agent/web-shell/v1/acp/ticket` + `GET /acp` WS upgrade with `Sec-WebSocket-Protocol: qwen-ws, qwen-bearer.<ticket>`                    | New `AcpTicketStore` (`ma_acp_ticket`), mirroring `TerminalTicketStore` + `TerminalRelayHandler` | Always mounted (`RuleClass.ACP_ACTOR`)                                                                   |
| `local-files` Client-MCP over `/acp` WS | Non-JSON-RPC WS frames: `mcp_register`, `mcp_unregister`, `mcp_message` → `mcp_registered`, `mcp_unregistered`, `mcp_message`, `mcp_error`        | Existing `ClientFilesRelayService` (`server = "local-files"`, session-scoped)                    | `agentCapabilities._meta.qwen.clientMcpOverWs: true` when `qwen.managed-agent.client-files.enabled=true` |
| Session-scoped `_qwen/notify`           | JSON-RPC notification `_qwen/notify` (`permission_resolved`, `session_closed`, `state_resync_required`, `stream_error`) on `/acp` session streams | Existing `ma_public_event` + `SessionEventHub` + `serveSessionStream`                            | Always active on session streams                                                                         |

### Out of Scope & Formal Evaluation Decisions

1. **WebShell `ManagedAcpConversation` / `ManagedAcpClient`, `managed-local-web.ts` WS proxy, and TypeScript SDK (`AcpWsTransport`, `AcpEventDenormalizer`) alignment**: Split into a dedicated TypeScript follow-up PR (`P2-c-web`) so Java server verification and TypeScript client/UI verification remain cleanly decoupled.
2. **`session/fork`**: **Deferred to a dedicated backend + Hosted Harness epic.** Managed Agent Server has no conversation-branching or journal-pack cloning primitive (`ma_session.parent_session_id` is exclusively subagent delegation and `ma_session_worktree` is git worktree management), and `packages/acp-bridge` explicitly rejects managed-engine sessions with `ManagedSessionBranchUnsupportedError`.
3. **`available_commands_update`**: **Deferred until Hosted Harness + MA public projections expose a slash-command registry.** Neither Hosted Harness nor `ma_*` tables currently track slash commands or emit committed public events on command/skill catalog changes (`ManagedSkillCatalogService` exposes session skills only, not CLI slash commands).
4. **`_qwen/workspace/*` (42 Daemon methods)**: **Deferred due to fundamental scoping mismatch.** Daemon binds `/acp` to a single local CLI workspace mount with workspace-scoped MCP/skills/permissions/agents, folder trust, voice settings, OAuth device flows, session groups, and async auto-memory lanes (`remember`/`forget`/`dream`). Managed Agent `/acp` is multi-workspace with session-scoped MCP/skills/permissions, tenant-scoped agent definitions, and workspace RBAC (`ma_workspace_access`), and has no voice, device-flow, session-group, or auto-memory-lane services.
5. **Generic multi-server / workspace-wide Client-MCP** (non-`local-files` servers or omitted `sessionId`): **Deferred.** `ma_client_files_binding` enforces `UNIQUE(tenant_id, session_id)`, `ClientFilesRelayService` hardcodes `SERVER_ID = "local-files"`, and `HostedClientFilesSession` maintains a single MCP client per session with no workspace-wide fan-out. Requests for other server names or omitted `sessionId` receive explicit `mcp_error` refusals (`invalid_server_name` / `invalid_session_id`).

## Proposed Solution & Design Decisions

### 1. Browser Single-Use Ticket Auth for `/acp` WebSocket

Mirrors Managed Web Terminal's SQL-backed single-use ticket architecture (`TerminalTicketStore` + `TerminalRelayHandshakeInterceptor` + `TerminalRelayHandler`):

- **Schema (`ma_acp_ticket` in `V1__managed_schema.sql`)**:
  - Columns: `ticket_hash CHAR(64) NOT NULL` (unique SHA-256 hex), `tenant_id VARCHAR(36) NOT NULL`, `actor_id VARCHAR(256) NOT NULL` (matches `ma_acp_connection.actor_id`), `expires_at BIGINT UNSIGNED NOT NULL`, `gmt_create BIGINT UNSIGNED NOT NULL`, surrogate `id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY`, and expiry index `idx_ma_acp_ticket_expiry (expires_at)`.
  - Plaintext tickets are never persisted; expiry uses the database clock (`ManagedSchemaTime.SQL_NOW`).
- **Ticket Store (`AcpTicketStore`)**:
  - 30-second TTL, 32 random bytes base64url without padding, stored only by SHA-256 hash.
  - Bounded live-ticket budgets (`MAX_LIVE_TICKETS = 1024`, `MAX_LIVE_TICKETS_PER_TENANT = 256`) returning `503 acp_ticket_capacity` when exhausted, sweeping expired rows before insertion.
  - Single-use atomic consumption (`SELECT` immutable admission, then `DELETE FROM ma_acp_ticket WHERE ticket_hash = ? AND expires_at > NOW`; succeeds only when deleted row count equals `1`).
- **Ticket Mint Endpoint (`AcpTicketController`)**:
  - `POST /api/agent/web-shell/v1/acp/ticket` on the authenticated WebShell surface (`RuleClass.ACP_ACTOR`, `Capability.MANAGED_ACP`).
  - Requires an authenticated actor (`tenant.requireActorId()` → `401 actor_required` without one), issues a ticket bound to `(tenantId, actorId)`, and returns `200` with `Cache-Control: no-store, private` and `{ ticket, expiresInSeconds }`.
- **Fail-Closed Upgrade Filter Exemption (`PublicSurface.acpTicketUpgrade`)**:
  - `SignatureAuthFilter` and `TenantContextFilter` exempt `GET /acp` **only** when all of the following hold:
    1. HTTP method is `GET` and normalized path is `/acp`.
    2. `Sec-WebSocket-Key` header is non-blank.
    3. `Upgrade` header equals `websocket` (case-insensitive).
    4. `Connection` header contains the `upgrade` token (case-insensitive).
    5. `Sec-WebSocket-Protocol` contains at least one token starting with `qwen-bearer.`.
  - Plain `GET /acp` SSE streams (`!Sec-WebSocket-Key`), `POST /acp`, `DELETE /acp`, and non-ticket WS upgrades continue through `SignatureAuthFilter` and `TenantContextFilter` unchanged.
- **Handshake & Subprotocol Negotiation (`ManagedAcpWebSocketHandler`)**:
  - `ManagedAcpWebSocketHandler` implements `SubProtocolCapable` returning `List.of("qwen-ws")`. Browser upgrades offering `Sec-WebSocket-Protocol: qwen-ws, qwen-bearer.<ticket>` receive `Sec-WebSocket-Protocol: qwen-ws` and never echo the secret ticket; header-authenticated clients omitting `Sec-WebSocket-Protocol` continue negotiating with no subprotocol header.
  - When `PublicSurface.acpTicketUpgrade(http)` is true, `AcpHandshakeInterceptor` **only** authenticates by consuming a single valid `qwen-bearer.<ticket>` token (rejecting missing, blank, overlong, duplicate, expired, or already-used tickets with `401 Unauthorized` and never falling back to HTTP headers).
  - Resolved `TenantContext` is stored on the HTTP request under `TENANT_ATTRIBUTE` so `afterHandshake` always releases the pre-init socket slot on upgrade failure for both header-authenticated and ticket-authenticated connections.

### 2. `local-files` Client-MCP Multiplexing over `/acp` WebSocket

Implemented via a focused collaborator `ManagedAcpClientFilesBridge` invoked from `ManagedAcpWebSocketHandler`:

- **Capability advertisement**: `ManagedAcpFrames.initializeResult(shellEnabled, clientMcpOverWs)` sets `agentCapabilities._meta.qwen.clientMcpOverWs = true` when `qwen.managed-agent.client-files.enabled=true` (omitted when disabled so existing `initialize` payloads stay unchanged).
- **Frame interception**: After size check and JSON parsing, before JSON-RPC `validFrame` validation, `ManagedAcpWebSocketHandler` intercepts object frames without a `"jsonrpc"` field whose `"type"` is `"mcp_register"`, `"mcp_unregister"`, or `"mcp_message"`:
  - Before `initialize`: responds with `{ "type": "mcp_error", "code": "not_initialized", ... }` without closing the socket.
  - When `client-files.enabled=false`: `mcp_register` / `mcp_unregister` respond with `{ "type": "mcp_error", "code": "not_wired", ... }`; `mcp_message` is ignored.
- **Session-scoped `local-files` validation & concurrency bounds**:
  - `mcp_register` requires `server = "local-files"` (`invalid_server_name` otherwise) and non-blank `sessionId` ≤ 128 chars (`invalid_session_id` otherwise), rejects duplicate active/in-flight registration on the same socket with `already_registered`, and caps concurrent off-queue register/unregister dispatches at `8` (`too_many_inflight`).
  - `mcp_register` and `mcp_unregister` run off the WebSocket reader thread on `managedAgentExecutor` while `mcp_message` runs inline on the reader thread so discovery replies never deadlock behind an in-flight `mcp_register`.
- **Deadlock-free discovery + steady-state downlink pump**:
  - `ClientFilesRelayService.register(tenant, actor, sessionId, relayConnId)` persists the `ma_client_files_binding` row before synchronously invoking `harness.clientFilesOperation("register")`, during which the Hosted Harness sends MCP `initialize` and `tools/list` back through `POST /internal/managed-client-files/v1/sessions/{sessionId}/mcp`.
  - Before invoking `register()`, `ManagedAcpClientFilesBridge` generates a unique connection identity (`acp-ws-<uuid>`) and launches a downlink virtual thread that polls `status(tenant, actor, sessionId, relayConnId)` until the new generation is owned and active, then immediately pumps `requests(tenant, actor, sessionId, generation)` as `{ "type": "mcp_message", "id", "server": "local-files", "payload" }` frames over the WebSocket.
  - Inbound `{ "type": "mcp_message", "id", "payload" }` frames are forwarded inline to `clientFiles.respond(...)`, waking `ClientFilesRelayService` waiters immediately.
  - Registration completion checks whether the socket closed or unregistered during the round-trip (rolling back via connection-fenced `unregister` if so); failures roll back only the failing attempt token so a stale error never clobbers a newer registration.
  - Unexpected binding closure/rotation/revocation detected by the downlink pump emits `{ "type": "mcp_error", "server": "local-files", "code": "session_closed", ... }` (matching Daemon) and exits cleanly.
  - `mcp_unregister` is idempotent and always responds `{ "type": "mcp_unregistered", "server" }`; WebSocket teardown disposes any active registration via connection-fenced `unregister`.

### 3. Session-Scoped `_qwen/notify` Notifications

- **Frame builders (`ManagedAcpFrames`)**:
  - `notify(kind, data)`: `{ "jsonrpc": "2.0", "method": "_qwen/notify", "params": { "kind": kind, "data": data } }`.
  - `notifyStreamError(sessionId, error)`: `{ "jsonrpc": "2.0", "method": "_qwen/notify", "params": { "kind": "stream_error", "sessionId": sessionId, "error": error } }`.
- **Sequenced session events (carry deterministic SSE `id: seq * SESSION_STRIDE` for `Last-Event-ID` resume)**:
  - `action.updated` with non-blank `state != "requested"` → cleans up `presentedActions` / `removeAnsweredAction` as before and emits `_qwen/notify` with `kind = "permission_resolved"` and `data = { requestId, sessionId, state }`.
  - `session.closed`, `session.archived`, `session.deleted` → emitted in `handleSessionEvent` as `_qwen/notify` with `kind = "session_closed"` and `data = { sessionId, reason }` (`closed` / `archived` / `deleted`). Because `sessions.publicEvents` has already authorized reading the batch and `session.deleted` revokes subsequent `getPublicSession` reads, the `session.deleted` frame is emitted without re-failing on `requireReadable`, allowing the next loop check to close cleanly.
- **Synthetic terminal/error notifications (SSE `data:` without `id:` line via `FrameSink.sendSynthetic`, never advancing `Last-Event-ID`)**:
  - `stream.reconciled` and `ReplayCursorExpired` → best-effort emit `_qwen/notify` with `kind = "state_resync_required"` and `data = { sessionId, reason }` (`stream_reconciled` / `replay_cursor_expired`) before closing the session stream.
  - Non-revocation `ManagedAgentException` or unexpected `RuntimeException` in `serveSessionStream` → best-effort emit `_qwen/notify` with `kind = "stream_error"` using a client-safe message (5xx failures emit a generic safe message so internal details never leak).

## Acceptance Criteria & Verification Plan

1. **Ticket Auth & Security**:
   - `AcpTicketStoreTest` (H2) + `AcpTicketStoreMySqlIT` (real MySQL 8.4): hash-only storage, 30 s DB-clock TTL, single-use concurrent consumption (only 1 winner across concurrent threads), global and per-tenant capacity `503`.
   - `SignatureAuthFilterTest` & `TenantContextFilterTest`: `GET /acp` WS upgrade with `qwen-bearer.<ticket>` bypasses header filters; `GET /acp` SSE (without `Sec-WebSocket-Key`), `POST /acp`, `DELETE /acp`, and `POST /api/agent/web-shell/v1/acp/ticket` stay strictly authenticated.
   - `ManagedAgentAcpP2cIntegrationTest`: end-to-end mint → ticket WS upgrade (echoes `qwen-ws`, never echoes `qwen-bearer.*`) → `initialize` + RPCs, ticket replay rejected `401`, duplicate/malformed bearer token rejected `401`, header-authenticated WS path unchanged.
2. **Client-MCP over `/acp` WS**:
   - Full round-trip over `/acp` WS with `client-files.enabled=true`: `initialize` advertises `clientMcpOverWs: true`; `mcp_register` triggers concurrent discovery `mcp_message` → client answers inline → `mcp_registered { server: "local-files", toolCount }` → runtime tool call round-trip → `mcp_unregister` → `mcp_unregistered`; WS disconnect tears down registration; invalid server/missing `sessionId`/pre-init/duplicate/`not_wired` when disabled all return expected `mcp_error` codes.
3. **Session `_qwen/notify`**:
   - End-to-end HTTP SSE and WS tests verifying `permission_resolved` (including `Last-Event-ID` resume without duplication), `session_closed` (`closed`/`archived`/`deleted`), `state_resync_required` (id-less SSE frame on `stream.reconciled` and `ReplayCursorExpired`), and `stream_error` (safe message, id-less SSE frame).
4. **Contracts & Gates**:
   - `ManagedSchemaTest`, `ManagedSchemaTimeContractTest`, `ManagedAgentApiContractTest`, `SurfaceRegistryGateTest`, `ManagedSurfaceCaptureTest`, `SurfaceAdmissionAcceptanceTest`, OpenAPI version bump (`1.142.0 -> 1.143.0`), regenerated `packages/web-shell/client/components/managed/generated/managed-agent-api.ts`, Checkstyle, SpotBugs, Prettier, and real MySQL 8.4 integration tests.
