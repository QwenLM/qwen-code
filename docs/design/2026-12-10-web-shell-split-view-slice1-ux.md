# Web Shell Split View Improvements — Slice 1: Header Status, Return Semantics, Shortcuts, and Picker UX

[English](2026-12-10-web-shell-split-view-slice1-ux.md) | [简体中文](2026-12-10-web-shell-split-view-slice1-ux.zh-CN.md)

**Status:** Implemented
**Date:** 2026-12-10
**Scope:** `packages/web-shell` (Slice 1 of Split View UX improvements)

## 1. Problem Statement & Current State

Web Shell Split View lets users monitor and interact with up to `MAX_SPLIT_PANES` (6) sessions side by side, but several everyday workflow rough edges remain:

1. **Duplicate global QR action in every pane header:** `App.tsx` renders `LocalControlQrButton` inside `defaultPaneHeaderActions`, causing N mounted panes to render N identical global Mobile access QR buttons.
2. **Low scannability and missing quick recovery in pane headers:** `ChatPane` only shows a workspace tag and title in its header (status, git branch, and PR state require hovering `SessionDetailsTooltip`). There is no one-click action to jump from a pane straight into single-chat view for that session, and the `.connectionError` banner offers no reconnect action.
3. **Unconditional Back navigation:** `handleSplitExit` in `App.tsx` always calls `openPanel('sessions')` (Session Overview), even when the user entered Split View from single-chat view via the sidebar button, `Cmd/Ctrl+\`, or the sidebar session menu.
4. **One-way `Cmd/Ctrl+\` shortcut and limited Split View keyboard navigation:** Pressing `Cmd/Ctrl+\` while already inside Split View is a no-op instead of toggling back to the previous view. Within Split View, jumping to the next pane awaiting input or moving across panes requires reaching for the pointer.
5. **High friction when switching maximized panes:** Maximizing one pane hides the other panes, forcing a "restore → locate pane → maximize" loop to switch focus between maximized sessions.
6. **Basic `+ Add session` picker:** The picker in `SplitView.tsx` is a plain `<ul>` with no search filtering, no arrow-key listbox navigation, and no session status/recency metadata.

## 2. Goals & Non-Goals

### Goals (Slice 1)

1. Remove `LocalControlQrButton` from per-pane `defaultPaneHeaderActions` and render it at most once in the Split View toolbar when `header.showMobileAccess` is enabled (preserving the single-chat header entry untouched).
2. Enhance `ChatPane` headers and error banners:
   - Compact, always-visible status dot before the pane title for `error`, `approval`, and `running` states (priority: `error > approval > running`, omitted when `idle`).
   - Optional compact read-only git branch and latest PR summary that follows `PaneHeaderActions`'s narrow-width degradation strategy (hiding read-only metadata before collapsing host actions, without altering `SessionDetailsTooltip`).
   - A "Open in chat" (`onOpenInChat`) button in the pane header trailing actions that exits Split View and loads/focuses that session in single-chat view (preserving multi-workspace `workspaceCwd`).
   - A "Reconnect" button inside `.connectionError` that reloads/reconnects the pane via `actions.loadSession` with the pane's session context.
3. Record and honor the Split View entry source (`'sessions' | 'chat'`) on exit, persisting it in `sessionStorage` alongside the split pane set so refreshes preserve Back semantics while keeping Session Overview, `?split=` deep-link, and controlled-host defaults intact.
4. Make `Cmd/Ctrl+\` toggle Split View on/off when Split View is the active view (`mainView === 'split' && activePanel === null`), and add non-conflicting Split View keyboard shortcuts (`Alt+Shift+P` for next pending approval pane, `Alt+Shift+[` / `Alt+Shift+]` to cycle panes, plus hardened `Escape` to restore maximize) that never steal keys from editable inputs, CodeMirror composers, approval overlays, modals, popovers/menus, or Web Terminal.
5. Render a compact horizontally scrollable pane tab strip below the Split View toolbar whenever `maximizedPaneId !== null` and at least two panes are mounted, allowing one-click (and arrow-key) switching between maximized panes while preserving mounted state and drafts.
6. Extract and upgrade the `+ Add session` picker into `SplitViewSessionPicker.tsx` with instant search (matching title, session ID, workspace label, and branch), full keyboard navigation (`ArrowDown`, `ArrowUp`, `Enter`, `Escape`), lightweight status/recency metadata, bounded width (`max-width: min(560px, calc(100cqi - 28px), calc(100vw - 28px))`), RTL logical alignment, and React 18/19 `forwardRef` support.

### Non-Goals (Deferred to Slices 2 & 3)

- Grid layouts, drag-to-resize panes, pane reordering, creating new sessions inside Split View, or copying shareable split links (Slice 2).
- SSE connection multiplexing or outer SSE architecture changes (Slice 3).
- Changing the sidebar sort preference plumbing in `useScopedSessions` (handled separately; the upgraded picker preserves the exact session order supplied by `SplitView`).

## 3. Proposed Solution & Design Decisions

### 3.1 Single Global QR Action in Split View Toolbar

- `App.tsx` removes `LocalControlQrButton` from `defaultPaneHeaderActions` (returning `null` when neither context usage nor token usage header buttons are enabled).
- `SplitView` accepts an optional `toolbarActions?: ReactNode` slot rendered once at the inline end of `<header className={styles.toolbar}>`.
- `App.tsx` passes `<LocalControlQrButton onOpenSettings={handleOpenLocalControlSettings} />` via `toolbarActions` only when `showMobileAccess` is true. This eliminates per-pane duplication while preserving the Mobile access opt-in and Daemon Settings deep-link.

### 3.2 Pane Header Status, Read-Only Meta, Focus in Chat, and Reconnect

- **Status dot (`ChatPaneStatus = 'idle' | 'running' | 'approval' | 'error'`):**
  - Derived in `ChatPane` from live connection/turn/approval state:
    1. `error`: `Boolean(connection.error) || connection.status === 'error'` (`--error-color`, solid)
    2. `approval`: `approvalActive` (`--warning-color`, pulsing)
    3. `running`: `streamingState !== 'idle' || sessionHasActivePrompt` (`--success-color`, pulsing)
    4. `idle`: omitted to keep quiet panes clean
  - Rendered before the title outside `SessionDetailsTooltip`'s anchor with `data-web-shell-pane-status`, `role="img"`, and localized `aria-label` / `title` (avoiding `role="status"` so Split View's toolbar live-region contract is unaffected). Respects `prefers-reduced-motion: reduce`.
  - Reported upward via optional `onStatusChange(sessionId, status)` so Split View's maximized tab strip reflects live pane status.
- **Read-only branch / PR metadata & 3-stage narrow collapse (`PaneHeaderActions`):**
  - `PaneHeaderActions` accepts optional `meta?: ReactNode` and `status?: ChatPaneStatus`, accounting for `[data-web-shell-pane-status]` alongside `[data-web-shell-pane-workspace]` and re-measuring whenever `status` transitions so the width budget updates even when the status dot mounts/unmounts without a container resize.
  - Width budget degrades in three deterministic stages:
    1. Fit both `meta` and host actions inline alongside `TITLE_MIN_WIDTH_PX` (64px) and trailing buttons.
    2. When space tightens, hide read-only `meta` first (in an off-flow hidden measurement slot so width updates remain observable without ResizeObserver oscillation), keeping host actions inline.
    3. When space tightens further, collapse host actions into the `…` overflow menu. Read-only `meta` is never placed inside the action overflow menu.
- **Open in chat (`onOpenInChat` / `onOpenSessionInChat`):**
  - Rendered in `ChatPane`'s trailing controls before Maximize/Close using `ArrowUpRightIcon` when `onOpenInChat` is provided.
  - `SplitView` passes `onOpenSessionInChat(id, paneWorkspaceCwd ?? summary?.workspaceCwd)` without guessing the primary workspace when `workspaceCwd` is unresolved.
  - `App.tsx` delegates to `handleOpenSessionFromOverview(sessionId, workspaceCwd, explicitContext)` so exiting Split View clears `sessionStorage` split persistence, notifies controlled hosts, cancels pending shrink-fold restoration, switches to single-chat view, and reuses the outer connection without reloading if already attached to the same `(sessionId, workspaceCwd)`.
- **Connection error retry (`.connectionError`):**
  - `ChatPane` accepts optional `sessionId?: string` (passed by `SplitView`) so reconnection still knows the target session even when initial load failed before `connection.sessionId` populated.
  - Clicking "Reconnect" invokes `actions.loadSession(targetSessionId, targetContext ? { sessionContext: targetContext } : undefined)` rather than `actions.reloadSession` (which throws when `sessionRef.current` is null after a failed initial load). A synchronous `reconnectingRef` + monotonic attempt counter plus `connection.status === 'connecting'` prevents same-tick double-clicks and stale-attempt cleanup clobbering, and parks focus on the pane root (`tabIndex={-1}`) so disabling the button or dismissing the banner never drops focus to `<body>`.

### 3.3 Return Navigation Semantics

- `splitUrl.ts` defines `SplitReturnTarget = 'chat' | 'sessions'` with `saveSplitReturnTarget` and `loadSplitReturnTarget` scoped by `splitOwner()` and cleared by `clearSplitSessions()`.
- `App.tsx` tracks `splitReturnTargetRef = useRef<SplitReturnTarget>('sessions')`:
  - Entering Split View while `activePanel === 'sessions'` (Overview "Open in split", or sidebar/hotkey while viewing Overview) records `'sessions'`.
  - Entering Split View from single-chat view (sidebar button, `Cmd/Ctrl+\`, sidebar session menu "Add to Split View", `shellRef.openSplitView()`) records `'chat'`.
  - Adding panes while already in Split View preserves the recorded target.
  - URL `?split=` deep links and controlled `splitSessionIds` mounts default to `'sessions'`, preserving existing Overview return contracts.
  - Page-reload restoration from `sessionStorage` restores the saved return target (defaulting to `'sessions'` when absent).
- `handleSplitExit` navigates via `returnToChat()` (setting `focusComposerAfterSplitCloseRef.current = true`) when the target is `'chat'`, or `openPanel('sessions')` when `'sessions'`.

### 3.4 `Cmd/Ctrl+\` Toggle & Split View Shortcuts

- In `App.tsx`, `Cmd/Ctrl+\` toggles: when `mainView === 'split' && activePanel === null`, it calls `handleSplitExit()`; otherwise it calls `openSplitViewFromSidebar()`.
- New hook `packages/web-shell/client/hooks/useSplitViewShortcuts.ts` handles Split View shortcuts:
  - `Alt+Shift+P` (`e.code === 'KeyP'`): jump to the next pane awaiting input (`goToPendingPane`), calling `preventDefault()` only when `pendingIds.length > 0`. The toolbar pending button exposes `aria-keyshortcuts="Alt+Shift+P"` while preserving its exact existing `title` attribute.
  - `Alt+Shift+]` / `Alt+Shift+[` (`BracketRight` / `BracketLeft`): cycle active pane (and switch maximized pane when maximized), only when `paneIds.length > 1`.
  - `Escape`: restore tiled layout when `maximizedPaneId !== null`, handing focus back to the restored pane so unmounting the maximized tab strip never drops focus to `<body>`.
- All shortcuts run through a strict guard (`shouldIgnoreSplitShortcut`) that ignores `defaultPrevented`, IME composition (`isComposing` / `keyCode === 229`), open picker (`pickerOpen`), editable targets (`isEditableTarget`, covering inputs, textareas, contenteditable, and `.cm-editor`), Web Terminal (`[data-web-terminal]`), approval/ask overlays (`[data-web-shell-permission-panel]`, `[data-web-shell-ask-panel]`, `[role="alertdialog"]`), open menus/listboxes/popovers, and open modal surfaces in both `document` and `useWebShellPortalRoot()`.

### 3.5 Maximized Pane Tab Strip

- New component `packages/web-shell/client/components/SplitViewMaximizedTabs.tsx` renders right below `<header className={styles.toolbar}>` only when `maximizedPaneId !== null && paneIds.length > 1`.
- Placing it outside `<header>` keeps the toolbar's single-row height and first-button (`Back`) structure intact, and avoids crowding narrow toolbars.
- Displays a compact (~32px) horizontally scrollable `role="tablist"` where each `role="tab"` shows the pane's live status dot (if active/waiting/error) and truncated title. Clicking switches `maximizedPaneId` directly without restoring or unmounting any pane; unmodified `ArrowLeft`/`ArrowRight`/`Home`/`End` (with RTL direction awareness) automatically activate the target tab as focus moves so the roving `tabIndex={0}` tab stop always follows focus, while modified combos remain with the browser/OS.

### 3.6 Upgraded Session Picker (`SplitViewSessionPicker.tsx`)

- Extracted from `SplitView.tsx` into `packages/web-shell/client/components/SplitViewSessionPicker.tsx`, wrapped with `React.forwardRef` for React 18/19 compatibility.
- Preserves container-scoped `[role="listbox"]` with non-interactive `<li role="option">` rows (carrying `aria-label` and `aria-describedby` directly, matching `dialogs/SessionRow.tsx`) so `aria-activedescendant` resolves to the element carrying status/recency descriptions without interactive descendants stealing tab stops, and shadow-DOM / unit-test containment work seamlessly without portal breakage; sets `container-type: inline-size` only on `.toolbar` (never on `.split`, which wraps `position: fixed` overlays inside `MessageList` and `ChatEditor`) so `.pickerPanel` is bounded by `max-width: min(560px, calc(100cqi - 28px), calc(100vw - 28px))` and aligned via `inset-inline-end: 0` for RTL support.
- Includes an instant search input (`role="combobox"`, `aria-expanded="true"`, `aria-controls`, `aria-activedescendant`) filtering by title, session ID, workspace label, and git branch while preserving the caller's sort order. Because this picker has no persisted chosen value, option rows omit `aria-selected` and convey the roving cursor solely via `aria-activedescendant` and a single active-row highlight class (fed by both plain keyboard arrows and `onMouseMove`, with no competing `:hover` background rule).
- Full keyboard navigation: only plain (unmodified) `ArrowDown` / `ArrowUp` drive list navigation so modified shortcuts like `Shift+ArrowDown` or `Cmd+ArrowDown` stay with the search input; typing a non-empty query auto-highlights index `0` so `Enter` confirms the top match immediately (while an empty query with `activeIndex === -1` keeps reflexive `Enter` safe); both `Enter` selection and `Escape` close the picker and return focus to the trigger button (when focus was inside the picker) without un-maximizing a maximized pane. Tabbing focus out of the picker closes it via `focusout` (skipping pointer presses inside the picker so clicking a non-focusable option row always lands before close) so `pickerOpen` never stays stuck and gates Split View chords.
- Renders a status dot and lightweight metadata row (`Running` / `Awaiting input` and relative `updatedAt` via `formatRelativeTime`) only when those fields are present, avoiding empty separators or placeholder noise.

## 4. Constraints & Risks

- **TS file size ratchet (`scripts/ts-file-size-ratchet.json`):** `packages/web-shell/client/App.tsx` has a strict line ceiling (`31414`, currently `31412`). All new UI components and hooks (including `useSplitViewPersistence.ts` for `?split=` URL bootstrap and `sessionStorage` mirroring) live in dedicated files so `App.tsx` shrinks net `-12` lines relative to `origin/main` (`639ca792b13`) and stays within the ratchet ceiling.
- **Fixed-overlay containment risk:** Applying `container-type: inline-size` to an ancestor of `ChatPane` would break `position: fixed` overlays in `MessageList` and `ChatEditor`. Mitigated by scoping `container-type: inline-size` strictly to `.toolbar`.
- **Keyboard focus / approval safety:** Jumping to pending panes focuses the pane wrapper (`[data-pane-session-id]`), never approval buttons, preventing accidental confirmation on `Enter`/`Escape`.
- **i18n parity:** `packages/web-shell/client/i18n.test.ts` checks key parity for the feature groups it enumerates rather than globally across all catalog keys. This slice adds an explicit `splitView slice 1 catalog parity` test verifying all 10 new `splitView.*` keys across all 5 locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) plus `zh-TW` glyph checks.

## 5. Validation Plan & Acceptance Criteria

### Automated Checks

- `npm run build && npm run typecheck`
- `npm run lint` and Prettier formatting check
- `node scripts/tests/ts-file-size-ratchet.test.js` (or `npm run test:scripts:unit`)
- Unit tests in `packages/web-shell`:
  - `client/utils/splitUrl.test.ts`
  - `client/components/PaneHeaderActions.test.tsx`
  - `client/components/ChatPane.test.tsx` and `client/components/ChatPane.split-header.test.tsx`
  - `client/components/SplitView.test.tsx` and `client/components/SplitView.slice1.test.tsx`
  - `client/components/SplitViewSessionPicker.test.tsx`
  - `client/components/SplitViewMaximizedTabs.test.tsx`
  - `client/hooks/useSplitViewShortcuts.test.tsx`
  - `client/i18n.test.ts`
  - `client/AppRuntimeAndPanels.test.tsx` and `client/AppRuntimeAndPanels.split-view.test.tsx`
  - `client/AppPresentation.test.tsx` and `client/AppPresentation.split-view-toggle.test.tsx`
- Diff-scoped test file size guard (`.github/scripts/check-test-file-size.mjs`) — 0 red, 0 yellow.
- Playwright Chromium E2E specs (`packages/web-shell/client/e2e/web-shell.split-persist.spec.ts` and the Split View case in `packages/web-shell/client/e2e/generated-ui.retention.spec.ts`), plus live Chromium verification against an isolated local `qwen serve` daemon.

### Acceptance Criteria

1. Opening Split View with N panes renders zero `LocalControlQrButton` instances in pane headers, and at most one in the Split View toolbar when `header.showMobileAccess` is enabled.
2. Each pane header displays a live status dot (`error > approval > running`, omitted when `idle`), optional compact branch/PR metadata that hides cleanly before host actions collapse on narrow widths, an "Open in chat" button that switches to single-chat view with the pane's `workspaceCwd`, and a working "Reconnect" button inside `.connectionError`.
3. Clicking Back from Split View returns to Session Overview when entered from Session Overview (or `?split=` / controlled mount) and returns to single-chat view when entered from single-chat view (sidebar button, `Cmd/Ctrl+\`, or sidebar "Add to Split View"), including across page refreshes.
4. `Cmd/Ctrl+\` toggles Split View open and closed; `Alt+Shift+P` and `Alt+Shift+[` / `]` navigate Split View panes without stealing keys from inputs, composers, approval panels, modals, menus, or Web Terminal.
5. Maximizing a pane displays the compact tab strip showing all mounted panes and their status dots; clicking or keyboard-activating another tab switches the maximized pane directly while preserving drafts.
6. The `+ Add session` picker supports instant search, full `ArrowUp`/`ArrowDown`/`Enter`/`Escape` keyboard navigation, bounded width with RTL support, and status/recency metadata.
