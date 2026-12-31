# Managed Agent: Cross-Workspace Task Delegation and Follow-Ups

[English](2026-12-29-managed-cross-workspace-delegation.md) | [简体中文](2026-12-29-managed-cross-workspace-delegation.zh-CN.md)

Status: Slice 1 implemented, off by default; Slice 2 proposed (Date: 2026-12-29). Issue: [#22906](https://github.com/QwenLM/qwen-code/issues/22906).
Baseline of the problem statement: `main` at `5cfafb5fa2e5`.

This document specifies Slice 1, delegation into a new Session, in full. It
describes Slice 2, follow-ups to an existing Session, only as a direction.
Throughout, **A** is the Workspace and Session that delegate, and **B** is the
destination.

## Problem and Current State

In a Managed Agent deployment each registered Workspace has its own directory,
instructions, Skills, extension packages, tools, Runtime and access policy. A
Session in A cannot hand work to B today, for four reasons:

1. **No tool names a destination.** The Hosted `agent` tool
   (`packages/serve/src/hosted-workspace-tool-turn.ts`) takes no Workspace or
   Session. The daemon's `create_sub_session` tool exists only under
   `qwen serve`.
2. **A child Session copies its parent's Workspace.**
   `ChildSessionAdmissions.insertChildSession` inserts the child with
   `SELECT ... FROM ma_session` on the parent row, so the child gets A's
   binding, tool profile and approval mode. It never runs the standard creation
   path that resolves B's configuration.
3. **`parent_session_id` cannot cross Workspaces.**
   `WorkspaceAttachmentAuthorizer.inheritedExecutionActor` refuses a Session
   whose Workspace differs from its parent's.
4. **The child lifecycle destroys the target.** `ChildResultRelay` closes a
   child once its result is accepted, and both a Task cancel and a parent close
   cancel the child's latest Turn and close the child. B has to outlive the
   delegation.

The [child-agent design](2026-10-04-managed-child-agents.md) left cross-Workspace
children to a later slice. The daemon behavior to match is described in
[cross-workspace sub-sessions](2026-11-16-cross-workspace-sub-sessions.md).

## Goals and Scope

### Goals of Slice 1

- A Session in A delegates a prompt to B by Workspace ID. The work runs in a new
  Session in B with B's Runtime, directory, instructions, Skills and tools. A's
  binding does not change.
- `first-turn` (the default) waits and returns the result of the Turn it
  started. `sent` returns at once, and the result reaches A later as a
  notification that wakes it.
- The tool result and the Task view show the Task ID, the target Workspace ID,
  the target Session ID and the target Turn ID.
- Access and approval compatibility are checked on every dispatch. A refusal
  never falls back to A and never reveals a Workspace the caller cannot see.
- Cancelling a delegation stops only the Turn it started. Retries, crashes and
  reconnects never start a second Turn or deliver a result twice.
- The `agent` tool keeps its current behavior.

### Non-Goals

- Model-driven follow-ups to an existing Session (Slice 2). A person with access
  to B can open the new Session and continue it from Slice 1 on.
- Delegating from a Session that was itself created by a delegation.
- Personal (`owner_only`) Sessions as the source.
- Delegating from a Turn that a loop, a monitor or another wake started. The wake
  caused by a delegation's own result is the only exception.
- Worktree or snapshot isolation across Workspaces, `@agent` binding (#17419),
  and linked daemons (#20137, #21471).
- Showing B's pending Actions in A's Action list.

### Coverage of the Issue

| Acceptance criterion of #22906                             | Slice                                                       |
| ---------------------------------------------------------- | ----------------------------------------------------------- |
| 1. Run under B's configuration, A unchanged                | 1                                                           |
| 2. Both completion modes, and correlation IDs              | 1                                                           |
| 3. Follow up by Session ID with context                    | 2                                                           |
| 4. Access and approval checks, no fallback, Actions stay   | 1 for creation, 2 for follow-ups                            |
| 5. Cancel leaves B's other work intact, no duplicate Turns | 1 for creation, 2 for follow-ups; fault gates in 3 for both |

The issue can be closed only after Slice 2.

## Key Design Decisions

1. **B is an ordinary Session.** The standard Workspace creation path creates it,
   without `parent_session_id`. It is never closed by the delegation, it appears
   in B's Session list, and anyone with access to B can continue it. Because it
   is not a child, none of the child rules in the previous section apply to it.
2. **One delegation is one Turn.** A's record names exactly one target Turn. The
   relay watches, cancels and reads only that Turn.
3. **Dispatch is synchronous and idempotent.** The Harness calls one internal
   endpoint that checks access and creates B in one step. A learns the target IDs
   or the refusal right away, in both completion modes. There is no preflight
   call and no queue.
4. **One ledger row decides each delegation.** The row commits in the same
   transaction as B's Session and Turn. A refusal or an early cancel writes the
   same row, under the same unique key, without a target. Whichever commits
   first wins, so A can never report a delegation as cancelled while it runs in B.
5. **No database migration.** The ledger row is a `ma_operation` row of the
   existing kind `CHILD_SESSION_START`, and `ma_session_record.task_kind` has no
   closed check. Everything else is a new value in existing columns.
6. **Both people behind the call need access to B.** These are the owner of A's
   Session and whoever submitted the current Turn (§4.5).
7. **B's Session carries the narrowed approval mode.** It is set at creation, so
   every later Turn, wake and child agent of B follows it without a special case.
8. **A separate relay.** `ChildResultRelay` is built around closing the child,
   worktree merges, Session messages and lineage lookups, and none of these apply
   here. The new relay needs four steps and shares the store helpers that read a
   Turn's result text and commit operations into A.

## Detailed Design

### 4.1 Tool and Approval in A

The new Hosted tool is `create_sub_session`, named after its daemon counterpart:

| Parameter    | Rule                                                                                                   |
| ------------ | ------------------------------------------------------------------------------------------------------ |
| `workspace`  | Required. The destination Workspace ID. Naming A's own Workspace is refused with a pointer to `agent`. |
| `prompt`     | Required. The first prompt of the new Session.                                                         |
| `completion` | `first-turn` (default) or `sent`.                                                                      |
| `name`       | Optional title of the new Session.                                                                     |

The control plane decides whether a Session gets the tool and sends the answer
with the Session create and load requests. All of these must hold, and dispatch
checks them again:

- the setting `qwen.managed-agent.harness.cross-workspace-delegation-enabled` is
  on (default `false`), and the Harness advertises `cross-workspace-delegation/1`;
- the Session is `ACTIVE`, bound to a Workspace, on a public Shell profile, and
  not `owner_only`;
- the Session has no parent Session and was not created by a delegation.

The call goes through A's ordinary permission flow. It asks once per call in
`default` and `auto-edit`, uses the classifier in `auto`, and runs without asking
in `yolo`. Deny and ask rules apply, and Plan mode refuses it. The approval prompt
shows the destination and the prompt text. It also says that the result will be
readable by everyone who can read A's Session, and that access to the destination
is checked only after approval.

Delegations count toward the existing child launch limits of a Session: 4 active,
64 over its lifetime, a 32 KiB launch envelope and a 64 KiB result.

### 4.2 Record Contract

`managed-child_run` schema version 1 gets a fourth body, `kind:
"session_delegation"`, next to `shell`, `child_agent` and `workflow`. Its keys are
closed, and nullable keys hold `null`:

| Key                  | Rule                                                               | Changes                  |
| -------------------- | ------------------------------------------------------------------ | ------------------------ |
| `kind`               | `"session_delegation"`                                             | Never                    |
| `childRunId`         | Record ID, derived from the prompt and call IDs; at most 128 chars | Never                    |
| `ownerScopeId`       | A's Session ID                                                     | Never                    |
| `completion`         | `"tool"` (`first-turn`) or `"sent"`                                | Never                    |
| `targetWorkspaceId`  | B's Workspace ID                                                   | Never                    |
| `inputRef`           | The launch envelope, held by A                                     | Never                    |
| `targetSessionId`    | `null` until B exists                                              | Set once                 |
| `targetTurnId`       | `null` until B exists; needs `targetSessionId`                     | Set once                 |
| `resultVersion`      | `1`                                                                | Never                    |
| `resultRef`          | A's copy of the result                                             | Set when the run settles |
| `terminalReceiptRef` | A's copy of the terminal receipt                                   | Set when the run settles |
| `stopReason`         | A closed reason, see below                                         | Set at the terminal step |
| `stopRequested`      | `false` at the start                                               | `false` to `true` only   |
| `run`                | The shared run block; `delivery.target` is `"session"`             | Forward steps only       |

`run.runtime` and `run.definition` stay `null`, because A holds neither for this
work. The launch envelope is `{ schemaVersion, sourcePromptId, targetWorkspaceId,
name, prompt }`. The names `childRunId` and `ownerScopeId` are the ones the
acceptance record already checks.

| Event                                               | `run.state` | `run.execution`      | `stopReason`                    |
| --------------------------------------------------- | ----------- | -------------------- | ------------------------------- |
| A commits the intent                                | `admitted`  | `intent`             |                                 |
| Dispatch starts                                     | `admitted`  | `dispatch_started`   |                                 |
| B exists                                            | `running`   | `running_attached`   |                                 |
| Result copied                                       | `settled`   | `settled`            | `completed`                     |
| Refused                                             | `failed`    | `not_started_proven` | `target_refused`                |
| Target Turn did not finish, or access to B was lost | `failed`    | `settled`            | `target_failed`                 |
| Result over the limit                               | `failed`    | `settled`            | `quota_exceeded` (`byte_limit`) |
| Cancelled before B existed                          | `cancelled` | `not_started_proven` | `stop_requested`                |
| Cancelled while B ran                               | `cancelled` | `settled`            | `stop_requested`                |

`managed-child_acceptance` keeps its schema. Its check of the referenced run
accepts the new kind in both languages.

`isChildSessionRun` answers `false` for the new kind, so no child rule applies by
default. The new kind has to be added explicitly in these places:

| Where                                                                                               | Why                                      |
| --------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `parseChildRun` and the Java `ManagedExtensionRecords`, plus the shared fixtures                    | Validate the body                        |
| `MANAGED_SESSION_ENABLED_CHILD_RUN_KINDS`                                                           | Allow A's writer to commit it            |
| `CHILD_NOTIFICATION_SOURCES` and `JdbcWakeRecoveryStore.SOURCES`                                    | Deliver the notification and wake A      |
| `MANAGED_TASK_KINDS`, and `TASK_KINDS` and `CANCELLABLE_TASK_KINDS` in `ManagedExtensionProjection` | Project the Task and let it be cancelled |
| `TaskKind` in the OpenAPI document, and the two Web Shell kind lists                                | Show the Task                            |

### 4.3 Dispatch

The endpoint is
`POST /internal/managed-session-store/v1/sessions/{sessionId}/delegations:dispatch`.
It is authenticated by the writer token, like `automations:create`, so a Harness
that lost A's Session cannot call it. The body carries the writer identity and
`childRunId`. The service reads the destination, the prompt and the source prompt
from A's committed record, not from the request.

1. After A's approval, the Harness commits the intent and then
   `dispatch_started`.
2. It calls the endpoint.
3. The service looks up the ledger row. If one exists, it answers from the row and
   does nothing else.
4. It checks the conditions of §4.1, that no stop was requested, who is acting
   (§4.5) and the approval mode (§4.6).
5. It calls the standard Workspace creation with the acting person as creator, the
   built-in `qwen-code` Agent (a Workspace has no Agent of its own), the
   destination Workspace at its root, `name`, `prompt`, the effective approval
   mode, and an idempotency key derived from A's Session ID and `childRunId`. B's
   default Skill pins, platform packages, model and instructions are resolved as
   for any new Session.
6. The creation transaction also checks the second person's access and inserts the
   ledger row. Both happen after the transaction's first Workspace lock, which
   keeps the InnoDB read-view rule that `insertWorkspaceSessionCommand` documents.
7. The endpoint returns the target Session ID and Turn ID. The Harness commits
   them to A's record. `sent` returns to the model with the Task ID and the target
   IDs, and `first-turn` starts to wait.

Nothing else moves from A to B. In particular A's Agent definition, model,
permission rules, Session Skills and
[Shell environment variables](https://github.com/QwenLM/qwen-code/pull/22813) stay
in A.

**Refusals.** Missing access, an incompatible approval mode, a tenant throttle
(`429`) and any other permanent refusal of the creation path end the delegation
with `target_refused`, and the model sees it in the tool result. Nothing is
queued. The model can call the tool again, which is a new delegation.

**Unknown outcomes.** On a timeout or a transient error the Harness repeats the
same call. If that does not settle it, the record stays at `dispatch_started` and
the relay finishes the job (§4.7). `sent` then returns the Task ID and says that
the target IDs will appear on the Task.

### 4.4 The Ledger Row

| Column                       | Value                                                                                   |
| ---------------------------- | --------------------------------------------------------------------------------------- |
| `operation_ref` (unique)     | Derived from the tenant, A's Session ID and `childRunId`                                |
| `operation_kind`             | `CHILD_SESSION_START`                                                                   |
| `session_id`, `operation_id` | A's Session ID, `childRunId`                                                            |
| `target_kind`, `target_id`   | `DELEGATED_SESSION` and B's Session ID; without a target, `DELEGATION` and `childRunId` |
| `actor_id`                   | The acting person                                                                       |
| `state`                      | `watching`, `delivering`, then `done`, `orphaned` or `unknown`                          |
| `completed_at`               | Set together with a terminal state                                                      |
| `result_json`                | The target Turn ID                                                                      |
| `failure_code`               | The refusal, or the early cancel                                                        |

Two rules hold for every writer:

- **B and its row commit together.** The row is the last insert of the creation
  transaction. If the key is taken, the whole transaction rolls back and B never
  existed.
- **No one records "never started" in A before a row without a target exists.**
  A refusal, an early cancel and a give-up each insert that row first, directly in
  state `done`. If the key is taken, the caller follows the row that is there: a
  target means B exists and is watched or cancelled, and no target means the
  delegation has already ended.

This replaces the row lock on A's record that child creation uses for the same
purpose. No transaction locks rows of two Sessions, and the row without a target
is written by a transaction that touches nothing else, so A to B and B to A
cannot deadlock on each other.

The creation service reads every duplicate key as a replay of its own receipt
today. It has to report a taken ledger key as its own outcome. After that
outcome, or an idempotency conflict from a concurrent call, the service reads the
ledger again and answers from it.

The terminal states and `completed_at` follow what the existing readers of this
kind expect: Session resource collection, external Workspace retirement and
Session worktree removal all hold off while A has an open row. New Turns of A are
not blocked, because `hasOpenExecutionOperation` checks other kinds only.
`ChildResultRelay` joins only `child_agent` and `workflow` records and never sees
the new rows.

A Session was created by a delegation when a row with its ID as `target_id` and
`target_kind = 'DELEGATED_SESSION'` exists. `idx_ma_operation_target` serves this
lookup.

### 4.5 Who Is Acting

A Workspace operator can submit Turns to a shared Session that someone else owns.
Checking only the owner would let an operator of A reach B through the owner's
access. Checking only the submitter would put B's results into the Session of an
owner who has no access to B. So both need `OPERATOR` or `OWNER` on B.

| Current Turn of A                       | People checked in addition to the Session owner           |
| --------------------------------------- | --------------------------------------------------------- |
| First Turn of the Session               | The Session creator                                       |
| Later Turn                              | The actor on the Turn's command receipt                   |
| Either, with messages injected mid-Turn | Also the author of each injected message                  |
| Woken by the result of a delegation     | The acting person of that delegation, from its ledger row |
| Woken by anything else                  | None can be named, so the call is refused                 |

The service derives these people from A's committed records. An unknown person is a
refusal. The **acting person** is the submitter of the Turn, and becomes the
creator of B's Session, exactly as if they had created it by hand.

One refusal, `delegation_target_unavailable`, covers a destination that does not
exist, belongs to another tenant, is not active, or is closed to either person.
Its text does not say which, and it does not list the Workspaces the caller could
use, as the daemon does: the names would be visible to everyone who can read A.
The model gets the Workspace ID from the person or from A's instructions. Other
refusals, such as an incompatible approval mode, are reported only after both
people passed the access check.

`owner_only` Sessions are excluded because their context must stay with the same
owner's private Sessions (`ManagedSessionMessageRoutes.requirePrivateRoute`), and
B is an ordinary Session.

### 4.6 Approval Mode in B

The caller mode is A's effective mode at dispatch. The target mode is the one a new
Session in B would start with. The result uses the matrix of the daemon's
`delegatedApprovalMode`:

| A \ B           | `default` | `auto-edit` | `auto`  | `yolo`      |
| --------------- | --------- | ----------- | ------- | ----------- |
| **`default`**   | `default` | `default`   | refused | `default`   |
| **`auto-edit`** | `default` | `auto-edit` | refused | `auto-edit` |
| **`auto`**      | `default` | refused     | `auto`  | `auto`      |
| **`yolo`**      | `default` | `auto-edit` | `auto`  | `yolo`      |

Plan mode differs from the daemon: the daemon's function can return Plan, while
here a delegation from Plan mode is refused, and a new Session never starts in it.

The result is passed as the requested approval mode of the creation, which already
checks it against the modes B's profile offers and stores it as the new Session's
initial mode. A person with access to B can change the mode later, as for any
Session there.

### 4.7 Relay and Result Delivery

`SessionDelegationRelay` scans A's `session_delegation` records together with their
ledger rows. It claims existing rows with the claim columns the child relay uses:

| A's record                                               | Ledger row     | Action                                                                  |
| -------------------------------------------------------- | -------------- | ----------------------------------------------------------------------- |
| Not dispatched, over 60 s old                            | None           | Run the dispatch of §4.3 again.                                         |
| Not dispatched, over 10 min old, or a stop was requested | None           | Insert a row without a target.                                          |
| Not terminal                                             | Without target | Settle A's record as refused or cancelled.                              |
| `dispatch_started`                                       | `watching`     | Commit the target IDs to A.                                             |
| `running`                                                | `watching`     | Read the target Turn. If a stop was requested, cancel that Turn (§4.8). |
| Result committed                                         | `delivering`   | Commit the acceptance, then mark the row `done`.                        |

No claim is needed before a row exists, because the unique key makes a repeated
dispatch harmless. The two durations are proposed constants.

When the target Turn completes, the relay checks access once more. The owner of A's
Session and the acting person must both still be able to read B. `READER` is enough
here, because such a person can open the result in B. If either cannot, no text from
B reaches A, and the delegation ends as `target_failed` with a message that says only
that the result is not available.

This check runs right before the copy and is not part of the transaction that
commits the acceptance. If access is withdrawn between the two, the result still
arrives, as it would have a moment earlier. A retried copy checks again. Once
the copy is in A, only the acceptance is retried, without another check.

Otherwise the relay copies the Turn's newest assistant message and a receipt into
A. For `sent`, one journal transaction commits the acceptance and the notification
input that wakes A. For `first-turn`, the waiting tool call reads the accepted
result, and nothing wakes A. The acceptance record exists once per delegation, so
a repeated delivery changes nothing. A result that finds A closing or closed is
marked `orphaned`.

A completed Turn without text is delivered as a fixed sentence that says so. A
failed Turn, a Turn cancelled by someone in B, and a deleted Session all end the
delegation as `target_failed`. A Turn in `RECOVERY_BLOCKED` has not ended, so the
relay keeps watching it.

The `first-turn` wait uses the same child-wait counter as the `agent` tool, so a
waiting Turn takes no Turn slot
([turn slots](2026-12-06-managed-harness-turn-slots.md), §4.5). That argument
assumed chains of one level. Here A can wait for B while B waits for its own child
agent, which is still finite, because a delegated Session cannot delegate. The wait
survives a Harness restart in the same way as the wait for a foreground child, and
A's Turn deadline bounds it.

An External Workspace has one holder at a time, and a Session keeps its mount while
it waits. Two Sessions that wait for work in each other's External Workspaces would
therefore never finish. On such a Workspace, a `first-turn` call is refused while A
holds the mount or the same tool round needs it, and the answer advises `sent`.
Every call of that round other than an agent, a workflow or another delegation
counts as needing the mount, as it does for a waiting agent or workflow. This
also refuses a round that could have waited, for example one with a message.

### 4.8 Cancel and Close

| Trigger                                          | Effect                                                                                    |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| Task cancel on A                                 | Records the stop request in A. The relay cancels the target Turn.                         |
| A's Turn is cancelled during a `first-turn` wait | Same as a Task cancel.                                                                    |
| A's Turn is cancelled after `sent` returned      | None. The delegation continues. This differs from background child agents, which stop.    |
| A's Session closes                               | Same as a Task cancel for each open delegation. A closes once their records are terminal. |

If B does not exist yet, the stop inserts the row without a target, and no Turn
ever starts. If B exists, only the recorded target Turn is cancelled, with the
ordinary Turn cancel. If that Turn has already ended, nothing in B changes and its
real outcome stands. No path closes B's Session or touches another of its Turns or
queued messages.

The close cascade today looks only for `child_agent` and `workflow` records, so it
needs its own branch for delegations.

### 4.9 Task View

- `PublicTask` gets `target_workspace_id`, `target_session_id` and
  `target_turn_id`, and `WebShellTask` gets the same fields in camel case. They
  are present only for this kind. `child_session_id` stays absent, because its
  contract promises a Session that every reader of the task can also read. Opening
  the target requires access to B.
- The `waiting` state is computed when the Task is read: if the target Turn has an
  open Action, a running Task is shown as `waiting`. A's journal is not written, so
  no `state_changed` event is sent for it. Reading the open Action itself, rather
  than the Turn's parked mark, also covers deployments that do not park.
- The Action stays on B's Session. Only people with access to B see and answer it.
- The Web Shell shows the new kind and links to the target Session.

## Alternatives Considered

| Alternative                                        | Why not                                                                                                                 |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Extend the `agent` tool and `child_agent`          | Every child rule (copy the binding, close after the result, one Turn) would need an exception.                          |
| A new ledger table with a queue per target Session | A new Session is never busy, so Slice 1 has nothing to queue. An unmarked migration would also block a server rollback. |
| Let the relay create B in the background           | `sent` could not return the target IDs, and refusals would arrive as a later notification.                              |
| A preflight call before the approval               | It adds a second place for the same checks, whose answer can be out of date at dispatch.                                |
| Delegation depth as a column on `ma_turn`          | Wake Turns have no `ma_turn` row. Whether a delegation created the Session is enough and is already recorded.           |
| Lock the approval mode of a single Turn            | Needed only when a delegation runs in a Session that has its own mode, which Slice 1 never does.                        |
| Write B's waiting state into A's journal           | It would load A's Session on a Harness only to change a label.                                                          |

## Constraints and Risks

- **An approval can be followed by a refusal.** Access is checked after A's
  approval, so a person may approve a call that is then refused.
- **The tool call takes as long as creating a Session in B**, including package
  resolution.
- **Results cross an access boundary.** Everyone who can read A's Session can read
  the result, and everyone who can read B's can read the prompt. The approval
  prompt says so for the result.
- **Sessions accumulate in B.** Nothing closes them. The launch limits of §4.1
  bound how many one Session can create.
- **Upgrade order.** All Java servers and Harnesses must run the new version before
  the setting is turned on. Turning it off stops new delegations, and open ones
  still finish. An older Harness cannot parse the new record kind, so it cannot
  open a Session that holds one. Rolling the Harness back therefore strands those
  Sessions until it is upgraded again.
- **One more scan.** The relay adds one indexed query per scan interval and server
  replica, like the child relay's.
- **Automation is limited.** A Turn started by a wake, such as a loop or a monitor,
  cannot delegate (§4.5). Only a wake caused by a delegation's own result can.
- **Class size limits.** Several persistence classes are at their
  `ClassSizeRatchetTest` ceiling, so the new logic goes into new classes.

## Implementation Slice Plan

| Slice                     | Content                                                                                                 | Exit gate                                                                              |
| ------------------------- | ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| 0                         | This document                                                                                           | A maintainer confirms the acting rule (§4.5), the ledger row (§4.4) and the tool shape |
| 1a. Contracts             | The record kind, the registries of §4.2 except the enabled list, and the Task fields, in both languages | Shared fixtures pass in TypeScript and Java; nothing creates the new kind yet          |
| 1b. Control plane         | The dispatch endpoint, the ledger row, the relay, cancel and the close branch                           | Items 2 to 4 of the validation plan pass on H2 and MySQL                               |
| 1c. Harness and Web Shell | The enabled kind, the tool, approval, the wait, the notification and the Task link                      | A real-process run from A to B in both modes; the setting stays off by default         |
| 2. Follow-ups             | See the next section                                                                                    | A short design update reviewed before the code                                         |
| 3. Hardening              | Fault injection at every step between two commits, and a full end-to-end run                            | The setting can be on by default                                                       |

## Direction for Follow-Ups (Slice 2)

Slice 2 adds `sessionId` to the tool. These points are the current direction, not a
specification:

- The follow-up is an ordinary Turn in the existing Session, admitted through
  `insertTurnCommand`, with the ledger row in the same transaction.
- `turn_active`, `user_message_queue_pending` and `session_context_busy` mean
  "retry later". The delegation waits in A, and the relay repeats the dispatch. The
  prompt is never put into B's user message queue, which would inject it into
  someone else's running Turn.
- The record needs no new key: a follow-up opens with `targetSessionId` already set.
- The access check of §4.5 stays, and B's Session must also be visible to both
  people. A Session that is closed, missing or in another Workspace is refused and
  never replaced.
- **Refuse, never narrow.** An existing Session has its own approval mode. A
  follow-up is refused when the effective mode of §4.6 differs from that mode, so no
  Turn ever needs a mode of its own. As in Slice 1, people with access to B can still
  change the Session's mode while the Turn runs, and the Turn follows it.
- Recursion has to be decided for a Turn, not only for a Session: a follow-up may
  target a Session that is itself allowed to delegate.
- If a queue or a new column turns out to be necessary, the migration belongs to
  this slice.

## Validation Plan

1. **Contracts.** Shared fixtures cover the valid body, every wrong key and every
   forbidden step, and are replayed by both languages.
2. **Ledger ordering (MySQL).** Dispatch against early cancel and dispatch against
   dispatch, with each side committing first: exactly one row, B exists only if the
   row names it, and A's record agrees. Simultaneous A to B and B to A dispatches
   finish without a deadlock. A query plan check covers the lookup by target.
3. **Access.** Each row of the table in §4.5, with each person missing access in
   turn. Every hidden destination produces the same refusal. If either person
   loses read access to B during the run, no text from B reaches A. The approval matrix is
   tested cell by cell, together with Plan mode and an `owner_only` source.
4. **Existing readers.** Resource collection, external Workspace retirement and
   worktree removal hold off while a row is open and proceed after a terminal one.
5. **End to end with real processes.** A and B have different instructions, Skills
   and files. Both modes return the right result and IDs. An Action in B shows
   `waiting` on A's Task and is answered in B. Cancelling during the run leaves
   another Turn in B's Workspace untouched and B's Session `ACTIVE`. With a limit
   of one Turn slot, a `first-turn` delegation on one Harness completes.
6. **Faults.** In Slice 1, lose the endpoint's answer, and restart Java and each
   Harness during the run. In Slice 3, stop at every step between two commits.
7. **Unchanged paths.** The existing `agent`, workflow and close suites pass without
   changes to their assertions.

## Acceptance Criteria

Slice 1 is complete when all of these hold with the setting on:

- A delegation from A runs in B under B's directory, instructions, Skills and tools,
  and A's binding is unchanged.
- `first-turn` returns the result of the Turn it started. `sent` returns at once
  with the Task ID and the target IDs, and its result later wakes A exactly once.
- If the owner of A's Session or the submitter of the Turn lacks access to B, the call
  gets the same refusal as for a Workspace that does not exist, and nothing is
  created.
- If either person can no longer read B when the Turn ends, A gets no text from B.
- B's Session never starts with a wider approval mode than A's.
- After any single crash, lost answer or retry there is one target Turn and one
  delivered result.
- Cancelling at any moment leaves either no Session in B or one whose target Turn is
  cancelled or already ended. B's Session stays open.
- With the setting off, no Session is offered the tool and existing behavior is
  unchanged.

## Deferred Work

No question is open for Slice 1. Two extensions wait for a concrete need:

- **Delegation from wakes.** Loops and monitors could delegate as the person who set
  them up. That person would have to be recorded on the wake first.
- **Narrowing a single Turn.** Slice 2 refuses instead. Narrowing would need a mode on
  the Turn and in the Harness that live approval updates cannot widen.
