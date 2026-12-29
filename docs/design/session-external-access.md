# Session access outside the workspace

[English](session-external-access.md) | [简体中文](session-external-access.zh-CN.md)

## Problem and scope

In AUTO, each external read, write or command working directory can require another manual decision. A user working across projects needs a temporary choice without adding directories to other sessions or future settings.

This applies to the main session’s ordinary tool batches in Web Shell under `qwen serve`. Code Mode tools and subagents keep their own permission checks. Channel sessions and embedded hosts without a session access resolver keep the existing prompts.

## Design

- The daemon resolves the canonical target against its registry for the requesting live ACP session. Use the deepest active trusted workspace, or the containing directory for an unregistered file and the directory itself for a directory operation. Unavailable or untrusted registrations and filesystem roots cannot be granted.
- Web Shell shows the scope and path alongside the one-time and reject choices. The grant covers ordinary reads and writes and allows using the directory for commands. The ACP session remembers only an explicitly selected scope in memory. Recheck the scope and workspace generation on selection and reuse.
- Core skips only the AUTO external boundary check. Explicit rules, protected writes, command review and sandbox constraints remain in effect. No changes to TUI, persistent settings or shared workspace roots.
- If the scope or workspace generation changes while the prompt is open, cancel the tool batch without storing a grant. This follows the existing behavior for a failed permission request.
- A validated selection takes effect before the tool runs and survives interruption of that tool. Already queued prompts still require an answer because each tool may need additional checks. Later AUTO evaluations use the grant, including writes that create new subdirectories under an approved directory.

## Validation and acceptance

Verify a sibling file in the same registered workspace and a child of an unregistered directory. A new session, a different root, a symlink escape or a replaced workspace must not inherit approval. Decline and one-time approval must leave no grant. Check localized labels and visible paths on narrow screens.
