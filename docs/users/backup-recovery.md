# Backup and disaster recovery

[English](./backup-recovery.md) | [简体中文](./backup-recovery.zh-CN.md)

Use `qwen backup` to create encrypted snapshots without a running daemon. Choose a directory on another disk or an Alibaba Cloud OSS prefix. **Recovering after a loss?** Do not run `init`. Retrieve the original key, repository ID and location, set the variables below and [list and restore](#restore-to-a-new-directory).

## Decide what to protect

An ordinary snapshot needs at least one nonempty eligible file. It is not a copy of your home directory. Back up settings, login credentials, logs, workspace files and Managed data separately.

- **Global instructions:** `QWEN.md` and `AGENTS.md` in the Qwen home by default. A global `context.fileName` (user or system settings; workspace settings are ignored) replaces the fallback. Use bare `.md` names (extension case insensitive) starting with an ASCII letter or digit, followed only by ASCII letters, digits, dots, underscores or hyphens. A name such as `notes/team.md` makes an ordinary `qwen backup create` fail (`Unsupported context.fileName for backup`); if `--backup-config` is used, that same setting also stops the daemon from starting (`Unsupported context.fileName for --backup-config`). Correct global settings first.
- **Memory:** recursive `.md` files under `memories/` and `projects/<key>/memory/` in the memory root, and `imported-project-memory/<64 lowercase hex digits>/` in the runtime root. Each memory tree skips its top-level `archive/` directory (case-insensitive), not hidden notes. Symlinked files and subdirectories inside memory or session trees are skipped rather than followed; only global context files and a symlinked top-level `memories/` root follow links. A directory segment ending in a dot or space, a path segment over 255 bytes, or a collected file or directory segment containing `<`, `>`, `:`, `"`, `\`, `|`, `?`, `*`, or control characters, or being a case-insensitive Windows-reserved name (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`) fails the whole snapshot with `Invalid backup path`, which does not name the file. Paths that collide after Unicode NFC normalization and uppercasing (such as `notes.md` beside `Notes.md` on Linux) fail with `Conflicting backup paths`. Rename or move offending items first. Review linked global instructions and a linked `memories/` root: their targets can be included.
- **Sessions:** off by default. Opting in includes eligible ordinary transcripts under `projects/<key>/chats/<id>.jsonl` and `projects/<key>/chats/archive/<id>.jsonl` across the selected runtime root, not just the current project. Content is **not redacted**. Empty transcripts and those identified as Managed are skipped.

Manual creation uses `QWEN_RUNTIME_DIR`, then an absolute or `~`-anchored global `advanced.runtimeOutputDir`, then `QWEN_HOME` or `~/.qwen`, not workspace settings for the history root. If `QWEN_RUNTIME_DIR` is unset and the global `advanced.runtimeOutputDir` is relative (such as `.qwen-runtime`), manual commands fail with `Runtime output directory is not configured` instead of falling back. A schedule calls `resolveSessionRuntimeBaseDir` with the primary workspace directory and its merged settings, so a relative `advanced.runtimeOutputDir` resolves against that workspace directory instead of failing. Neither scans every separate runtime root. Set the same absolute `QWEN_RUNTIME_DIR` in both environments to align them. `QWEN_CODE_MEMORY_BASE_DIR` overrides the memory root only; otherwise it follows the runtime root.

## Prepare a repository

These Bash examples use POSIX paths. Substitute your own values. Use canonical absolute paths without symlinks or `..`. Create private parent directories first. Keep the key, schedule and STS credentials in **separate** regular files outside workspaces, data roots, logs and repositories. Use the operating account as owner, mode `0600`, one link and at most 64 KiB per file. Never put secrets in command arguments, logs or Git.

For OSS and scheduled backups, check the paths to the recovery key, STS credentials and schedule file. Every directory from each file's parent to the filesystem root must belong to the operating account or root. Group or other write access requires the sticky bit. When initializing an OSS repository, `init --generate-key` checks the key path before creating the file or contacting OSS.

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

Alibaba Cloud OSS targets require a POSIX host because the key and STS files must pass UID ownership checks (`process.geteuid`). Use a private bucket that has never had versioning enabled. Writes reject enabled or suspended versioning; do not change it during an operation. The account and bucket must allow data access through the default public endpoint (check mainland China restrictions). This does not require public read access. Use `oss://bucket/prefix` with a nonempty prefix of at most 906 bytes, no trailing slash. Use letters, digits, `_` or `-` in each segment; dots are allowed after the first character.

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

Each transcript is read up to its original length. A complete final record counts even without a newline. An interrupted trailing record and later appends are excluded. Invalid complete records or a changed prefix can fail the snapshot. Each transcript record must be at most 8 MiB, and a snapshot holds at most 10,000 files (total size and manifest size budgets also apply). Exceeding these caps fails creation with `Oversized session record` or `Backup source exceeds snapshot limits` / `Backup exceeds snapshot limits` — retrying cannot help until you move or shrink the offending files. Pause writers and retry after other errors. This is not a single instant across files or a guarantee that a turn finished.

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

`Skipping unreadable backup manifest: <id>` means results may be partial even on exit 0. If manifests exist but none are readable, listing fails. Preserve the repository and investigate access or damage. Listing authenticates manifests, not every data block — [verify a repository without restoring](#verify-a-repository-without-restoring) checks the blocks themselves.

Choose a known-good `createdAt` and `sources` before the incident. Replace the example **snapshot** IDs below, not the repository ID. Prepare a private parent directory that already exists and use a canonical absolute parent path (no symlinks or `..`) outside live data and the repository. The destination itself must **not exist**, even as an empty directory. For the Managed restore, the destination must also be outside **every** Git worktree (stricter than daemon startup) and must not be the home or Qwen home itself; its path cannot contain `.git` segments, `;` or the platform path-list delimiter (`:` on POSIX, `;` on Windows), and cannot have leading or trailing whitespace. Successful Managed restore sets the directory mode to `0700`. Use exactly one mode:

```bash
qwen backup restore 11111111111111111111111111111111 --from "$target" "${opts[@]}" --to /srv/drill/files
```

```bash
qwen backup restore 22222222222222222222222222222222 --from "$target" "${opts[@]}" --managed-data-dir /srv/drill/managed
```

Both stage decrypted files beside the destination in `.qwen-restore-*`. Check `publication` in the success JSON. `atomic-no-replace` publishes the directory at once on supported Linux systems with `/usr/bin/python3` and `renameat2`. `exclusive-non-atomic` warns on stderr and writes to an exclusively created destination; interruption can leave partial files and an `INCOMPLETE` marker in staging.

**After interruption or cleanup warnings**, restrict access to all leftovers as plaintext, including Managed identity and keys. Never use an interrupted destination or staging copy, even without a marker. Retry in a different new directory. Inspect leftovers before manual removal; do not delete repository objects by hand.

1. Compare the returned `snapshotId`, `sources` and `fileCount` with the listing. Inspect representative content. On failure try an earlier snapshot or another independent copy.
2. For ordinary files, review instructions and conversations before use. Stop writers, preserve the current files and selectively copy the reviewed files back to their respective roots: global context files belong in the Qwen home; `memories/` and `projects/<key>/memory/` belong in the memory root; `imported-project-memory/` and `projects/<key>/chats/` belong in the runtime root. These share one restored tree even when `QWEN_CODE_MEMORY_BASE_DIR` points elsewhere. Sessions need no restore flag. Restore does not merge into live data.
3. For H2, keep the original instance offline. Verify the restored state and database together in isolation with a compatible runtime before switching the launcher's `--managed-data-dir`. Never run both copies of the same identity. Repeat the drill periodically.

## Verify a repository without restoring

```bash
qwen backup doctor --from "$target" "${opts[@]}"
```

Streams every referenced block of every snapshot the repository exposes — including one whose manifest `list` skips as unreadable — through the restore verifier, and writes nothing: no repair, no deletion, no restored files. Exit 0 with `"ok": true` means every snapshot authenticated end to end. Exit 1 covers several causes: `integrity` says which of them is about snapshots, and `failedSnapshotIds` lists broken snapshots only when one failed — it is empty for an empty repository and for a residue finding, and when the listing stopped early it holds only the snapshots that failed among those examined before it stopped. Nothing reports health for an empty repository, an unreadable manifest, a bad digest or an incomplete listing. `verified` counts the snapshots that authenticated; `applicationRestart` stays `"not-checked"`, so verification never proves the application starts, a verified snapshot can still hold entries the current `restore` refuses, and missing history cannot be detected. `scope` is printed with every report and states what the run did and did not cover. An unusable `--restore-parent` also exits 1, with a message and no report at all — see below.

Add `--restore-parent DIR` — the directory holding a restore destination, i.e. the parent of `--to` or of `--managed-data-dir` — to report interrupted restore staging there as well. Restore destinations cannot live inside the repository, so the repository side reports publication residue only. The parent must already exist and be a canonical directory: a relative path, one containing `..`, a path that does not exist or is not a directory, or a symlink is rejected before anything is read, with a message and no report — the same shape as a wrong key or an unconfigured runtime root (`QWEN_RUNTIME_DIR`, as described for `list` above), so read stderr for those. The filesystem root and your home directory itself are refused later, inside the report, as `restoreResidue: "unsafe"` with a stderr line and exit 1.

Each residue arm is either an object of counts or a string. `publicationResidue` reports `candidates` — staging names the publisher may still own, plus any entry under `objects/` shaped like a snapshot ID that is not a directory, which no manifest references — and `orphanCandidates` (object directories whose snapshot ID was never listed, holding only single-link blocks); `restoreResidue` reports `candidates` and `incompleteMarkers`. So a non-zero `publicationResidue.candidates` means "something in the repository looks like interrupted publication", not necessarily a `.pending-*` file: look at both counts before deciding what to inspect. Residue scanning is Linux-only, and an arm that would otherwise scan reports `"unsupported-platform"` elsewhere; argument and location checks run first, so a refused root is still `"unsafe"` and an OSS publication arm still `"unsupported-oss"` on any platform. Publication residue additionally requires a directory repository; `restoreResidue` is `"not-requested"` until you pass `--restore-parent`, and otherwise scans any location kind — directory or OSS — since that scan never touches the provider. A refused root is `"unsafe"` and an unfinished scan `"incomplete"`, both with no counts; an unfinished arm also discards whatever it had counted, and nothing in the report or on stderr says why, so an unreadable component, a vanished one and a symbolic link in the middle of the tree — refused by design, never fixed by a retry — have to be told apart by inspecting the tree.

Counts are hints that may reflect an operation still running and never mean safe deletion; an orphan count is a floor, so empty, mixed or link-bearing residue directories are not reported. Compare counts to zero rather than with `>`, because `orphanCandidates` becomes the string `"unknown"` when the snapshot listing stopped early and `"unknown" > 0` is false.

## Schedule ordinary directory backups

Scheduling is off by default. On a trusted single-user POSIX host, save `/srv/private/schedule.json` privately. The example uses an initialized directory repository. For an initialized OSS repository, use its `repositoryId` and `keyFile`, set `type` to `"oss"` and replace `directory` with `bucket`, `region`, `prefix` and `credentialsFile`. Managed database exports require a manual backup. Set `includeSessions` to `true` only for destinations approved for conversations.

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
    },
    {
      "id": "cloud",
      "name": "Hourly OSS",
      "type": "oss",
      "bucket": "example-backup",
      "region": "cn-hangzhou",
      "prefix": "archive",
      "credentialsFile": "/srv/private/sts.json",
      "repositoryId": "fedcba9876543210fedcba9876543210",
      "keyFile": "/srv/private/oss.key",
      "intervalMinutes": 60,
      "includeSessions": false
    }
  ]
}
```

**Directory and OSS in parallel:** This schedule backs up to [disk](#directory) daily and [OSS](#alibaba-cloud-oss-via-cli) hourly. Initialize both repositories first, or remove the unused target. Match each entry to its own `target` and `opts` above. After each first run, select the corresponding variables and run `qwen backup list --from "$target" "${opts[@]}"` separately for each repository.

- For `oss://example-backup/archive`, use just `archive` as `prefix`. Use 1–906 ASCII bytes, with nonempty `/`-separated segments matching `[a-zA-Z0-9_-][a-zA-Z0-9_.-]*`. The daemon reads the schedule only at startup. An invalid prefix, inline credentials or an `endpoint` field prevents the whole schedule from starting. Only the default public HTTPS endpoint is supported, without redirects.
- Renew STS credentials externally before expiry. Replace the private JSON file at `credentialsFile` with the same permissions. Each OSS run rereads it without a restart. Keep the original recovery key for each repository; do not rotate it with STS.
- Once running, targets retry independently at their next interval. If STS expires, `Backup target cloud: Backup failed` does not stop `disk`. Check credential validity, prefix permissions and `GetBucketVersioning` access. The bucket must never have had versioning enabled.

Start a local unsandboxed [daemon](./qwen-serve.md) from a separate workspace, with the default profile and a loopback bind. Pass the [configuration flag](./qwen-serve-config.md) explicitly on launch:

```bash
qwen serve --hostname 127.0.0.1 --backup-config /srv/private/schedule.json
```

Scheduling requires `--profile default` (default) and is rejected with `--join`, `--local-control`, `--managed-only`, `--managed-web-config`, `--agent-host-server`, `--experimental-managed-runtime-worker`, `--experimental-managed-runtime-url`, or a non-loopback `--hostname`. It has no environment-variable fallback. The flag is **not preserved across any restart**: `qwen daemon restart` resets it to default, and update-triggered self-restarts deliberately strip `--backup-config` from the new process's arguments (`stripBackupConfigArgs`). After every restart or update, relaunch `qwen serve` with `--backup-config` and verify new timestamps with `qwen backup list`; scheduling stops silently when the flag is absent.

Use a unique `id` (1–64 ASCII letters, digits, `_` or `-`), a nonblank `name` (1–80 letters, numbers, spaces, `_` or `-`) and an integer `intervalMinutes` from 1 to 35791. The first run waits a full interval after readiness. The same target skips ticks while busy. Take a manual snapshot now if needed and confirm new timestamps with `list` after the interval.

### Respond to warnings

- Invalid private `--backup-config` files or global `context.fileName` values with unsupported names can prevent daemon startup (`Invalid or inaccessible private --backup-config file` followed by a fixed category such as `Unsafe private directory` or `Invalid configuration format` or `Unsupported context.fileName for --backup-config`). `Invalid or duplicate backup schedules disabled` means check IDs, names and intervals. For `Backup failed`, check mounts, space, permissions, key, ID and source stability. For `Backup cancelled` or `Backup shutdown timeout`, verify the last published snapshot rather than assuming success.
- `Backup target disk: Possible backup source loss` blocks publication. Compared with the latest ordinary snapshot, a non-session source disappeared, previously present sessions vanished while requested, file count fell by **more than 50%** or bytes by **more than 70%**. Totals exclude sessions and are also checked with sessions when both snapshots contain them.
- Pause scheduling and check mounts, roots, environment and unintended deletions before retrying. Manual `create` does **not** apply this check and can change the baseline. Preserve good snapshots. Failed runs may leave encrypted blocks without a published manifest; monitor capacity and never infer success from object presence. `publicationResidue.orphanCandidates` counts the `objects/<snapshotId>` directories whose snapshot ID never appeared in a listing and that hold only single-link blocks — a subset of what an interrupted run can leave, and a floor rather than proof of reclaimable space — see [verify a repository without restoring](#verify-a-repository-without-restoring).
