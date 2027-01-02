# Persistent sub-session task registry

[English](sub-session-task-registry.md) | [简体中文](sub-session-task-registry.zh-CN.md)

## Problem and scope

Daemon sub-session tasks are tracked only in memory: the launcher's
`outgoing`, `results`, and `waiters` collections disappear on restart. A parent
session then loses its task list and wait queries, and a completion built just
before a crash cannot be delivered to the parent.

This change adds a small durable registry for task metadata and a bounded
outbox for completions that were created but not yet accepted by the parent.
It also lets wait queries settle recovered tasks after restart.

Out of scope, deliberately:

- The sent-mode 30-minute drain timeout behavior (S1) is unchanged.
- Follow-up dispatch to existing sub-sessions (S4) is unchanged.
- Result-body and deliverable recovery belongs to S3, using the same composite
  identity. This registry never stores result bodies, summaries, or full
  transcripts; a recovered completed task reports `resultUnavailable: true`
  until the S3 result store supplies retrieval. The only exception is the
  already-built completion notification envelope kept in the outbox until the
  parent durably accepts it, after which it is deleted. S1, S2, and S3 ship
  together in PR A; these slice labels describe ownership boundaries, not
  separate releases.
- The registry never stores the prompt and never auto-runs a recovered task.
  Prompt-derived titles are masked to the 8-character short session id in
  persisted task rows and in persisted outbox notification title slots
  (`label`, the link label in `displayText`, and `<summary>` in `modelText`).
  Local outbox masking uses the title source at completion time: manual titles
  (including mid-turn renames to manual) and unchanged explicit `name` labels
  stay intact, whereas auto or unlabelled-source titles and prompt-derived
  fallback labels are masked. Linked-daemon envelopes carry no provenance for
  `remote.label`, so non-person linked outbox masks title slots whenever the
  remote supplies a non-blank label or no local `name` was given, keeping a
  local explicit `name` only when the remote label is blank (person linked
  envelopes already use the short id). Result bodies, `/send` messages, and
  `sentMessageContext` inside the envelope are never redacted. Live delivery
  still sends the unredacted title, while redelivery after restart uses the
  persisted outbox envelope.

## Identity and isolation

Each registry belongs to one daemon workspace and stores one file per caller
(parent session):

- Workspace identity: `sha256(workspaceCwd).slice(0, 16)`, matching the
  daemon's workspace hash derivation. It is a path component, so two workspaces
  sharing a runtime directory cannot read each other's files.
- Parent identity: `sha256(normalizeSessionIdForLookup(parentSessionId))` is the
  filename. The normalized parent id and workspace id/cwd are also stored and
  must match the file being read. Arbitrary ids cannot escape the directory.
- Target identity: each task row keeps the existing target fields (`sessionId`,
  `workspaceCwd`, `daemonLink`, `workspaceId`, `workspaceGeneration`) and task
  `id`. The registry never collapses duplicate task ids; records are keyed by a
  random `recordId` in memory and on disk. An outbox entry stores the same
  target snapshot, `recordId`, and `taskId`, and is only valid while they match
  its task (or the task was trimmed from the bounded list).
- Generation identity: every launcher instance has a random `instanceId`,
  stored as `ownerInstanceId` on running rows. A fresh instance that sees a
  `running` row owned by another instance marks it `interrupted` (not
  `failed`). Known `failed`, `completed`, and `cancelled` rows are preserved.
  If an outbox notification exists for that row, the row's actual terminal
  status is derived from the notification instead of being reported as
  interrupted.

## Persistence interface

`packages/cli/src/serve/sub-session-task-registry.ts` exports:

- `OutgoingSubSessionStatus` (`running | completed | failed | cancelled | interrupted`)
- `OutgoingSubSessionTask` and `PersistedSubSessionTask` (task metadata plus
  internal `recordId` / `ownerInstanceId`)
- `SubSessionTaskTarget`, `PersistedSubSessionNotification`,
  `SubSessionParentSnapshot`, `RecoveredPendingNotification`
- `SubSessionTaskRegistry`:
  - `loadParent(parentSessionId)` — load/migrate one parent snapshot
  - `saveTasks(parentSessionId, tasks)` — replace bounded task rows
  - `recordSettled(parentSessionId, tasks, pending?)` — atomically persist a
    terminal transition together with a pending completion notification
  - `recordPendingNotification(parentSessionId, pending)` — attach an outbox
    entry for a completion that arrives before/independently of settlement
  - `acknowledgePendingNotification(parentSessionId, recordId, taskId)` —
    delete one outbox entry only when both ids match
  - `hasPendingNotification(...)` — check whether an outbox entry still exists
  - `recoverWorkspace()` — scan all validated parent files for this workspace,
    migrate old running rows to `interrupted`, and return pending outbox entries
- `createFileSubSessionTaskRegistry(options)`

Storage layout under the daemon runtime base dir:

```
<runtimeBaseDir>/serve/sub-session-tasks/<workspaceId>/<sha256(parent)>.json
```

Each JSON file is versioned (`version: 1`) and stores workspace/parent identity,
bounded `tasks`, and bounded `pendingNotifications`. Files are mode `0600`,
created atomically with a temp file plus fsync/rename, and directories are
mode `0700`.

## Merge points

`createSubSessionLauncher` in `packages/cli/src/serve/create-sub-session.ts`
accepts an optional injected `taskRegistry`; otherwise, when `runtimeBaseDir`
is present (all production daemon launcher call sites pass it), it constructs
the file registry for `boundWorkspace`.

- `ensureParentLoaded` loads a parent snapshot on first list/query/launch and
  maps persisted rows into the existing in-memory task list.
- `started` / `waiting` / `settled` persist task metadata; `settled` also
  persists a completion notification atomically when one was built.
- The local sent and remote-report flows pass the notification into `settled`,
  then acknowledge the outbox only after the parent bridge accepts it.
- The linked-daemon flow records the outbox entry before starting local
  delivery and acknowledges after acceptance.
- On startup a timer scans the workspace registry and waits (retrying while
  startup completes) until the bridge exists and workspace trust is ready, then
  redelivers pending completions sequentially per parent through
  `deliverSentCompletion` (still respecting trust revocation and shutdown
  abort). Failed redelivery leaves the entry on disk for a later restart.
- `listOutgoing` and `queryOutgoing` read recovered rows. Recovered terminal
  rows have no cached result body, so a task-id wait reports
  `resultUnavailable: true`; no waiters are persisted.
- The SDK status union adds `interrupted`; Web Shell's fleet bucket currently
  maps `interrupted` to the failed bucket while preserving the raw status for
  display layers.

## Limits and corruption handling

- Per parent: at most 64 stored task rows and 20 pending notifications; the
  serialized file is capped at 2 MiB. Oldest settled rows and oldest outbox
  entries are trimmed first, and the file is rewritten within the cap.
- Unknown fields are not persisted, so a raw prompt, result body, or arbitrary
  payload cannot ride along in task or notification objects.
- Read path rejects symlinks, non-regular files, wrong owner, oversized files,
  invalid JSON, wrong version/workspace/parent identity, malformed entries, and
  duplicate record ids or mismatched pending targets. Rejected files are
  ignored with an operator warning; the daemon keeps running and a subsequent
  task update can replace the corrupt file atomically.
- On restart, a recovered `running` row becomes `interrupted` with `endTime`
  set; nothing is spawned or replayed. A pending completion is redelivered
  idempotently: the parent session deduplicates persisted notification task
  ids, so a crash after acceptance but before outbox acknowledgement cannot
  produce a duplicate notification or continuation turn.

## Acceptance

- Unit tests cover round-trip/atomic/permission/scoping behavior, generation
  migration (`interrupted` vs `failed`), crash-window status derivation,
  duplicate ids across targets, bounds, corruption/symlink/oversize rejection,
  field stripping, and pending acknowledgement isolation.
- Launcher tests cover parent list and wait recovery, result-unavailable
  semantics, no auto-spawn/prompt replay, and completed-but-unnotified
  redelivery once after restart without a second delivery after acknowledgement.
- A real daemon with an isolated temporary HOME verifies restart recovery and
  duplicate-delivery idempotency (see the E2E plan and evidence paths).
