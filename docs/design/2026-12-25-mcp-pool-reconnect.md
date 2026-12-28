# Automatic Reconnect for Pooled MCP Servers

[English](2026-12-25-mcp-pool-reconnect.md) | [简体中文](2026-12-25-mcp-pool-reconnect.zh-CN.md)

Status: Implemented (2026-12-25). Part of #21139. Builds on [the session bindings](2026-12-25-mcp-pool-session-bindings.md). Implements the reconnect backoff that [the transport pool design](f2-mcp-transport-pool.md) (§6.6) planned and the pool never got; the limits below replace the ones given there.

## Problem

In `qwen serve` and `qwen --acp`, sessions reach their MCP servers through a workspace pool. When a connection is lost there, nothing connects again: the sessions lose the server's tools until someone presses Reconnect. A server that restarts in two seconds is enough. The interactive TUI does not use the pool; its health monitor reconnects by itself.

- A session opened while a remote server is down never gets the server's tools.
- A local server on the 2025 protocol that is killed still shows as connected. The next call to it fails; only that call makes the session connect again (#22100).
- An event subscription stays "running" and receives nothing.

## Goals

- A session gets a lost server back without anyone's help, with its tools, and its event subscriptions go on.
- A session never gets a server back that it no longer wants.
- A server that is down for long costs few requests, whatever the number of sessions.
- A server that needs a person is not tried forever, as far as that can be told: a process that keeps dying, a login, missing access rights.

## Non-goals

- The TUI and its health monitor.
- Detecting a server that accepts connections and does not answer.
- Repeating a tool call that failed because the connection was lost.

## Design

### 1. A lost server is still wanted

A session's binding for a server name now also keeps its **target**: what the session asked for last. Losing the connection does not change it. Only a request does: disconnecting, disabling, removing or signing out of the server, closing the session, or asking for another server under the same name.

A wait for a reconnect belongs to the binding and ends with it. There is no separate rule for "cancel the reconnect when …": every request that ends the binding ends the wait in the same step. An attempt is an ordinary request through `bind`, so an attempt that finishes after the session changed its mind is discarded like any other late connect.

Asking again for the same server while it is down (Reconnect, a discovery pass) keeps the wait, in case that request fails as well. A Reconnect that arrives while an automatic attempt is running waits for that attempt and reports its result.

### 2. One timer per connection, in the pool

`McpPoolReconnects` keeps one record per connection identity (server name and configuration fingerprint): the sessions that wait, the number of attempts and one timer.

- When the timer fires, one session connects. While the server is down, the others would only repeat the failure. Once it has succeeded, all others follow at the same time.
- The next attempt is led by another session, because sessions can differ in how long they wait for a server.
- When any session gets a connection to the same server in another way (Reconnect, a new session), the waiting sessions follow at once, also while an attempt is still running for one of them. An event subscription ends 30 seconds after its server was connected for another session only, so they must not wait for their timer. This includes a session that starts to wait while others are following. A session that had followed already and lost the connection again waits for the timer: a server that drops one session after the other would otherwise be asked without a pause.
- `drainAll()` and `releaseSession()` end the waits. Timers do not keep the process alive.

An attempt asks the session's manager to restore the server, which first checks that it is still configured, enabled, approved and in a trusted folder. It checks again once the server is connected: when a folder stops being trusted, no request ends the binding.

### 3. When to try, and when to stop

| Transport | Delays                   | Attempts |
| --------- | ------------------------ | -------- |
| HTTP, SSE | 1 s, doubling up to 30 s | No limit |
| stdio     | 5 s                      | 3        |

- The count starts over when a connection is lost 30 seconds or more after the last attempt ended and no other session is still waiting for it. A process that dies right after each start is therefore started three more times and then left alone.
- A configuration without a URL starts its command, whatever else it sets, and counts as stdio.
- Three answers end the attempts for all sessions that wait for the connection: a 401 or 403; a login that is needed first (no token, a token that was revoked, credentials stored for another URL); and a refusal by the client budget. Another attempt changes none of them.
- Only the answer to a connection counts, that of a Reconnect included. While one Reconnect goes through the sessions, a refusal in one of them holds for all, even if another one then gets a temporary error.
- Two refusals do not count. The probe that finds out how to log in sends no token, so it is refused even with a valid login. For the same reason it is not sent when the connection used a stored login, or could not renew it just now: the server would be reported as needing a login that it has. And a single refused request on an established connection, such as reading one resource, says nothing about the connection.
- An authorization server that cannot be reached is not one of them. The server then answers 401 only because the token could not be refreshed just now. Whether it will ever answer again is not known, so a new login stays on offer next to Reconnect wherever one is stored.
- After the last attempt the server stays disconnected, as before. Reconnect and new sessions still work.

A refusal is recognized by the error's type and HTTP status. One place has to read text: the SSE transport reports a refused request only in its message, and that exact message is matched. Any other "401" in an error text, for example in a server name, means nothing.

### 4. What counts as lost

In the pool, an established connection whose transport closes is lost on every protocol. Outside the pool a 2025-protocol client keeps its status as before, because there the next call reconnects it.

A transport that closes while the server's tools are being listed makes the connect fail: what was listed until then is of no use. It is tried again, also if the server had refused one listing but offered something in another. If it had offered nothing, the refusal counts (section 5). An error that the client recovers from, such as one 503 during the listing, does not.

### 5. Listings that are refused

A server can accept the connection and refuse a listing. This changes the outcome of a connect in no case: if anything else was listed, the server is connected with that, as before. If nothing was, the connect fails, as before, and the error now names the refusal instead of only saying that nothing was found. That is what ends the attempts for a server whose access was withdrawn.

### 6. Servers that are down when a session starts

A remote server that cannot be reached when a session connects its servers is waited for in the same way, unless it needs a login. A stdio server that fails to start is not: its command is usually wrong or not installed. A server added at runtime is not either; that request reports its failure and is rolled back. If it had replaced a configured server of the same name, that one is connected again, and waited for if it is down.

### 7. What the model hears

The model learns about added and removed tools when the session's tool list is refreshed. If a refresh happened during the outage, for example after a failed Reconnect, the model was told that the tools are gone and must not be called. So an automatic reconnect refreshes the list as Reconnect does. Without a refresh in between, the model hears nothing new.

## Decisions

| #   | Question                          | Decision                                         | Why                                                                                                                                                                                   |
| --- | --------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Who decides whether to go on      | The session's binding                            | With a separate list of reasons to cancel, every request that can overlap an attempt needs a rule of its own, and a missing one brings back a server nobody wants.                    |
| 2   | Who retries                       | The pool, once per connection identity           | With one timer per session, sessions recover at different times, and a late event subscription would end.                                                                             |
| 3   | Reconnect inside `PoolEntry`      | No                                               | New sessions would attach to an entry without a connection. The terminal state of an entry is simple and well tested.                                                                 |
| 4   | Limit for remote servers          | None, instead of five attempts (31 s)            | A deployment or a sleeping laptop takes longer than 31 s. The TUI has no limit either. At 30 s intervals the cost is small.                                                           |
| 5   | Limit for stdio                   | Three attempts                                   | Each attempt starts processes. A server that dies three times in a row needs a person.                                                                                                |
| 6   | Failed listings after a reconnect | An automatic reconnect gives what Reconnect does | Treating a failed listing as a failed connect would take working tools away from servers that never offered the other lists, and would make automatic and manual reconnects disagree. |

## Risks

- **A remote server that can never work is tried for as long as a session wants it.** Examples are a wrong address, a 404 and a server that offers nothing. They look the same as a server that is down for a while. After the first minute this costs one attempt every 30 seconds per server, whatever the number of sessions.
- **All sessions connect at the same time when a server returns.** HTTP connections are not shared, so ten sessions open ten connections, as they do after Reconnect.
- **A server can come back without its tools.** If its tool listing keeps failing while its prompts or resources can be listed, it is connected without tools until it is reconnected. Reconnect gives the same result at that moment.
- **After a refusal nobody waits any more.** If a new session then connects, the earlier ones do not follow. Reconnect brings the server back in all of them.
- **Tools disappear during the outage and come back.** MCP tools are normally found through tool search, so the model's tool list does not change. A call during the outage fails with "not found".
- **A local server that was idle when it died is away for five seconds.** Calls fail during that time. Before, on the 2025 protocol, it showed as connected until a call failed, and the calls after that one worked.

## Verification

Measured with real `qwen --acp` processes, a scripted model and local MCP servers on macOS. Before is main, after is this change, both built from source. Two sessions share the server unless noted.

| Case                                                         | Before                                                               | After                                                                                                                      |
| ------------------------------------------------------------ | -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| HTTP server away for 12 s                                    | not connected 40 s after its return, calls fail with "not found"     | connected 2.3 s after its return; both event subscriptions deliver the event they missed                                   |
| Session opened during that outage                            | never gets the tools                                                 | has the tools, and the model is told                                                                                       |
| HTTP server on the 2025 protocol away for 2 s, one session   | tools stay away                                                      | tools are back                                                                                                             |
| stdio server on the 2025 protocol killed while idle          | shown as connected; the first call fails, the next 4 work            | shown as disconnected; back after 5 s without a call; a call after 3 s fails, the next 4 work                              |
| stdio server that exits 1.5 s after every start, one session | not started again                                                    | three more starts, then none                                                                                               |
| Address answers 401 or 403                                   | no attempt                                                           | one attempt, then none, also after the server is back; Reconnect brings it back (checked for 403)                          |
| Reconnect during the outage                                  | fails, tools stay away                                               | fails, then the server is connected without help, and the model, told that the tools were gone, is told that they are back |
| Server back, but its listings fail for another 6 s           | not connected 40 s after its return                                  | connected 10.2 s after its return, 4.2 s after its listings work                                                           |
| Server disabled, or signed out of, during the outage         | no connection                                                        | no connection, also after its return                                                                                       |
| One session closed during the outage, later the other one    | no connection                                                        | the other session goes on; none after it has closed                                                                        |
| Server that offers only events away for 12 s, 8 runs each    | stays connected; the missed event arrives 1 to 22 s after its return | the same, 2 to 16 s                                                                                                        |

Automated tests cover the pacing with a fake clock, sessions over the real pool with a faked MCP client, and real local HTTP and stdio servers on both protocols. A seeded random test mixes lost connections, refused and failing connects, restarts, Reconnect, disabling, signing out, replacing and closing in three sessions. It checks that every session gets back the server it wants, that none gets one it does not want, and that no connection, timer or budget slot is left at the end.

## Acceptance criteria

- Every case in the table above.
- With the server disabled, removed, replaced, signed out of or no longer approved, before or during an attempt, the session does not get it back.
- A session that closes during an outage is not kept. After the last session closes and after `drainAll()`, no timer is left.
- Reconnect during an outage, both successful and failed, leaves one connection per session and at most one timer.
- Discovery, Reconnect and runtime adds of a server that is up give the same result as before.
- TUI behavior and its tests are unchanged.
