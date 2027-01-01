# Hosted SSE gap fault gates (FG6e)

[English](hosted-sse-gap-fault-gates.md) | [简体中文](hosted-sse-gap-fault-gates.zh-CN.md)

## Problem and scope

Issue #12872 requires public and WebShell event streams to survive a disconnect
during a Hosted tool turn. D3 already implements durable replay; FG6e adds a
real-process gate with a packaged Harness, Workspace Edit worker and
MySQL/MariaDB. Disconnecting an observer must not cancel the tool or replay the
Prompt. Rejoining observers must receive each persisted event exactly once.

The public GET stream resumes with `Last-Event-ID`, which takes precedence over
`after`. The WebShell POST stream uses its existing `afterSequence` body field.
Both cursors refer to the last received SSE `id`; their event projections differ.
No protocol or production behavior change is proposed.

## Test boundary

Public Workspace Turn admission remains unavailable. Reuse the existing private
Hosted Workspace fixture rather than enable it for this test. A test-only Java
relay reads the real private stream through `HostedHarnessClient`, applies the
production `HarnessEventProjector`, and commits those projections through
`appendPublicEventIfAbsent`, preserving the original Prompt and source identity.
The regular SQL sequence allocation, identity derivation, after-commit event hub,
public/WebShell controllers and SSE services remain in the exercised path.

The relay does not invent tool or terminal events. It does not prove public Turn
admission, coordinator batching, or public Turn status transitions. Those remain
outside this slice. A fixture-local trusted principal supplies the saved
Workspace reader identity; the production authorization checks still run.

## Scenario

1. Open both event streams and start one real private Hosted Edit.
2. After backup preparation, create `proof.txt.read-gate` before forwarding start.
   The worker imports `hosted-file-read-gate.mjs`; its native Edit read writes
   `proof.txt.read-entered` and waits before calling the original reader. Require
   that marker and the regular file still containing `x`. Wait for both observers
   to receive creation and the committed in-progress tool update (ids 1–2), then
   disconnect them while the private Turn is active and no effect has completed.
3. Remove the read gate. With both observers disconnected, require one `x` to `xx`
   effect and a successful original execution and private Turn. The relay commits
   the real final assistant message, then holds the real terminal event before
   committing its projection. The public ledger includes the committed completed
   tool update and final assistant message (ids 3–4), followed by the held terminal
   (id 5). The two lifecycle updates retain the same model call and Item identity.
4. Reconnect each observer from its own last received id. Give the public request
   a conflicting `after=0` to pin header precedence. Wait until both catch up to
   the durable watermark, then commit the held terminal on those same connections.
5. Compare each original prefix plus resumed suffix with the complete durable
   sequence and its JSON projection. Require consecutive ids, exact payloads,
   one successful terminal, expected text and private tool records, the original execution
   identity, one dispatch/effect, no cancellation and released storage ownership.
   The transcript materializes one completed tool Item; its control events exclude
   text and tool updates already represented by Items.

All waits and HTTP calls are bounded. On failure the driver closes its streams
and listeners; the parent fixture owns worker teardown. Cleanup must terminate
and reap only fixture-owned workers without releasing an uncertain Edit merely
to unblock it. Assertion-failure cleanup coverage remains a #13124 follow-up.
Keep the existing normal and FG6a–FG6d gates intact.

## Implementation and validation

Extend `HostedWorkspaceToolTurnIT` with a dedicated SSE driver and test-only Java
relay/probe. The existing Hosted MySQL CI selection includes the additional test.
Keep the fake model deterministic; no real credentials or model are needed.

Attempt the global CLI baseline first, recording any inability to enter its
private Hosted profile. Validate the packaged local artifact against real SQL,
then run build, typecheck, focused tests and Checkstyle. Independently inspect
SQL identities, sequence and terminal counts rather than trust the driver alone.

Remove covered replay guards one at a time while keeping the gate unchanged:
ignore either resume cursor, corrupt either stream’s replayed SSE id, or replace
the SQL cursor’s strict `>` boundary with `>=`. Each
mutation must fail a behavioral assertion; infrastructure failures do not count.
Restore source and runtime artifacts before final verification. Read the entire
diff in open-ended and reverse audits until two consecutive rounds are clean;
after round five accept only Critical fixes.

Browser UI reconnection, replay pagination, retention/resync, slow-consumer overflow, process crash
recovery, automatic continuation, Shell/provider controls and native Windows
execution validation are outside this slice. The read barrier uses regular files;
the current process fixture still relies on POSIX process cleanup. D3's existing
tests continue to cover its broader replay contracts. No unresolved design question remains.

## Public Workspace Turn admission gate (#15750 follow-up)

Once public Workspace Turn admission (`POST /v1/agents`, `POST /v1/agents/sessions`,
`POST /v1/agents/sessions/{sessionId}/events` with `workspace-files-enabled=true`)
landed on `main`, the residual Stage F cell carried over in #15750 required driving
the same FG6e SSE-gap scenario through real public Workspace Turn admission,
`HarnessCoordinator` event projection and batching, and public Turn status
transitions without any test-only event relay.

`HostedWorkspaceToolTurnIT.publicWorkspaceTurnAdmissionResumesDisconnectedObserversOnMySql`
(backed by `HostedPublicWorkspaceSseGapGateSupport` and `HostedStreamGapSupport`) gates
that end-to-end path alongside the preserved private-relay case:

1. Boot Spring with real MySQL, `hosted-workspace-files/1`,
   `workspace-files-enabled=true`, an embedded durable Runtime Broker whose
   worker imports `hosted-file-read-gate.mjs`, a loopback Broker proxy that arms
   `proof.txt.read-gate` right before forwarding `start` while recording Broker
   operations, a deterministic fake OpenAI server, and the packaged Harness in
   pull-work mode.
2. Create the AgentDefinition and saved-Workspace Session via public HTTP routes,
   open both public (`GET /v1/agents/sessions/{id}/events?stream=true`) and
   WebShell (`POST /api/agent/web-shell/v1/events/stream`) SSE observers through
   `session.created`, and admit a Turn through `POST /v1/agents/sessions/{id}/events`.
3. Once `proof.txt.read-entered` appears, assert `proof.txt` still contains `x`,
   the public Turn status (`GET /v1/agents/sessions/{id}/turns/{turnId}` and
   `ma_turn`) is `running`/`RUNNING`, `ma_tool_execution` is `EXECUTING`, and both
   observers have received the coordinator-persisted `in_progress`
   `item.tool_call.updated` frame. Abort both SSE connections and capture their
   cut sequences after both readers stop.
4. Remove `proof.txt.read-gate` while the fake model holds the second inference
   response. Assert the Edit runs once (`proof.txt` becomes `xx`),
   `ma_tool_execution` settles to `SETTLED`/`success` with the same
   `execution_call_id` and `dispatch_generation = 1`, `HarnessCoordinator`
   commits the `completed` `item.tool_call.updated` row while both observers are
   disconnected, and the public Turn remains `running` with no `turn.completed`
   row yet.
5. Reconnect the public observer with `Last-Event-ID: <cutAt>` plus conflicting
   `after=0` and the WebShell observer with `afterSequence: <cutAt>`. Confirm
   both resume strictly at `cutAt + 1` and catch up through the durable completed
   tool update while the Turn is still `running`.
6. Release the fake model's second response (two assistant text delta chunks plus
   `stop`), wait for the public Turn to transition to `completed`/`COMPLETED`,
   and confirm both already-reconnected observers receive the coalesced live-tail
   `item.output_text.delta` and `turn.completed` frames on those same connections.
7. Assert contiguous `1..N` sequences matching `ma_public_event` byte-for-byte
   across both surfaces, unique non-blank coordinator `source_key` values on
   Harness-projected events, matching public JSON events and WebShell transcript
   materialization (`coveredSequence == lastSequence`, one completed `tool_call`
   item, expected assistant text, control events excluding item deltas), clean
   public Session close (`acquire`/`prepare`/`start`/`release` = 1, `cancel` = 0,
   `ma_runtime_session` `RELEASED` with `execution_storage_id = NULL`), untouched
   decoy workspace, and exactly two model calls.

Three single-guard mutation witnesses confirm the new gate fails on regressions:
ignoring `Last-Event-ID` in `PublicAgentController.parseSequence`, ignoring
`afterSequence` in `WebShellAgentController.stream`, and weakening
`sequence_id > ?` to `sequence_id >= ?` in `AgentEventJournal.findEvents`.
The shared `hosted-harness-mysql` fork budget moves by `19 s` (`2x` the
measured `9.3 s` slower warm Linux sample on JDK 21 + MySQL 8.0.46) to `14357 s`
(`hostedForkHealthySeconds = 13457`), with the Verify step ceiling at `250 min`
and the job ceiling kept at `360 min` (`20 min` setup allowance).
