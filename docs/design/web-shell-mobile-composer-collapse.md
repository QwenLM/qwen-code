# Web Shell Mobile Composer Collapse

[English](web-shell-mobile-composer-collapse.md) | [简体中文](web-shell-mobile-composer-collapse.zh-CN.md)

Status: Implemented (2026-11-30; updated 2026-12-07 to remove the collapsed Stop button in favor of a non-destructive running ring on the expand trigger; updated 2026-12-10 to add opt-in `defaultMobileComposerCollapsed?: boolean | 'always'` prop for populated sessions and welcome/empty views)

## Problem Statement and Current State

In standalone Web Shell (`packages/web-shell/client/main.tsx`), touch devices use `composerVariant = 'default'`. On a coarse-pointer phone browser (`(hover: none) and (pointer: coarse)`), even an empty composer stacks three touch-sized rows plus padding, borders, and optional usage statistics (`ComposerUsageStats`):

1. Mobile editing bar (`.mobileEditingActions`, 36px buttons with 44px hit area, plus optional inline or below-box context row for workspace/Git).
2. Text input area (`.editorArea` / `.mobileTextarea`, 44px minimum height, growing up to `min(480px, 60dvh)`).
3. Toolbar row (`.toolbar`, 44px buttons, wrapping to two rows on very narrow viewports).
4. Optional `ComposerUsageStats` strip below the composer and stacked status rows (`StreamingStatus`, `ComposerStatusStack`) above it.

Together, an idle composer occupies roughly 165px–220px of vertical height on a phone browser whose usable viewport height is typically 640px–710px (and far less in landscape or on compact phones). Because mobile Web Shell sessions are heavily read-oriented — reviewing long markdown answers, code blocks, diffs, and tool outputs — keeping the full composer permanently expanded sacrifices a quarter to half of the reading viewport.

The touch composer already supports expanding upward (`Expand editor` full-screen dialog) and dismissing the virtual keyboard (`Hide keyboard`), but has no control to collapse the composer itself to reclaim reading space.

## Goals

- Allow touch-composer users to collapse the chat composer into a compact bottom-right floating expand trigger, reclaiming the full bottom in-flow height for the message list.
- Preserve 100% of unsent composer state (draft text, cursor/selection, pasted images, file attachments, tags, queued prompts, and upload progress) across collapse and expand cycles.
- Keep critical state visible while collapsed without exposing a destructive one-tap cancel control in the thumb zone: show a visible unsent-draft indicator and a non-destructive running ring around the expand button while a turn is in flight.
- Maintain zero width regressions on the 320px compact editing row (7 keys maximum) and zero geometric overlap with the centered scroll-to-bottom button, floating `TodoPanel`, and the last message in the transcript.

## Scope Boundaries

In scope:

- Main chat view (`mainView === 'chat'`) rendered through `App.tsx` and `ChatSurface` on touch composers (`useIsTouchComposer() === true`).
- Default composer variant (`composerVariant !== 'simple'`) when the conversation has messages (`!isChatEmptyState`).
- All five shipped Web Shell locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) and corresponding parity tests.

Out of scope:

- Desktop / fine-pointer browsers (no collapse button or floating trigger is rendered).
- `composerVariant="simple"` (already a 54px single-row capsule without `.mobileEditingActions`).
- Split-view `ChatPane`, embedded side-task editors, and `ManagedSessionsPage` (none pass `onCollapseComposer` in this change).
- Persisting collapsed state across page reloads in `localStorage`.
- Scroll-triggered auto-hiding of the composer (explicit user toggle only to avoid layout shifts and iOS momentum scrolling jank).
- Hiding host-supplied `renderFooter` (`CustomFooter`); when a host renders a custom footer, the floating trigger positions above it.

## Proposed Solution

### 1. Collapse Trigger in `ChatEditor` (Slot 6 Reuse)

On `origin/main`, `.mobileEditingKeys` contains exactly 7 keys (`↑`, `↓`, `→`, `/`, `History`, and `.mobileEditingTail` with `Hide keyboard` + `Expand editor`). At 320px viewport width (280px container), 7 keys with zero gap is the horizontal fit limit across Chromium and WebKit.

Slot 6 (the first button in `.mobileEditingTail`) is currently rendered as an invisible placeholder (`visibility: hidden`, `disabled`, `aria-hidden="true"`) whenever the textarea is blurred (`!mobileFocused`). We reuse slot 6 dynamically:

| Textarea Focus                      | `onCollapseComposer` Provided | Slot 6 Control                                                                                        | Behavior                                                                                                                                                                                                 |
| ----------------------------------- | ----------------------------- | ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Focused (`mobileFocused === true`)  | Any                           | `KeyboardIcon` (`composerMobile.hideKeyboard`)                                                        | Blurs textarea and dismisses virtual keyboard (unchanged).                                                                                                                                               |
| Blurred (`mobileFocused === false`) | Provided                      | `PanelBottomCloseIcon` (`composerMobile.collapseComposer`, `data-web-shell-mobile-collapse-composer`) | Closes open composer popovers/menus (`slash`, `@`, history search without refocus, mode/model/branch dropdowns) and invokes `onCollapseComposer()`. Stays enabled even when composer `disabled` is true. |
| Blurred (`mobileFocused === false`) | Omitted                       | Invisible `Hide keyboard` placeholder (`.mobileKeyboardPlaceholder`)                                  | Preserves exact existing behavior for empty sessions, `ChatPane`, and standalone editor harnesses.                                                                                                       |

This creates a natural two-tap rhythm in the exact same thumb position: first tap dismisses the keyboard while typing; a second tap collapses the composer for full-height reading. Distinct React keys (`mobile-hide-keyboard` vs `mobile-collapse-composer`) prevent a single tap from clicking through onto the swapped collapse button if a touch WebView blurs the textarea before click synthesis.

### 2. Collapsed State Rendering in `App.tsx` and `ChatSurface`

When `effectiveComposerCollapsed` is true:

- **Hide without unmounting**: `App.tsx` passes `styles.composerHidden` (`display: none`) in `composerClassName` to `ChatSurface`, keeping `ChatEditor` and its internal `useComposerCore` / `useFileUpload` hooks mounted so no draft, selection, tag, attachment, or upload state is lost.
- **Hide built-in `ComposerUsageStats`**: The usage strip in `footerTrailing` is suppressed while collapsed so the footer collapses to 0px in-flow height (unless a host `CustomFooter` is present).
- **Render bottom-right floating expand trigger** (`data-web-shell-collapsed-composer-fab`): Positioned inside `.footer` at `bottom: calc(100% + 12px); right: max(16px, env(safe-area-inset-right))` with `pointer-events: none` on the wrapper and `pointer-events: auto` on the button:
  - **Expand button** (`data-web-shell-collapsed-composer-expand`): Single 44×44px circular button using `PanelBottomOpenIcon` and the same translucent frosted-glass styling as `.scrollToBottomButton`. No Stop button is rendered in the collapsed bar so thumb taps in the bottom-right scroll/expand zone can never accidentally abort a running turn.
  - **Draft/queue indicator** (`data-web-shell-collapsed-composer-draft-dot`): When `hasComposerText || Boolean(hasComposerAttachments) || queuedPrompts.length > 0`, displays a 9px accent badge dot on the top-right corner of the expand button (`z-index: 1`) and updates `aria-label` to `composerMobile.expandComposerWithDraft` (or `composerMobile.expandComposerRunningWithDraft` while a turn is running).
  - **Running state ring** (`data-web-shell-collapsed-composer-running-indicator`): When `streamingState !== 'idle' || sessionHasActivePrompt`, renders a non-interactive (`pointer-events: none`) animated ring around the expand button using `--status-running-fg` (falling back to a static tinted border under `prefers-reduced-motion: reduce`) and updates `aria-label` to `composerMobile.expandComposerRunning` (or `composerMobile.expandComposerRunningWithDraft`). Cancelling a turn uses the two-step safe path: tap Expand (without popping the soft keyboard) and tap Stop inside the composer or `StreamingStatus`.

### 3. Layout Coordination with Floating Panels and Transcript

- **Separation from `scrollToBottomButton`**: The 34px scroll-to-bottom button stays horizontally centered; the 44px expand button aligns to `right: max(16px, env(safe-area-inset-right))`. Above `280px` viewport width (e.g. 320px, where `scrollToBottom` spans 143px–177px and the expand button spans 260px–304px, leaving 83px horizontal clearance), `scrollToBottomLayer` aligns vertically with the midline of the expand button when `showBottomPanels` is false. At `max-width: 280px` (covering 240px ultra-narrow viewports), `.scrollToBottomLayerCollapsed` stacks vertically above the floating trigger (`bottom: calc(100% + var(--web-shell-collapsed-composer-inset, 0px) + 8px)`) to keep generous touch separation.
- **Vertical clearance for `TodoPanel` (`bottomPanels`)**: `contentStyle` publishes `--web-shell-collapsed-composer-inset: 56px` while collapsed (`0px` otherwise). `.bottomPanels` adds this variable to its `bottom` offset, and `.scrollToBottomLayerWithTodos` adds it above `bottomPanels`.
- **Bottom reading clearance in `MessageList` and `.btwPanel`**: `MessageList.module.css` consumes `--web-shell-bottom-panel-inset` for `padding-bottom` and `scroll-padding-bottom`, while `.btwPanel` adds `--web-shell-collapsed-composer-inset` to its bottom padding (plus `--web-shell-collapsed-scroll-clearance: 42px` at `max-width: 280px` while `canScrollMessageListToBottom` is true and `!showBottomPanels`, so the stacked scroll-to-bottom button never overlaps `/btw` text). When collapsed without `TodoPanel`, only the bottom-most in-flow element owns the `56px` clearance: if a `/btw` card is active, `bottomPanelInset` stays `0` so `.btwPanel` alone provides the `56px` clearance without leaving an empty band between the transcript and the card; otherwise `App.tsx` supplies `56px` to `MessageList` (giving 64px total bottom padding). When collapsed with `TodoPanel`, the existing `useLayoutEffect` re-measures `footerRect.top - panelRect.top` with `effectiveComposerCollapsed` in its dependency list, automatically including the shifted `TodoPanel` height.
- **Multiline textarea height resync on expand**: On browsers without CSS `field-sizing: content` (such as Safari/WebKit fallback), `useComposerCore` observes width transitions on the touch textarea via `ResizeObserver` so multiline drafts written while collapsed (`display: none`, where `scrollHeight === 0`) automatically expand to their full height when shown again.
- **Safe area**: `.app` already applies `padding-bottom: env(safe-area-inset-bottom)`, keeping the floating cluster clear of the iOS home indicator.

### 4. State Lifecycle and Auto-Expand Rules

`App.tsx` owns `mobileComposerCollapsed` (boolean, in-memory only), initialized from the opt-in `defaultMobileComposerCollapsed?: boolean | 'always'` prop on `WebShellProps` / `WebShellWithProvidersProps` (default `false` so standalone Web Shell keeps its existing expanded default).

- **Eligibility (`canCollapseMobileComposer`)**: `isTouchComposer && mainView === 'chat' && (defaultMobileComposerCollapsed === 'always' || (!isChatEmptyState && hasCollapsibleChatContent)) && composerVariant !== 'simple'`, where `hasCollapsibleChatContent` is `displayMessages.length > 0 || showFloatingTodos || Boolean(btwMessage)`.
  - With `defaultMobileComposerCollapsed={true}`, requiring actual collapsible content ensures empty chats and empty-with-`sessionId` sessions remain expanded while populated touch sessions start directly collapsed on first paint (without flashing the expanded composer).
  - With `defaultMobileComposerCollapsed="always"`, empty/welcome chats also allow and start in the collapsed state (useful for embedded mobile hosts that render announcements, cards, or suggestions in `renderWelcomeFooter`). In collapsed empty state, `.footerCollapsedEmpty` anchors `.collapsedComposerBar` (and any `CustomFooter` / `bottomPanels`) to the bottom of `.chatPane` (bypassing `display: contents` on `.footerWithCustomFooter` and reserving `56px` bottom clearance on `.mobileWelcomeGroupCollapsed`), and tapping a welcome suggestion auto-expands the composer after filling the prompt.
  - Desktop/fine-pointer browsers and `composerVariant="simple"` remain expanded under all settings with zero typing rerenders.
- **Effective state (`effectiveComposerCollapsed`)**: `canCollapseMobileComposer && mobileComposerCollapsed && !approvalOverlayActive && !projectHooksApprovalActive`.
- **Approval / question / hooks cards**: These render in `ChatSurface`'s `decisionCards` / `panels` slots outside `.composer`. While active, `effectiveComposerCollapsed` temporarily evaluates to `false` so the floating buttons hide cleanly without erasing the user's collapsed preference; once resolved, reading mode resumes.
- **Expand tap behavior**: Tapping the floating expand button sets `mobileComposerCollapsed` to `false` without programmatically focusing the textarea, avoiding unwanted soft keyboard pop-ups on iOS/Android when the user intends to tap toolbar controls (voice, attachments, model picker).
- **Session navigation & automatic reset rules**:
  1. Switching to another session (`connection.sessionId` changes) applies `defaultMobileComposerCollapsed` when navigating into an existing session with no active blocking alert (so hosts opting in open each populated session in reading mode without first-paint flicker, while hosts keeping the default `false` auto-expand). Navigating to an empty/new chat (`isChatEmptyState === true`) expands for `false`/`true` and collapses for `'always'` (when no blocking alert is active). Materializing a brand-new session from an empty draft's first prompt (`composerMaterializedSessionRef`) or submitting from a visibly expanded composer always stays expanded, and clearing all collapsible content on the same session (`hasCollapsibleChatContent` falling edge `true -> false`, e.g. `/clear`) expands when `defaultMobileComposerCollapsed !== 'always'`. Starting with `hasCollapsibleChatContent === false` during an existing session's asynchronous transcript load does not discard the opt-in collapsed default.
  2. Initial presence or rising edge (`false -> true`) of blocking recovery/error banners rendered inside `composerStatus` (`runtimeStopped`, `standaloneWriterBlocked`, `standaloneCreationRecovery`, `working_directory_missing`, `working_directory_compromised`, `sessionLimitReached && workspaceContextActive`, or actionable `SessionRecoveryBanner` recovery state). Auto-expanding ensures users immediately see actionable alerts on entry or arrival while still letting them collapse again to inspect transcript history if desired.
  3. Explicit user actions or restorations that write into the composer: choosing a welcome suggestion (`useWelcomeSuggestions`), choosing "Use skill" (`handleUseSkill`), "Mention in chat" (`onMentionAgent`), returning to input from `ComposerTaskChips` (`handleReturnToEditor`), inserting a file tag from `ArtifactPanel`, editing a queued prompt (`editQueuedPrompt` / `editLastQueuedPrompt`), applying a pending host-handoff draft, taking back an empty cancelled turn (`takeBackCancelledPrompt`), or defensively if a single-suggestion accept (`onAccept`) is invoked programmatically (the single touch fill chip is hidden inside the collapsed composer, whereas multi-option follow-up lists render in the transcript tail and submit directly on tap without expanding the composer). Background silent tag updates from Generated UI cards (`mcpAppModelContext.attach`) do **not** auto-expand.

## Key Design Decisions and Rationale

| Decision                | Chosen Approach                                                                                                                                 | Alternative Considered & Why Rejected                                                                                                                                                                                                                    |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Collapse entry point    | Reuse slot 6 in `.mobileEditingTail` when blurred (`PanelBottomCloseIcon`)                                                                      | Adding an 8th button to `.mobileEditingKeys` overflows 320px viewports on WebKit; adding a new row defeats reclaiming vertical space.                                                                                                                    |
| Hide mechanism          | CSS `display: none` (`styles.composerHidden`) keeping `ChatEditor` mounted                                                                      | Unmounting `ChatEditor` would tear down `useComposerCore`, `useFileUpload`, textarea selection, and live voice refs.                                                                                                                                     |
| Expand focus behavior   | Expand composer without auto-focusing textarea                                                                                                  | Programmatic focus outside a direct textarea tap is unreliable on iOS Safari and obscures half the screen with a keyboard when the user only wants toolbar actions.                                                                                      |
| Session switch behavior | Reset to `defaultMobileComposerCollapsed` (default `false`, i.e. auto-expand) on existing-session switches; always expand on empty/new sessions | Persisting arbitrary manual collapse across sessions risks disorienting standalone users who switch intending to type, while opt-in hosts can choose reading-first entry consistently via `defaultMobileComposerCollapsed`.                              |
| Blocking banners        | Auto-expand on rising edge (`false -> true`)                                                                                                    | Permanently disabling collapse while a banner is active would prevent users from reading history in a stopped or degraded session.                                                                                                                       |
| Running turn handling   | Omit Stop while collapsed; show a non-destructive running ring on the expand button and cancel after expanding                                  | Placing a one-tap Stop FAB beside Expand in the bottom-right thumb zone led to accidental turn cancellations on iOS touch browsers even after muting its color; expanding without popping the keyboard makes cancel a low-friction two-tap confirmation. |

## Files Affected

- `packages/web-shell/client/components/ChatEditor.tsx` — add optional `onCollapseComposer` prop and reuse slot 6 in `.mobileEditingTail` when blurred.
- `packages/web-shell/client/App.tsx` — wire `useIsTouchComposer()`, `mobileComposerCollapsed` state, draft text tracking (`hasComposerText`), auto-expand triggers, `ComposerUsageStats` suppression, `--web-shell-collapsed-composer-inset` / bottom inset coordination, and the floating expand button with non-destructive running ring.
- `packages/web-shell/client/App.module.css` — add floating trigger styles, draft dot badge, animated running ring (with reduced-motion fallback), `.btwPanel` collapsed bottom padding, and collapsed offset support for `.bottomPanels` and `.scrollToBottomLayer`.
- `packages/web-shell/client/hooks/useComposerCore.ts` — resync multiline touch textarea height via a per-element `ResizeObserver` when returning from `display: none` on browsers without CSS `field-sizing: content`.
- `packages/web-shell/client/i18n.tsx`, `i18n-zh-cn.ts`, `i18n-zh-tw.ts`, `i18n-ru-part2.ts`, `i18n/ar-interactive.ts`, `i18n.test.ts` — add localized labels and catalog parity checks for the `composerMobile.*` collapse/expand keys.
- `packages/web-shell/client/components/ChatEditor.test.tsx`, `packages/web-shell/client/AppPresentation.test.tsx`, `packages/web-shell/client/App.css.test.ts`, `packages/web-shell/client/hooks/useComposerCore.mobile.dom.test.tsx`, `packages/web-shell/client/e2e/web-shell.composer.mobile.spec.ts` — unit, CSS contract, and mobile Playwright E2E coverage.
- `docs/design/web-shell-mobile-composer-collapse.md` & `docs/design/web-shell-mobile-composer-collapse.zh-CN.md` — bilingual design documentation.

## Constraints and Risks

- **Local WebKit execution gap**: The local Linux host cannot run Playwright WebKit directly due to missing host system libraries (`libx264` etc.), so WebKit validation runs in a `node:22-bookworm` container or CI smoke shards alongside local `mobile-chromium` (Pixel 7 and 320px narrow viewports). Because slot 6 keeps the key count strictly at 7 with zero CSS layout changes to `.mobileEditingKeys`, WebKit overflow risk is minimized.
- **Draft state sync**: `hasComposerText` is synced from `composerTextRef` whenever `effectiveComposerCollapsed` becomes `true` and updated inside `handleComposerTextChange` only while actually collapsed (`effectiveComposerCollapsedRef.current === true`), avoiding any `App`-level state updates or rerenders on the desktop, `simple`, or expanded mobile typing paths. Verified in `useComposerCore.ts` (`onInputTextChange` prop across edit, session load, clear, and submit paths).

## Validation Plan and Acceptance Criteria

1. **Slot 6 state transitions (`ChatEditor.test.tsx`)**: Blurred with `onCollapseComposer` shows enabled `Hide input` button (even when `disabled=true`), closes open slash/`@`/history search panels without refocusing, and calls `onCollapseComposer`; focused shows `Hide keyboard`; blurred without `onCollapseComposer` retains the hidden placeholder.
2. **State lifecycle & preservation (`AppPresentation.test.tsx`, `App.css.test.ts`)**: Collapsing hides the composer and `ComposerUsageStats`, shows only the bottom-right expand button (never a collapsed Stop button), preserves draft text and attachments with the draft dot indicator, displays the non-interactive running ring and updated `aria-label` while a turn is running, hides the floating trigger during approvals and restores it afterwards, and auto-expands on session switch, empty state, rising-edge blocking banners, and explicit composer-writing actions.
3. **Mobile browser E2E (`web-shell.composer.mobile.spec.ts`)**:
   - Collapsing on a populated mobile session increases the visible message list height by at least 150px.
   - 320px viewport keeps all 7 editing keys within the row with zero horizontal overflow.
   - While running, the collapsed bar renders only the expand button with its running ring (no Stop button), never overlaps `scrollToBottomButton`, `TodoPanel`, `/btw`, or the last message's content, and expanding (without focusing) lets the user cancel from the in-composer Stop button.
   - Draft text and attachments survive collapse -> scroll -> expand and submit cleanly.
   - Desktop / fine-pointer sessions show neither the collapse button nor the floating trigger.
4. **Build and static gates**: `npm run build`, `npm run typecheck`, `npm run lint`, and targeted vitest + Playwright runs pass.

## Open Questions

None. All interaction choices (auto-expand on session switch, `PanelBottomCloseIcon` / `PanelBottomOpenIcon` icon pairing, expand without auto-opening the soft keyboard) have been confirmed.
