# Inbox PR review controls

[English](inbox-pr-ui.md) | [简体中文](inbox-pr-ui.zh-CN.md)

## Scope

Expose the review API in the unfiltered Inbox list, not numbered history. Keep existing model settings, attention and recovery intact. The collapsible operator form saves public review fields for restart; inputs are disabled while saving and Save stays focusable. Show task status and fetch plain-text reports and per-request usage only on demand. No publication or verify action.

In a locked workspace only its mappings are editable. Preserve other trusted local mappings on save and reject repository name collisions. Explicitly refreshing the Inbox re-fetches settings; a clean form adopts the new values and revision, while a dirty form merges server-side updates with the user's edits and keeps the disclosure open. Background updates in the same scope keep the draft.

## Identity and acceptance

Use trusted local workspace IDs that capabilities marks PR-eligible (`inboxPrEligible !== false`), and only mount task sections when `inboxPrTasksAvailable !== false`. Reset rows on workspace, generation or client changes and bind details to task, head and session. Ignore late responses and keep unknown tokens distinct from zero. Test switching scopes and malformed responses; verify wrapping, keyboard access and scrolling tables on narrow screens in both themes.
