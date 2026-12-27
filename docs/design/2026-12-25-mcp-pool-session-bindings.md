# MCP pool connections that follow a session's last request

[English](2026-12-25-mcp-pool-session-bindings.md) | [简体中文](2026-12-25-mcp-pool-session-bindings.zh-CN.md)

Status: Implemented (2026-12-25). Issue: #22113. Also fixes #22146 and #22208.

## Problem statement

Sessions of `qwen serve` (and every other ACP host) reach their MCP servers through a workspace pool. A connection attempt takes time, and while it runs the session can move on: the server is disconnected, disabled, removed, replaced by another configuration, or the session stops. On `main` the attempt still takes effect when it finishes:

- the tools of a server the session gave up appear and can be called;
- the tools of the server that replaced it disappear, or its registration is undone by the failure of the older attempt (#22208);
- the connection stays open after the session stopped, and nothing ever closes it; a local server's process keeps running;
- the limit on MCP servers is exceeded, or a slot stays taken by nothing;
- enabling a server that is already connected removes its tools (#22146);
- a sub-agent that finishes closes its parent's connection;
- the status all sessions share says "disconnected" for a server that works, and a failing tool call acts on it.

## Cause

The issue describes one ordering. The cause is wider: four pieces of state are kept **per server name**, each written by several parties that finish at arbitrary times, and none has an owner.

| State kept per name                                        | Written by                                                                                                                  |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| The session's tools, prompts and resources of the server   | Every acquire (inside the pool), every refresh, every release, several clean-up paths in the manager, and the tool registry |
| The session's seat on a pool entry                         | Keyed by session id, so two handles of one session share a seat and the release of the older one removes the newer one's    |
| The budget slot of the name                                | The pool and the manager, by name only, with no record of who still needs it                                                |
| The manager's connection, runtime configuration and status | The continuation of whichever operation finishes last                                                                       |

Each earlier fix added a marker for one ordering (a stop flag, a restore switch, an identity check, a mutex around discovery, a "has a sibling of this name" lookup). The orderings they do not cover are the bugs above.

## Goals: the invariants

For a session S (one `McpClientManager`), a server name N and the workspace pool P. "Settled" means no connection attempt of S is in flight.

- **I1 One owner of what a session shows.** The tools, prompts and resources registered in S under N are those of the connection S's binding for N holds, or none if it holds none. Nothing else adds or removes them.
- **I2 The last request wins.** Every operation on N asks for a target (the name and the fingerprint of its transport configuration, as a discovery pass would connect it) or for nothing. When settled, S holds a connection for N exactly when the last operation asked for a target and its attempt succeeded, and the connection is to that target. An attempt that a later operation replaced has no effect on S, whenever it finishes.
- **I3 A lease is held or released.** Every lease P handed to S is the one S's binding holds, or it is released. After `stop()` or `releaseSession(S)` S holds no lease, waits for none and gets none later.
- **I4 Isolation.** Nothing S does changes what another session shows or holds. An entry another session still leases stays open.
- **I5 No orphan.** A pool entry with no lease and nobody waiting for it is draining (timer armed) or closed.
- **I6 The budget is its holders.** The slot of N is reserved exactly while something needs it: a pool entry of N that the pool has not given up (a spawn in flight included), or a client that a session has of its own for a server added at runtime under N. Such a client holds the slot from the moment the session creates it to the moment the session drops it, connected or not. In `enforce` mode the number of reserved slots never exceeds the limit.
- **I7 Status is derived.** The status S reports for N is that of the client behind its binding, and disconnected when there is none. The status of N that all sessions share is written by the pool from the pool connections of N that a session holds or waits for: connected if one of them is, else connecting if one of them is, else disconnected. A connection the pool gave up, or one nobody holds, writes nothing.
- **I8 A failure undoes only its own work.** A failed attempt removes what it set up, and only if no newer operation on N happened since. The session then wants what its configuration says for N again: a configured pool server that a failed runtime add had shadowed is connected again.
- **I9 Nothing an attempt opens outlives it.** A transport, a local server process or a session on a remote server that an attempt opens is closed when the attempt is given up, also when it comes into being after that moment. Shutting the pool down returns when these are closed, or when its timeout has passed.

## Scope

In scope: everything that reaches a server through the pool — shared stdio and WebSocket entries and the per-session HTTP and SSE entries — for discovery, restore, runtime add and remove, disconnect, disable, enable, stop and session close; the workspace budget.

Clients a manager owns directly (SDK servers hosted by the ACP client, and every server when the pool is off) keep their own connect-and-register path, which the interactive CLI shares. They are hardened, not redesigned: a name is given up before the old client's close is awaited, a client that was disconnected while it discovered registers nothing, a newer client under the same name is never overwritten by an older request, and the slot of a runtime-added server goes with the client. I2, I4, I6, I8 and, for local processes, I9 are tested for them, including the handover of a name between a pooled and a directly owned server in both directions.

Out of scope, with reasons:

- **Moving directly owned clients onto bindings.** It is the natural next step but changes the path the interactive CLI uses. Two gaps remain until then, both as on `main`: a resource read that lazily connects an SDK server can connect it twice when it races a runtime add of the same name; and a directly owned client of a remote server that is given up during its handshake is closed at once, so a session the server opens for that handshake is left for the server to expire. The second one concerns the workspace's own manager, which does not use the pool, and managers without a pool.
- **One process-wide status per name for sessions that use the name differently.** The map holds one value per name. It is made true for the pool connections of a name (I7). When two sessions use one name and at least one of them has a client of its own for it (an SDK server), each such client still writes the value directly, so the value can describe the other session's server. The per-session status is true in every case.
- **Automatic reconnect of a lost pooled connection.** It builds on `bind` and comes afterwards. A connection that a failing tool call finds lost is repaired, see below.
- **One budget for both modes.** The per-session budget of a manager without a pool and the workspace budget stay two mechanisms.

## Design

### Pool: independent leases, projection as a separate step

- `acquire` returns a **lease**. An entry tracks a set of leases, not session ids; releasing a lease removes that lease only. A sub-agent that shares its parent's session id therefore holds a lease of its own.
- Acquiring registers nothing. `lease.project()` applies the entry's snapshot to the session and subscribes the lease's view to later refreshes; calling it again re-applies. Releasing an unprojected lease touches no registry.
- `acquire` takes an abort signal. Aborting ends the wait at once. What happens to a spawn when the last acquire waiting for it leaves depends on whether it has published its entry. Before that, the spawn is abandoned inside the abort itself: it can no longer be joined and its slot is free before the caller's next statement runs. After that, the entry is treated like any other without a lease: a shared one starts its grace period and keeps its slot until it closes or another server needs the slot, a per-session one closes at once. For an abandoned spawn, a local process is stopped at once; a remote handshake runs to its end within its own timeout and is then closed, because only the client that completes the handshake can end the session the server opened for it. In both cases the client is closed again once the handshake has settled. Creating a transport is itself asynchronous, so a close can arrive before there is anything to close: the client does not start a transport that was created after it was closed, and closes it instead.
- `drainAll` ends every wait, then waits, within its timeout, for the attempts and closes that are still running, those of connections the pool has already given up included, and only then closes the entries that are left.
- The pool writes the process-wide status of a name. An entry counts in it from the start of its spawn until the last lease is released or the pool gives it up; at either moment the status is written once, in the same step. An entry that waits in its grace period, and a client the pool gave up, write nothing later. While an entry connects or restarts its client is muted and the pool writes for it, so the status stays "connected" as long as another connection of the name works.
- `releaseSession(id)` releases the session's leases and ends its waits. The id is not marked dead: a session loaded again under the same id acquires as usual.
- `WorkspaceMcpBudget` records **holders** per name (`hold(name, holder)`, `drop(name, holder)`); the slot is reserved while the set is non-empty. An entry is a holder from the start of its spawn until it closes; a manager is the holder for a client it owns directly. When a request would be refused, the pool first closes idle entries (draining, no lease) whose close frees a slot.

### Manager: one binding per server name

`McpPoolBindings` holds the session's leases. Per name it keeps a generation, the held connection and the pending attempt.

- `bind(name, config)`: a held connection to the same target only refreshes its per-session configuration; a pending attempt for the same target is joined; anything else bumps the generation, releases the held lease, aborts the pending attempt and starts a new one, all before the first `await`. When an attempt finishes and is no longer the binding's attempt, it releases its lease unprojected and reports `superseded`.
- `unbind(name)`: bump the generation, release, abort.
- `close()`: unbind everything, for good.
- A terminal event of the entry lets go of the lease the binding still holds.

The manager states what it wants and never applies an attempt's result itself:

- A discovery pass reads the configuration and applies the whole wanted set synchronously, then waits for the outcomes. There is no mutex; overlapping passes cannot interleave their decisions and the later one sees the later configuration. A full pass, and a discovery of one named server, re-project the connections they keep, so enabling a connected server keeps its tools.
- Runtime add writes the configuration and binds the connection a discovery pass would ask for: a local server without a working directory runs in the session's, so the next pass finds the connection it wants. On failure it rolls back only if the generation is still its own, and then binds what the configuration now says for the name; a request that was replaced reports an error and undoes nothing. Two identical adds share one attempt.
- Remove, disconnect and disable unbind, and clear everything kept by name, before their first `await`.
- `stop()` closes the bindings. It is terminal and no longer waits for a discovery pass.
- A client of the session's own is dropped in one place, which also drops the slot it held. A session that creates such a client for a runtime-added server (add, enable, discovery, a resource read) takes the slot first and creates nothing when the limit is full.
- When a session gives a name up, it removes the process-wide status only if the pool has no connection in use for the name; otherwise the pool writes what those connections say.

### Tool calls: repair of the connection a call lost

A tool call remembers the connection it was sent on. An entry gets a new one each time it connects, because it keeps its SDK client across a restart and the client alone cannot tell the old connection from the new one.

- A call that the server answered with an error repairs nothing: the connection works, and a restart would end the calls other sessions have in progress on it. The exception is an HTTP or SSE server that answers that it no longer knows the session of the connection. A stdio server has no such session, so there the same words come from the application.
- Whether the connection is lost is read from the connection itself, not from the process-wide status of the name.
- The repair runs in the session of the call. It does nothing unless the session still wants the server the call went to. It binds that server, which acquires it again if the pool dropped it, and restarts the entry only if the entry has not connected since. Calls that fail together share one restart.
- Afterwards the configuration is read and bound again, since it may have changed while the entry connected. Filters, trust, a disabled server and a replaced one therefore apply before the call looks for its tool.
- The call is sent again only if the session still has the tool and the call may be repeated: a read-only or idempotent tool of a server the user trusts, without an invocation guard, which authorizes one attempt.
- A call to a server hosted by the session's client that was replaced by a pool server neither restarts the replacement nor is sent to it.

## Decisions and alternatives

- **A cancel signal the pool checks right before it registers** (the proposal in the issue) was rejected. Other work runs between the pool's registration and the caller's continuation, so a replacement in that gap still lets the late handle's release wipe the name, and seats keyed by session id would still let two handles of one session destroy each other. It needs a rule per ordering.
- **The pool owning the per-session, per-name slot** was rejected: the manager still needs its own generation for the configuration rollback and for directly owned clients, which would make two owners again.
- **Keeping the old connection until its replacement connects** is a behaviour change nobody asked for; replace stays "release, then connect".
- **Queueing operations per name** is correct but makes a remove wait behind a hung connect.
- **Leaving the budget as it is** makes I6 impossible: remove and a failed add free a slot an open connection still needs.
- **A session's client that is down keeps its slot.** A client that failed to reconnect stays the session's and reconnects on the next read. Freeing its slot would let another server in, and the reconnect would then exceed the limit; a test shows that order on `main`.
- **Terminal `stop()`.** On `main` a later discovery pass re-enabled a stopped manager. Every caller of `stop()` disposes the configuration or the per-agent registry afterwards, so no pool-mode path uses a manager after stopping it.

## Observable changes

1. A runtime add that a newer request for the same name replaced (another add with a different configuration, a remove, a disconnect, a disable, a stop) now fails with the spawn-failed error and the text "the request was replaced by a newer one for MCP server '<name>'". On `main` it could report success for a server the session no longer has, or report the real connection failure after undoing the newer add.
2. A slot is freed when the last user gives the server up, not when one session removes it. At the limit, adding another server while a second session still uses the removed one is refused ("Adding '<name>' would exceed workspace MCP budget", or the budget-exhausted refusal during discovery). On `main` the add was accepted and the limit exceeded.
3. A connection nobody uses any more (in its 30 s grace period) gives up its slot at once when another server needs it. On `main` the slot was either freed too early or blocked the new server for the grace period, depending on the path.
4. `stop()` returns without waiting up to 5 s for a running discovery, and a stopped manager never connects again.
5. Enabling a server that is connected keeps its tools, prompts and resources (#22146); a full rediscovery shows them again.
6. A failing older add no longer removes the configuration, tools, status or slot of a newer add (#22208). Two identical concurrent adds open one connection instead of two.
7. Restarting a server that is still connecting reports `restarted: false` with the reason "the server is still connecting" instead of starting a second connection.
8. Disabling takes effect at once: a request that arrives while the old connection still closes sees the server as disabled.
9. Reading a resource of a pooled server whose connection is down for a moment (during a restart) reports "pool entry disconnected; retry after discovery" and keeps the session's connection; on `main` the read dropped it. When the session has no connection to a configured pool server, the read connects through the pool; on `main` it opened a private connection that the pool and the limit did not know.
10. After a refused server gets its slot, it is no longer listed as refused.
11. A client-hosted server added at runtime holds its slot while the session has a client for it, and every session that has one counts, a session that inherited the server included. Disabling or disconnecting the server frees the slot; enabling it, or reading one of its resources, takes a slot again. When the limit is full by then, the enable connects nothing and the server is listed as refused for the budget, and the read fails with the budget error. A client that is down but still the session's keeps the slot. On `main` the slot of such a server was, depending on the order, given up while the server was in use, or left behind after the last session was gone.
12. Shutting the pool down waits, within its timeout (10 s by default), for connection attempts and closes that are still running, and requests that wait for a connection fail with "MCP connection attempt for '<name>' was cancelled". On `main` it could return while a server process was still being started.
13. A connect that is given up before its transport exists starts no server process and fails with "Connection closed".
14. The discovery pass after a runtime add of a local server without a working directory keeps the connection. On `main` it reconnected the server once.
15. A failed runtime add over a configured server of the same name leaves the configured server connected: it is connected again in the background. On `main` it stayed away until the next discovery pass, or for good.
16. The process-wide status of a name stays "connected" while a session uses a pool connection of that name: a connection that was replaced and closes or fails later, and another session that removes, disables or disconnects the server, no longer set it to "disconnected". A failing call of a working tool therefore reports the server's own error instead of "MCP tool execution may have completed before the connection failed". When the last session lets go of a pool connection, the status reads "disconnected" at once, not after the grace period.

## Validation

- Scenario tests over the real pool, budget, managers and registries with a faked MCP client whose connects can be held and released in any order, and whose transport creation can take time: 89 tests in two files; 80 of them fail on `main`.
- Real child processes through the real client and transport: a remove, disable, stop or replace that arrives 0–12 microtasks, one turn of the event loop, or 5 and 60 ms after the add, and a shutdown during the start; 47 tests, 44 of them fail on `main`. They are skipped on Windows.
- A seeded random test: sequences of 2–8 operations (add of three targets, remove, disconnect, disable, enable, incremental and full discovery, restore, resource read, restart, session close) over two sessions at a limit of 2. Requests follow each other after 0–3 turns of the event loop or 0–12 microtasks; creating a transport takes 0–3 turns; connects take 0–4 turns and sometimes fail. After each sequence the invariants are checked: what each session shows, that a session shows the server it last asked for unless a connect to it failed, connections and server processes against what is held, the shared status against the sessions that show tools, and the slots; then again after one more discovery, then after every session ended. 300 seeds run in the suite. 6000 seeds: 0 sequences with a violation; on `main` 2695 sequences.
- Real `qwen --acp` processes against real stdio and HTTP servers: remove, replace and remove-then-add while connecting; concurrent adds of which the older fails; enable on a connected server; the limit with one and two sessions.

## Follow-ups

- Move directly owned clients (SDK servers) onto bindings, which closes the gaps named under Scope and lets the process-wide status follow them as well.
- Build automatic reconnect on `bind`.
