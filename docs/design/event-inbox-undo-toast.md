# Event Inbox: Unified Undo Toast

[English](event-inbox-undo-toast.md) | [简体中文](event-inbox-undo-toast.zh-CN.md)

## Problem and Scope

Event Inbox previously exposed rollback only for bulk `Done` through an inline undo strip rendered by `InboxLocalActions`. Single-item `Done` / `Done & Next` (and card-level acknowledgement) had no instant undo, forcing users to open the `Resolved` tab and restore items manually.

This slice replaces the inline bulk-undo strip with a single floating 5-second Undo Toast that covers single-item, keyboard (`Alt+E` / `Done & Next`), and bulk acknowledgements, including `onAckAll` from grouped merged-cleanup rows and batch-menu acknowledgements. It is scoped strictly to `packages/web-shell/client/components/event-inbox/` (no daemon API changes and no global `ToastHost` or `i18n.tsx` edits). Snooze reminders and condition-based wake-ups are owned separately by the case-wake implementation already on main (`#21980`).

All new copy lives in `event-inbox-messages.ts` across all six supported Web Shell locales (`en`, `zh-CN`, `zh-TW`, `ja`, `ru`, `ar`).

## Design Decisions

### 1. Unified 5-Second Undo Toast (`InboxUndoToast.tsx`, `EventInboxPanel.tsx`)

- **Trigger Coverage**: Single-item `Done` / `Done & Next` (`Alt+E`), card quick-action acknowledgement, bulk `Done (N)`, batch-menu acknowledgement, and `onAckAll` each surface a floating 5-second Undo Toast (`role="status"`, `aria-live="polite"`) at the bottom of the Event Inbox container (above the narrow mobile side-pane overlay and below Radix overlays). The toast replaces the older inline bulk-undo strip (`InboxLocalActions` now only renders the resolved-tab `Clear` action).
- **Race-Safe Rollback & Focus Restoration**:
  - Each action allocates a monotonic sequence ID and snapshots its exact acknowledgement patch; consecutive actions replace the toast with the latest action and reset the 5-second dismissal timer, so earlier items are never clobbered.
  - `useInboxLocalActions.mark` returns the applied acknowledgement patch; `rollbackAck(patch)` reuses `restorableIds` so later acks or disappeared events are never overwritten. `restoreButton(item, onRestored)` restores an individual resolved card and dismisses any active toast.
  - Undo restores `selectedEventId` only when the original action advanced selection and the user has not manually navigated elsewhere.
- **Keyboard & Touch Ergonomics**: While the toast is visible, `Z` or `Ctrl/Meta+Z` triggers undo unless focus is inside an editable control, terminal (`.xterm`), modal dialog/menu/listbox, or an open floating overlay (`data-slot="popover-content|dropdown-menu-content|select-content"` with `data-state="open"`). Shared guards live in `inbox-keyboard-guards.ts` and are used by both `EventInboxPanel.tsx` and `InboxUndoToast.tsx` without a module cycle. Toast controls meet `44px` minimum touch targets on `@media (pointer: coarse)`, and all CSS uses live `--web-shell-font-scale` tokens with zero new raw-px `font-size` declarations.
- **Portal & Layout Isolation**: The toast renders inside the Event Inbox container using `useWebShellPortalRoot()` and the shared `Button` primitive; it stays disabled while the embedded Inbox Agent view is open.

## Risks and Limitations

- Daemon-level session archive / release / stop actions remain behind confirmation dialogs and are intentionally excluded from local acknowledgement rollback.
- Because the toast holds a single slot, rapid consecutive acknowledgements replace the previous toast; undoing only affects the most recent action while earlier acknowledgements remain final (same tradeoff as the inline strip).
- Cross-tab acknowledgement storage is not live-synchronized by this slice; existing acknowledgement persistence semantics are unchanged.

## Acceptance Criteria and Validation

- `event-inbox-undo-toast.test.tsx` covers the 5-second Undo Toast for `Done & Next`, card acknowledgement, bulk `Done`, exact focus restoration, auto-dismiss after 5 seconds, keyboard `Z` outside inputs and inside search inputs, consecutive-action isolation, resolved-card restore dismissing an active toast, and keyboard guards for `.xterm`, dialogs, menus, listboxes, and open floating overlays.
- `InboxLocalActions.test.tsx` covers `mark` patch return values, `rollbackAck` live-member filtering (later acks, same-millisecond replacement, disappeared events), and `clear`.
- Existing `event-inbox` suites (`event-inbox-model`, `event-inbox-attention`, `event-inbox-i18n`, `InboxLocalActions`, `EventInboxSidePane`, `EventInboxPanel`), `raw-px-font-size-ratchet.test.ts`, `interactive-cards-typography.test.ts`, `typecheck`, and `lint` all pass cleanly.
