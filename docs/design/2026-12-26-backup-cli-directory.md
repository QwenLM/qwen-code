# Directory backup CLI

[English](2026-12-26-backup-cli-directory.md) | [简体中文](2026-12-26-backup-cli-directory.zh-CN.md)

## Problem and scope

The [directory engine](2026-12-26-backup-engine-directory.md) can store encrypted snapshots, but users need a way to recover after losing their Qwen home. This increment registers `qwen backup` for manual directory operations. It does not include OSS, Managed, scheduling or in-place recovery. The engine and repository format stay unchanged.

## Commands and key custody

- `init --to DIR --key-file KEY [--generate-key] [--repository-id ID]` alone initializes storage. DIR must be an existing absolute directory separate from data roots. Save the returned 32-character lowercase hex ID and a separate secure copy of the private 32-byte binary key. Losing the key prevents recovery.
- Without `--generate-key`, supply an existing key. Generation needs POSIX ownership checks, creates exclusively with mode `0600` and retains a written key even if initialization later fails; if generation fails before writing the key, its empty file is removed so a retry at the same path works. Keep KEY at an absolute path outside the data and repository roots. Results are JSON on stdout; warnings go to stderr, never key bytes.
- Supply `--key-file KEY --repository-id ID` to `create --to DIR [--include-sessions]`, `list --from DIR` and `restore SNAPSHOT --from DIR --to NEW`. Listing reports unreadable manifests separately. Restore only to a new absolute directory outside the protected roots, then inspect before copying data back. `restore` reports the `sources` and `fileCount` it actually restored (older snapshots may contain files that the current collector excludes), whereas `create` reports `excluded` for what its collector filtered.

## Collection and publication

`streamBackupFiles` reads global `QWEN.md`, memory roots (`memories/`, `projects/<key>/memory/`, and `runtimeRoot/imported-project-memory/<64-hex-identity>/`) and, only on request, chat and archive transcripts. Memory directories follow core's `listTrustedMemoryMarkdownFiles` rules: all subdirectories (including dot-named ones) and `.md` files (including `MEMORY.md`, dot-named files and nested `imported/` topics) are collected, skipping top-level `archive/` case-insensitively, symbolic links inside memory roots, and non-Markdown state files. Like core's user-scope scan, a symlinked user `memories` root (dotfiles layout) is followed to its canonical target while inner links stay skipped. Symlinked data roots (`QWEN_HOME`, `runtimeRoot`, `memoryRoot`) are canonicalized with `realpath` before scanning. Restored `project-memory` paths are limited to `projects/<key>/memory/...` and `imported-project-memory/<64-hex>/...`. Memory and session roots independently default to the runtime root. Reject empty data, conflicting paths and detected source changes, and refuse identity checks on volumes reporting inode 0.

Transcripts are opt-in because they may contain sensitive data. Before a session file is delivered to the engine, the first pass checks complete records with core's `isManagedFirstRecord` rule and skips Managed transcripts (never consuming file-count, byte or manifest budget), so `excluded: ["Managed"]` holds for newly created snapshots; their runtime resource directories are never collected. Ordinary sessions require two passes over the original range: validate complete UTF-8 JSONL records and session identity (skipping blank lines and allowing omitted `version`, matching core session readers), omit an unfinished tail, reject complete records over 8 MiB and check the prefix digest. This is not a transactional view of all files.

Use `createStream` and `restoreStream` rather than the 256 MiB buffered path. Exhaust both iterators and verify staged files by reading them back before publication. On Linux, isolated `/usr/bin/python3` calls `renameat2` with no replacement. Without support, exclusive creation and copying are non-atomic: warn, retain an `INCOMPLETE` marker in staging on interrupted copying and retry into a fresh directory. Inspect leftovers before manual cleanup. Use trusted parent directories; identity checks cannot eliminate filesystem races.

## Acceptance and follow-up

Round-trip more than 256 MiB, compare restored bytes after source loss, verify session opt-in and refuse wrong keys, damaged snapshots and existing destinations. Reopen real storage with loss protection enabled: missing, empty and sharply reduced sources must preserve the last healthy snapshot; replenished sources must succeed. This tests the protected engine path, not a new restriction on manual creation. Scheduling and orphan cleanup remain separate work.
