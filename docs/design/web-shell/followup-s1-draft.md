# Web Shell: send only the draft

[English](followup-s1-draft.md) | [简体中文](followup-s1-draft.zh-CN.md)

## Problem and decision

This supersedes the single-suggestion Send behavior in the earlier follow-up designs. A prediction can enable Send on an empty editor, expand a hidden prefix on touch or execute a suggested slash command on desktop. Showing a prediction is not consent to send it.

## Scope and implementation

In `useComposerCore.ts`, exclude predictions from both content checks. Route CodeMirror Enter and textarea Send through the same draft reader after any voice finalization. Keep explicit overrides, tags, attachments, command menus and `selectFollowupChip` with its draft protections unchanged. Tab, Right Arrow and tapping the single chip fill an editable draft, never submit. No daemon or settings changes.

## Acceptance

Check both backends with empty drafts, prefixes and slash commands. Only actual draft content may reach the host. Verify explicit acceptance separately, including the touch right key, IME guard and expanded editor. Exercise attachment and history regressions in hook tests and inspect prompt requests in Playwright. No open questions.
