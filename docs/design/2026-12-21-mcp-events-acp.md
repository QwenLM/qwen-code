# MCP Events in ACP Sessions

[English](2026-12-21-mcp-events-acp.md) | [简体中文](2026-12-21-mcp-events-acp.zh-CN.md)

Status: implemented in this change. Tracking issue: #21139 (step P3). Builds on the interactive TUI version, [MCP Events in the Interactive TUI](2026-12-20-mcp-events.md). Code references are to `main` at `6e4c094`.

## Problem

MCP Events (P2, #21630) work only in the interactive TUI. ACP sessions — the `qwen serve` daemon with Web Shell, and IDE clients that start `qwen --acp` — cannot subscribe, and they could not deliver an event notice even if they could: ACP drops every notice of a task that is still running. Event sources are mostly remote services, and the daemon is where long-lived sessions run, so this is the surface where events matter most.

## Current behavior

- **The gate.** `isMcpEventsActive` turns Events on only when `experimental.mcpEvents` is set and the session resolves to the interactive mode. ACP, stream-json and headless sessions get no Events tools, and their MCP clients declare no Events support.
- **Notices in ACP.** The ACP session's monitor notification callback returns early for `status: 'running'` (since #4358, without a stated reason). A subscription's "N unread" notice is such a running notice, so it never reaches the queue. Terminal notices (a subscription that ended) are delivered.
- **Notice policy is spread out.** The queue cap and eviction order are already shared in core (`core/agents/background-notification-queue.ts`: cap 20, interim monitor pulses evicted first, dropped-notice summary). Which notices a surface delivers, and how fast interim ones may start turns, is decided in each surface: the TUI gates turns led by interim monitor pulses to one per 10 s (`INTERIM_MONITOR_MIN_TURN_INTERVAL_MS`, #10818) and drains queued pulses as one batch; ACP drops interim pulses; stream-json and headless deliver them without a gate.
- **ACP drains notices one at a time.** Each queued notification becomes its own turn, because each carries task metadata used in the response `_meta`.
- **The daemon's connection pool.** The daemon runs MCP connections through a pool unless `--no-mcp-pool` is set or the shell sandbox is on. By default it shares stdio and websocket connections between the sessions of the workspace that use the same server configuration (`POOLED_TRANSPORTS_DEFAULT`); HTTP and SSE connections go through the pool's unpooled path, one per session. Both kinds are pool entries, and the session holds a handle that reports `disconnected`, `reconnected` and `failed` events; a restart disconnects and reconnects the same `McpClient`.
  - A shared connection's `McpClient` gets a placeholder tool registry, so it never carries the Events extension.
  - An unpooled connection's `McpClient` gets the session's tool registry, so it would carry the extension once the gate allows it.
  - `McpClientManager.getEventsClients()` reads only the manager's own clients and misses both kinds of pool handle.
- **Task list.** The ACP task snapshot reports subscriptions as plain monitors; the `source` tag that the TUI uses is not forwarded, so Web Shell would show them as shell monitors.

## Goals

- In ACP sessions with the setting on, the model can list event types, subscribe with a person's approval, be woken when events arrive, read them and stop, with the same tools, limits and approval rules as in the TUI.
- Background notices have one policy, written down once in core, that every surface applies.
- Subscriptions work on shared and unpooled connections and survive a reconnect. Shared connections require Events to be enabled in the ACP process's startup settings as well as in the session settings.

## Non-goals

- Stream-json SDK sessions and one-shot headless runs. They resolve to the ACP interaction mode in prompts, but they are not ACP sessions here and stay without Events.
- Delivering the interim pulses of ordinary `monitor` tasks in ACP (see Open questions).
- Cursors kept across restarts, admin policy, hooks, event-list changes, webhooks, telemetry (P4).
- Exposing the setting in the Web Shell settings page.

## Design

### 1. The gate

`isMcpEventsActive` becomes: the setting is on, and the session is either the interactive TUI or an ACP session (`getExperimentalZedIntegration()` is true). A stream-json session is excluded explicitly, because `resolveInteractionMode` reports it as ACP too. The rule stays in one function, so tool registration, the tool registry's `mcpEvents` flag and the setting's documentation follow it together. The setting's description changes from "in the interactive terminal UI" to "in the interactive terminal UI and in ACP sessions (daemon, Web Shell, IDE)".

### 2. One notice policy in core

A small core module next to the admission rule says, for each kind of background notice, what a surface does with it:

| Notice                                             | Deliver | Interim turn gate (10 s) | Coalesce while queued                         |
| -------------------------------------------------- | ------- | ------------------------ | --------------------------------------------- |
| Terminal notice of any task                        | yes     | no                       | no                                            |
| MCP Events notice (`source.type: mcp_events`), ACP | yes     | yes                      | newest replaces the queued one                |
| MCP Events notice, TUI                             | yes     | yes                      | no (the TUI drains queued notices as a batch) |
| Interim pulse of a `monitor` task, TUI             | yes     | yes                      | no                                            |
| Interim pulse of a `monitor` task, ACP             | no      | —                        | —                                             |

The module (`core/agents/background-notice-policy.ts`) exports the 10 s interval and the wait that the TUI hook had, moved without change, plus `backgroundNoticePolicy(surface, notice)` for the TUI and ACP. The TUI keeps its behavior; it reads its gate decision, the interval and the wait from core. Stream-json and headless keep their own handling, which delivers interim notices without a gate; they get no Events (non-goals), so this change leaves them alone.

An Events notice carries only a description and an unread count, so a newer one makes a queued one obsolete. Coalescing keeps one queued notice per subscription. This matters in ACP, which turns each queued notice into its own turn.

### 3. Delivery in ACP

The ACP monitor callback asks the policy instead of returning on every running notice:

- An Events notice is queued as an interim monitor notice of that task. If a notice of the same subscription is already queued, it is replaced in place, keeping its position.
- The 10 s gate is part of picking the next queued notice: when that notice is interim and the interval since the last interim turn has not passed, nothing is picked, so no drain path starts a turn or loops, and a timer asks for a drain when the interval ends. Taking an interim notice off the queue starts the interval. Terminal notices and other kinds are never held themselves, but one queued behind a held notice waits with it, as in the TUI, so a subscription's end still comes after its last notice.
- The queue cap, eviction order and dropped-notice summary stay as they are; an Events notice counts as an interim pulse there, so it is evicted before any terminal result.

### 4. The daemon's connection pool

- **Declaring Events.** Shared connections take `experimental.mcpEvents` from the ACP process's startup `Config` through the pool's placeholder tool registry, which still throws on registration. Unpooled connections use the session's tool registry. If Events is enabled only in a different workspace opened by the session, the session can register both Events tools while the shared connection still has Events disabled.
- **Finding a session's Events client.** `getEventsClients()` also returns the Events clients of the session's pool handles, shared or unpooled, keyed by server name.
- **Subscriptions on a shared connection.** Subscriptions stay per session: each session has its own `McpEventSubscriptions`, and each subscription is one SDK subscription on the shared Events client. A session that ends cancels its own subscriptions only.
- **Reconnect.** Pool entries publish their status in the process-wide status map, and the pool itself watches that map to notice a dropped connection. Subscriptions keep following it, as in P2: a disconnect waits, a reconnect subscribes again from the cursor. A pool restart reconnects the same `McpClient`. If an entry fails and the session acquires a new one, the subscription continues only when the new connection has the same configuration: the approval is tied to `connectionId`, a fingerprint of the server's configuration. The new entry reports its connection before the session holds the new handle, so a reported connection that the session does not hold yet is not taken as one without Events: the subscription checks again for up to 30 s, then ends with "reconnected without events". The same wait covers unpooled connections: each session has its own, the status map is keyed by server name, and the session that reconnects first reports the status for all of them. A subscription therefore checks whether its own session's connection is up before it concludes that the server has no Events. An earlier draft had subscriptions follow the session's pool handle instead; that would have duplicated what the status map already gives, for no case the map gets wrong in one daemon.
- The Events declaration is set when a pool entry is created. Changing the startup setting requires restarting the process that owns the pool (`qwen serve` or `qwen --acp`).

### 5. Approval

`subscribe_mcp_event` asks through ACP's permission request, which Web Shell and IDE clients show as a dialog. The tool already hides "always allow" (`hideAlwaysAllow`), and the ACP permission options honor it. Subscribing is refused in YOLO and plan mode, and a switch to YOLO stops every subscription of the session, as in P2. It is also refused before the dialog when the server offers no Events on its current connection, for example while it is down; before, the dialog appeared and the call then failed as if it had not been approved.

### 6. Task list

The ACP task snapshot forwards a monitor's optional `source` (`{ type: 'mcp_events', server, event }`), and the SDK's monitor task status type gains the same optional field. Web Shell labels such a task as an MCP event subscription instead of a shell monitor.

## Decisions

| #   | Question                      | Decision                                                                                           | Reason                                                                                                                          |
| --- | ----------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Where the notice policy lives | One core module used by every surface                                                              | The rules for which notices start turns were spread over three surfaces; Events add a kind that every surface must treat alike. |
| 2   | Turn rate in ACP              | The TUI's 10 s interim gate, moved to core, applies in ACP                                         | Events can arrive in bursts; the gate is the existing answer to the same problem in the TUI.                                    |
| 3   | Pooled connections            | Declare Events on shared pool connections too; subscriptions per session; resubscribe on reconnect | Keeping Events servers out of the pool would cost those servers their shared connection.                                        |
| 4   | Approval                      | ACP permission request; YOLO and plan rules unchanged                                              | Web Shell and IDE already show these dialogs; an event can start agent work while nobody watches.                               |
| 5   | Scope                         | ACP sessions only; stream-json later                                                               | ACP is where long-lived sessions run; stream-json has its own notice path and is a separate change.                             |

## Effect on existing paths

- **Setting off (the default):** no change. The policy module returns today's behavior for every existing notice kind, and tests pin each row.
- **TUI:** no behavior change; the interval and wait function move to core.
- **ACP, session setting on:** two more tools. Events notices start turns, at most once every 10 s when an Events notice leads the queue.
- **ACP, ordinary monitors:** unchanged — interim pulses are still dropped.
- **Pool:** a shared entry declares Events for every session that shares it when the setting is on at process startup. Unpooled HTTP and SSE connections declare Events according to the session settings.

## Risks

- **One session affecting another on a shared connection.** Sessions do not close a shared connection; the pool owns its lifetime. A session's subscriptions end only through their own task stop, the session's end, or a lost connection that does not come back with the same configuration.
- **Server-side limits on subscriptions per connection.** Several sessions subscribing on one shared connection add up. A refused subscription is reported to the model as the tool's error, as in P2.
- **ACP queue starvation.** Coalescing keeps one Events notice per subscription and the cap stays 20, so a busy subscription cannot fill the queue.

## Validation

- **Policy module:** a table test for every row, including that today's notice kinds keep their behavior on each surface.
- **ACP session:** an Events notice is queued while a plain running monitor pulse is still dropped; a second notice of the same subscription replaces the first; the drain holds an interim notice for the rest of the 10 s and then delivers it; terminal notices are not held.
- **Gate:** active in the TUI and in ACP; inactive in stream-json, headless and with the setting off; agent registries never carry Events (#21705).
- **Pool:** a shared connection declares Events only when active; `getEventsClients()` returns the clients of pool handles. Subscribing again from the cursor after a reconnect of the same client is P2's loopback test; a subscription waits for a connection the session takes up late, and ends when it never does. The pool reconnect and two sessions on one shared connection are E2E cases.
- **Task snapshot:** the `source` field reaches the SDK type and Web Shell's label.
- **E2E:** a real daemon with an isolated HOME and a scripted 2026-07-28 HTTP server that offers events: subscribe from Web Shell (approval dialog), receive a notice turn, read, restart the server and see the subscription continue, stop it from the task list.

## Acceptance criteria

- A Web Shell session with Events enabled can subscribe after approval, wake up and read events, and continue its subscription after a server restart. Shared stdio also requires the setting in the ACP process's startup settings. For unpooled HTTP, the session setting is sufficient.
- With Events disabled in both the ACP process's startup settings and the session settings, the daemon and Web Shell behave as before, and no connection declares Events.
- The TUI behaves as before.

## Open questions

- Should ACP also deliver the interim pulses of ordinary `monitor` tasks, now that a gate is available in core? This design keeps today's behavior; changing it is one row in the policy table, but ACP drains one notice per turn, so it would also need batching or coalescing of pulses.
