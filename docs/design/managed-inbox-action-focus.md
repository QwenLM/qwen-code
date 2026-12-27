# Managed inbox action selection

[English](managed-inbox-action-focus.md) | [简体中文](managed-inbox-action-focus.zh-CN.md)

## Problem and scope

The Gateway inbox drops action identity when opening a session. The oldest request can belong to a different child with the same ID. Change only Managed Web Shell selection, not responses, permissions, URLs, Legacy, services, SQL or batch queries.

## Design

`ManagedFleetPendingQueue` passes the item to `ManagedPendingInbox` without changing overview navigation. `ManagedSessionsPage` opens `ownerSessionId` or closes the sidebar without resetting the current composer. `useManagedActions` binds a one-shot intent to provider, client and navigation. Use the next owner read (refresh even in place), not the inbox snapshot or a cached card. Select only a live, unanswered `(actionSessionId, actionId)` through existing selection and revision-scoped drafts. Manual interaction, superseding clicks, leaving or changing identity invalidate stale work. Never retry a missed selection on later polls. Show localized feedback and allow explicit choice instead of silently substituting the oldest card. Ordinary session switches retain existing draft lifetime.

## Acceptance

Check same and different owners, duplicate IDs, delayed reads, drafts, identity changes, expiry and removal in focused tests and isolated desktop/mobile Chromium. No automatic response or URL action state. Run build, types, bundle and managed-host isolation checks. No open protocol questions.
