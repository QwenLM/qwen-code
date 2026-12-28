# Negotiating the 2026-07-28 MCP Protocol with Remote Servers

[English](2026-12-19-mcp-remote-negotiation.md) | [简体中文](2026-12-19-mcp-remote-negotiation.zh-CN.md)

Status: implemented in this change. This is step P0-b of the MCP Events tracking issue #21139. Code references are to `main` at `abd3cf4`. SDK behavior was measured with `@modelcontextprotocol/client` 2.6.0.

## Problem

MCP event sources are mostly remote HTTP services, and events need protocol 2026-07-28. qwen-code negotiates that protocol only with stdio servers: a remote server always gets the 2025 `initialize` handshake, even when its configuration sets `versionNegotiation: "auto"`.

The SDK v2 foundation design (`docs/design/mcp-2026-core-client-foundation.md`) deferred remote negotiation because the SDK fails the connect when the HTTP `server/discover` probe times out, instead of falling back to `initialize`. A remote 2026-07-28 connection has a second gap: nothing reports that it died.

## Current behavior

- `mcpVersionNegotiationFor()` returns `legacy` for every configuration with `httpUrl`, `url` or `tcp`, so remote servers never receive `server/discover`.
- On 2026-07-28 connections, P0-c (#21272) records and logs transport errors without changing the status, and marks the server disconnected when the transport closes. That suits stdio, whose transport closes when the process exits.
- P0-a (#21407) makes the SDK open a `subscriptions/listen` stream at connect, which carries `notifications/tools/list_changed` on 2026-07-28 connections. P0-a decision 7 left reopening that stream to this step.

## What the SDK does over HTTP

The P0-b spike ran the SDK 2.6.0 client against the official TypeScript SDK v1 (stateful, stateless, HTTP+SSE), the Python SDK 1.30.0 and 2.4.0, and scripted servers.

Probe outcomes with `versionNegotiation: auto` and a 5 s probe timeout:

| Server's answer to `server/discover`                                                                   | SDK result                                                                                              |
| :----------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------ |
| JSON-RPC error other than `-32022`, HTTP 4xx other than 401/403 (TypeScript SDK v1, Python SDK 1.30.0) | Falls back to `initialize` on the same connection by itself                                             |
| `-32022` listing only legacy versions                                                                  | The SDK falls back to `initialize`                                                                      |
| `-32022` listing incompatible modern versions alongside legacy versions                                | The SDK throws `UnsupportedProtocolVersionError`                                                        |
| A `DiscoverResult` (Python SDK 2.4.0)                                                                  | Negotiates 2026-07-28                                                                                   |
| No answer, or HTTP 202 with no body                                                                    | Connect fails after the probe timeout: `REQUEST_TIMEOUT`, "Version negotiation probe timed out after …" |
| HTTP 5xx, an HTML page, or a dropped connection                                                        | Connect fails at once: `ERA_NEGOTIATION_FAILED`                                                         |
| HTTP 401                                                                                               | Connect fails: `CLIENT_HTTP_AUTHENTICATION`                                                             |

For every failing row except 401, connecting the same `Client` again over a fresh transport with `prior: { kind: 'legacy' }` succeeds, without another probe.

Lifetime of a remote 2026-07-28 connection:

- HTTP transports call `onclose` only from `close()`. A server that crashes, a dropped stream, and a transport that gives up reconnecting ("Maximum reconnection attempts (2) exceeded.") are reported through `onerror` only, or not at all.
- The SDK never reopens the listen stream. When the stream ends, its handle `client.autoOpenedSubscription.closed` resolves (`remote` or `graceful`), and later change notifications are lost.
- `closed` also resolves `remote` when qwen-code closes or reconnects the client itself.
- A stream that the transport resumes with `Last-Event-ID` does not resolve `closed`.
- Reopening with `client.listen()` works once the server is back. A refusal arrives as a `ProtocolError`; a server that cannot be reached fails with a network error. `autoOpenedSubscription` keeps returning the first handle.
- `ping` is not in the 2026-07-28 request registry.

## Goals

- A remote server with `httpUrl` and `versionNegotiation: "auto"` negotiates 2026-07-28 when it supports it.
- Such a server still connects when the probe fails in a way the 2025 handshake survives.
- A 2026-07-28 connection keeps receiving change notifications after its listen stream ends.
- A remote 2026-07-28 server that dies is marked disconnected, so the existing reconnect paths run.

## Non-goals

- Negotiating by default. `versionNegotiation` stays `"legacy"` unless a server opts in.
- Servers configured with `url` (HTTP+SSE) or TCP. The 2026-07-28 revision defines stdio and Streamable HTTP only.
- Caching negotiation results across connections.
- A timed liveness check.
- Opening a listen stream that the SDK did not open at connect, for example after the server refused it then.

## Design

### 1. Which servers negotiate

`mcpVersionNegotiationFor()` returns `auto` for a configuration with `versionNegotiation: "auto"` that uses Streamable HTTP (`httpUrl`) or stdio (`command`, no `tcp`). A configuration with several endpoints is judged by the one its transport uses: `httpUrl` first, then `url`, `tcp` and `command`. `url`, TCP and SDK servers stay on `legacy`. The probe timeout is at most 5 s. For stdio it is shortened, as before, so that the discovery budget keeps `MCP_VERSION_NEGOTIATION_FALLBACK_HEADROOM_MS` (5 s) for the 2025 handshake; a budget without room for both skips the probe. That rule would never probe a remote server on the default remote budget, which is also 5 s. An HTTP fallback reaches a server that is already running instead of starting a process, so an HTTP probe may use half the budget: 2.5 s by default.

### 2. Falling back to the 2025 handshake

A new helper, `connectWithLegacyFallback()`, connects a client. When the connect over a Streamable HTTP transport fails with a probe failure, the helper closes that transport, which the SDK has already detached from the client, and connects the same client again over a fresh transport with `prior: { kind: 'legacy' }`. Stdio negotiation keeps the SDK's own fallback. A probe failure eligible for the fresh-transport fallback is one of the following:

- `ERA_NEGOTIATION_FAILED`.
- `UnsupportedProtocolVersionError` (`-32022`) for the `2026-07-28` probe when the server also lists a legacy version supported by the SDK. This handles mixed lists that the SDK rejects. A rejected legacy `initialize` is never retried.
- `REQUEST_TIMEOUT` whose message starts with "Version negotiation probe". The SDK uses the same code for any request timeout, and a slow `initialize` after the SDK chose the 2025 handshake by itself must not run a second time.

The helper does not fall back on:

- an authorization failure: 401 (`CLIENT_HTTP_AUTHENTICATION`) or, in the SDK source, 403 (`CLIENT_HTTP_FORBIDDEN`). The second attempt would fail the same way, and qwen-code records the OAuth requirement from a 401 to the probe as from one to `initialize`;
- an unsupported-protocol `-32022` response whose supported-version list does not explicitly include an SDK-supported legacy protocol version;
- an attempt the caller no longer wants. `disconnect()` closes the transport, which fails the probe with `ERA_NEGOTIATION_FAILED`, or a newer `connect()` has started; a second attempt would then connect the client behind its owner's back.

`McpClient.connect()`, `qwen mcp list` and the older `connectToMcpServer()`, which the core package still exports, use the helper. In `McpClient.connect()`:

- the transport fields point at the transport in use;
- the status goes from connecting to connected without passing through disconnected, because a failed probe calls neither `onerror` nor `onclose`;
- an attempt that `disconnect()` or a newer `connect()` superseded makes no second attempt; a counter of connect attempts tells them apart. The check runs again after the fresh transport is created, because creating an OAuth transport can refresh a token. When such an attempt fails, it leaves the shared state of the newer connection alone: its status, instructions, workspace-roots listener and recorded error.

`qwen mcp list` keeps its 10 s window for both attempts.

### 3. Keeping the listen stream open

A new per-connection module, `McpListenKeeper`, watches the listen stream of a 2026-07-28 connection.

- **Lifetime:**
  - `McpClient.connect()` creates it after the status turns connected, when the SDK opened a stream (`client.autoOpenedSubscription`).
  - `connect()` and `disconnect()` stop the previous instance before they touch the SDK client. `closed` resolves `remote` on qwen-code's own close too, so stopping the module is what tells the two apart.
  - It acts only while the connection is connected and not disconnecting. On stdio, a process exit also closes the transport; P0-c's handler marks the server disconnected and records the cause, so the module finds the connection down and does nothing.
- **Reopening:**
  - When `closed` resolves, the module waits, then calls `client.listen()` with the stream's `honoredFilter` and the server's `timeout`.
  - On success it watches the new subscription, which it holds itself, and refreshes the tools once through P0-a's refresh, because changes made while no stream was open were not delivered. That listing uses `cacheMode: 'refresh'`: no notification evicted the SDK's cached list.
- **Waits:**
  - The first wait is 1 s, and every wait doubles the next one, up to 60 s.
  - A stream that stayed open for 30 s or more starts the waits over at 1 s. A proxy that cuts streams after a minute of silence then costs one quick reopen each time, and a server that ends every stream at once is soon retried only once a minute.
- **Failures:**
  - A `ProtocolError` means the server answered and refuses listen streams. The module stops and logs a warning; the connection stays up, and tool changes arrive again after the next reconnect.
  - Any other error (a network error, HTTP 5xx, 401, an acknowledgement timeout) is retried. The third consecutive failure marks the server disconnected (§4). A restart of a few seconds therefore passes without a status change.
- **Resumed streams:** a stream that the transport resumes with `Last-Event-ID` never resolves `closed`, so it never gets a second stream.

The module applies to stdio and HTTP 2026-07-28 connections alike.

### 4. When a remote connection is dead

The listen module's third failed attempt marks the server disconnected and records the last error, through the same bookkeeping as P0-c's close handler. The consumers of that status are the same as for a closed transport:

- **Standalone manager:** the health check runs every 30 s and reconnects the server after three checks in a row find it disconnected.
- **Pool:** the entry turns `failed`, reports the recorded cause to the sessions attached to it, and leaves the pool.
- **Tool calls:** for a server whose status is published in the process-global MCP status registry, a call that fails after the server is marked disconnected can attempt a reconnect unless an invocation guard is installed. Reconnecting repairs the session, but the current call is replayed only when the server is trusted, the workspace is trusted and the tool has a safe `readOnlyHint` or `idempotentHint`; otherwise the call fails with an ambiguous-outcome error. MCP App calls bypass the invocation-guard check for repair and never replay the failed call. Agent-scoped registries do not publish this status, so a listen-keeper disconnect there does not trigger this status-based reconnect path.
- **Status views:** `/mcp` and `qwen mcp reconnect` show the recorded cause. Non-interactive warnings list only failed server names.

There is no timed check: `ping` is not available on 2026-07-28 connections, and the listen stream already shows whether the server is there. A remote 2026-07-28 connection without an open listen stream gets no signal until a request fails. A tool call then reconnects, because its error, for example "fetch failed (cause: connect ECONNREFUSED …)", matches the reconnect rule.

### 5. `qwen mcp list`

The command connects through the same helper, so a server that needs the fallback is listed as connected. It closes whichever transport is in use when the connect fails or times out.

## Decisions

| #   | Decision                | Choice                                                                                             | Reason                                                                                                                                                                                                                           |
| :-- | :---------------------- | :------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Scope                   | `httpUrl` servers that set `versionNegotiation: "auto"`; the default stays `legacy`                | Event sources are remote. 2026-07-28 defines no HTTP+SSE transport. An opt-in keeps existing remote connections unchanged.                                                                                                       |
| 2   | Outcomes that fall back | Probe timeout, `ERA_NEGOTIATION_FAILED` or a rejected probe with a shared legacy version           | Never retry authorization failures or abandoned connections.                                                                                                                                                                     |
| 3   | Negotiation cache       | None                                                                                               | A definitive answer costs one round trip. Only a server that ignores the probe costs half the discovery budget per connect (2.5 s by default), and reconnects are rare. A cached fallback verdict would never notice an upgrade. |
| 4   | Reopening listen        | qwen-code reopens it: waits from 1 s, doubling to 60 s; stop on a refusal; refresh after reopening | The SDK never reopens it. Changes made while it was closed are lost, so one listing catches up.                                                                                                                                  |
| 5   | Dead remote connection  | Marked disconnected after three failed reopen attempts; no timed check                             | HTTP transports never call `onclose`. `ping` is not available on 2026-07-28. Three attempts let a short restart pass without a status change.                                                                                    |
| 6   | Order                   | Listen renewal ships with remote negotiation                                                       | Without it, a remote 2026-07-28 server would stay "connected" after it died, and its tool changes would stop silently.                                                                                                           |
| 7   | HTTP probe time         | Half the discovery budget, at most 5 s (2.5 s by default)                                          | The stdio rule reserves 5 s for a cold process start and would leave the 5 s remote default no probe at all. An HTTP fallback reaches the running server.                                                                        |

## Files affected

- `packages/core/src/tools/mcp-client.ts`: the scope rule and the HTTP probe time in `mcpVersionNegotiationFor()`; `connectToMcpServer()` uses the helper; `McpClient.connect()` uses it, counts its attempts and starts the listen module; `disconnect()` stops the module; the close handler's bookkeeping is shared with the module.
- `packages/core/src/tools/mcp-legacy-fallback.ts` (new): `connectWithLegacyFallback()`.
- `packages/core/src/tools/mcp-listen-keeper.ts` (new): the per-connection listen module.
- `packages/cli/src/commands/mcp/list.ts`: connects through the helper.
- `docs/design/mcp-2026-core-client-foundation.md` and `.zh-CN.md`: remote negotiation is no longer deferred.
- `docs/users/features/mcp.md` and `docs/developers/tools/mcp-server.md`: the `versionNegotiation` setting.

## Risks

- **Upgrading starts probing:** a configuration that already sets `versionNegotiation: "auto"` on an `httpUrl` server, which was ignored before, starts probing. So do ACP clients that pass the setting for HTTP servers.
- **Slow fallback:** a server that never answers the probe costs half its discovery budget per connect (2.5 s by default), because nothing is cached. A modern server slower than that to answer the probe is connected with the 2025 handshake.
- **Buffering proxy:** a proxy that buffers server-sent events holds back the listen acknowledgement. A 2026-07-28 connect then waits for the acknowledgement until it times out (the server's `timeout`, or the SDK's 60 s) and continues without the stream.
- **SDK message dependency:** the fallback rule reads the SDK's message for the probe timeout. A test with the real SDK pins it.
- **Graceful shutdown:** a server that shuts down gracefully can keep its listen stream open while it drains. Requests fail meanwhile; the module notices only when the stream ends.
- **Short outages:** a 2026-07-28 server that cannot be reached for about 7 s after its listen stream ends (reopen attempts at 1, 3 and 7 s) is marked disconnected. The standalone manager's health check reconnects it later. A pooled entry fails, reports the cause to its sessions and leaves the pool, as it does when a stdio server exits.
- **Untested servers:** hosted third-party servers were not sampled. A failure of theirs is expected to land in the fallback rows.

## Validation plan

Unit tests:

- **Scope:** `httpUrl` with `"auto"` negotiates with a 2.5 s probe on the default budget and 5 s on a large one; `url`, TCP, SDK servers and the default stay on `legacy`; a configuration with both `httpUrl` and `command` follows `httpUrl`.
- **Fallback:** the real SDK client against loopback HTTP servers.
  - A probe timeout, HTTP 500, an HTML page and a dropped connection connect with the 2025 handshake.
  - 401 and 403 fail without a second attempt. (The spike showed that the OAuth requirement is recorded.)
  - A slow `initialize` after the SDK chose the 2025 handshake fails without a second attempt.
  - `disconnect()` or a newer `connect()` during the probe, or while the fresh transport is created, makes no second attempt.
  - A replaced attempt that fails after a newer `connect()` succeeded leaves that connection connected, with its instructions, its roots listener and no recorded error.
  - The statuses are exactly connecting, connected.
  - The exported `connectToMcpServer()` falls back too.
- **Listen module (fake timers):** reopening after `remote` and `graceful`; the refresh after reopening; stopping on a refusal; three failures mark the connection lost; the waits and their reset; stopping cancels a pending reopen and closes a stream that opens afterwards; nothing happens while inactive.
- **`McpClient` against a scripted 2026-07-28 HTTP server:**
  - The stream ends, a tool is added meanwhile, the stream is reopened and the new tool is applied. This fails without `cacheMode: 'refresh'`.
  - The server drops every new listen request: the status turns disconnected with the cause recorded. (Dropped requests fail at once on every platform; refused connections can take seconds on Windows.)
- **`qwen mcp list`:** connects through the helper and closes the transport in use.

E2E (`.qwen/e2e-tests/mcp-remote-negotiation.md`), with the CLI run from source:

- A Python SDK 2.4.0 server over Streamable HTTP negotiates 2026-07-28, and its tool works.
- A 2025 server that never answers the probe connects after the probe timeout, and `qwen mcp list` lists it as connected.
- On a 2026-07-28 HTTP server:
  - a tool change arrives over the listen stream;
  - after the stream is cut, a change made in the gap is picked up;
  - after the server stops, it is shown as disconnected with the cause, and the health check reconnects it once it is back.
- Without `"auto"`, an `httpUrl` server gets no probe.

## Acceptance criteria

- `httpUrl` servers with `versionNegotiation: "auto"` negotiate 2026-07-28 with servers that support it, and connect with the 2025 handshake after a probe timeout, a 5xx, an unusable reply or a dropped connection.
- 401 and 403 to the probe make no second attempt and fail the connect; a 401 records the OAuth requirement, as during `initialize`.
- Negotiation for stdio servers, configurations without `"auto"`, and servers using the `url` transport behaves as before. The listen keeper also monitors stdio connections that negotiate 2026-07-28.
- After a listen stream ends, it is reopened and the tools are listed once; a refusal stops the reopening without changing the status.
- A 2026-07-28 server whose stream cannot be reopened three times in a row is marked disconnected with a recorded cause.
- `qwen mcp list` shows servers that need the fallback as connected.

## Open questions

- Whether P2's event subscriptions need the same renewal, or the SDK's events client resubscribes by itself.
