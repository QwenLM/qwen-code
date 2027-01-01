# Read-only backup status

[English](backup-status.md) | [简体中文](backup-status.zh-CN.md)

## Goal and boundaries

`list` exposes individual snapshots; `doctor` also checks data blocks. Add a CLI-only summary of published manifests without reading blocks, writing files, estimating space or claiming restorability. No daemon channel means no running state, next execution or failure history.

## Contract

`qwen backup status --from <directory|oss://bucket/prefix> --repository-id <id> --key-file <file>` uses the existing list checks, including `--oss-region` and `--oss-credentials-file` for OSS; invalid CLI arguments (such as malformed `--repository-id`, non-absolute directory `--from`, malformed `oss://` targets, conflicting or missing/invalid OSS options) and failed shared root checks reject before querying the target, while private-file, open, authentication and transport failures report `unavailable`, and unreadable manifests report `incomplete` (or `unavailable` when none authenticate). Alternatively use `qwen backup status --backup-config <file>` with the private owner loader. Configuration and shared root checks must succeed first. Query targets sequentially in configuration order; identify them by position only. Never print resolved paths, credentials, labels or underlying parser/storage errors in status reports or failures.

`backup.ts` handles arguments and opening; `backup-status.ts` summarizes `BackupService.list()` in JSON `targets` with manifest-only verification. Count authenticated snapshots only. Select the greatest `createdAt` (creation, not completion), report its snapshot ID and age in seconds. A future timestamp yields unknown age and incomplete status. A direct result is `available`; with a valid configured interval it is `stale` only beyond one interval, otherwise `fresh`. This is an estimate across all snapshots, including manual ones.

`empty` means successful enumeration without snapshots. A mix of authenticated and unreadable manifests is `incomplete`. Failed opens, entirely unreadable manifests or interrupted scans are `unavailable` without invented counts; continue with remaining targets. Exit 0 only for all available/fresh, otherwise 1.

## Acceptance

Exercise local repositories and simulated OSS (direct and `--backup-config`), direct-mode argument validation errors, bad keys, mixed targets, clock boundaries and corrupt manifests. Verify redaction (including silent stderr on OSS failures), no writes or block reads and unchanged doctor behavior. No engine changes or outstanding design questions.
