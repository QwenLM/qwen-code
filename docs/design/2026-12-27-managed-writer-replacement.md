# S3.4: Managed Store writer replacement

[English](2026-12-27-managed-writer-replacement.md) | [简体中文](2026-12-27-managed-writer-replacement.zh-CN.md)

## Coverage gap

The [S3 proposal](2026-12-26-managed-harness-session-ownership.md) separates session ownership from write authority. `ManagedSessionStoreIntegrationTest.fencesWritersAndReplaysExactTransactions` already seals A, grants B and rejects A's late turn. A different token alone could explain that rejection. The final revision alone cannot prove when the journal advanced.

## Synthetic acceptance criteria

Extend that H2/MockMvc test only. Read through the original tenant, Store workspace and session throughout. Compare the committed page before sealing with B's page after acquisition. Compare the restored head and page immediately around each rejected commit: A's late turn and B's identical turn with only `writerGeneration` stale. B at generation 2 must append a non-replay at revision 2, preserving the original transaction and attributing the next one to B's generation. An exact replay of an already committed transaction is not a new write.

## Limits

`placementEpoch` identifies a scheduling assignment, `bootId` a process incarnation and `writerGeneration` a Store lease generation. Only the last is exercised. Harness is disabled. Store scope does not establish a registered workspace binding. Placement, dispatch, process recovery, MySQL and mixed-version compatibility remain outside this test.
