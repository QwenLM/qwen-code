# Web Shell Split View Slice 2: Grid Layout, Resize, Reorder, New Session Pane, Sidebar Coordination, and Link Sharing

Language: English | [简体中文](./web-shell-split-view-layout-management.zh-CN.md)

Status: Implemented
Date: 2026-12-10
Related: [Sidebar Session Split View](./sidebar-session-split-view.md)

## 1. Motivation & Goals

The existing Web Shell Split View renders all open panes in a single equal-width horizontal flex row (`display: flex; overflow-x: auto; min-width: 340px`). While workable for 2 panes, common multi-agent workflows with 3–6 parallel sessions hit several friction points:

1. **Horizontal overflow with 3–6 panes**: single-row columns force horizontal scrolling and waste vertical space on desktop displays.
2. **Fixed equal widths**: users cannot widen an active coding pane while shrinking a monitoring pane.
3. **Immutable pane order**: panes remain locked in the order they were added; comparing two sessions side-by-side requires closing and re-adding.
4. **No in-split session creation**: starting a new parallel task forces leaving Split View.
5. **Weak sidebar coordination**: the sidebar only disables "Add to Split View" inside the overflow menu without showing at a glance which sessions are open in Split View or providing one-click coordination.
6. **No in-toolbar link sharing**: although `buildSplitUrl` exists for `?split=...`, users in Split View have no direct control to copy a safe shareable split link or open the current split in a new tab.

## 2. Scope & Explicit Non-Goals

### In Scope (Slice 2)

1. **Columns / Grid layout mode** with per-tab `sessionStorage` persistence (`columns` default for backward compatibility; `grid` auto-arranges 3–4 panes into 2×2 and 5–6 panes into 3×2; maximized single pane still fills the entire viewport).
2. **Draggable vertical column dividers** in `columns` mode (non-maximized) with `role="separator"`, keyboard resizing (`ArrowLeft`/`ArrowRight`, `Home`/`End` pair extremes, `Enter`/double-click equal-width reset), RTL awareness, pointer-id isolation, and minimum pane width enforcement without NaN, ratio snapping, or deadlock.
3. **Pane reordering** via both a dedicated header drag handle (without interfering with title tooltips, text selection, or header buttons) and keyboard-accessible move-earlier/move-later controls, synced via `onPanesChange` in both controlled and uncontrolled modes without remounting `DaemonSessionProvider`.
4. **In-split "New session" pane creation**: single-click creation on single-workspace daemons; trusted-workspace selector on multi-workspace daemons; reuses the create-time `clientId` on the newly mounted `DaemonSessionProvider` to avoid duplicate attachment leaks or cold restarts, and rolls back via `detachSession` on unmount/capacity races.
5. **Sidebar split indicators & quick coordination**: compact pane-index badge (`1`..`6`) on open split sessions (clicking focuses the corresponding pane without breaking regular row click-to-open single chat), plus one-click quick-add button for non-split sessions while Split View is active.
6. **Split link sharing & open in new tab**: copy shareable URL **strictly without** daemon bearer token; open in new tab reuses the existing controlled `buildSplitUrl(..., getDaemonToken())` + `noopener,noreferrer` pattern from `SessionOverviewPanel`.

### Explicit Non-Goals

- **Slice 1 concerns** (untouched): `LocalControlQrButton` placement, `handleSplitExit` return target, `Cmd/Ctrl+\` toggle, maximized tab strip, and picker search.
- **Slice 3 concerns** (untouched): SSE transport layer and outer `DaemonSessionProvider` connection lifecycle.
- **Optional item 7 — docked right Artifact Panel in split mode (deferred by design)**:
  - `packages/web-shell/client/App.tsx` (31,282 / 31,354 lines) and `packages/web-shell/client/components/artifacts/ArtifactPanel.tsx` (5,751 / 5,751 lines — zero headroom) are both strictly pinned by `scripts/ts-file-size-ratchet.json`.
  - Existing tests (`AppRuntimeAndPanels.test.tsx`) explicitly assert floating-drawer portal rendering for right-panel tabs opened from Split View.
  - Properly docking a shared multi-session right panel requires source-session provenance chrome inside `ArtifactPanel` and refactoring `ArtifactPanel` below its ratchet ceiling first. Keeping Split View right-panel rendering as the floating drawer keeps `App.tsx` and `ArtifactPanel.tsx` safe and minimizes merge conflicts with parallel slices; docked multi-pane right panel should be handled in a dedicated follow-up after `ArtifactPanel.tsx` modularization.

## 3. Architecture & Module Design

To minimize merge conflicts in `SplitView.tsx`, `App.tsx`, and `WebShellSidebar.tsx` — and to stay strictly inside the TypeScript file-size ratchet (`WebShellSidebar.tsx` has only 14 lines of headroom) — new logic is isolated into focused modules:

| Module                                                                                   | Responsibility                                                                                                                                                                                                                                                                      |
| ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/web-shell/client/utils/splitUrl.ts`                                            | Extend with `SplitLayoutMode` (`'columns' \| 'grid'`), `buildShareableSplitUrl()` (token-stripping share URL helper), and `loadSplitLayoutMode()` / `saveSplitLayoutMode()` in `sessionStorage` (`qwen-webshell-split-layout-mode`).                                                |
| `packages/web-shell/client/hooks/useSplitLayout.ts`                                      | Pure layout/weight/reorder math (`resolveEffectiveLayoutMode`, `resolveGridColumns`, `reconcilePaneWeights`, `resizeAdjacentPanes`, `resizePairToExtreme`, `resetPaneWeights`, `reorderPaneIds`) and `useSplitLayout` hook.                                                         |
| `packages/web-shell/client/hooks/useSplitViewBridge.ts`                                  | The App↔SplitView control bridge: pane-list reporting back to the host (`onPanesChange`, `onPendingPanesChange`) and the imperative `{ sessionId, nonce }` focus request a sidebar badge raises, gated on a mounted split. Extracted so `App.tsx` stays under its ratchet ceiling. |
| `packages/web-shell/client/components/SplitViewDivider.tsx` + `.module.css`              | Accessible vertical resize separator (`role="separator"`, pointerId-isolated drag + window fallback, keyboard `ArrowLeft`/`ArrowRight`/`Home`/`End`/`Enter`, `aria-keyshortcuts`/`aria-describedby`, RTL-aware, double-click reset).                                                |
| `packages/web-shell/client/components/SplitNewSessionControl.tsx` + `.module.css`        | In-toolbar "New session" trigger: single click when ≤1 trusted workspace, shared Radix `DropdownMenu` of trusted workspaces when ≥2 (full arrow/Home/End/Escape focus management), busy state and overload guard.                                                                   |
| `packages/web-shell/client/components/SplitShareControls.tsx` + `.module.css`            | Copy shareable split link (token-free, with 2s visual & `aria-live` confirmation) and open split in new tab.                                                                                                                                                                        |
| `packages/web-shell/client/components/SplitPaneOrderControls.tsx` + `.module.css`        | Compact drag grip handle (with `aria-keyshortcuts` + `aria-describedby` keyboard arrow reorder) and move-earlier/move-later buttons for `ChatPane` headers.                                                                                                                         |
| `packages/web-shell/client/components/sidebar/SidebarSplitIndicator.tsx` + `.module.css` | Compact `1..6` pane index badge (enlarged to ≥24×24 under `@media (pointer: coarse)`), one-click add-to-split action (gated on `!busy`), and shared desktop/touch split menu helpers (including touch ActionSheet "Focus pane N").                                                  |
| `packages/web-shell/client/components/split-view-messages.ts` + `.transcript-stub.ts`    | Interactive-only 5-locale Split View message module stubbed out in `vite.lib.config.ts` transcript mode so the exported HTML renderer stays within its byte ceiling.                                                                                                                |

### 3.1 Grid Layout Semantics

- Default mode is `'columns'` for full backward compatibility.
- Toolbar displays the Columns / Grid toggle when `paneIds.length >= 3 && maximizedPaneId === null`.
- Effective layout:
  - When `maximizedPaneId !== null`: single maximized pane fills 100% of the viewport (`flex: 1; min-height: 0; min-width: 0`); hidden panes remain mounted (`display: none`) to preserve SSE streams and drafts.
  - When `layoutMode === 'grid'` and `paneIds.length >= 3`: CSS Grid with `grid-template-columns: repeat(2, minmax(0, 1fr))` for 3–4 panes and `repeat(3, minmax(0, 1fr))` for 5–6 panes, `grid-auto-rows: minmax(0, 1fr)`, `overflow: hidden`. Every grid cell sets `min-height: 0; min-width: 0` so each pane scrolls its transcript independently without squeezing its composer.
  - When `paneIds.length < 3` and the user previously chose `'grid'`: preference stays `'grid'` in state and `sessionStorage`, while visually rendering as 1–2 columns; adding a 3rd pane immediately restores the grid.

### 3.2 Column Resize Math & Edge Cases

- In `columns` mode (not maximized), a `SplitViewDivider` renders between `paneIds[i]` and `paneIds[i + 1]`.
- Each pane receives `flex: <weight> 1 0%` with CSS `min-width: 300px` (or `min-width: 0` when maximized).
- `reconcilePaneWeights`:
  - Drops weights for removed panes; assigns `1` to newly added panes; clamps any corrupted non-finite or `<= 0` value to `1`; re-normalizes finite positive weights so their mean stays `1` (sum equals `paneIds.length`) without distorting existing relative ratios.
- `resizeAdjacentPanes`:
  - Preserves `weights[left] + weights[right]` so non-adjacent panes do not jump.
  - Computes `effectiveWidth = max(1, containerWidth - dividerCount * DIVIDER_WIDTH_PX)` and `minBound = max(MIN_WEIGHT_FLOOR, (MIN_PANE_WIDTH_PX / effectiveWidth) * totalWeight)`. When `!(minBound < pairSum / 2)` (viewport too narrow to satisfy both minimums), returns reconciled weights unchanged so dragging never snaps a user's tuned ratio to 50/50.
  - Clamps `nextLeft` within `[minBound, pairSum - minBound]` so neither pane can hit `0`, negative, `NaN`, or lock the divider.
- `Home` / `End` on a focused divider jump the primary (left) pane of that pair to its minimum / maximum legal width via `resizePairToExtreme`; `Enter` or double-clicking resets all panes to equal widths via `resetWeights()`.

### 3.3 Pane Reordering Without Remounting

- `ChatPane` accepts optional reorder props (`paneOrderIndex`, `paneOrderCount`, `onMovePane`, `onPaneDragStart`, `onPaneDragEnd`) rendered only when `paneIds.length > 1 && !isMaximized`.
- The drag handle is an isolated grip element at the start of the header — leaving the session title (`SessionDetailsTooltip`), workspace badge, and all action buttons completely untouched.
- Drag payloads use a private MIME type (`application/x-qwen-split-pane`) instead of `text/plain`, and `onDrop` unconditionally calls `event.preventDefault()` for any pane drag (including self-drops), preventing CodeMirror or other descendant editors from ever inserting a raw session id on drop.
- Drop targets live on each `paneSlot` wrapper in `SplitView`: `onDragOver` sets visual drop-target state (`data-pane-drop-target`), `onDrop` calls `reorderPane(fromIndex, toIndex)`.
- Because every `paneSlot` keeps its stable React `key` (`sessionId`, or `${sessionId}:${paneWorkspaceCwd}` in multi-workspace mode), React moves the existing DOM subtree in place without unmounting `DaemonSessionProvider`, preserving active streams, scroll positions, and unsent composer drafts.

### 3.4 In-Split New Session Creation Lifecycle

1. Target workspace resolution:
   - If `SplitView` receives a fixed `workspaceCwd` prop, creation targets that workspace directly.
   - Otherwise, trusted ordinary workspaces are collected via `(connection.capabilities?.workspaces ?? []).filter((ws) => ws.kind !== 'live' && ws.trusted)`.
   - With 0–1 trusted workspaces, clicking the toolbar button creates immediately (when `capabilities.workspaces` is explicitly advertised and contains no eligible trusted ordinary workspace, creation is disabled); with ≥2 trusted workspaces, a dropdown lets the user pick which trusted workspace to spawn in.
2. Client identity & attachment handoff:
   - Before calling `workspace.client.createOrAttachSession`, SplitView allocates a unique pane client id `split-pane:${instanceId}:new:${seq}`.
   - `createOrAttachSession({ sessionScope: 'thread', workspaceCwd: targetCwd }, paneClientId)` spawns the live session under that client id.
   - If SplitView unmounted while the request was in flight, or `paneIdsRef.current` reached `MAX_SPLIT_PANES`, or the id already exists, SplitView immediately calls `workspace.client.detachSession(created.sessionId, created.clientId ?? paneClientId)` to prevent leaked daemon attachments.
   - Otherwise, SplitView records:
     - `createdPaneClientIdsRef`: maps `sessionId -> created.clientId ?? paneClientId` so the newly mounted `<DaemonSessionProvider>` reuses the exact same `clientId` (zero duplicate attachment, zero cold restart).
     - `createdPaneWorkspacesRef`: records `created.workspaceCwd ?? targetCwd` so `workspaceCwdById` resolves on frame 1 (no multi-workspace remount or 409).
     - `pendingCreatedPaneIdsRef`: exempts the freshly created id from catalog-absence pruning until `knownSessionIds` observes it (while still honoring authoritative `terminalArchivedIds`).
   - Appends `created.sessionId` through the same controlled/uncontrolled path (`onPanesChange` vs `setStatePaneIds`), clears maximize, focuses the new pane, and triggers `reload()` / `reloadOther()` asynchronously.
   - On failure, reports via `onError` (surfaced as toast by `App.tsx`) without altering existing panes.

### 3.5 Sidebar Visual Markers & Quick Coordination

- `App.tsx` calls `useSplitViewBridge`, spreading its `sidebarProps` onto `WebShellSidebar` (`onFocusSplitPane`, offered only while `mainView === 'split'`) and its `paneProps` onto `SplitView` (a monotonic `{ sessionId, nonce }` `focusPaneRequest` plus the overload guard). The same hook owns the pane-list reporting callbacks, so the host keeps no split glue of its own.
- `WebShellSidebar` renders `<SidebarSplitIndicator>` inside workspace session rows when `splitSessionIds !== undefined` and sidebar bulk `selectionMode` is inactive:
  - If `session.sessionId` is in `splitSessionIds` at 0-based index `idx`: renders a compact numbered badge (`idx + 1`, enlarged to ≥24×24 on `@media (pointer: coarse)`) with `data-web-shell-split-pane-index`. Clicking the badge stops propagation and calls `onFocusSplitPane(session.sessionId)`, scrolling to and focusing that pane (and switching maximize target if another pane was maximized). On touch devices using `SessionActionSheet`, a dedicated "Focus pane N" item is also offered so users never risk a mis-tap navigating away to single chat. Clicking elsewhere on the row keeps existing single-chat open behavior.
  - If `session.sessionId` is not in `splitSessionIds`, Split View has capacity (`< MAX_SPLIT_PANES`), the row is not `busy`, and `onAddSessionToSplitView` is provided: renders a compact hover/focus-revealed quick-add icon button that stops propagation and adds the session directly to Split View.
- A numbered pane badge or actually visible desktop quick-add button contributes to `reserveActionsWidth`, so the meta slot keeps the hover-actions width at rest and does not push the target away on hover. Rows with no rendered split control do not reserve width merely because Split View is open.
  - Existing overflow-menu "Add to Split View" item (including disabled state and tooltips) remains unchanged.
- Confirming a workspace choice markedly suppresses Radix's trigger-focus restoration for that intentional handoff only, so the newly created pane can receive focus. Escape or cancellation still restores focus to the trigger normally.

### 3.6 Split Link Sharing Security Boundary

- **Copy link**: calls `buildShareableSplitUrl(paneIds, window.location.href)`, which reuses `buildSplitUrl` without a token and explicitly strips any `token` parameter from both query params and fragment hash, guaranteeing the copied clipboard URL never leaks daemon bearer tokens even if the current URL previously contained one; see §3.8 for slash-routed hash handling.
- **Open in new tab**: reuses `SessionOverviewPanel`'s established pattern `buildSplitUrl(paneIds, window.location.href, getDaemonToken())` opened via `window.open(url, '_blank', 'noopener,noreferrer')`, placing any token only in the URL fragment (`#token=...`) for the newly opened local tab.

### 3.7 Toolbar Live Regions And Escape Layering

The multi-workspace new-session trigger also announces creation through its accessible name and an sr-only `role="status"` region (`split-new-session-status`), so choosing a workspace is audibly confirmed even though the trigger's visible text changes.

The split toolbar hosts two independent, always-mounted `role="status"` live regions, each addressable by its own test id so assertions state which region they mean instead of relying on DOM order:

| Region              | Test id                     | Announces                                                             |
| ------------------- | --------------------------- | --------------------------------------------------------------------- |
| Pending-input count | `split-view-pending-status` | How many panes await user input (empty when none).                    |
| Share confirmation  | `split-share-status`        | "Split link copied" for the 2s confirmation window, then empty again. |

An unscoped `role="status"` locator inside the split header is therefore ambiguous under Playwright strict mode; both the smoke spec and the unit tests scope each region explicitly.

Escape is layered: while a pane is maximized, the first Escape dismisses the open workspace menu (or session picker) and must leave the pane maximized; a subsequent Escape restores the tiled layout. The workspace menu is a Radix dismissable layer that consumes Escape before `SplitView`'s bubble-phase listener runs, so no extra open-menu state is tracked for it; `SplitView` only defers to its own custom session picker and to editable/dialog targets. The layering contract is pinned in a real browser by `web-shell.split-escape-layering.spec.ts` (`@smoke`).

### 3.8 Follow-up Hardening (Second Review Pass)

- **Share-link routed hashes**: `buildShareableSplitUrl` also strips `token` (any casing, percent-encoded) from slash-routed fragments such as `#/?token=x` and `#/session/s1?token=x`, parsing only the routed query instead of feeding the whole fragment to `URLSearchParams`. Benign routed links are never re-serialized.
- **Pane floor on membership change**: `reconcilePaneWeights` alone would re-divide a user-tuned ratio after adding or removing a pane, landing a floor-dragged pane below the CSS `min-width: 300px` clamp while `aria-valuenow` still reported the model. `enforcePaneWidthFloor` re-applies the same `minBound` derivation as the drag path and redistributes the deficit from panes above the floor. SplitView supplies a live `clientWidth` measurement when the membership effect runs, so an intervening viewport shrink cannot floor against stale geometry; invalid measurements preserve the existing ratios instead. Equal widths are the fallback only when `minBound >= 1`, i.e. the row cannot satisfy the calculated floor at all. A pair-local reset cannot satisfy the reset tests because they skew the third pane first.
- **Test-if-true pins strengthened**: transcript-stub parity now compares export key sets and requires every stub value to be empty; the pending-input region keeps a `role="status"` selector next to its test id; divider asserts accumulate two further pointer moves; the real ChatPane handle dispatches `dragstart`/`dragend`; the negative keyboard direction is exercised.

### 3.9 Persisting the Floor Across Subsequent Resizes

The first floor-on-add approach applied `enforcePaneWidthFloor` only in the render-time `weights` memo, leaving the raw record stale. A subsequent keyboard nudge on another divider, an extreme jump, or a same-set re-render reintroduced the model/render disagreement the first fix had closed. The corrected implementation persists the floored record in a `paneIds`-keyed effect, and keyboard nudges and jumps now start from `weightsRef.current`, matching the pointer path. The permanent fixture covers add → another-divider action → same-set re-render, with a mutant that discards persistence now red as a negative control. A pair already at its floor may still legitimately preserve its ratio; that must not be confused with the historic below-floor leakage.

### 3.10 Live Geometry, Stable Bridges, and Trust Boundaries

- SplitView supplies a live container-width getter to the layout hook. Positive measurements survive so viewport changes are accounted for the next time membership changes; rejected reads never overwrite the last valid geometry instead of forcing a reset. Ratio-preserving redistribution still favours the user's tuned above-floor shares rather than equal weights, and requires no unused width/min-width override switches.
- A controlled append sets the same focus target as an in-split create, so it scroll-focuses the new pane on an overflowing row. Keyboard and pointer paths share the resize base, including RTL-mirrored cumulative pointer deltas.
- App's variable `closeUsageTabs` function is read through a ref and deliberately kept outside its dependent list. Its identity may vary by language without republishing the current pane set, while controlled/host-provided lists still report only actual membership changes.
- When a locked workspaceCwd is not present in the authoritative workspace list available to the component, in-split creation is disabled (fail closed). No fallback to the primary or an unknown workspace is acceptable.

### 3.11 Merged-source Trust And Failure Focus

- `SplitView` receives App's merged ordinary-workspace list through the general `workspaces` prop and passes the same list to each pane's voice controls. The daemon capability snapshot is a legacy fallback only when this list is unavailable; a provided empty list never admits an unknown cwd. Only a legacy caller without the prop and without an advertised catalog retains the older single-workspace fallback. This permits a dynamically registered or locked trusted workspace while its capability snapshot is stale, without weakening the unknown-workspace refusal.
- Floor correction applies when a new pane id appears, including a same-count replacement. Removal alone requires no additional floor: if every pane already fits its minimum, removing another pane cannot reduce the width available to the survivors. The earlier claim of a remove-side "mirror case" was therefore withdrawn rather than keeping a test that could not distinguish the correction from no correction. `enforcePaneWidthFloor` still has a discriminating pure-helper fixture that proves recovery of a below-floor weight without flattening tuned survivors.
- Every membership change first persists `reconcilePaneWeights`, including removal. This keeps the raw record at the visible survivor scale without re-flooring removal: `{0.5, 0.5, 2}` becomes `{1, 1}` after removing the outlier, so the next newcomer gets weight `1`, not a renormalized `1.5`.

- A workspace selection yields a boolean creation result (or a promise of one). The trigger's deliberate focus-restoration suppression is retained only for a successful asynchronous handoff to a new composer; a refused or failed creation restores focus to the trigger. Escape and cancelled selections still use Radix's normal trigger restoration. Unit coverage distinguishes success and failure, while the parent component test exercises an actual rejected daemon request.

### 3.12 Review Geometry And Keyboard Closure

- The row's measurement is its content box: `clientWidth` minus inline-start/end padding. The divider hook still subtracts the divider widths itself, so padding, dividers, and pane weights each have one owner. Tests stub positive horizontal padding instead of inheriting jsdom's empty CSS metrics, and derive expected widths from the shared divider constant with a small floating-point tolerance. Ultra-wide rows also pin the shared `SPLIT_MIN_WEIGHT_FLOOR` through both adjacent resize and pair-extreme helpers.
- Reordering keeps a stable grip as the keyboard focus destination after React commits the new pane order, including when the clicked move button becomes disabled at a boundary. This works for both the grip shortcut and move buttons. Modified arrows stay available to the browser/OS. Grid no longer advertises horizontal shortcuts whose ±1 result would jump diagonally; its labelled earlier/later buttons remain available.
- Workspace labels repeat collision detection after adding the parent directory. If two labels still collide, each gets its full cwd. The single-pass fallback is shared with the other workspace pickers, and the selected menu item has its unique label as its accessible name.
- The creation live region stays mounted while `creating` transitions from false to true, rather than appearing already populated. App's overload wiring is exercised at the App level for both local and managed providers. The Escape browser test waits for the real Radix popper to unmount before one subsequent Escape; it must not retry and hide a swallowed keypress.

### 3.13 Post-Passive Reorder Focus And Slice-3 Integration

- During a columns reorder, displaced sibling panes can replay passive effects after the commit's layout effects (for example, React 19 `<StrictMode>` re-running CodeMirror's mount `view.focus()` on a `Placement`-moved subtree). Both `SplitPaneDragHandle` and `SplitPaneMoveButtons` share `useRestoreGripFocus`: they focus the moved pane's drag handle synchronously in `useLayoutEffect` and re-assert focus in a cancellable `queueMicrotask` scheduled from `useEffect([focusTick])`, immediately consuming `pendingTickRef` so later effect replays on a previously moved pane stay inert. Pinned by a permanent `@smoke` browser spec (`web-shell.split-reorder-focus.spec.ts`) and a `<StrictMode>` unit regression.
- `enforcePaneWidthFloor` enforces the pixel floor directly without wrapping in `SPLIT_MIN_WEIGHT_FLOOR`: resize producers already clamp weights to `SPLIT_MIN_WEIGHT_FLOOR` and adding panes via `reconcilePaneWeights` never shrinks existing weights, so the extra wrapper was unreachable on the add path.
- `SplitView` integrates cleanly with Slice 3's outer SSE deduplication (`PaneLiveReporter` and `useSuspendDaemonSessionEventStream`), keeping per-pane live reporting and outer stream suspension intact alongside Slice 2 layout, resize, reorder, creation, and share controls.

### 3.14 Toolbar Picker Geometry And Control Accessibility

- `.toolbarActions` owns the only `margin-inline-start: auto` declaration, with no duplicate rule. `SplitViewSessionPicker` renders inside that actions row immediately left of `{toolbarActions}` (the QR/open-chat affordance), keeping its `position:absolute; inset-inline-end:0` panel clear of `.fullPage { overflow:hidden }` even on narrow desktop splits. A real `@smoke` geometry assertion at 1100px with a long session title checks the picker and search box stay inside the split viewport.
- Grid drag handles omit horizontal `aria-keyshortcuts` and do not intercept unmodified arrow moves, covered at full SplitView level (not just the leaf control). `SplitNewSessionControl` gives its primary workspace tag a stable HTML id via `useId` and points only the primary menu item's `aria-describedby` at it, so the disambiguated workspace label never hides its Primary badge from assistive technology. Sidebar quick-add names `${addLabel} — ${sessionLabel}` so every row is distinguishable in voice control, while the call site forwards the row's localized label.
- Modifier keys are returned before `preventDefault`/`stopPropagation`; tests prove modified arrows are not default-prevented and bubble to an ancestor listener. A freshly mounted control does not focus until an actual move is scheduled. Removing a pane at a narrow viewport cannot produce a new pixel-floor violation, so it preserves tuned survivor ratios instead of calling `enforcePaneWidthFloor` and resetting them to equal weights.

### 3.15 Real Geometry Across Viewport Changes

- In columns with at least two visible panes and no maximized pane, a `ResizeObserver` samples the real pane-slot bounds. It is disconnected on cleanup and whenever columns, grid/maximized, or the pane set changes that applicability. Valid, positive widths are passed as the optional `renderedPaneWidths` input to `useSplitLayout`; empty or zero-valued observations never overwrite a known ratio.
- A callback ref updates both the existing width getter and a React-state row attachment, so replacing a row does not silently retain a disconnected observer. Observing the row and its childList catches replaced or detached `[data-pane-session-id]` nodes; every update measures and observes the current slots before the next gesture.
- Measured widths are normalized into the same weight representation used by resize, drag, keyboard, and ARIA updates. This includes CSS minimum-width clamping, rather than pretending that old weight ratios still describe the actual pane bounds after a viewport-only shrink. A render-state change that does not change those bounds is suppressed, so this does not become a render/observer loop or replace pane-provider identity.
- Membership changes take priority over measured snapshots: add/replace reconciliation and floor allocation, or removal ratio reconciliation, is committed before measured geometry is accepted. A changed member set skips that first snapshot rather than flattening removal survivors to CSS-clamped equal widths. A later stable-member measurement follows the real rendered geometry again.
- A permanent `@smoke` witness replaces a pane slot while retaining its session id and then changes the viewport, requiring ARIA to equal the measured share. That is placement-specific observer evidence, not a claim that cloning a DOM subtree preserves provider state or drafts.
- The discriminating failure was a row with `870 / 300` panes shrunk to `590 / 300`: the divider still reported `74`, although the real left share was `66`, and the next left nudge did not move the panes. The required result is ARIA `66` on the real shrink, followed by a genuine `45px` keyboard move to `545 / 345` and ARIA `61`. A separate `900 / 300 / 700 → 300 / 300` removal case keeps survivor weights `1.5 / 0.5`, rather than flattening them to `1 / 1`.

### 3.16 Header Measurement And Embedded Host Boundary

- Pane-header overflow measurement reads `[data-testid="pane-drag-handle"]` inside each layout update, never from `rootRef.current` during the initial render. The real grip's `offsetWidth` and one corresponding flex gap are counted only when it occupies layout space. Observer setup follows the update callback's declaration, and a direct-child `MutationObserver` covers the grip appearing or disappearing without resizing the host or trailing controls. Every observer is disconnected on cleanup.
- With a 340px header, 20px padding, a 64px title minimum, 100px trailing controls, and 8px/4px gaps, the no-grip budget is 144px for the host. The actual 22px grip plus its 8px gap leaves 114px, so a 120px host must overflow. Both directions are permanent assertions: the grip yields an overflow affordance and removes the inline host, while the same fixture without a grip keeps inline actions. Real mounted component/CSS checks also verify this is not just a numeric fixture assertion.
- The optional `sessionAdapter` is forwarded from `WorkspaceSessionProvider` through `WebShellProps` and `App` into `SplitView`. A supplied adapter marks an embedded protocol whose complete two-phase create/load lifecycle is not implemented by this slice. To avoid silently creating against the wrong backend, **new pane creation is explicitly unsupported for these hosts** rather than optimistically forwarding a partially compatible owner. Ordinary daemon workspace creation is unchanged.
- This boundary has an independent early return before the legacy no-workspace-declared fallback, so that fallback cannot re-enable creation for an adapter. The direct creation guard returns `false` as well as disabling `SplitNewSessionControl`, even if a caller forcibly removes the DOM `disabled` attribute. A localized `disabledTitle` explains the boundary in all five shipped languages. Existing supplied panes and attaching an already known session remain unchanged; there is no claim that custom `adapter.create`/`load`, owner startup configuration, or detached ownership is supported by this slice.

### 3.17 Dynamic Observation Target Ownership

- Root-level `disconnect()` remains the unmount/applicability cleanup, not a substitute for maintaining the live target set. `SplitView` tracks the currently observed pane slots and explicitly unobserves a target that a child-list update no longer exposes before registering its replacement. `PaneHeaderActions` applies the same ownership rule to the current reorder grip rather than re-registering every queried handle indefinitely.
- The focused regressions replace the mounted slot or grip with a clone retaining its identifying attribute, then let the real `MutationObserver` reconcile a tracking `ResizeObserver`. Both require the replacement to be observed and the retired target to be unobserved. Without the reconciliation, both cases leave the retired node in the observed set; with it, the two component files pass 25 tests.
- These regressions constrain ownership while the observers are alive. They do not assert a measured heap reduction, and a cloned DOM subtree is not evidence of retained provider state or composer drafts; those contracts remain covered independently.

### 3.18 Controlled Creation Ownership, Focus Intent, and New-tab Credentials

- A controlled pane notification is a proposal, not proof of ownership. A directly controlled `SplitView` without `onPanesChange` cannot create a native daemon pane. At the App boundary, `useSplitViewBridge` marks an externally controlled host with no `onSplitSessionIdsChange` as unable to accept a created pane; the toolbar exposes the localized reason and the direct creation guard also fails closed. Ordinary internal App control and an external host with a write handler retain creation.
- Until a controlled parent actually includes the new id, the creator keeps ownership of the create-time attachment, clientId/workspace metadata, and a bounded 30-second adoption wait. Inclusion resolves the adoption without imposing an immediate-next-frame requirement: an intermediate controlled update or a delayed classification may still adopt the pane. Rejection, timeout, a read-only transition, or unmount synchronously detaches exactly once before resolving the creation as failed; a thrown host callback takes the same release path. The picker does not close over a false success, and the create-time clientId is preserved through a valid delayed append.
- Creation captures a pane-interaction epoch at request time. Focus/pointer activity, reordering, imperative sidebar focus, maximize selection/restore, approval navigation, and pane cycling advance that epoch. A successful creation focuses the new pane and drops maximize only if this snapshot is unchanged; a delayed controlled append applies the same guard. A later deliberate focus or work-context choice therefore wins over the older create response, without changing ordinary successful focus handoff or drafts. Touch ActionSheet pane focus uses the existing deferred-close path, so closing focus restoration completes before the target pane receives focus.
- New-tab split URLs always remove query `token` parameters case-insensitively, even when controlled fragment authentication is available. A controlled bearer token is written only into the fragment; it is never copied back into the new document's query. Clipboard sharing keeps the existing query, direct-fragment, slash-routed hash-query, and encoded-token removal. The focused eight related suites pass 192 tests, including the 30-second boundary and its 29,999ms lower bound, single-release timeout/unmount paths, delayed append, and actual final focus after sheet closure.

### 3.19 In-flight Admission and Classified Pane Intent

- A daemon creation result must re-check the latest controlled-list admission before writing metadata or invoking a callback. A host that became read-only, or removed its handler while creation was in flight, receives neither a proposed append nor an ownership transfer. Its newly returned attachment is immediately released exactly once. Metadata removal is restricted to records owned by this creation; a duplicate result must release its own attachment without erasing the create-time clientId/workspace already used by another mounted pane.
- Externally requested pane ids are intent, not the classified pane list. An older creation returning to an idle-looking internal list must not discard a newer picker choice still being classified. The bridge keeps the latest emitted proposal across unrelated renders, replaces it when the host's external ids actually change, and merges additions/removals without duplicating or exceeding six panes. Successful classification reconciles the request's surviving members but preserves proposals newer than that classified request. A member rejected by the completed classification therefore cannot reappear as stale intent, while a newer but not-yet-classified creation can still be adopted. This merge does not bypass trusted-workspace discovery, classification, attachment ownership, or unknown-cwd fail-closed behavior.
- The interaction-epoch capture lives at the Split View root. It records focus and pointer activity across the toolbar, separators, panes, and React-tree portal actions, instead of relying on a partial list of pane-child controls. Imperative pane focus, reordering, maximize, restore, approval navigation, and pane cycling also advance the epoch. A deferred creation may focus its newly adopted pane only when no later deliberate interaction changed intent.
- The selected eight regressions pass against the current implementation. A config-only pre-transform replaces the two implementation files with their `70b0ba8afc64` Git blobs, leaves the working tree untouched, and makes the same eight cases fail: rejected callbacks are invoked, late responses steal focus, duplicate results overwrite the established clientId, and pending picker intent is lost. This is a discriminating A/B, not evidence of whole-feature coverage.

### 3.20 Adoption Completion and Authoritative Deletions

- Host inclusion and attachment ownership transfer are separate phases. Inclusion acknowledges that the host wants the created id and stops the 30-second abandonment timer, but the creator retains the id, release hook, and create-time metadata until the classified id actually appears in `paneIds` and its provider can mount. A withdrawal before that point, an external update that leaves the id out, or unmounting still releases the owned attachment exactly once. A classification that rejects that id removes its intent so the withdrawal reaches this same release path.
- The bridge preserves authoritative removal tombstones while an older classified list is still rendered. A host removal must not turn an old mounted id into a new proposal during a subsequent reorder or append. Tombstones expire only after the actual pane list converges; an explicit later host inclusion is still allowed. Classification results apply only to the ids in that request: excluded ids disappear, while unrelated newer proposals survive without restoring a deliberately closed pane.
- Abandoning one creation has an id-scoped notification that removes only that pending intent and publishes the rollback. It does not copy the mounted pane list over other pending classifications. The writable-host flag describes whether the host has a write handler, not whether fewer than six ids exist. Pending intent still counts toward the six-pane admission limit, but filling that limit never turns an already admitted sixth creation into a read-only failure on an unrelated parent render.
- The merged shared sidebar action builder remains the source for ordinary session menus. Only workspace-qualified rows may emit Split actions, while touch Focus uses the deferred ActionSheet close path. Recent rows retain their own actions and do not manufacture a workspace pane-focus action. The hover reservation covers both an existing numbered badge and a quick-add affordance, even when those sit before the standard session-actions slot.
- Six focused repros failed before these fixes: a classified-request member was retained after rejection, the sixth pending create was treated as read-only, an abandoned id was published again on a later close, a host-removed id was revived by reordering, a parent capacity rerender abandoned the sixth creation, and withdrawing a host-accepted creation left no detach call. At that incremental stage, the selected bridge and native-creation suites passed 38 tests, including successful classification after host acknowledgement; later follow-up counts are recorded separately. These are deterministic unit/adoption contracts; real daemon transport cleanup and host-embedding timing still require their own real-environment verification.

### 3.21 Terminal Acceptance, Reordering, and Exit Guards

- An empty classified pane list and a completed proposal are different states. `SplitView` exits after its last real pane disappears only when `pendingPaneCount` is zero. A pending classification or a newer create/picker id therefore keeps the mounted shell alive instead of triggering `onExit`, cancelling the decision generation, and abandoning the new attachment. Once no intent remains, an intentional empty split still exits normally.
- The externally accepted pane projection is the intersection of the host's supplied ids and the surviving intent. App classification can update that intersection instantly, with its own render revision, even if the host ignores the corrective callback. Consequently a host-accepted creation that is subsequently classified away receives a deterministically revoked acceptance signal and detaches; it does not wait indefinitely for a second host withdrawal. This projection does not mark a newly proposed id accepted before the host actually includes it.
- Surviving, already-mounted panes preserve the caller's reorder when another id has a removal tombstone. Older pending intents remain before genuinely newer additions, while excluded ids stay excluded. A failure of the optional abandon notification cannot escape a timer, effect, or unmount cleanup, nor replace the original host-proposal error result; attachment release remains idempotent and the existing localized creation error path remains visible.
- The standalone/workspace HTTP classification is shared by the App's per-id memo and the batch session-routing helper. Capability-absent behavior, 404 workspace retention, standalone rejection, and transient-error reporting retain their original meanings. Before the second follow-up, four focused checks failed: an empty split exited despite pending intent, an ignored classification correction left acceptance unchanged, a rejected rollback notification escaped as an unhandled error, and a deletion-adjacent reorder lost survivor order. After these changes the bridge, native creation, App intent, and shared routing suites pass 48 tests; Web Shell typecheck and all nine production-file-ratchet tests also pass.

### 3.22 Abandon Repainting and Recent Identity Boundaries

- Removing a failed native creation updates the intent before notifying the host and advances the local acceptance revision in every case. A host that ignores or rejects the rollback notification, together with a notification-only error handler, cannot leave the projected count frozen. After a 30-second refusal the sixth slot becomes available again; when the final pending creation fails with no real pane remaining, the empty split can exit. Both flows are driven through the real bridge and Split View, without relying on a host-triggered render.
- Ambiguous Recent scope disqualifies its numbered focus badge. An ordinary unambiguous workspace pane retains its own actionable number and normal row behavior; the separate Focus item is still offered only through the workspace-qualified touch ActionSheet path. The regression drives the actual `RecentSessions.renderSession` callback with two equal ids in different workspaces and that callback's ambiguous flag, while leaving the real Sidebar row and its positive workspace control intact. It does not pretend to recheck the Recent collector's own pagination tests.
- A daemon with no standalone-session capability still accepts workspace ids without retaining per-id classification promises. The shared classification helper has the same probe behavior, while the App retains its original no-cache fast path. Capability replacement still resets the ordinary classification memo; this does not reinterpret an in-place external capability mutation as a valid provider update.
- Fifty focused bridge, native creation, App-intent, and routing checks pass, and all three sidebar-coordination checks pass. Two read-only Vitest pre-transform mutations independently remove the abandon revision and reopen the ambiguous badge. Their executed-source log confirms both targets load, and exactly three expected checks fail (sixth-slot capacity, empty-split exit, and ambiguous badge count), while the other 43 cases in that comparison set remain green.

### 3.23 Pane Ownership for Bare-ID Focus

- The sidebar cannot infer a pane's workspace from a bare session id. A partially collected Recent list can contain only the foreign-workspace row while its ambiguity predicate is false; that row must not manufacture a focus action for the same id in another workspace. Ordinary workspace rows follow the same rule.
- The existing pane-workspace report now supplies both the deduplicated cwd set used by live-state coordination and a map restricted to mounted pane ids whose ownership is actually known. Stable reports are compared by id and cwd before updating the App state. Unmounting clears both projections. This adds no workspace query and leaves the sidebar-disabled/live-state polling guard and the external `splitSessionIds` protocol unchanged.
- A numbered focus badge is offered only when the row resolves to the cwd of the actual pane. Missing or mismatched ownership withholds the badge; a matching foreign-workspace Recent row remains a valid focus target. The same proof gates the touch ActionSheet Focus callback. Quick-add and ordinary row-open behavior retain their existing meanings.
- An explicitly empty advertised workspace catalog is not a missing legacy catalog. `SplitView` retains its creation fallback only when the workspace-capability list or its merged substitute is undefined. An empty list without a trusted matching cwd disables creation, including direct component use; the embedded adapter remains unsupported for raw daemon creation.

- A selected touch Focus rechecks the latest pane-id membership and actual pane cwd at deferred execution, against the workspace resolved from the row at selection time. Unknown or changed ownership, removal from the pane list, or a withdrawn focus handler cancels that action and takes the normal close-and-return-focus path instead of applying stale authorization. Other deferred actions keep their existing behavior.

### 3.24 Bounded Nested URL Redaction

- Sharing and new-tab URLs use the same sanitization path before adding the split session ids. Query tokens are forbidden, and a provided controlled token is carried only in the fragment. Without a controlled token, legacy fragment credentials are sanitized rather than forwarded. Deploy targets, base paths, split ids, and benign routes remain intact.
- Recognizable absolute, relative, protocol-relative, and slash-routed URL queries are handled recursively, including additional percent-encoding and mixed-case or percent-encoded token keys. Non-sensitive components are not reserialized merely for normalization, so benign anchors survive unchanged. Token parameters are recognized by key, not by deleting arbitrary token substrings in opaque values or session ids. Token-key decoding is itself bounded: additional encoded token names are unwrapped only up to the same depth ceiling, with malformed or unsupported encodings rejected rather than forwarded unchecked.
- Protocol-relative URIs and relative URIs with a nested fragment are interpreted as references before any slash-router shortcut. Bare-fragment query sanitization precedes generic URI interpretation, so token values containing `?` or `#` cannot be misclassified as path content and silently preserved. Safe slash-router prefixes and other benign values remain untouched.

- Nested parsing is deliberately bounded. Beyond the supported depth, or for malformed/unsupported structured values, the affected unsafe parameter is removed instead of being emitted unchecked. This is fail-closed sanitization for recognizable URI/query nesting, not a promise that arbitrary opaque strings or every custom encoding can be classified safely.

### 3.25 Current-Intent Admission Before Native Creation

- The existing external-intent ref is also exposed internally as `pendingIntentIdsRef`. Admission reads that live snapshot rather than relying on a parent applying the host callback, so selecting a sixth pending pane synchronously disables further creates even when props still describe five panes. A daemon attachment for a seventh intent must not be created in that window.
- On creation completion, the currently created id is excluded from the unrelated-pending count before applying the cap. A legitimate sixth create may therefore be accepted normally, while one external picker intent plus the new daemon id cannot produce seven projected panes. Manual `pendingPaneCount` remains a fallback for direct component callers without the shared ref.
- Abandon, rollback, classification rejection, and tombstone-converged deletion still update the same intent through the bridge rather than adding a second count that could drift. Writer-handler withdrawal remains a separate read-only prohibition. Reordering and unrelated pending ids are not dropped to recover from an overflow; the create itself, or the value being adopted, must lose instead.

## 4. Accessibility, i18n, and CSS Conventions

- All new UI labels, tooltips, and `aria-label`s live in `split-view-messages.ts` across all 5 shipped Web Shell languages (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`), are stubbed in the document-export transcript build to preserve its byte budget, and are verified by `i18n.test.ts` and the split-view-specific catalog suite.
- All styling uses CSS Modules with existing Web Shell semantic tokens (`--foreground`, `--background`, `--border`, `--muted`, `--muted-foreground`, `--primary`, `--status-done-fg`) and `data-web-shell-*` attributes.
- Keyboard navigation works end-to-end for layout toggle, column resize (`ArrowLeft`/`ArrowRight`/`Home`/`End`/`Enter`), pane reorder (grip arrow keys + move buttons), shared Radix `DropdownMenu` workspace selector, share controls, and sidebar split indicators.

## 5. Acceptance Criteria

1. Columns / Grid toggle switches 3–4 panes to 2×2 and 5–6 panes to 3×2 with independent pane scrolling, persists per tab in `sessionStorage`, and preserves maximized single-pane fullscreen behavior.
2. Vertical dividers resize adjacent columns smoothly via pointerId-isolated drag and keyboard (`ArrowLeft`/`ArrowRight`, `Home`/`End` pair extremes), enforce minimum pane widths without NaN or narrow-viewport ratio snapping, normalize weights on add/remove, and reset to equal widths on double-click or `Enter`.
3. Dragging a pane grip handle or clicking move buttons reorders panes in both controlled and uncontrolled modes, syncs via `onPanesChange`, and preserves mounted `DaemonSessionProvider` instances (and drafts/streams).
4. In-split "New session" creates a session in the active or chosen trusted workspace, appends it without remounting existing panes or leaking `clientId` attachments, and surfaces errors via toast without disrupting open panes.
5. Sidebar rows display `1..6` split pane badges (clicking focuses the pane) and one-click add-to-split actions during Split View without breaking single-chat clicks or existing sidebar tests.
6. "Copy split link" never includes bearer tokens; "Open in new tab" uses `noopener,noreferrer` and matches `SessionOverviewPanel` behavior.
7. `npm run build`, `npm run typecheck`, `npm run lint`, `npm run format`, `scripts/tests/ts-file-size-ratchet.test.js`, and all affected `packages/web-shell` unit tests pass.
