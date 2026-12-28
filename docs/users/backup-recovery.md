# Backup and disaster recovery

[English](./backup-recovery.md) | [简体中文](./backup-recovery.zh-CN.md)

Use `qwen backup` to create encrypted snapshots without a running daemon. Choose a directory on another disk or an Alibaba Cloud OSS prefix. **Recovering after a loss?** Do not run `init`. Retrieve the original key, repository ID and location, set the variables below and [list and restore](#restore-to-a-new-directory).

## Decide what to protect

An ordinary snapshot needs at least one nonempty eligible file. It is not a copy of your home directory. Back up settings, login credentials, logs, workspace files and Managed data separately.

- **Global instructions:** `QWEN.md` and `AGENTS.md` in the Qwen home by default. A configured `context.fileName` replaces the fallback. Use bare `.md` names (extension case insensitive) starting with an ASCII letter or digit, followed only by ASCII letters, digits, dots, underscores or hyphens. A name such as `notes/team.md` blocks ordinary creation; correct the setting first.
- **Memory:** recursive `.md` files under `memories/` and `projects/<key>/memory/` in the memory root, and `imported-project-memory/<64 lowercase hex digits>/` in the runtime root. Each memory tree skips its top-level `archive/` directory, not hidden notes. Review linked global instructions and a linked `memories/` root: their targets can be included.
- **Sessions:** off by default. Opting in includes eligible ordinary transcripts under `projects/<key>/chats/<id>.jsonl` and `projects/<key>/chats/archive/<id>.jsonl` across the selected runtime root, not just the current project. Content is **not redacted**. Empty transcripts and those identified as Managed are skipped.

Manual creation uses `QWEN_RUNTIME_DIR`, then global `advanced.runtimeOutputDir`, then `QWEN_HOME` or `~/.qwen`, not workspace settings for the history root. A schedule uses the primary workspace's session root. Neither scans every separate runtime root. Set the same absolute `QWEN_RUNTIME_DIR` to align them. `QWEN_CODE_MEMORY_BASE_DIR` overrides the memory root only; otherwise it follows the runtime root.

## Prepare a repository

These Bash examples use POSIX paths. Substitute your own values. Use canonical absolute paths without symlinks or `..`. Create private parent directories first. Keep the key, schedule and STS credentials in **separate** regular files outside workspaces, data roots, logs and repositories. Use the operating account as owner, mode `0600`, one link and at most 64 KiB per file. Never put secrets in command arguments, logs or Git.

`init --generate-key` creates a new private **32-byte binary key** on POSIX without overwriting an existing file. To use an existing 32-byte binary key, omit `--generate-key`; do not supply a password, hex or Base64 text. Omit `--repository-id` at initialization to generate a random ID, or choose a unique 32-character lowercase hexadecimal ID as shown. Use the returned `repositoryId` in all later commands.

**Before creating snapshots**, save the location, region if applicable and ID, and secure an offline copy of the key away from the machine and repository. Keep a generated key even if initialization fails. A new key cannot recover old snapshots. Keep the entire `qwen-code/<repositoryId>/` tree including `repository.json`, not just snapshot manifests.

### Directory

Mount the intended disk and create a writable directory first. Do not use the filesystem root, your home itself or a directory inside or containing a data root. A mounted share must support hard links and stable file identities.

```bash
target=/mnt/backup/qwen
opts=(--repository-id 0123456789abcdef0123456789abcdef --key-file /srv/private/disk.key)
qwen backup init --to "$target" --generate-key "${opts[@]}"
```

If hard-link creation fails, fix the filesystem first. Do not reuse an existing repository directory, even if empty. If initialization left one behind, preserve it and choose a new ID. Reuse an already generated key without `--generate-key`.

### Alibaba Cloud OSS via CLI

Use a private bucket that has never had versioning enabled. Writes reject enabled or suspended versioning; do not change it during an operation. The account and bucket must allow data access through the default public endpoint (check mainland China restrictions). This does not require public read access. Use `oss://bucket/prefix` with a nonempty prefix of at most 906 bytes, no trailing slash. Use letters, digits, `_` or `-` in each segment; dots are allowed after the first character.

Grant temporary STS credentials only bucket versioning checks, listing under the repository prefix and object reads and writes there, not deletion. Save this JSON privately as `/srv/private/sts.json` using actual temporary values instead of the placeholders. Renew expired credentials before retrying; STS is not the recovery key.

```json
{
  "accessKeyId": "EXAMPLE_ONLY",
  "accessKeySecret": "EXAMPLE_ONLY",
  "securityToken": "EXAMPLE_ONLY"
}
```

```bash
target=oss://example-backup/archive
opts=(--repository-id fedcba9876543210fedcba9876543210 --key-file /srv/private/oss.key
      --oss-region cn-hangzhou --oss-credentials-file /srv/private/sts.json)
qwen backup init --to "$target" --generate-key "${opts[@]}"
```

Initialize each repository only once. For every subsequent operation, set `target` and `opts` from **one** example, keeping both OSS flags only for OSS. Test a restore against your chosen storage before relying on it.

## Create snapshots

Choose one ordinary command, without or with sessions respectively. Check `sources`, `excluded` and `fileCount` in the JSON result and record the `snapshotId`.

```bash
qwen backup create --to "$target" "${opts[@]}"
```

```bash
qwen backup create --to "$target" "${opts[@]}" --include-sessions
```

Each transcript is read up to its original length. A complete final record counts even without a newline. An interrupted trailing record and later appends are excluded. Invalid complete records or a changed prefix can fail the snapshot. Pause writers and retry. This is not a single instant across files or a guarantee that a turn finished.

### Offline Managed H2

Finish or cancel work, resolve uncertain outcomes with the original owner, close sessions and stop [local Managed](./managed-local-serve.md) and all database users. Keep them stopped throughout export. Pass the installation's data directory, not the database file. Do not bypass locks or combine this with `--include-sessions`.

```bash
qwen backup create --to "$target" "${opts[@]}" --managed-data-dir /srv/managed
```

This separate `managed` snapshot contains `database/managed.mv.db`, private `state.json`, `storage-meta.json` and a backup manifest. It excludes ordinary data, workspace contents and MySQL. Preserve imported projects and other filesystem state separately; for MySQL use database-native backups plus the corresponding Managed directory. Allow space for a temporary private database copy under `backups/`. Do not store your own copies under generated `portable-*` names; later exports can remove abandoned copies.

## Restore to a new directory

On a trusted recovery host, reselect the original repository and key. If damaged settings prevent listing or restoring, explicitly set `QWEN_RUNTIME_DIR` to the absolute runtime path. Read both stdout and stderr:

```bash
qwen backup list --from "$target" "${opts[@]}"
```

`Skipping unreadable backup manifest: <id>` means results may be partial even on exit 0. If manifests exist but none are readable, listing fails. Preserve the repository and investigate access or damage. Listing authenticates manifests, not every data block.

Choose a known-good `createdAt` and `sources` before the incident. Replace the example **snapshot** IDs below, not the repository ID. Prepare a private parent outside live data and the repository. The destination itself must **not exist**, even as an empty directory. Use exactly one mode:

```bash
qwen backup restore 11111111111111111111111111111111 --from "$target" "${opts[@]}" --to /srv/drill/files
```

```bash
qwen backup restore 22222222222222222222222222222222 --from "$target" "${opts[@]}" --managed-data-dir /srv/drill/managed
```

Both stage decrypted files beside the destination in `.qwen-restore-*`. Check `publication` in the success JSON. `atomic-no-replace` publishes the directory at once on supported Linux systems with `/usr/bin/python3` and `renameat2`. `exclusive-non-atomic` warns on stderr and writes to an exclusively created destination; interruption can leave partial files and an `INCOMPLETE` marker in staging.

**After interruption or cleanup warnings**, restrict access to all leftovers as plaintext, including Managed identity and keys. Never use an interrupted destination or staging copy, even without a marker. Retry in a different new directory. Inspect leftovers before manual removal; do not delete repository objects by hand.

1. Compare the returned `snapshotId`, `sources` and `fileCount` with the listing. Inspect representative content. On failure try an earlier snapshot or another independent copy.
2. For ordinary files, review instructions and conversations before use. Stop writers, preserve the current files and selectively copy the reviewed files back to their respective roots. Sessions need no restore flag. Restore does not merge into live data.
3. For H2, keep the original instance offline. Verify the restored state and database together in isolation with a compatible runtime before switching the launcher's `--managed-data-dir`. Never run both copies of the same identity. Repeat the drill periodically.

## Schedule ordinary directory backups

Scheduling is off by default. On a trusted single-user POSIX host, save `/srv/private/schedule.json` privately. Match the initialized directory example. Only directory targets are supported, not OSS or Managed database exports. Set `includeSessions` to `true` only for destinations approved for conversations.

```json
{
  "targets": [
    {
      "id": "disk",
      "name": "Daily disk",
      "type": "directory",
      "directory": "/mnt/backup/qwen",
      "repositoryId": "0123456789abcdef0123456789abcdef",
      "keyFile": "/srv/private/disk.key",
      "intervalMinutes": 1440,
      "includeSessions": false
    }
  ]
}
```

Start a local unsandboxed [daemon](./qwen-serve-manage.md) from a separate workspace. Pass the [configuration flag](./qwen-serve-config.md) again on each manual restart:

```bash
qwen serve --hostname 127.0.0.1 --backup-config /srv/private/schedule.json
```

Use a unique `id` (1–64 ASCII letters, digits, `_` or `-`), a nonblank `name` (1–80 letters, numbers, spaces, `_` or `-`) and an integer `intervalMinutes` from 1 to 35791. The first run waits a full interval after readiness. The same target skips ticks while busy. Take a manual snapshot now if needed and confirm new timestamps with `list` after the interval.

### Respond to warnings

- Invalid private configuration can prevent startup. `Invalid or duplicate backup schedules disabled` means check IDs, names and intervals. For `Backup failed`, check mounts, space, permissions, key, ID and source stability. For `Backup cancelled` or `Backup shutdown timeout`, verify the last published snapshot rather than assuming success.
- `Backup target disk: Possible backup source loss` blocks publication. Compared with the latest ordinary snapshot, a non-session source disappeared, previously present sessions vanished while requested, file count fell by **more than 50%** or bytes by **more than 70%**. Totals exclude sessions and are also checked with sessions when both snapshots contain them.
- Pause scheduling and check mounts, roots, environment and unintended deletions before retrying. Manual `create` does **not** apply this check and can change the baseline. Preserve good snapshots. Failed runs may leave encrypted blocks without a published manifest; monitor capacity and never infer success from object presence.
