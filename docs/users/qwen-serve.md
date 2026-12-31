# Daemon mode (`qwen serve`)

[English](./qwen-serve.md) | [简体中文](./qwen-serve.zh-CN.md)

Run Qwen Code as an HTTP daemon so multiple clients (IDE plugins, web UIs, CI scripts, custom CLIs) can share agent sessions over HTTP + Server-Sent Events instead of each spawning their own subprocess.

> The daemon supports local and remote Web Shell/API deployments. Before exposing it beyond loopback, read [Access and security](./qwen-serve-security.md).

To connect over Wi-Fi and install the Web Shell on your home screen, see [Use Qwen Code on a phone or tablet](./qwen-serve-mobile.md). Away from home, [connect over a private VPN](./qwen-serve-remote.md).

## What it gives you

- **Built-in Web Shell UI** — `qwen serve` serves the browser-based Web Shell at its root (`http://127.0.0.1:4170/`) out of the box; run `qwen serve --open` to launch it in your browser automatically. It is served on the same origin as the API, so no second port or reverse proxy is needed. Pass `--no-web` for an API-only daemon.

  The sidebar hides **No-workspace sessions** once its list has loaded with no sessions, just like **Pinned**. Use the main **New session** button and choose **No workspace** in the composer to start a conversation when the group is hidden.

- **Up to one primary ACP child plus one on-demand child per trusted secondary, many clients** — production attempts to preheat the primary bridge and retries on first use after failure; trusted secondary runtimes start their own child on demand, while untrusted secondaries never start one. Under the default `sessionScope: 'single'`, clients targeting the same workspace share one ACP session and collaborate on the same conversation, file diffs, and permission prompts.
- **Reconnect-safe streaming** — SSE with `Last-Event-ID` reconnect lets a client drop and pick up exactly where it left off (within the ring's replay window).
- **Paged persisted transcripts** — `GET /session/:id/transcript` returns the complete active on-disk transcript as replay pages without attaching a client or changing the live SSE replay window.
- **First-responder permissions** — when the agent asks for permission to run a tool, every connected client sees the request; whichever client answers first wins.
- **One daemon, one or more workspaces** — repeat `--workspace` to register isolated workspace runtimes under one listener. The first workspace is primary and remains the default for requests that omit `cwd`. See [Sessions and workspaces](./qwen-serve-sessions.md).
- **Experimental daemon-managed channels** — start with `qwen serve --channel <name>`, or start without a channel and select one later with `qwen channel set`. Workers are separate processes owned by the daemon lifecycle. Their selection can be queried, replaced, reloaded, and stopped without restarting the daemon. See [Channels under the daemon](./qwen-serve-channels.md).
- **Remote runtime control** — change a session's approval mode (`POST /session/:id/approval-mode`), toggle a workspace tool (`POST /workspace/tools/:name/enable`), update workspace Skill settings by name (`POST /workspace/skills/:name/enable`), scaffold an empty `QWEN.md` (`POST /workspace/init`, mechanical only — does NOT call the model; for AI-fill, follow up with `POST /session/:id/prompt`), restart a single MCP server with a budget pre-check (`POST /workspace/mcp/:server/restart`), or add/remove MCP servers at runtime without a daemon restart (`POST /workspace/mcp/servers`, `DELETE /workspace/mcp/servers/:name`). The default token-less loopback listener can use all of them; the strict workspace mutations additionally require operator credentials in other deployment modes.
- **Session recap** — fetch a one-sentence "where did I leave off" summary of an active session (`POST /session/:id/recap`, SDK helper `client.recapSession(sessionId)`). On daemons advertising `session_recap_cached`, automatic requests (`{"trigger":"automatic"}`) reuse the last successful recap for an unchanged visible dialog and coalesce concurrent identical generations; omitting `trigger` refreshes with a side-query against the fast model. Neither path modifies the main chat history or the SSE stream, so several clients can call it at once without coordination. Uncached and manual calls cost model tokens and the route has no rate limit, so on a shared host configure a token (and optionally `--require-auth`) before exposing the daemon.

## Before you expose it

- **Loopback is trusted by default** — `127.0.0.1:4170` starts without bearer authentication, and every local process that can reach it receives full API authority, including code execution as the daemon user. Use a stable `QWEN_SERVER_TOKEN` with `--require-auth` on shared or untrusted hosts.
- **Non-loopback listeners always carry a bearer token** — supply your own token or use the ephemeral token printed at startup. Generated tokens rotate on restart, so reusable clients need a stable token. HTTP is unencrypted; configure TLS before crossing untrusted networks.
- **Background launch has two paths** — use `qwen daemon start` for built-in local lifecycle management, or the [systemd / launchd / tmux / nohup templates](./qwen-serve-deploy-local.md) when you need service-manager supervision or startup after reboot.
- **Token persistence is opt-in** — `qwen daemon start --save-token` stores an explicitly supplied bearer in an owner-only sidecar for `qwen daemon token`; ordinary `qwen serve` and generated tokens do not use that sidecar. See [Run and manage the daemon](./qwen-serve-manage.md).
- **Multi-workspace is single-operator** — registered workspaces share the daemon's bearer token, listener, quotas, and process fault boundary. Use separate daemons and an external orchestrator for independent users or security principals; see [Sessions and workspaces](./qwen-serve-sessions.md).

The full rules are in [Access and security](./qwen-serve-security.md); the known limits of the current session model are in [Sessions and workspaces](./qwen-serve-sessions.md#known-limits).

## Quickstart

### 1. Start the daemon (loopback, no auth)

```bash
cd your-project/
qwen serve
# → qwen serve listening on http://127.0.0.1:4170 (mode=http-bridge, workspace=/path/to/your-project)
# → qwen serve: trusted loopback mode; local callers have full API access without bearer authentication, including code execution as the daemon user. Use --require-auth with QWEN_SERVER_TOKEN on shared or untrusted hosts.
```

The default bind is `127.0.0.1:4170`. Bearer auth is **off** and the primary listener is trusted, so any local process that can reach the port can use the full operator API, including executing code as the daemon user. Route-specific workspace trust, session ownership, `X-Qwen-Client-Id`, permission, feature, validation, and resource checks still apply. The daemon registers the current working directory as its primary workspace; use an absolute `--workspace /path/to/dir` to override it, and repeat the flag to register additional isolated runtimes.

For an API-only daemon, disable the Web Shell. The session, prompt, workspace, permission and SSE routes are unchanged; the surfaces bound to the Web Shell go with it — Local Control enablement fails closed on every platform, and the `/live/*` routes (plus, on macOS with `QWEN_SERVE_LIVE_NATIVE_HOST=1`, the `/live/host` WebSocket) are not registered:

```bash
qwen serve --no-web
```

**Open the Web Shell UI.** Browse to `http://127.0.0.1:4170/` (or start the daemon with `qwen serve --open` to launch it automatically) for the full browser terminal — chat, diffs, commit history, tool calls, and permission prompts. The UI is served at the daemon root on the same origin as the API. The rest of this guide uses raw HTTP so you can script against the API directly.

You can open or refresh the PR watches page directly at `/pr-watches`, including on a bearer-protected daemon. The page document is public; its data requests still require the daemon's normal authentication.

To open the Web Shell with a bearer token instead of the token-less loopback default, use `qwen serve --open-with-auth`; see [Authenticated Web Shell launch](./qwen-serve-security.md#authenticated-web-shell-launch).

### 2. Sanity-check it

```bash
curl http://127.0.0.1:4170/health
# → {"status":"ok"}

curl http://127.0.0.1:4170/capabilities
# → {"v":1,"mode":"http-bridge","features":["health","daemon_status","capabilities","session_create",...],"workspaceCwd":"/path/to/your-project"}

curl http://127.0.0.1:4170/daemon/status
# → {"v":1,"detail":"summary","status":"ok","runtime":{...}}
```

The `workspaceCwd` field surfaces the primary compatibility workspace so clients can intentionally omit `cwd` on `POST /session`. Current clients should select a trusted entry from `workspaces[]` and send that entry's `cwd` when targeting a runtime explicitly.
The `limits.maxPendingPromptsPerSession` field advertises the active per-session prompt admission cap; `null` means the cap is disabled. `limits.maxTotalSessions` advertises the optional daemon-wide fresh-session cap; `null` means unlimited.

### 3. Open a session

```bash
curl -X POST http://127.0.0.1:4170/session \
  -H 'Content-Type: application/json' \
  -d '{}'
# → {"sessionId":"<uuid>","workspaceCwd":"…","attached":false}
```

`cwd` may be omitted — the route falls back to the daemon's primary workspace. Posting a `cwd` that does not canonicalize to any registered workspace returns `400 workspace_mismatch`.

A second client posting to `/session` for the same resolved workspace runtime gets `"attached": true` under the default `sessionScope: 'single'` — they are now sharing that runtime's agent session. Omitting `cwd` resolves to primary; selecting another registered workspace creates or attaches to that runtime's separate default session.

### 4. Subscribe to the event stream (in another terminal first)

```bash
SESSION_ID="<from step 3>"
curl -N http://127.0.0.1:4170/session/$SESSION_ID/events
# → id: 1
#   event: session_update
#   data: {"id":1,"v":1,"type":"session_update","data":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"…"}}}
```

The `data:` line is the **full event envelope** — `{id?, v, type, data, originatorClientId?}` — JSON-stringified on a single line. The ACP payload (the `sessionUpdate` block in this example) sits under `data` inside that envelope. The SSE-level `id:` / `event:` lines are convenience for EventSource clients; the same values appear inside the JSON envelope so raw-`fetch` consumers get them too.

Open this **before** sending the prompt — the SSE replay buffer keeps up to
8000 events within the default 8 MiB byte budget, including the latest full
command snapshot. A late subscriber can catch up via `Last-Event-ID` while its
cursor is still covered; an older cursor requires resync. For a single prompt,
it is easiest to subscribe first and let it stream live.

The stream emits `session_update` (LLM chunks, tool calls, usage),
`permission_request` (tool needs approval), `permission_resolved`
(someone voted), `model_switched`, `model_switch_failed`, and the terminal
frames `session_died` (agent child crashed — SSE then closes) and
`client_evicted` (your queue overflowed — SSE then closes).

### 5. Send a prompt (back in the original terminal)

```bash
curl -X POST http://127.0.0.1:4170/session/$SESSION_ID/prompt \
  -H 'Content-Type: application/json' \
  -d '{"prompt":[{"type":"text","text":"What does src/main.ts do?"}]}'
# → {"stopReason":"end_turn"}
```

The `curl -N` from step 4 will print frames as they arrive.

## Qwen Live (experimental)

Qwen Live runs through the Web Shell on every platform: the browser tab is the microphone and speaker (WS `/live/web`), so open the Web Shell over `https` or `localhost` for microphone access. The native macOS `Qwen Live Host` app is off by default; to try it, start a macOS daemon with `QWEN_SERVE_LIVE_NATIVE_HOST=1`, which restores the `/live/host` WebSocket, the `realtime_voice` capability and the Host download when Live is turned on. Without it, a `Qwen Live Host.app` that is already installed stays unable to connect (the daemon does not register `/live/host`); quit it and use the Web Shell. For setup and usage in the Web Shell, see [Qwen Live (Realtime Voice)](./features/qwen-live.md).

## More about the daemon

| Page                                                         | Covers                                                                                                                           |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| [Run and manage the daemon](./qwen-serve-manage.md)          | `qwen daemon start/status/logs/stop/restart/cleanup/token`, the daemon log file                                                  |
| [Local launch templates](./qwen-serve-deploy-local.md)       | systemd, launchd, tmux, and nohup supervision                                                                                    |
| [Access and security](./qwen-serve-security.md)              | Remote access, bearer tokens, HTTPS, OAuth login, the deployment threat model                                                    |
| [Use Qwen Code on a phone or tablet](./qwen-serve-mobile.md) | Wi-Fi pairing, HTTPS on a phone, installing the Web Shell as an app                                                              |
| [Phone access over a private VPN](./qwen-serve-remote.md)    | Reaching the daemon away from home                                                                                               |
| [Sessions and workspaces](./qwen-serve-sessions.md)          | Multiple sessions and workspaces, loading and resuming sessions, durability, signing in on a remote daemon                       |
| [Channels under the daemon](./qwen-serve-channels.md)        | Running messaging channels as daemon-managed workers                                                                             |
| [Configuration reference](./qwen-serve-config.md)            | Every `qwen serve` flag, capacity and load limits, deadlines, guards, storage locations                                          |
| [Backup and disaster recovery](./backup-recovery.md)         | Encrypted snapshots, OSS, offline Managed H2 export, read-only snapshot verification, restore drills, directory backup schedules |

To build a client, see the [DaemonClient TypeScript quickstart](../developers/examples/daemon-client-quickstart.md) and the [HTTP protocol reference](../developers/qwen-serve-protocol.md). Bridge code lives at `packages/serve/src/`; the SDK client at `packages/sdk-typescript/src/daemon/`.
