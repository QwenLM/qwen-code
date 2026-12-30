# Event Inbox model settings: saved configuration and drafts

[English](inbox-model-ux.md) | [简体中文](inbox-model-ux.zh-CN.md)

## Problem and scope

The scheduler editor mixes model choices with permissions and policies. A disabled save button does not identify the blocking field. Saved pools affect maintenance task routing, so the editor must explain that and warn about conflicting pools. This change affects Web Shell only: no connection probes, new routing behavior, credential access or API changes.

## Design

`InboxSchedulerSettings` shows `InboxModelSummary` from the saved view, not the editable draft. Show the effective mode and unavailable overrides separately. Model registration does not imply connectivity. Explain decision versus new-session scope, preserve inactive choices and do not guess the inherited model ID. Put setup guidance before HTTP safety details. Explain that saved maintenance pools route maintenance tasks, and show routing conflicts (duplicate maintenance cost tier or multiple development pools) before save even when a pool is collapsed; saving with a conflict is blocked.

Keep one revision-bound draft. Surface validation by field, open the containing disclosure on error navigation, and preserve the active settings section across revision remounts. Discard requires confirmation, clears a pending prefilled policy, and restores focus to the active tab. Treat normalized no-op edits as clean so save and refresh controls do not stay blocked. Refresh models stays available while dirty at the same revision; discard the draft on revision changes only after confirmation. Preserve preview and revision checks; do not silently retry rejected writes. Localize the editor in all six locales.

After a confirmed refresh, reset the draft and any suggested policy only when the reload succeeds, even at the same revision. On a settings write conflict, offer to reload or keep the draft at its original revision. Never automatically merge or resubmit. A failed reload preserves edits. Block manage-bar proposal apply while a settings draft is dirty, and preserve drafts when leaving through sidebar navigation after confirmation.

Keep the summary compact on narrow screens, show the pool status once in its heading, label saved decision and new-session models, and distinguish model names from IDs. Associate the selected value and validation message with the picker for screen readers; support hover highlight and IME-safe Escape and Enter.

Confirm before the Ask AI handoff replaces a dirty settings draft, and actually discard that draft on confirmation whichever entry opened the scheduler. Validate policy event kinds, PR signals, playbook IDs and control characters with the daemon schema bounds so unknown values surface on their fields, including knowledge workspace and policy fields.

## Acceptance

Verify in component tests and Chromium that edits do not change the saved summary, disabled creation preserves the model, invalid controls can be reached, discard confirms and restores saved data and focus, and saving uses the existing payload. Check narrow layouts, unavailable models, routing-conflict warnings, dirty-draft guards (handoff, back, sidebar, refresh, manage bar), and the Chrome 149 layout regression. Confirm that unknown policy values are rejected in place and that the Ask handoff guard preserves or discards the draft as chosen. No unresolved protocol decisions.
