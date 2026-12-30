# Inbox PR review controls

[English](inbox-pr-ui.md) | [简体中文](inbox-pr-ui.zh-CN.md)

## Scope

Expose the review API in the unfiltered Inbox list, not numbered history. Keep existing model settings, attention and recovery intact. The collapsible operator form saves public review fields for restart; inputs are disabled while saving and Save stays focusable. Show task status and fetch plain-text reports and per-request usage only on demand. No publication or verify action.

In a locked workspace only its mappings are editable. Preserve other trusted local mappings on save and reject repository name collisions. After a revision conflict, explicitly refreshing the Inbox reloads settings and revision; background updates in the same scope keep the draft.

## Identity and acceptance

Use trusted local workspace IDs that capabilities marks PR-eligible (`inboxPrEligible !== false`). Reset rows on workspace, generation or client changes and bind details to task, head and session. Ignore late responses and keep unknown tokens distinct from zero. Test switching scopes and malformed responses; verify wrapping, keyboard access and scrolling tables on narrow screens in both themes.
