# Tell clients when a Managed Turn is blocked on recovery

[English](2026-12-28-managed-recovery-blocked-event.md) | [简体中文](2026-12-28-managed-recovery-blocked-event.zh-CN.md)

Status: implemented, tracks issue #22788.

## 1. Problem

A Managed Turn can stop because nobody can prove what its last work did, for example after a Harness crash. The control plane then keeps the Turn active, writes a code to `ma_turn.error_code` and waits for evidence. It writes no public event. A client that follows the Session's events, live or by replay, sees the output stop and learns nothing more.

The state can be read: the Turn carries `error_code`, and the recovery route gives the reason and the allowed actions. But a client only finds it by polling. The Web Shell, for example, polls an open Session every 15 seconds while its event stream is connected.

## 2. Goals and non-goals

Goals:

- An event tells clients that a Turn is blocked, with the Turn id and a stable reason.
- Live streams and replay show the same events.
- A block that a recheck finds again is not reported again. A new block is.
- A client can tell a Turn that went on from one that ended, and a Turn still has exactly one terminal event.

Non-goals:

- When a Turn is blocked, how it is rechecked and who may recover it do not change.
- The public Turn status stays `running`. ACP and other readers take it to mean that the Turn is still active, which is true for a blocked Turn.
- ACP sends no frame for the new event. ACP v1 has no update for this state.

## 3. The event

`turn.recovery_blocked`, not terminal:

| Field         | Value                                           |
| ------------- | ----------------------------------------------- |
| `data.turnId` | The blocked Turn, also in the event's `turn_id` |
| `data.code`   | The Turn's `error_code` when it was blocked     |

| Code                               | Written when                                                                |
| ---------------------------------- | --------------------------------------------------------------------------- |
| `hosted_harness_recovery_blocked`  | The Harness reports that it stopped without a safely settled Turn           |
| `hosted_runtime_recovery_blocked`  | A failed Turn cannot be settled because the outcome of its work is unknown  |
| `hosted_workflow_recovery_blocked` | The Harness that ran a workflow was lost, and the workflow is not run twice |

The event carries no allowed actions, because they depend on the reader and change over time. The recovery route gives them.

There is no separate "resumed" event. A later event of the Turn other than `stream.reconciled` shows that it went on, or that it ended if the event is terminal. Some events, such as an added input, can also come while the Turn is still blocked. The next recheck that finds the block then reports it again.

## 4. When it is written

The event is written in the transaction that marks the Turn, so a client never sees one without the other. The order of the locks is the Turn row and then the event stream row, as in the recording of Harness events.

The coordinator also writes `hosted_runtime_recovery_blocked` as an intent before it settles a failed Turn. The Turn can still end within the same attempt, so the intent writes no event. Only the park after it does.

### No repeated events

A Turn blocked by its Harness is rechecked about every 15 seconds. The recheck can clear the block, and the Harness then reports it again. Without a check, each round would write one more event, for as long as the block lasts.

So the store reads the newest event of the Turn before it writes. If that is a `turn.recovery_blocked` event with the same code, it writes nothing. `stream.reconciled` is skipped in this lookup: a takeover writes it before it knows whether the Turn can go on. The index on Session, Turn and sequence serves the lookup, and it only runs when a Turn is marked.

Alternatives that do not work:

- **A key from the Harness's event cursor.** Each load of the Session moves the cursor, so the same block would get a new key.
- **A key from the code alone.** A second block after real progress would never be reported.
- **Not clearing the block during a recheck.** After a takeover the Turn runs in a new Harness. With the old code still set, a running Turn would look blocked.

## 5. Clients

- **Contract**: `PublicEvent` and `WebShellEvent` describe the event. Its type is a free string there, so existing clients ignore it.
- **Web Shell**: the event reloads the Session summary, as `session.updated` does. The page shows the block at once instead of at its next poll. The event adds no row to the conversation and does not end the streamed reply.

## 6. Risks

- Clients that treat every unknown event as an error would break. The contract never listed the types as closed.
- During a rolling upgrade, a block marked by an old replica has no event. The next recheck on a new replica writes it, except for a workflow, which has no recheck.
- Turns that are already blocked at the upgrade get their event the same way.

## 7. Verification

- Store tests on H2 and MySQL 8.4: two rechecks that clear and repeat the block keep one event; progress in between or another code gives a new one; a stale owner and the intent write none. Removing any one of these rules makes the test fail.
- A real-process test with MySQL 8.4, two control planes and a real Harness: the Harness reports the same block twice, and the event stream of the other control plane shows one `turn.recovery_blocked`. Once the Turn can settle, there is exactly one terminal event. Without the deduplication, this test sees a second event after 16 seconds.
- Web Shell unit test: the event reloads the summary and leaves the conversation as it is.

Acceptance: a client that only reads the events, live or by replay, learns once per block that a Turn is blocked, and later whether it went on or ended.
