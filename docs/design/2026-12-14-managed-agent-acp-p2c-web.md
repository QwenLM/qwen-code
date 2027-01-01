# Managed Agent `/acp` P2-c-web Alignment: Local Gateway WS Proxy, SDK Subprotocol Auth, and WebShell ACP Client Alignment

[English](2026-12-14-managed-agent-acp-p2c-web.md) | [简体中文](2026-12-14-managed-agent-acp-p2c-web.zh-CN.md)

**Status**: Implemented (verified locally via workspace builds, root typecheck, Prettier/Oxlint/ESLint, CLI/SDK/WebShell unit tests, and live wire interop against SIGNED `managed-agent-server`; full CI gates pending)
**Date**: 2026-12-14
**Tracking Issue**: [#19386](https://github.com/QwenLM/qwen-code/issues/19386)
**Builds On**: P0 ([#19391](https://github.com/QwenLM/qwen-code/pull/19391)), P1 ([#19396](https://github.com/QwenLM/qwen-code/pull/19396)), P1 Follow-up ([#19480](https://github.com/QwenLM/qwen-code/pull/19480)), P2-a ([#19543](https://github.com/QwenLM/qwen-code/pull/19543)), P2-b & P2-c Server ([#20208](https://github.com/QwenLM/qwen-code/pull/20208), [#20233](https://github.com/QwenLM/qwen-code/pull/20233))

## Problem Statement

All feasible server-side `/acp` protocol alignment phases (P0 through P2-c Server) are now merged into `main`. Managed Agent Server exposes browser single-use WebSocket ticket authentication (`POST /api/agent/web-shell/v1/acp/ticket` + `GET /acp` `Sec-WebSocket-Protocol: qwen-ws, qwen-bearer.<ticket>`), session-scoped `local-files` Client-MCP multiplexing over `/acp` WebSocket, session-scoped `_qwen/notify` notifications, multimodal `session/prompt`, structured user questions (`AskUserQuestion`), model/mode selection, plan/usage/tool-preview `session/update` frames, and 17 `_qwen/*` vendor methods.

Three TypeScript consumer layers still lag behind the server capabilities:

1. **Local Managed Gateway (`packages/cli/src/serve/`)**: `managed-local-web.ts`, `managed-web-serve.ts`, and dual-path `server.ts` forward HTTP `/acp` (or `/managed/acp`) and `POST /api/agent/web-shell/v1/acp/ticket`, but destroy every WebSocket upgrade except Managed Web Terminal (`.../terminal`). Browsers behind the local gateway therefore cannot establish a ticket-authenticated `/acp` WebSocket connection.
2. **TypeScript SDK (`packages/sdk-typescript/src/daemon/`)**:
   - `AcpWsTransport` drops credentials in browser environments (`new WebSocket(this.wsUrl)` without subprotocols), has no async subprotocol provider for per-connect single-use ticket minting, and ignores non-JSON-RPC `mcp_*` frames.
   - `AcpEventDenormalizer` propagates `params.sessionId` for `session/update` but does not propagate an outer `params.sessionId` into `event.data` when `_qwen/notify` carries both an outer `sessionId` and a `data` object without `sessionId`.
3. **WebShell `/acp` Client & Conversation (`packages/web-shell/client/components/managed/`)**:
   - `ManagedAcpClient` only supports HTTP/SSE, discards `initialize` capability details and `session/new` / `session/load` `configOptions` / `models` / `modes`, ignores `_qwen/notify`, only sends text prompts, lacks model/mode/session-op RPC helpers and question answer replies, and has no `/acp` WS ticket or Client-MCP frame path.
   - `ManagedAcpConversation` hardcodes all 11 `ChatCapabilities` flags to `false`, drops `plan`, `usage_update`, `config_option_update`, `current_mode_update`, tool metadata/output previews, `user_question` cards, and `_qwen/notify` events.

## Goals

1. **Fail-closed Managed `/acp` WebSocket upgrade forwarding in CLI gateways**: Forward ticket-authenticated `/acp` (standalone `managed-web-serve`) and `/managed/acp` (dual-path `qwen serve --managed`) upgrades to upstream Java `/acp`, forwarding only WebSocket handshake headers (never cookies, `Authorization`, or gateway HMAC headers) and rejecting non-ticket upgrades at the gateway.
2. **Browser subprotocol auth & MCP frame hooks in TypeScript SDK**: Extend `AcpWsTransport` backward-compatibly with optional subprotocol negotiation (`getProtocols`) and optional Client-MCP frame hooks (`onMcpFrame` / `sendMcpFrame`), and preserve outer `params.sessionId` in `AcpEventDenormalizer` for `_qwen/notify`.
3. **Full server-backed capability consumption in WebShell `ManagedAcpClient` & `ManagedAcpConversation`**:
   - Add optional ticket-authenticated WebSocket transport with clean HTTP/SSE fallback (preserving default HTTP/SSE compatibility for existing callers/tests unless WebSocket is requested or enabled).
   - Consume `_qwen/notify` (`permission_resolved`, `session_closed`, `state_resync_required`, `stream_error`), enriched `session/update` (`tool_call`/`tool_call_update` metadata + previews, `plan`, `config_option_update`, `current_mode_update`, `usage_update`), and `user_question` interactions.
   - Dynamically derive `SessionChatController` sub-controllers and `capabilities` (`modelSelection`, `approvalSelection`, `contextUsage`, `usageStats`, `sessionOps`, multimodal attachments) from server-advertised capabilities and session state.
   - Expose `local-files` Client-MCP frame send/receive over the `/acp` WebSocket when `agentCapabilities._meta.qwen.clientMcpOverWs === true`.

## Scope Boundaries

### In Scope

- `packages/cli/src/serve/managed-local-web.ts`, `managed-web-serve.ts`, `server.ts`, and unit tests.
- `packages/sdk-typescript/src/daemon/AcpWsTransport.ts`, `AcpEventDenormalizer.ts`, `transports.ts` (type exports), `scripts/build.js` (raises `MAX_TRANSPORTS_BROWSER_BUNDLE_BYTES` from 48 KiB to 56 KiB to cover organic growth plus subprotocol/MCP transport additions), and unit tests.
- `packages/web-shell/client/components/managed/managed-acp-client.ts`, `ManagedAcpConversation.tsx`, `ManagedAgentWebShell.tsx` (optional transport prop pass-through if needed), and unit tests.
- Live wire interop verification against the merged `managed-agent-server` build.

### Out of Scope

- `ManagedSessionsPage` / `useManagedLocalFilesBridge` / `ManagedClientFilesBridge`: remains on its existing stable `/api/agent/web-shell/v1/client-files/*` HTTP+SSE relay so REST-mode Managed WebShell stays decoupled and low-risk.
- Deferred server/Harness capabilities documented in [2026-12-13-managed-agent-acp-p2c-ws-ticket-mcp-notify.md](2026-12-13-managed-agent-acp-p2c-ws-ticket-mcp-notify.md) (`session/fork`, `available_commands_update`, single-workspace `_qwen/workspace/*`, multi-server Client-MCP).

## Design Decisions

### 1. Local Gateway `/acp` WebSocket Upgrade Forwarding (`packages/cli`)

- **Path & ticket pre-check (`isManagedAcpUpgradeRequest`)**:
  - Matches exact pathname `/acp` when `managedOnly === true` or `/managed/acp` when `managedOnly === false` (rejecting any non-empty query string to prevent parameter smuggling).
  - Requires non-blank `Sec-WebSocket-Key` and a `Sec-WebSocket-Protocol` token matching `qwen-bearer.<non-empty>` (mirroring `PublicSurface.acpTicketUpgrade` on the Java control plane). Header-only upgrade attempts (e.g. `Authorization: Bearer ...` without a single-use ticket subprotocol) stay rejected at the gateway.
- **Shared forwarding helper**:
  - Extract/generalize `forwardManagedWebSocketUpgrade(java, req, socket, head, tracked, upstreamPath?)` (keeping `forwardManagedTerminalUpgrade` as a thin wrapper for backward compatibility).
  - Forwards only `sec-websocket-key`, `sec-websocket-version`, `sec-websocket-protocol`, and `sec-websocket-extensions`; never forwards `cookie`, `authorization`, or signed HMAC headers.
  - Rewrites `/managed/acp` → `/acp` on the upstream request in dual-path `qwen serve --managed`, while preserving `/acp` for the local Daemon.
  - In dual-path `server.ts`, reusing the existing `managedTerminalUpgrade` hook in `acp-http/index.ts` automatically enforces loopback-only primary listener, Host allowlist, and CSWSH `Origin` validation.

### 2. TypeScript SDK Alignment (`packages/sdk-typescript`)

- **`AcpWsTransport` backward-compatible options**:
  - Keep `constructor(wsUrl: string, token?: string, restFetch?: typeof globalThis.fetch, options?: AcpWsTransportOptions)`.
  - `AcpWsTransportOptions`:
    - `getProtocols?: () => readonly string[] | Promise<readonly string[]>`: invoked on every `connect()` attempt before opening `new WebSocket(url, protocols)` (works in both browser and Node, and allows single-use ticket minting or Daemon bearer subprotocol negotiation on every connect/reconnect).
    - `onMcpFrame?: (frame: Record<string, unknown>) => void`: receives non-JSON-RPC frames whose `type` starts with `mcp_` (`mcp_registered`, `mcp_unregistered`, `mcp_message`, `mcp_error`).
  - Add `sendMcpFrame(frame: Record<string, unknown>): boolean` to send `mcp_register` / `mcp_unregister` / `mcp_message` frames over an active initialized socket without coupling `AcpWsTransport` to filesystem/MCP server implementations.
- **`AcpEventDenormalizer`**:
  - In `_qwen/notify`, if `params.data` is a plain record and lacks `sessionId` while `params.sessionId` is a non-empty string, copy `sessionId` onto a shallow copy of `data` so `filterEventsBySession` and `AcpWsTransport.subscribeEvents` isolate notifications per session consistently.

### 3. WebShell `ManagedAcpClient` & `ManagedAcpConversation` (`packages/web-shell`)

- **Transport modes on `ManagedAcpClient`**:
  - `transport?: 'http' | 'ws' | 'auto'` (defaults to `'http'` so existing callers and test fixtures expecting exact HTTP/SSE request sequences remain 100% intact; `'ws'` requires ticket-authenticated WS; `'auto'` attempts ticket-authenticated WS when `WebSocket` is available and falls back to HTTP/SSE if the ticket endpoint returns 404/405/5xx or times out, or if the initial WS upgrade fails or times out).
  - In WS mode:
    1. Mints a fresh single-use ticket via `POST <baseUrl>/api/agent/web-shell/v1/acp/ticket` using the client's `fetch` + `getHeaders` + `credentials`.
    2. Opens `new WebSocket(wsEndpoint, ['qwen-ws', `qwen-bearer.${ticket}`])` (accepting an optional `webSocketFactory` for deterministic unit tests).
    3. Sends JSON-RPC `initialize` (`protocolVersion: 1`, `clientCapabilities: { session: { notices: {} } }`), then `session/load` or `session/new` over the same multiplexed socket, and dispatches incoming `session/update`, `session/request_permission`, `_qwen/notify`, JSON-RPC responses, and `mcp_*` frames.
- **Session state, RPC helpers, and `_qwen/notify`**:
  - Parse `initialize` capabilities (`loadSession`, `promptCapabilities.image`, `promptCapabilities.embeddedContext`, `_meta.qwen.methods`, `_meta.qwen.clientMcpOverWs`) and `session/new`/`session/load` `configOptions` / `models` / `modes`.
  - Add typed helpers:
    - `prompt(input: string | ManagedAcpPromptBlock[])` (text, `image`, and text `resource` blocks).
    - `respond(id, optionId?, answers?)` (supports both approval outcomes and structured `answers` arrays).
    - `setModel(modelId)` (`session/set_model`, session-scoped).
    - `setMode(modeId)` (`session/set_mode`, session-scoped).
    - `renameSession(title)` (`_qwen/session/update_metadata`, control-scoped).
    - `sessionLifecycle(action: 'close' | 'archive' | 'unarchive' | 'delete')` (`session/close` / `_qwen/sessions/*`, control-scoped).
    - `getContextUsage()` (`_qwen/session/context_usage`, control-scoped).
    - `sendMcpFrame(frame)` & `onMcpFrame` callback (gated on active WS + `clientMcpOverWs`).
  - Dispatch `_qwen/notify` to `onNotify(sessionId, notify)` for `permission_resolved`, `session_closed`, `state_resync_required`, and `stream_error`.
- **`ManagedAcpConversation` UI & Capability Wiring**:
  - `applyUpdate`:
    - `tool_call` / `tool_call_update`: preserve `kind`, updated `title`, `_meta.toolName`, and extract safe text previews from `content` blocks into `ToolGroupMessage` tool `content`.
    - `plan`: map `entries` to a `PlanMessage` (`role: 'plan'`, `todos`).
  - `session/request_permission`:
    - Detect `toolCall._meta.qwenInteractionKind === 'user_question'` and map `qwenQuestions` into `PermissionRequest.rawInput.questions` under `pendingQuestions` so `ChatSurface`'s `AskUserQuestion` card renders and submits via `respondQuestion` (and cancels via `respondApproval`).
  - `_qwen/notify`:
    - `permission_resolved`: remove matching pending approval/question by `requestId` (matching `permission-<requestId>` or raw `requestId`).
    - `state_resync_required`: trigger an idempotent session reload via `open(conversation, id)`.
    - `session_closed`: clear running state/approvals and surface a clear status message without blind reconnect loops.
    - `stream_error`: surface the safe error text.
  - Dynamic `SessionChatController` capabilities & sub-controllers:
    - `modelSelection` enabled when server returns available models (calls `client.setModel`, updates on `config_option_update`).
    - `approvalSelection` enabled when server returns available modes (calls `client.setMode`, updates on `config_option_update` / `current_mode_update`).
    - `contextUsage` & `usageStats` enabled when `_qwen/session/context_usage` is advertised or `usage_update` arrives (read-only usage reporting; `compress()` returns `{ admission: 'rejected' }` since ACP has no compress RPC).
    - `sessionOps` enabled when `_qwen/session/update_metadata` / lifecycle methods are advertised.
    - `composerProps.attachmentsEnabled` enabled when server advertises `promptCapabilities.image` or `embeddedContext`.

## Acceptance Criteria & Verification Plan

1. **CLI Gateway (`packages/cli`)**:
   - `managed-local-web.test.ts` & `managed-web-serve.test.ts`: verify `/acp` (standalone) and `/managed/acp` → `/acp` (dual-path) WS upgrade forwarding preserves `Sec-WebSocket-Protocol` and strips `Authorization`/cookies, rejects upgrades without a `qwen-bearer.*` ticket or with query parameters, and cleans up tracked sockets on shutdown.
2. **TypeScript SDK (`packages/sdk-typescript`)**:
   - `AcpWsTransport.test.ts`: verify `getProtocols` (sync & async per-connect in browser and Node) and `onMcpFrame`/`sendMcpFrame` dispatch.
   - `AcpEventDenormalizer.test.ts`: verify `_qwen/notify` `sessionId` propagation for `permission_resolved`, `session_closed`, `state_resync_required`, and `stream_error`.
3. **WebShell (`packages/web-shell`)**:
   - `managed-acp-client.ws-and-extensions.test.ts` (alongside existing `managed-acp-client.test.ts` for HTTP/SSE regressions): verify WS ticket minting → WS upgrade (`qwen-ws, qwen-bearer.<ticket>`) → `initialize` → RPCs → `_qwen/notify` → `mcp_*` frames, `'auto'` fallback to HTTP/SSE (404/503/factory error/timeouts), load-replay permission scoping, refused bulk lifecycle replies, multimodal prompt blocks, structured question replies, `setModel`/`setMode`, and session ops.
   - `ManagedAcpConversation.test.tsx`: verify `plan`, enriched `tool_call`/`tool_call_update` previews, `user_question` render + submit/cancel, `_qwen/notify` handling (`permission_resolved`, `session_closed`, `state_resync_required`, `stream_error`), and dynamic capability derivation (`modelSelection`, `approvalSelection`, `contextUsage`, `sessionOps`).
   - Existing `ManagedAgentWebShell.test.tsx` continues passing unchanged.
4. **Cross-package build, typecheck, and live server interop**:
   - `npm run build && npm run typecheck` at repository root.
   - Live wire check against local `managed-agent-server` verifying `POST /api/agent/web-shell/v1/acp/ticket` → `AcpWsTransport` (`getProtocols`) → `initialize` (`clientMcpOverWs`) → `session/new` → `_qwen/notify`.
