# Event Inbox: Unified Undo Toast

[English](event-inbox-undo-toast.md) | [简体中文](event-inbox-undo-toast.zh-CN.md)

## Problem and Scope

Event Inbox previously exposed rollback only for bulk `Done` through an inline undo strip rendered by `InboxLocalActions`. Single-item `Done` / `Done & Next` (and card-level acknowledgement) had no instant undo, forcing users to open the `Resolved` tab and restore items manually.

This slice replaces the inline bulk-undo strip with a single dedicated-row 5-second Undo Toast that covers single-item, keyboard (`Alt+E` / `Done & Next`), and bulk acknowledgements, including `onAckAll` from grouped merged-cleanup rows and batch-menu acknowledgements. It is scoped strictly to `packages/web-shell/client/components/event-inbox/` (no daemon API changes and no global `ToastHost` or `i18n.tsx` edits). Snooze reminders and condition-based wake-ups are owned separately by the case-wake implementation already on main (`#21980`).

All new copy lives in `event-inbox-messages.ts` across all six supported Web Shell locales (`en`, `zh-CN`, `zh-TW`, `ja`, `ru`, `ar`).

## Design Decisions

### 1. Unified 5-Second Undo Toast (`InboxUndoToast.tsx`, `EventInboxPanel.tsx`)

- **Trigger Coverage**: Single-item `Done` / `Done & Next` (`Alt+E`), card quick-action acknowledgement, bulk `Done (N)`, batch-menu acknowledgement, and `onAckAll` each surface a floating 5-second Undo Toast (`role="status"`, `aria-live="polite"`). The toast replaces the older inline bulk-undo strip (`InboxLocalActions` now only renders the resolved-tab `Clear` action).
- **Dedicated Layout Row (Never Overlays Controls)**: Toast placement is part of layout flow instead of an overlay. On wide and narrow-list layouts it renders as a dedicated flex row at the bottom of the left list column; the header, controls/filters, and list are wrapped in a scrollable `leftScrollRegion` (`flex: 1 1 auto; min-height: 0; overflow-y: auto`), so even when Filters expansion fills a 320px-tall viewport the upper content shrinks/scrolls together while the Toast row stays pinned and visible (bulk `Done (N)` remains immediately undoable). In the narrow side-pane overlay it is passed as a `banner` slot rendered between the side-pane header/action bar and the scrollable body/composer, so it cannot cover `Done`, `Done & Next`, the model picker, Add menu, or approval-mode buttons even at short viewports (e.g. 390×320) or with an expanded multiline composer. When a very short viewport clips the composer footer, the nested narrow `ChatPane` root (`[data-testid='chat-pane']`) is made vertically scrollable (`overflow-y: auto`), so a real wheel/touch swipe reveals the composer controls instead of relying on programmatic `scrollIntoView`.
- **Race-Safe Rollback, Focus Restoration & Stable Deadline**:
  - Each action allocates a monotonic sequence ID, stores an absolute `expiresAt = Date.now() + 5000`, and snapshots its exact acknowledgement patch; consecutive actions replace the toast with the latest action, so earlier items are never clobbered.
  - The countdown timer schedules only the remaining time until `expiresAt`. Switching between the narrow overlay banner and the list-column row remounts the toast without restarting the five-second window, and `Z` has no effect after the original deadline.
  - `useInboxLocalActions.mark` returns the applied acknowledgement patch; `rollbackAck(patch)` reuses `restorableIds` so later acks or disappeared events are never overwritten. `restoreButton(item, onRestored)` restores an individual resolved card and dismisses any active toast.
  - Undo restores `selectedEventId` only when the original action advanced selection, the selection revision is unchanged since that automatic advance, and the user has not navigated elsewhere (including leaving and returning to the same card, e.g. B → C → B).
- **Keyboard & Touch Ergonomics**: While the toast is visible, `Z` or `Ctrl/Meta+Z` triggers undo unless focus is inside an editable control, terminal (`.xterm`), modal dialog/menu/listbox, or an open floating overlay (`data-slot="popover-content|dropdown-menu-content|select-content"` with `data-state="open"`). The logical `event.key` takes precedence for Latin letters (`key='y', code='KeyZ'` and `Ctrl+Y` are ignored; `key='z', code='KeyY'` on QWERTZ works), with `event.code === 'KeyZ'` used only when the key is unidentified. Shared guards live in `inbox-keyboard-guards.ts` and are used by both `EventInboxPanel.tsx` and `InboxUndoToast.tsx` without a module cycle. Toast controls meet `44px` minimum touch targets on `@media (pointer: coarse)`, and all CSS uses live `--web-shell-font-scale` tokens with zero new raw-px `font-size` declarations.
- **Portal & Layout Isolation**: The toast renders inside the Event Inbox list column or narrow overlay using `useWebShellPortalRoot()` and the shared `Button` primitive; it is hidden and disabled while the embedded Inbox Agent view is open, and `Clear` on the resolved tab dismisses any active toast.

## Risks and Limitations

- Daemon-level session archive / release / stop actions remain behind confirmation dialogs and are intentionally excluded from local acknowledgement rollback.
- Because the toast holds a single slot, rapid consecutive acknowledgements replace the previous toast; undoing only affects the most recent action while earlier acknowledgements remain final (same tradeoff as the inline strip).
- Cross-tab acknowledgement storage is not live-synchronized by this slice; existing acknowledgement persistence semantics are unchanged.

## Acceptance Criteria and Validation

- `event-inbox-undo-toast.test.tsx` covers the 5-second Undo Toast for `Done & Next`, card acknowledgement, bulk `Done`, exact focus restoration, auto-dismiss after 5 seconds, stable remaining deadline across remount and narrow-overlay-to-list view switches (`Z` ignored after the original deadline), keyboard `Z` outside inputs and inside search inputs, modifier/repeat/composition guards, logical-vs-physical key precedence (QWERTZ `y/KeyZ` ignored, `z/KeyY` undoes), consecutive-action isolation, selection-not-hijacked after navigation and after B → C → B reselection, `Clear` and resolved-card restore dismissing an active toast, hiding while Inbox Agent is open, ARIA status/action semantics, `.xterm`/dialog/menu/listbox/overlay guards, and the flow-row/44px coarse-pointer CSS rules.
- `InboxLocalActions.test.tsx` covers `mark` patch return values, `rollbackAck` live-member filtering (later acks, same-millisecond replacement, disappeared events), and `clear`.
- `web-shell.event-inbox-undo-toast.spec.ts` contains four Playwright `@smoke` browser tests: wide/narrow composer model-picker + Add + Undo real clicks, short-viewport (`390×320`) `Done`/`Done & Next`/Undo hit-tests with real mouse clicks plus a real wheel gesture over the nested narrow `ChatPane` before hit-testing the composer footer controls, a `568×320` multiline expanded-composer scenario verifying `Done & Next` stays clickable with the toast visible, and bulk `Done (3)` with Filters expanded at `390×320` checking the pinned Undo row stays in-viewport and real-click Undo restores all three items without changing layout.
- Existing `event-inbox` suites (`event-inbox-model`, `event-inbox-attention`, `event-inbox-i18n`, `InboxLocalActions`, `EventInboxSidePane`, `EventInboxPanel`), `raw-px-font-size-ratchet.test.ts`, `interactive-cards-typography.test.ts`, `typecheck`, and `lint` all pass cleanly.
