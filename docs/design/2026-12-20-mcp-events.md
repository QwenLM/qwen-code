# MCP Events in the Interactive TUI

[English](2026-12-20-mcp-events.md) | [简体中文](2026-12-20-mcp-events.zh-CN.md)

Status: implemented in #21630, behind `experimental.mcpEvents` (off by default), in the interactive TUI only. Tracking issue: #21139 (step P2).

## Problem

An MCP server can tell a client that something happened: a build failed, an issue was opened, a message arrived. The MCP Events extension (SEP-3415, `io.modelcontextprotocol/events`) defines how a client lists a server's event types, subscribes to one and receives its events. Qwen Code cannot use it. An agent that wants to react to such changes has to call a tool again and again, or the user has to tell it.

## Current behavior

- The core MCP client uses `@modelcontextprotocol/client` 2.6.0. It declares one extension, MCP Apps, and no Events extension.
- A server negotiates the 2026-07-28 protocol only when its configuration sets `versionNegotiation: "auto"` (stdio and Streamable HTTP). Events exist only on that protocol.
- On 2026-07-28 connections the client's `onerror` is recorded and logged, and does not change the server status. A closed transport, or a listen stream that cannot be reopened, marks the server disconnected; the health check then reconnects it.
- Background work that can wake an idle session is a task in one of the task registries. `MonitorRegistry` holds `monitor` tasks: each event of a running monitor becomes an interim notice, and the interactive TUI starts a turn for it when the session is idle. An ACP session drops the notices of a running monitor.

## What the SDK does

Measured on 2026-12-20 with the SDK 2.6.0 client against an SDK 2.6.0 server, over stdio and Streamable HTTP.

| Question                                                 | Result                                                                                                                                                                                    |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Does the extension coexist with the MCP Apps capability? | Yes. Both are declared. Without the extension instance, Events is not declared.                                                                                                           |
| Which connections support it?                            | Only 2026-07-28 connections whose server advertises the extension. Elsewhere `subscribe()` fails at once with `CAPABILITY_NOT_SUPPORTED`.                                                 |
| How long does `subscribe()` take?                        | 5–25 ms over HTTP, about 300 ms for the first one over stdio. It prefers push and falls back to poll.                                                                                     |
| A push stream the server never answers                   | `subscribe()` waits 60 s (the request timeout), then uses poll. It accepts no timeout or abort signal.                                                                                    |
| The HTTP server is down for 70 s                         | No subscription ends. The SDK retries inside each subscription, at most 30 s apart, and reports failures to `onerror` (about 30 calls). After the restart, delivery resumes by itself.    |
| The transport closes (stdio process exits, `close()`)    | Every subscription ends with `CONNECTION_CLOSED`. After a new `connect()`, `subscribe({ cursor })` replays what was missed.                                                               |
| The consumer does not read while 2,500 events arrive     | Nothing is lost for an event type with a cursor. The SDK queues at most 1,000 events per subscription and resumes from the cursor. For a type without a cursor, `onGap` reports the loss. |
| Duplicates and cursors                                   | The SDK drops repeated `eventId`s and exposes the cursor that is safe to keep.                                                                                                            |
| Refusals                                                 | `EventsError` with a `kind`: `invalidParams`, `notFound`, `forbidden`, `resourceExhausted`, `unsupported`.                                                                                |

## Goals

- In the interactive TUI, the model can list a server's event types, subscribe to one with the user's approval, be woken when events arrive, read them, and stop.
- With the switch off (the default), nothing changes: no extension, no capability, no tools, no subscription code runs.
- Event data, which comes from third parties, reaches the model only as a tool result with a size limit.

## Non-goals

- Headless runs (`-p`), stream-json SDK sessions and ACP sessions (daemon, Web Shell, IDE). They need the notice path of P3.
- Webhook delivery. A local CLI has no public callback address.
- Keeping cursors across sessions or restarts.
- Subscriptions made by subagents, hooks on events, and `notifications/events/list_changed`.
- An allow rule that approves subscriptions without a person.

## Design

### 1. The switch

A new setting, `experimental.mcpEvents` (boolean, default `false`, requires a restart). Events are active in a session only when the setting is on **and** the session is the interactive TUI (`resolveInteractionMode()` returns `interactive`). Everything below applies only then.

### 2. Protocol

`McpClient` passes an `EventsClientExtension` to the SDK client it creates, and exposes it. Other callers of the client factory (`qwen mcp list`, the exported connect helper) pass nothing. No webhook is configured, so the SDK chooses between push and poll.

A server may offer nothing but events. Discovery otherwise treats a server without tools, prompts and resources as failed. While Events are active, a server that advertises the extension stays connected with nothing registered. This holds only when all three listings came back empty: a listing that failed also looks empty, so a server whose listing fails still counts as failed. Where Events are not active, such a server has nothing to offer and still counts as failed.

Qwen Code writes no Events protocol code: listing, delivery, retries, duplicates and cursors are the SDK's.

### 3. Subscriptions

A session-level module, `packages/core/src/mcp/events/event-subscriptions.ts`, owns the subscriptions of the session. Each subscription has a server name, an event name, arguments, a one-line description written by the model, an unread buffer and the last cursor.

- **Reading from the SDK.** One loop per subscription takes events from the SDK and puts them in the unread buffer. The buffer holds at most 200 events or 256 KiB. When it is full, the loop stops taking events until the model reads. The SDK then holds up to 1,000 more and resumes from the cursor, so a type with a cursor loses nothing.
- **Gaps.** When the SDK reports a gap, the next notice and the next read say that events may have been missed and that the model can check the current state with the server's tools.
- **Closed connection.** When the loop ends with `CONNECTION_CLOSED`, the subscription waits. When the server is connected again, it subscribes again with the kept cursor, on the server's current client. It ends when the server is removed or disabled, or when the server reconnects without Events.
- **Other endings.** A refusal by the server, an authorization failure, the server ending the stream, the deadline, a stop, or the notice limit ends the subscription with one final notice that names the reason. Unread events stay readable after the subscription ends, except after a stop by the user or the model, a switch to YOLO, or when the server is removed, disabled or changed.
- **Limits.** At most 8 subscriptions per session. An optional deadline (`timeout_ms`, at most 24 hours). A subscription stops after 100 notices. Since 2026-12-28, the notices of a session also [pause after 20](2026-12-28-mcp-events-unattended-limit.md) without a message from a person.
- **Mode change.** When the approval mode changes to YOLO, every subscription stops with a final notice.
- **Session end.** Subscriptions are cancelled with the registry's other tasks.

### 4. Tasks and notices

Each subscription is a task in `MonitorRegistry`, so the task list, `task_stop` and the delivery of notices already work. `MonitorRegistry` gets three additions; the `monitor` tool does not use them and behaves as before.

- **No idle timeout.** `idleTimeoutMs: 0` means that no idle timer runs. A subscription can be silent for a long time.
- **A source.** An optional `source: { type: 'mcp_events', server, event }` on the task. The task list shows such a task as an MCP event subscription. `command` holds a readable label, `MCP events: <server> / <event>`.
- **A notice written by the caller.** A new method sends an interim notice whose text and count the caller supplies. It counts toward `maxEvents` and stores no event line.

A notice contains the description given at subscription time and the number of unread events. It contains nothing the server sent.

- A notice is sent when the unread count goes from zero to non-zero.
- While events stay unread, a notice with the current count is sent again every 60 s. The notice queue (20 entries) evicts interim notices when it is full, so one notice alone could be lost.
- The TUI already starts at most one turn every 10 s for interim monitor notices.

### 5. Tools

| Tool                  | Kind         | What it does                                                                                                                                                                                                                                    |
| --------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mcp_events`          | read-only    | `action: "list"` (optional `server`): event types with name, description, arguments schema, payload schema and delivery modes, each shortened, after a line that marks them as untrusted. `action: "read"`: unread events of all subscriptions. |
| `subscribe_mcp_event` | side effects | Arguments: `server`, `event`, `arguments`, `description`, optional `timeout_ms`. Asks the user, subscribes, and returns the task id. The server validates the arguments; its refusal is the tool's result.                                      |

- **`read`.** Returns up to 50 events or 32 KiB of event data per call, grouped by subscription. Each read advances the starting position by one task in the shared monitor registry. Ordinary monitors and retained finished tasks count, so two consecutive reads can start with events from the same subscription. Each page counts the external-data warning, boundaries and unread count toward the tool's character and line limits. Each event occupies one JSON line. If a single event cannot fit on an empty page, successive reads return marked parts of its JSON and the event stays unread until the last part is delivered.
- **`list`.** Names accepted by `subscribe_mcp_event` are returned in full. A server without Events is listed as not supporting it, with a hint: a stdio or `httpUrl` server may need `versionNegotiation: "auto"`.
- **Stop.** `task_stop` with the task id.
- **Cancelling.** If the user cancels the tool call while `subscribe()` waits, the tool returns at once and cancels the subscription when the SDK later returns it.
- **Registration.** Both tools are registered only when Events are active (section 1) and not for subagents.

### 6. Approval

- `subscribe_mcp_event` declares `requiresUserInteraction()`, so a person confirms every subscription in every mode that can ask. No allow rule and no automatic mode skips it.
- The confirmation shows the server, the event, the arguments and the description, and states that arriving events start turns that run with the current permissions.
- In YOLO the tool refuses, with the reason. Section 3 covers a later switch to YOLO.
- In plan mode the model can list and read, and cannot subscribe.

Reason: an event can start agent work while nobody watches, and its data comes from third parties.

## Decisions

| #   | Topic                          | Decision                                             | Reason                                                                                                                                                         |
| --- | ------------------------------ | ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Scope                          | Interactive TUI only                                 | It is the only surface that delivers the notices of a running monitor.                                                                                         |
| 2   | Protocol code                  | The SDK's client                                     | The foundation design configures the SDK and does not implement the protocol again.                                                                            |
| 3   | Task model                     | `MonitorRegistry`, three additions                   | A fifth registry would need wiring in every surface and in two files that must not grow.                                                                       |
| 4   | What a notice carries          | Description and count; data through `read`           | An evicted notice loses nothing. Third-party text in a notice turn carries more injection risk than a tool result. A burst costs one notice and one read.      |
| 5   | A full unread buffer           | Stop taking events; the SDK resumes from the cursor  | Measured: nothing is lost for a type with a cursor. The earlier plan (unsubscribe, final notice, subscribe again) needs a second approval for the same result. |
| 6   | Duplicates                     | Left to the SDK                                      | The SDK already drops repeated `eventId`s.                                                                                                                     |
| 7   | Closed connection              | Wait for the server, subscribe again with the cursor | Only `CONNECTION_CLOSED` ends a subscription that the SDK cannot repair. An HTTP outage is retried by the SDK.                                                 |
| 8   | YOLO                           | Refuse; stop on a switch to YOLO                     | Decided in #21139.                                                                                                                                             |
| 9   | Subagents                      | Neither tool                                         | The first version keeps subscriptions with the main agent, and listing alone gives a subagent nothing to act on.                                               |
| 10  | Argument check                 | By the server only                                   | The server must check anyway, and its message reaches the model. A second check in the client could disagree with it.                                          |
| 11  | The switch in project settings | Honored like any setting                             | Each subscription still needs a person's confirmation, and a project's MCP servers need approval before they connect.                                          |

## Files affected

- New: `packages/core/src/mcp/events/` (the subscription module and the two tools), a settings schema module for the switch.
- `packages/core/src/tools/mcp-client.ts`: pass and expose the extension. The tool registry carries the switch to it, and the client manager returns the Events clients by server name.
- `packages/core/src/services/monitorRegistry.ts`: the three additions.
- `packages/core/src/config/config.ts` and the settings schema: the switch and the tool registration. Both files are over 5,000 lines and must not grow; new logic goes into the new modules, and the registration of the structured-output tool moves to its own module to make room.
- The tool exclusion lists of subagents and teammates, and the tool classification of workspace agents: both tools are excluded.
- The TUI task list: the label of a subscription task.
- `docs/users/features/mcp.md`: a section on Events.

## Risks

- **Unattended work.** A subscription starts turns while the user is away. The confirmation, the refusal in YOLO, the notice limits and the 10 s minimum between interim turns bound it.
- **Injection.** Event data is third-party text. It arrives only as a tool result inside a data boundary, with a size limit.
- **Slow subscribe.** Behind a host that buffers responses, `subscribe()` takes 60 s before it uses poll. The tool call can be cancelled.
- **Error noise.** During an outage the SDK reports many errors. On 2026-07-28 connections they are logged and recorded only, so `/mcp` can show an old error for a connected server.
- **HTTP outages.** A server that declares list changes is marked disconnected after about 7 s without its listen stream and reconnected by the health check. Its subscriptions are made again with their cursors; a type without a cursor reports a gap.
- **Shared limits.** Subscriptions share the 16 running monitors and the 20 queued notices with the `monitor` tool.
- **Experimental SDK API.** The SDK marks Events as experimental; a minor release may change it. The SDK version is pinned.

## Validation plan

Unit tests:

- **Switch off:** no extension is passed, no capability is declared, neither tool is registered, the subscription module is not created. The same in a headless and in an ACP configuration with the switch on.
- **Subscription module** (with a scripted events client): events reach the buffer; a full buffer stops the loop and a read restarts it; a gap is reported once; `CONNECTION_CLOSED` waits and subscribes again with the cursor when the server reconnects; every ending produces its final notice; the deadline; the notice limit; the limit of 8; a switch to YOLO stops everything.
- **Notices:** one on zero to non-zero; a repeat every 60 s while unread; none after a read; the text contains no server data.
- **`MonitorRegistry`:** `idleTimeoutMs: 0` starts no timer; the caller's notice counts toward `maxEvents` and stores no line; existing monitor tests pass unchanged.
- **Tools:** `list` output and the hint for a server without Events; `read` limits and the remaining count; the data boundary; subscribe refused in YOLO and in plan mode; a cancelled call cancels a subscription that resolves later; a server refusal becomes the tool's error.
- **Real SDK client** against a scripted loopback server that offers poll: list, subscribe, two events, cancel.

E2E (`.qwen/e2e-tests/mcp-events.md`), TUI under tmux, CLI run from source, with an SDK 2.6.0 server over stdio and over Streamable HTTP:

- With the switch off, the tools are absent and the server sees no Events capability.
- Subscribe, approve, the server emits an event, the idle session wakes, the model reads the event.
- A burst of events gives one turn.
- `task_stop` ends the subscription; the server sees it end.
- The stdio server is killed and restarted: the subscription resumes and replays the missed events.
- YOLO: subscribe is refused; switching to YOLO stops a running subscription.

## Acceptance criteria

- With the switch off, the behavior of every existing MCP path and of the `monitor` tool is unchanged.
- With the switch on in the interactive TUI, an approved subscription wakes the idle session when an event arrives, and the model reads the event with `mcp_events`.
- No subscription starts without a person's confirmation, and none runs in YOLO.
- A notice never contains server data.
- A subscription survives a reconnect of its server and resumes from its cursor.
- Headless, stream-json and ACP sessions have neither tool.

## Open questions

- Whether cursors should be kept across restarts (P4).
- Whether a later change should stop notices after several event turns without user input (P4).
