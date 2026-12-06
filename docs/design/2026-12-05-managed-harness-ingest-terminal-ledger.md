# Managed Harness Ingest Terminal Ledger

[English](2026-12-05-managed-harness-ingest-terminal-ledger.md) | [简体中文](2026-12-05-managed-harness-ingest-terminal-ledger.zh-CN.md)

Status: implemented with this design, 2026-12-05. Current-state claims are checked against `main` at `65ff511cec`. This is item A0 of #19232, the follow-up to the measurement in #19230. It builds on [event ingest](2026-11-27-managed-harness-event-ingest.md) and composes with ingest admission adoption (B1, design in #19233).

## 1. Problem and current state

The SDK's `HostedHarnessClient` keeps an in-memory admission ledger, `activePrompts`, with one entry per Session. `submitTurn` registers the prompt there before `POST /session/:id/prompt`. When a later `submitTurn` finds an entry for a different prompt, it first sends `GET /session/:id/status` and clears the entry only if the Harness answers that nothing is running.

Only `observeEvent` removes an entry for a finished Turn, and only `HarnessEventStream` calls it, on a `turn_complete` or `turn_error` read from the Harness event stream. A Turn delivered by event ingest never opens that stream: the Harness pushes its events to `HarnessEventIngest`, which settles the Turn in SQL and tells nobody else. So every resident ingest Turn after the first one on a Session sends a status probe before its prompt.

In pull mode each probe is one more exchange through `ma_harness_request`. On the Harness, the status route first waits up to 2 s for `session.active.settling` and then runs `inspectHostedRecovery`, which scans the whole journal. In the #19230 run at 32/s, the cumulative status time was 89.99 s of the 101.66 s P95 between worker start and the first prompt enqueue. A probe that times out after 30 s is reported as "Hosted Harness session already has a running turn", retried, and probes again. Even at 15/s the probe cost 95 ms at P95.

## 2. Goals and scope

### Goals

- A steady-state resident ingest Turn sends no status probe before its prompt, whether the previous Turn on the Session was settled by this control-plane instance or by another one.
- The probe stays wherever the previous Turn's outcome on the Harness is unproven.
- The prompt that now follows directly after a settled Turn is not refused only because that Turn's cleanup is still running.

### Non-goals

- Recording a lost admission (B1), the exchange deadline (A1), Harness request expiry or pusher backoff (A2).
- Changing the stream-mode ledger, the probe's fail-closed rules, or the protocol and schema.

## 3. Design decisions

| Decision           | Choice                                                                                                                               | Rationale                                                                                                                                                                  |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Local notification | `HarnessEventIngest` calls `HarnessConnector.observeTerminal(tenant, session, writerId, promptId)` after it records a terminal event | The ingest writer ID is the Harness boot ID, which names the pool channel whose client holds the entry.                                                                    |
| Ledger update      | A public `HostedHarnessClient.observeTerminal(sessionId, promptId)` that runs the same bin-locked update as `observeEvent`           | A terminal event is the same fact whichever transport delivered it, so the existing replay rules (`terminalPromptIds`) keep holding.                                       |
| Cross-instance     | Before `submitTurn`, a leaf connector whose client holds another prompt's entry asks SQL whether the Harness settled that prompt     | A push may reach any control-plane instance. One indexed read replaces one Harness exchange and a journal scan.                                                            |
| Proof              | The prompt's Turn has a terminal public event with a non-null `source_key`                                                           | Only events recorded from the Harness journal carry a source key; Java's own `turn.failed` and `turn.cancelled` have none. `hasNativeTerminal` already uses the same rule. |
| Unproven outcome   | Keep the entry, so `submitTurn` probes as today                                                                                      | A Turn Java failed (for example `hosted_harness_unavailable_after_admission`) may still run on the Harness.                                                                |
| Cleanup handoff    | `POST /session/:id/prompt` waits up to 2 s for `session.active.settling` before refusing with `hosted_turn_active`                   | The status probe used to absorb this wait. The terminal event is committed before cleanup ends, so the next prompt can arrive during it.                                   |

## 4. Design

### 4.1 Single instance

1. The pusher posts the batch that ends with `turn_complete` or `turn_error`. `HarnessEventIngest.record` settles the Turn and returns true.
2. `HarnessEventIngest` calls `observeTerminal(tenantId, sessionId, request.writerId(), turn.promptId())`. `SdkHarnessBoundary` forwards it. `HarnessPoolConnector` passes it to the leaf connector of each channel whose owner boot equals the writer ID; there is at most one.
3. The leaf calls `HostedHarnessClient.observeTerminal(sessionId, promptId)`. The Harness Session ID equals the managed Session ID.
4. Under the `activePrompts` bin lock, the client records `terminalPromptIds[sessionId] = promptId` and removes the entry if it names that prompt. A different prompt's entry stays.

The next `submitTurn` on the Session finds no entry and sends the prompt at once. The notification runs after the ingest's own SQL writes and changes only memory.

### 4.2 Another instance settled the Turn

When the push lands on another instance, the dispatching instance's client keeps the entry. `QwenHostedHarnessConnector.doSubmit` runs `retireSettledPrompt` before `submitTurn`:

1. Read `client.activePromptId(sessionId)`. Stop if there is none or it is the prompt being submitted (a retry).
2. Call `isHarnessSettledPrompt(tenantId, sessionId, previousPromptId)`:

   ```sql
   SELECT e.source_key IS NOT NULL FROM ma_turn t
     JOIN ma_public_event e ON e.tenant_id = t.tenant_id AND e.session_id = t.session_id
      AND e.turn_id = t.turn_id
    WHERE t.tenant_id = ? AND t.session_id = ? AND t.prompt_id = ?
      AND e.stream_kind = 'SESSION' AND e.is_terminal = 1
    ORDER BY e.sequence_id DESC LIMIT 1
   ```

   On MySQL 8.4 the plan resolves the Turn through `uk_ma_turn_prompt_id` as a constant, then reads that Turn's range of `idx_ma_event_turn` and keeps the newest terminal row. The check therefore costs one index range over the previous Turn's events, in place of a Harness exchange and a full journal scan.

3. If it answers true, call `client.observeTerminal(sessionId, previousPromptId)`. Otherwise leave the entry, and `submitTurn` probes as today.

The rule also covers stream mode, for example a Turn whose stream broke and that another instance then settled.

### 4.3 Harness prompt route

`admitPrompt` runs a same-identity replay and the quiescing check first, as before. Before refusing a different prompt with `hosted_turn_active`, it now awaits `session.active.settling`, if set, for at most `HOSTED_SETTLING_WAIT_MS` (2 s). It then re-enters once with the wait spent, so every check runs again on the current state. A running Turn that is not settling is refused at once. The status route and the prompt route share the wait through `awaitHostedSettling`.

## 5. Changes

- `sdk-java/.../HostedHarnessClient.java`: `observeTerminal` and `activePromptId`. `observeEvent` delegates to the same ledger update.
- `contracts/.../HarnessConnector.java`: default no-op `observeTerminal(tenantId, sessionId, bootId, promptId)`.
- `contracts/.../TurnExecutionStore.java`, `persistence/.../AgentTurnExecution.java`, `ManagedAgentReadEntries.java`: `isHarnessSettledPrompt`.
- `control-plane/.../HarnessEventIngest.java`: notifies the connector after recording a terminal event.
- `adapters/.../SdkHarnessBoundary.java`, `HarnessPoolConnector.java`, `QwenHostedHarnessConnector.java`: routing and `retireSettledPrompt`.
- `cli/.../hosted-harness-session/turn.ts`, `observation-routes.ts`, `session-state.ts`: the prompt route's settle wait and the shared helper.

No protocol, schema or configuration change. The published SDK client gains two additive public methods, `observeTerminal` and `activePromptId`; no existing signature changes.

## 6. Failure and race semantics

| Window                                                        | Outcome                                                                                                                                       |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| A late 202 for the same prompt arrives after the notification | The 202 arm finds no entry and replants nothing, as after a streamed terminal event.                                                          |
| A same-identity retry after the terminal event                | `terminalPromptIds` marks its journal replay as owing no terminal event, so the replay plants no marker, as in stream mode.                   |
| The notification is lost (crash, channel just closed)         | The entry stays. The next submit's SQL check retires it, or the probe runs as today.                                                          |
| The previous Turn was failed by Java while the Harness ran it | No Harness-sourced terminal event exists, so the probe runs as today.                                                                         |
| The previous Turn's events were pruned below the replay floor | No proof, so the probe runs as today.                                                                                                         |
| The prompt arrives during cleanup that ends within 2 s        | Admitted once cleanup ends.                                                                                                                   |
| Cleanup takes longer than 2 s                                 | Refused with `hosted_turn_active` after the wait. The SDK releases the marker it planted and the dispatcher retries, as for any busy refusal. |

With B1, an adopted admission's terminal event goes through the same notification, so the entry that a late 202 left behind is retired too.

## 7. Compatibility and rollout

- **Mixed control-plane versions.** An old instance does not notify or check SQL; its next submit probes as today.
- **Mixed Harness versions.** An old Harness refuses a prompt during cleanup at once. The SDK releases the marker it planted, and the dispatcher retries. This costs a retry, not correctness.
- **Rollback.** No state is persisted.

## 8. Validation plan

- **SDK** (`HostedHarnessClientTest`): a terminal event observed for another prompt keeps the entry; one for the entry's prompt, even in upper case, retires it, and the next prompt is sent without a status request.
- **Ingest** (`HarnessEventIngestTest`, and `HarnessEventIngestMySqlIT` on MySQL 8.4): the terminal batch notifies once with the writer ID and prompt ID, and a non-terminal batch does not; `isHarnessSettledPrompt` is true only after a Harness terminal event, false for another tenant, and false for a Turn Java failed.
- **Connectors**: `HarnessPoolConnectorTest` routes the notification only to the matching boot. `QwenHostedHarnessConnectorTest` retires a proven entry before `submitTurn`, keeps an unproven one, and never checks SQL for the prompt being submitted.
- **Harness** (`hosted-harness-session.runtime-cleanup.test.ts`): a running Turn refuses the next prompt at once; cleanup longer than the wait refuses it after about 2 s; cleanup that ends during the wait admits it.
- **Benchmark**: rerun the #19230 15/s control and 32/s workload, and count `GET /session/:id/status` exchanges per Turn before prompt enqueue.

## 9. Acceptance criteria

- A steady-state resident ingest Turn issues no `GET /session/:id/status` before `POST /session/:id/prompt`, on one instance and across instances.
- Pre-enqueue status time in the #19230 workloads drops to about zero.
- A Turn whose Harness outcome is unproven still gets the fail-closed probe.
- No new refusal while the previous Turn's cleanup finishes within 2 s.
