# Event Inbox: Snooze and Undo Toast

[English](event-inbox-snooze-and-undo.md) | [简体中文](event-inbox-snooze-and-undo.zh-CN.md)

## Problem and Scope

Event Inbox previously supported only binary triage: leave an event active in `Inbox`, or mark it `Done` (locally acknowledged until its fingerprint changes). Users had no way to defer non-urgent alerts until a chosen time without losing track of them, and only bulk `Done` exposed an inline undo bar — single-item `Done` / `Done & Next` had no instant rollback and could leave the user hunting through `Resolved`.

This slice is scoped strictly to `packages/web-shell/client/components/event-inbox/` (no daemon API changes, no global `ToastHost` or `i18n.tsx` edits). All new copy lives in `event-inbox-messages.ts` across all six supported Web Shell locales (`en`, `zh-CN`, `zh-TW`, `ja`, `ru`, `ar`).

## Design Decisions

### 1. Snooze Model, Persistence, and Automatic Wake-up

- **Persistence (`event-inbox-snooze.ts`)**: Stores per-event snooze entries under `localStorage` key `qwen-web-shell-event-inbox-snoozes-v1` (`{ snoozeUntil, snoozedAt, fingerprint? }`), bounded to `500` entries and guarded against prototype-polluting keys and malformed JSON. Each new entry binds to the active item `fingerprint` so an orphaned snooze cannot hide a fresh occurrence of the same event after an auto-resolve. If `localStorage` throws (private mode or quota errors), state falls back cleanly to an in-memory map. Expired entries (`snoozeUntil <= now`) are pruned automatically on read, write, and wake-up.
- **Presets and Custom Picker (`InboxSnoozeMenu.tsx`)**: Offers concise local-time presets — `In 1 hour`, `Later today` (14:00 before noon, 18:00 before 17:00, 21:00 before 20:00, omitted from 20:00 onward so every preset stays strictly increasing), `Tomorrow 9:00`, `Next Monday 9:00` (advances +8 days on Sunday so it never collides with tomorrow's Monday), plus an inline `datetime-local` custom picker validated against invalid dates, past timestamps, and times more than one year out. Preset computation runs only while the popover is open.
- **Queue Projection and Attention Badge (`event-inbox-model.ts`, `event-inbox-attention.ts`)**:
  - `reconcileEventInbox` and `reprojectEventInboxState` exclude actively snoozed items from `Inbox` and `All activity`, placing them into `snoozedItems` ordered soonest wake-up first.
  - Local acknowledgements (`ackMap`) take precedence over snooze; marking a snoozed item done clears its snooze entry and records it in the undo snapshot.
  - If an item's underlying condition resolves while snoozed, it leaves `snoozedItems` and records as `auto_resolved`.
  - `deriveEventInboxAttentionCount` omits snoozed blocking approvals/questions (respecting permission-over-question precedence), turn errors, and daemon issues from the sidebar badge (PR watch counts passed as an external aggregate are unchanged).
- **Lightweight Auto Wake-up**: Both `EventInboxPanel` and `useEventInboxAttentionCount` schedule a single `setTimeout` only when an active snooze exists (clamped to `24h` to avoid 32-bit timer overflow) and listen to `document` `visibilitychange` (`visible`) so snoozes that expire during sleep wake immediately on foreground return. Cross-tab changes synchronize via `storage` and `qwen:event-inbox-snoozes-changed`.
- **Snoozed View**: To avoid permanent screen-footprint bloat, the `Snoozed` tab appears in the tab bar only when at least one item is snoozed or while the user is viewing it. Each snoozed card and side-pane header displays the target wake time, live remaining duration (refreshed every 60s only while viewing `Snoozed`), one-click `Wake now`, and reschedule controls.

### 2. Unified 5-Second Undo Toast

- **Trigger Coverage (`InboxUndoToast.tsx`, `EventInboxPanel.tsx`)**: Single-item `Done` / `Done & Next` (`Alt+E`), bulk `Done (N)` / batch ack, `Snooze` (including reschedules), and `Wake now` each surface a floating 5-second Undo Toast (`role="status"`, `aria-live="polite"`) inside the Event Inbox container (z-index above the narrow mobile side-pane overlay and below Radix overlays). It replaces the duplicate inline bulk-undo strip while preserving `data-testid="event-inbox-undo"` and existing `useInboxLocalActions` hook contracts.
- **Race-Safe Rollback & Focus Restoration**:
  - Each action records a monotonic sequence ID and an exact patch + previous-entry snapshot; consecutive actions replace the toast with the latest action so earlier items are never clobbered.
  - Ack rollback reuses `restorableIds` so later acks or disappeared events are never overwritten.
  - Snooze rollback verifies reference identity on the untouched entry (preserved across unrelated expiry prunes and cross-tab storage rewrites that leave the entry unchanged) and restores the previous future `snoozeUntil` when undoing a reschedule.
  - Undo restores `selectedEventId` synchronously only when selection had advanced as a direct result of that action and the user has not manually navigated elsewhere.
- **Keyboard & Touch Ergonomics**: While the toast is visible, `Z` or `Ctrl/Meta+Z` triggers undo unless focus is inside an editable control, terminal (`.xterm`), modal dialog, or open floating overlay. All popover menu items, custom inputs, and toast controls meet `44px` minimum touch targets on `@media (pointer: coarse)`, and all CSS uses live `--web-shell-font-scale` tokens with zero new raw-px `font-size` declarations.
- **React 18/19 & Portal Isolation**: `InboxSnoozeMenu` uses shared `ui/popover` (`useWebShellPortalRoot()`) and wraps its `asChild` trigger (`InboxSnoozeTriggerButton`) with `React.forwardRef`.

## Risks and Limitations

- Snooze state is browser-local (`localStorage`), matching existing local acknowledgements (`ackMap`); it does not sync across devices or persist on the daemon.
- `prWatchNeedsHumanCount` in `useEventInboxAttentionCount` is an external numeric aggregate and is not individually snoozable from Event Inbox.
- Daemon-level session archive (`archiveSessionsData`) remains behind its confirmation dialog and is intentionally excluded from local `ackMap`/`snoozeMap` undo.

## Acceptance Criteria and Validation

- Unit and component tests in `event-inbox-snooze-undo.test.tsx`, `event-inbox-snooze-helpers.test.ts`, and `event-inbox-snooze-ui.test.tsx` verify preset monotonicity (including afternoon/evening and Sunday), custom datetime validation, storage fault tolerance/pruning/malformed-JSON and prototype-key rejection, fingerprint-bound reconciliation, attention badge precedence and wake-up (timer + `visibilitychange`), `React.forwardRef` + `useWebShellPortalRoot()` portal containment and focus management, and Undo Toast rollback across single/bulk ack, snooze, reschedule, unsnooze, cross-tab storage rewrites, keyboard guards, and consecutive-action isolation.
- Existing `event-inbox` suites (`event-inbox-model`, `event-inbox-attention`, `event-inbox-i18n`, `InboxLocalActions`, `EventInboxSidePane`, `EventInboxPanel`), `raw-px-font-size-ratchet.test.ts`, `interactive-cards-typography.test.ts`, `typecheck`, and `lint` all pass cleanly.
