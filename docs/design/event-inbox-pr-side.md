# PR actions in the Event Inbox side pane

[English](event-inbox-pr-side.md) | [简体中文](event-inbox-pr-side.zh-CN.md)

## Problem and scope

A badge can open a different binding from the one that raised the event. Support in-place decisions without new polling, daemon APIs or changes to operations events (S4).

## Design

- Carry the winning URL through `overview-model.ts`. Fingerprints use host/repository/number, not raw URLs; older number-only acknowledgements can resurface once. In `EventInboxSidePane`, portal the embedded session’s controls to its header. Project only this binding into `SessionPrHeaderStatusView` for desktop details and the mobile sheet. Reuse workspace bindings, confirmation dialogs and Watch & Fix. Reconcile only the affected workspace after requests.
- Session PR APIs address numbers. Fail closed for duplicate numbers, inconsistent URLs, unavailable owners and resolved snapshots. Allow manual refresh for old observations but withhold writes until fresh. Reset dialogs when the target changes.
- Offer a signal-specific prompt only for idle `pr_attention` fix or unclassified bindings. Confirm the URL and instruction before sending through the embedded provider, never the outer session. Recheck freshness and suppress duplicate submission.

## Acceptance and risks

Exercise desktop and phone against isolated mock routes, including a non-latest binding. Verify no implicit PR refresh, exact prompt destination and negative gates in focused tests. The daemon remains authoritative for permissions and races after dispatch. No open protocol questions.
