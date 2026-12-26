# Encrypted snapshots and directory storage

[English](2026-12-26-backup-engine-directory.md) | [简体中文](2026-12-26-backup-engine-directory.zh-CN.md)

## Problem and scope

PR 2 implements an internal engine for independent full snapshots. A failed attempt must not replace an earlier backup, and a caller must be able to reopen a repository without the original source. Inputs are logical files, not live paths. No command, automatic schedule or data collection is enabled.

## Publication and recovery

- `BackupStorage` provides atomic `putIfAbsent`, `get` and paginated `list`. Only conflicts return `false` and only missing keys return `undefined`. Initialization publishes `repository.json` once. Opening never initializes. A caller-supplied 32-byte recovery key wraps a random repository key. AES-256-GCM binds each encrypted value to its repository and storage key. Keep the recovery key separately; there is no reset.
- The engine validates relative paths, rejects collisions and checks declared lengths. It writes and reads back encrypted objects under `objects/<snapshotId>/` before publishing `snapshots/<snapshotId>.enc`. Only that manifest makes a snapshot visible. A readback failure after publication does not imply rollback. No mutable latest pointer is needed.
- Readers accept v1 and v2 manifests; writers emit v2 with 4 MiB blocks. Limits are 10,000 files, 8 MiB of manifest plaintext and 1 TiB of streamed data per snapshot. Buffered operations stop at 256 MiB. Listing authenticates manifests, not objects. An explicit callback can report and skip invalid manifests only if some remain readable; storage and pagination failures propagate.
- Restore checks block authentication, lengths and per-file SHA-256. Stream consumers must drain each file in order and stage output until the entire iteration succeeds. Earlier chunks may already have been delivered when a later check fails.

## Optional loss protection

`protectAgainstLoss` checks before manifest publication. Compare against every ordinary snapshot tied for latest authenticated `createdAt`, not listing order. The first ordinary snapshot needs no baseline. Protected inputs cannot contain `managed`; snapshots containing it are ignored as baselines. A process cache indexes up to 65,536 immutable manifest identities per repository across 16 header digests. Each scan rereads the winners.

Reject a missing non-session source category, a file count drop over 50% or a byte drop over 70%. Equality is allowed. Always compare non-session totals; also compare combined totals when both contain sessions. With `includeSessions: true`, losing all previously present sessions fails. This heuristic cannot detect every omission. Unprotected writes can establish a new baseline.

## Directory constraints and risks

Use an existing absolute directory outside caller-supplied protected roots, rejecting overlap in either direction and linked ancestors. Overlap checks compare both `path.resolve` and `realpath` of the target against raw and `realpath`-resolved protected roots so case aliases on case-insensitive filesystems and mount aliases cannot bypass them. Check directory and marker identity on reuse. Under `qwen-code/<repositoryId>/`, sync a private staging file and hard-link it into place without replacement. No overwrite fallback is allowed. On initial marker `ENOTSUP`, attempt to remove only the verified empty repository from that single attempt. List snapshot names in key order, 100 per page.

Identity checks are not filesystem transactions. They cannot prove a mount was present at initialization or guarantee power-loss durability. Interrupted or rejected writes can leave unreferenced objects. Retention, reclamation and NAS compatibility need separate work.

## Acceptance and follow-up

Run the engine and directory suites with synthetic inputs and temporary storage. Verify a streamed round trip above 256 MiB after reopening, v1 compatibility, rejection of damaged data, a single concurrent publication winner, safe retry after unsupported initial linking, and refusal to recreate a replaced mount. Repeated loss must leave the previous snapshot restorable and allow later healthy input. Defer real source removal and recreation tests to the CLI integration PR. The CLI integration PR also owns deriving and storing a 32-byte recovery key from user-supplied secrets. OSS, daemon scheduling and Managed integration are separate changes.
