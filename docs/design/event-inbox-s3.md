# Event Inbox: PR bindings and reversible local acknowledgements

[English](event-inbox-s3.md) | [简体中文](event-inbox-s3.zh-CN.md)

## Problem and scope

A session may have several PRs. Filtering by any binding can misclassify the event. Local Done survives reload but history does not; replaying history can resurrect disappeared events. No daemon changes, archive execution or additional polling.

## Design

In `components/event-inbox`, filter PR events before chip counts and `visibleItems` in `EventInboxPanel`. Match the summary number and signal, using the last merged binding for cleanup. Explicit roles take precedence over legacy review provenance for review/verify presets. Exclusions preserve unknowns. Non-PR alerts stay visible. With a binding filter active, only matching PR events participate in selection, bulk mutations and bulk Done. Both selected and filtered Done support undo.

Keep the latest batch patch in memory. Undo compares the acknowledgement instance and current raw fingerprint. Resolved allows individual restoration of current acknowledgements, including after reload. Confirm clearing all local ignores independently of filters. Reconcile from current data only; retain natural history. Existing limits (500 ignores, 200 history rows) and best-effort browser storage apply; no cross-tab transaction.

## Acceptance

Test multiple bindings, non-PR siblings, stale versions, disappearance and re-acknowledgement. In Chromium exercise filtering, batch undo, reload, single restore and cancel/confirm clear with synthetic sessions. No open questions.
