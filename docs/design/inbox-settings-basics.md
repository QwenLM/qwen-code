# Event Inbox: identifiable projects and processing modes

[English](inbox-settings-basics.md) | [简体中文](inbox-settings-basics.zh-CN.md)

## Scope

The editor in #23103 has searchable models and draft protection but still shows project IDs and an unexplained global mode. Keep its sections, model eligibility, saved summary, validation and API unchanged.

## Design

- Pass trusted visible project labels from EventInboxPanel through InboxAgent and InboxScheduler to InboxSchedulerSettings. Mark the current directory, distinguish duplicate names by location and fall back to IDs. Grants, knowledge and policies share labels, never values: the server still supplies candidate IDs.
- Explain that the default session model is independent of the decision model. Explicit overrides prevent restricted session creation. Preserve the unavailable model repair path.
- Rename the entry and heading to Smart processing settings. Use four described radio cards for global mode only. Keep policy mode compact. Localize all six languages.

## S4: Progressive disclosure

Keep the decision picker visible. Use a closed native disclosure for the optional session override and pools. In assist and automatic modes, summarize the draft session model on the disclosure. Off and observe still allow advance configuration. Keep controls mounted so switching modes preserves drafts and first-error navigation opens both the disclosure and the pool card.

## S5–S6: Errors and guidance

Count only session override and pool errors on the advanced disclosure. Keep the global first-error action. Omit empty pools and irrelevant session defaults from the saved summary, but always identify missing models. Describe valid drafts separately before saving. Surface refresh when the catalog is empty and offer a shortcut to project access when a project can be selected. Neither shortcut grants access or saves changes.

## S7: Project access

Search multiple projects by name, trusted location or ID. Filter only the visible rows; count all selected IDs, and keep unavailable grants reachable. Before removing a referenced project, show the affected knowledge count and policy names. Cancel leaves the draft untouched. Confirm removes only the grant from the draft; existing validation requires repairing references before saving.

## S9: Policy choices

Use the core validation vocabulary for localized event, signal and playbook choices. Show signal filters for PR attention or when saved signals need repair. Unchecking the event never clears filters. Keep unknown IDs visible and removable; validation still blocks saving them. Preserve the same ordered IDs for preview and save. Editing playbooks never grants an action.

## S10: Rule templates and summaries

Offer four PR rule templates aligned with backend playbooks: failing CI, review feedback, merge conflicts and PR maintenance. Each template generates a unique ID, fills localized name, event, signals, playbook action and playbook ID, and starts disabled, in observe mode, with no projects preselected. Show a plain-language summary on every policy card and fold ID, match conditions, allowed actions, playbooks and instructions into a disclosure that starts closed for template-created and valid saved rules, while staying open for manual policies, learning drafts and policies with condition errors.

## Acceptance

Verify same-name and missing projects, unchanged saved IDs, keyboard mode changes, disabled controls during saves, draft refresh, and narrow screens. Do not change permissions or session creation.
