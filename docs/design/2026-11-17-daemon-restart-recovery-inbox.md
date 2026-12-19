# Daemon restart recovery inbox

[English](2026-11-17-daemon-restart-recovery-inbox.md) | [简体中文](2026-11-17-daemon-restart-recovery-inbox.zh-CN.md)

Status: the original read-only scan, query route, continuation route, daemon SDK
list/continue methods, Web Shell panel, and REST reference/protocol entries were
implemented and merged in
[`b22dccd36d`](https://github.com/QwenLM/qwen-code/commit/b22dccd36d523b8699f4418ddda0208bbcf1b900).
The follow-up supersession classifier, persistent dismissal route, dismiss SDK
method, and Web Shell Dismiss / Dismiss all controls are implemented in
[PR #20421](https://github.com/QwenLM/qwen-code/pull/20421), not in
`b22dccd36d`. Code references below use symbol names rather than line numbers.

## Merge and verification record

The pre-merge and integration verification included a full build and type
check, 103 focused recovery tests, 1,608 CLI server and telemetry tests, a real
daemon probe with a loopback fake model, and three Chromium DOM workflows
against a mock daemon. The [published verification
report](https://github.com/QwenLM/qwen-code/pull/17677#issuecomment-7030887477)
binds production head
[`988dbcd182`](https://github.com/QwenLM/qwen-code/commit/988dbcd182073b0659203edeaaaeddb173e63b9f).
These are evidence about the tested trees, not a claim that every main CI run
or platform profile is green.

The remaining scope and ownership decisions are tracked in
[#17939](https://github.com/QwenLM/qwen-code/issues/17939). The intermittent
macOS SIGKILL E2E failure is separately tracked in
[#17934](https://github.com/QwenLM/qwen-code/issues/17934). That failure remains
an independent investigation; the earlier passing tests do not establish that
it is fixed.

## Problem and scope

After a daemon restart, a conversation that was running is left with an
interrupted last turn. Web Shell can continue it, but only after the user opens
that conversation: the recovery summary is produced by the per-session context
that a cold load builds, and the banner that offers the action lives inside the
chat surface. With several workspaces and several interrupted sessions, the
user has to find each conversation in the sidebar and click Continue one by one.

This design adds a restart recovery inbox: a read-only scan that lists the
sessions whose last prompt was interrupted, and a batch continuation endpoint
that resumes a selected set without opening or switching any conversation. The
scan reuses the existing prompt terminal ledger. The continuation reuses the
existing recovery classifier and `continueSession` admission path. No new
recovery algorithm is introduced.

The scope is workspace sessions. Standalone conversations are out of scope for
this slice and are tracked in Open questions.

## Current state

- The recovery summary is built per session after a cold load. `Session`
  derives it from the last turn in
  `packages/cli/src/acp-integration/session/Session.ts`, and the ACP status
  type exposes only `kind`, `canContinue`, and an optional
  `cancellationConfirmationId` in `packages/acp-bridge/src/status.ts`.
- Web Shell shows the action only inside a loaded conversation.
  `SessionRecoveryBanner` reads `connection.context.recovery` and calls the
  session-bound `continueSession` action in
  `packages/web-shell/client/components/SessionRecoveryBanner.tsx`.
- The session list cannot answer which sessions were interrupted. Live state is
  an in-memory snapshot: the capability comment says so in
  `packages/sdk-typescript/src/daemon/capabilities.ts`, and
  `DaemonSessionLiveState` contains only live flags in
  `packages/sdk-typescript/src/daemon/types.ts`. After a restart the snapshot is
  empty.
- Continuation requires a live session entry. The HTTP route
  `POST /session/:id/continue` in `packages/cli/src/serve/routes/session.ts`
  reaches `continueSession`, which throws `SessionNotFoundError` when `byId` has
  no entry for the session in
  `packages/acp-bridge/src/session-control-plane.ts`. A cold load must run
  first.
- The existing Web Shell continuation design explicitly excludes automatic
  resume and new daemon routes
  (`docs/design/web-shell-interrupted-session-continue.md`).
- Core can already express a safe automatic continuation, but nothing enables
  it: `canAutoContinue` is set only from `allowAutoContinue`, and no caller
  passes `true` in `packages/core/src/core/session-recovery.ts`.
- The prompt terminal ledger already persists the evidence needed to find
  interrupted sessions. Each session has an append-only
  `<sessionId>.ledger.jsonl` next to its transcript
  (`packages/core/src/services/sessionService.ts`, `getPromptLedgerPath`).
  A prompt record has one of two shapes: in-flight
  (`{ v, promptId, state: 'in_flight', at, tailUuid? }`) or terminal
  (`{ v, promptId, terminal: 'completed' | 'cancelled' | 'error' |
'interrupted', code?, stopReason?, at }`). A third, non-prompt entry
  (`{ v, kind: 'recovery_dismissed', at }`) records an inbox dismissal; it
  carries no `promptId` and no `terminal`, so prompt-record readers filter it
  out. No shape carries prompt content
  (`packages/acp-bridge/src/prompt-ledger.ts`).
- A normal daemon shutdown flushes a terminal record with
  `code: 'daemon_shutdown'` for a pending prompt
  (`packages/acp-bridge/src/bridge-prompt-ledger.test.ts`). A crash leaves the
  `in_flight` record without a terminal; a cold load reconciles it through
  `reconcileDanglingPromptTerminals`
  (`packages/cli/src/serve/prompt-terminal-ledger.ts`).

## Goals

1. After a daemon restart, show which workspace sessions were interrupted
   without loading them or opening them.
2. Continue a selected set of sessions with one action and return a result for
   each session.
3. Leave the currently open conversation untouched.
4. Fail closed on missing or ambiguous evidence, and never continue degraded
   history.
5. Keep prompt content out of the recovery list.

## Non-goals

- No automatic continuation on startup. `allowAutoContinue` stays unused in
  this change.
- No new persistent recovery file. The scan reads the existing ledger.
- No change to the core recovery classifier or the synthetic tool-result
  repair.
- No tool replay. An `interrupted_turn` continuation keeps the existing
  behavior of closing dangling calls with synthetic error results.
- No change to daemon shutdown drain or to the single-session banner behavior.
- No standalone conversation coverage in this slice.

## Design

### Scan source

For each selected workspace runtime, list `<sessionId>.ledger.jsonl` sidecars
directly from the active chats directory (one directory read, no file-count cap,
no transcript reads), drop ledgers whose file modification time is older than
the requested window, and read the bounded 64 KiB tail of each in-window ledger.
Only for the surviving interrupted candidates does the route read bounded
transcript and creation metadata to verify active regular-file presence,
opening-record session identity, project membership, and source attribution.
The scan never replays transcripts or loads sessions. Machine-owned `agent` and
`agent-host` source types are omitted, matching the ordinary session catalog's
hidden-session rule. The ledger is small (roughly two records per prompt) and
is already written at admission and at shutdown, so historical sessions without
a recent ledger incur no transcript reads. The scan can only classify prompts
whose latest record is inside that bounded tail; an `in_flight` record older
than the tail is not recovered by this scan (fail closed).

When creation metadata has no source, the fallback also requires every
non-empty physical line in the bounded transcript tail to be fully recoverable
under the same `parseLineTolerantWithIntegrity` semantics as the canonical
reader. Complete `}{`-glued object records therefore remain recoverable. An
invalid or torn record, including one truncated before the `session_source`
subtype, is indeterminate metadata rather than evidence of an ordinary
source-less session.
The ordinary tail read stays at 64 KiB. Only when a clipped first fragment is
discarded and no complete record is found afterward does the fallback read one
additional prefix of at most 64 KiB to locate that record's boundary and verify
it with the same canonical reader. This keeps a complete large final record,
including one followed by a newline, recoverable without treating a trailing
newline as proof of completeness. If the record's start cannot be reached in
that bounded context, or there is no complete record after a clipped fragment
beyond that context, the metadata remains indeterminate. The fallback's tail
and boundary context is at most 128 KiB for this case.

Before emitting an item, the route checks the runtime's in-memory session
summary and omits a session whose prompt is active or queued. That check does
not load the session; it keeps a live turn from being mislabeled as a restart
interruption when Web Shell scans while work is running.

Reduce each ledger by `promptId` to that prompt's latest record in the bounded
tail. A session is interrupted when a prompt in the tail is still `in_flight`
and is neither superseded nor dismissed. Under single-session FIFO execution a
later prompt cannot complete while an earlier one is pending, so an `in_flight`
whose admission precedes a later prompt's `completed` terminal is a historical
orphan and no longer holds the session interrupted; a queued prompt behind a
completing predecessor, a queued cancellation, and a completion whose admission
fell outside the tail all keep their previous answer. A `recovery_dismissed`
watermark suppresses every `promptId` admitted before it, including terminals
appended later for those same ids by cold-load reconciliation, for as long as
the watermark itself remains inside that tail. Otherwise the newest undismissed
terminal in the tail decides:

- `in_flight`: `interruption: 'in_flight'`. This covers a crash and a queued
  prompt whose predecessor has already settled, but not a historical orphan
  superseded by a later completed prompt.
- Terminal `interrupted`: `interruption` is the record's `code` when present
  and shaped as a lowercase identifier of at most 64 characters
  (`daemon_shutdown`, `daemon_lost`, `channel_closed`, ...), otherwise
  `interrupted`.
- Terminal `error` with `code: 'daemon_shutdown'`, `'daemon_lost'`, or
  `'channel_closed'`: the daemon or its child ended before the prompt finished,
  so the session is listed with that code. Other `error` terminals,
  `completed`, and `cancelled` are not listed. A completed or cancelled turn is
  not waiting for recovery, and an unrelated errored turn already published its
  outcome.

An unreadable ledger is skipped (fail closed). A torn tail loses only the
partial line: earlier valid records still decide the result, so a crash that
left an `in_flight` record before the torn write is still listed. Skipped
sessions are never replaced with a guess. Skip the archive directory and drop
entries older than the requested window. Keep at most 200 visible entries per
workspace, newest first, and report `truncated: true` when more than 200
visible interrupted entries survive filtering. Ledger enumeration scans the
active chats directory without a file-count cap, so `truncated` reflects only
the 200-item visible-response cap.

The scan reports what the ledger proves: a prompt either never reached a
terminal, reached an `interrupted` one, or ended with a daemon-lifecycle error
such as `daemon_shutdown` or `channel_closed`. A record whose timestamp cannot
form an ISO value is treated as unreadable and omitted. It does not claim that
the session can be continued. The recovery kind and the `canContinue` decision
still come from the existing classifier after a load.

### Read-only batch route

Mirror the existing workspace-scoped batch shape used by
`POST /sessions/live-state` (`packages/cli/src/serve/routes/session.ts`):
1–100 workspace selectors (advertised via `limits.maxSessionLiveStateBatchWorkspaces`; older daemons cap at 20), per-member results, and the same
`workspace_not_found` / `untrusted_workspace` / `workspace_runtime_unavailable`
errors. The route is advertised by the `restart_recovery` capability tag, which
also covers the continuation route.

`POST /sessions/recovery`

```json
{
  "workspaces": ["qwen-code-x9", "/home/user/Work/other"],
  "sinceMs": 86400000
}
```

```json
{
  "workspaces": [
    {
      "workspace": "qwen-code-x9",
      "workspaceId": "…",
      "cwd": "/home/user/git/qwen-code-x9",
      "items": [
        {
          "sessionId": "…",
          "lastActivityAt": "2026-11-17T09:12:31.000Z",
          "interruption": "daemon_shutdown"
        }
      ],
      "truncated": false
    }
  ]
}
```

`sinceMs` is optional and defaults to 24 hours. The server clamps it to 30 days.
The response intentionally carries no prompt text, no tool name, and no
`canContinue`. Callers that already hold a session catalog can resolve a title
from it; this panel identifies a row by its workspace and shortened session id.

### Batch continuation route

`POST /sessions/recovery/continue`

```json
{
  "sessions": [{ "workspace": "qwen-code-x9", "sessionId": "…" }],
  "confirmToolTurn": false
}
```

The server processes the list serially, at most 10 sessions per request. For
each entry:

1. Re-read that session's ledger. If the classifier answers `settled`, return
   `not_continuable` with the `already_moved` code. That covers a session
   another client continued to a settled turn after the scan, a historical
   orphan superseded by a later completed prompt (which still has an
   `in_flight` record on disk), and a session dismissed through the dismiss
   route (which keeps its lifecycle terminal on disk). A new undismissed
   `in_flight` record means a turn is active; the `canContinue` check in
   step 5 rejects it. Undismissed `daemon_shutdown`, `daemon_lost`, and
   `channel_closed` terminals remain recoverable.
2. Resolve the runtime only from the requested workspace selector, applying
   workspace trust, runtime-generation, and archive-coordination guards; never
   resolve ownership from the session id or fall back to the primary runtime.
   Unlike `POST /session/:id/continue`, the batch does not divert standalone
   sessions through `standaloneSessionService`. Hold the same archive shared
   lock as that route so archive or delete cannot race the ledger re-read,
   restore, or dispatch. Standalone conversations are out of scope and fail
   at the cold load. Match persisted, live, and restored source metadata
   against the hidden `agent` / `agent-host` rule, so the continuation cannot
   bypass the catalog exclusion. Indeterminate creation metadata returns
   `metadata_unreadable` without restoring instead of being treated as an
   ordinary source-less session. Metadata source reads run only after ledger
   classification identifies recovery candidates, not for every settled or
   ledger-less session.
3. If the session is not live, run the same cold restore core that
   `POST /session/:id/load` uses. No second loading path is introduced. The
   restore's temporary client attachment is released when the continuation
   request returns, whether it is accepted or rejected. An accepted request
   admits the prompt first, so the pending prompt keeps the session open;
   releasing the attachment before dispatch would let the idle-close path tear
   down the just-loaded session.
4. Read the recovery summary through the same bridge status path the banner
   uses.
5. If `canContinue` is false, return `not_continuable` with `kind`. This
   includes `degraded_history` and a session with an active turn.
6. The source checks in step 2 are applied to the persisted creation metadata and the live or restored session summary. When the ledger is still interrupted, a direct request for an `agent` or `agent-host` session returns `not_continuable` with `code: 'hidden_session'`, so it cannot bypass the scan's exclusion. Missing and settled ledgers retain their earlier results.
7. If `cancellationConfirmationId` is present, return `confirmation_required`.
   A batch must never auto-confirm a turn that may have been cancelled on
   purpose; this batch cannot carry that confirmation, so the client directs
   the user to the conversation.
8. If `kind` is `interrupted_turn` and `confirmToolTurn` is not `true`, return
   `confirmation_required`. The caller can resubmit those sessions with
   `confirmToolTurn: true`.
9. Otherwise call the existing `continueSession` path with the authorized
   interruption kind and selected-generation assertion. After its asynchronous
   pre-check, the bridge admits only that actual classification, returning the
   new classification when another confirmation is required. It forwards the
   assertion through queued prompt admission to the ACP dispatch fence, so an
   old runtime cannot be admitted after replacement begins or is draining.
   The same fence re-reads the live source, refusing an agent takeover after
   the route's earlier inspection instead of continuing on a stale ordinary
   source snapshot. Scan-side source filtering happens before the visible
   200-item cap, with at most four inspections in flight and result order
   preserved. `truncated` is computed after that visible-source filtering.
   The batch requests an acknowledgement of the first ACP write, so a dispatch
   fence failure becomes a per-session error rather than a misleading acceptance.
   That wait ends when the write begins; it does not wait for the model turn to
   finish. Legacy continuations without that acknowledgement request keep their
   existing asynchronous acceptance behavior.

The result is per session:

```json
{
  "results": [
    {
      "sessionId": "…",
      "workspace": "qwen-code-x9",
      "status": "accepted",
      "kind": "interrupted_prompt"
    },
    {
      "sessionId": "…",
      "workspace": "qwen-code-x9",
      "status": "confirmation_required",
      "kind": "interrupted_turn"
    },
    {
      "sessionId": "…",
      "workspace": "qwen-code-x9",
      "status": "not_continuable",
      "kind": "degraded_history"
    },
    {
      "sessionId": "…",
      "workspace": "qwen-code-x9",
      "status": "error",
      "code": "continue_failed"
    }
  ]
}
```

`status` is one of `accepted`, `not_continuable`, `confirmation_required`,
`rejected`, or `error`. `not_continuable` carries `already_moved`,
`no_evidence`, `virtual_subagent`, or `hidden_session` (the source is
`agent` or `agent-host`); `invalid_session_id` means the id does not match the
persisted session-file shape; `metadata_unreadable` means creation metadata could not be read, so the source is indeterminate and the request is refused without loading; `confirmation_required` carries
`cancellation_confirmation` or `tool_turn`; `error` carries
`workspace_not_found`, `untrusted_workspace`, `workspace_runtime_unavailable`,
`session_not_found`, `daemon_draining`, `session_archiving`,
`session_id_conflict`, `session_workspace_conflict`,
`session_id_admission_unavailable`, `restore_in_progress`, or `continue_failed`.
Draining, archiving, and `restore_in_progress` are transient conflict codes rather
than a permanent continuation failure. `restore_in_progress` covers the fences
the restore core raises — an in-flight restore, or an abandoned registration
whose cleanup has not settled — and carries the same `reason` discriminator as
the single-session mappers, `retryable: true`, and `retryAfterSeconds`. The
single-session `409` sends that hint as a `Retry-After` header and also carries
`activeAction`/`requestedAction`; the batch member puts the hint inline because
one response covers many sessions. On this route `session_id_conflict` is always
a pending caller-supplied-id create, answered by the shared admission layer
before the restore core's fence, and it clears once the create finishes — retry
the member then. A live owner in another runtime is reported as
`session_workspace_conflict`, and a concurrent same-id restore is the
`restore_in_progress` fence above, not a conflict. `retryable` is set only on
`restore_in_progress`, so a client must not gate its retry loop on that field
alone.

A cold entry is loaded unpaged first, so an ordinary session seeds its whole
replay into the in-memory replay window that an unpaged attach and rewind both
read, rather than a 100-record page. The window stays byte-capped by
`--compacted-replay-max-bytes` and carries a `compactedReplay[0]`
`history_truncated` marker when the replay does not fit, so this is not a
completeness guarantee. Only a transcript the unpaged envelope refuses — the
all-replay ceiling, or the envelope's own byte/update budget reported as
`transcript_page_too_large` — retries once with a bounded recent page, which
seeds recent history plus a pagination anchor for clients attaching during the
continued turn.

One failure does not stop the remaining entries. No client remains attached
and no SSE subscription is created; the turn runs under normal prompt
admission and its events are available to any client that opens the session
later.

### Web Shell surface

- After daemon availability changes from unavailable to available, request the
  batch once for the trusted workspaces visible under the current workspace
  lock, using the same inventory scope as the sidebar.
- If items exist, show a banner above the session list: “N tasks were
  interrupted by the restart”. Opening it shows a panel.
- Each row shows the workspace label, a shortened session id, the last
  activity time, and an interruption badge. The current conversation is never
  switched.
- If a scan is truncated, retain a notice and an explicit rescan action after
  every visible row has been accepted. Do not automatically continue entries
  that were omitted by the scan limit.
- Availability, capability, workspace-scope, or client changes invalidate older
  continuation callbacks. They cannot restore or overwrite a disabled or
  newly reset panel.
- A row's Continue submits that session; Continue all submits the rows that do
  not need tool confirmation, in batches of 10. Rows that come back `accepted`
  leave the panel; rows that come back `confirmation_required` stay with a
  confirmation action; failures stay with a reason. A cancellation
  confirmation stays visible with a note to confirm it in the conversation,
  because the batch never auto-confirms one.
- The confirmation action resubmits only the tool-turn rows with
  `confirmToolTurn: true`, and explains that unfinished tool calls will be
  closed as failed before the model continues.

### Limits and safety

- At most 10 sessions per continuation batch and 20 workspaces per scan.
- Serial loads only. Loading a session consumes a per-workspace session slot
  (default 32) and memory; the cap keeps a restart from loading every old
  session at once.
- Only trusted workspaces are scanned; untrusted and unavailable members
  return the same errors as live state. A session with an active or queued
  prompt is omitted using the runtime's in-memory summary.
- The scan reads no prompt content and the response carries none.
- `degraded_history` is never continued.
- A cancellation confirmation is never auto-confirmed; it stays in the panel
  with a note to confirm it in the conversation.
- A duplicate batch request cannot enqueue twice: the bridge admission check
  rejects a continuation while the session has an active prompt, and the
  ledger re-read drops a session that already moved on.
- Continue all splits more than 10 eligible rows into sequential batches.

### SDK client

`DaemonClient.getRestartRecoveries` wraps `POST /sessions/recovery`,
`DaemonClient.continueRestartRecoveries` wraps
`POST /sessions/recovery/continue`, and
`DaemonClient.dismissRestartRecoveries` wraps
`POST /sessions/recovery/dismiss` (gated on the independent
`restart_recovery_dismiss` capability). All three use the native REST transport
and accept `{ signal, timeoutMs }`; an older daemon surfaces the route's HTTP
error instead of falling back to another endpoint.

### Historical orphan supersession and persistent dismissal

Follow-up hardening closes two failure modes observed on long-lived daemons
where rows could stay stuck in the inbox with no way to execute or cancel them:

1. **FIFO completion supersession in `readRestartRecoveryState`.** Under
   single-session FIFO prompt execution, a later prompt admitted after an
   earlier prompt cannot reach `terminal: 'completed'` while the earlier prompt
   is still pending. An earlier dangling `in_flight` whose admission precedes
   a later `completed` prompt (for example, a past crash whose cold-load
   reconciliation failed closed) is therefore ignored as a historical orphan
   instead of permanently marking the session `in_flight`. Queued prompts
   behind a completing predecessor (`[inFlight(p1), inFlight(p2),
terminal(p1, completed)]`), queued cancellations (`[inFlight(p1),
inFlight(p2), terminal(p2, cancelled)]`), and tail-truncated completions
   without a visible admission stay unaffected.
2. **Persistent dismissal via `POST /sessions/recovery/dismiss` and Web Shell
   Dismiss / Dismiss all.** Appending a non-terminal ledger watermark
   `{"v":1,"kind":"recovery_dismissed","at":<ms>}` to the existing regular
   `<sessionId>.ledger.jsonl` via no-follow append suppresses every `promptId`
   present before the watermark (including any terminal appended for those same
   prompt ids by later cold-load reconciliation, even when that prompt's
   admission has already aged out of the tail) without forging a prompt
   outcome, breaking `readPromptLedgerRecordsAsync`, creating a new sidecar
   file, or loading oversized transcripts (including transcripts above the 1 GiB
   index limit). Only brand-new prompt ids admitted after the watermark can
   re-surface the session in the inbox. The final live-session guard and the
   synchronous watermark append run in one event-loop turn, so a concurrently
   admitted prompt either trips the guard or writes its `in_flight` record
   after the watermark. **Suppression is bounded by the same
   64 KiB classification tail as the rest of the scan**, not absolute: the scan
   is deliberately single-read, so once continued use of the session pushes the
   watermark out of that window (roughly 260 further settled prompts for records
   with UUID prompt ids and `tailUuid`, about 330 without it — a few hundred
   depending on record size), a later cold-load reconciliation that appends a
   lifecycle terminal for an already-dismissed prompt id can list the session
   again.
   Widening the lookup would either add a second ledger open per interrupted
   scan — breaking the cache's pinned single-open budget — or require a terminal
   whose admission is visible, which breaks the pinned "newest terminal decides"
   contract for sessions whose in-flight record aged out. The bound is therefore
   specified rather than removed, and pinned by a scanner test.
   Web Shell gates per-row `Dismiss` and
   header `Dismiss all` on `restart_recovery_dismiss` so older daemons remain
   unchanged.

## Design decisions

- **Ledger, not transcript or catalog heuristics.** The ledger already
  distinguishes an interrupted prompt from a clean, cancelled, or unrelated
  errored one, and it is small. A transcript tail scan would duplicate the
  interruption classifier; a catalog heuristic could not see the prompt outcome
  at all.
- **Batch query mirrors live state.** Reusing the workspace-scoped batch shape
  keeps trust, ownership, and error semantics aligned with an existing route
  instead of inventing a global scan.
- **Batch continuation runs on the server.** The Web Shell `loadSession` and
  `resumeSession` actions switch the active conversation in
  `packages/web-shell/client/daemon/session/actions.ts`, so a client-side loop
  would yank the user between sessions. The server-side loop also gives other
  SDK clients the same capability.
- **Tool turns need an explicit batch confirmation.** The single-session
  banner does not ask today; the batch path is unattended and can resume
  several sessions at once, so it asks before closing dangling tool calls and
  letting the model retry them.
- **No automatic continuation.** The restart path is exactly where an
  unattended retry is most expensive and most likely to repeat a side effect.
  A future opt-in can build on `allowAutoContinue`; it is not part of this
  slice.

## Constraints and risks

- Continuing N sessions spends N turns of model tokens. The panel shows the
  count and requires a selection; there is no “continue everything on boot”.
- A long session keeps its context in memory after continuation until the
  existing idle reaper closes it. Operators can lower the batch cap if that
  matters on their host.
- The ledger is best-effort evidence. A missing, torn, or unreadable ledger
  fails closed: the session is not listed rather than guessed.
- A crash during a batch leaves earlier sessions continued and later ones not.
  The per-session result is the authority; a retry re-reads the ledger and
  skips sessions that already moved on.
- The list has no prompt text or title by design; the panel identifies rows by
  workspace and shortened session id. A caller that already holds a catalog can
  resolve a title from it.
- The default 24-hour window is a product choice, not a correctness rule. An
  older interrupted session remains continuable from its own chat surface.

## Files and boundaries

- `packages/cli/src/serve`: the ledger scanner and all three recovery routes in
  this change. Focused tests cover the scan, the query, the continuation route,
  and the dismissal route.
- `packages/acp-bridge`: internal continuation admission checks for the
  caller-authorized interruption classification and generation, plus forwarding
  of the existing dispatch fence. Existing callers that provide neither
  continue context flag retain their behavior; real bridge tests cover the
  deferred classification and queued dispatch boundary.
- `packages/sdk-typescript/src/daemon`: request/response types, client methods,
  exports, and tests.
- `packages/web-shell/client`: the recovery panel, availability gating, i18n,
  and tests.
- `docs/developers/daemon-rest-api-reference.md`,
  `docs/developers/qwen-serve-protocol.md`, the SDK client guide, and the
  capability parity/contract tests. OpenAPI covers only the core guide
  operations, so the recovery routes are not added there.
- No core changes and no new persistent file.

## Validation plan

1. Unit-test the scanner with: dangling `in_flight`; a queued prompt whose
   predecessor completed later; `interrupted` with `daemon_shutdown`;
   `interrupted` with `daemon_lost`; terminal `error` with `daemon_shutdown`
   and `channel_closed`; an unrelated terminal `error`; a live active prompt;
   last prompt `completed`; last prompt `cancelled`; multiple prompts where a
   newer prompt is interrupted while an older one is dangling; a superseded
   historical orphan `in_flight` followed by a completed prompt; a queued
   prompt interrupted behind a completed predecessor; a queued cancellation
   that does not supersede an earlier `in_flight`; a tail-truncated completion
   without a visible admission; missing ledger; torn tail; oversized ledger
   tail; a stale in-flight record beyond the tail; archived session; entry
   outside the window; and exactly the 200-item cap.
2. Unit-test dismissal classification beside the scanner cases: a watermark
   suppressing visible prompt ids including a late reconciled terminal; a
   second watermark suppressing a prompt admitted between the two; a terminal
   whose admission aged out of the tail staying suppressed while the watermark
   is in the tail; a newer interruption resurfacing the session; the
   documented 64 KiB tail bound once the watermark leaves the tail; an
   out-of-Date-range `completed` terminal not superseding an earlier orphan
   `in_flight`; and `lastActivityAt` tracking the newest undismissed record
   including a superseded orphan.
3. Route-test the scan batch: 1–20 selectors, an over-limit batch, unknown
   workspace, untrusted workspace, unavailable runtime, per-member failure,
   stable ordering, the clamp on `sinceMs`, archived exclusion, live-active
   exclusion, hidden `agent`/`agent-host` exclusion, and a transcript whose
   record id is not a persisted id.
4. Route-test the continuation batch: serial order, per-session results,
   `already_moved`, `degraded_history`, active turn, cancellation
   confirmation, `interrupted_turn` without and with `confirmToolTurn`, a
   changed tool-turn classification after pre-check, a generation closing
   before ACP dispatch, hidden `agent`/`agent-host` sessions, load failure,
   detach on non-accepted paths, and the 10-session cap.
5. Route-test the dismissal batch: statuses `dismissed`, `already_settled`
   (`already_moved`, `no_evidence`), `rejected` (`session_active`,
   `virtual_subagent`, `invalid_session_id`, `hidden_session`,
   `metadata_unreadable`), and `error` (`workspace_not_found`,
   `untrusted_workspace`, `workspace_runtime_unavailable`, `daemon_draining`,
   `session_archiving`, `dismiss_failed`); the full 10-member batch and
   11-member envelope rejection; duplicate members; queued-only active
   summaries; workspace ownership without primary fallback; a generation
   closing before or while waiting for the archive lock; an entry with no
   current runtime generation; watermark append inside the archive shared
   lock; the final liveness guard and watermark append running in one
   synchronous turn so a queued prompt admission lands after the watermark; a
   case-variant active/archived twin rejected without touching either ledger;
   symlink and non-regular ledger refusal; idempotent repeat dismissal;
   mid-request disconnect; warm cache immediate invalidation; and a newer
   interruption resurfacing the session.
6. End-to-end: start a real daemon, start a turn, kill the daemon process,
   restart it, query the recovery batch, continue one session, and assert a new
   turn appears in its transcript. Both the SIGKILL (`in_flight`) and SIGTERM
   (`daemon_shutdown`) cases are committed in
   `integration-tests/cli/qwen-serve-restart-recovery.test.ts`.
7. Web Shell test: banner appears only after availability returns, selection
   and confirmation paths work, successful rows leave the panel, failures stay
   with a reason, cancellation confirmations point to the conversation,
   unknown codes are localized, Continue all and Dismiss all chunk at ten,
   Dismiss and Dismiss all are gated on `restart_recovery_dismiss`, a rejected
   dismissal keeps a localized reason and offers a row-local Hide escape, and
   the active conversation does not change.
8. Run the package unit suites, build, typecheck, and the REST contract test.

## Acceptance criteria

1. After a restart, an interrupted workspace session appears in the recovery
   scan without being opened or loaded.
2. Continuing a selected set produces one new turn per accepted session and
   one result entry per requested session.
3. The currently open conversation is unchanged by a batch continuation.
4. `interrupted_turn` is not continued by a batch without
   `confirmToolTurn: true`.
5. `degraded_history`, archived sessions, clean sessions, cancelled sessions,
   and unreadable ledgers are never listed as continuable.
6. An untrusted workspace, an unknown workspace, an unknown session, and an
   over-limit batch are rejected with the documented error codes.
7. The existing single-session `POST /session/:id/continue` behavior is
   unchanged.
8. The response and the logs contain no prompt content.
9. A historical orphan `in_flight` superseded by a later completed prompt, a
   queued cancellation, and a tail-truncated completion follow the documented
   classification, and a dismissed session stays omitted on later scans until
   a newer prompt id is admitted and interrupted. Suppression is bounded by
   the same 64 KiB classification tail as the rest of the scan, not absolute:
   the scan is deliberately single-read, so once continued use of the session
   pushes the watermark out of that window, a later cold-load reconciliation
   that appends a lifecycle terminal for an already-dismissed prompt id can
   list the session again.
10. `POST /sessions/recovery/dismiss` returns the documented per-session
    statuses, persists the watermark without loading transcripts, forging
    terminals, or creating a ledger, and the Web Shell gates Dismiss / Dismiss
    all on `restart_recovery_dismiss`.

## Open questions

- Should standalone conversations use the same inbox? Their chats directory and
  ownership rules differ, so this needs a separate ownership decision.
- Should the scan key off “this daemon restart” instead of a time window? That
  would need a durable shutdown/start marker; the ledger alone cannot
  distinguish an old interruption from the latest one.
- Should the daemon return catalog titles with the list, or leave title
  resolution to the client? This design leaves it to the client to avoid a
  catalog read on the scan path.
- Should a batch continuation close the loaded sessions immediately after the
  turn settles, or leave them to the idle reaper? The first release leaves them
  to the reaper so a user can open the result without a cold load.
