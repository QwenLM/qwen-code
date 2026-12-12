# Web Shell Mobile New-Session Usability

[中文版本](./mobile-new-session-usability.zh-CN.md)

Status: In progress

## Problem

On narrow touch viewports (especially iPhone Safari in portrait, 320–440 px wide), starting a new session still has several high-friction gaps even after the dedicated narrow-screen approval-mode and model controls row (#19689):

1. **Workspace and Git mode vanish while typing**: `resolveMobileComposerRows` hides `mobileBelowContextRow` whenever the textarea is focused (`!mobileFocused || contextMenuOpen`), and the empty-state header hides its workspace icon (`hideWorkspaceIcon`). Mid-prompt, the user cannot verify which repository or Git mode (current branch / new branch / worktree) will receive the prompt and must dismiss the keyboard before switching.
2. **Inconsistent picker ergonomics**: Model selection and the `+` AddMenu already open as bottom sheets (`Drawer`) with safe-area padding and 44 px coarse-pointer touch targets, while three core new-session selectors still open desktop overlays:
   - **Approval mode** explicitly opts out of the mobile sheet (`!modePopover`).
   - **WorkspaceSelector** uses a desktop `DropdownMenu` with compact rows, no search filter, and a horizontal `DropdownMenuSub` for "New workspace" that is cramped and hoverless on phones.
   - **GitModePopover** uses a fixed `310px` `Popover` without `max-height` or scrolling (clipped when the software keyboard rises), has small portal-scoped buttons, and omits `autoCapitalize="none"` / `autoCorrect="off"` on the branch name `<input>`.
3. **Deep entry point from an existing session**: The mobile session header has no direct "New chat" action; users must reach the top-left hamburger button to open the drawer and tap a `32px`-tall button inside the sidebar.
4. **Draft discontinuity on workspace switch**: Pending drafts are keyed by workspace `cwd`. If a user writes a prompt in an empty session and then switches to another workspace whose pending draft is empty, the just-typed text disappears into the previous workspace's storage slot.

## Goals

- Keep workspace and Git mode visible and tappable throughout typing on narrow mobile new-session screens by hosting them in the empty-state header bar.
- Unify approval mode, workspace, and Git mode pickers on mobile (`MODEL_SHEET_QUERY`) onto the shared `Drawer` bottom sheet with safe-area clearance, coarse-pointer 44 px targets, keyboard-safe scrolling, and flat workspace creation actions (no `DropdownMenuSub` on mobile).
- Fix Git branch input ergonomics on iOS (`autoCapitalize="none"`, `autoCorrect="off"`, `spellCheck={false}`, `enterKeyHint="done"`, 16 px touch font).
- Add a direct "New chat" action in the mobile session header and raise coarse-pointer hit targets on `ChatContextHeader` and sidebar `.newChatButton` to 44 px.
- Carry an unsent empty-state draft across a composer workspace switch when the target workspace has no existing pending draft, without overwriting an existing draft in the target workspace.
- Preserve existing wide-desktop (640 px+) and non-empty session behavior, and keep the composer's own context-row placement unchanged at 480 px+ (the header context bar only takes over below 460 px). Below 640 px the three pickers follow the model picker's existing `MODEL_SHEET_QUERY` gate, so a narrow mouse-driven window gets the sheet too — see Design §2.

## Non-goals

- Redesigning the welcome header, suggestions layout, or empty-state vertical alignment.
- Replacing `AddWorkspaceDialog` directory entry with a mobile filesystem browser.
- Changing per-workspace draft isolation when the target workspace already holds a saved pending draft.
- Modifying `useComposerCore`'s existing `visibilitychange` / `pagehide` draft flush mechanism (already present for both CodeMirror and the mobile textarea).

## Design

### 1. Narrow mobile new-session header context bar

- Scope — the full shipped predicate, so this section can verify behaviour rather than only describe intent. All of the following must hold:
  - `isChatEmptyState && chatHeaderEnabled && !managedMode && !renderChatHeader && mainView === 'chat' && !activePanel && composerVariant !== 'simple'`. A host that disables the chat header, supplies its own header content, or selects the simple composer gets no bar.
  - `isTouchComposer` and the narrow mobile viewport `(max-width: 459px)` — matching the `< 420px` composer width threshold once the 20 px side padding is subtracted, covering all portrait iPhones 320–440 px while leaving 480 px+ split/tablet layouts untouched.
  - `!(headerGitBranchEligible && !gitModeEligible)`. This exclusion outranks the workspace leg on purpose: with a branch present but Git mode unavailable the bar would show a workspace switcher beside a missing Git slot and read as a broken half-row, so the whole bar stands down and the composer keeps its own context row.
  - At least one of `composerNamesWorkspace`, `headerGitBranchEligible && gitModeEligible`, or a managed workspace menu. The workspace leg also requires the host to keep `'workspace'` in `composerToolbarActions`, so a host that removed that action does not get a switcher through the header instead.
- When active:
  - Render the built-in header row (`emptyStateChatHeader` becomes true so the header replaces the floating hamburger button).
  - Mount a compact `MobileNewSessionHeaderContext` component inside `ChatContextHeader`'s `content` slot containing `WorkspaceSelector` and `GitModePopover`, both wired with the same touch-down blur guard so tapping them while the textarea is focused does not lose the click to keyboard dismissal.
  - Hide the duplicate leading folder icon (`hideWorkspaceIcon={true}`).
  - Pass `contextChipPlacement="external"` to `ChatEditor` so `resolveMobileComposerRows` suppresses the duplicate below-composer context row (`mobileBelowContextRowVisible: false`).
- Because `.chatHeaderRow` sits outside `.chatPane` above the `visualViewport`-padded region, workspace and Git mode stay anchored at the top of the screen regardless of focus or software keyboard occlusion.
- Touch sizing in the bar: the workspace and Git mode triggers hold 44×44 px. The Git reset (`✕`) affordance is a deliberate exception at 28 px wide × 44 px tall — it is secondary to the two pickers, and giving it 44 px of width would eat the workspace and branch label room at 320–390 px. Below a 150 px container both labels collapse so the triggers keep their 44 px hit area.

### 2. Unified mobile bottom sheets (`MODEL_SHEET_QUERY`)

All three selectors adopt the same `useIsLargeScreen(MODEL_SHEET_QUERY)` gate and `@media (hover: none) and (pointer: coarse)` 44 px sizing discipline used by the model sheet. `MODEL_SHEET_QUERY` is `(hover: none) and (pointer: coarse), (max-width: 639px)`, the gate the model picker already shipped with in #19689: the sheet also stands in for the desktop overlay in narrow mouse-driven windows, where an anchored popover cannot fit beside the composer. Only the 44 px sizing floors are pointer-gated; the choice of overlay shell is not.

- **Approval mode (`ChatEditor.tsx` / `ChatEditor.module.css`)**:
  - Remove `&& !modePopover` from `mobileSheet`.
  - Tag the mode drawer with `data-web-shell-mode-sheet` (leaving desktop `[data-web-shell-mode-popover]` unchanged and separate from `[data-web-shell-model-sheet]`), and include `[data-web-shell-mode-sheet]` in `ChatEditor`'s mode focus-handoff query when mode controls disable or unmount.
  - Selecting a mode inside the mode sheet closes the sheet immediately (unlike the model sheet, which stays open for reasoning controls).
  - Apply coarse-pointer 44 px row/button floors and label wrapping to `[data-web-shell-mode-sheet]`.
- **Workspace selector (`WorkspaceSelector.tsx` / `WorkspaceSelector.module.css`)**:
  - Support structured `WorkspaceSelectorMenuItem[]` in `menuItems` (while keeping opaque `ReactNode` backward-compatible on desktop and falling back safely when an external caller passes raw Radix menu items).
  - In mobile sheet mode, render a `DrawerContent[data-web-shell-workspace-sheet]` with `role="menu"` and `role="menuitemradio"` buttons, safe-area bottom padding, scrollable list capped to the visible viewport above the keyboard, an optional search input (`type="search"`, 16 px font, auto-capitalize/auto-correct disabled, shown when selectable items reach 5 or more, never auto-focused), and a flat "New workspace" section at the bottom ("Start from scratch" / "Open existing folder") instead of `DropdownMenuSub`, while keeping the hover `Tooltip` on the trigger for narrow desktop windows.
- **Git mode selector (`GitModePopover.tsx` / `GitModePopover.module.css`)**:
  - In mobile sheet mode, render `DrawerContent[data-web-shell-git-mode-sheet]` with safe-area bottom padding, a scrollable body capped to `min(85dvh, calc(100dvh - var(--web-shell-visual-viewport-inset-bottom, 0px) - 16px))`, and the hover `Tooltip` preserved on the trigger for narrow desktop windows.
  - Add `autoCapitalize="none"`, `autoCorrect="off"`, `spellCheck={false}`, `autoComplete="off"`, and `enterKeyHint="done"` to the branch `<input>` across both desktop and mobile.
  - Size coarse-pointer options, branch input (16 px / 44 px height), and confirm button to 44 px inside `[data-web-shell-git-mode-sheet]`, and add `max-height` + `overflow-y: auto` to the desktop `.popover` as well.
- **Branch picker & Add workspace dialog (`BranchPickerPopover.tsx` / `BranchPickerPopover.module.css` / `AddWorkspaceDialog.tsx`)**:
  - Render `BranchPickerPopover` in `DrawerContent[data-web-shell-branch-picker-sheet]` under `MODEL_SHEET_QUERY`, skip coarse-pointer search/inline `autoFocus`, disable auto-capitalize/auto-correct/spellcheck across all branch and remote inputs, enforce 16 px inputs and 44 px touch targets under `TOUCH_COMPOSER_QUERY`, keep Escape-leaves-remotes-first behavior, and wire `touchDownGuard` onto `ChatEditor`'s `BranchPickerPopover` trigger button.
  - Keep `AddWorkspaceDialog`'s four `<Input>` fields at `h-11 min-h-11 md:text-base` on coarse-pointer devices so landscape phones and tablets (`>= 768px`) do not drop to 14 px and trigger iOS Safari auto-zoom.

### 3. Direct mobile "New chat" header button and 44 px touch targets

- Add an optional `onNewSession?: () => void` prop to `ChatContextHeader` rendering a `SquarePenIcon` action button (`data-testid="chat-header-new-session"`, `aria-label={t('sidebar.newChat')}`).
- In `App.tsx`, pass `onNewSession` only on touch or narrow session views (`!isChatEmptyState && mainView === 'chat' && !managedMode && !approvalOverlayActive && !isExtraNarrowMobileViewport && (isTouchComposer || isNarrowMobileViewport)`). The sidebar's own `showCompactToggle` option is deliberately not part of the gate: it defaults to true for every host, so keying on it would put the mobile action on wide desktop headers too. Tapping it starts a new session inheriting the current workspace context (`createNewSession({ kind: 'inherit', leaveLive: true })`), so a user viewing a repository session lands directly in a new draft for that repository (and can still switch workspace in one tap via the header bar). `createNewSession` schedules `focusChatAfterNavigation` instead of focusing `editorRef` directly so touch devices do not invoke a non-gesture `.focus()` on the textarea (avoiding iOS Safari focus-without-keyboard stalls) while fine-pointer desktops keep focusing the editor.
- Under `@media (hover: none) and (pointer: coarse)`, tighten `ChatContextHeader` `.header` `padding-block` to `4px` (keeping total single-row height at 52 px) and raise `.workspaceIcon` and `.action:not([data-web-shell-session-pr-summary])` height to 44 px (preserving their 30 px compact width on 320 px headers while `chat-header-new-session` keeps `min-width: 44px`; the compact session-PR summary button stays 30×30 px per its header contract, and `chat-header-new-session` stands down at `<= 359px` so 320 px session headers keep readable title width without clipping trailing actions). Raise `WebShellSidebar` `.newChatButton` height to 44 px (and `width: 44px` in the collapsed rail).

### 4. Draft handoff across empty-state workspace switch

- Expose `carryDraftToWorkspace?(nextScopeKey: string | undefined): Promise<void>` on `EditorHandle` (keeping the storage-key transition inside `useComposerCore`'s own effect so the previous storage key is never re-populated with the moved draft, and only consuming the armed target when the storage key actually changes).
- Arming reads the target key's persisted attachments from IndexedDB first. The in-memory `ComposerDraftSession` map only holds composers mounted in this page, so a target that was never opened here — or was opened before a reload — would otherwise look empty even though it holds a saved attachment. If that read returns any image or file, no transfer is armed; the session/key preconditions are re-checked after the read so a submit or scope change during the await cancels the arm.
- When `App.tsx` switches workspaces or standalone target from an empty session (`!connectionRef.current.sessionId` and the target actually changes), it awaits the arm for the next scope key (target workspace `cwd` or `'standalone'`) before updating `selectedWorkspaceCwd` / `pendingSessionContext`.
- Inside `useComposerCore`'s draft-scope transition effect:
  - Only when not browsing/searching history and the armed target matches the new `composerDraftStorageKey`:
  - If the target key already has a non-empty stored draft (text, reference tags, or attachments visible in the shared draft session), do **not** overwrite it; keep per-workspace isolation intact. This synchronous check is the second line of defence behind the persisted read above.
  - Otherwise, if the current editor has non-empty content (text or draft attachments), write the text and attachments to the target key, clear the previous key (and its draft attachments), clear repository-specific file tags, and preserve the editor text, selection, and attachments in place.

## Constraints & Risks

- **File-size ratchet**: `App.tsx`, `ChatEditor.tsx`, `useComposerCore.ts`, and `WebShellSidebar.tsx` are tracked by `scripts/ts-file-size-ratchet.mjs`. New UI chrome and helpers live in dedicated modules (`MobileNewSessionHeaderContext.tsx`, `WorkspaceSelector.module.css`) so existing tracked files stay well below their ceilings.
- **Portal scoping, non-modal sibling switching, & React 18/19 compatibility**: All sheets use the shared `Drawer` / `DrawerContent` primitive, which mounts into `useWebShellPortalRoot()` and forwards refs cleanly across React 18 and 19.
  - **Modal drawers (Vaul default)**: `noBodyStyles = true` prevents Vaul from forcing `body { position: fixed; height: auto }` on iOS Safari (every caller already passes `shouldScaleBackground={false}`), and `data-[state=closed]:pointer-events-none!` on `DrawerOverlay` and `DrawerContent` prevents closing overlays from swallowing taps during Vaul's 500 ms exit animation. Because an immediate reopen can now arrive before `onCloseAutoFocus`, `AddMenu`'s `handleOpenChange` flushes a still-pending close action on reopen instead of dropping it (covered in both `AddMenu.test.tsx` and `web-shell.btw-composer.mobile.spec.ts`). Mobile sheets set `style={{ touchAction: 'pan-y' }}` on `DrawerContent` to override Vaul's runtime-injected unlayered `[data-vaul-drawer]{touch-action:none}`, and `BranchPickerPopover` raises both its sheet and overlay z-index above `--web-shell-popover-z-index` so it paints above `WorkspaceDetailsTooltip` when launched from a narrow sidebar.
  - **Non-modal context pickers (`WorkspaceSelector` & `GitModePopover`)**: Vaul 1.1.2 omits `modal` when forwarding to Radix `Dialog.Root`, so even `<Drawer modal={false}>` still mounts `DialogContentModal` (`aria-hidden` on the app shell and trapped focus). `ui/drawer.tsx` routes explicit `modal={false}` drawers directly through Radix `Dialog.Root(modal={false})` with the same `useWebShellPortalRoot()` container and bottom-sheet chrome. Combined with hoisting `activeContextMenu` and `gitModeDraft` in `App.tsx` (shared across `MobileNewSessionHeaderContext` and `ChatEditor`), tapping directly between Workspace and Git switches sheets in one tap without Escape, host extra rows hand focus cleanly to dialogs they open, and unconfirmed Git branch drafts plus open sheet state survive 390 ↔ 528 px rotation across the header/composer handoff (while explicit Escape dismissal preserves the existing reset-to-intent contract). Because these two pickers bypass Vaul, swipe-down drag dismissal is intentionally traded for non-modal one-tap switching; tap-outside, Escape, trigger re-tap (including inside Shadow DOM portals), and the in-sheet `Done` button all dismiss cleanly.
- **Test-file size gate**: The upstream diff-scoped guard blocks a test file above 2,500 lines that grows by more than +30 net lines. Six pre-existing suites above that ceiling remain within budget (`AppCommands.test.tsx` +1, `AppWorkspaceActions.test.tsx` +3, `ChatEditor.test.tsx` +13, `web-shell.composer.mobile.spec.ts` +14, `AppComposer.test.tsx` +26, `useComposerCore.dom.test.tsx` +29 — +1 to +29 net lines, plus shared helper `test/app-fixture.tsx`), while new coverage lives in compact topic siblings under 1,000 lines (`AppPresentation.mobile-header.test.tsx`, `AppWorkspaceActions.draft-carry.test.tsx`, `AddWorkspaceDialog.touch-inputs.test.tsx`, `BranchPickerPopover.mobile-sheet.test.tsx`, `ChatEditor.mobile-sheet.test.tsx`, `WorkspaceSelector.mobile-sheet.test.tsx`, `ui/drawer.test.tsx`, `composerWorkspaceSelector.test.ts`, `useComposerCore.mobile-draft-handoff.dom.test.tsx`, and `web-shell.composer-new-session.mobile.spec.ts`). No assertion was dropped or weakened. The new Playwright file keeps the `.mobile.spec.ts` suffix because both mobile projects select on it — a different suffix would silently move those cases to the desktop project.
- **Pointer-gated touch floors**: Coarse-pointer 44 px sizing rules remain inside `@media (hover: none) and (pointer: coarse)` so narrow mouse-driven desktop windows keep compact density.
- **Existing E2E tests**: Narrow mobile E2E assertions in `web-shell.composer.mobile.spec.ts` that previously expected `[data-web-shell-mode-popover]` or `[data-web-shell-composer-context-row]` on narrow empty sessions are updated to assert the new header context bar and bottom sheets while preserving 480 px+ medium/iPad assertions.

## Acceptance Criteria & Verification Plan

1. Unit tests covering:
   - `WorkspaceSelector`: mobile sheet rendering, search filtering at 5+ items, flat new-workspace buttons without `DropdownMenuSub`, structured `menuItems`, desktop `DropdownMenu` preservation, the desktop submenu resetting on close, and the trigger tooltip staying shut — the sheet path needs two fixtures because its guard has two clauses (a host-controlled open pins the open-menu clause, a dismissal with no pointerleave/blur pins the suppression latch), and the desktop path has its own guard with its own fixture.
   - `GitModePopover`: mobile sheet rendering, branch input attributes (`autoCapitalize="none"`, `autoCorrect="off"`, `spellCheck={false}`), confirm/reset behavior, and desktop popover preservation.
   - `BranchPickerPopover`: on coarse pointers the sheet opens without focusing search, and revealing the new-branch, checkout-ref or create-branch-here form does not focus its input either — one assertion per input, so each `autoFocus={!touchDevice}` site is pinned on its own.
   - `ChatEditor` & `toolbarDropdown`: approval mode mobile sheet (`[data-web-shell-mode-sheet]`) opening, selecting & auto-closing, and `contextChipPlacement="external"` suppressing below/inline context rows.
   - `ChatContextHeader`: `onNewSession` button rendering/click and CSS coarse-pointer 44 px floor checks.
   - `App`: the header action renders on touch and on a narrow non-touch window, and stays absent on a wide non-touch session header (one fixture per clause of the gate).
   - `useComposerCore`: carrying unsent draft text/attachments across empty-state workspace switch when target is empty, preserving target's own draft when non-empty (including a target whose only saved draft is a persisted IndexedDB attachment, with an empty-record positive control), clearing old key so no duplicate lingers, and verifying `pagehide` flush on mobile textarea.
   - `MobileNewSessionHeaderContext`: touch-down blur guard preventing focus loss before click.
2. Full build (`npm run build`), typecheck (`npm run typecheck`), lint, formatting, and TS file-size ratchet check.
3. Playwright mobile E2E (`web-shell.composer.mobile.spec.ts` and `web-shell.composer-new-session.mobile.spec.ts`) plus Chromium and WebKit (iPhone 13 engine) screenshots showing the narrow new-session header context bar (idle and focused), approval mode sheet, workspace sheet, Git mode sheet, and session header new-chat button.
