# Diff Remember

[English](diff-remember.md) | [简体中文](diff-remember.zh-CN.md)

Diff Remember tells the model when a file it read or edited changed on disk after that access. It is **opt-in** and disabled by default.

## Enable it

Add `diffRemember.enabled: true` to your user settings (`~/.qwen/settings.json`) or project settings (`.qwen/settings.json`):

```json
{
  "diffRemember": {
    "enabled": true
  }
}
```

You can also toggle **Enable Diff Remember** in `/settings`. Restart Qwen Code after changing the setting.

The feature uses the session file-read cache, so it is inactive when `fileReadCacheDisabled` is active (for example, in managed sessions) or when tools run through an execution environment, such as container subagents (`QWEN_AGENT_EXECUTION_BACKEND` / `executionBackend: container`) or SSH workspaces.

## Behavior

Qwen Code tracks files used by `read_file`, `read_many_files` / `@path`, `write_file`, `edit`, `notebook_edit`, and tracked `sed` edits from the shell tool. Before the next user prompt, it compares each tracked file with its saved snapshot. If the file changed, Qwen Code appends one `<system-reminder>` to the end of the conversation history without changing the cached prompt prefix.

The reminder numbers lines in the new file and includes `3` lines of context around each change:

```text
<system-reminder>
Note: /path/to/data.json changed on disk since you last read it. That's usually deliberate, so take it as the current state rather than reverting it; if the change looks wrong, say so rather than undoing it yourself — otherwise no need to call it out. Here are the relevant changes (shown with line numbers):
12	  "status": "approved"
</system-reminder>
```

Delivering the reminder updates the snapshot, so the next turn does not repeat it. It does not clear the file's stale state in the read cache: the model still has to re-read the file before `edit` or `write_file`.

## Special cases

- **`@path` attachment**: if the current prompt already attaches the file with `@path`, its content is already in context, so the reminder is skipped for that turn. Later edits are still detected.
- **Deleted file**: the snapshot is removed and the reminder says `Note: <path> was deleted on disk since you last read it.`
- **File larger than 1 MB**: the snapshot is removed and the reminder says `Note: <path> changed on disk and is larger than 1 MB. Read it again via read_file before relying on its contents.`
- **Diff above 200 lines or 8 KB**: the diff is replaced with `Note: <path> changed on disk significantly (+N/-M lines). Read it again via read_file before relying on its contents.`
- **Prompt budget exceeded**: beyond `15` detailed files or `20 KB` of reminder text, remaining files are listed as `<path> (changed on disk, diff omitted due to context budget)`.

## Limits

| Limit                         | Value                    |
| ----------------------------- | ------------------------ |
| Tracked files (LRU)           | `100`                    |
| Maximum tracked file size     | `1 MB` (`1048576` bytes) |
| Context lines per change      | `3`                      |
| Max diff lines per file       | `200`                    |
| Max diff bytes per file       | `8192`                   |
| Max detailed files per prompt | `15`                     |
| Max reminder bytes per prompt | `20480`                  |

## Limitations

- `grep` results and arbitrary shell reads or writes (`cat`, redirections, scripts) are not tracked; `sed` edits made through the shell tool are tracked.
- State follows the session file-read cache and is cleared when the session or working directory changes.
- Tool calls executed through an execution environment (container subagents or SSH workspaces) are not tracked; `diffRemember.enabled` reports inactive in those sessions.
- If you also install the `qwen-diff-reminder` extension, both features can emit reminders. Keep only one enabled (`diffRemember.enabled: false`, or disable/remove the extension).
- This is separate from the automatic re-read reminder after context compaction.
