# Offline Managed H2 in the backup CLI

[English](backup-cli-managed.md) | [简体中文](backup-cli-managed.zh-CN.md)

## Scope

The directory CLI handles ordinary data. Connect it to the [offline H2 adapter](backup-managed-h2.md) without mixing sources. No online backup, MySQL, OSS or in-place restore.

## Decisions

- Supply `--repository-id ID --key-file KEY` for both commands, as in the [directory CLI](2026-12-26-backup-cli-directory.md). Managed creation reports `context`, `memories` and `sessions` in `excluded`.
- Both commands reject leading or trailing whitespace in the resolved `--managed-data-dir` path because the launcher trims its argument and could open a different installation. Internal spaces are allowed. Both commands also apply the launcher's H2 path-shape rules (no `;`, path-list delimiter such as `:` or `.git` segment). `create` additionally requires a canonical source path without symlinked components because the launcher canonicalizes it before opening, while restore destinations reject symlinked paths through existing path-shape checks.
- Managed snapshots never contain context files, so `context.fileName` validation is ordinary-only and never blocks a Managed backup. Ordinary `create` still rejects unsupported `context.fileName` entries before publication. Managed `create` reads settings only when `QWEN_RUNTIME_DIR` is unset; with `QWEN_RUNTIME_DIR` set it resolves roots without reading settings, so damaged settings do not block recovery. Restore never depends on current context names.
- Validate Managed state, including the runtime credential key, on export and import. This key travels with the encrypted state; it is not the separate private 32-byte recovery key. On POSIX the restored directory is `0700` and state is `0600`.
- Stop Managed first. Then `backup create --to REPO --managed-data-dir SOURCE` streams only Managed data under the launcher lock. Use absolute paths and keep the repository and recovery key outside SOURCE. Reject `--include-sessions`.
- `backup restore ID --from REPO` requires either `--to NEW` for ordinary data or `--managed-data-dir NEW` for H2. Only the latter passes the entire stream to the locked importer for validation and rollback. NEW must be a new absolute directory outside Git, Qwen roots and the repository, and is checked with the same H2 path-shape rules as the importer (no `;`, no platform path-list delimiter such as `:`, no `.git` segment) before staging so atomic publication never accepts a path the launcher rejects.
- Stage privately beside NEW and publish without replacement. If atomic publication is unavailable, exclusively create NEW and repeat the locked import from the snapshot. Allow space for both imports and protect temporary copies containing keys. After interruption inspect leftovers and retry elsewhere, never start from partial output.

## Acceptance

Round-trip database bytes and state with the bundled CLI, and in an offline Linux container back up and restore a real `managed-local` Spring Boot H2 store and boot the restored store to `db=UP`. Reject busy sources, cross-mode restores and existing destinations. Confirm unsupported `context.fileName` or (with `QWEN_RUNTIME_DIR` set) damaged settings do not block Managed create. Verify both publication paths report `snapshotId`, `publication`, `sources` and `fileCount` once, without `excluded`. Authenticated business-record API checks remain separate follow-up work.
