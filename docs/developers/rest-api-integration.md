# REST API integration guide

For teams putting Qwen Code inside their own product over HTTP: run `qwen serve`
as a backend and drive it from your own front end.

This page is the entry point. The curated
[Daemon REST API reference](./daemon-rest-api-reference.md) covers the stable
integration surface and links to its OpenAPI 3.1 contract. The full protocol is
[`qwen-serve-protocol.md`](./qwen-serve-protocol.md); the internals are the
[daemon deep dive](./daemon/00-index.md); a runnable TypeScript walkthrough is
[`examples/daemon-client-quickstart.md`](./examples/daemon-client-quickstart.md).

## Which paths exist

Seven ways to build on the daemon, separated by one question — **how much of the
front end do you own?**

| Path                                 | You own                                      | Status                                                                                                                                                                                                     |
| ------------------------------------ | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| daemon + bundled Web Shell           | nothing — use it as shipped                  | ships today ([user guide](../users/qwen-serve.md))                                                                                                                                                         |
| daemon `--no-web` + your own UI      | the entire front end                         | ships today — **this page**                                                                                                                                                                                |
| daemon + branded Web Shell           | branding, not code                           | not built ([#11357](https://github.com/QwenLM/qwen-code/issues/11357))                                                                                                                                     |
| daemon + self-hosted Web Shell build | the front-end build                          | not built ([#11358](https://github.com/QwenLM/qwen-code/issues/11358))                                                                                                                                     |
| daemon via SDK `DaemonClient`        | client code, never raw HTTP                  | ships today ([TS](./sdk-typescript.md), [Java](./sdk-java.md)) — the [Python SDK](./sdk-python.md) is process-transport-only and has no daemon client, so a Python integration drives path 2 over raw HTTP |
| daemon via MCP bridge                | nothing — another agent drives it            | ships as `qwen-serve-mcp` in `@qwen-code/sdk` — see [Drive the daemon through MCP](#drive-the-daemon-through-mcp)                                                                                          |
| embeddable Web Shell components      | your app and server; QC supplies the chat UI | workspace-internal (not yet on npm) — build from the monorepo, see [Embed the Web Shell](#embed-the-web-shell)                                                                                             |

Headless `qwen -p` and ACP over stdio for editors are separate integration
paths. Channels and extensions can also run through the daemon; see the
[channel guide](../users/features/channels/overview.md) and
[Extension reference](./qwen-serve-protocol.md#extension-management-v2-wire-contract).

### Drive the daemon through MCP

`@qwen-code/sdk` publishes `qwen-serve-mcp`, a stdio MCP server that maps its
tools to a running daemon. Start `qwen serve`, then add this server to any MCP
client on Node.js 22 or newer:

```json
{
  "mcpServers": {
    "qwen-serve-bridge": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "-p", "@qwen-code/sdk", "qwen-serve-mcp"],
      "env": {
        "QWEN_DAEMON_URL": "http://127.0.0.1:4170",
        "QWEN_DAEMON_TOKEN": "<your-token>",
        "QWEN_WORKSPACE_CWD": "/path/to/your/project"
      }
    }
  }
}
```

`QWEN_DAEMON_URL` defaults to `http://127.0.0.1:4170`;
`QWEN_DAEMON_TOKEN` carries the daemon bearer token when authentication is
enabled; and `QWEN_WORKSPACE_CWD` optionally supplies the default workspace for
session creation — the path must already be registered with the daemon (start
it with `--workspace <path>`), because the value is forwarded verbatim as
`POST /session`'s `cwd` and an unregistered path makes every
session-establishing tool fail with `400 workspace_mismatch`; leave it unset to
use the primary workspace. These names are read by the MCP bridge. Daemon
channel and TUI adapters instead use `QWEN_DAEMON_WORKSPACE` for their
workspace override; they also read `QWEN_DAEMON_URL` and `QWEN_DAEMON_TOKEN`.
Leave `QWEN_BRIDGE_ALLOW_GLOBAL_SCOPE` unset unless the MCP client is trusted
to perform restricted writes. Set it to `true` to enable exactly: the
`auto-edit`, `auto` and `yolo` approval modes plus any `persist: true`
approval-mode write; workspace tool toggling; MCP server restart; and
global-scope memory and agent writes. Switching between `plan` and `default`
and workspace-scope memory writes work without it. The package's
[bridge README](https://github.com/QwenLM/qwen-code/blob/main/packages/sdk-typescript/src/daemon-mcp/serve-bridge/README.md)
lists every tool and the programmatic API.

### Embed the Web Shell

Use `@qwen-code/web-shell` when your React application should own the page and
server while Qwen Code supplies the chat UI. The package is workspace-internal
for now — no release step publishes it to npm yet — so build it from the
[monorepo](https://github.com/QwenLM/qwen-code) and depend on it by path, the
same way `packages/web-templates` consumes it:

```bash
cd qwen-code
npm ci
npm run build --workspace=@qwen-code/web-shell
```

Then in your application:

```bash
npm install @qwen-code/sdk react react-dom
npm install file:../qwen-code/packages/web-shell
```

```tsx
import { WebShellWithProviders } from '@qwen-code/web-shell';

<WebShellWithProviders
  baseUrl="https://daemon.example.com"
  token={daemonToken}
  sessionId={sessionId}
  sessionContext={{ kind: 'standalone' }}
/>;
```

This direct browser connection is suitable only for the trusted,
single-operator model described below: the `token` grants the browser full
daemon authority. When the application and daemon use different origins, start
the daemon with `--allow-origin <application-origin>`; a non-loopback origin
also requires a bearer token, and the daemon refuses to start without one —
see [Start the daemon](#start-the-daemon). The package also exports
providers for sharing one daemon session across several views and a separate
`@qwen-code/web-shell/transcript` entry point for read-only transcript
rendering. See the
[package README](https://github.com/QwenLM/qwen-code/blob/main/packages/web-shell/README.md)
for those variants and the prop contract.

To hide `/approval-mode` from suggestions in the main composer, split panes
and side sessions, pass `hiddenSlashCommands={['approval-mode']}`. This also
hides the entry in local `/help`. Use `allowedApprovalModes={[]}` separately
to disable the picker. Neither option restricts access to the daemon API.

By default, `hiddenSlashCommands` matches commands and skills by name. Hiding `diff`
also removes a user or workspace skill named `diff` from skill suggestions
and the `skills` list passed to `renderFooter`. To hide only built-ins and keep
same-named skills and custom commands, set `hiddenSlashCommandScope="builtins"`
as the VS Code companion does. This changes only suggestions and local help.
Managed sessions use a separate command list.

Manual submission still depends on the composer. For example, suppose the
host hides `plan`, the session is idle, Plan mode is available, and the host
does not intercept the command. Typing `/plan on` in the main composer sends
the literal text as a prompt. A split pane or side session handles the same
command locally and enables Plan mode for that session.

## Two things to know before designing

**The daemon does not run inference in-process.** It spawns `qwen --acp` child
processes and brokers between them and HTTP. It runs the CLI entry script under
the same Node binary, using `QWEN_CLI_ENTRY` or otherwise `process.argv[1]`.
An embedding Node backend must point `QWEN_CLI_ENTRY` at the installed Qwen CLI
entry script; there is no `qwen` lookup on `PATH`. A missing entry point surfaces
as `MissingCliEntryError`.

In steady state there is **one child per active workspace runtime**, not one per
session. Every session in a workspace multiplexes onto that child and shares its
process, OAuth state, file cache and hierarchy-memory parse. So the fault domain
is the workspace: if the child exits, every session multiplexed onto it is torn
down together. Size the container for the daemon plus one child per registered
workspace, with headroom for one extra child per runtime during a channel swap.
When sessions must fail independently, run separate daemons —
`--max-sessions` caps concurrency, not blast radius.

**Authentication is single-operator.** The runtime bearer token grants the
whole bearer-gated API, and a trusted loopback caller gets full authority
including code execution as the daemon user. There is no per-end-user principal
model. If you are putting
this behind a multi-user product, your backend owns user identity and must not
hand the daemon token to browsers. Containerised deployments must apply the
same listener, token, and browser-origin rules. Multi-tenant deployments also
require an external orchestrator with separate daemons for independent
security principals — see
[Before you expose it](../users/qwen-serve.md#before-you-expose-it)
and
[Multi-session & multi-workspace deployment](../users/qwen-serve-sessions.md#multi-session--multi-workspace-deployment)
in the user guide.

Configured channel webhook ingress (`POST /channels/:channelName/webhooks/:source`)
uses its own `x-qwen-webhook-secret` authentication before bearer
authentication; it is inert until a channel webhook source is configured.

## Start the daemon

Generate the token once in terminal 1. The shell builtin prints it so you can
paste the same value into the hidden prompt shown below in every other terminal:

```bash
export QWEN_SERVER_TOKEN="$(openssl rand -hex 32)"
printf 'Copy this token to the other terminals: %s\n' "$QWEN_SERVER_TOKEN"
export DAEMON_URL=http://127.0.0.1:4170
```

Terminal 1 — this command blocks, so leave it running:

```bash
qwen serve --no-web --require-auth \
  --hostname 0.0.0.0 --port 4170 \
  --workspace /srv/project
```

In every other terminal, paste the token printed by terminal 1 when `read`
prompts for it. This keeps the token out of shell history and child-process
arguments:

```bash
read -rsp 'QWEN_SERVER_TOKEN: ' QWEN_SERVER_TOKEN; printf '\n'
export QWEN_SERVER_TOKEN
export DAEMON_URL=http://127.0.0.1:4170
```

`DAEMON_URL` is the loopback base URL every client command below uses — export
it, with the same value, in each terminal you run them in — and it matches
`servers[0].url` in the [OpenAPI artifact](./daemon-rest-api-reference.md). The
daemon still binds `0.0.0.0` so a remote host can reach it, but do not point
`DAEMON_URL` at that host in plaintext: a bearer token that can drive a shell is
readable by anyone on the path. Reach a non-loopback host over TLS (see below).

`--no-web` preserves the routes listed below, but disables Web Shell assets and
dependent surfaces: on macOS the `/live/*` routes and `/live/host` socket, and on
every platform `GET /mcp-app-sandbox`. Pass the token by environment rather than
`--token`, which is readable by any local user through `/proc/<pid>/cmdline`.

The Bash examples below pass the Authorization header through a file descriptor
using the shell's `printf` builtin, keeping the token out of curl's arguments.
They require Bash, curl, and jq. For cross-device access, terminate TLS as
described in [HTTPS / TLS for mobile and cross-device access](../users/qwen-serve-security.md#https--tls);
the daemon then serves `https://` on the same port, so re-export `DAEMON_URL`
with the `https://` scheme before running the commands below.

## The routes an integration actually uses

Most of what the daemon registers exists to drive the Web Shell — git
operations, extension install, workspace trust, voice, scheduled tasks — and
changes with that UI. The subset below is an order of magnitude smaller.

These are the ones a REST integration needs. Treat the rest as internal.

### Discovery

| Route                                                            | Purpose                                                                      |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| [`GET /health`](./qwen-serve-protocol.md#get-health)             | Liveness probe                                                               |
| [`GET /capabilities`](./qwen-serve-protocol.md#get-capabilities) | Preflight — read `workspaceCwd` and `policy.permission` before anything else |

### Session lifecycle

| Route                                                                                                                                                 | Purpose                                                               |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| [`POST /session`](./qwen-serve-protocol.md#post-session)                                                                                              | Create. Send `sessionScope: "thread"` for an independent conversation |
| [`POST /sessions/catalog`](./qwen-serve-protocol.md#post-sessionscatalog)                                                                             | Independent workspace pages with optional per-member ETag replay      |
| [`DELETE /session/:id`](./qwen-serve-protocol.md#delete-sessionid)                                                                                    | Close. The persisted session survives and can be reloaded             |
| [`POST /session/:id/load`](./qwen-serve-protocol.md#post-sessionidload) · [`POST /session/:id/resume`](./qwen-serve-protocol.md#post-sessionidresume) | Restore a persisted session                                           |
| [`POST /session/:id/heartbeat`](./qwen-serve-protocol.md#post-sessionidheartbeat)                                                                     | Defer the idle reaper                                                 |
| [`PATCH /session/:id/metadata`](./qwen-serve-protocol.md#patch-sessionidmetadata)                                                                     | Session metadata                                                      |
| [`POST /session/:id/model`](./qwen-serve-protocol.md#post-sessionidmodel)                                                                             | Switch model within the bound service                                 |
| [`GET /session/:id/status`](./qwen-serve-protocol.md#get-sessionidstatus)                                                                             | Runtime status                                                        |

### Prompting and streaming

| Route                                                                                                                                                                   | Purpose                                                                                   |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| [`POST /session/:id/prompt`](./qwen-serve-protocol.md#post-sessionidprompt)                                                                                             | Submit. Returns `202` on **admission**, not completion                                    |
| [`POST /session/:id/cancel`](./qwen-serve-protocol.md#post-sessionidcancel)                                                                                             | Cancel the active prompt only; queued prompts behind it continue                          |
| [`POST /session/:id/retry-now`](./qwen-serve-protocol.md#post-sessionidretry-now)                                                                                       | Skip the active model-retry backoff wait                                                  |
| [`GET /session/:id/events`](./qwen-serve-protocol.md#get-sessionidevents-sse)                                                                                           | SSE stream. Subscribe **before** prompting                                                |
| [`GET /session/:id/transcript`](./qwen-serve-protocol.md#get-sessionidtranscript)                                                                                       | Conversation history                                                                      |
| [`GET /session/:id/context`](./qwen-serve-protocol.md#get-sessionidcontext)                                                                                             | Top-level model, mode, and config-option state; virtual subagents return an empty `state` |
| [`GET /session/:id/export`](./qwen-serve-protocol.md#get-sessionidexport) · [`GET /session/:id/pending-prompts`](./qwen-serve-protocol.md#get-sessionidpending-prompts) | Export the persisted transcript · list queued prompts                                     |

When a live session is waiting in model-retry backoff, `GET /session/:id/status`
(and active workspace session rows / live-state) carries an optional
`retryStatus` object while the session SSE stream emits `retry_status` frames:
`{sessionId, active: true, attempt, maxRetries, delayMs, retryAt, statusCode?, phase?, errorMessage?}`
followed by `{sessionId, active: false}` once retrying clears. The state is
live-only and never persisted; `POST /session/:id/retry-now` skips the wait.

Token usage is not part of this surface: for a top-level session,
`GET /session/:id/context` returns the live model, mode, and
configuration-option state. A `subagent.`-prefixed virtual session id resolves
against its parent runtime and returns an empty `state` object. Usage counters
sit on `GET /session/:id/context-usage`, a route this contract does not specify
— it carries the `session_context_usage` capability tag and is described only
in the internal [session lifecycle notes](./daemon/08-session-lifecycle.md#context-usage-session_context_usage-capability-tag).

### Permissions

| Route                                                                                                   | Purpose                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`POST /session/:id/permission/:requestId`](./qwen-serve-protocol.md#post-sessionidpermissionrequestid) | Answer a `permission_request`. Routed to the runtime that owns the session and never falls back to the primary bridge; an untrusted non-primary owner is rejected, while an untrusted primary owner proceeds to the active permission policy                                                |
| [`POST /permission/:requestId`](./qwen-serve-protocol.md#post-permissionrequestid)                      | Process-global form, wired to the **primary** workspace's bridge only: it `404`s for a session owned by another registered runtime, with the same body as a lost vote under the default `first-responder` policy — so a `404` here does not by itself mean the request was already answered |

### Read-only workspace context

| Route                                                                                                                                                   | Purpose                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| [`GET /file`](./qwen-serve-protocol.md#get-file) · [`GET /file/bytes`](./qwen-serve-protocol.md#get-filebytes)                                          | Read a file, or a byte range                                                                                                        |
| [`GET /stat`](./qwen-serve-protocol.md#get-stat) · [`GET /list`](./qwen-serve-protocol.md#get-list) · [`GET /glob`](./qwen-serve-protocol.md#get-glob)  | Path metadata, directory listing, glob                                                                                              |
| [`GET /workspace/tools`](./qwen-serve-protocol.md#get-workspacetools)                                                                                   | Tools reported by the live ACP child; without one, the response has `acpChannelLive: false`, `tools: []`, and a `not_started` error |
| [`GET /workspaces/:workspace/github/prs/:number/discussion-summary`](./qwen-serve-protocol.md#get-workspacesworkspacegithubprsnumberdiscussion-summary) | On-demand read-only PR verification report summary, unresolved review threads, and recent comments via the host `gh` CLI            |

### Session reports

| Route                                                                                      | Purpose                                                            |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| [`GET /session/:id/report`](./qwen-serve-protocol.md#get-sessionidreport)                  | Read the persisted analysis-report draft and its revision          |
| [`PUT /session/:id/report`](./qwen-serve-protocol.md#put-sessionidreport)                  | Compare-and-swap save a v1 report snapshot                         |
| [`DELETE /session/:id/report`](./qwen-serve-protocol.md#delete-sessionidreport)            | Delete or explicitly discard a draft while preserving its revision |
| [`POST /session/:id/report/preview`](./qwen-serve-protocol.md#post-sessionidreportpreview) | Render the saved revision as self-contained HTML                   |

The TypeScript client exposes these operations through `DaemonClient.sessionReport`.
The route is `persisted-workspace` scoped and does not fall back to the primary
workspace.

## Minimal flow

**1. Preflight.** Read `workspaceCwd` (so you can omit `cwd` on create) and
`policy.permission` (so you know who may answer permission requests).

```bash
curl -sH @<(printf 'Authorization: Bearer %s\n' "$QWEN_SERVER_TOKEN") "$DAEMON_URL/capabilities"
```

**2. Create a session.** Use `sessionScope: "thread"` unless callers are meant
to share one conversation — the default `"single"` makes a second
same-workspace create _reuse_ the existing session, serialising unrelated
callers through one queue.

```bash
SESSION_JSON="$(curl -sX POST "$DAEMON_URL/session" \
  -H @<(printf 'Authorization: Bearer %s\n' "$QWEN_SERVER_TOKEN") -H 'Content-Type: application/json' \
  -d '{"sessionScope":"thread"}')" || echo "create failed (curl exit $?)" >&2
printf '%s\n' "$SESSION_JSON"
SID="$(printf '%s' "$SESSION_JSON" | jq -er '.sessionId // empty')"
export SID
: "${SID:?no sessionId in the create response}"
# → {"sessionId":"…","workspaceCwd":"/srv/project","attached":false}
```

**3. Subscribe before prompting.** Run this in a second terminal with the same
`QWEN_SERVER_TOKEN` and `DAEMON_URL`, and with `SID` set to the `sessionId` step
2 printed: exports do not cross terminals, so re-export the token and
`DAEMON_URL` there and set `SID` to that `sessionId` yourself. Do not paste the
block back into terminal 1 — its `SID=` assignment would overwrite the value
steps 4-6 use. `Last-Event-ID: 0` replays from the oldest
retained event, which is how you catch events fired between create and
subscribe — notably `model_switch_failed`. On an **attach** (the default
`sessionScope: "single"` reusing an existing session) that event is the only
signal that a bad `modelServiceId` was rejected, because the failure is
deliberately not propagated as an HTTP error. On a **fresh create** that carries
`modelServiceId` — which step 2's body does not — the `200` body also carries
`modelApplied`, `false` when the switch was rejected, and that is the
deterministic one to act on rather than an event on a bounded ring. A create
carrying neither `modelServiceId` nor `startupConfig` has no `modelApplied` key
of its own — one that coalesced with an in-flight spawn reports the spawn
owner's `modelApplied`, which is why the attach signal to act on stays
`model_switch_failed`.

To confirm a startup selection instead of using legacy best-effort switching,
preflight `session_startup_config` and send `startupConfig: { modelServiceId,
reasoningEffort? }`. Model-only creation works without a reasoning control; an
explicit unsupported effort fails with `422 startup_config_rejected` rather than
returning `modelApplied: false`. Startup does not write shared defaults.

```bash
# terminal 2 — re-export what you need; shell variables do not cross terminals
# export QWEN_SERVER_TOKEN='<the token from step 1>'
# export DAEMON_URL=http://127.0.0.1:4170
SID='<sessionId from step 2>'
curl -N "$DAEMON_URL/session/$SID/events" \
  -H @<(printf 'Authorization: Bearer %s\n' "$QWEN_SERVER_TOKEN") \
  -H 'Accept: text/event-stream' -H 'Last-Event-ID: 0'
```

Each `data:` line is a full envelope on one line; the envelope's `type` matches
the `event:` line.

Replay is limited by `--event-ring-size` and a fixed 8 MiB per-subscription byte
budget. If the stream emits `state_resync_required` with
`reason: "replay_budget_exceeded"`, recover through `POST /session/:id/load`
instead of treating the replay as complete.

**4. Prompt.** `202` means admitted, not finished. Correlate `turn_complete` /
`turn_error` on the stream by `promptId`. Read `stopReason` on `turn_complete`;
on `turn_error`, read `message` and any optional `code` / `errorKind` — see
[`POST /session/:id/prompt`](./qwen-serve-protocol.md#post-sessionidprompt).

```bash
curl -sX POST "$DAEMON_URL/session/$SID/prompt" \
  -H @<(printf 'Authorization: Bearer %s\n' "$QWEN_SERVER_TOKEN") -H 'Content-Type: application/json' \
  -d '{"prompt":[{"type":"text","text":"What does src/main.ts do?"}]}'
# → 202 {"promptId":"…","lastEventId":42}
```

**5. Answer permission requests.** When the agent wants to run a tool _and its
approval mode asks for confirmation_, it emits `permission_request` and the turn
blocks until someone answers or you cancel — **by default there is no timeout**
(`--permission-response-timeout-ms` defaults to `0` = wait indefinitely), so an
unanswered request keeps holding a slot in the session's prompt queue until you
cancel or close the session. Arm your own deadline if the flow needs one.

The mode is the child's own Qwen setting `tools.approvalMode`, resolved from the
daemon host's and the `--workspace` directory's settings. Attended ACP / `--acp`
children boot **Ask Permissions** (`default`) when that key is unset, so writes
and non-read-only shell emit `permission_request`. The interactive TUI still
defaults to `auto` in a trusted folder unless the key is pinned; one-shot
(`qwen -p`) and ACP children use Ask Permissions when the key is unset. An
untrusted or undecided folder is forced down to Ask Permissions. Unattended
scheduled-task children honor an operator pin (`plan` / `default` / `auto` / …)
and only elevate the implicit ACP ask-default to `auto`. A `default` pin — or
safe mode, including `--safe-mode` — leaves a fire on ask: with no permission
timeout it blocks until cancelled, so set `--permission-response-timeout-ms` if
nobody will answer. Bare mode is not part of that promise: `QWEN_CODE_SIMPLE`
is scrubbed from ACP children. Model-facing `create_sub_session` does not
re-read that pin: a same-workspace child inherits the caller's live mode, so a
default caller still emits `permission_request` for writes. A cross-workspace
child boots from that workspace's own policy and is then narrowed (or refused
as `approval_mode_incompatible`). Even an AUTO child still asks for
`permissions.ask` matches and for restricted or protected writes outside the
workspace; ordinary temp and scratch writes are allowed, and other local writes
outside the workspace go to the classifier. For an untrusted
workspace folder the unattended resolver derives `auto` as usual, the child's
trust gate rejects it, and the spawn fails rather than running on ask. That is
why one deployment sees these events and another sees none, and
`GET /capabilities` reports the vote-mediation policy rather than the approval
mode, so preflight will not tell you which posture you are in. If your
integration depends on approval gating, pin `tools.approvalMode` explicitly and
decide up front how it answers.

Answer on the session-scoped route: it reaches the owning workspace whenever
exactly one live runtime owns the session, and never falls back to the primary
bridge. An untrusted non-primary owner returns `403 untrusted_workspace`; the
primary runtime is exempt from this trust check, so an untrusted primary owner
may accept the vote. An unresolved owner fails closed instead of voting on the
wrong runtime — `404 session_not_found`, `500 ambiguous_session_owner`, or
`503 workspace_runtime_unavailable` with `Retry-After: 1` (retry; the vote was
not recorded). Copy `data.requestId` from the `permission_request` event and
set it before voting:

```bash
export REQUEST_ID='<data.requestId>'
curl -sX POST "$DAEMON_URL/session/$SID/permission/$REQUEST_ID" \
  -H @<(printf 'Authorization: Bearer %s\n' "$QWEN_SERVER_TOKEN") -H 'Content-Type: application/json' \
  -d '{"outcome":{"outcome":"selected","optionId":"proceed_once"}}'
```

**6. Close.** `DELETE /session/$SID` → `204`. The on-disk session is retained.

## Operations

| Concern          | Where                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Concurrency caps | `--max-sessions`, `--max-total-sessions`; over-cap creates return `503` with `Retry-After`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Rate limiting    | `--rate-limit` plus the per-class `--rate-limit-*` flags                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Idle cleanup     | `--session-idle-timeout-ms`; keep alive with `POST /session/:id/heartbeat`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Memory           | `--child-heap-mode` defaults to `observe`; opt-in `admit` and `enforce` refuse new ACP children at the modeled count limit with HTTP 503 and `code: "acp_child_capacity_exhausted"`. Before rejecting, a fully managed daemon may reclaim one least-recently-used empty ACP from a different, trusted, active non-internal workspace runtime owned by the daemon, with no live sessions or pending work and retry admission once. If no other workspace qualifies (including the single-workspace case), the rejection is unchanged. Loaded sessions remain protected; workspace registration and saved history survive reclamation. `--memory-budget-mb` controls the adaptive live-journal growth pool for `POST /session/:id/load`, not SSE replay; pinning either `--max-journal-bytes` or `--max-journal-events` disables growth. Experimental opt-in `enforce` also sets each managed child's fixed old-space ceiling from the modeled budget; other modes keep legacy host-derived arguments. `limits.memory.enforced` reports that wiring, not an RSS guarantee. Calibrate the workload before enabling; restart with `admit` to roll back. See [Configuration](./daemon/17-configuration.md) for budget calculation. SSE replay is separately bounded by `--event-ring-size` and a fixed 8 MiB per-subscription budget; an omitted tail produces `state_resync_required` with `reason: "replay_budget_exceeded"` |
| Prompt deadlines | `--prompt-deadline-ms`; expiry emits `turn_error`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Errors           | [Error taxonomy](./daemon/18-error-taxonomy.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Observability    | [Observability](./daemon/19-observability.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Full flag list   | [Configuration](./daemon/17-configuration.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

## External supervisor recipe

When another agent runtime or orchestrator drives `qwen serve` sessions
autonomously — rather than a human UI — build on [Minimal flow](#minimal-flow)
with a split monitoring loop, queued-prompt steering, and an explicit approval
strategy. If the orchestrating agent speaks MCP and does not need raw HTTP,
start with [Drive the daemon through MCP](#drive-the-daemon-through-mcp).

### Monitoring cadence: what to subscribe vs. what to poll

Keep progress detail on SSE and liveness checks on a light status poll:

- **Subscribe to `GET /session/:id/events`** for real-time output,
  `permission_request` frames, and turn terminals (`turn_complete` /
  `turn_error`, correlated by `promptId`). On cold reconnects, pass
  `?maxQueued=1024` (range `16`–`2048`, default `256`; preflight
  `slow_client_warning`) so live frames arriving during replay do not trip
  `slow_client_warning` (at 75% backlog) or `client_evicted`. Because the
  replay ring is bounded (`--event-ring-size`, default `8000`; see
  [SSE Event Bus](./daemon/10-event-bus.md)), treat any
  `state_resync_required` frame (`ring_evicted`, `epoch_reset`,
  `seeded_replay_not_in_ring`, or `replay_budget_exceeded`) as a signal to
  resync through `POST /session/:id/load` rather than assuming replay is
  lossless.
- **Poll `GET /session/:id/status` lightly** (for example every 1–3 s over
  loopback) for cheap liveness: `hasActivePrompt`, `clientCount`,
  `isWaitingForPermission`, `pendingInteractionCount`, and live `retryStatus`.
  `404` means no live session owner; `503` means the owning runtime is
  temporarily unavailable (see
  [`GET /session/:id/status`](./qwen-serve-protocol.md#get-sessionidstatus)).
  During long idle windows between turns, call `POST /session/:id/heartbeat`
  before `--session-idle-timeout-ms` expires.
- **Reconcile the FIFO after reconnects with `GET /session/:id/pending-prompts`**
  (the authoritative `running` / `queued` list; see
  [`GET /session/:id/pending-prompts`](./qwen-serve-protocol.md#get-sessionidpending-prompts)).
  Do not key turn completion on `pending_prompt_completed`: it is queue-view
  bookkeeping only — the first prompt on an idle session emits no queue events,
  and an errored turn still reports `state: "completed"` while the failure
  rides on `turn_error` (see
  [Pending prompt queue](./daemon/09-event-schema.md#pending-prompt-queue)).

```bash
# 1. Subscribe to SSE with extra live backlog headroom for reconnect replay
curl -N "$DAEMON_URL/session/$SID/events?maxQueued=1024" \
  -H @<(printf 'Authorization: Bearer %s\n' "$QWEN_SERVER_TOKEN") \
  -H 'Accept: text/event-stream' -H 'Last-Event-ID: 0'

# 2. Light liveness poll (every 1-3 s locally)
curl -sH @<(printf 'Authorization: Bearer %s\n' "$QWEN_SERVER_TOKEN") \
  "$DAEMON_URL/session/$SID/status" | jq '{hasActivePrompt, isWaitingForPermission, pendingInteractionCount, clientCount}'

# 3. Reconcile active and queued prompts after a disconnect
curl -sH @<(printf 'Authorization: Bearer %s\n' "$QWEN_SERVER_TOKEN") \
  "$DAEMON_URL/session/$SID/pending-prompts" | jq '.pendingPrompts'
```

### Steering a running turn (queued prompt + cancel)

A `POST /session/:id/prompt` sent while a turn is active queues behind it in
the session's FIFO rather than interrupting. `POST /session/:id/cancel` (`204`)
cancels **only the active prompt** (and resolves any pending permission on that
turn as `cancelled`); once the active turn finishes winding down with
`stopReason: "cancelled"`, the daemon promotes the next queued prompt
automatically without a second `POST /prompt` (see the multi-prompt contract in
[`POST /session/:id/cancel`](./qwen-serve-protocol.md#post-sessionidcancel)).

To redirect a long-running session onto a new instruction, enqueue the steering
prompt first and then cancel the active turn:

```bash
# Queue the replacement instruction behind the running turn
curl -sX POST "$DAEMON_URL/session/$SID/prompt" \
  -H @<(printf 'Authorization: Bearer %s\n' "$QWEN_SERVER_TOKEN") -H 'Content-Type: application/json' \
  -d '{"prompt":[{"type":"text","text":"Stop the refactor and only update the tests."}]}'

# Cancel only the active turn; the queued prompt starts automatically after it winds down
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$DAEMON_URL/session/$SID/cancel" \
  -H @<(printf 'Authorization: Bearer %s\n' "$QWEN_SERVER_TOKEN")
# → 204
```

### Policy-based permission voting

When a supervisor answers `permission_request` frames programmatically (for
example from an allow/deny policy with an audit log), always vote on the
canonical session-scoped route `POST /session/:id/permission/:requestId` rather
than the legacy process-global `POST /permission/:requestId` route, which
returns `404` for sessions owned by non-primary runtimes (see
[Permissions](#permissions) and
[Permission mediation](./daemon/04-permission-mediation.md)). Inspect the
`options` offered on the `permission_request` frame (`invalid_option_id`
returns `400`), and enforce a supervisor-side deadline if
`--permission-response-timeout-ms` remains at its default `0`.

```bash
export REQUEST_ID='<data.requestId>'

# Allow once (use an optionId offered on the permission_request frame)
curl -sX POST "$DAEMON_URL/session/$SID/permission/$REQUEST_ID" \
  -H @<(printf 'Authorization: Bearer %s\n' "$QWEN_SERVER_TOKEN") -H 'Content-Type: application/json' \
  -d '{"outcome":{"outcome":"selected","optionId":"proceed_once"}}'

# Or cancel/deny the pending request
curl -sX POST "$DAEMON_URL/session/$SID/permission/$REQUEST_ID" \
  -H @<(printf 'Authorization: Bearer %s\n' "$QWEN_SERVER_TOKEN") -H 'Content-Type: application/json' \
  -d '{"outcome":{"outcome":"cancelled"}}'
```

### Choosing an approval automation approach

Three built-in mechanisms handle tool approvals at different layers; choose the
narrowest one that matches your trust boundary:

| Approach                                                                 | Where it enforces                                     | Strengths & limits                                                                                                                                                                                                                                                              | Reference                                                                                                                                  |
| ------------------------------------------------------------------------ | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| **Approval modes** (`tools.approvalMode`)                                | Inside the ACP child before `permission_request`      | Lowest integration effort (`plan`, `default`, `auto-edit`, `auto`, `yolo`). Coarse-grained; untrusted workspaces clamp to `default` (ask), and auto-approved calls emit no `permission_request`.                                                                                | [Approval Mode](../users/features/approval-mode.md)                                                                                        |
| **API permission voting** (session-scoped HTTP vote)                     | External supervisor over HTTP                         | Custom allow/deny policies, audit trails, and multi-client mediation (`first-responder`, `designated`, `consensus`, `local-only`). Only sees calls that emit `permission_request` — pin `tools.approvalMode` to `default` if every tool call must pass through your supervisor. | [Permissions](#permissions) · [Permission mediation](./daemon/04-permission-mediation.md)                                                  |
| **Required external Tool Guard** (`--external-tool-guard-mode=required`) | Final pre-execution boundary between daemon and child | Fail-closed allow/deny hook over loopback HTTP(S) (`POST /v1/handshake`, `POST /v1/prepare`), independent of approval mode; advertised as `external_tool_guard` in `/capabilities`. Restricts delegated and background turns while active.                                      | [Required external Tool Guard](../users/qwen-serve-config.md#required-external-tool-guard) · [Configuration](./daemon/17-configuration.md) |

## Choosing a workspace when ACP capacity is exhausted

When an App first-submit session creation, an existing-session load/resume (including embedded panes), or explicit Skills runtime preparation safely returns `acp_child_capacity_exhausted`, Web Shell offers a workspace chooser if the daemon advertises `workspace_runtime_stop`. Cancel preserves the initiating draft and existing work. Selecting a workspace and confirming interrupts all previewed sessions and their tools, while retaining registration, files and saved history. Workspaces with independent services or enabled scheduled tasks are disabled with a reason. New-session creation by an embedding host remains the host's responsibility; an empty ChatPane does not lazily create a session through sendPrompt. No additional environment variables are needed, and automatic reclamation still only selects empty runtimes.

API clients can read `GET /workspaces/runtime-stop-options`, obtain user confirmation, and submit the exact channel/epoch/token/session set to `POST /workspaces/:workspace/runtime/stop`. Treat unknown or partial outcomes as such: refresh the selected receipt, do not assume a lost response means nothing stopped, and do not blindly retry the original prompt. Continue the original operation once only after `stopped` and `released` are true and its daemon, workspace and draft remain current. A stop whose budget expires while a session close is in flight returns a failed receipt while cleanup continues; unconfirmed release then keeps the workspace isolated and its capacity counted, so refresh the matching receipt to observe later cleanup without another stop POST. A refreshed receipt reporting `stopped`/`released` may still carry the earlier teardown warning in `error` — treat `released: true` as the release signal. A stop whose budget is exhausted between session closes instead returns 409 `workspace_runtime_stop_incomplete` with cleanup already ended — the workspace is no longer isolated, that receipt will not change, and stopping the remaining sessions requires a fresh preview and confirmation. See the [runtime-stop protocol](./qwen-serve-protocol.md) for request fields, error codes and receipt semantics.
