# Event Inbox model settings: saved configuration and drafts

[English](inbox-model-ux.md) | [简体中文](inbox-model-ux.zh-CN.md)

## Problem and scope

The scheduler editor mixes model choices with permissions and policies. A disabled save button does not identify the blocking field. A configured pool can look like live routing. This change affects Web Shell only: no connection probes, routing, credential access or API changes.

## Design

`InboxSchedulerSettings` shows `InboxModelSummary` from the saved view, not the editable draft. Show the effective mode and unavailable overrides separately. Model registration does not imply connectivity. Explain decision versus new-session scope, preserve inactive choices and do not guess the inherited model ID. Put setup guidance before HTTP safety details. Label pools as configuration only even when collapsed.

Keep one revision-bound draft. Surface validation by field, open the containing disclosure on error navigation, and allow discarding edits. Preserve preview and revision checks; do not silently retry rejected writes. Localize the editor in all six locales.

After a confirmed refresh, reset the draft and any suggested policy only when the reload succeeds, even at the same revision. On a settings write conflict, offer to reload or keep the draft at its original revision. Never automatically merge or resubmit. A failed reload preserves edits.

Keep the summary compact on narrow screens, show the pool status once in its heading and distinguish model names from IDs. Associate the selected value and validation message with the picker for screen readers.

Confirm before the Ask AI handoff replaces a dirty settings draft. Validate policy event kinds, PR signals, playbook IDs and control characters with the daemon schema bounds so unknown values surface on their fields.

## Acceptance

Verify in component tests and Chromium that edits do not change the saved summary, disabled creation preserves the model, invalid controls can be reached, discard restores saved data, and saving uses the existing payload. Check narrow layouts and unavailable models. Confirm that unknown policy values are rejected in place and that the Ask handoff guard preserves or discards the draft as chosen. No unresolved protocol decisions.
