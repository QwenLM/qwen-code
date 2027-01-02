# Connect Qwen Code to tools via MCP

Qwen Code can connect to external tools and data sources through the [Model Context Protocol (MCP)](https://modelcontextprotocol.io/introduction). MCP servers give Qwen Code access to your tools, databases, and APIs.

## What you can do with MCP

With MCP servers connected, you can ask Qwen Code to:

- Work with files and repos (read/search/write, depending on the tools you enable)
- Query databases (schema inspection, queries, reporting)
- Integrate internal services (wrap your APIs as MCP tools)
- Automate workflows (repeatable tasks exposed as tools/prompts)

> [!tip]
>
> If you’re looking for the “one command to get started”, jump to [Quick start](#quick-start).

## Quick start

Qwen Code loads MCP servers from `mcpServers` in your `settings.json`. You can configure servers either:

- By editing `settings.json` directly
- By using `qwen mcp` commands (see [CLI reference](#manage-mcp-servers-with-qwen-mcp))

### Add your first server

1. Add a server (example: remote HTTP MCP server):

```bash
qwen mcp add --transport http my-server http://localhost:3000/mcp
```

2. Start Qwen Code and open the MCP management dialog to view and manage
   servers:

```bash
qwen
```

Then enter:

```text
/mcp
```

3. Once `/mcp` shows the server is connected, ask the model to use its tools.
   Interactive sessions that load servers from `settings.json` pick up
   `mcpServers` changes without a restart (hot reload). If you edit the
   project's `.mcp.json`, restart Qwen Code in the same project to load the
   changes.

### Server approval and session restrictions

- In an [untrusted folder](../configuration/trusted-folders.md), the session
  skips MCP connections, including servers configured at user scope.
- If a server from the project's `.mcp.json` or `.qwen/settings.json` is
  pending approval in the interactive session, use the approval prompt to
  connect it. To approve it from a shell, run
  `qwen mcp approve <name>` in that project and start a new interactive session,
  or use `qwen mcp reject <name>` to deny it.
- Outside the Docker and Podman whole-CLI sandboxes, unattended runs
  (`qwen -p`, a piped prompt and stream-JSON input) start such a server
  without approval. Only a server that you
  rejected for the folder stays off, also when its entry changed since. Folder
  trust is the boundary for these runs and is **off by default**; see
  [What the repository can start](./headless.md#what-the-repository-can-start).
- With `--bare` or `--safe-mode`, Qwen Code ignores servers from `settings.json`
  and the project's `.mcp.json`. Pass servers at startup with `--mcp-config`.
- The [Linux tool execution sandbox](./sandbox.md#linux-tool-execution-sandbox)
  rejects startup if the session configuration includes an MCP server. To start
  in this sandbox, remove the server entries from the settings and project
  configuration used by the session and omit `--mcp-config`. If configured,
  also unset `mcp.serverCommand` and remove `memory.mem0`, which registers
  the bundled Mem0 server.

If the session supports settings-based servers and an eligible server still
does not appear in `/mcp` after a settings change, restart Qwen Code in the
same project.

## Where configuration is stored (scopes)

Most users only need these two scopes:

- **User scope (default)**: `~/.qwen/settings.json` across all projects on your machine
- **Project scope**: `.qwen/settings.json` in your project root

Write to user scope:

```bash
qwen mcp add --scope user --transport http my-server http://localhost:3000/mcp
```

> [!tip]
>
> For advanced configuration layers (system defaults/system settings and precedence rules), see [Settings](../configuration/settings).

## Configure servers

### Choose a transport

| Transport | When to use                                                       | JSON field(s)                               |
| --------- | ----------------------------------------------------------------- | ------------------------------------------- |
| `http`    | Recommended for remote services; works well for cloud MCP servers | `httpUrl` (+ optional `headers`)            |
| `sse`     | Legacy/deprecated servers that only support Server-Sent Events    | `url` (+ optional `headers`)                |
| `stdio`   | Local process (scripts, CLIs, Docker) on your machine             | `command`, `args` (+ optional `cwd`, `env`) |

> [!note]
>
> If a server supports both, prefer **HTTP** over **SSE**.

### Configure via `settings.json` vs `qwen mcp add`

Both approaches produce the same `mcpServers` entries in your `settings.json`—use whichever you prefer.

#### Stdio server (local process)

JSON (`.qwen/settings.json`):

```json
{
  "mcpServers": {
    "pythonTools": {
      "command": "python",
      "args": ["-m", "my_mcp_server", "--port", "8080"],
      "cwd": "./mcp-servers/python",
      "env": {
        "DATABASE_URL": "$DB_CONNECTION_STRING",
        "API_KEY": "${EXTERNAL_API_KEY}"
      },
      "timeout": 15000
    }
  }
}
```

CLI (writes to user scope by default):

```bash
qwen mcp add pythonTools -e DATABASE_URL=$DB_CONNECTION_STRING -e API_KEY=$EXTERNAL_API_KEY \
  --timeout 15000 python -m my_mcp_server --port 8080
```

#### HTTP server (remote streamable HTTP)

JSON:

```json
{
  "mcpServers": {
    "httpServerWithAuth": {
      "httpUrl": "http://localhost:3000/mcp",
      "headers": {
        "Authorization": "Bearer your-api-token"
      },
      "timeout": 5000
    }
  }
}
```

CLI:

```bash
qwen mcp add --transport http httpServerWithAuth http://localhost:3000/mcp \
  --header "Authorization: Bearer your-api-token" --timeout 5000
```

#### SSE server (remote Server-Sent Events)

JSON:

```json
{
  "mcpServers": {
    "sseServer": {
      "url": "http://localhost:8080/sse",
      "timeout": 30000
    }
  }
}
```

CLI:

```bash
qwen mcp add --transport sse sseServer http://localhost:8080/sse --timeout 30000
```

## Using MCP prompts and resources

Besides tools, Qwen Code discovers and surfaces two other MCP primitives.

### Prompts (slash commands)

Any prompt a server advertises via `prompts/list` becomes an executable
**slash command**. After discovery, type `/` and you'll see the prompt
listed (labeled `MCP: <server>`); run it like any other command:

```text
/my_prompt --arg1="value" --arg2="value"
# positional form also works:
/my_prompt "value" "value"
# show the prompt's arguments:
/my_prompt help
```

The prompt's messages are sent to the model, which then acts on them.

> Discovery is lenient about the declared `prompts` capability: some
> servers implement `prompts/list` but omit `prompts` from their
> `initialize` capabilities. Qwen Code attempts `prompts/list` anyway, so
> those prompts still appear. A server that genuinely has no prompts simply
> answers `Method not found`, which is ignored.

### Resources

Resources a server advertises via `resources/list` are discovered per
server. Open the management dialog with `/mcp` and select a server to see
its **Resources** count alongside its tools and prompts. Choose **View
resources** to browse the server's resource URIs; selecting one shows its
description and MIME type along with the exact `@server:uri` reference to
paste into a message. As with prompts, the `resources` capability is not
required to be declared.

Inject a resource's contents into your message with the `@server:uri`
syntax — type `@`, then the server name, a colon, and the resource URI:

```text
summarize @myserver:file:///docs/spec.md and list the open questions
```

Typing `@myserver:` shows an autocomplete list of that server's resources;
keep typing to filter, matching (case-insensitively) either the resource URI
or its friendly name/title. You don't have to know a URI by heart — before
you reach the colon, typing part of a server name also suggests matching
servers that expose resources, so you can pick one and drill straight into
its resource list. On submit, the referenced resource is read and its contents are
appended to your message (text inline, binary blobs as attachments); the
`@server:uri` reference is preserved in the prompt so the model knows what
it is looking at. The `server` prefix must match a configured MCP server —
otherwise the token is treated as a normal file path, so existing
`@path/to/file` references are unaffected. Resource reads are disabled in
untrusted folders.

## Events from MCP servers (experimental)

An MCP server can offer **events**: messages it sends when something changes, for example a new issue or a finished build. With this feature the model can subscribe to an event type, and later events wake the session so it can react without polling.

The feature is off by default and works in the interactive terminal UI and in ACP sessions: the `qwen serve` daemon with Web Shell, and IDE clients. It does not work in headless runs or stream-json SDK sessions. To turn it on, set `experimental.mcpEvents` and restart Qwen Code:

```json
{
  "experimental": { "mcpEvents": true },
  "mcpServers": {
    "tracker": {
      "httpUrl": "https://tracker.example.com/mcp",
      "versionNegotiation": "auto"
    }
  }
}
```

Events need a server that supports the `io.modelcontextprotocol/events` extension, connected with the 2026-07-28 protocol. For Stdio and `httpUrl` servers that means `"versionNegotiation": "auto"` (see [Automatic protocol negotiation](#automatic-protocol-negotiation)). A server that offers only events, without tools, prompts or resources, works too; it shows as connected only in sessions where this feature is on.

For a shared MCP connection in ACP (stdio and WebSocket by default), enable `experimental.mcpEvents` in both the ACP process's startup settings and the session settings. To enable it at startup, set it in your user settings or in the workspace where `qwen serve` or `qwen --acp` starts, then restart that process. A setting in a different workspace opened by the session controls the session's tools. The shared connection follows the startup setting.

How it works:

- Ask for what you want in plain words, for example "tell me when a new issue with the label bug appears". The model looks up the server's event types with the `mcp_events` tool and subscribes with `subscribe_mcp_event`.
- **You approve every subscription.** The dialog shows the server, the event type, the arguments and the purpose. No permission rule or approval mode skips it, and there is no "always allow". Subscribing is refused in YOLO mode and in plan mode, and a switch to YOLO stops all running subscriptions, because an event starts a turn while nobody reviews it.
- When events arrive, the session gets a short notice with the number of unread events. The notice never contains data from the server. The model then reads the events with `mcp_events`, where they are marked as untrusted data, and works with the permissions of the current approval mode.
- After 20 notices without a message from you, the notices of all subscriptions in the session pause, so that events do not keep starting turns while you are away. Events are still collected. When you send a message or approve another subscription, the model is told what is unread.
- A subscription is a background task. It is listed with the other background tasks, labelled `[mcp events]`, and you or the model can stop it there (the model uses `task_stop`). It also stops when the server ends it, when its optional timeout passes, after 100 notices, or when the session ends. The model can still read the events that were unread when the server or the timeout ended it. Subscriptions are not restored when you resume a session.
- When the connection to the server is lost, the subscription waits and continues from its last position after the server reconnects. If the server cannot replay what was missed, the next notice says that events may have been missed.
- In Web Shell and IDE clients the approval is the client's permission dialog. A notice starts a turn at most once every 10 seconds, and a newer notice of the same subscription replaces one that is still waiting. Sessions of the daemon that share one server connection each subscribe on their own. A subscription belongs to its session: when the daemon closes a session, for example once its last client has left, its subscriptions end.

Limits: 8 subscriptions per session, and 200 unread events or 256 KiB per subscription. When that buffer is full, Qwen Code stops taking events from the server until the model reads. One read returns at most 50 events or 32 KiB.

Subagents cannot subscribe to or read events.

## Progressive availability and discovery timeouts

Qwen Code discovers MCP servers in the background after the UI is already
interactive. You see the cli's first prompt within a few hundred
milliseconds even when one of your MCP servers takes several seconds
(or never responds), and the model's tool list updates within roughly
one frame (~16 ms) of each server completing its discover handshake.

- **Interactive mode**: the UI appears immediately; an MCP status pill in
  the bottom-right shows `N/M MCP servers ready` while discovery is in
  flight. Sending a prompt before MCP finishes simply means the model
  sees the tools that are ready _at that moment_; subsequent prompts see
  more tools as servers come online.
- **Non-interactive mode** (`--prompt`, stream-json, ACP): the cli still
  waits for MCP discovery to settle before sending the first prompt, so
  scripted / piped invocations see the same complete tool set the
  legacy synchronous behavior produced.

### Per-server `discoveryTimeoutMs`

Each MCP server gets a discovery-only timeout that caps how long the
initial handshake (`connect` + `tools/list` + `prompts/list` +
`resources/list`) is allowed to take. Defaults:

- **stdio servers**: 30 s
- **remote HTTP / SSE servers**: 5 s (network risk is higher)

Override per server when needed:

```jsonc
{
  "mcpServers": {
    "slow-stdio": {
      "command": "node",
      "args": ["./slow-server.js"],
      "discoveryTimeoutMs": 60000,
    },
    "flaky-remote": {
      "httpUrl": "https://example.com/mcp",
      "discoveryTimeoutMs": 10000,
    },
  },
}
```

The existing `timeout` field is **tool-call** timeout (used for each
`tools/call` request, default 10 minutes) and is unaffected by
`discoveryTimeoutMs` — a long-running tool invocation is not a startup
pathology.

### Automatic protocol negotiation

Stdio and HTTP (`httpUrl`) servers use the legacy initialize flow by default.
To connect to a server that only speaks the 2026-07-28 protocol, or to receive
its tool changes over that protocol, opt into automatic protocol negotiation:

```jsonc
{
  "mcpServers": {
    "modern-server": {
      "command": "node",
      "args": ["./server.js"],
      "versionNegotiation": "auto",
    },
  },
}
```

For a stdio server, automatic negotiation runs a short-lived copy of the
configured server before starting the session process and can use up to five
seconds of the discovery budget. Keep the default legacy policy for stdio
servers with non-idempotent startup side effects, single-owner locks or PID
files, or slow initialize handshakes.

For an HTTP server, Qwen Code first asks the server which protocol it speaks.
Qwen Code tries the legacy handshake if the server returns an error page,
drops the request, or takes more than half the discovery budget to respond
(2.5 seconds by default, capped at five seconds). If the SDK rejects a mixed
version list (`-32022`) during the 2026-07-28 probe, a retry requires a legacy
version both sides support. HTTP 401 and 403 do not trigger fallback.
SSE (`url`) uses the legacy handshake. If you set both `httpUrl` and `url`,
Qwen Code uses `httpUrl` and can negotiate.

On 2026-07-28 connections, Qwen Code tries to reopen the change stream when
it ends. If the server explicitly refuses, Qwen Code logs a warning and keeps
the server connected. After three consecutive transport failures while
reopening the stream, Qwen Code marks the server disconnected.

### When the connection to a server is lost

In `qwen serve` and other ACP sessions, Qwen Code reconnects by itself, and the
server's tools come back once it is connected:

- **Remote servers** (HTTP, SSE): after 1 second, then at growing
  intervals of up to 30 seconds, until the server answers. A remote server that
  is down when a session starts is tried in the same way.
- **Stdio servers**: up to three times, 5 seconds apart. A server that fails to
  start at the beginning of a session is not tried again.

Qwen Code stops when the server refuses access (HTTP 401 or 403) or needs you to
sign in. Sign in or select Reconnect to connect again.

### When a server changes its tools

A server can add or remove tools while it runs, for example after you sign in
through one of its tools. When it sends `notifications/tools/list_changed`,
Qwen Code lists its tools again and updates them without reconnecting; the
server's `trust` and tool filters apply as they do at startup. The model can
find a new tool with tool search in the same turn, and in the interactive UI
the next prompt also tells the model which MCP tools were added or removed. If
listing the tools again fails, the previous tools stay in place.

### Rolling back progressive MCP

If you need the old synchronous behavior (cli waits for every MCP server
before showing any UI), set `QWEN_CODE_LEGACY_MCP_BLOCKING=1` in your
environment. This is kept as an escape hatch for at least one release.

## Safety and control

### Trust (skip confirmations)

- **Server trust** (`trust: true`): bypasses confirmation prompts for that server only in a trusted workspace (use sparingly). In [Auto Mode](./auto-mode.md) its calls still go through the classifier, because the trust also covers tools the server adds later.

### Connection-loss replay

Qwen Code only reconnects and replays the current MCP tool call when the server has `trust: true`, the workspace is trusted, and the tool explicitly declares either `idempotentHint: true` or a consistent read-only annotation. Read-only annotations conflict with `destructiveHint: true` or `idempotentHint: false` and are not replayed.

Calls with missing annotations, conflicting annotations, an untrusted server, or an untrusted workspace are not replayed after a connection failure. Qwen Code reports that the result may be unknown because the server could have completed the operation before the response was lost. Verify the outcome before trying again. This conservative behavior can differ from earlier releases that transparently retried unannotated tools.

Annotations are server-provided behavior hints, not permissions or an authorization boundary. Only configure `trust: true` for servers you control and whose annotations you have verified.

### OAuth authentication

Qwen Code supports OAuth 2.0 authentication for MCP servers. This is useful when accessing remote servers that require authentication.

#### Basic usage

When you add an MCP server with OAuth credentials, Qwen Code will automatically handle the authentication flow:

```bash
qwen mcp add --transport sse oauth-server https://api.example.com/sse/ \
  --oauth-client-id your-client-id \
  --oauth-redirect-uri https://your-server.com/oauth/callback \
  --oauth-authorization-url https://provider.example.com/authorize \
  --oauth-token-url https://provider.example.com/token
```

#### Important: Redirect URI configuration

The OAuth flow requires a redirect URI where the authorization provider sends the authentication code.

- **Local development**: By default, Qwen Code uses `http://localhost:7777/oauth/callback`. This works when running Qwen Code on your local machine with a local browser.

- **Remote/cloud deployments**: When running Qwen Code on remote servers, cloud IDEs, or web terminals, the default `localhost` redirect will NOT work. Configure `--oauth-redirect-uri` with a public URL ending in `/oauth/callback`, then reverse-proxy that path to `http://127.0.0.1:7777/oauth/callback` on the machine running Qwen Code. Qwen Code does not terminate TLS; the proxy must do so.

Example for remote servers:

```bash
qwen mcp add --transport sse remote-server https://api.example.com/sse/ \
  --oauth-redirect-uri https://your-remote-server.example.com/oauth/callback
```

For example, a reverse proxy can forward only this callback path to the local listener:

```nginx
location = /oauth/callback {
  proxy_pass http://127.0.0.1:7777;
}
```

#### Manual configuration via settings.json

You can also configure OAuth by editing `settings.json` directly:

```json
{
  "mcpServers": {
    "oauthServer": {
      "url": "https://api.example.com/sse/",
      "oauth": {
        "enabled": true,
        "clientId": "your-client-id",
        "clientSecret": "your-client-secret",
        "authorizationUrl": "https://provider.example.com/authorize",
        "tokenUrl": "https://provider.example.com/token",
        "redirectUri": "https://your-server.com/oauth/callback",
        "scopes": ["read", "write"]
      }
    }
  }
}
```

OAuth configuration properties:

| Property           | Description                                                                                                           |
| ------------------ | --------------------------------------------------------------------------------------------------------------------- |
| `enabled`          | Enable OAuth for this server (boolean)                                                                                |
| `clientId`         | OAuth client identifier (string, optional with dynamic registration)                                                  |
| `clientSecret`     | OAuth client secret (string, optional for public clients)                                                             |
| `authorizationUrl` | OAuth authorization endpoint (string, auto-discovered if omitted)                                                     |
| `tokenUrl`         | OAuth token endpoint (string, auto-discovered if omitted)                                                             |
| `scopes`           | Required OAuth scopes (array of strings)                                                                              |
| `redirectUri`      | Custom redirect URI (string). **Critical for remote deployments**. Defaults to `http://localhost:7777/oauth/callback` |
| `tokenParamName`   | Query parameter name for tokens in SSE URLs (string)                                                                  |
| `audiences`        | Audiences the token is valid for (array of strings)                                                                   |

#### Token management

OAuth tokens are automatically:

- **Stored** in `~/.qwen/mcp-oauth-tokens.json` (plaintext, mode 0600) by default. If `QWEN_CODE_FORCE_ENCRYPTED_FILE_STORAGE=true` is set, Qwen Code uses keychain-backed storage where available, or `~/.qwen/mcp-oauth-tokens-v2.json` with AES-256-GCM encryption.
- **Refreshed** when expired (if refresh tokens are available)
- **Validated** before each connection attempt

> [!WARNING]
> By default, OAuth tokens are stored unencrypted on disk. On shared or multi-user machines, set `QWEN_CODE_FORCE_ENCRYPTED_FILE_STORAGE=true` to protect credentials.

Use the `/mcp` dialog within Qwen Code to inspect MCP servers and manage
authentication interactively.

### Tool filtering (allow/deny tools per server)

Use `includeTools` / `excludeTools` to restrict tools exposed by a server (from Qwen Code’s perspective).

Example: include only a few tools:

```json
{
  "mcpServers": {
    "filteredServer": {
      "command": "python",
      "args": ["-m", "my_mcp_server"],
      "includeTools": ["safe_tool", "file_reader", "data_processor"],
      "timeout": 30000
    }
  }
}
```

### Global allow/deny lists

The `mcp` object in your `settings.json` defines global rules for all MCP servers:

- `mcp.allowed`: allow-list of MCP server names (keys in `mcpServers`)
- `mcp.excluded`: deny-list of MCP server names

Both lists support glob patterns: `*` matches any sequence of characters and `?` matches a single character (for example, `"*puppeteer*"` matches every server whose name contains `puppeteer`). Entries without glob characters are matched exactly. When a server matches both lists, `mcp.excluded` takes precedence.

Outside safe and bare modes, the built-in first-party `channel_loop` runtime server is exempt from `mcp.excluded` glob wildcards. Add the exact `"channel_loop"` entry to `mcp.excluded` to disable it. Safe and bare modes skip `mcp.excluded` from settings. Use `--disable-mcp-server channel_loop` in those modes. The `mcp.allowed` list still filters configured servers normally.

Example:

```json
{
  "mcp": {
    "allowed": ["my-trusted-server", "*-internal"],
    "excluded": ["experimental-server"]
  }
}
```

## Hosted provider examples

### Kling AI

Kling AI hosts Streamable HTTP Remote MCP servers using standard OAuth 2.1 (PKCE + dynamic client registration), with no local runtime or static API key required:

- **Global (`kling.ai`)**: `https://kling.ai/mcp/plugin`
- **China Mainland (`klingai.com`)**: `https://klingai.com/mcp/plugin`

Add the server via CLI (use `https://klingai.com/mcp/plugin` for China Mainland accounts):

```bash
qwen mcp add --transport http kling-ai https://kling.ai/mcp/plugin
```

Or add the matching entry to `.qwen/settings.json` / `~/.qwen/settings.json`:

```json
{
  "mcpServers": {
    "kling-ai": {
      "httpUrl": "https://kling.ai/mcp/plugin"
    }
  }
}
```

Then start `qwen`, run `/mcp`, and authorize access with your Kling AI account for that region.

- **Data & actions sent to Kling AI**: Prompts, reference media URLs or uploaded assets (`file_upload`), generation parameters, and OAuth account/credit/task queries are sent to Kling AI (`kling.ai` or `klingai.com`) to create or edit images and videos, manage reusable Elements, check credits, and poll asynchronous generation tasks (generations consume credits in the signed-in Kling account).
- **Documentation & policies**: [Global MCP Guide](https://kling.ai/app/mcp/guide) ([China Mainland Guide](https://klingai.com/app/mcp/guide)), [Privacy Policy](https://kling.ai/docs/privacy-policy) ([China Mainland](https://klingai.com/docs/privacy-policy)), and [User Service Agreement (Terms)](https://kling.ai/docs/user-policy) ([China Mainland](https://klingai.com/docs/user-policy)).

### Looptake

Looptake hosts a Streamable HTTP MCP server at `https://looptake.com/mcp`. It uses standard OAuth 2.1 (PKCE + dynamic client registration), so no API key is required. To use a Looptake API key instead, set it in the server's `headers` as `"Authorization": "Bearer <your-api-key>"` (or pass `-H "Authorization: Bearer <your-api-key>"` to `qwen mcp add`).

Add the server via CLI:

```bash
qwen mcp add --transport http looptake https://looptake.com/mcp
```

Or add the matching entry to `.qwen/settings.json` / `~/.qwen/settings.json`:

```json
{
  "mcpServers": {
    "looptake": {
      "httpUrl": "https://looptake.com/mcp"
    }
  }
}
```

Then start `qwen`, run `/mcp`, select `looptake`, choose **Authenticate**, and approve access with your Looptake account.

To run the server locally over stdio instead, use a Looptake API key:

```json
{
  "mcpServers": {
    "looptake": {
      "command": "npx",
      "args": ["-y", "@looptake/mcp"],
      "env": {
        "LOOPTAKE_API_KEY": "$LOOPTAKE_API_KEY"
      }
    }
  }
}
```

- **Data & actions sent to Looptake**: Prompts, reference media, and generation settings are sent to Looptake (`looptake.com`) to make images, video, voice, and music, along with account, usage, and job queries. Generation jobs consume credits in the signed-in Looptake account. Tools can also schedule and publish posts to the social accounts connected in Looptake. Tools that publish or delete run only when the call passes `confirm: true`, an argument of those Looptake tools (not a Qwen Code setting).
- **Documentation & policies**: [MCP Guide](https://looptake.com/developers/docs/mcp), [Privacy Policy](https://looptake.com/privacy), and [Terms of Service](https://looptake.com/terms).

## Troubleshooting

- **Server shows “Disconnected” in `qwen mcp list`**: verify the URL or command. The standalone probe has a fixed 10-second connection deadline, regardless of `timeout` or `discoveryTimeoutMs`. If the server takes longer to start, preinstall its dependencies or check its status with `/mcp` in a running session. If session discovery also times out, increase [`discoveryTimeoutMs`](#per-server-discoverytimeoutms).
- **Stdio server fails to start**: use an absolute `command` path, and double-check `cwd`/`env`.
- **Environment variables in JSON don’t resolve**: ensure they exist in the environment where Qwen Code runs (shell vs GUI app environments can differ).

## Reference

### `settings.json` structure

#### Server-specific configuration (`mcpServers`)

Add an `mcpServers` object to your `settings.json` file:

```json
// ... file contains other config objects
{
  "mcpServers": {
    "serverName": {
      "command": "path/to/server",
      "args": ["--arg1", "value1"],
      "env": {
        "API_KEY": "$MY_API_TOKEN"
      },
      "cwd": "./server-directory",
      "timeout": 30000,
      "trust": false
    }
  }
}
```

Configuration properties:

Required (one of the following):

| Property  | Description                                            |
| --------- | ------------------------------------------------------ |
| `command` | Path to the executable for Stdio transport             |
| `url`     | SSE endpoint URL (e.g., `"http://localhost:8080/sse"`) |
| `httpUrl` | HTTP streaming endpoint URL                            |

Optional:

| Property               | Type/Default                                  | Description                                                                                                                                                                                                                                                       |
| ---------------------- | --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `args`                 | array                                         | Command-line arguments for Stdio transport                                                                                                                                                                                                                        |
| `headers`              | object                                        | Custom HTTP headers when using `url` or `httpUrl`                                                                                                                                                                                                                 |
| `env`                  | object                                        | Environment variables for the server process. Values can reference environment variables using `$VAR_NAME` or `${VAR_NAME}` syntax                                                                                                                                |
| `cwd`                  | string                                        | Working directory for Stdio transport                                                                                                                                                                                                                             |
| `timeout`              | number<br>(default: 600,000)                  | Request timeout in milliseconds (default: 600,000ms = 10 minutes)                                                                                                                                                                                                 |
| `versionNegotiation`   | `"auto" \| "legacy"`<br>(default: `"legacy"`) | `"auto"` probes a disposable stdio process or a Streamable HTTP server (`httpUrl`) before connecting. SSE (`url`) uses the legacy handshake. `httpUrl` takes precedence over `url`. The default `"legacy"` skips negotiation.                                     |
| `trust`                | boolean<br>(default: false)                   | When `true`, bypasses tool call confirmations for this server in a trusted workspace (default: `false`)                                                                                                                                                           |
| `includeTools`         | array                                         | List of tool names to include from this MCP server. When specified, only the tools listed here will be available from this server (allowlist behavior). If not specified, all tools from the server are enabled by default.                                       |
| `excludeTools`         | array                                         | List of tool names to exclude from this MCP server. Tools listed here will not be available to the model, even if they are exposed by the server.<br>Note: `excludeTools` takes precedence over `includeTools` - if a tool is in both lists, it will be excluded. |
| `targetAudience`       | string                                        | The OAuth Client ID allowlisted on the IAP-protected application you are trying to access. Used with `authProviderType: 'service_account_impersonation'`.                                                                                                         |
| `targetServiceAccount` | string                                        | The email address of the Google Cloud Service Account to impersonate. Used with `authProviderType: 'service_account_impersonation'`.                                                                                                                              |

### MCP App resource limits

MCP Apps can return bundled HTML larger than the default 1 MiB or take longer
than the default 10 seconds to load. Configure only the server that needs more
headroom in `settings.json`:

```json
{
  "mcpServers": {
    "amplitude": {
      "httpUrl": "https://mcp.amplitude.com/mcp",
      "appResourceMaxBytes": 4194304,
      "appResourceTimeoutMs": 120000
    }
  }
}
```

Amplitude still requires OAuth authentication. These settings do not enable
additional App bridge capabilities or guarantee that every App is compatible.

- `appResourceMaxBytes`: maximum decoded HTML size in UTF-8 bytes. Defaults to
  1,048,576 (1 MiB); clamped to 1–4,194,304 bytes (4 MiB).
- `appResourceTimeoutMs`: resource-read deadline, independent of tool execution
  when explicitly set; clamped to 100–120,000 ms. Without an override, the
  deadline remains the smaller of the general `timeout` and 10,000 ms.
- Finite values are rounded down and clamped. Nonnumeric or nonfinite values
  fall back to defaults. Cancellation remains effective at any configured limit.

A limit failure preserves the successful tool result and displays a warning
with the applicable configuration key. Larger HTML stays outside model context,
while increasing retained transcript and replay size. The size check happens
**after** the SDK reads the response; it does not cap network transfer or peak
memory. These two limit settings do not change the sandbox or CSP.

App HTML is mounted only in a daemon-backed WebShell session and in replay of
a recorded transcript. Terminal and headless sessions render the fallback text
instead, so there these keys change only the warning text, the fetch cost and
latency, and the retained transcript size.

Set these keys in the same source that declares the server. Configuration
sources replace whole server objects by precedence rather than merging fields,
so a same-named entry added in another file shadows the original server
instead of adjusting its limits.

<a id="qwen-mcp-cli"></a>

### Manage MCP servers with `qwen mcp`

You can always configure MCP servers by manually editing `settings.json`, but the CLI is usually faster.

Registered global options can appear between `mcp` and its subcommand: `qwen mcp --debug list` runs the list command. The management fast path honors `--safe-mode` during dispatch, so list and reconnect skip live probes. Other prefix options are accepted for compatibility but are not applied, including `--debug`, `--proxy`, `--insecure`, and `--telemetry-*`. `--help` still prints MCP help without running a subcommand. Adding a global prefix does not change how server arguments are parsed; for example, `qwen mcp --debug add srv docker run -d alpine` preserves `-d` in the saved command.

An explicit `--` immediately after `mcp` disables global-option prefix parsing. `qwen mcp -- list` still runs the list command, while `qwen mcp -- --safe-mode remove srv` prints MCP help without removing the server.

#### Adding a server (`qwen mcp add`)

Put server-only options after `--` to preserve them literally; for example, `qwen mcp add srv docker run -- --env-file .env image` retains the env-file option and its value. Before that separator, ambiguous options such as `--env-file` are rejected before settings are written.

```bash
qwen mcp add [options] <name> <commandOrUrl> [args...]
```

| Argument/Option             | Description                                                         | Default                                | Example                                                            |
| --------------------------- | ------------------------------------------------------------------- | -------------------------------------- | ------------------------------------------------------------------ |
| `<name>`                    | A unique name for the server.                                       | —                                      | `example-server`                                                   |
| `<commandOrUrl>`            | The command to execute (for `stdio`) or the URL (for `http`/`sse`). | —                                      | `/usr/bin/python` or `http://localhost:8`                          |
| `[args...]`                 | Optional arguments for a `stdio` command.                           | —                                      | `--port 5000`                                                      |
| `-s`, `--scope`             | Configuration scope (user or project).                              | `user`                                 | `-s user`                                                          |
| `-t`, `--transport`         | Transport type (`stdio`, `sse`, `http`).                            | `stdio`                                | `-t sse`                                                           |
| `-e`, `--env`               | Set environment variables.                                          | —                                      | `-e KEY=value`                                                     |
| `-H`, `--header`            | Set HTTP headers for SSE and HTTP transports.                       | —                                      | `-H "X-Api-Key: abc123"`                                           |
| `--timeout`                 | Set connection timeout in milliseconds.                             | —                                      | `--timeout 30000`                                                  |
| `--trust`                   | Trust the server; skip confirmations in trusted workspaces.         | — (`false`)                            | `--trust`                                                          |
| `--description`             | Set the description for the server.                                 | —                                      | `--description "Local tools"`                                      |
| `--include-tools`           | A comma-separated list of tools to include.                         | all tools included                     | `--include-tools mytool,othertool`                                 |
| `--exclude-tools`           | A comma-separated list of tools to exclude.                         | none                                   | `--exclude-tools mytool`                                           |
| `--oauth-client-id`         | OAuth client ID for MCP server authentication.                      | —                                      | `--oauth-client-id your-client-id`                                 |
| `--oauth-client-secret`     | OAuth client secret for MCP server authentication.                  | —                                      | `--oauth-client-secret your-client-secret`                         |
| `--oauth-redirect-uri`      | OAuth redirect URI for authentication callback.                     | `http://localhost:7777/oauth/callback` | `--oauth-redirect-uri https://your-server.com/oauth/callback`      |
| `--oauth-authorization-url` | OAuth authorization URL.                                            | —                                      | `--oauth-authorization-url https://provider.example.com/authorize` |
| `--oauth-token-url`         | OAuth token URL.                                                    | —                                      | `--oauth-token-url https://provider.example.com/token`             |
| `--oauth-scopes`            | OAuth scopes (comma-separated).                                     | —                                      | `--oauth-scopes scope1,scope2`                                     |

> `--oauth-*` flags apply only to `--transport sse` and `--transport http`. Combining them with `--transport stdio` is rejected.

#### Removing a server (`qwen mcp remove`)

```bash
qwen mcp remove <name>
```
