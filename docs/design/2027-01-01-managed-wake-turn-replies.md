# Replies of Turns that the Hosted Harness starts itself

[English](2027-01-01-managed-wake-turn-replies.md) | [简体中文](2027-01-01-managed-wake-turn-replies.zh-CN.md)

Status: proposed. Issue:
[#23743](https://github.com/QwenLM/qwen-code/issues/23743). The server and the
Harness are implemented in the same change; the Web Shell marker (§5) is
a separate change that goes first. Related:
[Loop fire E2E](2026-11-17-managed-loop-fire-e2e.md) and
[Cross-Workspace delegation](2026-12-29-managed-cross-workspace-delegation.md),
which both recorded this limit.

## Problem and current behavior

The Harness starts some Turns without a user message: for a `/loop` wakeup, an
automation, a monitor line, a finished background Shell or agent, a workflow, a
delegation result, a message from another Session or a PR event. The reply of such
a **wake Turn** is saved in the Session's journal and nowhere else. The user sees
that something ran, but not what the model said. The model remembers the reply, so
a later answer can refer to text that the user has never seen.

The cause is that a public event belongs to a Turn that a user submitted. The
control plane creates an `ma_turn` row when it accepts a message, and event ingest
refuses a batch for a Turn without a row. A wake Turn has no row, and the Harness
pushes no events for it.

## Goals and scope boundaries

- The text of a wake Turn's reply is in the public event stream and in the message
  history, and each text is there exactly once, also after a crash.
- A reader can tell such a reply from an answer to a user, and can tell what
  started it.
- Turns that a user submitted behave and cost the same as before.
- Old and new servers and Harnesses can run together.

Out of scope:

- **Replies to a channel.** The channel already shows the conversation. Whether the
  Session view should repeat it is a separate product question.
- **Tool calls and token streaming of a wake Turn.** The text appears after each
  model round.
- **Token usage of a wake Turn.** Its terminal event has no `usage`, so a client that
  adds up the usage in the stream misses these Turns. The numbers stay in the journal.
- **Replies saved before the change** (see Decisions).
- The model context, which already holds the reply.

## Proposed solution

### 1. Public events from the journal commit

The server writes the public events in the transaction that commits the reply to
the journal. Action events (`action.updated`) already work this way.

| Journal event                                     | Public event                                                                                       |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| First assistant message of the Turn that has text | `turn.started` with `data.source`, then `item.output_text.delta`                                   |
| Later assistant message that has text             | `item.output_text.delta`; its text begins with a blank line, so rounds do not run together         |
| `turn.settled`                                    | `turn.completed` or `turn.cancelled` with `stopReason`, or `turn.failed` with a code and a message |

Thoughts and tool calls are left out. A Turn that says nothing publishes nothing,
whatever its outcome, so a loop that finds nothing to do adds nothing to the page.
Failures without text stay visible where they are today, for example in the run list
of an automation.

These are existing event types. Apart from the added `source` and the missing `usage`,
they have the fields that they have for other Turns. The message projection, both
history reads and existing clients handle them without a change.

### 2. Identity

A wake Turn gets its own public Turn ID, `wake_` and the first 32 hexadecimal
digits of the SHA-256 of its internal ID. The internal ID cannot be used directly:
it can be 78 characters long, and the column holds 64. The ID is derived, so every
commit of a Turn finds the same one without a table.

There is no Turn resource behind this ID. `GET` on it answers `404`, and the list of
Turns does not contain it. The prefix is part of the contract, because a client that
reads only Items has no other sign.

### 3. Exactly once

Each event has a source key, which the stream keeps unique:
`<turn>:started`, `<turn>:message:<messageId>` and `<turn>:settled`. The events and
the journal records commit together or not at all. A repeated commit is answered
from its receipt and does not get this far.

After a crash in the middle of a wake Turn, the recovery first settles that Turn
with an error and then continues in a new Turn. The stream shows the same: the text
so far ends with `turn.failed`, and the continuation is a Turn of its own with the
same source. No Turn is left open.

### 4. What the Harness adds

The server cannot see cheaply what started a Turn. The Harness knows it, and writes
it into the assistant message that it saves anyway, as `hostedWakeSource`. The
server publishes only messages that carry this field. Its value is the source of the
Turn's input: `loop`, `automation`, `monitor`, `child_agent`, `workflow`,
`session_delegation`, `session_message` or `pr_event`. The Harness leaves the field
out for a channel, so the rule about channels is in one place.

The body of a large message is in object storage. The commit already reads it before
its transaction, for the tool statistics. The projection uses the same copy, so no
storage read happens under the Session lock. It therefore skips a message without a
`diagnosticsRef`, for which no copy is read. The Harness always writes one when it
saves to the server.

### 5. Web Shell

The Web Shell shows the reply as an assistant message. A marker line above it says
that no message of the user started it, and what did. It uses `data.source` of
`turn.started`, which a history page returns together with the messages of its
Turns, and the look of the existing marker for background Turns.

If a user sends a message while a wake Turn runs, the wake reply can appear between
that message and its answer. The marker is what keeps the two apart.

The page shows only the last answer of what follows a user message and folds the
rest. The marker therefore also starts a part of its own: the user's answer above it,
the marker and the reply all stay in view, in the collapsed view and in every chat
noise mode. A failed wake Turn offers no retry, because no message started it.

## Decisions

- **No `ma_turn` row.** Queueing, dispatch, leases, retries, idle checks and limits
  read that table, and all of them take a row for a user's message. Each of these
  reads would need an exception.
- **No push through event ingest.** It would give token streaming. It needs a cursor,
  a lease and an admission for a Turn that the server does not know, and a second
  recovery path. It remains possible later: the public shape would not change.
- **No new event type.** A type for the marker would be lost when a client loads
  messages instead of events, because history pages return a fixed set of Turn
  events. `turn.started` is in that set.
- **No backfill.** An old reply could only be added at the end of the stream, far
  from where it belongs, and the journal may have been compacted.

## Compatibility

- New Harness, old server: the server ignores the field. Nothing is published, as
  today.
- Old Harness, new server: no message carries the field. Nothing is published.
- During a rolling update, a Turn that began on an old Harness stays unpublished. If
  a new Harness continues it, the continuation is published.
- New server, page without the marker: the page takes the reply for the answer to the
  user's message and folds the real answer. The page change therefore goes first. It
  has no effect while no event names a source.
- No database migration and no capability flag.

## Costs and risks

- A commit with an assistant message parses that message once more. Messages of user
  Turns cause no additional SQL statement.
- A published message of a wake Turn adds two reads and its inserts; the end of a wake
  Turn adds one read and, if it had text, one event. Wake Turns are rare compared to
  model rounds.
- The end of a published wake Turn raises the Session's version and modification
  time, so the Session moves up in the list, as it does after an answer.
- A client that waits for "the next terminal event" of a Session, and does not compare
  the Turn ID, can now see the end of a wake Turn. Our own E2E runner did this.
- ACP connections receive only events of their own prompt and do not show wake
  replies.

## Validation plan

- Store tests on H2 and MySQL 8.4: one reply of several rounds, its history page, a
  repeated and a batched commit, a cancelled and a failed Turn, a silent Turn, a
  prompt, an unmarked reply, a Session that is not public, and a body in object
  storage.
- Harness tests: a loop Turn marks its reply, a prompt does not, and a channel Turn
  does not.
- The loop fire E2E starts the packaged server and Harness and reads the reply of a
  scheduled Turn from the public event stream.

## Acceptance criteria

- The reply of a scheduled Turn appears once in `GET …/events` and once in the
  message history, under one `wake_` Turn ID and with its source.
- Committing the same journal transaction again adds no event.
- A user's Turn has the same public events as before.
- A wake Turn that says nothing, and a channel Turn, add no event.
