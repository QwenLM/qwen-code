# Sessions and workspaces

[English](./qwen-serve-sessions.md) | [简体中文](./qwen-serve-sessions.zh-CN.md)

How a [daemon](./qwen-serve.md) hosts several sessions and workspaces, how clients load and resume persisted sessions, what survives a crash or restart, and how to sign in to a model provider on a remote daemon.

## Sub-session depth

By default only a top-level session can call `create_sub_session`. To let a child create a grandchild in the same project workspace, set `"serve": { "maxSubSessionDepth": 2 }` in `~/.qwen/settings.json` and restart `qwen serve`. The root is level 0. Values must be integers from 1 to 100. Project settings cannot change this limit. If the daemon cannot verify the parent chain locally, it refuses further delegation. The existing concurrency limits still apply. Live and standalone conversations remain limited to one level.

## Multi-session & multi-workspace deployment

Pass `--workspace` more than once to register several non-overlapping workspaces in one `qwen serve` process. The first path is primary. Each registered workspace owns an isolated runtime boundary, while the daemon-wide listener, authentication policy, and total-session limit are shared. Production attempts to preheat the primary ACP child for compatibility and retries on first use after failure; trusted secondaries start their own child on demand, and untrusted secondaries do not start ACP. Requests may select a registered workspace by canonical `cwd`; requests that omit `cwd` use the primary workspace. Use one daemon per user or security principal; workspace trust is an execution gate, not an ACL.

An untrusted secondary workspace is visible in Web Shell as `untrusted` and `read-only`. It can be expanded to inspect the persisted session catalog, but it cannot yet be selected or opened in Web Shell, resumed, used to create sessions, or fully exported. The REST API follows the existing bounded filesystem read policy and also exposes its persisted session-group catalog and, when `workspace_persisted_transcript` is advertised, its active persisted transcript through the bounded workspace-qualified pager. Forward and cursor reads do not start an ACP child; a backward first page for a live session only drains the already-live recorder to flush the persisted tail. Full workspace-qualified export requires a trusted workspace and the separate `workspace_session_export` capability. Trust the workspace and restart the daemon before using execution, mutation, or export features. An untrusted primary remains disabled in Web Shell.

A session can hand work to another registered workspace. Pass the target's absolute path or workspace ID to `create_sub_session`. Naming the caller's current workspace follows the same permission flow as omitting the selector. An explicitly named workspace stays blocked in Plan mode. For another workspace, `default` and `auto-edit` require one-time human approval; the confirmation shows the resolved workspace path and full prompt. `auto` uses its classifier even when a legacy allow rule matches, while `yolo` auto-approves the call subject to the existing waiver checks. Explicit ask rules and permission hooks can still require confirmation. Automatic confirmation records its live mode. An AUTO decision can be upgraded to `yolo` during the approval flow and is then forwarded with `requiresYolo`; otherwise the recorded AUTO decision requires `auto`. The recorded mode must still be in effect at dispatch. Losing it, or switching to `default` or `auto-edit`, requires a new decision under the new mode. If the target runtime changes before launch, request approval again. Existing permanent grants apply when the workspace is omitted. Deny rules apply to the supplied selector, the registered path, and the workspace ID. The child uses the target workspace's directory, `QWEN.md`, skills and settings. Its parent is the calling session. With `completion: "first-turn"` the caller waits for the first turn's text. With `completion: "sent"` the tool reports success after the bridge dispatches the prompt. Cross-workspace calls in this mode need chat recording enabled and return the result in a task notification, or a cancellation if the target runtime stops first. The session links open the child in the target workspace.

Both workspaces must be trusted. An unknown or untrusted selector returns the list of workspaces that can be named. The daemon reads approval modes from both live sessions and applies a compatible mode to the child. A target that starts in `auto` accepts callers in `auto` or `yolo`. An `auto` caller can delegate to a target that starts in `default` or `yolo`. An `auto-edit` target refuses that combination. If either session's mode changes during startup, the caller can retry under the new mode. Cross-workspace and linked-daemon delegation and tool follow-ups are limited to top-level callers. Launches count against the target workspace's `serve.maxConcurrentSubSessionsPerCaller` and `serve.maxConcurrentSubSessionsTotal`. The target releases the execution slot when the turn finishes. The caller's workspace uses its own `serve.maxConcurrentSubSessionsTotal` to cap outstanding remote `sent` completions.

A launch with `completion: "sent"` returns at once. The caller is told when the work ends if the sub-session runs in another workspace or if the call follows up an existing session. In a session using the 0.x CLI, set `notifyOnCompletion: true` to receive a notice for a new sub-session in your own workspace. When the sub-session completes, fails or is cancelled, the caller starts a turn by itself and receives the result. The notice waits until a running turn ends, and each sub-session gets a turn of its own. The caller needs chat recording. A sub-session that waits for an approval or an answer does not wake the caller, but Web Shell shows it above the composer. If the daemon restarts while a sub-session is still running, the caller is not told.

To send a prompt to an existing session instead of starting a new one, pass its ID as `sessionId`, with `workspace` when it lives in another workspace. On the same daemon, any active session other than the calling session can be named, including side tasks, scheduled-task runs and sessions started elsewhere. It keeps its own parent and source. The session is restored if the daemon already closed it, keeps its earlier context and its name, and receives the prompt after any turn it is running. A follow-up that names a workspace needs the same approval and mode checks as a new launch there. In the caller's own workspace, the target's current mode must already be compatible and stays in effect. Workspaces using `consensus` refuse tool follow-ups. Every follow-up sent with `completion: "sent"` returns once the prompt is queued, reports back when it finishes (or fails if the checks refuse it when its turn comes), and needs chat recording in the caller. Use `model`, `name` and `reasoningEffort` only when creating a session. For a new session, `reasoningEffort` overrides the inherited or configured effort for that launch.

For a linked daemon, give `create_sub_session` the same `daemon` link name and remote `workspace` together with the full `sessionId` from the original launch. The target checks the link grant and the caller session ID against the child's saved parent. It authenticates the grant and relies on the sending daemon to identify the caller. Each follow-up has its own task ID. Both daemons must support follow-ups. An older target can still start new sessions, but a refused follow-up never starts a replacement. If contact is lost, check the remote session before sending again.

Open a closed worktree session and wait for its working directory to be restored before following up. If the worktree changes while a follow-up is queued, the follow-up may fail and can be retried. If a `first-turn` follow-up times out, its prompt may still be queued or running. The timeout result includes any partial output.

In Web Shell, a `first-turn` launch shows in the chip above the caller's composer. The chip can stay after the tool stops waiting. It disappears when the turn finishes or the 30-minute observation limit expires, and the target can continue running after that limit. The observation clock pauses while the target waits for input. Click the chip to open the target in the side panel. Approve or answer there only if the target workspace's permission policy allows that client to vote. With `designated`, a request tied to the client that originated the prompt can only be answered or approved by that client. With `local-only`, approval and answer requests must reach the daemon over a loopback connection. Under `consensus`, a panel client that joins after a request was issued cannot approve it or answer the question.

In Web Shell, use `/send [--workspace <name>] [--session-id <id>] <message>` to send a message to another session on this daemon. Without `--workspace` it goes to the current workspace. Without `--session-id` it starts a new session. The composer suggests trusted workspaces and their sessions. Selecting a workspace approves a local send, the target keeps its own approval mode, and you can send from a sub-session's page too. The chip above the composer opens the local session in the side panel and shows when the session needs an answer or approval.

To send to a linked daemon, name the link and a workspace path or ID on that daemon. To continue the conversation, use the full session ID returned by the linked daemon.

```text
/send --daemon devbox --workspace "/work/my project" Summarize the failing tests
/send --daemon devbox --workspace "/work/my project" --session-id <id> Explain the first failure
```

The remote daemon applies the same permissions as a linked tool call. Only children created under the same grant and caller session can receive follow-ups. The task opens through an existing connection to the remote daemon. The composer does not suggest local workspaces or sessions for a remote target. Upgrade Web Shell and the sending daemon before using `--daemon`. An older Web Shell may treat that option as message text and send it locally.

For both kinds of send, the open session needs chat recording enabled. It shows the outgoing message and reports the reply when the target finishes.

The read-only panel shows saved MCP card output or a summary. If the destination workspace uses the `consensus` permission policy, open the destination session and send the message there.

With Agent Collaboration enabled, the same chip also counts queued and active runs on a managed Host. Select a run to focus its card in the current conversation. The card shows progress and lets you answer its pending approval. The run leaves the chip when it finishes.

Use separate daemon processes when you need a smaller fault or security boundary, independent bearer tokens, quotas, audit boundaries, operating-system isolation, or independent resource supervision. Multi-workspace mode is intended for one operator hosting several repos; it is not a multi-tenant isolation boundary. A single daemon token authorizes every bearer-gated API route the daemon exposes, including the allowed read-only catalog for all registered workspaces.

> **Subscribe BEFORE posting `modelServiceId` on attach.** When a client `POST /session` with a `modelServiceId` and the workspace already has a session running a different model, the daemon issues an internal `setSessionModel` call — failures are NOT propagated as an HTTP error (the session stays operational on its current model). The visible failure signal is a `model_switch_failed` event on the session's SSE stream. If you call `POST /session` and only THEN open `GET /session/:id/events`, you'll miss the failure event and silently keep talking to the wrong model. Open the SSE stream first, or pass `Last-Event-ID: 0` on subscribe to replay the ring's oldest available event.

To handle multiple **users or security principals** (each with an independent token, quota, audit log, sandbox, or process fault boundary) or to scale beyond one process's reach (cold-start budget, FD count, RSS), spawn one daemon per principal behind an external orchestrator. Each such daemon may still host several workspaces for that principal. The orchestrator (multi-tenancy / OIDC / Quota / Audit / k8s) is **out of scope** for the qwen-code project — see issue [#3803](https://github.com/QwenLM/qwen-code/issues/3803) "External Reference Architecture" for the design pointers.

## Loading and resuming a persisted session

The daemon exposes ACP's `session/load` and resume flow over HTTP, plus a separate read-only transcript pager:

| Route                                                   | Use when                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /session/:id/load`                                | The client has **no** useful local history rendered (cold reconnect, picker-then-open). For a live session, the daemon returns and injects the current bounded replay snapshot window; if older replay was dropped, the snapshot begins with `history_truncated`. Capability tag: `session_load`.                                                                                             |
| `POST /session/:id/resume`                              | The client already has the turns on screen and only needs the daemon-side handle back. Model context is restored on the agent side without UI replay — the SSE stream stays clean. Capability tag: `session_resume` (`unstable_session_resume` remains a deprecated alias for older clients).                                                                                                 |
| `GET /session/:id/transcript`                           | The client needs the complete active persisted transcript. It returns id-less replay frames in cursor pages and does not call `/load`, attach a client, seed the live EventBus, create a live session, or change the live replay window. Capability tag: `session_transcript`.                                                                                                                |
| `GET /workspaces/:workspace/session/:id/transcript`     | The client needs an active persisted transcript from a selected workspace. The reader stays daemon-local; a backward first page for a live session flushes the persisted tail through the already-live recorder, without starting ACP or loading workspace settings. Registered untrusted secondary workspaces may use this read-only path. Capability tag: `workspace_persisted_transcript`. |
| `GET /workspaces/:workspace/session/:id/export`         | The client needs a complete `html`, `md`, `json`, or `jsonl` attachment from a selected trusted workspace. It reads active persisted storage without starting ACP or falling back to primary. Capability tag: `workspace_session_export`.                                                                                                                                                     |
| `GET /workspaces/:workspace/session/:id/archive/export` | The client needs the same attachment formats from archived persisted storage in a selected trusted workspace. It does not unarchive, start ACP, or fall back to an active or primary session. Capability tag: `workspace_archived_session_export`.                                                                                                                                            |

For load and resume, the TypeScript SDK exposes static factories on
`DaemonSessionClient`:

```ts
import { DaemonClient, DaemonSessionClient } from '@qwen-code/sdk';

const client = new DaemonClient({ baseUrl: 'http://127.0.0.1:4170' });

// Cold reconnect — daemon will replay the bounded snapshot window through SSE.
const session = await DaemonSessionClient.load(client, 'persisted-id');

// Or, if your UI already has the history, skip the replay:
// const session = await DaemonSessionClient.resume(client, 'persisted-id');

for await (const event of session.events()) {
  // First the replayed `session_update` frames (load only),
  // then live events.
}
```

Pre-flight `caps.features.session_load`, `caps.features.session_resume`, or `caps.features.session_transcript` before calling the matching route — older daemons return `404`. `unstable_session_resume` is still advertised as a deprecated compatibility alias. Concurrent same-action requests for the same id coalesce; cross-action races (a `load` racing a `resume`) and caller-supplied-id spawns racing a restore get `409 restore_in_progress` with `Retry-After: 5`. A restore whose preparation exhausts `limits.sessionRestoreTimeoutMs` gets retryable `504 session_restore_timeout` with `dispatched: false` and no `Retry-After`. No abandoned-restore fence exists, so the same ID can be retried immediately; shared startup may still warm the channel. If the budget expires after ACP dispatch, the retryable `504 session_restore_timeout` has a budget-derived `Retry-After` (clamped to 5-120s); the still-running child request remains fenced until cleanup settles, and same-id retries during that window get `409 restore_in_progress` with `reason: awaiting_abandoned_cleanup` and a budget-derived `Retry-After` clamped to 5-120 seconds instead of a fixed 5-second delay. If cleanup is uncertain, or the abandoned restore has still not settled a full restore budget after its deadline, fresh session work temporarily gets `503 acp_channel_unavailable` with `reason: restore_cleanup_failed` or `restore_settlement_overdue`. A session initialization that times out but does not settle promptly can similarly return `reason: new_session_cleanup_failed` when late cleanup is inconclusive or `new_session_settlement_overdue` when the child request remains outstanding for another initialization budget. Already-live sessions remain usable for all four reasons. See the [protocol reference](../developers/qwen-serve-protocol.md) for the full error envelope.

For full persisted replay, page with `DaemonClient.getSessionTranscriptPage(sessionId, { cursor, limit })` or the raw REST route:

```bash
curl "http://127.0.0.1:4170/session/$SESSION_ID/transcript?limit=100"
```

For a registered workspace, use `client.workspaceById(workspaceId).getSessionTranscriptPage(sessionId, { cursor, limit })` or `/workspaces/:workspace/session/:id/transcript`. The workspace-qualified method always uses native REST even when the SDK client has a replaceable ACP transport. Its cursors are daemon-lifetime-only and must be restarted from page one after a daemon restart. A backward first page for a live session flushes the persisted tail through the already-live child's recorder before reading it (no child start or settings load).

For a full attachment from a trusted registered workspace, pre-flight `workspace_session_export` and call `client.workspaceById(workspaceId).exportSession(sessionId, { format: 'html' })` or the raw `/workspaces/:workspace/session/:id/export` route. Do not infer support from `session_export` or `workspace_qualified_rest_core`: older daemons can advertise both while retaining primary-only export. The current Web Shell export action remains primary-only; use the SDK or REST route for another workspace.

For an archived attachment, pre-flight `workspace_archived_session_export` and call `client.workspaceById(workspaceId).exportArchivedSession(sessionId, { format: 'html' })` or `/workspaces/:workspace/session/:id/archive/export`. This path reads archived storage in place and returns `409 session_not_archived` for an active-only id; it does not unarchive the session. Web Shell exposes the same export for archived rows in trusted primary and secondary workspaces when the capability is present.

`limit` is the target number of active chat records, not emitted replay frames; one record can produce several `session_update` events. A backward page may expand to at most `3 * limit` records to preserve turn and tool-call/result boundaries. The first response freezes the JSONL snapshot size and returns `nextCursor` while `hasMore` is true. Later pages ignore appends after page 1, but return `409` if the file is deleted, truncated, replaced, archived, or otherwise conflicts with the frozen cursor. Very large snapshots return `413 transcript_too_large` before indexing so the daemon does not scan unbounded transcript files on the request path.

The singular route (`GET /session/:id/transcript`) and its `GET /session/:id/turn-index` sibling now read daemon-local, sharing the daemon's in-process transcript index cache with the workspace-qualified route. The cache survives ACP child exit (session switch, idle TTL, child respawn), so repeated paging no longer re-spawns a child or rebuilds the index per page, and `--channel-idle-timeout-ms` no longer affects transcript paging cost. The cache is an in-memory Map, so a daemon restart rebuilds it once. Only a backward first page for a live session crosses the live-flush barrier, which drains an already-live recorder without starting a child. Because the daemon-local replay passes no full `Config`, replayed tool calls fall back to the persisted tool name with `kind: "other"` and empty `locations` (resolved tool icons and file links are not available on this path).

Note: live-session history replay is bounded twice: by the SSE ring's count and byte limits for `Last-Event-ID` reconnects and by `--compacted-replay-max-bytes` for the snapshot returned by `POST /session/:id/load`. Long histories with chatty turns can exceed either bound. The daemon surfaces snapshot truncation with `history_truncated`; use `/transcript` when you need the complete active persisted history.

## Durability model

**Live sessions are interrupted by daemon restarts, but persisted sessions remain on disk and can be reloaded:**

- A child process crash publishes `session_died` and removes the live session from the daemon's maps. The persisted on-disk session **can** be reloaded via `POST /session/:id/load` if a fresh agent child is spawnable.
- A daemon restart loses every in-flight live session. The persisted sessions remain on disk and can be loaded against a new daemon process, subject to the same workspace binding rules.
- Long client disconnects (>5 min on a chatty turn) can outrun the SSE replay ring (default 8000 frames) — `Last-Event-ID` reconnect triggers `state_resync_required`. For mobile / flaky-network clients, plan to re-open SSE on long drops or call `POST /session/:id/load` to recover the current bounded replay snapshot; do not assume that route returns the full transcript.
- File operations (`writeTextFile`) are atomic across crashes (write-then-rename); they aren't atomic across daemon restarts in the sense of replaying — the file write either landed or it didn't.

If your integration needs server-side cross-restart durability beyond what `session/load` covers (e.g. server-managed retry queues), you still need application-level state recovery. Don't hold long-running, restart-sensitive state inside the daemon's session.

## Known limits

### Sessions in one workspace share one `qwen --acp` child

Multiple sessions on the same trusted workspace **share that runtime's `qwen --acp` child process** via the agent's native multi-session support. The bridge calls `connection.newSession({cwd, mcpServers})` for each session — the agent stores them in its sessions map and demultiplexes per-call sessionId. Production can own up to one primary child (preheat attempted by default) plus one on-demand child per trusted secondary; untrusted secondaries own none.

Concrete cost at N=5 sessions on the same workspace:

| Resource                             | Per session                                           | At N=5                                                           |
| ------------------------------------ | ----------------------------------------------------- | ---------------------------------------------------------------- |
| Daemon Node process                  | one                                                   | **30–50 MB** (one daemon)                                        |
| `qwen --acp` child                   | shared                                                | **60–100 MB** (one child)                                        |
| MCP server children                  | workspace pool when advertised; otherwise per-session | shared by matching pool entries, or up to 3×N in legacy fallback |
| `FileReadCache` (in-child heap)      | shared                                                | parsed once                                                      |
| `CLAUDE.md` / hierarchy memory parse | shared                                                | parsed once                                                      |
| OAuth refresh-token state            | shared                                                | **one refresh path**                                             |
| Auto-memory learned facts            | shared                                                | one knowledge base per child                                     |
| Cold start                           | first only                                            | <200 ms after first session                                      |

Each active workspace runtime keeps **one bridge boundary**. Production attempts to preheat the primary channel and retries on first use after failure; a trusted secondary opens its channel and child on demand, while an untrusted secondary never does. A channel stays alive while at least one session is live. After the last `killSession`, the runtime kills its child immediately by default or after the configured channel idle grace; a channel-level crash also tears it down without selecting another runtime.

**MCP server children** use the workspace-scoped transport pool when `mcp_workspace_pool` is advertised: matching `(workspace runtime, server name, config fingerprint)` entries are refcounted across sessions. If the capability is absent, the legacy per-session manager independently spawns them.

### Prompt bodies are capped at 10 MB

See [Access and security](./qwen-serve-security.md#default-deployment-threat-model) for the limit and its workaround.

## Logging in to a remote daemon

When the daemon runs on a remote pod (no shared display with you), a client can
trigger an OAuth device flow over HTTP. The daemon polls the IdP itself; your job
is just to open a URL on whatever device has a browser.

For new setups, use [**Qwen Account with Subscription**](https://chat.qwen.ai/?memberPlan=qwen_code&entry=qwen_code&paywallScene=cli) with a Plus or Pro subscription. Use the same Qwen account for the subscription and browser authorization.

1. Start sign-in with `POST /auth/subscription/flows?paywallScene=cli`. Keep the `id` from the response.
2. Poll `GET /auth/subscription/flows/:id`. Open `authorizationUrl` when it appears and complete sign-in in the browser.
3. When the flow reaches `ready`, call `POST /workspaces/:workspace/auth/subscription` for the workspace that will use the subscription.

> [!note]
>
> Qwen OAuth free tier was discontinued on 2026-04-15. The `qwen-oauth` examples below are a reference for the legacy device-flow protocol.

```bash
# 1. Start a flow. The daemon contacts the IdP, returns a code + URL.
curl -X POST http://127.0.0.1:4170/workspace/auth/device-flow \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"providerId":"qwen-oauth"}'
# → 201 {
#     "deviceFlowId": "fa07c61b-…",
#     "userCode": "USER-1",
#     "verificationUri": "https://chat.qwen.ai/api/v1/oauth2/device?entry=qwen_code&paywallScene=cli",
#     "verificationUriComplete": "https://chat.qwen.ai/...?user_code=USER-1&entry=qwen_code&paywallScene=cli",
#     "expiresAt": 1700000600000,
#     "intervalMs": 5000,
#     "attached": false
#   }

# 2. Visit the URL on your phone / laptop, enter the user code.
# 3. Poll for completion (or subscribe to SSE for the auth_device_flow_authorized event):
curl http://127.0.0.1:4170/workspace/auth/device-flow/fa07c61b-… \
  -H "Authorization: Bearer $TOKEN"
# → status transitions: pending → authorized
```

The TypeScript SDK wraps both steps into a single helper:

```ts
import { DaemonClient } from '@qwen-code/sdk';

const client = new DaemonClient({ baseUrl, token });
const flow = await client.auth.start({ providerId: 'qwen-oauth' });
console.log(`Open ${flow.verificationUri}\nCode: ${flow.userCode}`);
const result = await flow.awaitCompletion({ signal: abortCtrl.signal });
// result.status === 'authorized'
```

**The daemon never opens a browser on your behalf.** Even when running locally, the daemon stays passive — it returns the URL and lets the SDK / user choose where to open it. This is intentional: a daemon on a headless pod that called `xdg-open` would silently fail, masking the actual auth surface. Mirror `gh auth login`'s "Press Enter to open browser" UX in your client.

**`--require-auth` and dev convenience.** Device-flow routes use the strict mutation gate. The token-less trusted-loopback default may start and manage a flow directly; a non-trusted embed without credentials returns `401 token_required`. Set a managed `QWEN_SERVER_TOKEN` and pass `--require-auth` on shared hosts, CI runners, remote development machines, or anywhere local processes are not mutually trusted.

**Cross-daemon limitation.** `oauth_creds.json` is daemon-shared (`~/.qwen/oauth_creds.json`), so a successful login in daemon A is automatically picked up by daemon B's next token refresh — but daemon B's SDK clients won't receive the `auth_device_flow_authorized` event (events are per-daemon).

**Cross-client take-over.** Two SDK clients on the same daemon that both `POST /workspace/auth/device-flow` for the same provider get the per-provider singleton: the first call starts a fresh IdP request and returns `attached: false`; the second call returns the EXISTING in-flight entry with `attached: true`. The take-over is recorded on the audit trail (under the second client's `X-Qwen-Client-Id`) but does NOT emit a separate event — both clients eventually observe the SAME `auth_device_flow_authorized` once the user finishes the IdP page. If your UI distinguishes "I started this" from "someone else's flow I joined", branch on the `attached` field returned by `start()`.
