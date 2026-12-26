# Hosted automation fault gates FG11c, slice 2: Spring crashes and the scanner lease

[English](2026-10-19-automation-fault-gates-c2.md) | [简体中文](2026-10-19-automation-fault-gates-c2.zh-CN.md)

## Problem and scope

Issue #14446 is Stage F round FG11 for the automation domains `schedule` and
`automation_run`. Slice 1 (merged as #14601) gated Harness-process crashes:
the three SIGKILL points on a run's revisions, all on the packaged stack.
This slice covers the cells that live in Spring, where the scanner and its
lease run:

| Case                           | Injection                                                                                                                                                                                                                                                                          | Expected                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `spring-kill-before-answer`    | The occurrence is `firing`, the Harness has committed the run, and the fixture holds the answer before Spring settles it; SIGKILL the Spring child. Restart it.                                                                                                                    | The re-driven fire reuses the committed `arun_` identity: one committed `automation_run` and one accepted input, with the occurrence `fired` exactly once. The kill drops the Harness Session, so the wake turn may be aborted and its Turn count is not asserted.                                                                                                                        |
| `spring-kill-before-watermark` | The answer landed (revision 2 committed) and the fixture parks `advanceWatermark`; SIGKILL the Spring child, then restart.                                                                                                                                                         | No second fire for the same slot. The watermark catches up and the ledger holds one run chain. The wake turn may be aborted by the kill, so its model Turn is not asserted here.                                                                                                                                                                                                          |
| `two-scanner-race`             | Two Spring children on one MySQL and tenant, with one due slot, both ticked.                                                                                                                                                                                                       | The ledger deduplicates: one occurrence, one committed `automation_run`, one model Turn.                                                                                                                                                                                                                                                                                                  |
| `stale-lease-takeover`         | Scanner A claims the schedule lease (4 s test lease) and parks inside the fixture's `HoldStore.recordOccurrence`; after the lease expires on MySQL's clock, scanner B claims a higher fence and also parks before `recordOccurrence`; scanner A is released first, then scanner B. | Scanner A's stale `recordOccurrence`, `advanceWatermark`, and `release` writes are all fenced by `(lease_owner, fence)`: zero occurrences, scanner B's lease and NULL watermark remain intact, and zero Harness/model calls occur before scanner B releases. Scanner B then records, fires, settles, advances the watermark, and releases cleanly once under its higher fence (`#15750`). |
| `parked-tool-harness-kill`     | The wake turn is parked on a Runtime `run_shell_command` tool call; SIGKILL the Harness child.                                                                                                                                                                                     | Delivered in slice 1 (`HostedAutomationFaultGatesIT.fg11cParkedToolHarnessKillNeverReplaysOnMySql`, `#15750`), which already wires the durable local-process Runtime Broker and tool-call model stub.                                                                                                                                                                                     |

The live-run reconcile case ("a wake turn is live past its first transcript
write, drive `reconcile_run` through an overlap-`skip` slot, the run stays
`running`") is already pinned by #14480's route test and is not repeated.

## What the gate pins

At most one run and one committed input per occurrence, and one model
Turn wherever the wake turn completes, plus one committed
`automation_run` for the slot. A Spring process
that dies mid-fire must not produce a second run on restart. A run whose
wake turn settled must settle from the journal's `turn.settled`, never as
`failed`/`outcome_unknown`, even when the settling process died before
writing revision 3.

In addition to deduplication, `stale-lease-takeover` (`#15750`) directly
stages a lease expiry and takeover between two live Spring children so the
store's `(lease_owner, fence)` fencing predicates on `recordOccurrence`,
`advanceWatermark`, and `release` are exercised end-to-end on real MySQL.

## Fixture

FG7c already provides the out-of-process Spring fixture this slice needs:
`HostedChannelCrashFixtureMain` boots the application in a child JVM,
publishes `ready.json` with its internal and control URLs, and
`HostedChannelProcessCrashIT` kills it with `destroyForcibly()` and starts a
fresh generation on the same ports.

This slice reuses that shape with an automation fixture main, and adds:

- **Automation enabled.** `--qwen.managed-agent.automation.enabled=true`
  with a test-scaled `scan-delay`, `lease` and `late-tolerance`; the
  scanner is `AutomationScanner`, scheduled on `managedAutomationScheduler`.
- **A fire hold.** The fixture wraps `HarnessConnector` in a
  `BeanPostProcessor` and parks `runAutomationOperation` after the Harness
  commits, so the answer is lost while the run is durable. A test-side proxy cannot express this window:
  relaying the Spring-to-Harness connection breaks its streaming channel,
  so the warm turn never completes.
- **A watermark hold.** For `spring-kill-before-watermark` the fixture
  registers a primary `AutomationLedgerStore` whose `advanceWatermark`
  parks on a latch. A schedule-row lock cannot express this window: the
  settle's `HELD` proof reads the same row, so an outside lock blocks the
  occurrence write too and the crash point never arrives.
- **A record-occurrence hold.** For `stale-lease-takeover` (`#15750`),
  `HoldStore` also parks `recordOccurrence` on a one-shot latch controlled by
  `/control/arm-record`, `/control/record-reached`, and
  `/control/release-record`, and the fixture accepts optional `FG11C_LEASE`,
  `FG11C_SCAN_DELAY`, and `FG11C_LATE_TOLERANCE` overrides while using a
  virtual-thread executor on the control server so a parked `/control/scan`
  never blocks release or status queries.
- **Two children.** `two-scanner-race` and `stale-lease-takeover` start two fixture JVMs against the
  same MySQL and tenant, both pointed at the same Harness. Only the first
  binds an internal listener; the second runs with that listener off and
  advertises the first child's session-store URL, which is the store the
  session was created against.

## Ledger

The facts come from the Session journal, the run records
(`ma_session_record.task_state`), `ma_schedule_occurrence` and
`ma_schedule` (watermark and lease), plus the model stub's prompts.

## Mutation witnesses

Each witness runs alone against its own case and is restored byte for byte.

| Witness | Mutation                                                                                                                                                                      | Expected red at                                                                                                  |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| s1      | `automationRunId` gains a per-call nonce, so a re-drive derives a new run id                                                                                                  | `spring-kill-before-answer`: a second run chain beside the re-driven one                                         |
| s2      | `CronSlots.occurrenceKey` gains a per-call nonce, so the two scanners derive different slots                                                                                  | `two-scanner-race`: two occurrence rows and two run chains                                                       |
| s3      | Removed with the earlier deferral; `parked-tool-harness-kill` is now gated by slice 1 witness `c4` (`settleCrashedWakeTurnAftermath` skipping the parked-Runtime stop branch) | `parked-tool-crash`: parked Runtime shell process stays alive                                                    |
| s4      | `JdbcAutomationLedgerStore.recordOccurrence` drops `AND s.lease_owner = ? AND s.fence = ?`                                                                                    | `stale-lease-takeover`: `stale scanner A inserted no occurrence` (`expected: 0` fails before scanner B releases) |

Each witness this slice runs (`s1`, `s2`, `s4`) was run against its own case
alone and went red at its site above; `s3` records slice 1's `c4` and is not
re-run here. The first s2 candidate — forcing the lease claim's free-lease
predicate true — stayed green: both scanners then claim, but the run id
derives from the same occurrence key, so the ledger still holds one chain.
The witness therefore targets the occurrence key, which is what makes the
loser's write a second row.

## Budget

Recorded when this slice landed; the paragraph below carries the current
totals. The class then ran five tests — the fixture smoke, the fire path,
and the three windows — in one fork with one Harness and up to two Spring
children. The whole class measured 262.0 s locally on JDK 21 + MySQL 8.0.46,
budgeted at 524 s (2x): `main`'s healthy sum 6985 s to 7509 s, the Hosted
fork 7585 s to 8109 s with the method's 600 s ceiling, the Verify step 137
to 146 minutes, and the job ceiling 230 to 239 minutes.

`parked-tool-harness-kill` and `stale-lease-takeover` are now delivered
under `#15750` (measured on Linux JDK 21 + MySQL 8.0.46 at 38.96 s / 41.31 s
in `HostedAutomationFaultGatesIT` and 34.21 s / 34.94 s in
`HostedAutomationSpringCrashIT`). Together they add 153 s (2× the 76.25 s
slower combined sample), moving `hostedForkHealthySeconds` from 13123 s to
13276 s, the Hosted fork from 14023 s to 14176 s, and the Verify step
ceiling from 244 to 247 minutes (job ceiling unchanged at 360 minutes,
setup allowance 23 minutes).

## Acceptance

- `mvn -Pmysql-integration -DskipTests test-compile checkstyle:check` clean,
  and `checkstyle:check@runtime-broker-checkstyle` clean on this tree.
- Each implemented case green on JDK 21 with a real MySQL, selected with
  `mvn -Phosted-automation-gates -Dit.test=HostedAutomationSpringCrashIT#<method>`
  `failsafe:integration-test`; the whole class green.
- Every witness red at the site the table names, restored byte for byte.
- `scripts/tests/hosted-process-ci.test.js` green with the composed budget.
- This design is delivered in both languages with matching structure.

## Open questions

- Whether a crashed scanner should reconcile on boot rather than on the next
  due slot is #14116's scope, not this slice.
- The controlled stale-lease takeover question is resolved by
  `fg11c2StaleLeaseTakeoverFencesFirstScannerOnMySql` (`#15750`) using the
  test-only `HoldStore.recordOccurrence` latch without adding any production
  pause seam.
