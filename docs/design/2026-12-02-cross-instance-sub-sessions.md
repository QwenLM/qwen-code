# Sub-sessions on another `qwen serve`

[English](2026-12-02-cross-instance-sub-sessions.md) | [简体中文](2026-12-02-cross-instance-sub-sessions.zh-CN.md)

Status: proposal, not implemented (2026-12-02). It extends
[sub-sessions in another workspace](2026-11-16-cross-workspace-sub-sessions.md)
from one daemon to two. Step 0 is PR #18957, open. Statements about current
code were read from `main` at `c2a77137e0` and have not been run unless marked
otherwise.

## Problem

`create_sub_session` can start a session in another workspace, but only in a
workspace registered with the caller's own daemon. A session on daemon A cannot
ask a workspace served by daemon B, with B's `QWEN.md`, skills, MCP servers,
settings and model, to do something and report back.

Nothing else covers this for the model:

- **Agent Host v2.** It runs Agent Collaboration turns across daemons, but only
  for a person's `@`-mention, an A2A call or `session_send`. The main model has
  no dispatch tool there, and the coordinator's routes need
  `experimental.agentCollaboration`.
- **A2A.** Inbound only. The daemon has no outbound A2A client.
- **SSH workspaces.** The session and the model run on A; only file and shell
  tools run on the remote machine, without its hooks, skills or MCP servers.
- **Cross-session messages (`/peers`).** A session can message another session
  over a local socket, so it reaches only sessions already running on the same
  machine.

## Current state

The cross-workspace path is already split in two halves inside
`packages/cli/src/serve/create-sub-session.ts`:

- The caller's launcher runs the caller-side checks: one level of nesting, a
  trusted caller, the caller's approval mode, and the runtime generation the
  approval was given for.
- It then calls the target launcher's `launchForRemoteCaller(info, caller)`.
  That launcher spawns on its own bridge under its own caps, sets the child's
  mode with `delegatedApprovalMode` (never above the target's own mode), waits
  for the first turn or follows a `sent` turn, and reports back.

Everything the target needs from the caller is the `RemoteSubSessionCaller`
interface: `approvalMode`, `byPerson`, `assertCurrent()`,
`deliverCompletion()`, `releaseCompletionSlot`, `report` and `source`. This
design carries that interface over HTTP.

## Terms

- **Link.** A's entry for B: a name, B's URL and a secret B issued. The model
  names B only by the link's name.
- **Link grant.** B's record of that secret: a label, the secret's hash and,
  optionally, the workspaces it reaches.
- **Remote launch.** A `create_sub_session` call that names a link.

"Peer" is not used: in this codebase `/peers` already means messages from
other sessions and the controllers trusted to send them.

## Goals

- A model on daemon A can start a sub-session in a trusted workspace on daemon
  B, in `first-turn` and in `sent` mode, with the same tool.
- The child runs under B's runtime: B's directory, settings, trust and
  permissions. B's own approval mode for that workspace is the ceiling,
  whatever A claims.
- The caller's composer chip on A shows the launch until B's turn ends,
  including while it waits for an approval or an answer.
- When the browser can reach B, the person opens the child from the chip, and
  approves, answers or stops it there.

## Non-goals for v1

- Follow-ups (`sessionId`) and a person's `/send` to a session on B.
- Relaying B's approvals and questions through A when the browser cannot reach
  B. It is left to #18776, together with opening a session on a target the
  browser cannot reach.
- A caller-side cancel of a remote launch.
- A target behind NAT that only dials out.
- Keeping launches across a restart of either daemon, as for local launches.

## Decisions

Settled on 2026-12-02. The rest of this document follows them.

1. **A new `daemon` parameter on the tool, rather than a selector form inside
   `workspace`.** A `name:path` selector collides with Windows drive letters
   such as `C:\repo`. A separate parameter needs no new selector grammar, and
   today's `key:value` rule syntax already covers it:
   `create_sub_session(daemon:devbox)`. The cost is one more optional
   parameter in the tool's schema.
2. **In v1, grants are made and revoked with a CLI command on B.**
   `qwen daemon link grant <label>` prints the secret once,
   `qwen daemon link revoke <label>` revokes it, and `qwen daemon link list`
   lists grants and links. The command edits B's grant store directly. The
   daemon rereads the store when it changes. Daemon routes and a Web Shell page
   can come later.
3. **A grant may name the workspaces it reaches.** Without a list it reaches
   every trusted registered workspace on B. The check is one comparison at
   resolution.

## Design

### Transport: A dials B

A sends each remote launch to B over HTTP. B exposes two narrow routes for
this, and A holds one HTTP stream per launch.

- **Same semantics on both sides.** B still runs `launchForRemoteCaller`, so
  nesting, caps, the delegated approval mode, worktrees and transcripts behave
  as they do between two workspaces of one daemon.
- **No experimental flag, and no change to the Agent Host protocol.** Agent
  Host transport is mounted only when `experimental.agentCollaboration` is on,
  and a change to its protocol would land in what #18776 is settling.
- **Simpler.** An open stream means the launch is alive. Its events arrive in
  order, and the `sent` completion comes back on it too. No enrollment, lease
  or long-poll, and B never dials A.
- **Cost.** B must be reachable from A. A target that can only dial out needs a
  second transport later, behind the same proxy launcher on A.

B's routes sit before the bearer gate, like the Agent Host transport routes.
Read from code: a daemon serves one Express app on every listener, and nothing
ahead of these routes refuses a request by listener. So they are reachable on
a primary listener bound to a network address and on the Remote Access
listener. That listener has its own CORS allowlist, token and connection
limit, and a request without an `Origin`, as a daemon-to-daemon request is,
passes the CORS check. PR① verifies this with a request through the Remote
Access listener.

### Trust model

- **A grant is B's operator's consent.** Its holder may run prompts in B's
  trusted registered workspaces, or in the ones the grant lists, each at no
  more than that workspace's own approval mode.
- **Everything else in a request is A's claim.** B treats the caller's session
  id, approval mode, title and workspace as unauthenticated:
  - the declared mode can only lower the child's mode;
  - caps are keyed by the grant, not by the declared caller;
  - the child's parent marker carries the grant's id, and the prompt's source
    its label, both from B's own store;
  - B never accepts `byPerson` from the wire.
- **On A, the model names B only by the link's name.** The URL and the secret
  come from the operator's link file. They never enter project settings, the
  settings API, a session's environment, or logs.

### Target side (B)

#### Link grants

`qwen daemon link grant <label> [--workspace <path-or-id>]...` creates a random
secret, prints it once, and stores only its SHA-256 hash with the label and the
optional workspace list in `~/.qwen/daemon-link-grants.json` (mode 0600). The
coordinator stores Agent Host secrets the same way, by hash only. Revoking a
grant refuses its next request and ends its open streams. Their turns keep
running.

#### Routes

Requests carry the secret as `Authorization: Bearer <secret>`. These routes
accept only link grants, and the daemon's own token is not a link grant. Every
request carries a protocol version, and B refuses a version it does not speak.

| Route                                    | Ownership                                                           | Purpose                                                                  |
| ---------------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `POST /daemon-link/sub-sessions/resolve` | selected-runtime: the named registered workspace, never the primary | Resolve a selector to the workspace binding, before A asks for approval. |
| `POST /daemon-link/sub-sessions`         | selected-runtime, as above                                          | Launch, and stream the launch's events until it settles.                 |

Both resolve through the daemon's existing workspace index: only registered,
trusted workspaces, with no fallback to the primary runtime. Each state has
one answer:

| State                                                   | Resolve                     | Launch                                                                    |
| ------------------------------------------------------- | --------------------------- | ------------------------------------------------------------------------- |
| No secret, an unknown one, or a revoked grant           | 401                         | 401. On an open stream: an `error` event `revoked`, then the stream ends. |
| The grant does not list the workspace                   | 403 `workspace_not_allowed` | Same                                                                      |
| No registered workspace matches                         | 404 `workspace_not_found`   | Same                                                                      |
| The workspace is not trusted                            | 403 `workspace_untrusted`   | Same                                                                      |
| Workspaces not loaded yet, or the workspace is starting | 503 `not_ready`             | Same                                                                      |
| The daemon or the workspace is draining                 | 503 `draining`              | Same. On an open stream: an `error` event `draining`.                     |
| The workspace was re-registered since resolution        | Not applicable              | 409 `workspace_changed`: A must ask for approval again.                   |
| A cap is reached                                        | Not applicable              | 429 `too_many`                                                            |

Refusals that name workspaces list the ones this grant can use, like the local
refusal does.

#### Running a launch

The launch route builds a `RemoteSubSessionCaller` from the request and calls
the target workspace's `launchForRemoteCaller`:

- `approvalMode`: the declared mode, which `delegatedApprovalMode` bounds by
  the workspace's own mode.
- `assertCurrent()`: the grant is still valid and the stream is still open.
- `report`: becomes `accepted`, `waiting` and `settled` events on the stream.
- `deliverCompletion()`: becomes a `completion` event. If the stream is
  already closed, B logs the lost completion.
- `source`: the declared caller session, workspace and title, under the
  grant's label.

Caps:

- B counts all launches under one grant as one caller in each workspace's
  per-caller cap (`serve.maxConcurrentSubSessionsPerCaller`, 16). The workspace
  total (`serve.maxConcurrentSubSessionsTotal`, 24) still applies. With the
  defaults, one grant takes at most 16 of a workspace's 24 slots.
- B holds at most 16 open launch streams per grant across all workspaces.
  These streams count toward the listener's stream admission like other
  long-lived streams. The Remote Access listener accepts 64 connections in all.

The child's parent is recorded as `daemon-link:<grant id>:<caller session id>`.
No local session id has that form. So the depth gate still stops the child
from creating sub-sessions, also after B restarts, while lookups by the field,
such as the session list's `parentSessionId` filter, find no local session.
PR① checks every reader of the field and changes any that assume a local id.

Closing the stream never cancels B's turn: A may stop listening, and the
person may still be answering B's approval.

### Caller side (A)

#### Links

`qwen daemon link add <name> <url>` reads the secret from standard input and
writes `~/.qwen/daemon-links.json` (mode 0600), and
`qwen daemon link remove <name>` deletes the entry. The model can name only
these links. Plain `http://` is allowed, as it is for Web Shell's remote
connections, but the user docs recommend TLS or a tunnel. A refuses
redirects, as the daemon's remote-workspace routes already do when they dial
another daemon, so the secret is never sent to another origin.

#### The tool

- With `daemon`, `workspace` is required and names a workspace on that daemon
  by path or id. `sessionId` is refused in v1.
- **Resolution.** The tool already resolves a named workspace before the
  permission decision. With `daemon`, A forwards the selector to B's resolve
  route. The bridge's resolve handler becomes asynchronous, since its call
  site is already an asynchronous extension-method handler. An unknown link
  name is refused with the configured names, and a refusal from B is passed on
  with B's list.
- **Approval.** A remote target is never the same workspace. So the
  cross-workspace rules apply unchanged: one-time approval in `default` and
  `auto-edit`, the classifier in `auto`, automatic approval in `yolo`, and
  blocked in `plan`. The confirmation shows the link's name, B's path and the
  full prompt.
- **Rules.** Deny and ask rules are checked against the link's name and
  against the workspace identities B returned.
  `create_sub_session(daemon:devbox)` names every launch to that daemon. An
  existing `workspace:` rule also matches a remote target with the same path
  or id, which can only add a denial or a question.

#### The proxy launcher

For a remote target, A's `resolveWorkspace` returns a proxy launcher. Its
`launchForRemoteCaller` runs A's caller checks (`assertCurrent`) just before
it sends the launch, then maps B's stream:

| B's event    | Carries                                    | A does                                                   |
| ------------ | ------------------------------------------ | -------------------------------------------------------- |
| `accepted`   | session id, B's workspace path             | Records the launch on the caller, with `daemonLink`.     |
| `waiting`    | `waitingForInput`                          | Updates the record.                                      |
| `first_turn` | result, stop reason                        | Returns the tool result (`first-turn` only).             |
| `completion` | the notification                           | Delivers it to the caller, as for a local `sent` launch. |
| `settled`    | final status                               | Settles the record. The stream ends.                     |
| `error`      | code, message, whether it may have started | Fails the launch with B's reason.                        |

- **Who holds the stream.** A's launcher holds it, not the tool call. When the
  tool stops waiting (its five minutes pass, or the caller's turn is
  cancelled), the record keeps following B's turn. B follows a `first-turn`
  turn past the tool's wait only with PR #18957.
- **No resend.** A never resends a launch. A request that fails after it was
  sent is reported as possibly started on B, as a dispatch that times out
  mid-write is reported today. So v1 needs no idempotency key.
- **Liveness.** B writes a keepalive every 15 seconds. A treats 60 seconds
  without a byte, a closed connection or a failed request as lost contact.
  The tool still waits at most five minutes for a first-turn result, as it
  does for a local launch.
- **Lost contact.**
  - A `first-turn` call returns an error saying the sub-session may still be
    running on B, with its session id if B had accepted it.
  - A `sent` launch gets a `failed` completion with the same note.
  - The record settles as `failed`. B's turn keeps running.
- **The check window.** A checks the caller just before it sends. B checks the
  grant, the workspace generation and the caps before it dispatches. A mode
  change on A between these two checks does not stop that launch. We accept
  this window: B's ceiling is its own mode, and the change applies to A's next
  launch.
- **A's caps.** A bounds its open remote launches as if they ran locally:
  `serve.maxConcurrentSubSessionsPerCaller` per caller and
  `serve.maxConcurrentSubSessionsTotal` in all.

### Web Shell

#### One rule for session links

A session on B must never open as a session on A. The tool result, the `sent`
completion text and the chip each carry the link's name, or show the session
id as text without a session link. Records and `qwen-session://` links call it
`daemonLink`, because Web Shell page URLs and the daemon's remote-workspace
routes already use `daemon` for a daemon's origin. The first review of #18786
caught this failure: a panel opened for a session that exists only on another
daemon.

- PR② produces the first remote records, so it ships this guard with them. A
  remote record's chip row shows its state. Clicking it says the session runs
  on that daemon instead of opening a local panel.
- A client that ignores the new `daemonLink` field looks the session id up on A
  and finds nothing. Session ids are random UUIDs, so it cannot open someone
  else's session.

#### Opening a session on B

- **When the browser has a saved remote connection to B** (Web Shell's
  multi-daemon support, #13727):
  - Clicking the chip asks each connected daemon for that session id.
  - The right-panel session tab opens against the daemon that has it.
    `DaemonSessionProvider` gets that daemon's `baseUrl` and the browser's own
    token for it.
  - Approvals, answers and Stop (once #18832 lands) go straight to B, under
    the browser's own access, and B enforces its own permissions. A's link
    secret plays no part.
- **Matching by session id rather than by URL is deliberate.** The URL A uses
  for B and the origin the browser uses for B often differ, for example
  through a tunnel.
- **When no connected daemon has the session,** the row says that the session
  runs on that daemon, and that adding a remote connection to it lets you
  open it.
- **`qwen-session://` links** gain a `daemonLink` parameter and open the same
  way.
- **The main risk in PR③.** The panel's file previews and artifact links must
  use the panel's daemon, not the page's. The fan-out module notes that full
  multi-provider support is not finished.

## Steps

0. **First-turn launches in the chip, same daemon:** #18943, PR #18957 (open).
   It is useful on its own, and steps 1 and 2 rely on it for `first-turn`
   records.
1. **PR① B.** Grants and their commands, the two routes, caps by grant, the
   parent marker and the source label. It can be checked with `curl` against
   one daemon, including through the Remote Access listener.
2. **PR② A.**
   - Links and their commands, the `daemon` parameter with its rules and
     approval text, and asynchronous resolution.
   - The proxy launcher, liveness and lost contact.
   - `daemonLink` on chip records, with the session-link guard.
   - An end-to-end test with two daemons.
3. **PR③ Web Shell.** Open a session on B through the browser's own
   connection, and `qwen-session://` links with `daemonLink`.

Later, each when needed:

- the relay for a browser that cannot reach B, with #18776;
- a caller-side cancel;
- follow-ups and `/send` to a session on B;
- a second transport for a target that only dials out;
- resumable launch streams.

## Relation to other work

- **#18776 and PR #18786.**
  - #18786 (open) lists managed-Host Agent Collaboration runs in the same
    chip, from the session-agent run snapshot. Selecting one focuses its run
    card, where the approval already reaches the coordinator.
  - #18786 leaves opening a native session on another Host to "a separate
    address and access contract".
  - This design defines one for sub-sessions: the record names the daemon
    (`daemonLink`) and the session id, the browser opens it through its own
    connection, and the target enforces its own permissions.
  - Where a Host's native session is a session on the Host daemon, the same
    contract could open it.
  - We propose settling the record field and the open path once, in #18776.
  - When the browser cannot reach the target, a run's approval still travels
    through the coordinator, but a sub-session's has no such path, and neither
    can open the session itself. We propose settling that in #18776 too, as one
    path for both.
- **#17419** (Agent Collaboration across workspaces of one daemon) is
  unaffected.
- **SSH workspaces** may be enough when the need is only to run commands on
  another machine. This design is for work that must run under B's own
  runtime.

## Risks

- **An open launch is one held connection on B.** The per-grant limit and the
  stream admission keep linked daemons from crowding out the operator's
  browser.
- **Lost contact leaves work running unseen from A.** It stays visible in B's
  own Web Shell, and A's notices say so and name the session.
- **The check window above.**
- **The panel's page-level context in PR③.**

## Verification

- **PR①, unit:**
  - the stored hash and the secret printed once;
  - every row of the state table;
  - two declared callers under one grant sharing one cap bucket;
  - the parent marker blocking delegation after a restart, and matching no
    local session in the children filter;
  - the source showing B's label;
  - a declared `yolo` never raising the child's mode;
  - closing a stream not cancelling the turn;
  - revocation ending open streams.
- **PR①, manual:** `curl` resolve and launch through the Remote Access
  listener.
- **PR②, unit:**
  - an unknown link name refused with the configured names;
  - B's refusals passed on;
  - `daemon:` deny and ask rules;
  - the approval paths in every mode;
  - the approval text;
  - each row of the event table;
  - lost contact in both modes and the 60-second idle limit;
  - no resend;
  - the session-link guard.
- **PR②, end to end:** two daemons on one machine, each with its own home and
  port.
  - A `first-turn` launch answers from B's `QWEN.md`.
  - A `sent` launch's completion arrives on A.
  - A's chip shows the launch running, waiting and done while it is approved
    in B's own Web Shell.
  - Revoking the grant mid-launch is reported on A, and B's turn finishes.
- **PR③, end to end:** with a saved connection to B, the chip opens B's
  session and the approval is answered there. Without one, the chip shows the
  notice.

## Acceptance criteria

On A, with a link named `devbox` to B and a grant on B for workspace W, a
model calls `create_sub_session` with `daemon: "devbox"` and
`workspace: "W"`:

- `first-turn` returns B's answer, produced under W's instructions and
  settings.
- `sent` returns at once, and A gets the completion later.
- A's chip shows the launch until B's turn ends, including while it waits for
  an approval.
- B's child cannot create sub-sessions.
- The child's mode is never above W's own mode on B.
- Without a grant, or after it is revoked, B refuses.
- The model cannot reach a daemon that A's operator has not linked.

## Open questions

- Should a person's `/send` reach a session on B, after PR③?
- Should daemons get a stable identity, so that a record and a browser
  connection match without asking each connected daemon for the session id?
- Should a grant's secret be rotated in place (same label, new secret), or
  only revoked and granted again?
