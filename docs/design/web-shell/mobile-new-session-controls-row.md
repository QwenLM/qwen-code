# Dedicated Controls Row for Mobile New-Session Composer

[English](mobile-new-session-controls-row.md) | [简体中文](mobile-new-session-controls-row.zh-CN.md)

Status: Implemented and verified. Baseline: `origin/main` `7eeb28f931b` (2026-12-09).

> **Update (2026-12-17):** Approval mode is now an icon-only trigger on desktop and mobile. Its visible label and chevron were removed together with `showModeLabel` and the `mode` toolbar measurement entry; hover tooltip and `aria-description` provide the active mode name, and Full Access retains its warning color. The dedicated row and its 44 px touch target are unchanged. Statements below about an approval-mode label describe the original baseline.

## Problem

On portrait phones (375–430 px viewport), `.footer` (`padding-inline: 20px`) and `.content` (`padding: 12px` + `1.5px` border) leave `.toolbar` with only 308–363 px of width. Because mobile touch buttons enforce `min-width: 44px; height: 44px`, the fixed controls (`+`, mode, model, send, and voice when enabled) leave only 80–139 px of expansion budget for both approval-mode and model labels combined.

`ChatEditor`'s `toolbarLabelVisibility` measures untruncated text via `.toolbarMeasurements` and collapses labels in a binary all-or-nothing pass (`[mode, plan, workflow, model]`). On almost every portrait iPhone, approval mode collapses first into a bare icon with its chevron hidden, and any model name longer than ~10–12 characters (or carrying a reasoning suffix such as `qwen3.5-plus · 高`) collapses into a bare icon as well. On the new-session welcome page, where touch users have no hover tooltips and must verify approval permissions and model choice before sending their first prompt, this leaves critical session settings unreadable.

## Goals

- Keep approval mode, active Plan/Workflow chips, and the selected model (including reasoning effort) clearly labelled on portrait phone viewports on the new-session page.
- Preserve existing-session, landscape/tablet, desktop, simple-variant, and voice-recording composer layouts unchanged.
- Maintain 44 px touch targets, keyboard/VoiceOver reading order, focus handoff, and iOS software-keyboard clearance when attachments are present.

## Scope Boundaries

- Scoped exclusively to new-session composers (`App.tsx` when `isChatEmptyState` is true, and `WorkspaceBindingCreator.tsx` for managed new sessions).
- Does not change the single-row toolbar on existing sessions, desktop/fine-pointer devices, or touch containers at `>= 420px` (`medium`/`wide` tiers).
- Does not alter desktop `.footer` padding, `toolbarDropdown` collapse order, or model-picker bottom-sheet internals.

## Design

### Opt-in prop and gating

`ChatEditorProps` adds an opt-in boolean `mobileControlsRow?: boolean` (default `false`):

- `App.tsx` passes `mobileControlsRow: isChatEmptyState`.
- `WorkspaceBindingCreator.tsx` passes `mobileControlsRow`.

`resolveMobileComposerRows` in `packages/web-shell/client/components/toolbarDropdown.ts` activates the dedicated row only when all six gates hold:

1. `controlsRowEnabled` (`Boolean(mobileControlsRow)`)
2. `isMobile` (touch composer)
3. `!isSimple`
4. `!mobileVoiceActive`
5. `tier === 'narrow'` (`< 420px` container width, covering all portrait iPhones from 375 px SE through 430 px Pro Max while collapsing back on landscape `>= 420px`)
6. `hasSessionControls` (at least one of approval mode, Plan, Workflow, or model is visible, avoiding an empty spacer row)

While `showMobileControlsRow` is true:

- `showPlanLabel` and `showWorkflowLabel` stay `true`; approval mode stays icon-only in the row.
- `showModelLabel` equals `modelLabelReady` so pending/unloaded models stay compact instead of rendering an empty label span or leaking stale initial `toolbarLabelVisibility.model`.
- The single-row `toolbarLabelVisibility` measurement effect is skipped and resumes automatically whenever `showMobileControlsRow` turns false.

### DOM placement, focus handoff, and CSS layout

- When active, `sessionControls` (approval mode, Plan/Workflow chips, model) renders inside `[data-web-shell-mobile-controls-row]` directly above `.toolbar` inside `.content`, keeping DOM reading/Tab order aligned with visual order (`controls row → action row`) and keeping Send anchored at the bottom-right corner.
- In `ChatEditor.tsx`, `modeControlHadFocusRef` resolves `mobileControlsRowRef.current ?? toolbarLeadingRef.current ?? toolbarRef.current` (so disabling mode controls while both row and leading toolbar unmount—such as transitioning to simple mode—still reads active focus cleanly via the always-mounted toolbar and never steals unrelated external focus), while `handOffChipFocus` resolves `mobileControlsRowRef.current ?? toolbarLeadingRef.current`. The approval-mode `ToolbarPopover` also gates `open` on `!modeControlGone` (`!modeControlsDisabled && availableModes.length > 0`) so a simultaneous transition off the dedicated row and mode lock never briefly mounts an open popover whose close cleanup would reclaim focus.
- `useMobileComposerTier` and `useRestoreMovedSessionControlFocus` in `packages/web-shell/client/hooks/useMobileComposerTier.ts` capture the live active session-control trigger (`mode`, `model`, `Plan` chip/switch, `Workflow` chip/switch) via `getShadowAwareActiveElement` right before a `420px` tier transition (clearing any pending selector if a same-tick bounce returns to the committed tier), and additionally capture it during render — before React mutates the DOM — so a prop-driven row unmount (first send flips `isChatEmptyState`) also restores focus to the moved control instead of dropping it on `document.body`. A user-initiated blur reads as no focused control at render time, so the restore stays off for deliberate blurs and never steals focus from the textarea. The restore skips only natively `disabled` targets (where `.focus()` is a no-op); `aria-disabled` Plan/Workflow chips stay focusable by design, so a busy chip keeps the user's place across the row move instead of dropping focus to `document.body`.
- CSS rules in `ChatEditor.module.css`:
  - `.mobileControlsRow` is a single `flex-wrap: nowrap` row with `overflow-x: auto; scrollbar-width: none` as a safety net for extreme narrow widths (e.g., 240 px with 4 controls), pinned `flex: 0 0 auto; min-height: 44px` so the composer height cap can never squeeze it below the 44 px touch floor (`overflow-x: auto` also computes `overflow-y: auto`, which zeroes the automatic minimum block size and would otherwise clip the triggers under a tall draft plus attachments).
  - The approval-mode wrapper keeps `flex-shrink: 0; max-width: 48%` when followed by another control (`:has(.modeToolBtn):not(:last-child)`), keeping short labels such as `完全访问权限` intact while capping long localized labels so the model button always keeps readable room; when no sibling follows, it may use full width.
  - `.mobileControlsRow .toolBtnText` uses `display: block; min-width: 0; flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap` (overriding the default `inline-flex`, which prevents CSS ellipsis on direct text nodes in WebKit and Chromium), while icon and chevron spans set `flex-shrink: 0`.
  - `.mobileControlsRow + .toolbar` removes the redundant `4px` top padding (`padding-top: 0`), and `.container:has(.mobileControlsRow)` lowers `--chat-editor-attachments-max-height` from `136px` to `96px` (-40 px) so the capped composer with attachments stays within the exact vertical budget above an iOS software keyboard, and floors the strip at `min-height: 56px` so pinning the row can never squeeze the strip below one readable attachment card (which would leave the trailing card's remove button unreachable).

## Touch press guard on row controls

Every session control that can render in the row (mode, model, Plan chip/switch, Workflow chip) carries the composer's existing `touchDownGuard`. Without it a finger press blurs the editor, the mobile keyboard placeholder collapses, and the row shifts between `mousedown` and `mouseup`: the pointer ends up over the toolbar, the browser retargets `click` to the common ancestor (`inputRow`), and the trigger's handler never runs. Measured on a live daemon at 390x844 after a mode selection, the event timeline was `pointerdown/mousedown -> trigger`, `focusout TEXTAREA`, `mouseup -> toolbar`, `click -> inputRow`, leaving the picker permanently unopenable; the wide-tier toolbar was unaffected because it has no keyboard placeholder. The guard suppresses the compatibility `mousedown` default for touch presses only, so mouse interaction and programmatic focus are unchanged.

## Measured label boundary

Both labels render in full at 375px and above. Below that the approval-mode label ellipsizes rather than disappearing: measured with an ultra-long model selected, the mode span reads client 68 / scroll 78 at 320px and client 30 / scroll 78 at 240px (78/78 at 375px and 390px). The label node stays present, the chevron stays visible and the row never overflows the page, so the degradation is truncation only — the "both labels readable" goal is met at >= 375px and degrades gracefully below it.

## Constraints and Risks

- `ChatEditor.tsx` and `App.tsx` are governed by `scripts/ts-file-size-ratchet.json` (`6100` and `31414` lines respectively). Extracting `resolveMobileLayoutTier` and `resolveMobileComposerRows` into `toolbarDropdown.ts` keeps both files under their ceilings.
- Rotating a phone across the `420px` boundary moves `sessionControls` between `.mobileControlsRow` and `.toolbarLeft`. `modeDropdownOpen` and `modelDropdownOpen` remain controlled by `ChatEditor`, while local popover search state resets only on that cross-tier rotation.
- Linux Playwright `mobile-webkit` (iPhone 13 in Debian 12 container) validates real WebKit layout and touch semantics, but `CSS.supports('-webkit-touch-callout', 'none')` is `false` on Linux WebKit; rules gated on that feature query remain covered by CSS contract tests rather than Linux WebKit.

## Validation and Acceptance Criteria

- Unit tests (`toolbarDropdown.test.ts`, `ChatEditor.test.tsx`, `ChatEditor.css.test.ts`, `AppTasksAndWorkflows.test.tsx`, `WorkspaceBindingCreator.test.tsx`) verify all six gates, pending `modelLabelReady` behavior, ellipsis CSS contracts, attachments keyboard cap, focus handoff, prop wiring, and the embedder-facing default staying off when `mobileControlsRow` is omitted entirely.
- Mobile Playwright E2E (`web-shell.composer.mobile.spec.ts` `@smoke`) passes on both `mobile-chromium` and `mobile-webkit` (iPhone 13), verifying:
  - 390×844 and 375×667 portrait new-session views show full approval mode and model labels on one 44 px row above `+`/Voice/Send with zero horizontal page overflow.
  - Ultra-long model names ellipsize cleanly without clipping approval mode.
  - Landscape (`844×390`) and existing sessions (`gotoSession`) do not render `[data-web-shell-mobile-controls-row]`.
  - Software-keyboard welcome tests keep the welcome header and Send button inside the visible pane above the keyboard.
