# Automatic Reconnect for Pooled MCP Servers

[English](2026-12-23-mcp-pool-reconnect.md) | [简体中文](2026-12-23-mcp-pool-reconnect.zh-CN.md)

Status: implemented in this change. Code references are to `main` at `e470a897f53`, before the change. Implements the reconnect backoff that [the transport pool design](f2-mcp-transport-pool.md) (§6.6) planned and the pool never got. Decision 3 replaces that section's limit for remote servers.

## Problem

In `qwen serve` and `qwen --acp`, MCP servers are connected through the transport pool. When a connection is lost there, nothing connects again. The session loses the server's tools until someone presses Reconnect. A server that restarts in two seconds is enough. The interactive TUI does not use the pool; its health monitor reconnects after about 95 seconds.

Measured on 2026-12-23 with nightly 0.31.0-nightly.20261222 and `qwen --acp`:

| Case                                            | Result                                                                                      |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------- |
| HTTP server (2025 protocol) away for 2 s        | Its tools are gone. No request reached the server in the 50 s after it was back.            |
| HTTP server (2026-07-28 protocol) away for 12 s | Same. An event subscription stays "running" and receives nothing.                           |
| stdio server (2026-07-28 protocol) killed       | Its tools are gone. No new process in 40 s.                                                 |
| stdio server (2025 protocol) killed             | The server still shows as connected. Every call fails, and each one starts another process. |
| A session opened while the HTTP server is away  | It never gets the server's tools.                                                           |

## Current behavior

- When a client reports a lost connection, its `PoolEntry` becomes `failed`, removes the tools from every session, leaves the pool and emits `failed`. The session's `McpClientManager` then drops its handle.
- `PoolEntryOptions` has `maxReconnectAttempts` and `reconnectStrategy`. No code reads them.
- `McpClientManager.restorePooledConnection(name)` takes a missing connection up again for one session. It checks that the server is still configured, enabled, approved and in a trusted folder. Only the restart route calls it.
- A 2025-protocol client keeps its status when its transport closes, because the next failed tool call reconnects. That does not work in the pool: a session's copy of a shared tool still refers to the daemon's startup configuration, so the call repairs a connection that the session does not use. The log then says the server was reconnected, the next call still fails with "Not connected", and every call starts another process.

## Goals

- A session in the daemon or in ACP gets a lost server back without anyone's help, with its tools, and its event subscriptions continue.
- A server that is down for long costs few requests, whatever the number of sessions.
- A server that needs a person is not tried forever, as far as that can be told: a process that keeps dying, or a login.

## Non-goals

- The TUI and its health monitor.
- Detecting a server that accepts connections but does not answer.
- Replaying a tool call that failed when the connection was lost.
- The repair after a failed tool call, which uses the wrong configuration in the pool. It is a separate problem and matters less once the pool reconnects by itself.

## Design

### 1. One timer per server, in the pool

A new module, `mcp-pool-reconnects.ts`, belongs to the pool. It keeps one record per connection identity (server name and configuration fingerprint): the sessions that lost the server, the number of attempts, and one timer.

- When a session's manager receives `failed`, it drops its handle as today and registers with the pool. Registering passes a function that calls `restorePooledConnection`.
- When the timer fires, one session tries first. While the server is down, the others would only repeat the failure. When it succeeds, all others follow at once.
- A session that closes, or that disconnects the server (for example to sign out), removes itself from the record. Without that, it would stay there for as long as the server is down, because only the first session is asked.
- A session for which the server was disabled, removed, configured differently or not approved leaves the record at its next turn, because `restorePooledConnection` leaves it without a connection.
- Pressing Reconnect while a timer runs needs no special case. If it succeeds, the next turn finds the connection in place and ends. If it fails, the timer goes on.
- `drainAll()` stops all timers. Timers do not keep the process alive.

### 2. When to try, and when to stop

| Transport            | Delays                   | Attempts |
| -------------------- | ------------------------ | -------- |
| HTTP, SSE, WebSocket | 1 s, doubling up to 30 s | No limit |
| stdio                | 5 s                      | 3        |

- The count starts over when a connection is lost at least 30 seconds after the last attempt ended. A process that dies right after each start therefore stops after three attempts.
- Two answers end the attempts at once: a 401 or 403, because only a login or new access rights can help, and a refusal by the client budget, because the refusal is intended.
- After the last attempt the server stays disconnected, as today. Reconnect and a new session still work.

### 3. Connections that close on the 2025 protocol

In the pool, an established connection whose transport closes counts as lost on every protocol. A transport that closes while still connecting is not a lost connection; the connect fails, as today. Outside the pool, a 2025-protocol client keeps its status as before.

### 4. Servers that are down when a session starts

If a remote server cannot be reached when a session connects its servers, the session registers in the same way, unless the server asks for a login. A stdio server that fails to start does not: its command is usually wrong or not installed.

## Decisions

| #   | Question                           | Decision                                                     | Why                                                                                                                                                              |
| --- | ---------------------------------- | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Who retries                        | The pool, once per server                                    | With one timer per session, sessions recover at different times. A subscription waits only 30 s after another session has connected, so a late one would end.    |
| 2   | Reconnect inside `PoolEntry`       | No                                                           | The entry's terminal state is well tested, and new sessions would attach to an entry without a connection. `restorePooledConnection` already has all the checks. |
| 3   | Limit for remote servers           | None, instead of the 5 attempts (31 s) of the earlier design | A deployment or a sleeping laptop takes longer than 31 s. The TUI has no limit either. At 30 s intervals the cost is small.                                      |
| 4   | Limit for stdio                    | 3 attempts, as in the earlier design                         | Each attempt starts processes. A server that dies three times in a row needs a person.                                                                           |
| 5   | Closed 2025 connections in the TUI | Unchanged                                                    | The next call repairs them there, and an existing test pins this behavior.                                                                                       |

## Risks

- **A remote server that can never work is tried for as long as a session wants it.** Examples are a wrong address, a 404 and a server that offers nothing. They look the same as a server that is down for a while. After the first minute this costs one attempt every 30 seconds per server, whatever the number of sessions.
- **All sessions connect at once when a server returns.** HTTP connections are not shared, so ten sessions open ten connections, as Reconnect does today.
- **Tools disappear during the outage and come back.** MCP tools are normally found through tool search, so the model's tool list does not change. Tools with `alwaysLoadTools` should be sent again only after the session's next tool refresh; the open PR #20733 would add one at the start of each turn. This was read from the code, not measured.
- **A server that starts slowly may answer before its listings work.** A failed listing must fail the attempt. An empty server already does. The planned exception for servers that offer only events keeps that rule, and should land first.

## Verification

Measured on macOS with real `qwen --acp` processes and a scripted model. The "before" results are from the nightly on Linux.

| Case                                                 | Before                         | After                                                                       |
| ---------------------------------------------------- | ------------------------------ | --------------------------------------------------------------------------- |
| Two subscribed sessions, HTTP server away for 12 s   | Not connected 65 s later       | Connected 2.3 s after the server; both read the event they missed           |
| The same, away for 75 s                              | Not measured                   | Connected 23 s after the server                                             |
| Session opened during the outage                     | No tools                       | Has the tools                                                               |
| 2025 HTTP server away for 2 s                        | No tools                       | Has the tools                                                               |
| 2025 stdio server killed                             | Every call fails               | Works again within 6 s                                                      |
| The address answers 401 or 403                       | Not measured                   | One attempt, then none                                                      |
| stdio server that dies 1.5 s after every start       | Not noticed, stays "connected" | Three attempts, then none                                                   |
| Connections to the dead server after the first 10 s  | None                           | Two per attempt, at 14, 22, 38 and 68 s                                     |
| Reconnect pressed during the outage                  | Fails; no tools                | Fails; connected without help once the server is back                       |
| Reconnect pressed once the server is back            | Connected                      | Connected, with the same number of connections                              |
| Server disabled, or signed out of, during the outage | Not measured                   | No further attempt; connected again after it is enabled, or after Reconnect |
| Both sessions closed during the outage               | Not measured                   | No further attempt                                                          |

## Acceptance criteria

- Every case in the table above, repeated with the implementation.
- With the server disabled, removed or not approved during an outage, no further attempt is made.
- A session that closes during an outage is not kept. After the last session closes and after `drainAll()`, no timer is left.
- Reconnect during an outage, both successful and failed, leaves one connection per session and at most one timer.
- TUI behavior and its tests are unchanged.
