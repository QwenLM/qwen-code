# Session Lifecycle & Identity

## Overview

A daemon **session** is one logical conversation pinned to one ACP `sessionId`. The bridge maintains a `SessionEntry` per session (see [`03-acp-bridge.md`](./03-acp-bridge.md)) which couples the ACP child connection with HTTP-side bookkeeping: prompt FIFO, model-change FIFO, event bus, pending permissions, attached clients, heartbeats, restore state, terminal-frame tombstones.

A daemon **client** is identified by `X-Qwen-Client-Id` — an opaque, daemon-validated string the HTTP caller stamps on its requests. The bridge tracks which clients are attached to which sessions, and uses the originator client id to drive the `designated` permission policy, audit trails, and event attribution.

This doc explains every session lifecycle transition (create / attach / load / resume / close / die / evict) and every identity surface the daemon exposes.

## Responsibilities

- Mint, attach, restore, and reap sessions.
- Validate `X-Qwen-Client-Id` and reject malformed ids.
- Track multiple attached clients per session (`clientIds: Map<string, count>`, `attachCount`).
- Stamp `originatorClientId` on outbound events.
- Run heartbeats so dashboards know which clients are still connected.
- Surface session metadata (`displayName`) that operators set via `PATCH /session/:id/metadata`.
- Drive terminal frame emission (`session_died`, `session_closed`, `client_evicted`, `stream_error`).

## Architecture

| Concern                   | Source                                                       | Notes                                                                                     |
| ------------------------- | ------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| `SessionEntry`            | `packages/acp-bridge/src/bridge.ts`                          | Per-session struct; see [`03-acp-bridge.md`](./03-acp-bridge.md) for full field listing.  |
| `BridgeSession` (public)  | `packages/acp-bridge/src/bridgeTypes.ts`                     | `{ sessionId, workspaceCwd, attached, clientId?, createdAt? }` returned to HTTP handlers. |
| `BridgeSessionState`      | `packages/acp-bridge/src/bridgeTypes.ts`                     | `LoadSessionResponse \| ResumeSessionResponse` cached on the entry as `restoreState`.     |
| `DaemonSession` (SDK)     | `packages/sdk-typescript/src/daemon/types.ts`                | `{ sessionId, workspaceCwd, attached, clientId?, createdAt? }`.                           |
| Client-id validation      | `packages/acp-bridge/src/bridge.ts` (around `spawnOrAttach`) | Pattern `[A-Za-z0-9._:-]{1,128}`; `InvalidClientIdError` if malformed.                    |
| Session disconnect-reaper | `packages/serve/src/server.ts`                               | Tracks spawn-owner disconnects with `attachCount` + `spawnOwnerWantedKill`.               |

### State machine

```mermaid
stateDiagram-v2
    [*] --> SpawnInProgress: POST /session
    SpawnInProgress --> Live: newSession success
    SpawnInProgress --> [*]: initialize failure / spawn error
    Live --> Live: attach (sessionScope=single, bump attachCount)
    Live --> Live: detach (decrement attachCount)
    Live --> RestoreInProgress: POST /session/:id/load or /resume
    RestoreInProgress --> Live: restoreState cached on entry
    RestoreInProgress --> Live: RestoreInProgressError (coalesce waiters)
    Live --> Closed: DELETE /session/:id (last client) or confirmed workspace runtime stop
    Live --> Died: ACP child exit / channel.exited outside a confirmed workspace stop, or daemon shutdown
    Closed --> [*]: session_closed terminal frame
    Died --> [*]: session_died terminal frame
```

### Attach vs spawn

Under `sessionScope: 'single'` (default), the bridge's `defaultEntry` is shared by every connecting client. A `POST /session` that arrives while `defaultEntry` already exists returns `attached: true` without spawning a new ACP child. The bridge synchronously bumps `attachCount` and registers the caller's `X-Qwen-Client-Id` into `clientIds`.

Under `sessionScope: 'thread'`, each thread can mint a distinct session. The caller still respects `maxSessions`.

### Identity

`X-Qwen-Client-Id` is **optional** but **strongly recommended**. The daemon does not generate one on the caller's behalf — clients pick their own and reuse it across requests so the daemon can attribute votes, audit events, and detect reconnects.

Each independent controller should use a distinct, stable ID. Web Shell preserves the historical `webui_` prefix for compatibility. A host and an embedded Web Shell should share an ID only when they intentionally act as one logical controller; once shared, daemon logs cannot distinguish which one originated a request.

Validation rules:

- Charset: `[A-Za-z0-9._:-]`.
- Length: 1–128.
- Outside this set: `InvalidClientIdError` (`400`).

The daemon stamps `originatorClientId` on outbound SSE events when:

1. The request that triggered the event carried `X-Qwen-Client-Id`, AND
2. The id is currently registered in the session's `clientIds` set, AND
3. The session has an `activePromptOriginatorClientId` set (inline `sessionUpdate` and `permission_request` inherit the originator from the active prompt).

Anonymous callers (no `X-Qwen-Client-Id`) work fine for `first-responder` policy; `designated` rejects their votes with `permission_forbidden{ reason: 'designated_mismatch' }`; `consensus` rejects with the same `forbidden` reason because the voter is not in the issue-time `votersAtIssue` snapshot; `local-only` is the only policy that accepts anonymous loopback voters.

## Workflow

### Create or attach

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant R as POST /session
    participant B as Bridge.spawnOrAttach
    participant CH as ACP child

    C->>R: POST /session<br/>X-Qwen-Client-Id: alice<br/>{cwd, sessionScope?}
    R->>R: validate clientId pattern
    R->>B: spawnOrAttach({cwd, sessionScope, clientId})
    alt single scope + defaultEntry exists
        B->>B: bump attachCount; register clientId
        B-->>R: {sessionId, attached: true, restoreState?}
    else cold
        B->>CH: spawn + ACP initialize + newSession
        CH-->>B: sessionId
        B->>B: build SessionEntry; register in byId
        B-->>R: {sessionId, attached: false}
    end
    R-->>C: 200 { sessionId, attached, ... }
```

### Load / resume

`POST /session/:id/load` — restores a persisted session and returns the current bounded replay snapshot window (`session/load` notifications or response-mode replay are seeded before the response returns).
`POST /session/:id/resume` — restores without replay (`connection.unstable_resumeSession`, exposed under the stable `session_resume` daemon capability; `unstable_session_resume` remains a deprecated alias).

Both:

1. Use a per-session `pendingRestoreIds` set on the channel so concurrent restore calls coalesce (`RestoreInProgressError`).
2. Cache `restoreState` on the entry so a late attacher gets the same payload the original restorer did.

For a persisted Part 4A worktree session, restore is an integrity-gated extension of this lifecycle. The sidecar identifies the requested workspace root explicitly, the checkout must be canonically contained below the corresponding `.qwen/worktrees/` directory, and its marker must be a single-link regular file containing the exact restored session ID. The daemon relocates an idle restored child only after those checks; an active child is accepted only when its reported cwd already equals the worktree, and an active child whose reported cwd is absent or elsewhere fails closed instead of being relocated under its prompt — except for a cold restore that could not defer its restore-prompt (`suppressWorktreeContextRestore` off, so the bridge fired the re-hung question instead of parking it): that shape keeps the pre-4B outcome, returning canonical worktree metadata without `worktreeState`, unrelocated, with the session surviving. The relocated and accepted responses return canonical worktree metadata with `worktreeState: "persisted-v1"`. A sidecar carrying `supersededBy` never restores: the route returns `409 worktree_session_superseded` with the replacement session id, a classification decided from that link alone before any marker read, so callers redirect and heal their bookkeeping only once a load of that id has succeeded — a pre-commit interrupted transfer names a replacement that is not the marker owner, cannot itself be restored, and is reaped by the retried reset; a restored replacement whose `supersedes` link agrees with the old sidecar while the marker never moved — or is absent — returns `409 worktree_reset_interrupted`, whose repair is retrying the reset against the superseded session; and a missing marker without that agreeing link pair returns `409 worktree_marker_missing`, whose repair is resetting the task rather than retrying the restore, because no restore path recreates a marker. The interrupted classification is checked first. The restore takes the per-checkout ownership lock (the route lock the reset below holds), keyed from its first sidecar read, before the bridge restore. A later route read of the session's own sidecar that finds a Part 4A sidecar naming another checkout, or any Part 4A sidecar when the first read took no lock because the sidecar was then missing, legacy, or invalid, fails the restore closed with a `500` instead of a classification or attestation from that read; a checkout that, by the time its marker is read, resolves to a path other than the one locked fails the same way. That `500` carries no typed `code`, and a retry classifies under the lock once its reads agree; a later read that finds a legacy sidecar is not refused by this check. Invalid Part 4A state detaches an existing attachment or kills a cold restore with `requireZeroAttaches`; a missing sidecar likewise yields no attestation. Whenever the effective restore source is Channel-owned, the route suppresses the ACP agent's best-effort cleanup for Part 4A or unclassifiable sidecar state, so validation failure preserves the uncertain checkout evidence. Persisted source metadata takes precedence; when it is absent, the load/resume request supplies the effective source. A structurally valid legacy sidecar without `workspaceCwd` instead retains the existing best-effort agent restore: it must identify either the requested workspace root or its Git repository top-level, is containment-checked without marker attestation, may be cleaned up by the agent, and may return `worktree` without `worktreeState`. Apart from that explicit legacy compatibility case, only sessions whose effective restore source is not Channel-owned retain the existing best-effort cleanup before route validation.

Worktree ownership transfer (`POST /session/:id/worktree-reset`, advertised by `session_worktree_reset_v1`) extends this lifecycle for Channel task resets: the daemon spawns a fresh thread-scoped replacement in the root workspace, relocates it into the verified checkout, links the sidecar pair (`supersededBy` on the old session first, then `supersedes` on the replacement), flips the marker to the replacement under a per-checkout route lock and an admission barrier that fences prompt admission plus the seven other writers that start work in the checkout or move the session cwd (rewind, cwd change, branch, fork, shell, goal control, workflow-task action), while the release and stop paths stay unfenced by design, and then severs the superseded session's client registrations and in-memory worktree association. The sever reports whether the superseded session is actually gone: a survivor whose child still holds background work keeps the barrier armed, is logged, and is reported to the caller as `supersededSessionLive: true` rather than being papered over by the success response. A fenced writer admitted on the superseded session mid-transfer is refused with `409 worktree_reset_active`; the full failure taxonomy, including which crash windows a retry rolls back and which fail closed for operator repair, is documented with the route in `qwen-serve-protocol.md`.

### Heartbeat

`POST /session/:id/heartbeat` updates `sessionLastSeenAt` regardless of `clientId`. If the request carries a registered `X-Qwen-Client-Id`, `clientLastSeenAt.set(clientId, Date.now())` also updates. Per-client eviction is **not** implemented in v1; revocation is planned for F-series Wave 5. Today, heartbeats provide observability for dashboards and for the upcoming revocation policy in PR 24.

### Metadata

`PATCH /session/:id/metadata` accepts `{displayName?}`. Validation:

- Max length: `MAX_DISPLAY_NAME_LENGTH = 256`.
- Must not contain control characters (`hasControlCharacter` rejects code points ≤ 0x1f or == 0x7f).
- `InvalidSessionMetadataError` (`400`) on violation.

A successful update fans `session_metadata_updated` to every subscriber.

### Termination

During workspace draining or replacement, session-owner routing returns `503 workspace_runtime_unavailable` until the old runtime has finished shutting down. An early bridge removal event or a best-effort kill signal does not clear that ownership. A close request that already resolved its runtime also returns `503 workspace_draining` if bridge shutdown has begun, even when the bridge has cleared its session map. A failed shutdown keeps the owner unavailable; cancelling a drain before it commits restores normal routing.

`DELETE /session/:id` returns `204` when close succeeds. `404 session_not_found` only describes absence from the current daemon; it does not prove a child from a previous daemon process has exited. `404 session_closing` means another close is still in progress.

| Terminal frame   | Trigger                                                                                                                                                                                                                                                                          |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session_closed` | `DELETE /session/:id` (client_close), programmatic close, or confirmed workspace runtime stop (`cause: workspace_runtime_stop`). A stop-associated fatal exit also carries `persistenceUnconfirmed: true`.                                                                       |
| `session_died`   | `channel.exited` outside a confirmed workspace stop (crash or daemon-initiated kill, e.g. unknown-close-outcome recovery), or daemon shutdown (`reason: daemon_shutdown`, published without a channel exit). Carries `exitCode?` + `signalCode?` when the OS exit path was used. |
| `client_evicted` | Per-subscriber queue overflow on the EventBus (see [`10-event-bus.md`](./10-event-bus.md)). NOT a session-level termination — only this subscriber is closed.                                                                                                                    |
| `stream_error`   | SubscriberLimitExceededError or other route-level stream failure.                                                                                                                                                                                                                |

Pending permissions are resolved as `{kind:'cancelled', reason:'session_closed'}` via `mediator.forgetSession(sessionId)` at every termination path.

### Disconnect-reaper guard

When the spawn-owning client's HTTP response cannot be written (TCP reset mid-handshake), the route calls `killSession({ requireZeroAttaches: true })`. If another client has already attached (`attachCount > 0`), the guard short-circuits and the session lives on. Setting `spawnOwnerWantedKill = true` remembers the intent so a later `detachClient()` that brings `attachCount` back to 0 completes the deferred reap. Without this, a fast-disconnecting spawn owner would tear down a healthy session every other reconnect.

## State & Lifecycle

`SessionEntry` fields critical to lifecycle:

| Field                            | Type                  | Meaning                                                                          |
| -------------------------------- | --------------------- | -------------------------------------------------------------------------------- |
| `clientIds`                      | `Map<string, number>` | Registered client ids → registration ref count.                                  |
| `attachCount`                    | `number`              | Times `spawnOrAttach` returned `attached: true` for this entry.                  |
| `activePromptOriginatorClientId` | `string?`             | Originator for the prompt currently running.                                     |
| `restoreState`                   | `BridgeSessionState?` | Cached load/resume response so late attachers see consistent payloads.           |
| `spawnOwnerWantedKill`           | `boolean`             | Deferred-reap tombstone (see disconnect-reaper above).                           |
| `sessionLastSeenAt`              | `number?`             | Most recent heartbeat across any client (epoch ms).                              |
| `clientLastSeenAt`               | `Map<string, number>` | Per-client heartbeat.                                                            |
| `pendingPermissionIds`           | `Set<string>`         | ACP requestIds currently pending — used on cancel/close to resolve as cancelled. |

## Dependencies

- ACP layer: `connection.newSession`, `connection.unstable_resumeSession`, `connection.loadSession`.
- [`03-acp-bridge.md`](./03-acp-bridge.md) for the surrounding bridge architecture.
- [`04-permission-mediation.md`](./04-permission-mediation.md) for how originator + identity drive policy decisions.
- [`10-event-bus.md`](./10-event-bus.md) for terminal-frame delivery.

## Additional session endpoints

These endpoints extend the base lifecycle surface:

### Non-blocking Prompt (`non_blocking_prompt` capability tag)

`POST /session/:id/prompt` now returns HTTP **202** with
`{ promptId, lastEventId }` instead of blocking until the prompt completes. The
actual result arrives on SSE as `turn_complete` / `turn_error`, and the
`promptId` field correlates those events with the 202 response.
`DaemonSessionClient.prompt()` automatically uses the non-blocking path when it
has an active event subscription and transparently matches the result from the
SSE stream.

### Session Recap (`session_recap`, `session_recap_cached` capability tags)

`POST /session/:id/recap` asks the fast model for a one-line "where did I leave
off" summary. It returns `{ sessionId, recap: string | null, outcome?, contentVersion? }`;
`null` means the visible history was too short, the model was unavailable, the
model failed temporarily, or the request was cancelled. This endpoint is
best-effort. On daemons advertising `session_recap_cached`, send
`{ "trigger": "automatic" }` to reuse the last successful result for an
unchanged visible dialog and coalesce concurrent generations; omit `trigger`
for a manual refresh. The generator keeps at most the 30 most recent visible
messages within 8192 UTF-8 bytes of input text including instructions.

### Mod Rows (`session_mod_rows` capability tag)

`POST /session/:id/mod-row` asks a live session's Mods for one row the Web Shell
draws, with body `{ component, props }` (`AssistantMessage` with
`{ text, isFirstOfReply }`, or `Thinking` with `{ text }`). It answers
`{ status: 'unhooked' }`, `{ status: 'unanswered' }` or
`{ status: 'answered', props? }`; the session answers the same props from its
row cache. See the protocol reference for the full contract.

### Session BTW / Side Question (`session_btw` capability tag)

`POST /session/:id/btw` asks a one-off question against the session context
without interrupting the main conversation flow. It uses `runForkedAgent` on the
cache path for a single-turn, no-tool LLM call and returns
`{ sessionId, answer: string | null }`. The implementation enforces
`BTW_MAX_INPUT_LENGTH`, cross-session leakage guards, and timeout handling.

### Streaming BTW (`session_btw_stream` capability tag)

`POST /session/:id/btw/stream` accepts `{ question, requestId, resume? }` and
emits accumulated `answer` snapshots and terminal `done` or `error` events.
Check this independent capability before calling; an absent flag uses the
existing JSON BTW API. Once streaming starts, errors must not trigger a second
JSON request. The route resolves the live session owner and its trust boundary.

Disconnecting a subscriber keeps generation running. Reuse the same request ID,
question and client identity to receive the latest retained snapshot. The SDK
retries without `resume` until a successful HTTP response was observed, then
uses `resume: true`; missing retained state on resume returns 410 and cannot
start another generation. Retention is up to 60 seconds and the runtime cache
holds at most 32 entries, evicting the earliest registered terminal entry when
needed. Active entries are not evicted. `DELETE /session/:id/btw/stream/:requestId`
explicitly cancels the matching generation. Neither route interrupts the main
prompt. See the [wire contract](../qwen-serve-protocol.md#post-sessionidbtwstream)
for input limits, deadlines and error codes.

Side requests, including legacy BTW, recap and stateless generation, count as
local work and prevent idle cleanup or required-idle close until they settle.
This does not change each route's existing archive admission rules. Streaming
BTW holds shared archive admission
only during request registration, so an abandoned subscriber cannot keep that
admission held for the generation lifetime.

### Shell Command Execution

`POST /session/:id/shell` executes a shell command directly on the daemon host,
without routing through the LLM. It streams output on the session SSE bus via
`user_shell_command` / `user_shell_result` events and injects the command plus
result into the LLM conversation history. The response is
`{ exitCode, output, aborted }`. For a live secondary-workspace session, the
singular REST route resolves the session owner and executes on that runtime's
bridge, so the command starts in the owning workspace cwd. The route does not
provide a path sandbox. Workspace-qualified ACP clients may continue to use
`_qwen/session/shell` on the owning workspace connection.

### Session Rewind

`GET /session/:id/rewind/snapshots` and `POST /session/:id/rewind` resolve the
owning live workspace runtime. Persisted sessions must be loaded or resumed
before rewind. Rewind truncates conversation history and optionally restores
files tracked by `edit` and `write_file`; it does not undo shell commands, Git,
scripts, or manual changes. File restoration is best-effort, so a response may
report `rewound: false` and `filesFailed[]` after the conversation history has
already moved. SDK rewind calls always use owner-aware REST, including when the
client otherwise uses ACP transport, because the mutation must retain strict
REST authentication.

### Session Detach

`POST /session/:id/detach` explicitly detaches a client from a session by
decrementing its attach registration reference count; it does not force-close
the session while other attaches, subscribers, or active/background work
remain. Once the detaching `X-Qwen-Client-Id` reaches zero remaining attaches
on the session, the daemon also closes any SSE event streams subscribed with
that same `X-Qwen-Client-Id` (leaving anonymous subscribers, remaining echoed
attaches, and distinct sibling clients untouched). Once no registered client, live SSE subscriber, or active/background work
remains — either immediately on detach or as soon as a trailing subscriber
disconnects — the idle session becomes eligible for auto-close and its
workspace ACP child becomes eligible for idle reclamation under the configured
`channelIdleTimeoutMs` policy. In `qwen serve`, an otherwise-idle detached
session (including after a trailing subscriber disconnects with no remaining
registered client) is instead retained for up to
`sessionPromptSettledCloseGraceMs` (300 seconds / 5 minutes by default), capped
by `maxDetachedRetainedSessions` (adaptively derived as
`clamp(Math.floor(maxSessions / 4), 4, 16)` in `qwen serve`, yielding 16 at the
default `maxSessions: 128` or `--max-sessions 64`). Reattaching clears the
detached-retention mark so the next detach starts a fresh window. A full
detached-retention set, a condemned owning channel, or an at-capacity
`maxSessions` count preserves immediate close; new spawns, loads, or branches
at `maxSessions` may also evict the oldest eligible detached-retained entry
before returning `session_limit_exceeded`. Active or child-reported background
work blocks retention; hard/critical memory pressure in `observe` mode releases
only detached-retained entries via the conditional-close guard. Explicit
close/delete/archive, reset, kill and runtime shutdown keep their immediate
teardown semantics. The endpoint returns 204.

### Batch Session Delete

`POST /sessions/delete` accepts `{ sessionIds: string[] }` (up to 100 ids),
closes bridge sessions, and deletes active or archived transcript files. If both
active and archived JSONL files exist for the same id, hard delete removes both
so operators can clear the conflict. It cleans active and archived worktree
sidecars, but leaves file-history snapshots, subagent transcripts, and runtime
sidecars intact. It uses `Promise.allSettled` for resilience and returns
`{ removed, notFound, errors }`.

### Session Archive

`POST /sessions/archive` moves inactive session JSONL files from `chats/` into
`chats/archive/`. If the target session is live, the daemon first enters a
per-session archive gate and performs a strict close that requires the ACP child
to flush `ChatRecordingService`; archive leaves the JSONL in place if close or
flush fails.

`POST /sessions/unarchive` moves archived JSONL files back to `chats/`. This is
only a storage-state transition; clients must call `session/load` or
`session/resume` afterward. Archived sessions return `409 session_archived` for
load/resume, and mutations racing an archive transition return
`409 session_archiving`.

Empty, damaged, and orphaned regular transcript files remain eligible for these
lifecycle operations even when they cannot be loaded as conversations.
Ownership-safety checks can intentionally fail closed and require operator
intervention. A file changed after a writer sealed its certified handoff proof
fails with `SessionTranscriptChangedError` until the operator resolves the
sealed lock and changed bytes. A JSON-shaped first physical record that exceeds
the bounded ownership-read window fails with
`SessionTranscriptIdentityUnavailableError` until the record is repaired or
reduced; oversized damaged records with a non-object prefix remain eligible. A
parseable recovered record must contain string `sessionId` and `cwd` ownership
fields, and mixed local/foreign archive states also fail closed. When
`session_storage_conflict_repair` is advertised, archive and unarchive accept
`resolveConflicts: true`: archive keeps the archived copy, while unarchive keeps
the active copy. Without that option, active/archive conflicts do not move,
remove, or overwrite either persisted copy and are returned in the batch
`errors` array. Archive still strictly closes a live session before classifying
the conflict, which may flush queued records to the active transcript.
Workspace-qualified lifecycle routes now use that HTTP `200` batch envelope
instead of their earlier HTTP `409 session_conflict` response.

When `session_archive_idle_guard` is advertised, archive also accepts
`requireIdle: true`. The owning runtime then confirms the session is idle
immediately before entering the close transition. Active, unknown, or
unsupported work remains active and is returned in the batch `errors` array;
a persisted session whose live child has already been reaped can still be
archived. When `session_delete_idle_guard` is advertised, delete accepts the
same `requireIdle: true` guard and leaves active, unknown, or unsupported
sessions untouched in `errors`. When `session_delete_include_children` is
advertised, delete accepts an optional `includeChildren: true` flag (default
`false`) that expands same-workspace active, archived, and live descendant
sessions; auto-expanded descendants always enforce `requireIdle: true` and skip
active Live Voice or transitioning descendants into `errors` instead of aborting
the parent delete. Unreadable descendant transcripts fall back to creation
metadata to recover `parentSessionId` and log a warning when unattributable,
rather than failing an unrelated parent delete; scanned `chats` / `archive`
directories must resolve within the owning project directory. Missing directories
are empty; other directory errors or escapes disable automatic expansion with a
warning because deletion by id can affect both locations. Two whole-request
refusals can fail a batch
before per-session deletion begins: an active Live Voice session fails with
`409 live_session_active` on all three routes (exclude before batching), and a
batch whose ids are already in an archive transition at admission fails without
deleting any session — returning `409 session_archiving` with `Retry-After: 5`
on `POST /sessions/delete` and `POST /workspaces/:workspace/sessions/delete`,
and a JSON-RPC error carrying `data.errorKind: "session_archiving"` (no
`httpStatus` or `Retry-After`) on `_qwen/sessions/delete`. If an archive
transition starts after that admission pre-check, that id is reported in the
`200` response's `errors` array while earlier ids in the batch may already be
deleted, so callers should retry only the failed ids in `errors`.

### Context Usage (`session_context_usage` capability tag)

`GET /session/:id/context-usage` returns structured context-window usage.
`?detail=true` includes finer-grained usage grouped by tool, memory, and skill.

### Session Stats (`session_stats` capability tag)

`GET /session/:id/stats` returns usage statistics: model metrics
(input/output tokens, cache reads/writes, total cost), per-tool call counts and
latencies, file edit counts, and per-skill invocation counts for the live
session. The `skills` block reflects skill body loads and skill slash commands
within this session only; it is not a cross-session activity aggregate.

### Session Tasks (`session_tasks` capability tag)

`GET /session/:id/tasks` returns a background-task snapshot for agent tasks,
shell tasks, monitor tasks, and their lifecycle states. Agent entries spawned
by another sub-agent carry optional lineage fields (`parentAgentId`,
`parentName`, `depth`) so clients can render nested sub-agents as a tree; see
the payload example in `qwen-serve-protocol.md`.

The `session_monitor_tool_correlation` capability additionally guarantees that
monitor entries carry `toolUseId`, allowing clients to correlate a transcript
tool call with its task details.

### Session LSP Status (`session_lsp` capability tag)

`GET /session/:id/lsp` returns sanitized per-session LSP status for daemon
clients: enablement, aggregate server counts, unavailable/initialization state,
and per-server `name`, `status`, `languages`, `transport`, `command`, and
`error`. Disabled or unavailable LSP is represented as HTTP 200 status data,
not as a transport error.

### Compacted Replay

`POST /session/:id/load` now returns a `BridgeRestoredSession` that can include
`compactedReplay?: BridgeEvent[]`, `liveJournal?: BridgeEvent[]`,
`lifecycleReplay?: BridgeEvent[]`, `lifecycleReplayIncomplete?: boolean`, and
`lastEventId?: number`. The optional lifecycle supplement contains up to 1024
metadata-only frames from the in-memory replay window when refreshing a
persisted page, and may overlap that page. An incomplete flag reports
unavailable, degraded, or truncated lifecycle coverage. Clients must apply
replayed lifecycle records idempotently without treating starts as proof of
currently running work; a false flag does not establish complete history. These fields are the daemon's bounded in-memory replay
window for a live session, not a full transcript API. The default window cap is
4 MiB per live session (`--compacted-replay-max-bytes`), and boot rejects
invalid caps; the hard ceiling is 256 MiB. `compactedReplay` is produced by
`TurnBoundaryCompactionEngine`: at turn boundaries it folds consecutive text /
thought blocks, collapses tool-call sequences to their final state, discards
transient signals, and produces O(turns) replay logs instead of O(tokens) logs
(typically a 25-30x reduction). When older replay entries have been dropped
from that byte window, `compactedReplay[0]` is a synthetic id-less
`history_truncated` marker with `{reason: 'replay_window_exceeded',
truncatedEvents, retainedEvents, maxBytes, truncatedTurns?,
fullTranscriptAvailable: boolean}`. `fullTranscriptAvailable` is a capability
flag: `true` means the client can page the full persisted transcript with
`GET /session/:id/transcript`, while `false` means only the bounded replay is
available. Clients should render it as status and apply the retained replay
normally; it must not trigger a resync loop.

### ACP Child Preheat

`bridge.preheat()` remains available to explicit embedders, but `qwen serve`
also attempts to preheat the trusted primary child after startup for
compatibility. A failed preheat is non-fatal and the next runtime command or
Session retries; trusted secondaries start on first use. The Workspace Runtime
owns the child while work is active. After all Session and management leases
drain, an omitted or zero `channelIdleTimeoutMs` reaps the child immediately;
plain preheat itself is preserved for first use and does not arm that reaper.
A positive configured delay or active keepalive keeps the child reusable for
the longer remaining window. The public Workspace Runtime `ensure`
command adds a renewable ten-minute workspace lease; each successful call
resets that window, including when the channel was already live.

## Configuration

- `BridgeOptions.maxSessions` (default 128) — cap.
- `BridgeOptions.sessionScope` (default `'single'`; optional `'thread'`).
- `BridgeOptions.initializeTimeoutMs` (default 10s) — each of the channel factory and `initialize` handshake receives this startup budget, with their pair capped at twice it. Failed startup may additionally await one such budget for teardown. Other ACP requests retain this value as their default timeout.
- `BridgeOptions.sessionRestoreTimeoutMs` (default 60s) — one budget for engine selection, channel readiness, remembered-language delivery, and ACP `loadSession` / `unstable_resumeSession`. The ACP request uses the remaining budget after preparation. Defaults to 60s; an explicitly configured initialize timeout can raise it, but never lower it. The deadline uses monotonic elapsed time, so system-clock corrections cannot extend or shorten it.
- `BridgeOptions.channelIdleTimeoutMs` (unset or `0` reaps after runtime work drains, except that plain preheat is preserved for first use; a positive value or active keepalive delays reaping, and the longer delay wins).
- Capability tags: `session_create`, `session_startup_config`, `session_id_override`, `session_scope_override`, `session_load`, `session_resume`, `unstable_session_resume` (deprecated alias), `session_list`, `session_info`, `session_close`, `session_metadata`, `session_set_model`, `client_identity`, `client_heartbeat`, `session_recap`, `session_recap_cached`, `session_mod_rows`, `session_generation`, `session_btw`, `session_btw_stream`, `session_context_usage`, `session_tasks`, `session_monitor_tool_correlation`, `session_stats`, `session_lsp`, `session_resources`, `session_status`, `non_blocking_prompt`, `caller_prompt_id`.

The default restore deadline is `max(initializeTimeoutMs, 60000)`. For a slow cold start, allow up to twice `--initialize-timeout-ms` for spawning and initializing the child, plus time for engine selection, remembered-language delivery, and the ACP restore request. If initialization fails, teardown can take one more initialize interval before the bridge reports the underlying error. With a 40-second initialize timeout, for example, startup can take 80 seconds and failure cleanup can bring the total to 120 seconds. Set `--session-restore-timeout-ms` above the budget for the path you want to observe. A shorter explicit deadline returns a restore timeout if it expires first.

### Stateless generation (`session_generation` capability tag)

`POST /session/:id/generate` accepts `{ "prompt": string }` and returns a
request-scoped SSE stream with `started`, optional `thinking`, `delta`, `done`,
or `error` events. The request reads no conversation history, records no turn,
and exposes no tools. The ACP child uses a valid configured fast model when
available and otherwise uses the session's main model.

## Caveats & Known Limits

- `connection.unstable_resumeSession` may still be unstable at the ACP layer, but the daemon advertises the committed v1 route contract with `session_resume`. `unstable_session_resume` is kept only as a deprecated compatibility alias.
- v1 has **no per-client eviction**; only per-session and per-subscriber termination. Revocation policy is F-series Wave 5 / PR 24.
- `client_evicted` is per-subscriber, not per-session. A client whose SSE subscriber was evicted can reconnect.
- Anonymous clients (no `X-Qwen-Client-Id`) cannot vote under `designated` or `consensus` policies.

## References

- `packages/acp-bridge/src/bridge.ts` (SessionEntry definition)
- `packages/acp-bridge/src/bridgeTypes.ts` (`HttpAcpBridge`, `BridgeSession`, `BridgeSessionState`)
- `packages/sdk-typescript/src/daemon/types.ts` (`DaemonSession`)
- `packages/sdk-typescript/src/daemon/DaemonSessionClient.ts`
- Wire reference: [`../qwen-serve-protocol.md`](../qwen-serve-protocol.md) (route catalogue).
