# Batch Adjacent Hosted Journal Commits

[English](2026-12-21-hosted-journal-commit-batching.md) | [简体中文](2026-12-21-hosted-journal-commit-batching.zh-CN.md)

Status: implemented, 2026-12-21, in the change that adds this document: the Store route and its capability, and the Harness holding and sending commits. A prototype measured on the same day met the gate of §6 (§5). The Hosted fault gates and the lab W3 rerun are pending. The current state was checked against `main` at `b1ea86a653`. The commit sequence and per-commit costs come from the local queued-transition probe on `main` at `a4ec243455` ([#21254, comment 7901051547](https://github.com/QwenLM/qwen-code/issues/21254#issuecomment-7901051547)). The connection-hold share comes from the 100-QPS cloud retest on `b1ea86a653` ([#20962, comment 7904003533](https://github.com/QwenLM/qwen-code/issues/20962#issuecomment-7904003533)). This is next step 2 of #21254. Step 1, fewer statements per commit, merged as #21693.

## 1. Problem and current state

### What a queued-input transition commits

When a queued message joins a running Turn, the Harness writes the journal in single-event transactions. For a next reply that calls one tool, the steps from the previous reply's end to the next reply's first text are:

| #   | Commit                                                  | Issued by                                   | Before the next commit                                                                               |
| --- | ------------------------------------------------------- | ------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| 0   | `hostedModelAttempt`, output of the previous reply      | model scope, `completeAttempt`              | Stop and MessageDisplay hooks, if configured; the end-of-reply claim                                 |
| 1   | `commitMessage`, the previous reply's assistant message | `commitAssistant`                           | UserPromptSubmit hook, if configured; memory recall                                                  |
| 2   | `commitMessage`, the queued user message                | `drainUserMessages`                         | tool declarations; prompt refresh                                                                    |
| 3   | `hostedModelAttempt`, started, with the request         | `beginMainAttempt`, in the prepare callback | **model request**                                                                                    |
| 4   | `hostedModelAttempt`, output                            | `completeAttempt`                           | tool admission; on a Turn's first Runtime tool, Runtime acquisition and shell publisher registration |
| 5   | `commitMessage`, the assistant message with the call    | tool turn                                   | batch resources                                                                                      |
| 6   | `hostedBatchPlan`                                       | tool turn                                   | **tool execution**                                                                                   |
| 7   | `commitMessage`, the tool response                      | tool turn, after the batch completes        | loop-top claim; if it finds messages, the hook, recall and message commit of #1–#2                   |
| 8   | `hostedModelAttempt`, started                           | `beginMainAttempt`                          | **model request**                                                                                    |

#21254 measured #1–#8, from the end-of-reply claim to the first text. #0 runs just before that claim and belongs to the same chain. When the previous round ran Runtime tools, a checkpoint commit that marks their results consumed follows #0. When the final-output path applies, the attempt output and the assistant message are already one transaction. In the probe's transition they were two.

Each commit is one HTTP request to the Session Store and one database transaction. Only three of them must be durable before something outside the Harness happens. #3 and #8 precede a model request, and #6 precedes tool execution. Every other step between two commits falls into one of these groups:

- Local work.
- A Store request whose server handler reads no journal state: the claim and the memory query.
- A step that writes its own journal commit first. A configured hook commits its `hook_execution` intent record before it is dispatched.
- A step whose result is not durable until its own later commit, such as a context compression's model request.
- On a Turn's first Runtime tool, Runtime Broker requests: Runtime acquisition and shell publisher registration.

### Where a commit's time goes

One at a time, a commit takes about 28 ms on the server. About 15–19 ms of that is SQL in about 20 statements, and 8–12 ms is Java outside the statements. The Harness observes a median of about 34 ms, so about 6 ms per commit is the round trip and client work.

Part of every commit is admission work that does not depend on what it commits. In `JournalCommit.doCommit` that is:

- lock the Session root (`ma_session … FOR UPDATE`) and check placement;
- check that the Workspace's physical storage is open (`ma_workspace`);
- read the Session head (`ma_session_head`);
- check activity-statistics readiness when the Session has activity diagnostics (`ma_session_record`);
- check that there is no lifecycle claim, and read the database clock;
- check the writer lease against the head just read;
- COMMIT.

In the probe, these five statements and the COMMIT took a median of 4–6 ms of SQL per commit. On top of that come the request's HTTP handling, authentication and JSON parsing. The rest of the commit depends on its content: the command lookup, resource writes and locks, projections, the `ma_session_journal_tx` row and the head update.

#21693 removed redundant statements inside a commit: 179 → 154 for a transition with a tool. It left the number of commits unchanged. In the 100-QPS retest after #21693, which ran with no tools and no Hooks, journal commits still accounted for 40.1% of cumulative connection hold time, with RDS CPU near 90%.

### Constraints from the journal format

Each journal transaction carries exactly one operation and one command id. `ma_session_journal_tx` stores them in `command_ref` under a unique key. Several things work per transaction:

- replay, where a repeated command answers its stored receipt;
- the Harness's in-memory command map and its eviction;
- `lookupTransaction`;
- history pages, compaction, snapshots and recovery images.

A transaction may already carry several events of one command. The final output commits the attempt and the assistant message together under `${attemptId}:output_committed`.

#20072 evaluated batching writer renewals across Sessions and rejected it, because one database transaction would hold many Sessions' locks against their Turn commits. This design batches only within one Session, under the root lock its commits already take one after another.

## 2. Goals and scope

### Goals

- For a queued-input transition with one tool call, send #0–#8 as three Store requests and three database transactions instead of nine: {#0, #1, #2, #3}, {#4, #5, #6} and {#7, #8}. Rounds that use Runtime tools need more (§4.3).
- Store exactly what sequential commits store. Every journal transaction keeps its own row, marker, command id, digest chain and receipt.
- Keep every durability point that precedes a model request, a tool execution or a hook dispatch.
- A crash leaves only journal states that today's recovery already handles.
- A server or Harness without the feature behaves as today.

### Non-goals

- Putting the events of different commands into one journal transaction.
- Batching across Sessions.
- The Turn-end commits (open question 1).
- Fewer statements inside one transaction.
- The local JSONL journal and the other `ManagedSessionJournal` implementations.

## 3. Options considered

| Option                                                                                                                               | Effect                                                                                                                           | Decision                                         |
| ------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| A. One journal transaction per group, carrying several commands                                                                      | Changes the commit marker, the unique command index and every reader of stored transactions                                      | Rejected: changes the stored format and recovery |
| B. Merge two writes under one command where one component owns both, like the final output                                           | At most #0 + #1 (the final-output path) and #5 + #6 (both in the tool turn) qualify without moving writes between modules: 9 → 7 | Rejected as the main change; compatible with D   |
| C. Send commits without waiting for their receipts                                                                                   | The Harness waits less, but the server does the same work and the Session lock still serializes it. The lab is database-bound    | Rejected                                         |
| D. The Harness holds selected commits and sends them with the next one; the server applies them in order in one database transaction | 9 → 3, with the stored format unchanged                                                                                          | Chosen                                           |

## 4. Design

### 4.1 Held commits in the Harness

- A commit may be marked `batchWithNext`. The authority validates and encodes it, and applies it to its in-memory log, exactly as today. It then passes the flag to `appendTransaction`.
- The HTTP store holds a marked transaction when the writer grant advertises `commitBatches`. It builds the commit body against the head the held transactions will leave (expected revision, committed sequence and previous commit digest), keeps the body, and returns. Without the capability, and in every other journal implementation, the flag is ignored and the commit is sent as today.
- The store's grant keeps describing the durable head. When a batch lands, the store checks each receipt and applies the revision anchors, recovery images and resource release per transaction, in order.
- The authority reports held transactions as committed. Code that needs durability before an effect outside the Harness must not run while a commit is held. §4.3 lists where this is checked.

### 4.2 When held commits are sent

- The next commit without the flag sends the held transactions and itself in one `POST /transactions:commit-batch` when its kind is batchable (§4.4). A commit of any other kind sends the held transactions first, then goes alone.
- Before any Runtime Broker request, the tool turn sends the held transactions first.
- Before any other Store request of the Session, the held transactions are sent first, through the batch route even when there is only one. Three requests are exceptions, because their server handlers read no journal state:
  - `memory:query` checks the writer id and generation (`authorizeOrdinary`) and checks the input against `ma_user_message` or `ma_turn`.
  - `user-messages:claim` reads and updates `ma_user_message`, `ma_turn` and `ma_session.context_revision`. It still sends the held transactions first when one of them commits a queued user message, because that journal commit is what marks the message consumed.
  - `writers:renew` extends the lease and answers the head. A plain lease renewal keeps the head the Harness already holds. An activation renewal compares the head with its durable grant: held transactions do not move that grant, but a batch on its way does. So an activation renewal waits for a batch on its way and holds back new batches until it answers. A batch sent outside the authority whose outcome is unknown is settled first (#21802).
- A batch on its way is never overtaken. A new commit, and every request that would send held transactions, first waits for it. The prototype's first run failed without this: a request sent the held transactions while a commit was being built on top of them, so that commit extended a head the Store did not have yet.
- While an earlier append's outcome is unknown, held transactions wait for its settlement (§4.5). So does a commit that waited for a batch on its way and saw that batch end with an unknown outcome: it settles the batch before it is built or sent, instead of extending a head the Store may not have.
- A batch carries at most 8 transactions and stays within the existing request size limit. A commit that would exceed either limit sends the held transactions first.

### 4.3 Which commits are held

| Group | Held       | Sent with | Between the first held commit and the send                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----- | ---------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| G1    | #0, #1, #2 | #3        | After a Runtime tool round, the checkpoint commit that marks its results consumed, which is not batchable and sends #0 first; Stop, MessageDisplay and UserPromptSubmit hooks, each committing its intent record first, which is not batchable and sends the held ones (no-ops without Hooks); the end-of-reply claim (no queued user message is held yet); memory recall; tool declarations; if triggered, a context compression's model request |
| G2    | #4, #5     | #6        | Tool admission and batch resources. A Turn's first Runtime tool sends #4 before its Runtime Broker requests, so that round's groups are {#4} and {#5, #6}                                                                                                                                                                                                                                                                                         |
| G3    | #7         | #8        | The loop-top claim; if it finds messages, their hook, recall and message commit, which is held like #2                                                                                                                                                                                                                                                                                                                                            |

A Turn's start has one more group (#21907): the Turn's own input record is held and sent with the next commit, normally the first model attempt. Between them run the loop-top claim, memory recall, tool declarations and, if triggered, a context compression's model request, as in G1. The input itself is already durable, because `submitInput` commits before the prompt is admitted. The record is not held in one case: a workflow Turn runs its workflow before its next commit. In a Session with Hooks, the record is sent with the first pre-model Hook commit, or alone if a Store or Broker request intervenes first.

Rules for a hold site:

- Hold only on the success path, where the same code path reaches a commit before any model request, tool execution or hook dispatch. A failure path commits as today.
- Hold only the result of the last call that the tool turn runs one at a time, after every other call of the batch has finished, and only when the next commit is the following model attempt (#7). Results committed while other calls still run, and calls followed by a non-batchable checkpoint or file-history commit (Runtime Broker tools, foreground child runs, session commands, and batches with file backups), are not held. Nor is a result in a Session with Hooks: PostToolUse dispatch reads the Store first, which would send the result alone.
- #6 refuses to plan unless the assistant message is committed. That still holds: #5 and #6 land in the same database transaction, in order.
- The flagged call sites are: the hosted model attempt's output (`managed-hook-activation.ts`, #0 and #4); `commitAssistant` and the queued-message commit (`hosted-harness-session/turn.ts`, #1 and #2); the Turn's input record (the same file); the tool turn's assistant message and its last sequential tool result (`hosted-workspace-tool-turn.ts`, #5 and #7).
- The Runtime Broker client runs a hook before each request, and the tool turn sets it to send the Session's held transactions (§4.2).

### 4.4 Server: `POST /transactions:commit-batch`

- Body: `{ "transactions": [CommitTransactionRequest, …] }`, with 1–8 entries. Each entry is exactly what `/transactions:commit-v2` accepts. The writer token header is the same. The response lists the receipts in order.
- Batchable set: ordinary commits, without lifecycle authority, whose operation is `commitMessage`, `hostedModelAttempt` or `hostedBatchPlan`. The route refuses any other entry, and also an entry carrying `hosted.cleanup` records (those lock placement first) or an activation change. Publication receipts keep their own route. The Harness never puts any of these in a batch (§4.2).
- The route runs one database transaction at READ COMMITTED, under the existing writer-transaction timeout:
  1. Check the scope, writer credential and lifecycle writer; lock the Session root and check placement.
  2. Look up the first transaction's command. If it is stored, every transaction in the batch must be stored with the same record digest, and the route answers their receipts as replays, with the checks a single replay makes. Any other mix is `managed_session_idempotency_conflict`.
  3. Once: check that storage is open; read the head; check activity readiness; check that there is no lifecycle claim and read the clock; check the writer.
  4. For each transaction, in order: every step `doCommit` performs after those checks (the command lookup, `validateHead`, resources, record validation, projections, the `ma_session_journal_tx` row and the head update), against the head the previous transaction wrote, kept in memory.
  5. After the database commit: publish each committed record to the event transport, in order.
- A failure in any transaction rolls back the whole batch. A deadlock victim is retried as a whole, as single commits are.
- The writer grant advertises `commitBatches: true`.
- The existing commit span records the batch size.

A batch holds the Session root lock longer than one commit does, but for less time than its commits held it one after another. No other Session's lock is involved.

### 4.5 Failures seen by the Harness

- **Unknown outcome** (a timeout or lost connection): the client retries the same bytes twice, 250 ms apart, as it does for a single commit. After that, the existing settlement ([2026-11-16 design](2026-11-16-hosted-journal-append-settlement.md)) covers the whole batch, and the store keeps the batch's bytes. If the head is unchanged, the batch is absent and the same bytes are submitted again. If the head advanced by the batch size and the stored record digests match, the batch landed. Anything else is fenced, as today. A retry of the same bytes after an unknown outcome is answered as a replay (§4.4, step 2). Held transactions sent ahead of a commit that cannot join them, or by a Store request made while a commit is being built, do not carry that commit: it was never sent. Settling such a batch therefore answers that commit as absent, whatever the batch's outcome, and the authority submits it again after the held transactions. The authority never takes the batch's landing for its own commit's.
- **Definite refusal** of a batch that carries held transactions: the authority has already applied them, so it stops writes (`ManagedSessionWritesStoppedError`), and the Session recovers from the durable journal. Its committed sequence goes back to the last saved one, so the event read and the event push no longer return the refused transactions. Recovery decisions still see them in memory. If the Session has no unsettled Turn, the next prompt drops it from memory, and the control plane loads it again with a new writer. A refusal that is rollbackable for a single commit, such as `workspace_lifecycle_claim_fenced`, is therefore fatal for a batch. Every hold site is a message or attempt commit inside a running Turn, and those refusals mean the Turn is being stopped anyway. The refusal is reported without the head probe a single commit makes: that probe is a Store request, and Store requests wait for the refused batch itself.

### 4.6 Crash outcomes

A crash loses the held transactions. The durable journal then ends where it ended before the first held commit. Today's recovery already handles that state, because a crash can fall there now:

- **G1:** the previous reply's model attempt is started but has no output. Recovery abandons it, retracts the streamed text and reissues the saved request. The cost is one repeated model request when a crash falls in the window, which now also covers the claim and the recall. Claimed messages stay claimed and are claimed again. The recall receipt replays.
- **G2:** the same state as a crash during the model stream. No Runtime Broker request runs while #4 is held.
- **G3:** the batch plan and each tool's durable outcome are stored, but the tool-response message is not: the same state as a crash just after the tools finish today. Recovery rebuilds the response from them without running the tools again.
- **Turn start:** the input is accepted, but its record and the model attempt are not stored: the same state as a crash between `submitInput` and the input record today.

A held commit is never lost after an effect that recovery cannot repeat. The main model request and tool execution follow a send (#3, #6, #8). A hook commits its intent record before it is dispatched, and Runtime Broker requests follow a send. What may run while commits are held (the claim, the recall, tool declarations and a compression's model request) is repeated after a crash today as well.

## 5. Cost

These are estimates from the probe's per-commit split. The prototype's measurements follow.

- Each absorbed commit saves the five admission statements and its COMMIT (a median of 4–6 ms of SQL), part of the 8–12 ms of Java, and one HTTP round trip (about 6 ms on the Harness).
- In #21254's window (claim to first text, eight commits), five commits are absorbed: #1, #2, #4, #5 and #7. That removes about 25 statements and five COMMITs from a window that #21693 brought to 154 statements, and the eight sequential Store commits become three. #0 adds a sixth absorbed commit just before the window.
- One at a time, that is about 55–80 ms of the roughly 270 ms the Harness spends in commits in that window.
- Under load, each removed request is also one fewer wait for a pool connection. In the 100-QPS retest the mean checkout wait was 20–54 ms.
- The cost is one more route, and one commit body per held commit kept in Harness memory until it is sent.

### Measured on the prototype

On 2026-12-21 the local probe ran once per arm on the same host: A was `main` at `b1ea86a653`, and B was A plus a prototype of this design. Each ran one-at-a-time, staggered and 16-at-once rounds, with and without a tool in the next reply. All 72 transitions of each arm joined. The window below starts 1.5 s before the claim, so #0 is counted in both arms.

| Transition with a tool                |      A |          B |
| ------------------------------------- | -----: | ---------: |
| Commit requests                       |      9 |          3 |
| Statements in commit requests         |    171 | 129 (−25%) |
| COMMITs                               |     13 |          7 |
| Server time in commits, one at a time | 223 ms |     148 ms |
| Server time in commits, staggered     | 297 ms |     201 ms |

Without a tool, commit statements fell from 68 to 47 and COMMITs from 6 to 3.

| Claim to first text, median |       A |              B |
| --------------------------- | ------: | -------------: |
| Tool, one at a time         |  294 ms |  250 ms (−15%) |
| Tool, staggered             |  658 ms |  386 ms (−41%) |
| Tool, 16 at once            | 2700 ms | 2118 ms (−22%) |
| No tool, 16 at once         |  908 ms |  632 ms (−30%) |

- Store requests per transition fell from 13 to 7.
- The staggered p90 rose from 726 to 826 ms. Its two slowest transitions waited on one slow batch (339 ms) and one slow claim (406 ms). One run per arm cannot tell whether this is a regression.
- Whole-database statements per round did not move: background polling made up most of them, and the transitions were 2–4%. The share differs in the lab, where commits held 40.1% of connection time.
- The prototype held #7 only for memory tools, and had neither the capability nor the unknown-outcome settlement for batches.

## 6. Compatibility and rollout

- The server advertises `commitBatches` only if it serves the route. An older server never advertises it, and an older Harness never calls the route.
- Stored rows are unchanged, so readers, compaction, snapshots and a takeover by an older Harness are unaffected.
- Order:
  1. Prototype on the local probe. The gate was that the window loses at least 20% of its commit statements and its one-at-a-time pause drops measurably; it was met (§5).
  2. The server and the Harness in one change. Neither side acts without the other: the Harness holds only on a grant that advertises the capability.
  3. A probe rerun on the implementation, then the lab W3 rerun.

## 7. Validation plan

- **Prototype:** on the probe, the statements, COMMITs and Store requests per transition; the one-at-a-time and staggered pause; every queued message joined exactly once. Done (§5).
- **Java, on H2 and MySQL 8.4:**
  - A batch writes the same `ma_session_journal_tx`, `ma_session_head`, resource and projection rows as the same transactions committed one at a time.
  - A landed batch is replayed; a partial replay is refused.
  - A refusal in the last transaction rolls back the first.
  - The route refuses transactions outside the batchable set.
  - Deadlock retry covers the whole batch.
  - The lock order is unchanged: the root lock comes first.
- **Harness unit tests:**
  - Held commits are sent in order.
  - Every Store request other than a commit, a memory query or a claim sends held commits first.
  - A claim sends them when a held commit carries a queued user message.
  - A lost batch acknowledgement is settled as absent, landed or fenced.
  - A refused batch stops writes.
  - Without the capability nothing is held.
- **Real process:** Hosted fault gates with a kill inside each group. The Session recovers, the tools of G3's batch do not run again, no Runtime Broker request runs while a commit is held, and every queued message is answered once.
- **Contracts:** `SurfaceRegistry` and any Session Store route documentation list the new route.

## 8. Affected files

- Java:
  - `ManagedSessionStoreController`;
  - `JournalCommit`, split into the admission and per-transaction steps (respecting `ClassSizeRatchetTest`);
  - `JdbcManagedSessionStore`;
  - `ManagedSessionStoreModels` (the batch request and the `WriterGrant` capability);
  - `SurfaceRegistry`, the captured `managed-surface.txt`, and the tests in §7 (`JournalCommitBatchTest`, `JournalCommitBatchMySqlIT`, `ManagedSessionStoreControllerTest`, `SessionExternalMessageOssTest`, `ManagedSessionStoreCredentialTest`, `ManagedStoreDecompositionTest`).
- TypeScript, core:
  - `managed-session-storage.ts` (the append option);
  - `managed-session-authority.ts` and `managed-session-message-projection.ts` (passing the flag);
  - `http-managed-session-store.ts`, `http-managed-session-store-commit-batch.ts` and `http-managed-session-store-wire.ts` (holding, sending, flush points, settlement and the capability), with `http-managed-session-store.commit-batch.test.ts`;
  - `managed-session-record-sink.ts` and `managed-hook-activation.ts` (the hold option, #0 and #4).
- TypeScript, CLI:
  - `hosted-harness-session/turn.ts` (`commitAssistant` and the queued-message commit, #1 and #2);
  - `hosted-workspace-tool-turn.ts` (#5, #7) and `hosted-workspace-broker.ts` (the hook before each Broker request).

## 9. Acceptance criteria and open questions

### Acceptance criteria

- On the probe, the claim-to-first-text window of a transition with a tool makes three Store commit requests instead of eight. Its statements fall by at least the §5 estimate. No queued message is lost or answered twice.
- On H2 and MySQL, the stored journal rows equal those of sequential commits.
- The fault gates pass with a kill inside each group.
- The lab W3 rerun shows no regression in synchronized or jittered p99, and reports the improvement with its confidence.

### Open questions

1. **Turn end.** A Turn ends with the final output followed by `turn_result`. `settleTurn` is not batchable and carries a checkpoint, so holding the final output for it needs a server change and its own capability. Turn start was resolved in #21907 (§4.3).
2. **A server-side switch.** A setting that stops advertising `commitBatches` would turn batching off without a Harness deploy. It is left out: rollback is a revert. Add it if operators want it.
3. **One head update per batch.** Writing the head once at the end instead of after each transaction would save one more statement per absorbed commit. That is possible only if no per-transaction step reads `ma_session_head` from the database.

## 10. Addendum: pre-model cold and warm turn coalescing (#22879)

Production traces of cold and warm Managed Agent turns showed 25–40 serial `transactions:commit` HTTP calls before and during a turn when Hooks, MCP servers, or extensions are configured. Extending the batching mechanism above covers those pre-model chains without altering the stored journal format or weakening any crash-recovery durability boundary:

### Extended batchable operations and capability

- `JournalCommit.BATCHABLE` now also accepts `commitHookRecord`, `commitMcpRecord`, `applyExtensions.apply.prepared`, and `applyExtensions.apply.committed`, restricted to `domain.committed` records in `hook_registration`, `hook_execution`, `mcp_configuration`, `mcp_operation`, and `config_install` (with `activation.changed`, `input.accepted`, `wake.requested`, and `hosted.cleanup` still refused). None of these takes a lock beyond the Session root.
- `WriterGrant` advertises `extendedCommitBatches: true` independently from `commitBatches: true` so a newer Harness talking to an older Store falls back cleanly to single commits for these operations instead of sending an unbatchable batch.
- `CommitBatcher.beforeRequest` also exempts the pre-model read-only Store queries (`/approval:query`, `/skill-grants:query`, and `/model-config:query`), preventing pre-model metadata reads from flushing held commits prematurely. None of the three resolves a journal record that a held pre-model commit changes: approval selection and model configuration read their own rows, and a skill grant query walks the committed `config_install` chain only back to its last `active` record, while the sole `config_install` record the Harness holds is `apply.prepared`.
- `HostedHookSession`, `HostedMcpSession`, and `HostedExtensionSession` wire `broker.beforeRequest` to `authority.sendHeldCommits()` on the brokers that issue their pre-model prepare, activate, configure and dispatch calls, so those requests send the §4.2 held commits first. The hook is optional and defaults to nothing: a broker constructed elsewhere (turn cleanup, the lifecycle and configuration routes, runtime recovery, session suspension, the automation gate) does not flush, so it must not run while a commit is held.

### Pre-model groups

Only the pre-model dispatcher opts into batching Hook execution records. During tool use, a rejected dispatch must leave the child Hook intent durable, and a rejected plan settlement must leave the child's result durable. When a tool reads live approval settings, the Harness commits the assistant message before that read so a rejected tool argument write cannot roll back the message.

| Group                                      | Held                                                                                                                                                                                                                                                                     | Sent with                                                                                                                                                     | Durability boundary preserved                                                                                                           |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| G0 (cold bootstrap)                        | `applyExtensions.apply.prepared`; `hook_registration` `admitted` and `running`; `mcp_configuration` `admitted`/`intent`                                                                                                                                                  | `applyExtensions.apply.committed`; `hook_registration` `settled`; `mcp_configuration` `running`/`dispatch_started` (or Broker `beforeRequest`)                | Every Broker prepare/activate/configure call still sees its preceding journal state durable                                             |
| G0b (turn start with Hooks)                | Turn input record (`commitMessage`), pre-model `hook_execution` `__plan__` (`admitted`, `running`, and `settled` for non-blocking `SessionStart` / `InstructionsLoaded` / `UserPromptSubmit`), individual hook `admitted`/`intent`, and sequential/single-hook `settled` | First hook's `running`/`dispatch_started` (for Command/HTTP/Function hooks), Prompt Hook `hostedModelAttempt` `started`, or main `beginMainAttempt` `started` | Every hook dispatch and model request still follows a flush; lifecycle hooks (carrying `RuntimeLifecycleAuthority`) never batch         |
| G0c (Prompt Hook completion inside a Turn) | Prompt Hook `hostedModelAttempt` `output_committed` (success path inside `runTurn`)                                                                                                                                                                                      | `hook_execution` `settled` -> `__plan__` `settled` -> next hook dispatch or `beginMainAttempt`                                                                | Prompt Hook `started` remains unbatched ahead of `evaluate()` so a mid-flight crash (FG13c) cannot replay the Prompt Hook model request |
