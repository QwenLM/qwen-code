# Event Inbox model pool cards

[English](inbox-model-pools.md) | [简体中文](inbox-model-pools.zh-CN.md)

## Scope

The long inline editor makes pools difficult to compare. `InboxModelPools` presents the parent draft as cards, not live routes. Only the scheduler owns authorization, validation, discard, preview and save. No protocol or scheduling change.

## Interaction

Use one native disclosure per pool so the existing first-error action opens the right editor. Keep invalid controls mounted and show the first error on the summary. Allocate unused editable IDs only for additions and copies. Copy members independently. Confirm deletion and restore keyboard focus after structural changes. Track row identity separately from editable IDs and positions; never store UI keys in the payload.

## Acceptance

Test edits, discard, unavailable choices, copying, error navigation, focus and six locales in isolation. At integration, check keyboard and touch at narrow and desktop widths in both themes, and verify the existing save payload. No open protocol questions.
