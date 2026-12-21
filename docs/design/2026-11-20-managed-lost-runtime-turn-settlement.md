# Managed Lost-Runtime Turn Settlement

[English](2026-11-20-managed-lost-runtime-turn-settlement.md) | [简体中文](2026-11-20-managed-lost-runtime-turn-settlement.zh-CN.md)

Status: implements the #17542 follow-up deferred by [recovery from durable native terminals](2026-11-19-managed-recovery-native-terminal.md) §5. Date: 2026-11-20. No schema change, no new Harness verb, no Broker change; the fix is one passive-load arm in the Hosted Harness recovery.

## 1. Problem

When a Runtime is terminated out-of-band (idle reclaim, platform eviction, a kill that is not a host reboot) while a Turn is in flight, the Turn never settles. The control plane parks it on `managed_runtime_recovery_blocked` and re-drives the cancellation on the RECHECK cadence forever; the recovery view keeps answering `awaiting_evidence` / `operator_required` with `nextTurnAllowed=false`.

§5 of the native-terminal design located the blocker at cancellation readiness: `HarnessRuntimeRecovery.isCancellationReady` refuses a park whose Runtime execution outcome is `unknown`, and that outcome can only become known if the Broker treats the terminated generation as authoritative evidence that its executions stopped. Reading the current code shows the chain is closer to complete than §5 assumed, and identifies the one remaining link:

1. A dead lease invalidates the binding to `LOST` (`RuntimeBindingRegistry.invalidateBinding`). The local provisioner's observation of a provably absent worker returns `notFound` with `JOURNAL_LOST` evidence but **no** `WRITERS_STOPPED` evidence (`LocalProcessRuntimeProvisioner.observeDurable`).
2. The loss reclaim abandons the generation's tool executions (`JdbcToolExecutionRepository.abandonByBinding` → `ABANDONED`, terminally fenced) but **cannot release** the binding or its Runtime Sessions: release requires `hasStoppedWriters()` (loss **and** stop evidence). Stop evidence is produced only by a trusted host reboot, an operator attestation, or a clean drain — never by a same-boot out-of-band kill. This is intentional fail-closed behavior: a SIGKILL'd worker may leave orphaned tool process groups still writing the workspace, so worker-PID absence alone is not writer-stop proof (see the [shell/monitor runtime design](2026-10-03-managed-shell-monitor-runtime.md) and the [operator recovery design](2026-09-29-hosted-operator-recovery.md)).
3. Every Harness recovery load first adopts the Runtime Session (`recoverHostedRuntimeTurn` → `broker.acquire()` → `ensureBinding`). A `LOST` binding with no stop evidence reclaims to `runtime_broker_runtime_lost` and provisions no replacement, so the adopt fails and the load throws before it ever reads the executions. The control plane catches the throw and re-parks. Loop.

The escape hatch already exists but is unreachable: the Broker's status route answers a terminally `ABANDONED` record from the durable ledger **without an adopted Session** (`RuntimeBrokerService.getExecution` → `requireOwnedExecution`'s terminal arm only requires the saved binding/session rows at the same generation, which persist while the binding is `LOST`-stuck), and the cancellation machinery already accepts abandoned executions as "stopped but unobserved" and journals honest unobservable outcomes (`stopParkedRuntimeExecutions`, `settleParkedTurnCancelled`). Only the passive load's acquire-before-read ordering blocks it.

## 2. Decision

During passive takeover, `recoverHostedRuntimeTurn` can read pending execution outcomes after the Broker refuses adoption of a lost generation.

- Wrap `broker.acquire()`; on `runtime_broker_runtime_lost` (503) record the refusal and skip adoption instead of throwing. Any other acquire failure propagates unchanged.
- Read each pending execution's durable status from the Broker. A `settled` record preserves a witnessed result, including one the Harness had yet to fold into its checkpoint. An `abandoned` record preserves an unobservable outcome.
- A missing record, failed read or nonterminal state keeps the captured lost refusal. The same applies when the checkpoint contains no pending execution to look up.
- A fully accounted batch can enter cancellation settlement. Each execution keeps its own status in the recovery report. Continuation still requires a `results_ready` checkpoint with all executions settled.

No Broker, control-plane, schema, or protocol change: the durable facts the fix reads already exist, and the settlement it triggers is the existing CANCELLING-lane machinery.

## 3. Invariants preserved

- **Terminal evidence for every pending execution.** A terminal record covers only its own execution. An unknown sibling keeps the batch parked. The passive load never dispatches work against the lost generation.
- **Writer-stop still gates re-provisioning.** The binding stays `LOST`; the fix reads durable records, it does not release the binding or mint stop evidence. A replacement Runtime is still provisioned only on loss **and** stop evidence (reboot / operator / clean drain). The fix closes the infinite-settlement gap, not the writer-stop proof gap.
- **Honest outcomes.** Abandoned executions settle as the unobservable outcome the parked-Runtime settle already journals, never a witnessed cancellation.
- **Adoption discipline.** A skipped adopt acquires nothing, so no lease is owed and no compensation release runs; the non-lost acquire-failure path keeps its existing propagation and owed-adoption behavior.

## 4. Residuals

- The settled Turn's Session reads `ready` (durable native terminal, no unsettled work), but a subsequent Turn that needs the Runtime still meets `runtime_broker_runtime_lost` at admission and fails on the ordinary bounded retry budget instead of hanging. Restoring tool execution requires writer-stop evidence (operator recovery or a trusted reboot) — the documented safety posture, unchanged by this fix. Making a platform destruction attestation produce stop evidence automatically is a provisioner-specific follow-up.
- The wake-turn crash aftermath (`settleCrashedWakeTurnAftermath`) tolerates released/releasing adopt refusals on its own path; this fix changes only the passive takeover the parked-Turn recheck drives. Extending the same lost-tolerance to the wake path is a separate, symmetric follow-up if that lane is shown to wedge.
- H3 background executions are not abandoned on same-boot loss by design; this fix does not touch that rule.
- A `results_ready` park with no pending execution still returns the lost refusal on this path.

## 5. Validation

- `hosted-runtime-recovery.test.ts` covers all-abandoned and mixed settled/abandoned batches, an unknown sibling, a failed status read and a checkpoint with no pending execution.
- `DurableRuntimeRecoveryTest.aLostGenerationsAbandonedExecutionStaysReadableWithoutAdoption` (H2): a loss-only reclaim leaves the execution `ABANDONED` and the binding `LOST`; a replacement Broker process with no in-memory Session reads the abandoned record via `getExecution`, while its acquire still fails `runtime_broker_runtime_lost` and the binding stays `LOST`. The full 40-case class passes.
- `DurableRuntimeRecoveryTest.aLostGenerationsSettledExecutionStaysReadableWithoutAdoption` (H2): the same shape for the common completion — the record settles after the broker write but before the Harness fold, the process dies, the loss-only reclaim leaves `SETTLED` untouched, and a replacement Broker with no in-memory Session reads it back as `SETTLED` while acquire still fails `runtime_broker_runtime_lost`.
- A `settled` record is never re-dispatched: the passive load reads it from the durable ledger without a `reconcile` and without contacting the lost Worker, and a batch mixing `settled` with `abandoned` routes to cancellation settlement, not continuation.
- Still owed to CI: the Linux real-process Hosted/fault recovery profiles and the MySQL profile (this change is recovery-adjacent); the complete vitest suite, Checkstyle and SpotBugs. Local evidence is the focused TS file and the focused H2 class above.
