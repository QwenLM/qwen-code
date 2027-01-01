# Read-only backup retention preview

[English](backup-prune-preview.md) | [简体中文](backup-prune-preview.zh-CN.md)

## Goal and contract

`list --stats` measures published snapshots but does not show the effect of a retention rule. Add `qwen backup prune --dry-run [--keep-last N] [--keep-daily N] [--keep-weekly N] [--keep-monthly N] --from <directory|oss://bucket/prefix> --repository-id <id> --key-file <file>` in `backup.ts`. Reuse the existing open and private file checks, including `--oss-region` and `--oss-credentials-file` for OSS. Require one explicit `--dry-run` (or literal `true`) and at least one of `--keep-last`, `--keep-daily`, `--keep-weekly` or `--keep-monthly`. Each provided retention flag must appear once with a canonical decimal integer from 1 through `Number.MAX_SAFE_INTEGER`. Reject repeated, missing, zero, negative, non-integer, out-of-range, ambiguous and extra arguments before opening storage or contacting OSS. There is no `--apply`, new storage API or change to list, status or doctor.

## Policy and limits

`backup-prune.ts` consumes the entire authenticated `listStats()` result, ordered oldest first with same-millisecond ties broken by ascending code-point ID order independent of locale, and walks backwards to emit newest first (descending code-point ID order for ties). All enabled retention rules combine by union; ID orders output only:

- `--keep-last N`: keep the newest `N` snapshots and all same-millisecond ties at the cutoff.
- `--keep-daily N`: deterministic UTC day buckets (`YYYY-MM-DD`); keep the latest timestamp and all same-millisecond ties in each of the `N` most recent populated daily buckets (skipping empty days without snapshots).
- `--keep-weekly N`: deterministic UTC ISO-8601 week buckets (`YYYY-Www`, Monday–Sunday, keyed by the UTC ISO week-year of the week's Thursday so cross-year weeks such as `2026-12-31` and `2027-01-01` both map to `2026-W53`, and `2024-12-30`, `2024-12-31` and `2025-01-01` map to `2025-W01`); keep the latest timestamp and all same-millisecond ties in each of the `N` most recent populated ISO week buckets.
- `--keep-monthly N`: deterministic UTC month buckets (`YYYY-MM`, including leap-year February such as `2024-02-29`); keep the latest timestamp and all same-millisecond ties in each of the `N` most recent populated monthly buckets.

Also keep all latest ties for each source in `BACKUP_SOURCES` (`packages/serve/src/backup/sources.ts`: `global`, `user-memory`, `project-memory`, `sessions` and `managed`), which types the writer's ordinary `add()` sources via `Exclude<BackupSource, 'managed'>`, and the writer, validator and preview reader label literals (`'managed'` and `'sessions'`) are bound with `satisfies BackupSource` so the labels cannot drift silently. Protect the latest ordinary-only snapshot separately: neither a snapshot including sessions (multi-source or sessions-only) nor a Managed snapshot may displace it even when both contain context or memory. These protections union with all enabled rules and can increase the retained count beyond the configured limits.

Fail without a partial report on a failed page, missing or invalid listed manifest, unknown source, mixed Managed snapshot or invalid time. Require the writer's canonical UTC millisecond timestamp after the Unix epoch and no later than the preview clock sampled after enumeration completes (so snapshots published during listing are not misreported as future timestamps, while genuine cross-host future skew still fails). Local policy errors (`PreviewPolicyError`) name the failing `snapshotId` and are surfaced even on OSS (including future or non-canonical timestamps), whereas storage/transport and listed-manifest read errors stay masked on OSS so they cannot leak credentials. Enumeration is not atomic and cannot detect omitted manifests.

Return one JSON object with `dryRun: true`, only the enabled policy fields (`keepLast`, `keepDaily`, `keepWeekly`, `keepMonthly`), `kept` and `candidates` (each row has `snapshotId` and `logicalBytes`), `dataBlocksVerified: false` and a warning. Passing only `--keep-last` preserves the exact single-rule JSON shape and behavior. Empty repositories return two empty arrays. No block reads, restore, writes or deletion. Logical sizes are neither reclaimable space nor OSS billing; candidates are not guaranteed safe to delete.

## Acceptance

Test strict parsing for all four retention flags, mixed histories, cross-year ISO weeks (`2026-12-31`/`2027-01-01` and `2024-12-30`/`2025-01-01`), leap-year February (`2024-02-29`), empty-bucket skipping, four-rule unions, same-millisecond ties, locale-independent tie ordering, source and ordinary-only protections, clock anomalies, directory read-only invariance (no `putIfAbsent`, unchanged repository fingerprint) and all-or-nothing failures. Use synthetic directory snapshots and simulated OSS metadata GETs only, verifying metadata-only GETs and, on OSS, that local-policy errors are reported while storage failures stay masked. Verify the offline bundle in a non-root Linux container with unreadable blocks, corrupt manifests and unchanged repository fingerprints. No open decisions.
