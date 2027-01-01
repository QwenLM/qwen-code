# Managed ACP WebShell Host Wiring: Auto WebSocket Transport, `local-files` Client-MCP over WS, and P2-c-web Follow-ups

[English](2026-12-14-managed-acp-webshell-ws-local-files.md) | [简体中文](2026-12-14-managed-acp-webshell-ws-local-files.zh-CN.md)

**Status**: Implemented (verified locally via `@qwen-code/web-shell` build, root `typecheck`, `oxlint`/`eslint`, Prettier, and WebShell + CLI unit test suites)
**Date**: 2026-12-14
**Tracking Issue**: [#20525](https://github.com/QwenLM/qwen-code/issues/20525)
**Builds On**: P2-c Server ([#20233](https://github.com/QwenLM/qwen-code/pull/20233)), P2-c-web ([#20393](https://github.com/QwenLM/qwen-code/pull/20393)), Parent Tracking Issue [#19386](https://github.com/QwenLM/qwen-code/issues/19386)

## Problem Statement

After [#20393](https://github.com/QwenLM/qwen-code/pull/20393), the CLI Managed gateways, TypeScript SDK, and WebShell `ManagedAcpClient` / `ManagedAcpConversation` support single-use ticket WebSocket authentication, `_qwen/notify`, enriched `session/update` frames, structured user questions, and `mcp_*` frame hooks. However, six concrete gaps remain before Managed ACP WebShell users benefit from these capabilities by default:

1. **WebShell host still defaults to HTTP/SSE**: `ManagedAgentWebShell` forwards `acpTransport` without setting a default, leaving `ManagedAcpClient` on `'http'`. Browser hosts mounting `<ManagedAgentWebShell acpConversationCwd="..." />` therefore never attempt ticket-authenticated `/acp` WebSocket upgrades unless callers explicitly opt in.
2. **Browser `local-files` Client-MCP is not wired to `/acp` WebSocket**: While `ManagedAcpClient` exposes `sendMcpFrame` / `onMcpFrame` and Managed Agent Server advertises `agentCapabilities._meta.qwen.clientMcpOverWs: true`, `ManagedAcpConversation` neither instantiates a Client-MCP bridge over the active `/acp` WebSocket nor mounts a local-files control.
3. **Fresh sessions hide attachments before the first prompt**: `ManagedAcpConversation` derives `attachmentsEnabled` from `acpCapabilities`, which is only populated after `open()` completes. On a brand-new session (`sessionId === undefined`), no attachment button is rendered until after the user sends a plain-text first message.
4. **Approval mode selector drops display labels**: `parseManagedAcpConfigState` preserves `{ modelId, label }` for models but collapses modes into raw IDs (`string[]`), displaying values such as `auto-edit` instead of server-supplied names such as `Auto Edit`.
5. **Attachment rejection errors are hardcoded in English**: Three attachment validation messages in `ManagedAcpConversation` bypass `useI18n()`.
6. **Dual-path `/managed/acp` WebSocket registration lacks a `createServeApp` test**: Existing tests in `managed-local-web.test.ts` construct an ad-hoc HTTP server and call `isManagedAcpUpgradeRequest` / `forwardManagedAcpUpgrade` directly rather than exercising the live `createServeApp` → `mountAcpHttp` → `managedTerminalUpgrade` hook registration in `packages/cli/src/serve/server.ts`.

## Goals

1. Make `ManagedAgentWebShell` default `acpTransport` to `'auto'` (ticket-authenticated WebSocket with automatic fallback to HTTP/SSE on 404/405/5xx or handshake timeout), while keeping `ManagedAcpClient` itself defaulting to `'http'` for backward compatibility with low-level callers.
2. Wire browser `local-files` Client-MCP over the active `/acp` WebSocket in `ManagedAcpConversation` by reusing the existing directory-grant, `LocalFilesMcpServer`, `useManagedLocalFilesBridge`, and `LocalFilesPanel` primitives via a dedicated framework-free `ManagedAcpClientFilesBridge`.
3. Probe server capabilities on fresh Managed ACP sessions before the first prompt without holding an idle SQL connection or racing against a live session `open()`.
4. Preserve approval mode display names in `parseManagedAcpConfigState` and render them in `ManagedAcpConversation`.
5. Localize all attachment rejection messages in `ManagedAcpConversation` across every supported WebShell locale (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`).
6. Pin dual-path `/managed/acp` WebSocket upgrade registration through `createServeApp` and `app.locals.acpHandle.attachServer(server)` in `managed-local-web.test.ts`.

## Scope Boundaries

### In Scope

- `packages/web-shell/client/local-files/managed-acp-client-files-bridge.ts` and unit tests.
- `packages/web-shell/client/local-files/useManagedLocalFilesBridge.ts` (optional injected bridge factory, `connectionKey` teardown trigger, and sequential teardown before replacement connect).
- `packages/web-shell/client/components/managed/ManagedAcpLocalFilesControl.tsx` (compact popover trigger reusing `LocalFilesPanel`, `Popover`, and `useWebShellPortalRoot()`).
- `packages/web-shell/client/components/managed/managed-acp-client.ts` (`ManagedAcpModeOption`, `modeOptions`, `getActiveTransport()`, `subscribeMcpFrames()`, `probeCapabilities()`).
- `packages/web-shell/client/components/managed/ManagedAcpConversation.tsx` (fresh-session capability probe, mode label rendering, localized attachment errors, `submitting` re-entrancy guard during async file reading, and `ManagedAcpLocalFilesControl` mounting when WS + `clientMcpOverWs` are active).
- `packages/web-shell/client/ManagedAgentWebShell.tsx` (`acpTransport = 'auto'` default) and tests.
- `packages/web-shell/client/i18n.tsx`, `i18n-zh-cn.ts`, `i18n-zh-tw.ts`, `i18n-ru-part1.ts`, and `i18n/ar-interactive.ts` (3 `managed.acp.attachments.*` keys).
- `packages/cli/src/serve/managed-local-web.test.ts` (`createServeApp` dual-path `/managed/acp` upgrade hook test).

### Out of Scope

- REST-mode `ManagedSessionsPage` / `ManagedLocalFilesControl` HTTP+SSE relay behavior (stays unchanged).
- Deferred server/Harness capabilities tracked in [#20526](https://github.com/QwenLM/qwen-code/issues/20526) (`session/fork`, `available_commands_update`, `_qwen/session/agent_trace`).
- Changing `ManagedAcpClient`'s own default `transport` (remains `'http'` so existing low-level HTTP/SSE unit suites and callers stay intact).

## Proposed Solution & Design Decisions

### 1. Host Default `acpTransport = 'auto'`

- `ManagedAgentWebShell` sets `acpTransport = 'auto'` by default and passes it to `ManagedAcpConversation`.
- When the server exposes `POST /api/agent/web-shell/v1/acp/ticket` and accepts ticket-authenticated `/acp` WebSocket upgrades, the browser uses a single multiplexed WebSocket connection; when a server or gateway does not expose ticket WS (404/405/5xx) or the handshake fails/times out, `ManagedAcpClient` automatically falls back to HTTP/SSE.
- Callers that explicitly want HTTP/SSE can pass `acpTransport="http"`.

### 2. Browser `local-files` Client-MCP over `/acp` WebSocket

- **Transport channel on `ManagedAcpClient`**:
  - Add `getActiveTransport(): 'http' | 'ws' | undefined` reflecting the live non-aborted connection mode.
  - Add `subscribeMcpFrames(listener: (frame: RpcObject) => void): () => void` backed by a listener `Set` alongside the constructor `onMcpFrame` callback so UI bridges can attach/detach cleanly without rebuilding `ManagedAcpClient`.
- **Framework-free `ManagedAcpClientFilesBridge` (`packages/web-shell/client/local-files/managed-acp-client-files-bridge.ts`)**:
  - Implements the same minimal transport interface (`onState`, `connect`, `disconnect`) as `ManagedClientFilesBridge` so `useManagedLocalFilesBridge` can drive either transport without duplicating directory-grant, IndexedDB persistence, picker gesture, `isSameEntry` re-pick, or `pagehide` teardown logic.
  - **Registration & discovery**: subscribes to `mcp_*` frames _before_ sending `{ type: 'mcp_register', server: 'local-files', sessionId }`, handles incoming `mcp_message` frames inline during both `connecting` (Harness `initialize` / `tools/list` discovery) and `connected` (`tools/call`) phases via `LocalFilesMcpServer.handle()`, replies with `{ type: 'mcp_message', id, server: 'local-files', payload }` (skipping replies for JSON-RPC notifications where `handle()` returns `undefined`), and transitions to `connected` with `toolCount` on `{ type: 'mcp_registered', server: 'local-files', toolCount }`.
  - **Bounded registration timeout**: fails cleanly (`code: 'register_timeout'`) and sends best-effort `mcp_unregister` if `mcp_registered` / `mcp_error` never arrives within 30 s (configurable for tests).
  - **Error classification**: per-request reply errors emitted while connected (`client_files_payload_too_large`, `client_files_invalid`, `invalid_id`, `invalid_payload`) leave the live registration active (matching `ManagedAcpClientFilesBridge.java`); connection- or binding-level errors (`session_closed`, `closed`, `not_wired`, `register_failed`, etc.) tear down the bridge and transition to `failed`.
  - **Ordered unregister before re-register ("Change directory" race prevention)**: `ManagedAcpClientFilesBridge.java` executes `mcp_unregister` and `mcp_register` asynchronously on `managedAgentExecutor`. `ManagedAcpClientFilesBridge.disconnect()` therefore sends `mcp_unregister` synchronously and awaits `mcp_unregistered` (or `mcp_error` or a bounded 2 s timeout, resolving immediately if `sendMcpFrame` returns `false`), and `useManagedLocalFilesBridge` awaits the previous bridge's `disconnect()` (with a `stale()` check afterward) before connecting the replacement bridge.
- **UI wiring (`ManagedAcpLocalFilesControl.tsx` + `ManagedAcpConversation.tsx`)**:
  - `ManagedAcpConversation` tracks `activeClient` (state, avoiding ref reads during render), `activeTransport`, and a monotonic `mcpConnectionSeq` bumped on WS session open and cleared/bumped on `open()`, `onDisconnect`, `session_closed`, and session reset.
  - When `activeTransport === 'ws' && acpCapabilities?.clientMcpOverWs === true && opened && !closedReason`, `composerFooter` renders `<ManagedAcpLocalFilesControl>` reusing `Popover`, `LocalFilesPanel`, `useWebShellPortalRoot()`, and `requestToast`.
  - Passing `connectionKey={mcpConnectionSeq}` into `useManagedLocalFilesBridge` guarantees immediate bridge teardown whenever the underlying `/acp` WebSocket drops, reconnects, closes, or switches sessions.

### 3. Fresh-Session Capability Probing

- Add `ManagedAcpClient.probeCapabilities(signal?: AbortSignal): Promise<ManagedAcpCapabilities>`:
  - Operates completely independently of `this.connection` (its own local `AbortController` and timeout) so it can never interfere with or delete a live session connection.
  - In `'http'` and `'auto'` modes: sends a single `POST /acp` `initialize` request, parses `agentCapabilities`, and immediately issues a best-effort `DELETE /acp` for the probe connection ID so no idle SQL connection slot is held while the composer sits empty (HTTP and WS `initialize` share the exact same `ManagedAcpController.initializeResult()` on the server).
  - In explicit `'ws'` mode: mints a ticket, opens a short-lived WebSocket, sends `initialize`, parses `agentCapabilities`, and closes the socket with code `1000`.
- In `ManagedAcpConversation`:
  - Clears `acpCapabilities` when endpoint identity (`baseUrl`, `credentials`, `cwd`, `transport`) changes.
  - When mounted on a fresh session (`!props.sessionId && !props.hostSessionOnly`) without known capabilities, runs `probeCapabilities(probeAbort.signal)` once and stores the result only if still mounted and no live session capabilities superseded it. Probe failures fail silently (keeping the empty composer clean without spurious error banners).
  - Adds a `conversation.submitting` guard spanning async `readPromptFileText` so rapid double-submits cannot race while reading attached files.

### 4. Mode Display Names, Attachment i18n, and Dual-Path Gateway Test

- **`parseManagedAcpConfigState`**: keeps `modes: readonly string[]` for backward compatibility with `ApprovalSelectionController` and existing callers, and adds `modeOptions: readonly ManagedAcpModeOption[]` (`{ modeId, label }`) populated from `configOptions` `name` or `modes.availableModes` `name`/`label` (falling back to `modeId`). `ManagedAcpConversation` renders `option.label` in the approval mode `<select>`.
- **Attachment error localization**: adds `managed.acp.attachments.imageUnsupported`, `managed.acp.attachments.fileUnsupported`, and `managed.acp.attachments.fileNotUtf8` across all five WebShell catalogs (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) directly in the existing interactive catalog files (avoiding new transcript-stub entries), and consumes them via `useI18n()` in `ManagedAcpConversation`.
- **Dual-path `/managed/acp` `createServeApp` test**: attaches `app.locals.acpHandle.attachServer(server)` on the live `createServeApp` server in `packages/cli/src/serve/managed-local-web.test.ts` and verifies ticket-authenticated `/managed/acp` → `/acp` WebSocket upgrade forwarding, header stripping (`Authorization` / `Cookie`), rejection of missing-ticket / query-string / foreign-origin upgrades, and isolation of Daemon `/acp`.

## Constraints & Risks

- **No stale bridge on WS drop**: Tying `ManagedAcpLocalFilesControl` visibility and `useManagedLocalFilesBridge`'s `connectionKey` to live WS session state ensures a dropped `/acp` socket immediately resets the local-files indicator rather than leaving a false green "Connected" badge.
- **No leaked probe connections**: HTTP capability probes always send best-effort `DELETE /acp` in `finally`; WS capability probes always close with `1000` in `finally`.
- **No i18n fallback or Traditional Chinese regressions**: All 5 locale catalogs (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) define the 3 new keys with zero Simplified-only glyphs in `zh-TW`, verified by `i18n.test.ts`.
- **Large test file policy**: New `ManagedAcpConversation` tests go in a sibling file `ManagedAcpConversation.ws-and-local-files.test.tsx` to keep every test file well under 1,000 lines.

## Validation Plan & Acceptance Criteria

1. `packages/web-shell/client/local-files/managed-acp-client-files-bridge.test.ts`: registration + concurrent discovery `mcp_message` round-trip, steady-state `tools/call`, notification no-reply, per-request vs fatal `mcp_error`, registration timeout, ordered `mcp_unregister` → `mcp_unregistered` teardown before replacement.
2. `packages/web-shell/client/local-files/useManagedLocalFilesBridge.test.tsx`: existing HTTP+SSE suite stays green, plus injected `createBridge` + `connectionKey` teardown and sequential replacement disconnect.
3. `packages/web-shell/client/components/managed/managed-acp-client.ws-and-extensions.test.ts` & `managed-acp-client.test.ts`: `probeCapabilities` (HTTP + `DELETE` cleanup, WS close `1000`, abort safety), `modeOptions` label parsing, `getActiveTransport()`, `subscribeMcpFrames()`.
4. `packages/web-shell/client/components/managed/ManagedAcpConversation.ws-and-local-files.test.tsx` & `ManagedAcpConversation.test.tsx`: fresh-session capability probe enabling first-message attachments, approval mode display labels, localized attachment rejection in `en` and `zh-CN`, end-to-end `ManagedAcpLocalFilesControl` connect / tool-call / disconnect / WS-drop teardown.
5. `packages/web-shell/client/ManagedAgentWebShell.test.tsx`: existing HTTP tests stay green (explicit `acpTransport="http"`), plus new test verifying default `'auto'` attempts WS ticket auth and falls back to HTTP/SSE on 404.
6. `packages/web-shell/client/i18n.test.ts`: full catalog parity and `zh-TW` glyph check pass.
7. `packages/cli/src/serve/managed-local-web.test.ts`: dual-path `/managed/acp` WS upgrade verified through real `createServeApp` + `app.locals.acpHandle.attachServer(server)`.
8. Root `npm run build && npm run typecheck && npm run lint` and `prettier --check` pass cleanly.
