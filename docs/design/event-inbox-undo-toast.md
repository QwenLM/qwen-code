# Event Inbox: Unified Undo Toast

[English](event-inbox-undo-toast.md) | [简体中文](event-inbox-undo-toast.zh-CN.md)

## Problem and Scope

Event Inbox previously exposed rollback only for bulk `Done` through an inline undo strip rendered by `InboxLocalActions`. Single-item `Done` / `Done & Next` (and card-level acknowledgement) had no instant undo, forcing users to open the `Resolved` tab and restore items manually.

This slice replaces the inline bulk-undo strip with a single floating 5-second Undo Toast that covers single-item, keyboard (`Alt+E` / `Done & Next`), and bulk acknowledgements, including `onAckAll` from grouped merged-cleanup rows and batch-menu acknowledgements. It is scoped strictly to `packages/web-shell/client/components/event-inbox/` (no daemon API changes and no global `ToastHost` or `i18n.tsx` edits). Snooze reminders and condition-based wake-ups are owned separately by the case-wake implementation already on main (`#21980`).

All new copy lives in `event-inbox-messages.ts` across all six supported Web Shell locales (`en`, `zh-CN`, `zh-TW`, `ja`, `ru`, `ar`).

## Design Decisions

### 1. Unified 5-Second Undo Toast (`InboxUndoToast.tsx`, `EventInboxPanel.tsx`)

- **Trigger Coverage**: Single-item `Done` / `Done & Next` (`Alt+E`), card quick-action acknowledgement, bulk `Done (N)`, batch-menu acknowledgement, and `onAckAll` each surface a floating 5-second Undo Toast (`role="status"`, `aria-live="polite"`). The toast replaces the older inline bulk-undo strip (`InboxLocalActions` now only renders the resolved-tab `Clear` action).
- **Placement Clear of the Composer**: On wide layouts the toast is anchored to the bottom of the left list column, staying clear of the right side-pane composer controls (model picker, Add menu, approval-mode button). In the narrow side-pane overlay it renders inside the overlay above the measured `ChatSurface` composer footer (with an 8px gap, updated through `ResizeObserver` as the footer resizes), remaining inside the 390px viewport without intercepting composer clicks.
- **Race-Safe Rollback & Focus Restoration**:
  - Each action allocates a monotonic sequence ID and snapshots its exact acknowledgement patch; consecutive actions replace the toast with the latest action and reset the 5-second dismissal timer, so earlier items are never clobbered.
  - `useInboxLocalActions.mark` returns the applied acknowledgement patch; `rollbackAck(patch)` reuses `restorableIds` so later acks or disappeared events are never overwritten. `restoreButton(item, onRestored)` restores an individual resolved card and dismisses any active toast.
  - Undo restores `selectedEventId` only when the original action advanced selection, the selection revision is unchanged since that automatic advance, and the user has not navigated elsewhere (including leaving and returning to the same card, e.g. B → C → B).
- **Keyboard & Touch Ergonomics**: While the toast is visible, `Z` or `Ctrl/Meta+Z` triggers undo unless focus is inside an editable control, terminal (`.xterm`), modal dialog/menu/listbox, or an open floating overlay (`data-slot="popover-content|dropdown-menu-content|select-content"` with `data-state="open"`). The logical `event.key` takes precedence for Latin letters (`key='y', code='KeyZ'` and `Ctrl+Y` are ignored; `key='z', code='KeyY'` on QWERTZ works), with `event.code === 'KeyZ'` used only when the key is unidentified. Shared guards live in `inbox-keyboard-guards.ts` and are used by both `EventInboxPanel.tsx` and `InboxUndoToast.tsx` without a module cycle. Toast controls meet `44px` minimum touch targets on `@media (pointer: coarse)`, and all CSS uses live `--web-shell-font-scale` tokens with zero new raw-px `font-size` declarations.
- **Portal & Layout Isolation**: The toast renders inside the Event Inbox list column or narrow overlay using `useWebShellPortalRoot()` and the shared `Button` primitive; it is hidden and disabled while the embedded Inbox Agent view is open, and `Clear` on the resolved tab dismisses any active toast.

## Risks and Limitations

- Daemon-level session archive / release / stop actions remain behind confirmation dialogs and are intentionally excluded from local acknowledgement rollback.
- Because the toast holds a single slot, rapid consecutive acknowledgements replace the previous toast; undoing only affects the most recent action while earlier acknowledgements remain final (same tradeoff as the inline strip).
- Cross-tab acknowledgement storage is not live-synchronized by this slice; existing acknowledgement persistence semantics are unchanged.

## Acceptance Criteria and Validation

- `event-inbox-undo-toast.test.tsx` covers the 5-second Undo Toast for `Done & Next`, card acknowledgement, bulk `Done`, exact focus restoration, auto-dismiss after 5 seconds, keyboard `Z` outside inputs and inside search inputs, modifier/repeat/composition guards, logical-vs-physical key precedence (QWERTZ `y/KeyZ` ignored, `z/KeyY` undoes), consecutive-action isolation, selection-not-hijacked after navigation and after B → C → B reselection, `Clear` and resolved-card restore dismissing an active toast, hiding while Inbox Agent is open, ARIA status/action semantics, `.xterm`/dialog/menu/listbox/overlay guards, and the 44px coarse-pointer CSS rule.
- `InboxLocalActions.test.tsx` covers `mark` patch return values, `rollbackAck` live-member filtering (later acks, same-millisecond replacement, disappeared events), and `clear`.
- `web-shell.event-inbox-undo-toast.spec.ts` is a Playwright `@smoke` browser test verifying that on wide and narrow layouts the visible Undo Toast stays clear of the side composer so both the model picker and Add menu receive real clicks, and that the Undo button receives clicks and restores the card/selection.
- Existing `event-inbox` suites (`event-inbox-model`, `event-inbox-attention`, `event-inbox-i18n`, `InboxLocalActions`, `EventInboxSidePane`, `EventInboxPanel`), `raw-px-font-size-ratchet.test.ts`, `interactive-cards-typography.test.ts`, `typecheck`, and `lint` all pass cleanly.
