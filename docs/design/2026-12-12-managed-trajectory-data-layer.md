# Managed Trajectory Data Layer (S2)

[中文版本](2026-12-12-managed-trajectory-data-layer.zh-CN.md)

Status: implemented (data layer only; UI wiring belongs to S3)
Base: `origin/main` `2b7e9e899d7`
Slice: S2 of the Managed/Daemon Web Shell panel unification initiative (S1–S8)

## Problem

The Daemon Web Shell has a Trajectory panel (`TrajectoryPanel`) fed by two
daemon-protocol paths: backward transcript paging (`getSessionTranscriptPage`)
and the live session event stream (`trajectory-live-store`). Managed Agent
sessions have neither wiring: their right panel is `ManagedToolResultPanel`,
and the neutral `ManagedAgentProvider` protocol was never checked for what
trajectory data it can actually serve.

S2's job is to verify the real producers end to end, close the data-layer gap
by reusing existing Managed protocols, and pin a narrow contract S3 can consume
to build a `TrajectoryPageLoader` and reuse the existing Trajectory UI. S2 does
not touch UI files (`App.tsx`, `ArtifactPanel.tsx`, `ManagedSessionsPage.tsx`,
`TrajectoryPanel.tsx` belong to S1/S3).

## Producer trace (verified at the base commit)

1. **Collection (qwen CLI inside the Hosted Harness,
   `packages/core/src/managed-runtime/`).** The CLI writes native journal
   records: per-model-attempt usage (`managed-hosted-model-usage-v2`, carries
   `turnId`, `model`, `statistics`, `context`), a session statistics snapshot
   (`managed-session-model-stats`: cumulative request/token/timing buckets plus
   a `recent` sample array capped at **20**, oldest shifted out —
   `managed-model-statistics.ts`), and tool measurements (`tool.measured`
   carriers reduced into the activity projection).
2. **Ingest projection (control plane,
   `HarnessEventProjector.java`).** Harness source events become public events.
   Tool events keep only an allowlist of scalars (`kind`, `toolCallId`,
   `callId`, `title`, `titleIsMachine`, `status`, `name`, `sourceSequence`,
   `itemId`) plus one bounded exception: `todoSnapshot` — model-authored free
   text copied only for a committed `todo_write` completion whose snapshot
   fits 16 KiB (`safeToolData`, pinned by
   `HarnessEventProjectorTest.forwardsOnlyBoundedCommittedTodoSnapshots`).
   **`_meta.timing` and `_meta.usage` telemetry frames are not
   retained**; `turn.completed` keeps only `stopReason`. The transcript
   therefore carries no per-request timing or per-round tokens.
3. **Durable bounded projections (persistence).**
   - `ManagedModelDiagnosticProjection`: only a `latest` DOMAIN record per
     session for context and statistics. Per-attempt usage resources exist in
     the journal (`model.attempt` `usageRef`) but **no WebShell read surface
     exposes them per attempt**.
   - `ManagedActivityDiagnosticProjection`: per-invocation tool facts
     (`hosted_tool_diagnostic`) with `functionCallId`, `executionCallId`,
     `requestedAt`, admission/execution/delivery states, and
     `measurements.executionDurationMs` (executor-measured, string-encoded
     int64, nullable). Coverage envelope: `availability`, `coverageReasons`,
     `coverageStartSequence`, `coveredThroughSequence`, `startedAt`.
     (`measurementStartSequence` exists only on the statistics response, not
     on the activity pages.)
4. **Read routes (all tenant+actor gated by `requireReadableSession`).**
   - `POST /api/agent/web-shell/v1/transcript/query` — backward page of
     materialized items + their turn events; **limit 1..100 items**, 8 MiB per
     page; returns `olderCursor`, `hasMore`, `coveredSequence`. Stale cursor →
     `400 invalid_message_cursor`; unprojected tail → `503
message_projection_pending`; projection generation moved under the
     cursor → `409 message_projection_changed`. Replay-floor expiry
     (`ReplayCursorExpired`) is never raised by this route.
   - `POST /api/agent/web-shell/v1/events/stream` — SSE after a sequence; a
     cursor below the replay floor raises `ReplayCursorExpired`
     (`ManagedAgentService.replayableEvents`, caught in the SSE loop), which
     surfaces as the resync-required frame.
   - `POST /api/agent/web-shell/v1/session-activity-stats/query` — the
     activity statistics aggregate (`ManagedDiagnosticActivityStats`:
     coverage envelope + `statistics`, the only response carrying
     `measurementStartSequence`); not the per-call page.
   - `POST /api/agent/web-shell/v1/session-activity/query` — the per-call
     page (`kind: 'tools' | 'files' | 'skills'`, limit ≤ 100, opaque cursor):
     newest-first invocation facts with `functionCallId`, `measurements`,
     `hasMore`/`nextCursor`, and the coverage envelope.
   - `POST /api/agent/web-shell/v1/session-stats/query` — the latest model
     statistics snapshot (`ManagedDiagnosticStats`).
5. **TS provider (`java-managed-agent-provider.ts`).** `getTranscript` projects
   items + tail events into `ManagedAgentSessionEvent[]` sorted by sequence
   (`olderCursor`, `lastEventId = coveredSequence`, `history: 'items'`);
   `subscribeEvents` yields projected SSE events and a synthetic `stream_gap`
   on resync; `diagnostics.getStatistics` / `diagnostics.listActivity` expose
   the two bounded projections. Session summaries carry
   `capabilities.diagnostics`.

## Boundaries (reported, not built)

These are collection/read-surface gaps, not adapter bugs. S3 must render them
as "not recorded", never as zero or fabricated rows.

- **Per-request timing and per-round tokens for arbitrary history are not
  exposed.** The producer emits them, but ingest drops the telemetry meta and
  the statistics projection retains only cumulative totals plus the latest ≤20
  samples (no `turnId` on samples). Full parity needs either ingest retention
  changes or a new journal read API over `model.attempt` usage resources — new
  infrastructure, out of S2 scope, reported to the coordinator.
- **No model-round granularity in live events.** Managed live events describe
  turns and tool calls, not individual model requests; the adapter therefore
  emits no `executionLifecycle` (request) frames. Consumers must not
  synthesize request rows by time-joining statistics `recent` samples onto
  transcript events: samples carry no turn identity, and such joins
  misattribute measurements across concurrent rounds (main/hook/compression
  and subagent requests interleave).
- **Tool duration is executor-measured only.** The wall-clock span between
  the recorded `tool_started`/`tool_completed` event timestamps is not a
  measurement — it includes admission and queueing wait — and must not be
  presented as execution duration. The history client and live settlement
  carry `measurements.executionDurationMs` from the activity projection
  instead; where no measurement exists the timing stays absent.
- **Tool execution start is not recorded.** `requestedAt` is admission time,
  not execution start; historical tool timing frames omit `startedAt`. Live
  ended frames combine the observed `tool_started` timestamp with the
  executor-measured duration only when both exist.
- **Subagent identity (S2 baseline — extended in [2026-12-22-managed-trajectory-subagent-hierarchy.md](./2026-12-22-managed-trajectory-subagent-hierarchy.md)).**
  Child sessions remain separate Managed sessions, and direct child runs
  (`child_agent` and `workflow`) linked via tool activity `taskId` are now
  projected at depth 1 underneath their spawning parent tool calls using
  existing authenticated read surfaces (`session-agent-trace/query`,
  `tasks.get`, and bounded child transcript/activity/statistics reads).

## Contract (what S3 consumes)

New module `packages/web-shell/client/components/managed/managed-trajectory.ts`
(S2-owned). Everything rides the provider's authenticated transport; no new
routes, no credentials, no cross-session reads.

### Capability gate

```ts
managedTrajectoryCapabilities(provider, session): {
  history: boolean;      // provider.getTranscript (always present)
  live: boolean;         // provider.subscribeEvents (always present)
  toolTiming: boolean;   // diagnostics.listActivity && capabilities.diagnostics
}
```

S3 gates the panel entry on these declarations instead of `managedMode`
checks. `history`/`live` alone are enough to show the trajectory; the timing
surface degrades per the coverage read below. Session-level usage is not part
of this contract: the usage panel reads the diagnostics projection itself.

### History paging

```ts
createManagedTrajectoryTranscriptClient(provider, request, options?): TrajectoryTranscriptClient
readManagedTrajectoryBootstrap(provider, sessionId, request, options?): Promise<{ page, lastEventId }>
```

`request` is the provider's `ManagedAgentRequestOptions` (clientId, optional
signal) — the same options the chat surface passes. The client implements the
**existing** narrow interface from `trajectory/transcriptPageLoader.ts`, so
S3's conversion is exactly `createTrajectoryPageLoader(client, sessionId,
scope)`; the bootstrap helper returns the latest page plus the coverage
sequence the live stream resumes after.

- `limit` is clamped to `MANAGED_TRAJECTORY_PAGE_LIMIT = 100` (server hard
  cap); S3 should pass `pageSize ≤ 100` to `useTrajectoryWindow`.
- Maps projected events to `DaemonEvent` `session_update` frames the existing
  SDK reducer already consumes: `accepted` → `user_message_chunk` per prompt
  text block; `assistant_delta` → `agent_message_chunk`; `assistant_thought` →
  `agent_thought_chunk`; `tool_requested` → `tool_call` (status `pending`);
  `tool_started` → `tool_call_update` (`in_progress`); `tool_completed` →
  `tool_call_update` (`completed`/`failed`/`cancelled`). A completed `user_shell`
  event/materialized item expands into the SDK's user-shell event sequence:
  `user_shell_command`, optional `shell_output` (`source: 'user-shell'`) when
  output is non-empty, and `user_shell_result` carrying `exitCode`, `timedOut`,
  `aborted`, `truncated`, and `error`; all three share `executionId` (from
  `executionId` or item `id`), `serverTimestamp = event.at`, and the item
  identity so the shared reducer produces one trajectory `other` row keyed by
  its `segmentId`. The recorded `truncated` flag is preserved on the block so
  the inspector keeps an "Output preview truncated" notice after expansion
  while copying the recorded text unchanged. `tool_result_updated`, lifecycle
  and context events produce no block frames (result text is S6's surface;
  turn boundaries derive from user rows).
- **Context compactions are recorded and projected.** When a compression
  operation settles as `compressed`, the server appends one idempotent
  `context.compacted` public event keyed by the compaction revision, carrying
  the recorded `contextCompression` metadata (`phase: 'done'` token counts,
  estimate flags, and optional warning) parsed from the single verified read of
  the persisted candidate or its manifest; candidates over the inline resource
  limit are reassembled from their ordered part resources first. Metadata is read best-effort before settlement and a
  valid payload rides the same store transaction that settles the operation
  and releases the next-turn barrier; that transaction locks the Session row
  before updating the operation, keeping the Session → operation order shared
  with extension-configuration idle checks. The message projection
  materializes it as a turn-less `context_compaction` item; the adapter emits
  an `agent_message_chunk` frame with the recorded `_meta.contextCompression`
  and a readable compression sentence. The shared trajectory analysis renders
  the Context `↓` point and the row keeps its recorded identity; malformed
  metadata without non-negative integer counts produces no marker rather than a
  fabricated one. Like a standalone shell row, a compaction row does not
  inherit the previous model request's collapse group. Live compaction events
  keep their sequence; the view coalesces overlapping waits onto the highest
  pending sequence and polls with a cancellable retry (200 ms apart) whose
  probe budget is shared across the whole wait. A probe read failure ends the
  wait and refreshes for the current sequence, while a failure for an older
  sequence after a newer one arrived continues probing the newer target. After
  15 probes without a refresh the view refreshes to show already-covered rows:
  when the target advanced since that round began it gives the newer sequence
  another round, and a sequence that stayed unchanged across the round stops
  after that refresh and is picked up by the next live event or manual
  refresh, so no timer runs indefinitely.
- **Standalone shell rows stay outside model requests.** A completed
  `user_shell` row runs while the Session is idle, so it carries no request
  index and does not inherit the previous model round's collapse group; a
  leading shell command before the first prompt is adopted by the first real
  turn instead of creating an extra partial turn before it, while a history
  containing only shell commands is not marked partial (no continued-turn
  label).
- **Attachment-only prompts still open their turn.** When any image/resource
  block is present, the server stores the raw normalized input as
  `attributes.inputAttachments` and the TS projector hands that array over
  verbatim as the prompt — an image-only or file-only prompt therefore carries
  no text block. For a prompt with no text block the adapter emits one label
  frame per recorded attachment (`[image]`; `[file: <name>]` decoded from the
  `managed-input:///` resource URI, or `[file]` when the name is absent or
  undecodable), each with its own positional segment. Labels name recorded
  attachments; they never invent prompt text. When a prompt mixes text and
  attachments, the text blocks stay authoritative and no labels are emitted.
- **Row identity**: text frames stamp `_meta['qwen.session.recordId']` from
  the materialized `itemId` and `_meta.qwenTranscript` with
  `sourceRecordIds = [itemId]`. The segment depends on the frame kind:
  assistant/thought deltas use `segmentId = contentPartId` (falling back to
  `itemId` — materialized history items carry no `contentPartId`), while
  prompt blocks of one accepted message use positional segments
  `${itemId}#${index}` (the projector never gives prompt blocks a
  `contentPartId`). The trajectory keys rows by
  `segmentId ?? sourceRecordIds[0] ?? block.id`, so prepending older pages
  keeps row keys — and selection/collapse state — stable. The reducer's merge
  predicate (`canMergeTextDelta`) normally requires the same segment, but
  deliberately skips the segment check when both sides are recorded user
  blocks (non-empty `sourceRecordIds` on both) and inserts a `\n` separator
  when the segments differ — that cross-segment merge is exactly what folds
  one accepted prompt's per-block segments into a single user row with newline
  separation. Tool rows are keyed by `toolCallId` and need no stamp.
- **Tool timing frames**: when `toolTiming` is available, walks
  `diagnostics.listActivity('tools')` newest-first within a bounded page budget
  (default 4 pages × 100) to cover the page's `toolCallId`s, joins on
  `functionCallId`, and emits `_meta.timing` frames
  (`kind: 'tool'`, `callId`, `durationMs`, `toolStatus`, `toolName`) only when
  `measurements.availability === 'available'` and `executionDurationMs` parses
  to a finite non-negative integer. The walk stops once every call has been
  _seen_ in the activity pages, measurable or not — a pending, denied or
  out-of-scope call cannot acquire a measurement on an older page, so it must
  not spend the remaining budget. Frames are inserted after the tool's last
  event in the page; `buildTrajectory` pairs them to tool rows by `callId`.
  `startedAt` is never derived. Activity read failures degrade to "no timing
  frames" — the transcript page itself stays complete and is never marked
  `partial` because of a diagnostics failure.
- **No request timing or usage frames** (boundary above).
- Error mapping reuses the window hook's existing failure semantics:
  `invalid_message_cursor` and `message_projection_changed` (the projection
  version moved under the cursor) are rethrown with
  `body.code = 'invalid_transcript_cursor'` (→ `expired`, return to latest);
  `cursor_expired` is mapped the same way defensively, although the transcript
  route itself never raises it (replay-floor expiry belongs to
  `/events/stream`). `message_projection_pending` is rethrown with
  `body.code = 'transcript_projection_pending'` (→ `unreadable`, retryable —
  the hook's generic arm; the hook does not key on this distinct code today,
  which is carried for consumers that do). Other errors propagate unchanged.

### Live events

```ts
managedTrajectoryLiveFrames(event): DaemonEvent[]          // pure mapper
createManagedTrajectoryLiveFeed(provider, sessionId, opts) // AsyncIterable<DaemonEvent>
```

- `tool_started` → `_meta.toolLifecycle` started frame
  (`executionId = callId`, `startedAt = event.at` — the server-recorded start).
- `user_shell` emits no live lifecycle frame; the feed asks for a window
  refresh through `onTurnSettled({ resetLiveOverlays: false })` so the
  completed command loads from the transcript item page without disturbing
  running tool overlays.
- `context_compacted` likewise asks for a window refresh through
  `onTurnSettled({ resetLiveOverlays: false })` so its materialized item and
  compression marker load from the transcript item page.
- Turn settlement (`completed`/`failed`/`cancelled`) triggers **one** bounded
  activity read; for each pending call with an observed start and an available
  measurement it emits an ended frame (`executionStatus`/`outcome` from the
  recorded execution state, `endedAt` from the settlement event,
  `executionDurationMs` from the measurement). Frames that would violate
  `endedAt ≥ startedAt` are dropped, never adjusted. Without a measurement the
  overlay settles through the window refresh S3 triggers on `onTurnSettled`.
  A failed settlement read degrades the same way: no ended frames, the feed
  stays alive, and `onTurnSettled` still fires. Observed starts are consumed
  when a turn settles regardless of the read outcome — a call completed in
  this feed is not completed again by a well-formed stream, and retaining
  starts across failed reads would leak one entry per call.
- The feed links the caller's `request.signal`: aborting it aborts the SSE
  subscription and ends the feed; an already-aborted signal refuses the
  subscription. Concurrent `next()` calls are legal (a FIFO waiter queue keeps every caller
  reachable).
- `stream_gap` → `state_resync_required` (the live store invalidates; S3
  reloads the transcript and resumes after `coveredSequence`). The provider
  also projects `stream.reconciled` (Harness recovery retracted earlier
  deltas) onto `stream_gap`, so reconciliation forces the same reload rather
  than keeping retracted text.
- Stream establishment yields one synthetic `replay_complete` transport signal
  so the store transitions to `live` under S3's epoch. It carries no data.
- S3 drives `trajectoryLiveStore.begin` with the latest transcript page from
  the same client (`lastEventId = coveredSequence`) and `ingest`s feed frames
  with its own epoch; sequence dedupe is the store's existing `event.id` gate.
- No request lifecycle frames (boundary above).
