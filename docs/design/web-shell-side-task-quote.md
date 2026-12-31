# Quote a side-task answer in the main chat

[English](web-shell-side-task-quote.md) | [简体中文](web-shell-side-task-quote.zh-CN.md)

## Problem and scope

A side task has its own editor. Selection replies stay there, and copying an answer back loses provenance. Offer an explicit action on a completed assistant text answer, not a summary, reverse selection action, or change to task creation, catalog, state or protocol.

## Design

- `App.tsx` shares the restored panel's editor eligibility checks and owner guard. `ArtifactPanel.tsx` verifies the tab's parent and workspace. Only the connected matching `SideTaskPanel.tsx` session provides the action to `AssistantMessage.tsx` through local context. Keep ordinary quote and copy actions intact. Localize the button and source.
- Append the task title and clicked answer with `formatReplyQuoteBodyAsBlockquote` and `insertText` at the end. Same-session reply links cannot identify a child transcript. Plain quoted text is editable, preserves selections and attachments, and quotes command-like lines too. Never submit, enqueue or interrupt.
- Reveal the composer through the existing drawer/fullscreen path. Write synchronously, never on deferred focus. During switches or split view without the owning editor, hide the action rather than targeting the focused pane.
- When a command draft (or the shell-mode race guard) refuses the quote while the action is visible, leave the draft untouched and show a localized status beside the action; clear it when focus or pointer interaction leaves the action, when the context becomes unavailable, or on a successful quote. Other unavailable parent-owner/editor refusals clear the notice and hide the action through eligibility checks. Entering shell mode normally hides the action through the composer eligibility gate.

## Risks and acceptance

Unit tests cover action eligibility and the selected answer. Chromium checks the real editor and drawer with deterministic session events. Verify existing drafts survive, only the owning draft changes, no prompt or cancellation occurs, and keyboard and narrow layouts work. The title is a snapshot, not a navigation link.

## Open questions

None.
