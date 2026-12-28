# S5.3: Tool history across a drain retry

[English](managed-drain-history.md) | [简体中文](managed-drain-history.zh-CN.md)

## Gap and scope

The existing receipt test checks cleanup after a broker restart but clears the event log and does not reread the settled tool result. Extend that synthetic H2 case only. This tests neither Harness attachment, writer handoff nor provider evidence expiry. No production behavior changes.

## Regression and acceptance

Run `RuntimeExternalWorkspaceDrainTest#restartWithCommittedReceiptMakesNoWorkerCallsAndRetriesOnlyCleanup`. Read the binding and session by ID and the execution by idempotency key before drain, after cleanup fails with a committed stop receipt, and after recreating the broker and retrying. The tenant, workspace, Harness and runtime session IDs, binding ID and generation must stay linked to the same successful call, reference and result.

Keep the full event log: the fake transport executes once and the fake provider stops once. Only cleanup repeats. The receipt must match the original binding and survive release of the binding and session. This does not establish MySQL durability, process recovery or real filesystem effects.
