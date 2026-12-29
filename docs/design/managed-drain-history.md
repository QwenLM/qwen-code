# S5.3: Tool history across a drain retry

[English](managed-drain-history.md) | [简体中文](managed-drain-history.zh-CN.md)

## Gap and scope

Both receipt tests cleared the event log before retrying cleanup and did not reread the settled tool result. Extend only these synthetic H2 cases, not Harness attachment, writer handoff or provider evidence expiry. No production behavior changes.

## Regression and acceptance

Run `RuntimeExternalWorkspaceDrainTest#restartWithCommittedReceiptMakesNoWorkerCallsAndRetriesOnlyCleanup+restartLostWithCommittedReceiptDrainsPastTheStaleSessionAndReleases`. Read the binding and session by ID and the execution by idempotency key before drain, after cleanup fails with a committed stop receipt, after fencing the binding in the LOST case, and after retry. The original tenant, workspace, sessions and binding generation must remain linked to the same successful execution, version, settlement time and result.

Advance the clock by 30 seconds before closing the broker for ordinary retry, or by 120 seconds before claiming the LOST transition. The original stop receipt, including its timestamp, must survive. Expect one acquisition, execution and stop across the full run. Only cleanup repeats, before the provider forgets the original placement once in RELEASED state. This does not establish MySQL durability, process recovery or real filesystem effects.
