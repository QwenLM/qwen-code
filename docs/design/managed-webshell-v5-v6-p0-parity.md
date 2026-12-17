# Web Shell Managed Mode P0 Parity Fixes (V5/V6 Acceptance)

[English](managed-webshell-v5-v6-p0-parity.md) | [简体中文](managed-webshell-v5-v6-p0-parity.zh-CN.md)

Status: Implemented and verified locally (2026-12-15)

## Problem Statement

The V5 (session main area) and V6 (mobile layout) cross-mode acceptance audits
identified three P0 regressions where Managed Web Shell diverged from Daemon Web
Shell and blocked daily use:

1. **P0-A — Standalone Managed stop button and `Escape` cancellation failed,
   with three related interaction defects:**
   - `ManagedSessionsPage` gated composer cancellation (`composerCancelEnabled`,
     `composerProps.isRunning`) and the `Escape` listener behind `home`
     (`hostSessionOnly || navigationTarget !== undefined`). Standalone
     `ManagedAgentWebShell` rendered with `home === false`, leaving the composer
     action stuck as a disabled `Send message` button and ignoring `Escape`.
   - In unified mode (`home === true`), a single `Escape` immediately cancelled
     the active Turn instead of matching Daemon's two-press confirmation window
     and overlay/terminal/IME guards.
   - On touch devices, typing a queued follow-up during a running Turn rendered
     both `ChatEditor`'s inline mobile stop button and `ManagedSessionsPage`'s
     external `Cancel turn` button (two visible stop buttons).
   - Terminal Turn failures (`event.type === 'failed'` / `summary.failure`) did
     not tag `source: 'turn_error'` and provided neither a Copy error button nor
     a Retry (`Ctrl+Y` / click) affordance when the session allowed sending.

2. **P0-B — Approval and user-question states crushed the transcript to `0px`
   and clipped the bottom controls:**
   - `ManagedSessionsPage` passed `hideComposerWhenCardActive={false}` to
     `ChatSurface`, keeping the ~126px composer mounted beneath the approval or
     user-question card while the decision container (`shrink-0`) had no height
     ceiling or internal scroll.
   - Combined with the standalone header, workspace/worktree cards, todo list,
     and multi-line single-action switcher, the transcript collapsed to `0px`
     (`15px` in desktop question state) and bottom controls overflowed/clipped
     against `.chatPane { overflow: hidden }`.

3. **P0-C — Mobile software-keyboard occlusion and landscape layout collapse:**
   - Standalone `ManagedAgentWebShell` did not set `data-compact-sidebar` or
     subscribe to `window.visualViewport`, leaving the composer buried behind an
     overlay keyboard.
   - In the unified shell, `App.tsx` wraps `ManagedSessionsPage` in an outer
     `.chatPane` while `ManagedSessionsPage` renders an inner `.chatPane`.
     `.app[data-compact-sidebar] .chatPane` matched both elements, subtracting
     `--web-shell-visual-viewport-inset-bottom` twice (`406.5px` x 2),
     collapsing the transcript to `0px` and floating the composer `175.5px`
     above the keyboard.
   - In standalone landscape mobile viewports (`844x390` and `568x320`),
     multi-row header chrome and static workspace cards consumed 226–258px,
     crushing the transcript to `0px` and pushing the composer past the bottom
     of the viewport (`384px > 320px`).

## Scope Boundaries

- **In scope:** `ManagedSessionsPage.tsx`, new `ManagedSessionsPage.module.css`,
  new `ManagedPendingActionsHeader.tsx`, `ManagedAgentWebShell.tsx`, `App.tsx`
  (sharing `useVisualViewportInset` only), `App.module.css`,
  `managed-session-messages.ts`, and extracted helpers
  (`useVisualViewportInset.ts`, `use-managed-escape-cancel.ts`,
  `managed-turn-retry.ts`), plus collocated unit tests and Playwright E2E tests.
- **Out of scope:** Right panel / terminal / trajectory panels, sidebar
  search/archive/rename parity, Local-to-Managed import, and CLI backend
  `managed-local-*.ts` changes.

## Proposed Solution & Design Decisions

### 1. Shared `useVisualViewportInset` & Nested `.chatPane` Deduplication (P0-C)

- Extract `App.tsx`'s `visualViewportBottomInset` synchronization effect into
  `packages/web-shell/client/hooks/useVisualViewportInset.ts` and reuse it in
  both `App.tsx` and `ManagedAgentWebShell.tsx`.
- `ManagedAgentWebShell` observes its root container width (`<= 760px`, matching
  `ManagedStandaloneSidebar`) to toggle `data-compact-sidebar` and enables
  `useVisualViewportInset` whenever compact or the raw device matches the
  coarse-pointer query (`isCoarsePointerDevice`), independent of the
  `?composer=codemirror` editor backend override. `App.tsx` enables the same
  hook on `compactShell || isCoarsePointerDevice()` so the unified shell lifts
  the composer on coarse-pointer tablets wider than 760px too, keeping the two
  shells in parity.
- In `App.module.css`, apply `--web-shell-visual-viewport-inset-bottom` to
  `.app[data-compact-sidebar] .chatPane` and
  `.app[data-visual-viewport-occluded] .chatPane`, and clear `padding-bottom: 0`
  on any nested `.chatPane .chatPane` descendant so the unified shell applies
  the keyboard lift exactly once.

### 2. Two-Press Escape, Unified Stop Authority, Touch Deduplication, and Failed-Turn Retry (P0-A)

- Remove the `home` gate from `composerCancelEnabled`, `composerProps.isRunning`,
  and Escape cancellation so standalone and unified Managed modes share the
  exact same stop behavior governed by `cancellationEnabled`, `!busy`,
  `summary.capabilities.canCancel`, and `summary.activeTurnId`.
- Extract `useManagedEscapeCancel` (`use-managed-escape-cancel.ts`) wrapping
  `decideEscapeIntent` with a 2000ms confirmation window (`cancelArmed` passed
  to `ChatEditor`), resetting on non-Escape keypresses, timeout, session switch,
  or loss of cancel authority. Blocking covers IME composition (`isComposing`,
  `keyCode === 229`), held-key repeats (`event.repeat`), already-consumed keys
  (`event.defaultPrevented`), blocked targets (terminals,
  `[role="dialog"]`/`[role="alertdialog"]`, keyboard-scoped cards, sidebar
  shells), and open modal surfaces detected through the shared
  `hasOpenModalSurface(portalRoot)` helper (Radix dialog/alert-dialog/drawer
  content, including inside shadow roots; non-modal popovers/details sheets do
  not arm the modal backstop). Any ignored Escape — blocked target, open modal,
  consumed key, or repeat — resets an already-armed confirmation.
- Use `useIsTouchComposer()` in `ManagedSessionsPage` so the external
  `Cancel turn` button inside `composerFooter` renders only on non-touch
  viewports when draft text or attachments turn the primary composer button
  into Send, and keep the in-flow fallback outside `ChatSurface` when
  `!composerVisible && !pendingApproval` (`workspaceTurns: false`), so the
  fallback and the header stop are mutually exclusive. When a decision card
  hides the composer during a running turn, `Cancel turn` renders in the
  session header action row so it stays reachable without consuming vertical
  space; the
  single-pending-action strip stays on one line with a truncated prompt so
  mobile question `Submit` controls stay above the fold. Every running state
  renders exactly one reachable stop control. Task-cancel live-status spans
  render outside the hideable standalone meta row.
- Stamp `source: 'turn_error'` on Managed `failed` transcript events and on a
  summary `failureMessage` only while `summary.phase === 'failed'` (stream-level
  `detail.stoppedReason` values such as `session gone` / `history pruned` are
  never mislabeled) so `SystemMessage` renders its standard Copy error button.
  Forward the failed event `code` as message `data.errorKind` and reuse
  `isRetryableTurnErrorKind` so non-retryable classes such as `loop_detected`
  never offer Retry.
- Extract `managed-turn-retry.ts` to identify a terminal `turn_error` whose
  preceding user prompt is plain text (no unrecoverable attachments), has not
  been superseded by a newer turn or a newer retryable system error, and is
  allowed to send (`recoveryCanSend`, `capabilities.canSend`, `!sendsBlocked`,
  `!pendingHere`, `!pendingElsewhere`, `!requestFailure`, lifecycle blocked,
  model-change and approval-change gates, `summary.phase === 'failed'`). Keep
  the failed-send and turn-error retry affordances mutually exclusive and route
  a failed-send Retry through the composer draft instead of an older turn
  prompt. Mark the turn error `retryable: true` and wire click plus a
  capture-phase `Ctrl+Y` listener (so a composer keymap that prevents default
  cannot hide the shortcut) to resubmit the prompt. A retry that overrides the
  submitted text preserves any unrelated composer draft and never clears or
  overwrites drafts on success or rejection. If the retried submission itself is
  rejected (encoding, pending persistence, guard, or admission failure), clear
  the attempted error id so the retry affordance is restored.

### 3. Bounded Decision Sheet & Short-Viewport Standalone Chrome (P0-B & P0-C)

- Align `ManagedSessionsPage` with Daemon by setting
  `hideComposerWhenCardActive={true}` on `ChatSurface` (draft state stays
  mounted and preserved while hidden).
- Add `ManagedSessionsPage.module.css` to enforce:
  - `.chatSurface { flex: 1 1 0%; min-height: 0; overflow: hidden; }`
  - `.chatTranscript { flex: 1 1 0%; min-height: 96px; }` (`64px` in short
    viewports / keyboard-occluded states; reset to `flex: 0 0 auto; min-height: 0`
    on `[data-managed-empty]` so empty welcome centering is unaffected)
  - `.decisionSheet { flex: 0 1 auto; min-height: 0; max-height: min(60%, 440px); overflow-y: auto; overscroll-behavior: contain; }`
    (`max-height: 64%` on narrow mobile portraits so single-question `Submit`
    controls stay visible above the fold)
  - Compact single-row metadata strip (`ManagedPendingActionsHeader`) when
    `approvals.actions.length === 1` while preserving all accessible labels and
    buttons; capped todo list height while a decision card is active.
- Consolidate standalone session header actions into a single horizontal
  scrollable primary row (merging `ManagedUpgrade` and
  `ManagedSurfaceDecisionsDialog` into the header when a session is open) and
  hide static secondary chrome (`.standaloneMetaRow`,
  `.standaloneSecondaryChrome`, `.composerFixedHint`) under
  `@media (max-height: 520px)` and `:global([data-visual-viewport-occluded])` so
  landscape phones (`844x390`, `568x320`) and overlay-keyboard states always
  retain readable transcript height and keep the composer inside the visible
  viewport. On narrow mobile portraits, static workspace/worktree chrome also
  yields its height while a decision card is active (`.decisionActiveChrome`)
  so the question `Submit` control stays inside the viewport across engine
  font metrics.

## Constraints & Risks

- **File-size ratchet:** `App.tsx` (>31k lines) nets negative lines by
  extracting `useVisualViewportInset`. `ManagedSessionsPage.tsx` delegates new
  logic to independent helpers and a CSS module to stay well within ratchet
  headroom.
- **Browser simulation caveat:** Real Chromium headless verification exercises
  simulated `visualViewport` overlay keyboards and coarse-pointer emulation;
  physical iOS Safari hardware behavior follows the same `visualViewport`
  primitive already shipped in Daemon Web Shell.
- **Existing E2E/unit contracts:** Tests that previously asserted single-press
  Escape or the old external `Cancel turn` button while a composer is visible in
  standalone mode are updated to match the unified composer stop button and
  two-press Escape contract.

## Validation Plan & Acceptance Criteria

1. `npm run build && npm run typecheck` pass across the repository.
2. Targeted unit suites (`useVisualViewportInset.test.tsx`,
   `use-managed-escape-cancel.test.tsx`, `managed-turn-retry.test.ts`,
   `ManagedSessionsPage.v5-v6-p0.test.tsx`, `ManagedSessionsPage.test.tsx`,
   `ManagedAgentWebShell.test.tsx`, `managed-session-messages.test.ts`) pass on
   Node 22.
3. Real headless Chromium verification against the built production bundle
   confirms Before vs After across all three P0 classes:
   - P0-A: Standalone stop button enabled and cancels; 1st Esc arms without
     cancelling, 2nd Esc cancels; touch queued-input state renders exactly 1
     stop button; failed turn renders Copy and Retry and resubmits on click.
   - P0-B: Desktop (`1280x860`) and mobile (`390x844`) approval and question
     states preserve readable transcript height (`>= 96px`) and keep all action
     buttons inside the viewport without clipping.
   - P0-C: Standalone (`390x844`) lifts the composer above the simulated
     keyboard (`bottom <= 437.5`); unified (`390x844`) applies keyboard lift
     only once (`chatPanePaddings: ["406.5px", "0px"]`) with readable transcript
     height; standalone landscape (`844x390`, `568x320`) keeps readable
     transcript height (`>= 64px`) and keeps the composer strictly within the
     viewport.
