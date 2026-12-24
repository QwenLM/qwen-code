# Reference past sessions in Web Shell

[English](web-shell-session-references.md) | [简体中文](web-shell-session-references.zh-CN.md)

## Problem

Web Shell users need to reference an earlier session from the composer so they can reuse a previous investigation or decision while continuing the current session. A reference should identify the source. The model can read that source when it needs the history.

## Design

The desktop `@` picker and the Add (`+`) menu on desktop and touch share the Sessions search. Users can find active sessions with recorded user input by title or ID. [Cross-workspace search](cross-workspace-session-references.md) is available when the daemon supports it in the receiving workspace and at least one other trusted local workspace. Otherwise the picker filters 20 recent local sessions. Selecting a result displays its title and submits `@session:<uuid>`. Users can also type an ID or an exact, unique local session title. Spaces in a manually entered title use the terminal's backslash escaping.

The daemon advertises `session_references`. Web Shell exposes the category when the capability is present and the composer resolves to a trusted local workspace. The main composer and split panes use their respective workspace identities. Managed, SSH, Live, and standalone composers are outside this feature's scope.

### Drag a sidebar session into the composer

When the session is already visible in the sidebar, users can drag its row directly into the composer instead of searching again in the picker. The sidebar and picker share source eligibility rules. The drag stays local to the Web Shell instance and uses the visible row, so it can reference a session beyond the picker's first page.

Only a compatible composer highlights. It checks its own workspace and session, including in split panes. Dropping appends the same removable title tag as the picker, preserving selected text and attachments. The user sends the message explicitly. Cancelling or releasing over the transcript leaves the draft unchanged. File drops, workspace reordering and row clicks retain their existing behavior.

### Reference resolution

The ACP backend resolves references to IDs under the receiving session's workspace identity and runtime storage. This identity also applies when the receiving session runs from a Git worktree or changes its working directory. The model request carries the submitted message and the deduplicated IDs. A manually typed title accompanies its resolved ID so the model can identify which reference the user meant.

The model can call `read_session` to read an explicitly referenced session during the active turn. Accepted steering messages can add references to that turn. The tool rechecks workspace trust and source eligibility before reading. It returns escaped, untrusted reference material as a tool result. The existing transcript projection keeps visible conversation text and one-line tool statuses, favoring recent messages with a default budget of 8,000 estimated tokens. The tool also bounds the escaped excerpt to 24,000 characters. The user-facing message retains the submitted text, including when reference resolution is cancelled.

Manual title resolution scans the active workspace catalog up to the existing title lookup limit to detect ambiguous titles. Picking a session uses a direct UUID lookup.

References to the current, archived, hidden, missing, or ambiguous sessions stay as literal prompt text. Channel-delivered prompts and automatic Goal prompts keep their existing resolution behavior.

## Verification

On desktop, open **+ → Sessions** and check that the results match the `@` picker. Selecting a session should append its title to the draft and return focus to the composer. Check that the entry is hidden in shell mode and when session references are unavailable.

Drag a saved session into a draft and verify that sending submits its ID once. Check that only the receiving pane changes. Repeat with the receiving session itself, another workspace and a disabled composer. None should highlight or insert a tag. Verify that cancelling clears the highlight.

In a local workspace with a saved conversation, choose the session from the picker and check that the first model request carries its ID without transcript text. When the model calls `read_session`, verify that the excerpt arrives in a tool response. Repeat with a typed ID, an exact title, and an accepted steering message. Switch between two registered workspaces to verify that the picker and tool follow the receiving session's workspace. Try an unmentioned ID or a reference from another turn and verify that the tool declines the read. A missing or ineligible reference should leave the turn able to complete. An older daemon should expose the existing picker categories.
