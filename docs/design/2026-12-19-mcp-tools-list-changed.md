# Refreshing an MCP Server's Tools on `notifications/tools/list_changed`

[English](2026-12-19-mcp-tools-list-changed.md) | [简体中文](2026-12-19-mcp-tools-list-changed.zh-CN.md)

Status: implemented in this change. This is step P0-a of the MCP Events tracking issue #21139, and the feature was requested in #13632. Code references are to `main` at `5c7c700`.

## Problem

An MCP server can change its tools while it runs and tell the client with `notifications/tools/list_changed`, which has been part of the specification since 2024-11-05. Servers use it, for example, to offer tools only after a login, or when the user attaches a resource such as a terminal or a note to the agent mid-session (#13632).

qwen-code ignores the notification. Tools that a server adds stay invisible until the server is reconnected (`/mcp`), a pooled connection restarts, or a new session starts. Tools that it removes stay registered until then, and a call to one of them reaches the server, which has to refuse it.

## Current behavior

- **No handler.** `createMcpClient` (`packages/core/src/tools/mcp-client.ts`) passes no `listChanged` option to the SDK client, and nothing in core registers a handler for `notifications/tools/list_changed` from a configured server. On a connection that negotiated protocol 2026-07-28, the SDK delivers change notifications only on a `subscriptions/listen` stream, and it opens that stream only when `listChanged` is configured, so such a connection receives none.
- **Two owners of connections.**
  - The standalone manager (`McpClientManager`) serves the TUI, headless and stream-json sessions, and SDK MCP servers. It connects an `McpClient`, and `McpClient.discover()` registers the tools straight into the session's `ToolRegistry`. Every reconnect builds a new `McpClient`.
  - The pool (`McpTransportPool`, `PoolEntry`, `SessionMcpView`) serves ACP and the daemon. It keeps one unfiltered tool snapshot per connection, listed by `McpClient.discoverAndReturn` with `applyConfigFilters: false`, and each attached session view registers a filtered, trust-decorated copy. A restart reconnects the same `McpClient`, re-applies the snapshots and emits `toolsChanged`. That is the event's only emit site, although the `PoolEvent` comment and the pool design (`f2-mcp-transport-pool.md`, sections 7.3 and 21.5) describe it for `tools/list_changed`.
- **A failed listing looks like an empty one.** `discoverToolsWithMetadata` catches every error and returns an empty list. `discoverAndReturn` adds an "empty server" check that throws, records the last error and marks the server disconnected. Neither fits a refresh: a failed listing would look like a server that removed every tool, and a refresh must not change the connection's status.
- **Model sync differs per surface.**
  - The Ink TUI re-declares tools on every `mcp-client-update` event, through a `setTools()` call batched over 16 ms. `setTools()` also queues the reminders that tell the model which MCP tools were added and which are no longer available. OpenTUI has the same listener (`startMcpProgressiveDiscovery`), but nothing starts it.
  - OpenTUI, headless, stream-json and ACP sessions do not refresh the model's tools when MCP tools change after startup discovery. The open PR #20733 adds a refresh at the start of each user, cron and retry turn, on every surface.
- **Deferred tools.** MCP tools are deferred unless the server sets `alwaysLoadTools`: the model finds them with `tool_search` and runs them with `tool_call`. When a chat starts, they are all revealed, that is, declared directly, if together they fit the preload budget, and tools that the history of a resumed session called are revealed too. `ToolRegistry.removeMcpToolsByServer` clears the revealed state of every tool it removes.
- **Subagents** copy the parent's discovered tools when they start (`ToolRegistry.copyDiscoveredToolsFrom`).

## Goals

1. When a connected server sends `notifications/tools/list_changed`, list its tools again through the same tool discovery path as at startup, and replace that server's tools. This applies to both owners of connections.
2. Use the latest successful listing. Notifications received while the client waits for a listing are folded into one follow-up refresh.
3. A failed listing keeps the last tools and is logged. The server's status does not change.
4. A notification that arrives during the initial discovery is not lost.
5. Receive the notification on legacy connections, including from servers that send it without declaring `tools.listChanged`, and on 2026-07-28 connections through the SDK's listen stream.
6. Tools that a server adds mid-session inherit its server-level `trust` and `alwaysLoadTools`, as decided in #17854. In AUTO mode, calls to trusted servers still go through the classifier (#19379).

## Non-goals

- `notifications/prompts/list_changed` and `notifications/resources/list_changed`. Those registries have rules of their own (for example, an empty resource listing keeps the previous set), and nobody has asked for them yet.
- Holding calls back while a refresh runs. See decision 4.
- Reopening a listen stream that ends while its connection stays up. Today only stdio servers negotiate 2026-07-28, and on stdio the stream ends with the process. Remote negotiation is step P0-b of #21139.
- Refreshing the model's declarations in OpenTUI, headless, stream-json and ACP sessions. That is #20733.
- Updating the tool copies of subagents that are already running.
- `qwen serve`'s managed MCP runtime, which already marks its catalog stale on these notifications; `packages/harness`; and the probes of `qwen mcp list`.
- Servers reached through the control channel: SDK MCP servers, and MCP servers hosted by a daemon client such as the browser extension. Their transport delivers only the replies to qwen-code's own requests, so a notification from them never arrives.
- A server that offers no tools, prompts or resources at startup. As today, discovery treats an empty server as failed and closes the connection, so its notifications cannot arrive. See decision 8. An exception was added later: a server that offers [MCP Events](2026-12-20-mcp-events.md) stays connected when its listings succeed and are empty.

## Design

### 1. Receiving the notification

- `McpClient` passes `listChanged: { tools: { autoRefresh: false, debounceMs: 0, onChanged } }` to its own SDK client. `qwen mcp list` and `connectToMcpServer` also call `createMcpClient`, and they keep their current options.
  - On a legacy connection, the SDK registers its handler after `initialize` when the server declares `tools.listChanged`.
  - On a 2026-07-28 connection whose server declares the capability, the SDK registers the handler and opens `subscriptions/listen` for tool changes inside `connect()`. If the server refuses the stream or opening it fails, the SDK reports that through the client's error callback, and the connection works without the stream. Since P0-c (#21272), that callback records and logs errors on these connections without changing the status. It recognizes these connections by a flag that `McpClient.connect()` sets only after the SDK's `connect()` resolves, though, so an error raised while the stream opens would still mark the server disconnected for a moment, until `connect()` marks it connected. P0-a makes the callback also ask the SDK for the protocol era (`getProtocolEra()`), which the SDK sets before it opens the stream. The SDK also resolves `connect()` when the transport closes while it waits for the stream to be acknowledged, for example because the server process exited, and the close callback ignores closes until the flag is set. So `McpClient.connect()` now fails with `Connection closed` when the transport closed during it, instead of marking a closed connection connected.
- `McpClient` also registers its own handler for `notifications/tools/list_changed` before it connects, so that a legacy server that sends the notification without declaring the capability is handled too. When the server declares the capability, the SDK's handler replaces this one. Both call the same entry point, so it does not matter which one stays.
- With `autoRefresh: false` and `debounceMs: 0`, the SDK only reports the notification. The SDK's own refresh would call `listTools()` directly and skip qwen-code's discovery path, which applies the config filters, the conversion, the pagination bounds and the duplicate-name rule. Its debounce would also cover only servers that declare the capability. qwen-code coalesces in one place instead (section 2).
- When the notification arrives, the SDK drops its cached `tools/list` result before any handler runs. So the new listing reaches the server even when the server sent cache hints.

### 2. Coalescing notifications per connection

`McpClient` keeps three pieces of state per connection, and every `connect()` resets them:

- whether the client is waiting for a refresh or the owner is still applying the initial result;
- whether a change is pending, that is, a notification arrived after the current or last listing started;
- the owner's apply function, which installs a listing. The owner sets it after it has applied a discovery result.

The rules:

- A notification marks a change as pending. Once the apply function is set, an idle refresh loop starts a refresh.
- Starting a listing, the initial discovery or a refresh, clears the pending change.
- The initial discovery counts as a running listing until the owner has applied its result and set the apply function. If a change is pending at that moment, a refresh starts at once.
- The client applies the result as soon as the refresh succeeds. If a change is pending when the refresh succeeds, fails or times out, another refresh starts.
- A result is dropped when its listing began on an earlier connection, or when it ends after the client started to disconnect. A pool restart reconnects the same `McpClient`, so this check is needed.
- If the owner never sets an apply function, for example because discovery failed, a notification only marks a change. The next discovery lists the tools anyway. On the lazy `readResource` path the connection outlives a failed discovery, so there the next discovery comes with the next reconnect.

How this meets the goals, using the cases from the #13632 thread:

- **Ordering.** Notification 1 starts refresh A. Notification 2 arrives while the client is waiting for A and marks a change. If both refreshes succeed, the client applies A first and then B. B started after notification 2, so its result becomes the current list.
- **Bursts.** Notifications received while the client waits for a refresh merge into one follow-up. A server that keeps sending notifications can trigger another refresh as each wait ends. Its tools remain callable during these attempts.
- **Startup.** A notification that arrives after the first `tools/list` response, while the rest of the initial discovery still runs, marks a change. The owner applies the initial listing and sets its apply function, and the refresh that follows applies the newer list.
- **Removal.** A refresh that no longer contains a tool removes it from the standalone registry and from every session view.

The design needs no debounce timer and no per-notification revision number.

### 3. Listing

- The refresh calls the same function as startup discovery, `discoverToolsWithMetadata`. It therefore has the same conversion, pagination bounds, duplicate-name rule and retries for transient errors.
  - The standalone owner applies `includeTools`, `excludeTools` and `trust` during the listing, as `discover()` does.
  - The pool lists unfiltered, and each session view filters, as at spawn.
- The refresh lists tools only, and it does not go through `discoverAndReturn`. So it has no prompt or resource reads, no "empty server" check, no status change and no last-error record. A server that removes every tool ends up with an empty set. It stays connected, but as at startup, the next reconnect or restart treats it as failed if it also offers no prompts, resources or events.
- The refresh calls the listing in a re-list mode. It rethrows a failure instead of returning an empty list, and on 2026-07-28 connections it skips the SDK's cached listing (`cacheMode: 'refresh'`), as the SDK's own refresh does. The SDK already drops the cached list when the notification arrives; the re-list does not depend on that drop having finished.
- Startup attaches MCP App display metadata that it takes from the resource listing. The refresh does not list resources, so it uses the resources from the last discovery on the same connection.
- Qwen Code waits for each refresh up to the server's discovery timeout (`discoveryTimeoutFor`, 30 s for stdio, 5 s for remote servers, or the server's `discoveryTimeoutMs`). A timeout counts as a failed refresh. Qwen Code discards the late result, and the SDK may still be waiting for the response.
- On a failure, qwen-code logs a redacted warning with the server's name. The last tools stay, and the status does not change. Nothing retries beyond the listing's own retries: the next notification, a reconnect or a restart lists again.

### 4. Applying a listing

**Standalone manager.**

- It replaces the server's tools in the session registry and then emits `mcp-client-update`, which makes the TUI re-declare its tools.
- The replacement keeps the revealed state of tools that remain, such as tools preloaded when the chat started or revealed from the history of a resumed session. Removing and registering them again would hide them, and the preload runs only when a chat starts. Removed tools lose the state. New tools start unrevealed, like any tool that arrives after startup: they are deferred unless the server sets `alwaysLoadTools`.
- The manager sets its apply function after each standalone discovery: bulk startup discovery, single-server discovery (which `/mcp` reconnect and the health check also use), the lazy spawn for `readResource` (when its discovery ends, also if the read has stopped waiting for it), and runtime add.
- The bundled generated-UI server in its lazy mode stays as it is: that mode registers a fixed declaration and connects only for a call.

**Pool.**

- `PoolEntry` replaces `toolsSnapshot`, applies it to every attached `SessionMcpView`, and emits `toolsChanged`, as `PoolEvent` documents. Each session view uses the same filter and trust copy as before, plus the replacement that keeps the revealed state. Sessions that attach later receive the new snapshot.
- `PoolEntry` sets its apply function after `markActive`, for pooled and unpooled connections, and again after a restart's fan-out. Refreshes from before the restart are dropped (section 2).

### 5. What the model sees

| Surface                                            | After a refresh                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| :------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ink TUI                                            | `setTools()` runs within about 16 ms and updates the declared tools. The existing reminders for added and removed MCP tools go out with the next user prompt; within the current turn, the model finds a new tool with `tool_search`.                                                                                                                                                                                                                                                                                                                                       |
| OpenTUI, headless, stream-json, ACP and the daemon | The registry, or each session view, changes at once. `tool_search` finds the new tools, `tool_call` runs them, and a call to a removed tool fails because the tool is unknown. Declarations and reminders are refreshed at the start of the next turn once #20733 lands. Until then, a removed tool that was declared stays declared, and a call to it fails. The new tools of a server with `alwaysLoadTools` are not deferred, so a keyword search with `tool_search` does not list them; they reach the model only through the declarations, that is, once #20733 lands. |
| Subagents that are already running                 | They keep the copy taken when they started. New subagents get the current set.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

**Prompt cache.** The declared tools change only when a declared tool is added, removed or changes its schema. A tool is declared when it is revealed or comes from a server with `alwaysLoadTools`. Tools that arrive mid-session start unrevealed, so for a server without `alwaysLoadTools` an update adds a reminder and leaves the tools block unchanged. This narrows the statement in #21139 that each update changes the prompt-cache prefix once.

### 6. Trust, permissions, and calls during a refresh

- New tools inherit the server-level `trust` and `alwaysLoadTools` (#17854). In AUTO mode, calls to trusted servers still go through the classifier (#19379). Permission rules match new tools by name, like any other tool.
- Calls are not held back while a refresh runs, and calls already in flight are not affected.
- The trade-off: when the server removed a tool and the refresh then fails, the tool stays registered until a listing succeeds, and a call to it reaches the server, which decides whether to accept it. Holding calls back would refuse all of the server's tools until a listing succeeds, and a server that sends notifications faster than a listing completes would never have usable tools.

## Decisions

| #   | Decision                       | Choice                                                                                                       | Reason                                                                                                                                                                                                                               |
| :-- | :----------------------------- | :----------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | How to receive it              | The SDK's `listChanged` option, set only by `McpClient`, plus a handler of its own registered before connect | The option is the only way to get change notifications on 2026-07-28 connections without writing listen code; the own handler covers legacy servers that do not declare the capability.                                              |
| 2   | Coalescing                     | One refresh wait per connection and one pending-change flag                                                  | This handles result ordering, bursts and startup with a single pending flag.                                                                                                                                                         |
| 3   | Failed listing                 | Keep the last tools, log a warning, leave the status unchanged                                               | A listing can fail while the connection is healthy. Treating it as a disconnect would rebuild the connection for nothing, and treating it as empty would remove every tool.                                                          |
| 4   | Calls during a refresh         | Not held back                                                                                                | The server decides which calls it accepts. Holding calls back would block every tool of a server whose listing fails or that sends notifications faster than a listing completes.                                                    |
| 5   | Scope                          | Tools only                                                                                                   | #21139 and #13632 ask for tools. Prompts and resources can reuse the same mechanism when someone needs them.                                                                                                                         |
| 6   | Revealed state                 | Kept for tools that remain                                                                                   | Otherwise every refresh would hide preloaded tools again, and the preload runs only when a chat starts.                                                                                                                              |
| 7   | Reopening the listen stream    | Not in this step                                                                                             | Only stdio servers negotiate 2026-07-28 today, and their stream ends with the process. P0-b adds remote negotiation, which needs it.                                                                                                 |
| 8   | Server with nothing at startup | Stays failed, as today                                                                                       | The read helpers swallow errors, so an empty discovery is also how a broken server shows up. A server that gates tools behind a login works when it offers at least one tool, prompt or resource at startup, such as the login tool. |

## Files affected

- `packages/core/src/tools/mcp-client.ts`: the `listChanged` option and the own handler, from `McpClient` only; the protocol-era check in the error callback; a connect that fails when its transport closed during it; the re-list mode of the tool listing; the resources of the last discovery; the method that sets the apply function; the reset in `connect()`.
- `packages/core/src/tools/mcp-tools-refresh.ts` (new): the per-connection listing state from section 2, so that it can be tested on its own.
- `packages/core/src/tools/mcp-client-manager.ts`: one helper that sets the standalone apply function, called after each standalone discovery.
- `packages/core/src/tools/mcp-pool-entry.ts`: the pool apply function (snapshot, fan-out, `toolsChanged`).
- `packages/core/src/tools/session-mcp-view.ts` and `packages/core/src/tools/tool-registry.ts`: replacing a server's MCP tools while keeping the revealed state of the tools that remain.
- Tests in new sibling files (`*.tools-list-changed.test.ts`) where the existing test file is over the size limit for growth, and in the existing test files otherwise.
- `docs/users/features/mcp.md`: a short note on the new behavior.
- `f2-mcp-transport-pool.md` is not edited. This document replaces its sketch of the list-change handler in section 7.3, and the test list in section 21.5.

## Risks

- **The listen acknowledgement delays connect.** On a 2026-07-28 connection whose server declares `tools.listChanged`, `connect()` now also waits for the listen stream to be acknowledged, up to the server's `timeout` setting or the SDK's default of 60 s. A server that never answers delays its connect by that much, and where discovery has a time budget, as in progressive startup and in the pool (30 s for stdio), it fails to start. A server that follows the protocol answers or refuses at once. Today only stdio servers with `versionNegotiation: "auto"` are affected. The tests use a server that follows the protocol, and P0-b, which needs its own handling of the listen stream for remote servers, revisits this.
- **Load from busy servers.** A server that sends notifications continuously keeps the client refreshing. If a listing exceeds the discovery timeout, a follow-up can reach the server before the earlier SDK request finishes.
- **Conflicts with open PRs** that touch the same files: #16661, #16972, #17358, #20733 and #21382. #20733 counts registry changes through the registry's own add and remove methods, so the replacement here should use those methods too, and #20733 then counts it without changes.

## Validation plan

Unit tests run the per-connection module on its own, and the real SDK client against a scripted server over a fake stdio transport, for both handshakes, as the P0-c tests do:

- **Ordering.** In the per-connection module on its own, two notifications with the first listing answered late with the old list end with the new list, and nothing is applied after the connection closes.
- **Add and filter.** A tool added by the server is listed with the server's `trust`, and the config filters apply.
- **Fail.** A failing `tools/list` keeps the old tools, leaves the status `CONNECTED` and writes no last error, and a later notification lists again. The module hands the failure to the callback that logs the warning; the E2E run checks the warning itself.
- **Bursts.** In the module, ten notifications during one listing lead to exactly one more listing. Against the scripted server, they lead to one more `tools/list` request.
- **Startup.** A notification sent after the first `tools/list` response, while `prompts/list` is held back, leads to the newer list after discovery.
- **Undeclared capability.** A legacy server that sends the notification without declaring `tools.listChanged` is refreshed.
- **2026-07-28.** A stdio server with `versionNegotiation: "auto"` receives a listen request at connect, and its notifications on the stream trigger a refresh. A server that does not declare the capability gets no listen request. A server that refuses the stream stays connected, and its status never passes through disconnected. A server that exits before acknowledging the stream fails the connect, and its status goes from connecting to disconnected.
- **Reconnects.** A disconnect during a listing applies nothing. After the server process exits with a listing unanswered, nothing from the old connection is applied, and the next connection of the same client refreshes, also for a server that does not declare the capability. At this level the SDK fails an unanswered request when its connection closes, so the module tests are what show that a listing that ends after a disconnect or a reconnect is dropped.
- **Pool.** Two sessions share one connection: a refresh reaches both session views and emits `toolsChanged`, and a session that attaches later gets the new tools. After the pool restarts the connection, refreshes still reach both sessions. Each view applies its session's filter and trust.
- **Revealed state.** The registry replacement removes the tools the server dropped, keeps the revealed state of the tools that remain, and leaves other servers' tools alone.
- **Standalone manager.** The apply function is set after startup discovery, after single-server discovery, and after a lazy spawn's discovery that ends after the read stopped waiting for it, and not after a failed discovery. It replaces the server's tools and emits `mcp-client-update`.

An E2E test plan in `.qwen/e2e-tests/` runs the CLI against a stdio server whose `unlock` tool adds a `secret` tool and sends the notification, and whose `lock` tool removes it again:

- before the change, `secret` never becomes callable in that session: `tool_search` does not find it, and `tool_call` refuses it;
- after the change, the model finds `secret` with `tool_search` and calls it in the same turn, and in the TUI the next prompt carries the reminder; after `lock`, the next prompt carries the removal reminder, and a call to `secret` fails;
- headless runs also cover a server that does not declare the capability and a server whose second listing fails.

## Acceptance criteria

Each item restates a commitment of P0-a in #21139:

1. On a notification, the server's tools are listed again through the same discovery path as at startup and replace the old ones, both standalone and pooled.
2. The tool registry uses the latest successful listing.
3. Notifications that arrive during a refresh are folded into one more refresh.
4. A failed listing keeps the last one and is logged. The status does not change.
5. Calls are not held back while a refresh runs.
6. A notification that arrives during the initial discovery is not lost.
7. Tools added mid-session inherit `trust` and `alwaysLoadTools`, and AUTO mode still classifies calls to trusted servers.
8. On 2026-07-28 connections, notifications arrive on the listen stream, and a failure to open it neither disconnects the server nor changes its status.

Legacy servers that never send the notification see no change. 2026-07-28 servers that declare `tools.listChanged` now receive a listen request when they connect.

## Open questions

- Should prompts and resources follow? The same option and the same listing state would cover them. This document leaves them out until someone needs them.
- Should a server that declares `tools.listChanged` stay connected when it offers nothing at startup? It could then add tools later, but a broken server that declares the capability would look connected too (decision 8).
