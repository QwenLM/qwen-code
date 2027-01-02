# Diff Remember: Tail File-Change Reminders

[English](2026-12-28-diff-remember.md) | [简体中文](2026-12-28-diff-remember.zh-CN.md)

- Status: Implemented behind an opt-in setting (default off)
- Issue: [#22741](https://github.com/QwenLM/qwen-code/issues/22741)
- Date: 2026-12-28

## Problem

After a user edits a file outside Qwen Code, the model keeps using the content from its previous `read_file` until the user explicitly asks it to re-read the file. `FileReadCache` already knows which files the model read or wrote and whether their `(mtimeMs, sizeBytes)` fingerprint drifted, but it surfaces that stale state only when the model reads or writes the file again. There is no push of changed lines into the next model call.

## Goals

- Track files read or edited by the agent per session, including paths outside `cwd` and `~`, without requiring `.git`.
- Before the next user turn, append one compact `<system-reminder>` with line-numbered changed lines when a tracked file changed on disk.
- Skip a duplicate reminder for a file already attached with `@path` in the same turn.
- Handle deleted or large files with a short re-read note, and enforce strict memory and prompt budgets.
- Clear state with the session lifecycle.
- Ship behind an opt-in setting (`diffRemember.enabled: false` by default).

## Non-goals

- Replacing prior-read overwrite protection: `checkPriorRead` / `FileReadCache` already rejects `Edit` / `WriteFile` against stale files.
- Auto re-read reminders after context compaction (issue #13273).
- Tracking arbitrary shell reads or writes (`cat`, redirections), or `grep` snippets.
- Persisting snapshots across processes or sessions.
- Bridging diff-remember snapshots across execution environments (container subagents, SSH workspaces).

## Architecture

### Reuse `FileReadCache`

`FileReadCache` stays the single source of truth for which files were read or written and for their inode/fingerprint freshness. Additive APIs:

- `listEntries()` returns read-only `FileReadCacheEntrySummary` records (`inodeKey`, `realPath`, `mtimeMs`, `sizeBytes`, `dev`, `ino`).
- `setObserver(observer)` receives accepted `recordRead`, `recordWrite`, `invalidate`, `invalidateByPath`, `clear`, `dropEntries`, and eviction notifications. Staged operations notify only on `FileReadCacheStage.commit()`, not `discard()`.
- `recordRead` / `recordWrite` accept optional `snapshotContent` or `captureSnapshotFromDisk` hints. Existing tool call sites pass them; `grepReadTracking` does not, so grep stays excluded.

No parallel path/fingerprint tracker is introduced. When `fileReadCacheDisabled` is true no entries exist and Diff Remember is inactive. It is also inactive when an execution environment is active (container subagents or SSH workspaces), because those tools execute outside the parent `FileReadCache`; snapshots are not bridged across that boundary in v1.

### Bounded text snapshots

`DiffRememberService` owns only bounded text snapshots indexed by normalized path, with the current `FileReadCache` `inodeKey` and `(mtimeMs, sizeBytes, dev, ino)` fingerprint on each entry:

- up to `100` snapshots, LRU by `lastAccess`;
- maximum `1 MB` per file;
- normalized decoded text (CRLF → LF), `path`, and the stat fingerprint used only to avoid repeating an already-delivered diff.
- Replacing a file via temp+rename rebinds the snapshot to the new inode and diffs against the old content; the agent's own atomic edits replace the same-path snapshot without a false reminder.
- Encoding-aware decoding reuses the read pipeline helpers (UTF-16/GB18030/Shift_JIS where supported) and binary detection does not treat NUL bytes in UTF-16 as binary.

The snapshot layer never upgrades `FileReadCache`'s read baseline after an external edit: the cache remains `stale`, preserving prior-read enforcement. `FileReadCache` invalidation/clear/eviction drops the matching snapshot.

### Tail injection via `LlmClient`

The reminder is added in `LlmClient.sendMessageStream` using the existing per-turn tail drain block (next to `drainPendingMcpServerInstructionsReminder`, `ImageGenerationReminder.drain`, and others). `DiffRememberService.preparePromptReminder()` computes the reminder and a commit callback; after `chat.addHistory({ role: 'user', parts: [{ text: reminder }] })` succeeds, the callback commits snapshot updates. This appends a pure system-reminder history entry at the tail and keeps the cached system/tools/startup prefix unchanged.

Only `SendMessageType.UserQuery` turns inject; `ToolResult`, `Steer`, `Retry`, `Hook`, `Cron`, `Notification`, `Teammate`, `Goal`, and subagents do not.

### `@path`

`readManyFiles` records `@path` attachments through `FileReadCache.recordRead`; passing the snapshot hint refreshes the snapshot before the turn, so the file is not diffed in the same turn. Attachments refresh snapshots through the normal `FileReadCache.recordRead` snapshot hint; the reminder never scans the assembled prompt text, so a textual `@path` that was not actually attached neither refreshes a snapshot nor suppresses its reminder. If an attachment path cannot be observed, the reminder fails open (an extra reminder is safer than a missed change).

## Limits and messages

| Constant                  | Value            |
| ------------------------- | ---------------- |
| `MAX_FILE_BYTES`          | `1048576` (1 MB) |
| `MAX_TRACKED_FILES`       | `100`            |
| `CONTEXT_LINES`           | `3`              |
| `MAX_DIFF_LINES_PER_FILE` | `200`            |
| `MAX_DIFF_BYTES_PER_FILE` | `8192`           |
| `MAX_PROMPT_BYTES`        | `20480`          |
| `MAX_DETAILED_FILES`      | `15`             |

Exact formats match the reference `qwen-diff-reminder` extension, with nested `<system-reminder>` tags escaped in diff lines: detailed `Note:` header + `cat -n` numbered lines; significant change note with `+N/-M`; large-file note; deleted-file note; omitted-file suffix.

## Configuration

A top-level `diffRemember.enabled` setting (boolean, default `false`, requires restart) is wired through `loadCliConfig` into `ConfigParameters.diffRememberEnabled` and exposed via `Config.getDiffRememberEnabled()` / `getDiffRememberService()`. Users enable it in `~/.qwen/settings.json`, `.qwen/settings.json`, or `/settings`.

## Validation

- `diff-remember.test.ts`: snapshot capture through `FileReadCache`, compact `cat -n` diffs, single-delivery behavior, stale read-cache preservation, atomic inode replacement and self-write suppression, deletion-only/multi-hunk/over-limit cases, bounded diff fallback, UTF-16 capture, explicit `@path` attachment handling, per-file and hard prompt limits, LRU eviction, tag/path escaping, and cleanup on cache invalidation/staging.
- `fileReadCache.test.ts`: existing cache behavior remains green; observer/staging and eviction behavior is asserted in `diff-remember.test.ts`.
- `at-path-mentions.test.ts` and the CLI `atCommandProcessor.test.ts`: shared `@path` parser rules.
- `client.diff-remember.test.ts` and `client.diff-remember.flow.test.ts`: tail history append ordering, commit-after-history, no reminder path, no commit on history failure, and full `sendMessageStream` UserQuery injection with Cron/side-query exclusion.
- Tool tests in `read-file.test.ts`, `read-file.diff-remember.test.ts`, `readManyFiles.test.ts`, `write-file.test.ts`, and `edit.test.ts`: snapshot handoff for full/ranged reads, `@path` attachments, writes, edits, and the LRU fast-path re-arm.
- `config.test.ts` and `diff-remember-settings.test.ts`: opt-in default, cache-disabled and execution-environment behavior, snapshot cleanup on new session.
- E2E scenarios: `.qwen/e2e-tests/2026-12-28-diff-remember.md` (local plan; enable the setting, edit a tracked file, verify reminder and stale read-cache behavior).

## Risks

- Worst-case snapshot memory is 100 × 1 MB; acceptable for opt-in v1, tunable later.
- Observer ordering/commit must keep `FileReadCache` read baseline untouched; covered by tests.
- Users with `qwen-diff-reminder` installed may get duplicate reminders; documented.
- Arbitrary shell writes remain untracked; documented limitation.
