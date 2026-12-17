# Managed deliverable collection and Workspace recovery exclusion

[English](2026-12-17-managed-deliverable-gc-recovery.md) | [简体中文](2026-12-17-managed-deliverable-gc-recovery.zh-CN.md)

## Background and root cause

When an operator starts recovery for an external Workspace, `WorkspaceRecoveryStore` locks the Session root, pins the source and registers `CAPTURING` or `VERIFYING` work. `SessionResourceCollectionCollector` locks the same row when collecting a permanently retired Session and checks those recovery states. This issue affects the collector configured with an object store. [Tracking issue #19918](https://github.com/QwenLM/qwen-code/issues/19918) · [Finding in #20691](https://github.com/QwenLM/qwen-code/pull/20691#issuecomment-7794078141)

The baseline is `dev/managed-agent@d9d094c6`. The preparation transaction releases the Session lock before the collector deletes the external deliverable. Recovery can register between the two steps. A later SQL error or deferral cannot restore the deleted object. An independent Java ordering check exercised that gap with simulated transactions and object storage. End-to-end evidence that the current recovery bundle reads these deliverables is unavailable.

## Design and trade-offs

Use one existing `REPEATABLE READ` transaction per object. Acquire the Session root, Session head, collection operation and exact deliverable row in that order. Check the collection owner, generation, deadline and active recovery. If the matching deliverable still references the object, call the idempotent `deleteIfPresent`, remove that row and renew the collection claim. Active recovery or a stale claim takes the existing deferral path. An object-store error rolls back the SQL work for that object and allows a retry. A retry can safely call the idempotent delete again after the object has gone. If object deletion succeeds and the SQL commit fails, rolling SQL back cannot recover the bytes. A later collection attempt can finish removing the row.

Recovery takes the same Session root when pinning its source. Recovery that registers first defers collection. Collection that acquires the lock first releases it after one object. Reads and deletes use the existing tenant, Session and object key scope. This restores the ordering in `af6b8272` and holds the lock for one object deletion. One logical deletion can make several storage requests, such as the OSS versioning check and delete. The bound is on work per transaction. Slow object storage increases the wait for competing work on that Session. The existing page bounds and failure handling apply. [Earlier fix](https://github.com/QwenLM/qwen-code/commit/af6b827263)

## Before and after with the same input

```mermaid
flowchart TD
  A["Recovery and collection overlap on a retired Session with an external deliverable"]
  A --> B["Baseline: check recovery and commit preparation"]
  B --> C["Recovery can acquire the Session lock and register before deletion"]
  C --> D["Collection still deletes the object"]
  A --> E["Proposal: hold the Session lock in one transaction"]
  E --> F{"Active recovery registered?"}
  F -->|Yes| G["Defer collection and preserve object and row"]
  F -->|No| H["Delete one object and its row before releasing the lock"]
```

## Verification and acceptance

| Input and entry point                                                                                                                                                                 | Expected result                                                                                                                                                                       | Level                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| Call `SessionResourceCollectionCollector.runOnce` with two external deliverables and request the Session root lock used by recovery from a second connection while deleting the first | Deletion runs inside a database transaction. The second connection cannot acquire the root during deletion. After recovery registers, the next deliverable retains its row and object | H2 regression and MySQL 8.4 integration |
| The first object deletion throws                                                                                                                                                      | The object row survives and a subsequent attempt can settle the collection ledger                                                                                                     | Collector tests                         |
| A recovery operation is already `CAPTURING` or `VERIFYING`                                                                                                                            | Collection defers and resumes when recovery ends                                                                                                                                      | Collector tests                         |

## Independent review

Round 1 checked the shared Session root lock, the exclusive object-row lock and the limits of SQL rollback after remote deletion. The review found no blockers. The MySQL test observes a real lock wait on a second connection. Fixture registration afterward verifies that the next deliverable is retained.
