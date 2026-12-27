# Offline Managed H2 in the backup CLI

[English](backup-cli-managed.md) | [简体中文](backup-cli-managed.zh-CN.md)

## Scope

The directory CLI handles ordinary data. Connect it to the [offline H2 adapter](backup-managed-h2.md) without mixing sources. No online backup, MySQL, OSS or in-place restore.

## Decisions

- Supply `--repository-id ID --key-file KEY` for both commands, as in the [directory CLI](2026-12-26-backup-cli-directory.md). Managed creation reports configured context names (default `QWEN.md` and `AGENTS.md`), `memories` and `sessions` in `excluded`.
- Both creation modes use the directory CLI’s context validation: deduplicate trimmed bare `.md` names (case-insensitive extension, no count limit), ignore blank and non-string items, and reject unsupported names before publication. Restore does not depend on the current context names.
- Validate Managed state, including the runtime credential key, on export and import. This key travels with the encrypted state; it is not the separate private 32-byte recovery key. On POSIX the restored directory is `0700` and state is `0600`.
- Stop Managed first. Then `backup create --to REPO --managed-data-dir SOURCE` streams only Managed data under the launcher lock. Use absolute paths and keep the repository and recovery key outside SOURCE. Reject `--include-sessions`.
- `backup restore ID --from REPO` requires either `--to NEW` for ordinary data or `--managed-data-dir NEW` for H2. Only the latter passes the entire stream to the locked importer for validation and rollback. NEW must be a new absolute directory outside Git, Qwen roots and the repository, without `;` even in the final name.
- Stage privately beside NEW and publish without replacement. If atomic publication is unavailable, exclusively create NEW and repeat the locked import from the snapshot. Allow space for both imports and protect temporary copies containing keys. After interruption inspect leftovers and retry elsewhere, never start from partial output.

## Acceptance

Round-trip database bytes and state with the bundled CLI. Reject busy sources, cross-mode restores and existing destinations. Verify both publication paths report `snapshotId`, `publication`, `sources` and `fileCount` once, without `excluded`. Service restart and application record checks remain separate follow-up work.
