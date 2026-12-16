# Quiet Managed recap and list progress

[English](recap-s6.md) | [简体中文](recap-s6.zh-CN.md)

## Problem and scope

Managed opens a private dialog on automatic completion, interrupting work. Daemon already shows a dismissible hint. Operators also need dated progress without opening each session. This client-only change does not change history, transport, model selection, Daemon return detection or the manual dialog.

## Design

- In `use-managed-side-queries.ts` and `ManagedSessionsPage.tsx`, show one `AutoRecapHint` in composer status after the existing idle, actor, content version and main input checks. Keep the five-minute opt-in (default off), server deduplication and actor preference independent of Daemon. Explicit panel actions take priority. Clear on dismissal, input, invalidation or owner loss. Never persist the hint.
- Overview and sidebar share `SessionDetailsContent`. `SessionProgress` displays the last turn start (`recencyAt`), pending count and dated goal transition (objective excerpt up to 160 UTF-16 units). Skip read-only details. Event Inbox (#20619) uses the same component for active workspace events. Look up the current catalog row by workspace and session within the current client. Hide progress for resolved events, standalone sessions, unavailable or untrusted scopes and failed catalog reads. Never attach progress to event snapshots. No secondary cache (zero retained rows), cross-mode joins, model calls, history reads or wakeups. Removing or replacing rows on logout or permission change leaves no copy. Prefer an absent preview to guessing scope or freshness. A timestamp describes a snapshot, not a live guarantee.

## Acceptance and limits

Check desktop and phone, localized labels, automatic vs manual presentation, stale and revoked results, colliding IDs and zero additional requests. The shared wrapper accepts `recap` and `onDismiss`; S1 can upgrade it independently. No dependency on unlanded Daemon results. No open protocol questions.
