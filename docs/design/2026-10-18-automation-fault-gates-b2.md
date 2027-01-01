# Hosted automation fault gates FG11b, slice 2: Harness-side store faults

[English](2026-10-18-automation-fault-gates-b2.md) | [简体中文](2026-10-18-automation-fault-gates-b2.zh-CN.md)

## Problem and scope

Issue #14446 is Stage F round FG11 of #12380. FG11b gates store failures.
Slice 1 (#14551, [design](2026-10-18-automation-fault-gates-b.md)) gated
the Spring-side ledger writes. This slice gates the **Harness-side half**:
the journal commits the Harness sends the Session Store for an automation
operation.

The property under gate: when a journal commit of an automation operation
fails or its answer is lost, the Harness never writes that Session again
until it is reloaded. The caller gets a retryable answer, never a refusal.
On the reloaded Session, the same operation completes once: one run chain
and one model Turn for a fire, and one revision for a definition change.

Five cases ship, all in one boot, in a third method of
`HostedAutomationFaultGatesIT`, `fg11bHarnessStoreFaultsNeverRunTwiceOnMySql`:

| Case                            | Injection                                                                                                | Expect                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------- | -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `store-transport`               | The store commits a manual run's first revision, and its answer to the Harness is lost on the connection | The store client's bounded retry sends the same command again. The store answers it as the commit it holds, and the fire goes on: the manual run answers `202` at once, the commit is seen twice and committed once, with one run chain and one model Turn, and no restart                                                                   |
| `store-transport-before-commit` | Every attempt of a manual run's first revision drops on the store connection before reaching the store   | `503 automation_operation_unknown` after the store client's three attempts (`STORE_ATTEMPTS`). Nothing reaches or commits to MySQL, and the Session keeps the append unsettled instead of latching (#14570). Once the transport recovers, retrying the same key settles against the durable head (`absent`) and fires once without a restart |
| `revision-1`                    | MySQL refuses the journal commit of a manual run's revision 1 (the claim)                                | `503 automation_operation_unknown` after the store client's three attempts. Nothing is committed. After #14570, once the refusal drops, the same key settles against the durable head and fires the same run once without a restart                                                                                                          |
| `revision-2`                    | MySQL refuses revision 2 (the dispatch, with the input and the wake)                                     | The same, with the claim committed and left at `intent`. Once the refusal drops, the replay completes revision 2: `:1` and `:2` once each, one accepted input, one model Turn                                                                                                                                                                |
| `projection`                    | MySQL refuses the `schedule` mirror's projection of an update, inside the journal commit's transaction   | `503 automation_operation_unknown`. The revision rolls back with the projection: neither the journal nor the mirror moves past revision 1. After a cold restart, the retry under the same key commits revision 2 once, and the journal and the mirror agree                                                                                  |

Every case ends with the tenant holding no `skipped` or `unknown`
occurrence.

## Current state

- **Commits.** The Harness commits each journal transaction through its
  HTTP store client (`http-managed-session-store.ts`). An uncertain failure
  is retried up to three attempts in all: a 429 or 5xx, a transport error or
  a timeout. The retry sends the same command id, and the store answers a
  command it already holds with that commit's receipt.
- **The write latch.** When a commit still fails, the Session's authority
  records the failure (`writeFailure`, `managed-session-authority.ts`).
  Every later command answers `ManagedSessionWritesStoppedError` until the
  Session is loaded again. It cannot know whether the records landed.
- **What the caller sees.** The automation route answers a store failure
  `503 automation_operation_failed`. Spring's client treats every Harness
  5xx as an ambiguous outcome, so the public routes answer
  `503 automation_operation_unknown` ("retry the same key"). A manual run's
  occurrence stays `firing`, and the scanner re-drives it.
- **The projection.** The `schedule` mirror is projected inside the store's
  journal-commit transaction (`ManagedExtensionRecordStore` →
  `AutomationLedgerStore.projectSchedule`), so a refused projection refuses
  the commit.

## Gate ledger

Ground truth is the Session journal (`ma_session_journal_tx`), the
records and the mirror (`ma_session_record`, `ma_schedule`,
`ma_schedule_occurrence`), the writer generation (`ma_session_head`), the
store relay's commit log and the model stub's prompts.

The refusals are slice 1's tenant-fenced triggers, now on
`ma_session_journal_tx` and `ma_schedule`. Each records what it refused
(the command id, or the definition revision), so a case checks that every
attempt was the same commit and that at least three were made.

## Fixture design

- **Store relay.** Only this method puts a `HostedLifecycleRelay` between
  the Harness and the Session Store (`session-store.base-url`). It records
  every commit's command id, drops the store's answer to an armed command
  after the store committed it (`store-transport`), or closes the
  connection before forwarding to the store on every attempt
  (`store-transport-before-commit`).
- **Cold restart.** The Harness is SIGKILLed and started on the same port
  with a fresh HOME. The Spring writer lease is 15 s for this method, so the
  dead writer's lease lapses quickly. The next request that reaches the
  Session reloads it, which is the case's own retry or the scanner's
  re-drive. The case checks that a new writer generation holds the Session.
- **Retry until accepted.** After the restart, the case retries the same
  request under the same key until it answers `202`. Before the lease
  lapses, the cold Harness's load is refused, and the public route answers
  that as the retryable `503 managed_session_writer_conflict` (see
  Findings). Any other refusal, including a bare 409, fails the case.
- **Teardown.** It drops each trigger on its own, so one failing drop
  leaves none of the others on the shared fork's schema. Then it drops the
  refusal table.

## Findings

- **A self-healing Harness conflict crosses as a retryable 503.** Right
  after a Harness restart, the public manual-run route used to answer
  `409 managed_session_writer_conflict` until the dead writer's lease
  lapsed. The update route relays through the same translation
  (`ManagedAutomationService.translate`). The scanner re-drives the code
  because it is not one of its definitive refusals, so a manual run was
  never lost, but a client reading the 409 as final stopped, and nothing
  else re-drives a definition update. The public automation routes now
  cross the Harness conflicts that heal on their own — a dead
  predecessor's writer lease, a busy or briefly unavailable Workspace, a
  closing Session — as the retryable 503 that keeps the code, the way the
  channel routes answer them. Every other 409 keeps its class. The gate
  pins the answer: it accepts only `202` or `503`.

  A same-key manual-run retry inside the occurrence's defer window answers
  the class the recorded failure implies — the retryable 503 for a
  transient or lost answer, the same 409 for a final refusal — without
  spending an attempt once the first re-drive has been spent; the scanner
  owns the next fire. The first retry after a lost answer still re-drives,
  so the gate's second send reaches `202`.

## Mutation witnesses

Each witness was run against its own case alone and restored byte for
byte.

| Witness | Mutation                                                                                                           | Red at                                                                                                                                      |
| ------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| c1      | The Harness keeps writing a Session after a commit it could not confirm (bundle patch of the `writeFailure` latch) | `revision-1`: once the refusal dropped, the same key answered `202` without a restart                                                       |
| c2      | The `schedule` projection's failure is swallowed, so the journal commits without it                                | `projection`: the update committed revision 2 to the journal while the mirror stayed at 1, and answered `automation_projection_unavailable` |
| c3      | The store no longer answers a command it holds as that commit                                                      | `store-transport`: the lost answer was not absorbed; the manual run answered `503`                                                          |
| c4      | A claim whose answer is unobtainable is given up at once (`MAX_FIRE_ATTEMPTS` 1)                                   | `revision-2`: the occurrence settled `unknown` after the first failure, and the retry was answered with it instead of a re-drive            |
| c5      | The store client's bounded uncertain-error retry is cut off after one attempt (`attempt >= 0` in the CLI bundle)   | `store-transport-before-commit`: fewer than `STORE_ATTEMPTS` (3) pre-commit transport attempts were recorded (`2 < 3`)                      |

## Budget

The method measured 62.1 s, 72.4 s and 71.6 s locally on JDK 21 +
MySQL 8.4.6, with three cold restarts. It is budgeted at about 145 s (2×
the heaviest run), composed onto `main`'s fork budget at push time: the
healthy sum moves from 4888 s to 5033 s and the fork from 5498 s to
5643 s. Fork + 600 s = 6243 s stays inside the Verify step's 105 minutes,
so no step or job ceiling moves.

## Acceptance

- `mvn -DskipTests test-compile checkstyle:check` clean.
- All three test methods green locally on JDK 21 + MySQL 8.4.6, and every
  witness red before merge.
- `scripts/tests/hosted-process-ci.test.js` green with the fork budget
  composed.
- The five cases share one `@Test`, so a first red names one case and the
  cases after it never run. Re-run each with `-Dqwen.fg11b.case=<case>`.
- This design ships in both languages with matching structure.

## Open questions

- Resolved by `store-transport-before-commit` (carried by #15750): a store
  transport failure before the store sees the commit on every attempt is
  now gated in `fg11bHarnessStoreFaultsNeverRunTwiceOnMySql` (measured
  18.7 s warm focused / 23.9 s cold-schema, and 31.9 s / 34.2 s across
  all five cases on Linux JDK 21 + MySQL 8.0.46; booked alongside
  `revision-race-timeout` at +62 s total on the Hosted fork). Consistent
  with #14570, the Session keeps the append unsettled instead of latching,
  so retrying the same key after transport recovery settles against the
  durable head (`absent`) and fires once without a restart.
