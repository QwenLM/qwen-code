# Read-only backup retention preview

[English](backup-prune-preview.md) | [简体中文](backup-prune-preview.zh-CN.md)

## Goal and contract

`list --stats` measures published snapshots but does not show the effect of a retention rule. Add `qwen backup prune --dry-run --keep-last N --from <directory|oss://bucket/prefix> --repository-id <id> --key-file <file>` in `backup.ts`. Reuse the existing open and private file checks, including `--oss-region` and `--oss-credentials-file` for OSS. Require one explicit `--dry-run` (or literal `true`) and one canonical decimal integer from 1 through `Number.MAX_SAFE_INTEGER`. Reject repeated, ambiguous and extra arguments. There is no `--apply`, new storage API or change to list, status or doctor.

## Policy and limits

`backup-prune.ts` consumes the entire authenticated `listStats()` result, ordered oldest first with same-millisecond ties broken by ascending code-point ID order independent of locale, and walks backwards to emit newest first (descending code-point ID order for ties). Keep the newest N snapshots and all ties at the cutoff; ID orders output only. Also keep all latest ties for each source in `BACKUP_SOURCES` (`packages/serve/src/backup/sources.ts`: `global`, `user-memory`, `project-memory`, `sessions` and `managed`), which types the writer's ordinary `add()` sources via `Exclude<BackupSource, 'managed'>` and binds the Managed writer and validator literals with `'managed' satisfies BackupSource` so the labels cannot drift silently. Protect the latest ordinary-only snapshot separately: neither a snapshot including sessions nor a Managed snapshot may displace it even when both contain context or memory. These protections can increase the retained count.

Fail without a partial report on a failed page, missing or invalid listed manifest, unknown source, mixed Managed snapshot or invalid time. Require the writer's canonical UTC millisecond timestamp after the Unix epoch and no later than the preview clock. Local policy errors (`PreviewPolicyError`) name the failing `snapshotId` and are surfaced even on OSS (including future or non-canonical timestamps), whereas storage/transport and listed-manifest read errors stay masked on OSS so they cannot leak credentials. Enumeration is not atomic and cannot detect omitted manifests.

Return one JSON object with `dryRun: true`, `keepLast`, `kept` and `candidates` (each row has `snapshotId` and `logicalBytes`), `dataBlocksVerified: false` and a warning. Empty repositories return two empty arrays. No block reads, restore, writes or deletion. Logical sizes are neither reclaimable space nor OSS billing; candidates are not guaranteed safe to delete.

## Acceptance

Test strict parsing, mixed histories, locale-independent tie ordering, clock anomalies, directory read-only invariance (no `putIfAbsent`, unchanged repository fingerprint) and all-or-nothing failures. Use synthetic directory snapshots and simulated OSS metadata GETs only, verifying both metadata-only GETs and, on OSS, that local-policy errors are reported while storage failures stay masked. Verify the offline bundle with unreadable blocks, corrupt manifests and unchanged repository fingerprints. No open decisions.
