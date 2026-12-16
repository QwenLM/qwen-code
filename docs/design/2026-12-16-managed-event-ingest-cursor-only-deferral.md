# Hosted Harness Event Ingest: Defer Cursor-Only Pushes

[English](2026-12-16-managed-event-ingest-cursor-only-deferral.md) | [简体中文](2026-12-16-managed-event-ingest-cursor-only-deferral.zh-CN.md)

**Status:** Proposed
**Date:** 2026-12-16
**Tracking:** Follow-up to `#20676` and to risk 1 ("Request rate") of [Managed Harness Event Ingest](2026-11-27-managed-harness-event-ingest.md)

## 1. Problem and current state

### Connection hold time sets capacity

The [100 QPS cloud follow-up](https://github.com/QwenLM/qwen-code/issues/20676#issuecomment-7760036982) on `main` (`e02a052b04`) measured the control plane's 20-connection Druid pool. Two Harness processes served 3,200 resident Sessions, and each Turn streamed two mock text chunks with no tools or Hooks.

- **The pool was full.** It averaged 19.64 of 20 connections held, at 313.92 ms of hold per verified Turn. That caps capacity at about 20 ÷ 0.314 s ≈ 64 Turn/s, which matches the measured 61.7–67.4 Turn/s. Each millisecond of hold removed per Turn is worth about 0.2 Turn/s.
- **Ingest held the most.** `events:ingest` is the largest single route, at 74 ms of hold and 19.3 borrows per Turn (3.8 ms per borrow).
- **RDS CPU was close behind.** It was already at 81–82%. Removing statements helps both limits; merging borrows without removing statements helps neither.

### Pushes per Turn grow with load

`startHostedEventIngest` (`packages/cli/src/serve/hosted-harness-session/event-ingest.ts`) keeps one request in flight. It sends in three cases:

- **Wake.** `wake()` fires after an assistant message's first text or reasoning delta and after Turn settlement ([immediate wake](2026-12-11-managed-event-ingest-wake.md)).
- **Poll.** The poll that runs `250ms` after the previous push finds any new envelope.
- **Heartbeat or end marker.** `renewAfterMs` (20 s) passes without a send, or an end marker is due.

Each push borrows a connection three times on the control plane: for the writer fence read, the Turn lease read and the `recordHarnessEvents` transaction. The terminal push adds one more read. The 19.3 borrows therefore correspond to about (19.3 − 1) ÷ 3 ≈ 6 pushes per Turn. The local profile without load shows 2.

The poll causes the extra pushes. After admission, the Harness makes four journal commits:

1. the user message;
2. the model attempt start;
3. the final output with its assistant message;
4. the settlement.

Under load, each of these commits, and each control-plane call between them, waits for a pool connection. The Turn then spans several poll intervals, so the poll can ship most commits in pushes of their own.

### Most of those pushes change nothing public

`HarnessEventProjector` publishes only these:

- Turn terminals;
- text and reasoning deltas;
- tool-call updates;
- mid-Turn user messages;
- assistant text reconciliations.

`HarnessEventRecorder` also acts on retractions. The Harness sends every other journal record as a `managed_journal_event` envelope with no `data.update` and no `_meta`, and Java projects it to nothing.

In the measured Turn, only the two deltas and the terminal are public. The other pushes only advance `harness_last_event_id` and renew the Turn lease, yet each pays the full cost: the HTTP request plus about 10 statements, including a `COMMIT`.

## 2. Goals and non-goals

### Goals

- **No early cursor-only pushes.** Do not send a push whose envelopes are all cursor-only before the lease heartbeat is due.
- **Public events no later than today.** Send first deltas, continuing deltas, tool updates, retractions, mid-Turn user messages and terminals on today's triggers.
- **Lease and end markers unchanged.** Keep lease renewal, end markers, `park()` and `flush()` as they are.
- **No extra body reads.** Read no message body more often than today.

### Non-goals

- **No control-plane or protocol change.** Java receives fewer requests and handles each one as it does now.
- **No cadence tuning.** `DEFAULT_INTERVAL_MS`, `DELTA_WINDOW_MS` and the cadence of continuing deltas stay as they are. Turns that stream for a long time still push at the poll cadence. Tuning that needs a realistic streaming load and is a separate decision.
- **No SQL trimming per push.** Dropping the Turn lease pre-read, or the `ma_session` update when nothing is appended, is a separate, smaller follow-up on the control plane.

## 3. Proposed solution

All production changes are in `event-ingest.ts`.

### 3.1 Classify envelopes

An envelope is **cursor-only** when all three hold:

- its `type` is `managed_journal_event`;
- its `data` has no `update`;
- it has no `_meta`.

Every other envelope counts as public, including any type added later. This follows the projector without copying its rules, because the Harness sends this exact shape only for records that Java does not publish.

### 3.2 Send only when something is due

Today, `tick()` skips the send when the batch is empty, no end marker is due and the heartbeat is not due. The new rule skips it when all four hold:

- no envelope in the batch is public;
- `hasMore` is false, so everything pending fits in one batch of `MAX_EVENTS` (64) envelopes;
- no `recovery_blocked` marker is due;
- less than `renewAfterMs` has passed since the last send.

An empty batch has no public envelope, so it is one case of this rule, and the heartbeat path stays as it is. `wake()` runs the same tick, so a wake that finds only cursor-only envelopes also skips.

Deferred envelopes stay ahead of the cursor. They go out in order with the next push, whatever triggers it: a public envelope, the heartbeat, `hasMore`, an end marker, `flush()` or `park()`.

### 3.3 Reuse built envelopes

Building an envelope for an assistant or tool-result message reads the message body. Once the body is committed, `HttpManagedSessionResourceStore.read` fetches it from the control plane, which costs a pool borrow. A deferred batch is rebuilt on every 250 ms tick, so rebuilding it from scratch would repeat those reads.

- **Cache.** The pump keeps the envelopes it has built in a map keyed by journal sequence. It drops entries at or below the acknowledged cursor.
- **Bound.** The map holds at most `MAX_EVENTS` (64) entries, because `hasMore` forces a send.
- **Same result.** Journal records do not change after commit. Today the pump builds each envelope when its event first enters a batch, so the map returns the envelope today's code would send.

## 4. Design decisions and rationale

| Decision                                        | Rationale                                                                                                                                                               |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Decide in the Harness, not in the control plane | A push the control plane could ignore still costs the fence read, the Turn read, a wait for a connection and an HTTP round trip. Only the sender can avoid the request. |
| Classify by envelope shape, not by journal kind | The envelope already records what the projector will see. A list of journal kinds would duplicate that and could drift. Any shape not recognized counts as public.      |
| Bound deferral by the heartbeat                 | The control plane already treats an idle Turn this way: its 60 s lease is renewed every 20 s. A Turn whose only progress is cursor-only keeps the same lease margin.    |
| Keep the 250 ms poll                            | Continuing deltas and tool updates have no wake of their own and depend on it. A longer poll would delay public events.                                                 |
| Send when `hasMore`                             | This bounds the envelope map. It also keeps a long cursor-only backlog from delaying a later public event by more than one push.                                        |

### Alternatives considered

- **Raise `DEFAULT_INTERVAL_MS`.** This cuts pushes but delays continuing deltas and tool updates. Rejected.
- **Make cursor-only pushes cheap in the control plane.** The request and the fence and Turn reads would remain. This stays a separate follow-up (see the non-goals).
- **Wake on every commit and coalesce within a window.** This adds latency to public events, the opposite of the immediate-wake design. Rejected.

## 5. Failure and race semantics

| Situation                                              | Behavior                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The Harness exits while holding deferred envelopes     | Same as today's window of up to 250 ms, only wider. The Turn recovers when its lease lapses. Recovery replays the journal tail after `harness_last_event_id`, and the cursor rules drop records that were already recorded.                                                                        |
| A Turn makes only cursor-only progress for a long time | The heartbeat at `renewAfterMs` (20 s) carries the deferred envelopes and renews the lease. This is the same renewal an idle Turn gets today.                                                                                                                                                      |
| Retry budget                                           | `updateHarnessCursor` resets `consecutive_failures` when it records new events. With deferral, cursor-only progress resets it only when a later push carries that progress. A Harness that keeps failing before its first public event therefore stops refreshing the budget. See open question 2. |
| A push fails and backs off                             | Unchanged. The retry rebuilds the batch from the map and includes any envelopes deferred in the meantime.                                                                                                                                                                                          |
| `cursor_mismatch` moves the cursor back                | Entries the map still holds stay valid, because journal records do not change. Entries it already dropped are rebuilt, as they are today.                                                                                                                                                          |
| End markers, `flush()`, `park()`                       | Unchanged. Each drains every committed envelope, deferred ones included.                                                                                                                                                                                                                           |

## 6. Expected effect

In the measured Turn, about three pushes replace six:

1. The first-delta push carries the user message and the attempt start.
2. The continuing delta goes out on a poll.
3. The settlement wake carries the final message together with the terminal.

Each push removed saves three borrows and about 10 statements, including one `COMMIT`. Per Turn, that is about 9 borrows, 30 statements and 3 commits. The A/B measured about 27 commits per Turn across the schema, so this removes about 11% of them. At an estimated 8–12 ms of hold per cursor-only push, that saves 25–35 ms per Turn, which the capacity model turns into about 9–13% more capacity.

Other kinds of Turn gain less:

- **Turns with tools.** Tool updates are public. Assistant messages that only call tools, and tool results without a progress update, are cursor-only.
- **Turns that stream for a long time.** They push mostly at the poll cadence and gain little (see the non-goals).

## 7. Affected files

- `packages/cli/src/serve/hosted-harness-session/event-ingest.ts`: the classification, the send rule in `tick()` and the envelope map in `batch()`.
- `packages/cli/src/serve/hosted-harness-session/event-ingest.cursor-only.test.ts` (new): the cases in §8. The existing `event-ingest.test.ts` is close to 1,000 lines.

There is no Java, protocol or schema change.

## 8. Validation plan

**Unit tests** (Vitest, with a fake store and fake timers):

- **Deferral.** Cursor-only envelopes are not sent at a 250 ms tick, or on `wake()`, before the heartbeat is due. The heartbeat then sends them and advances the cursor.
- **Public forms keep their triggers.** Each of these is sent on today's trigger, together with the deferred prefix:
  - an ephemeral delta;
  - a `session_update`;
  - a `managed_journal_event` with `data.update`;
  - a `managed_journal_event` with `_meta.reconcileAssistantText`;
  - `message_retracted`;
  - `user_message_consumed`;
  - `turn_complete`;
  - `turn_error`.
- **Backlog.** 64 or more pending cursor-only envelopes are sent at once.
- **End markers.** A due `recovery_blocked` marker is sent together with the deferred envelopes, and `flush()` and `park()` drain them.
- **Body reads.** An assistant envelope deferred over several ticks reads its body once.
- **Regression.** The existing `event-ingest*.test.ts` files and the Hosted Harness session suites pass, and so do `npm run build`, `npm run typecheck`, ESLint and Prettier.

**Local measurement** (disposable MySQL 8.4): run Hosted Turns with a mock model whose first token arrives after 1 s, so the poll fires between commits. Count `events:ingest` requests and statements per Turn before and after the change.

**Cloud A/B:** reuse the follow-up topology at 100 requests/s open loop, with two mock chunks and the same JDBC probe. Also count ingest requests by kind: public, cursor-only, heartbeat and refused.

## 9. Acceptance criteria

- **Unit tests.** No cursor-only push goes out before the heartbeat is due, and no public event goes out later than today.
- **Cloud A/B.**
  - `events:ingest` borrows per verified Turn fall by at least 6, which is two pushes.
  - Total hold per Turn falls.
  - Verified completions are not lower than in a baseline run in the same session.
- **Latency.** First public text P95, and the time from settlement to the public terminal event, get no worse beyond run-to-run noise.

## 10. Risks and open questions

1. **The push mix is inferred.** The six pushes per Turn come from borrow counts, not from counts per request. If retries (`not_ready`, `cursor_mismatch`) or refusals make up a large share, they need their own fix. The count by kind in the A/B settles this.
2. **Retry budget.** With this change, cursor-only progress no longer resets `consecutive_failures` right away. The proposal accepts that, because progress that clients cannot see is weak evidence that the Turn is moving. If reviewers want the old behavior, the alternative is to keep sending cursor-only batches until the Turn's first public event, which gives up most of the gain in the measured Turn.
3. **Projector drift.** If the projector starts publishing something from a `managed_journal_event` that has no `data.update` and no `_meta`, the pump would hold that event until the next push. A Java test that pins this shape to "no projection" would make such a change visible.
