# Sub-sessions on another `qwen serve`

[English](2026-12-02-cross-instance-sub-sessions.md) | [简体中文](2026-12-02-cross-instance-sub-sessions.zh-CN.md)

Status: steps 0 to 2 implemented (PRs #18974, #19017 and #19361); step 3
in progress (2026-12-07). It extends
[sub-sessions in another workspace](2026-11-16-cross-workspace-sub-sessions.md)
from one daemon to two. Statements about current code were read from `main`
at `c2a77137e0`, and for step 3 at `e24e547658`, and have not been run unless
marked otherwise.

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
- With a verified connection to B, the person can open the child from the
  chip, answer questions or stop the turn there. B's approval policy
  determines whether that connection may approve a request.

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
   every trusted registered workspace on B. B checks the resolved workspace
   against the grant at resolution and again before dispatch.

## Design

### Transport: A dials B

A sends each remote launch to B over HTTP. B exposes two narrow routes for
this, and A holds one HTTP stream per launch.

- **Target runtime.** B reuses `launchForRemoteCaller` for the child's
  delegated approval mode, worktree and transcript. The launch route adds
  the remote admission and lifetime rules below.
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
passes the CORS check. Run on 0.28.7: a request without a token reached the
Agent Host enrollment route, which sits before the gate, through the Remote
Access listener and through a primary listener bound to a network address,
while a route behind the gate answered 401 on both.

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

`qwen daemon link grant <label> [--port <port>] [--workspace <path-or-id>]...` creates a
256-bit secret from a cryptographically secure random source and prints it
once, alone on standard output, so a script can capture it. The command needs
a local daemon discovery record. Pass `--port` to choose one when multiple
daemons are registered. `list` and `revoke` select the daemon the same way.

The store saves the secret as a SHA-256 hash alongside the label and optional
workspace list (mode 0600). It lives under `daemon/link-grants/` in the
selected daemon's runtime directory and is keyed by its primary listener and
primary workspace. Use the same runtime directory as the daemon. Reissue any
grant from the earlier shared file to select its intended daemon. Workspace
paths are made canonical when issued. Omit `--workspace` to grant all trusted
workspaces, or supply a non-empty selector each time it is used. Revoking a
grant refuses new requests and pending prompts that have yet to be dispatched.
It also ends open streams while already dispatched turns keep running.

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

| State                                                   | Resolve                            | Launch                                                                    |
| ------------------------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------- |
| No secret, an unknown one, or a revoked grant           | 401                                | 401. On an open stream: an `error` event `revoked`, then the stream ends. |
| The protocol version is not 1                           | 400 `unsupported_protocol_version` | Same                                                                      |
| The body fails v1 schema validation                     | 400 `invalid_resolve_request`      | 400 `invalid_launch_request`                                              |
| The grant does not list the workspace                   | 403 `workspace_not_allowed`        | Same                                                                      |
| No registered workspace matches                         | 404 `workspace_not_found`          | Same                                                                      |
| The workspace is not trusted                            | 403 `workspace_untrusted`          | Same                                                                      |
| Workspaces not loaded yet, or the workspace is starting | 503 `not_ready`                    | Same                                                                      |
| The daemon or the workspace is draining                 | 503 `draining`                     | Same. On an open stream: an `error` event `draining`.                     |
| The workspace was re-registered since resolution        | Not applicable                     | 409 `workspace_changed`: A must ask for approval again.                   |
| The target uses `consensus` approvals                   | 409 `consensus_unsupported`        | Same, before dispatch                                                     |
| The caller's approval mode cannot be combined with B's  | Not applicable                     | 400 `approval_mode_incompatible`, before dispatch                         |
| B cannot confirm durable parent lineage                 | Not applicable                     | 503 `parent_not_persisted`, before dispatch                               |
| A grant or workspace launch cap is reached              | Not applicable                     | 429 `too_many`                                                            |
| Shared stream admission is full                         | Not applicable                     | 503 `sse_connection_limit_exceeded` with `Retry-After`                    |
| The launch fails for any other reason                   | Not applicable                     | 500 `launch_failed`. On an open stream: an `error` event `launch_failed`. |

Resolve also returns B's workspace id, path and `workspaceGeneration`, the
random UUID assigned when B registers that launcher. A sends the approved
binding back at launch. B rechecks the generation and grant scope before
dispatch. A `consensus` bridge fixes its eligible voters when an approval is
issued, so a browser opening the new child later cannot reliably vote. In v1
B checks the target policy at resolve and again before dispatch.

Refusals that name workspaces list the ones this grant can use, like the local
refusal does. A grant that lists workspaces learns nothing about the others:
any selector it does not list gets `workspace_not_allowed`, whether or not such
a workspace exists, and a refusal's message names only the selector.

#### Running a launch

After authenticating the grant, B validates the launch body against a closed
v1 schema. It requires `protocolVersion`, the approved `workspaceId`,
`workspaceCwd` and `workspaceGeneration`, plus `prompt`, `completion`,
`approvalMode`, `callerSessionId` and `callerWorkspaceCwd`. The only optional
fields are `callerTitle`, `name` and `model`. B rejects missing required
fields, invalid values and unknown keys before invoking the launcher.
In particular, a destination `sessionId` is invalid even when null.

B constructs fresh launcher arguments from the validated fields and its own
grant record. It calls the selected workspace's `launchForRemoteCaller`
with a `RemoteSubSessionCaller`:

- `approvalMode`: the declared mode, which `delegatedApprovalMode` bounds by
  the workspace's own mode.
- `assertCurrent()`: the grant is still valid and the stream is still open.
- `report` supplies `accepted` and `waiting`. B writes one result per
  launch: `completion` from `deliverCompletion()` for `sent`, or `first_turn`
  from the tool result for `first-turn`.
- In both modes, B writes `settled` and closes the stream only after it has
  written the result and observed the actual turn end on its bridge. The
  `sent` launcher calls `report.settled()` before delivering its result.
  The five-minute tool wait can time out while the child is still running.
  B then writes the timeout result once and keeps reporting the turn. B
  follows a turn until it ends or until its observation budget runs out:
  30 minutes, paused while the turn waits on a person, the budget a local
  launch already uses. A `sent` launch's background drain is that budget. A
  terminal `error` closes the stream if B cannot finish the protocol.
- `source`: the declared caller session, workspace and title, under the
  grant's label.

Caps:

- B counts all launches under one grant as one caller in each workspace's
  per-caller cap (`serve.maxConcurrentSubSessionsPerCaller`, 16). The workspace
  total (`serve.maxConcurrentSubSessionsTotal`, 24) still applies. With the
  defaults, one grant takes at most 16 of a workspace's 24 slots. B reserves
  both execution slots before spawning and releases them once: on a
  confirmed pre-dispatch failure, when B observes the turn end (including
  session teardown), or when the observation budget above runs out. B keeps
  following dispatched turns through its own bridge after the tool wait times
  out, the stream closes or the grant is revoked. Following past the budget
  would need a new way to resubscribe to a turn, and the budget already
  bounds how long a local launch holds its slot.
- B holds at most 16 open launch streams per grant across all workspaces.
  Each stream counts toward the shared daemon and listener limits, which B
  checks before spawning. The Remote Access listener has a separate ceiling
  of 64 TCP connections.

The child's parent is recorded as `daemon-link:<grant id>:<caller session id>`.
The bridge can return a live child after the parent write fails. Before
queuing its first prompt or reporting acceptance, B requires
`parentSessionPersisted === true`. Otherwise B rolls back the unused child,
releases the execution slots and returns `parent_not_persisted`. On restore
the depth gate reads the durable marker. No local session id has that form.
PR① checks all readers, including the session list's `parentSessionId` filter.

Closing the stream never cancels B's turn: A may stop listening, and the
person may still be answering B's approval.

### Caller side (A)

#### Links

`qwen daemon link add <name> <url> [--allow-http]` reads the secret from
standard input, never from a terminal, so it is neither typed nor echoed. It
writes `~/.qwen/daemon-links.json` (mode 0600), and
`qwen daemon link remove <name>` deletes the entry. The model can name only
these links. A requires HTTPS off loopback by default. A loopback HTTP
endpoint can be used for a local tunnel. For a trusted network, the operator
can explicitly store `--allow-http` on that link. A validates this policy
when adding a link and before sending credentials on either request. All
requests refuse redirects.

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

| B's event    | Carries                                                                         | A does                                                        |
| ------------ | ------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `accepted`   | session id and approved workspace binding                                       | Records both on the caller with the link name (`daemonLink`). |
| `waiting`    | `waitingForInput`                                                               | Updates the record.                                           |
| `first_turn` | result, stop reason                                                             | Returns the tool result (`first-turn` only).                  |
| `completion` | the notification                                                                | Delivers it to the caller, as for a local `sent` launch.      |
| `settled`    | final status; optional `lostContact` when observation ended before the turn did | Settles the record. The stream ends.                          |
| `error`      | code, message, whether it may have started                                      | Fails the launch with B's reason.                             |

- **Who holds the stream.** A's launcher holds it, not the tool call. When the
  tool stops waiting (its five minutes pass, or the caller's turn is
  cancelled), the record keeps following B's turn. B follows a `first-turn`
  turn past the tool's wait since PR #18974. If B's first-turn background
  observation times out, loses its subscription, or its event stream ends
  before the turn does (unless the foreground first-turn wait already
  confirmed the outcome or a dispatch failure), or a sent drain loses contact,
  B marks the settled
  task `lostContact` and A carries that optional flag, preserving an unknown
  final state rather than claiming the child ended.
- **Partial replies.** A returns the text received so far when the first-turn
  wait times out or its stream ends early. A later `settled` event carries
  no reply text. If it confirms completion, a subsequent result query reports
  `resultUnavailable: true` and leaves out the partial text.
- **No resend.** A never resends a launch. A request that fails after it was
  sent is reported as possibly started on B, as a dispatch that times out
  mid-write is reported today. A request that never connected (refused,
  name not found, connect timeout) is reported as not started. So v1 needs
  no idempotency key.
- **Liveness.** B writes a keepalive every 15 seconds. A treats 60 seconds
  without a byte, a closed connection or a failed request as lost contact.
  The tool still waits at most five minutes for a first-turn result, as it
  does for a local launch. A keeps its own timer for this, started when B
  accepts the launch plus a few seconds for B's answer to arrive, so a
  target that only sends keepalives cannot hold the caller's turn.
  When the timer fires, the tool returns the same timeout result as a
  local launch.
- **Lost contact.**
  - A `first-turn` call that is still waiting returns an error saying the
    child may still be running on B, with its session id if known. If the
    tool has returned, A updates only the record.
  - A `sent` launch gets a `failed` completion with the same note only if A
    has yet to receive its `completion`. A delivers at most one result per
    launch, including when the connection drops just before `settled`.
  - The record shows loss of contact if final status is unknown. B continues
    any turn still running.
- **The check window.** A checks the caller just before it sends. B checks the
  grant, the workspace generation and the caps before it dispatches. A mode
  change on A between these two checks does not stop that launch. We accept
  this window: B's ceiling is its own mode, and the change applies to A's next
  launch.
- **A's caps.** A bounds its open remote launches as if they ran locally:
  `serve.maxConcurrentSubSessionsPerCaller` per caller and
  `serve.maxConcurrentSubSessionsTotal` in all. As locally, a `first-turn`
  launch stops counting once the tool call has its answer, while its record
  keeps following B under the record cap.
- **Delivery checks the caller.** A checks that the caller's workspace is
  still trusted and active just before it delivers a remote completion, as
  it does for a completion from another local workspace.

### Web Shell

#### One rule for session links

Remote records carry the operator's link name (`daemonLink`), B's workspace
id and generation, and the child session id. Two daemons can read the same
workspace transcript. The session UUID identifies that transcript, while the
generation identifies the registered runtime that accepted the launch.

PR② returns remote rows only to clients that request support for them,
with `includeRemoteSubSessions=true` on the session's task list. A row whose
final status is unknown after lost contact carries `lostContact`. Its chip
shows the link name and status. Until PR④, tool results and completion
text display the link name and session id as plain text. PR④ links them with
`qwen-remote-session://` links carrying the same binding. Older clients
recognize only `qwen-session://` and cannot open a remote link locally.

#### Opening a session on B

- PR③ adds `workspaceGeneration` to each active entry in the `workspaces`
  list returned by the authenticated `GET /capabilities` route. It is the id
  of the runtime's generation guard, which is new whenever the workspace is
  registered again. The sub-session index uses the same id, so a remote
  record and B's listing agree.
- Selecting a remote chip sends a `capabilities()` request to the page's
  daemon and each saved connection the page may reach, using each connection's
  own token. A connection matches when it lists a workspace with the
  record's id and generation.
  Since PR④ the first match opens the panel, and only a miss waits for every
  connection, up to its 5-second timeout. The panel's workspace path is the
  one the match lists, so a link need not carry B's path.
  Each lookup fetches the workspace list again, so re-registering a workspace
  invalidates the old binding. This also works when A and the browser reach B
  at different URLs, for example through a tunnel.
- The match opens the session panel inside its own workspace connection to
  that origin, with the browser's token for it. Every load and reconnect of
  the child sends the expected `workspaceGeneration`. B checks it on the
  runtime it resolved and answers 409 `workspace_changed` on a mismatch or a
  closed runtime, so the panel shows the refusal instead of the session. This
  covers a re-registration between the lookup and the load. Approvals and answers use the
  same connection. The generation is a routing identifier and grants no
  access.
- The panel is a view of B. Its file previews and turn outputs stay inside
  it and are not handed to the page's right panel, which belongs to A. The
  tab is keyed by the resolved connection, workspace path, generation and
  session id. Clicking a chip resolves its target before reusing a tab.
- With no match, a notice names the linked daemon and
  asks the person to connect this browser to it. A catalog match on the
  session UUID alone is insufficient, even if only one connected daemon
  returns it.
- The chip lists running rows only, so a remote child opens while it runs
  or waits for an answer. PR④ adds a remote session link that opens it
  afterwards.
- Under B's `local-only` policy, B refuses an approval from this browser
  with `remote_not_allowed` unless the browser reaches B over loopback.
  The approval card says why. Before a choice, it shows a quiet line when
  the policy is `local-only` and the page reaches the daemon by a
  non-loopback address (a hint only: a proxy on B's machine still counts as
  local). After a refusal, which still raises the usual error notice, it
  asks the person to approve on B's machine. The
  allow options are then disabled and Reject sends a cancel, which
  `local-only` accepts from any client. This applies to any Web Shell
  connection to a `local-only` daemon, not only to remote panels.

#### Remote session links

- PR④ links a remote child the way a local one is linked: in the tool
  result, which Web Shell shows as the model reads it, and in the
  completion's display text. The link is
  `qwen-remote-session://<link>/<session>?workspace=<id>&generation=<generation>`.
  The completion's model text keeps the plain link name and session id.
- Clicking it runs the same lookup as the chip, by workspace id and
  generation. With no match, the notice uses the link name.
- A remote panel's own content names sessions on B. Its `qwen-session://`
  links open in another remote panel on the same connection, never on A.
  A link into the panel's workspace keeps the panel's generation; a link to
  another workspace on B opens without one, since its generation is
  unknown. A `qwen-remote-session://` link inside the panel names a daemon
  that B links to, and goes through the lookup like any other.
- A remote panel's turns still raise browser notifications, but a click
  only focuses the page, where the panel already is. The page's own
  navigation would open the session id on A.

## Steps

0. **First-turn launches in the chip, same daemon:** #18943, PR #18974 (merged).
   It is useful on its own, and steps 1 and 2 rely on it for `first-turn`
   records.
1. **PR① B:** PR #19017 (merged). Grants and their commands, the two
   routes, caps by grant, the parent marker and the source label. It can be
   checked with `curl` against one daemon, including through the Remote
   Access listener.
2. **PR② A.**
   - Links and their commands, the `daemon` parameter with its rules and
     approval text, and asynchronous resolution.
   - The proxy launcher, liveness and lost contact.
   - The approved binding on remote chip records and the legacy-client guard.
   - An end-to-end test with two daemons.
3. **PR③ Web Shell:** PR #19407 (merged). Expose and verify the workspace
   generation on B's browser API, then open the child from its chip.
4. **PR④ remote session links.** Link a remote child in its tool result and
   completion, keep links and notifications inside a remote panel on B, and
   open on the first matching connection.
5. **`local-only` approval guidance.** The approval card explains a
   `remote_not_allowed` refusal and lets the person reject from there.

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
  - A sub-session record carries the link name, workspace id and generation,
    and child session id. The browser verifies that binding through its own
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

- **Launches share stream capacity with Web Shell.** Several grants together
  can fill the shared limit while each stays within its own cap. A new
  browser event stream then receives 503 with `Retry-After`. The browser
  can reconnect once capacity frees up. v1 reserves no browser stream slots.
- **Lost contact leaves work running unseen from A.** It stays visible in B's
  own Web Shell, and A's notices say so and name the session.
- **The check window above.**
- **The panel's page-level context in PR③.** The panel keeps previews and
  turn outputs inside itself; anything that reaches the page's right panel
  would read A's files.

## Verification

- **PR①, unit:**
  - the stored hash and the secret printed once;
  - every row of the state table;
  - Send an authenticated request directly to B with a destination
    `sessionId` naming an existing session. Expect 400
    `invalid_launch_request`, zero launcher calls and no prompt in that
    session. Repeat with the forbidden field set to null.
  - Fill the shared stream limit across grants while each stays below its
    cap. Both a new launch and a new Web Shell event stream receive 503
    with `Retry-After`. Release a slot and verify the browser can reconnect.
  - two callers under one grant share a cap. With the cap full, time out the
    tool wait and drop the stream while the child awaits approval. The next
    launch still gets 429. Ending the turn frees exactly one slot.
  - Force the result and turn end in both orders. In each mode the result
    appears once before terminal `settled` and EOF. When the `first-turn`
    wait times out while the turn is live, the stream stays open until the
    turn ends.
  - Fail the parent write and verify rollback, no prompt and no `accepted`.
  - Change the target policy to `consensus` after resolve. Launch refuses
    before sending a prompt.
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
  - HTTPS and loopback HTTP succeed. On non-loopback HTTP, resolve and launch
    send no credentials by default and succeed with the link's explicit
    opt-in. Both reject redirects.
  - `daemon:` deny and ask rules;
  - the approval paths in every mode;
  - the approval text;
  - each row of the event table, including EOF between `completion` and
    `settled` without a second notification;
  - lost contact in both modes and the 60-second idle limit;
  - no resend;
  - legacy clients see plain-text remote results and receive no remote rows.
- **PR②, end to end:** two daemons on one machine, each with its own home and
  port.
  - A `first-turn` launch answers from B's `QWEN.md`.
  - A `sent` launch's completion arrives on A.
  - A's chip shows the launch running, waiting and done while it is approved
    in B's own Web Shell.
  - Revoking the grant mid-launch is reported on A, and B's turn finishes.
- **PR③, end to end:** B and another daemon both list the same child UUID,
  and only B owns the live turn. With both connected, the chip opens B and
  an approval reaches B. With only the other daemon connected, the chip
  shows the notice. Re-registering the workspace between lookup and attach
  makes B refuse the load.

## Acceptance criteria

On A, with a link named `devbox` to B and a grant on B for workspace W, a
model calls `create_sub_session` with `daemon: "devbox"` and
`workspace: "W"`:

- `first-turn` returns B's answer, produced under W's instructions and
  settings.
- `sent` returns after dispatch. A receives one completion before the stream
  settles.
- A's chip shows the launch until B's turn ends, including while it waits for
  an approval.
- B accepts only fresh launches. A direct request naming an existing
  destination session is rejected before dispatch. B confirms durable parent
  lineage before dispatching, and the restored child still cannot delegate.
- A waiting turn on B counts against both execution caps after A disconnects.
- A browser can act on the child only through its verified workspace
  generation. Under `local-only`, the approval must reach B over loopback.
  A `consensus` target refuses the launch before dispatch.
- A sends credentials over non-loopback HTTP only with the link's explicit
  opt-in.
- The child's mode is never above W's own mode on B.
- Without a grant, or after it is revoked, B refuses.
- The model cannot reach a daemon that A's operator has not linked.

## Open questions

- Should a person's `/send` reach a session on B, after PR③?
- Should a grant's secret be rotated in place (same label, new secret), or
  only revoked and granted again?
