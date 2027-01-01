# Managed Agent ACP P1 Alignment with Daemon (Transport, Error Envelopes, `session/permission`, Usage & WebSocket)

[English](2026-12-07-managed-agent-acp-p1-alignment.md) | [简体中文](2026-12-07-managed-agent-acp-p1-alignment.zh-CN.md)

Tracked by: [QwenLM/qwen-code#19386](https://github.com/QwenLM/qwen-code/issues/19386) · Builds on: [P0 Alignment](2026-12-07-managed-agent-acp-p0-alignment.md) (#19391) · [ACP v1 for Managed Agent](2026-12-01-managed-agent-acp-v1.md)

## 1. Problem and Scope

P0 aligned Managed Agent Server's `/acp` endpoint with Daemon's core standard ACP methods, multimodal prompts, enriched `session/update` frames, and structured `question` Actions. However, Daemon-compatible SDK clients (`AcpHttpTransport` and `AcpWsTransport` in `packages/sdk-typescript/src/daemon/`) still hit five transport and interoperability gaps against Managed Agent `/acp`:

1. **Mixed REST vs JSON-RPC error envelopes & HTTP edge mismatches**: Many synchronous `/acp` `POST` failures throw `ManagedAgentException` into MA's REST `ApiExceptionHandler` (returning `{ error: { code, message, request_id } }` instead of JSON-RPC 2.0 `{ jsonrpc: "2.0", id, error: { code, message, data: { code, httpStatus } } }`). Batch JSON-RPC arrays return `400` instead of `501`, missing `Acp-Connection-Id` returns `404` instead of `400`, `503` lacks `Retry-After`, and the 1 MiB `POST /acp` body cap rejects valid 8 MiB MA image/file attachments before `ManagedInputAttachments` runs.
2. **Stream-attach ordering race & required `Acp-Session-Id` header**: `AcpHttpTransport` sends `POST /acp` with `params.sessionId` first, receives `202`, and then attaches `GET /acp` asynchronously. Managed Agent previously rejected `POST` before `GET` with `409 acp_stream_required` and rejected session-stream `POST`s omitting `Acp-Session-Id` header even when `params.sessionId` was present.
3. **Missing `session/permission` helper RPC**: `AcpHttpTransport` surfaces `session/request_permission` as a `permission_request` event keyed by `_meta.qwen.requestId` and submits votes via `POST /acp` `{ method: "session/permission", params: { requestId, sessionId?, outcome, answers? } }` on the Control stream.
4. **Missing `usage_update` session updates**: Managed Agent already persists committed model context usage (`inputTokens`, `contextWindowSize`) via `ManagedSessionDiagnosticsService`, but `/acp` does not emit ACP `usage_update` frames.
5. **No `/acp` WebSocket transport (`ws://.../acp`)**: Clients using `AcpWsTransport` cannot upgrade `GET /acp` to a multiplexed JSON-RPC WebSocket.

### In scope (P1)

1. **Unified JSON-RPC 2.0 error envelopes & HTTP edge alignment on `/acp`**:
   - Return JSON-RPC 2.0 error envelopes with correlated `id` and `error.data.{code, httpStatus}` for all synchronous `POST /acp` protocol, validation, and store refusals (`400`/`403`/`404`/`409`/`410`/`413`/`429`/`501`/`503`) and include `error.data.httpStatus` on asynchronous SSE error replies (transport-level auth refusals from `SignatureAuthFilter` / `requireActorId` stay on MA's standard `401` auth contract).
   - Return HTTP `501 Not Implemented` on JSON-RPC batch arrays (`[...]`).
   - Return HTTP `400 Bad Request` (`acp_connection_required`) when `Acp-Connection-Id` is missing on non-`initialize` `POST /acp`, keeping `404` (`acp_connection_not_found`) for unknown/expired/foreign connections.
   - Include `Retry-After: 5` on `503` rejections.
   - Treat `params.protocolVersion` as optional on `initialize` (defaulting to protocol version `1` when omitted, while still rejecting non-integral values), matching Daemon's `dispatch.ts` and `AcpHttpTransport` / `AcpWsTransport`.
   - Raise the `/acp` message size limit from 1 MiB to 10 MiB of raw encoded JSON bytes (aligned with Daemon's 10 MiB limit and MA's default `qwen.managed-agent.auth.max-signed-body-bytes`; in signed mode `SignatureAuthFilter` enforces `max-signed-body-bytes` before the controller runs).
2. **SQL-backed pre-attach buffering & optional `Acp-Session-Id` on `POST /acp`**:
   - Allow `POST /acp` control requests before `GET /acp` (Control SSE) attaches (`control_stream_gen == 0`) and session requests/prompts before `GET /acp` (Session SSE) attaches (`stream_gen == 0`, while still rejecting unknown sessions with `404` and terminally closed sessions with `410 acp_stream_closed`). Because replies and events already persist durably in SQL (`ma_acp_control_request`, `ma_acp_session_binding`, `ma_public_event`), no in-memory pre-attach queue is needed and multi-replica statelessness is preserved.
   - Allow session-scoped `POST /acp` requests and `session/cancel` notifications to supply `params.sessionId` without repeating the `Acp-Session-Id` header (while still rejecting header/param mismatches with `400`). WebSocket `/acp` has no `Acp-Session-Id` header and resolves target sessions solely from `params.sessionId` (or active pending Actions for permission replies).
3. **`session/permission` helper RPC**:
   - Control-stream routed RPC accepting `{ requestId, sessionId?, outcome, answers? }` (both permission and structured question Actions), resolving `sessionId` from `params.sessionId`, optional `Acp-Session-Id` header, or the connection's active tracking bindings, reusing the exact permission/question decision + CAS dedupe path.
   - Returns `{}` on success, or JSON-RPC errors carrying Daemon-compatible `data.httpStatus` (`400` invalid params/option, `403` session not owned by connection, `404` missing/settled action, `409` duplicate/already answered).
4. **`usage_update` projection**:
   - On `turn.completed`, query `ManagedSessionDiagnosticsService.context(...)` best-effort; when non-stale context matches the completing Turn with valid `inputTokens >= 0` and `contextWindowSize > 0`, emit `session/update` `{ sessionUpdate: "usage_update", used, size }` at `seq * 100 + 0` before the prompt terminal reply at `seq * 100 + 2`. When unavailable, omit it and keep the terminal reply in its slot (see [Turn usage](2026-12-24-managed-turn-usage-and-duration.md) for `seq * 100 + 1`).
5. **Multiplexed `/acp` WebSocket upgrade (`ws://.../acp`)**:
   - Register a Spring WebSocket handler at `/acp` coexisting with HTTP/SSE (`@GetMapping(value = "/acp", produces = MediaType.TEXT_EVENT_STREAM_VALUE, headers = "!Sec-WebSocket-Key")`), reusing `TenantContextFilter` / `SignatureAuthFilter` authentication on the HTTP upgrade request.
   - Enforce `initialize` as the first frame (30s timeout, bounded pre-initialize socket quota of 128 global / 32 per tenant), pump the SQL Control stream and each bound Session's SQL stream onto the same serialized WebSocket sink with protocol `Ping` keepalives so vanished peers are detected promptly, reject binary frames with close code `1003`, and close the SQL connection when the WebSocket disconnects.

### Out of scope / Deferred

- **`available_commands_update`**: Deferred until Managed Agent exposes a public slash-command registry and committed public event on command/skill changes; injecting unsolicited frames on Session SSE open would break deterministic transcript ordering.
- **Browser ticket-based WebSocket auth (`Sec-WebSocket-Protocol: qwen-bearer.*`)**: Non-browser SDK/CLI/gateway clients authenticate `/acp` WS via standard MA HTTP headers; browser WS ticket exchange can follow `TerminalTicketStore` separately if WebShell adopts WS `/acp`.
- **P2 (`_qwen/*` vendor extensions & Client-MCP over WS)**: Remains tracked in `#19386`.

## 2. Architecture and Storage Changes

### 2.1 SQL Schema (`V1__managed_schema.sql`)

- Extend `ck_ma_acp_control_request_method` in place to include `'session/permission'` (18 chars, within `VARCHAR(32)`). No new tables or columns are required.

### 2.2 Shared `FrameSink` for SSE and WebSocket

- Introduce a minimal package-private `FrameSink` interface (`send(long id, JsonNode frame)` and `keepalive()`) in `ManagedAcpController` so `serveControlStream` and `serveSessionStream` share 100% of their SQL polling, lease renewal, generation fencing, event mapping, and revocation logic across both HTTP+SSE (`GET /acp`) and WebSocket (`ws://.../acp`).
- On WebSocket, `send(...)` serializes JSON frames over `WebSocketSession.sendMessage(TextMessage)` and `keepalive()` sends protocol `PingMessage` frames under a per-socket lock so half-open/vanished peers fail cleanly and release SQL connection capacity. Completing `session/new`, `session/load`, or `session/resume` automatically attaches a Session pump, and dispatching a session-stream message re-attaches a detached open Session pump from `lastEmittedId` if a previous pump exited on a transient error.

### 2.3 SQL-Backed Pre-Attach Buffering

- Control stream: `POST /acp` control methods insert into `ma_acp_control_request (stream_scope = 'CONTROL')` even when `control_stream_gen == 0`. When `GET /acp` later attaches (advancing `control_stream_gen` from `0` to `1`), `serveControlStream` reads from row `id >= 1` and delivers all pending/completed replies in order. Unclaimed connections remain bounded by `UNCLAIMED_TTL` (2m) / `ACTIVE_TTL` (15m) and `MAX_CONTROL_REQUESTS` (256).
- Session stream: `store.requireOpenBinding` and `store.reservePrompt` require `stream_closed_at IS NULL` instead of `stream_gen > 0`. Pre-attach `session/prompt` and `SESSION`-scoped RPCs persist durably in `ma_acp_session_binding` / `ma_acp_control_request` and flush automatically as soon as `GET /acp` (`Acp-Session-Id`) opens. Reconnects with `Last-Event-ID` before any stream has ever attached (`stream_gen == 0`) still return `410 acp_replay_expired`.

### 2.4 `session/permission` Resolution

- `ManagedAcpStore.listTrackingBindings(connectionHash)` lists active bindings on the connection (`stream_closed_at IS NULL AND prompt_state = 'TRACKING' AND prompt_turn_id IS NOT NULL`, bounded by `MAX_SESSIONS = 16`).
- When `session/permission` supplies `sessionId`, it validates connection binding (`403` if unbound). When `sessionId` is omitted, it inspects the connection's tracking bindings to find the Session whose active Turn owns `actionId = requestId` (`404` if none). Both paths invoke the shared `applyActionDecision(...)` helper also used by standard `session/request_permission` client replies.

## 3. Risks and Constraints

- **Tenant & Actor Security on WebSocket**: `/acp` is already covered by `PublicSurface.covers("/acp")`, so `TenantContextFilter` and `SignatureAuthFilter` enforce tenant/actor authentication before the WebSocket handshake interceptor runs; the interceptor additionally requires a non-null `actorId` (`401` otherwise).
- **Spring MVC / WebSocket Path Coexistence**: Restricting `@GetMapping("/acp")` with `headers = "!Sec-WebSocket-Key"` ensures SSE requests (including HTTP/2 cleartext `Upgrade: h2c` clients such as JDK `HttpClient`) stay on `ManagedAcpController`, WebSocket upgrades (which always include `Sec-WebSocket-Key` per RFC 6455) route cleanly to `ManagedAcpWebSocketHandler`, and `SurfaceRegistryGateTest` sees the exact registered `GET /acp` route.
- **Per-Session Buffer Isolation & Pre-Init Cap**: `ManagedAcpWebSocketHandler` applies `session.setTextMessageSizeLimit(MAX_REQUEST_BYTES + 1)` per ACP WebSocket session after upgrade rather than mutating the shared `ServerContainer` defaults, leaving `TerminalWebSocketConfig`'s 8 MiB text/binary limits untouched and allowing 10 MiB + 1 byte text frames to return JSON-RPC `413 acp_payload_too_large` (grossly oversized frames beyond the container buffer still close with `1009`). Uninitialized upgrades are bounded in-memory (`128` global / `32` per tenant, returning `503` + `Retry-After: 5`) until `initialize` transfers admission to the SQL connection cap.
- **Diagnostics Fault Isolation**: `usage_update` lookup catches non-revocation errors so unavailable or concurrently changing diagnostics never prevent `turn.completed` delivery.

## 4. Validation Plan and Acceptance Criteria

- Update `ManagedAcpStoreTest` to cover pre-attach `reservePrompt` / `requireOpenBinding` (`stream_gen == 0` allowed; `stream_closed_at != null` returns `410 acp_stream_closed`) and `listTrackingBindings`.
- Update `ManagedAgentAcpIntegrationTest` to cover:
  - Unified JSON-RPC 2.0 error envelopes on `POST /acp` failures (`400` missing `Acp-Connection-Id`, `404` unknown connection, `409` busy, `501` batch array, `503` + `Retry-After` capacity).
  - Pre-attach buffering: `POST session/new` before Control `GET /acp`, and `POST session/prompt` + `POST session/set_mode` (with `params.sessionId` and no `Acp-Session-Id` header) before Session `GET /acp`, verifying full delivery on attach.
  - `session/permission` helper RPC for both permission and structured question Actions (with explicit `sessionId`, omitted `sessionId`, unbound session `403`, missing action `404`, duplicate vote `409`).
  - `usage_update` emitted before `turn.completed` when committed context diagnostics match the completing Turn, and omitted cleanly when unavailable.
  - End-to-end `/acp` WebSocket flow (`initialize`, `session/new`, `session/prompt`, `session/request_permission` + reply, `session/permission`, `session/set_mode`, `session/close`, init-before-method guard, and disconnect teardown).
- Run `ManagedSchemaTest`, `ManagedSchemaTimeContractTest`, `ManagedAcpStoreTest`, `ManagedAgentAcpIntegrationTest`, `ManagedAgentAcpMultiNodeTest`, `ManagedAgentApiContractTest`, `SurfaceRegistryGateTest`, `TerminalWebSocketConfigTest`, `checkstyle:check`, and `spotbugs:check`.
- Real MySQL (`ManagedAcpStoreMySqlIT`), Hosted Harness (`HostedAcpIT`), and full `mvn verify` remain CI-gated.

## 5. SDK Wire Interoperability & P1 Follow-up Refinements

Live end-to-end verification between the TypeScript Daemon SDK (`AcpHttpTransport` and `AcpWsTransport`) and Managed Agent `/acp`, combined with deferred `#19396` review follow-ups, refined six contracts:

1. **Optional `mcpServers` on `session/new`, `session/load`, and `session/resume`**: Omitted or `null` `mcpServers` is accepted as `[]` (matching Daemon `/acp` and `DaemonClient`), while non-array or non-empty `mcpServers` continues to return `400 acp_invalid_params`.
2. **`workspaceCwd` filter alias on `session/list`**: Accepts either `params.cwd` or `params.workspaceCwd` (sent by SDK `GET /workspace/:cwd/sessions`), and rejects conflicting values with `400 acp_invalid_params`.
3. **Single-reader SSE takeover without `Last-Event-ID`**: Opening `GET /acp` (Control or Session SSE) without `Last-Event-ID` atomically advances `control_stream_gen` / `stream_gen` via CAS and resumes from the persisted `controlLastEmittedId` / `lastEmittedId` cursor instead of rejecting with `409 acp_stream_open` while a previous reader's 30-second lease lingers. This aligns with Daemon `attachConnectionStream` / `attachSessionStream` and unblocks `AcpHttpTransport`'s background `sessionReplyPump` release and `subscribeEvents` takeover.
4. **Synchronous `session/permission` exempt from the single-pending `CONTROL` gate**: `session/permission` votes bypass the single-pending `CONTROL` concurrency check (while keeping duplicate RPC-ID rejection and the `MAX_CONTROL_REQUESTS` bound), so an unrelated pending `CONTROL` row such as a pre-attach `session/load` cannot block permission votes with `409 acp_busy`.
5. **WebSocket detached session-pump re-attach on permission/question replies**: `ManagedAcpController.dispatchMessage` returns the resolved target `sessionId` for session-stream methods, `session/permission`, and direct JSON-RPC permission/question reply frames so `ManagedAcpWebSocketHandler` re-attaches a detached Session pump on approval replies as well.
6. **`AcpWsTransport` `session/request_permission` denormalization**: Shared `permissionRequestToEvent` is used on both `AcpHttpTransport` and `AcpWsTransport`, and `AcpWsTransport` excludes frames carrying `method` from JSON-RPC response matching so both numeric-ID (Daemon) and string-ID (Managed Agent) `session/request_permission` requests emit canonical `permission_request` events.
