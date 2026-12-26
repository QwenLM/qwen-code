# List archived sessions from the CLI

[English](sessions-list-archived.md) | [简体中文](sessions-list-archived.zh-CN.md)

## Use case

After archiving a conversation, a user may still need its ID or title. Increasing
`qwen sessions list --limit` cannot find it because the command reads active
sessions only.

## Behavior and scope

With `--archived`, the CLI asks `SessionService.listSessions` for the archived
directory. Without the flag it lists active sessions as before. Selecting one
directory before pagination preserves ordering and the meaning of `--limit`.
Both modes hide internal agent sessions and use the same table and JSON Lines
formats. Listing does not restore, move, or delete transcripts.

## Verification

Test the flag in the CLI sessions list suite and document it in the command
reference. Check mixed active and archived fixtures, an empty archive, and
`--archived --json --limit 1`. Only the newest eligible archived row should
reach stdout in the last case. Any pagination hint belongs on stderr.
