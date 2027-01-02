# EXTERNAL text holding queue (A2)

[English](managed-external-text-queue.md) | [简体中文](managed-external-text-queue.zh-CN.md)

## Boundary

[A1](managed-external-text-snapshot.md) freezes one reference only in memory. `claim` takes all queued inputs and `startNext` interprets non-text as ordinary attachments. Neither understands this format. Reserve a sequence in `ma_user_message` with state `external_held`, never `queued`. This is storage only, not an executable FIFO barrier. No ordinary input, public receipt, preview, Hosted, UI or wake-up changes for callers. A3 must define ordering and authorized structured consumption before activation.

## Admission and recovery

`JdbcManagedUserMessageStore` shares the session lock, 32-item bound and command namespace. Digest the closed reference and trusted identities, not live bytes. Reserve the key with an opaque owner token before A1 reads outside SQL. Concurrent callers cannot read through a reservation. Under lock, recheck submission, model, context and private EXTERNAL scope. Commit the explicit snapshot, sequence, revision and replacement receipt together. Close retires held rows. Replay checks authority and verifies persisted identity and bytes without file I/O. A missing or changed row is not a new submission.

Clean up only our own reservation on known failure. An interrupted resolver may leave a command fence without a message: fail closed pending operator reconciliation, never expire or resend automatically. A lost commit reply cannot delete a completed receipt.

## Acceptance

Run `ExternalTextQueueMySqlIT` against isolated MySQL 8.4 with simulated transport. Check concurrent keys, fresh-store replay after mutation, denial, rollback, corruption, retirement and exclusion from claims. A fresh store tests SQL persistence, not a JVM crash or real Worker.
