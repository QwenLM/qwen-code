# Continuing a long Web Shell chat

[English](web-shell-session-continuation.md) | [简体中文](web-shell-session-continuation.zh-CN.md)

## Why

Repeated summarization can lose early details even when the context meter is
low. Today a new chat starts empty, a branch copies history and the topic
suggestion submits the current input immediately. Users need a fresh context
with a way to recover earlier decisions before continuing the same task.

## Behavior

After each ten successful summaries on the active main branch, offer a
dismissible suggestion above the idle composer. Wait for running work,
approvals, queued prompts and higher-priority suggestions. Dismissing the
suggestion, successfully opening the continuation or sending in the original
chat acknowledges that milestone in this browser, scoped by backend,
workspace and session. Switching models leaves the count intact.

Open an editable draft in the same working directory, even if regular new
chats default to a new worktree. This preserves access to uncommitted edits.
Include a removable reference to the source and copy unsent text and
portable file references.
With no text, suggest reading the original chat and continuing where it left
off. Removing the reference also removes an untouched suggestion. Keep both
the source and ordinary new-chat drafts separate. Never send on click or
generate a handoff summary. A failed navigation must not overwrite drafts.

## Implementation and limits

- The core chat recorder stores an absolute count on compression checkpoints.
  Automatic and manual full summaries advance it. Fast compression carries it
  forward. Trimming, failures, skips and subagents do not advance it. Resume
  and rewind use the surviving checkpoint. Older checkpoints without the
  counter start at zero. Both TypeScript and Rust restore the same payload.
- ACP exposes optional `contextSummaryCount` in session context
  `state._meta` and live `session_info_update._meta`. Web Shell uses the
  latest value for that session without polling. Older servers omit the hint.
- The main Web Shell composer uses the existing `@session:<uuid>` and
  [read_session](session-reference-on-demand.md) flow. The first request
  carries the ID. The model can page back through visible history within the
  authorized turn. Unavailable history must be surfaced to the user.
- Only trusted local workspaces with session references and new-chat support
  qualify, including capable embedded hosts. Exclude split panes, Managed,
  SSH, Live, standalone and sessions whose private worktree cannot be
  inherited. No new settings or TUI changes.

## Verification

Check milestones 9, 10, 11 and 20, fast compression, resume, rewind and
dismissal. Cover desktop and touch, preserved text and files, isolated
drafts, navigation races, removed or unavailable references, explicit send
and recovery of an unfinished task through the tool. Check that ordinary
new-chat and topic suggestions still behave as before.
