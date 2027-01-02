# EXTERNAL text holding queue (A2)

[English](managed-external-text-queue.md) | [简体中文](managed-external-text-queue.zh-CN.md)

## Boundary

[A1](managed-external-text-snapshot.md) freezes one reference only in memory. `claim` takes all queued inputs and `startNext` interprets non-text as ordinary attachments. Neither understands this format. Reserve a sequence in `ma_user_message` with state `external_held`, never `queued`. This is storage only, not an executable FIFO barrier. No ordinary input, public receipt, preview, Hosted, UI or wake-up changes for callers. A3 must define ordering and authorized structured consumption before activation.

## Admission and recovery

`JdbcManagedUserMessageStore` shares the session lock, 32-item bound and command namespace. The request digest covers the closed reference and trusted identities. Reserve the key with an opaque owner token before A1 reads outside SQL. Concurrent callers cannot read through a reservation. Under lock, recheck submission, model, context and private EXTERNAL scope. Commit the snapshot, sequence, revision and replacement receipt together.

The Broker locks storage before reading the session. To avoid a lock cycle, reservation, replay and final admission all take the Broker's tenant placement lock before the session lock. Contention returns retryable HTTP 503 `tenant_guard_contended` after a bounded wait. Release both locks before Worker I/O.

The receipt remains a JSON string containing the `ext:` message ID. The stored `input_json` pairs the original `sequence` with the unchanged `snapshot` payload. Replay rechecks authority, matches the stored position against `sequence_number` and validates identity and bytes without file I/O. Missing or mismatched positions block recovery, including snapshots written by earlier development builds without a position. Closing the session retires held rows as `withdrawn`. The `ext:` prefix keeps both held and retired snapshots out of public receipts and side-query input counts.

Clean up only our own reservation on known failure. An interrupted resolver may leave a command fence without a message: fail closed pending operator reconciliation, never expire or resend automatically. A lost commit reply cannot delete a completed receipt.

## Acceptance

Run `ExternalTextQueueMySqlIT` against isolated MySQL 8.4 with simulated transport. Check concurrent keys, fresh-store replay after mutation, denial, rollback, corruption, retirement and exclusion from claims. Interleave replay with the Broker's release locks and expect both transactions to finish without a deadlock. Changing only the sequence must block replay without a second read. A fresh store tests SQL persistence, not a JVM crash or real Worker.
