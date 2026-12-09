# Web Shell Collapsed Mobile Composer Voice & Live Voice Controls

[English](web-shell-mobile-collapsed-composer-voice.md) | [简体中文](web-shell-mobile-collapsed-composer-voice.zh-CN.md)

Status: Implemented (2026-12-09; extends [Web Shell Mobile Composer Collapse](web-shell-mobile-composer-collapse.md))

## Problem Statement and Current State

On touch browsers (`(hover: none) and (pointer: coarse)`), collapsing the mobile composer hides `ChatEditor` via `.composerHidden` (`display: none`) and renders only a single 44×44px circular Expand FAB (`data-web-shell-collapsed-composer-expand`) in `.collapsedComposerBar`. That works well for pure reading, but creates three concrete usability and iOS Safari defects for voice dictation (`VoiceButton`) and realtime Live Voice (`LiveVoiceButton`):

1. **Active Live Voice calls lose all visible state and controls when the composer is collapsed.** On phones, the sidebar drawer is closed during chat (`WebShellSidebar` unmounts `liveVoiceSlot` when `!mobileOpen && width <= 760`) and `liveVoicePageSlot` only exists on the Live settings page. When the chat composer collapses to `display: none`, `LiveVoiceButton` disappears with it. Users reading a transcript during an active Live call cannot see whether Qwen is listening, thinking, speaking, or dropping frames, nor mute the microphone without expanding the composer first (3 taps).
2. **Starting Live Voice from the collapsed state requires 3 taps and breaks iOS Safari's synchronous audio gesture chain.** Mobile `ChatEditor` hides the inactive `LiveVoiceButton` inside `AddMenu` (`hideInactiveTrigger={isSimple || (isMobile && Boolean(showAddMenuAction))}`). Reaching Live Voice while collapsed requires Expand → `+` → Live. Worse, `AddMenu` defers `onLiveVoice` via `closeAndRun` until `onCloseAutoFocus`, and `LiveVoiceButton` then calls `browserHost.connect()` inside a post-render `useEffect` — outside the synchronous click gesture required by iOS Safari to construct and `resume()` the 16 kHz capture and 24 kHz playback `AudioContext`s.
3. **Voice dictation cannot be triggered directly from the collapsed state, and iOS long-press hold mode lacks touch-callout/selection guards.** Speaking a quick follow-up while reading requires expanding the ~165–220px composer first. In addition, `VoiceButton.module.css` currently lacks `touch-action: none`, `user-select: none`, `-webkit-user-select: none`, and `-webkit-touch-callout: none`, making hold-to-talk (`HOLD_THRESHOLD_MS = 250ms`) on iOS Safari prone to text-selection/scroll interception that fires `pointercancel` and aborts the capture.

## Goals

- Evolve `.collapsedComposerBar` into an adaptive frosted-glass capsule that stays pixel-identical to the single 44×44px Expand FAB when neither Voice dictation nor Live Voice is available, and surfaces compact 44px touch controls when either or both are available.
- Keep active Live Voice calls continuously visible and controllable while the composer is collapsed: show live state (and dropped-input or unexpected-close status), provide a safe one-tap microphone mute toggle, and open the Live control dialog directly — while keeping destructive Hangup inside the dialog (preserving the non-destructive thumb-zone discipline of `#19425`).
- Preserve synchronous iOS Safari user-gesture activation for both Live Voice (direct collapsed `<DialogTrigger>` plus synchronous gesture pre-connect from `AddMenu`) and Voice dictation (single-instance portal keeping `setPointerCapture` intact across `connecting → recording`).
- Support two ergonomic dictation flows from the collapsed bar: hold/stop-to-review (inserts transcript and auto-expands the composer without programmatically focusing the textarea so the iOS keyboard is not forced/wedged) and hands-free Direct Send (flushes and submits while staying collapsed).
- Maintain zero overlap with `scrollToBottomButton`, `TodoPanel`, `/btw`, and the last message block across 240px–430px phones and tablets, while staying within `scripts/ts-file-size-ratchet.json` ceilings (`App.tsx <= 31414`, `ChatEditor.tsx <= 6100`).

## Scope Boundaries

In scope:

- Touch collapsed composer bar in `App.tsx` (extracted to `packages/web-shell/client/components/composer/CollapsedComposerBar.tsx`) and its CSS contract in `App.module.css`.
- Single-instance portal support for `VoiceButton` (`portalContainer`, `portalVariant="collapsed"`, `onAvailableChange`, `onSend`, `sendDisabled`, `sendLoading`) and iOS touch-gesture hardening in `VoiceButton.tsx` / `VoiceButton.module.css`.
- Collapsed portal variant (`portalVariant="collapsed"`) and synchronous gesture pre-connect handle (`LiveVoiceButtonHandle.prepareOpenFromGesture`) in `LiveVoiceButton.tsx` / `LiveVoiceButton.module.css`, wired into `ChatEditor.tsx` and `AddMenu.tsx`.
- Unit, CSS contract, and Playwright mobile E2E tests (both `mobile-chromium` and `mobile-webkit`).

Out of scope:

- Desktop / fine-pointer browsers (the collapsed bar never renders there).
- `composerVariant="simple"`, split `ChatPane`, or `ManagedSessionsPage`.
- Adding destructive Stop (turn cancel) or Hangup buttons directly onto the collapsed bar.
- Bypassing browser HTTPS/secure-context requirements for `navigator.mediaDevices.getUserMedia`.
- New i18n keys (all labels reuse existing five-locale `composerMobile.*`, `voice.*`, `live.*`, and `editor.send` keys).

## Proposed Solution

### 1. Adaptive Multi-Slot `CollapsedComposerBar`

Extract the collapsed bar JSX from `App.tsx` into `packages/web-shell/client/components/composer/CollapsedComposerBar.tsx` (consuming `App.module.css` so all existing CSS contract assertions in `App.css.test.ts` remain intact):

- **Slot order (left → right):** `[Live slot]` `[Voice slot]` `[Expand button]`. Keeping Expand on the rightmost edge preserves muscle memory at `right: max(16px, env(safe-area-inset-right))`.
- **Single-slot fallback (`!hasExtras`):** When neither Live Voice nor Voice dictation is portaled into the bar, both slot containers are `:empty` (`display: none`) and the bar renders the exact standalone 44×44px circular Expand FAB (no capsule chrome, no behavior change).
- **Multi-slot frosted capsule (`hasExtras === true`):** `.collapsedComposerBarCapsule` wraps the active slots and Expand button in a 48px-tall pill (`1px` border + `1px` vertical breathing inset + `44px` buttons, `bottom: calc(100% + 8px)` so the top edge lands at the exact `56px` `COLLAPSED_COMPOSER_INSET_PX`). Every interactive button keeps a `>= 44px` touch target height and width.
- **No destructive controls:** Neither turn Stop nor Live Hangup is rendered in the collapsed bar.

### 2. Single-Instance Portaling & Lifecycle

Both `LiveVoiceButton` and `VoiceButton` remain mounted inside `ChatEditor` as single instances so collapsing or expanding never tears down active sockets, `AudioContext`s, or status probes:

- **Live Voice portal priority:** `liveVoicePortalContainer = liveVoiceSlot ?? liveVoicePageSlot ?? (effectiveComposerCollapsed ? collapsedLiveSlot : null)`. When the collapsed slot is active, `liveVoicePortalVariant` is `'collapsed'` (otherwise `'sidebar'`).
- **Voice dictation portal:** `voicePortalContainer = effectiveComposerCollapsed ? collapsedVoiceSlot : null`.
- **State propagation:** `VoiceButton` reports availability via `onAvailableChange(voiceEnabled)` and `LiveVoiceButton` reports active call status via `onActiveChange(statusActive)` (alongside existing `onSupportedChange`). `ChatEditor` forwards a compact `{ voiceAvailable, voiceActive, liveAvailable, liveActive }` summary to `App.tsx` only when values change, avoiding typing hot-path renders.

### 3. Live Voice Collapsed Controls & Synchronous iOS Gesture Activation

- **Idle / disconnected (`!active`):** Renders a 44×44px `<DialogTrigger asChild>` icon button (`data-web-shell-collapsed-live-trigger`). Clicking invokes `changeOpen(true)` synchronously inside the tap gesture, calling `browserHost.connect()` before any async boundary so both `AudioContext`s initialize unlocked on iOS Safari. If `browserHost.closeReason` is present (e.g., after iOS background/lock-screen disconnect), a compact indicator dot (`data-web-shell-collapsed-live-closed-dot`) and descriptive label signal reconnectability. While voice dictation is actively recording/transcribing (`voiceActive`), an _inactive_ Live trigger hides to preserve horizontal room on compact screens.
- **Active call (`active`):** Renders a non-destructive pair:
  1. **Status / Manage trigger** (`<DialogTrigger asChild>`, `data-web-shell-collapsed-live-trigger`, `data-active="true"`, `data-state={status.state}`, `data-dropping={inputDropping}`): displays the animated state orb (highlighting dropped audio frames via a lightweight 250 ms poll while the dialog is closed) alongside `<LiveIcon />`, opening the Live dialog for Hangup, speaker mute, and screen share.
  2. **Quick mic mute toggle** (`data-web-shell-collapsed-live-mute`, `aria-pressed={status.inputMuted === true}`): one-tap, reversible `setMute({ inputMuted: !status.inputMuted })`.
     While a Live call is active (`liveActive`), the idle voice dictation trigger hides symmetrically (`.collapsedComposerBarLiveActive [data-web-shell-collapsed-voice-trigger]`) so the capsule never displays two competing microphone icons or invites simultaneous mic contention on iOS Safari.
- **Expanded mobile `AddMenu` fix:** `LiveVoiceButton` exposes `forwardRef<LiveVoiceButtonHandle>` with `prepareOpenFromGesture()`. In `AddMenu.tsx`, tapping the Live row calls `mobileActions.onPrepareLiveVoice?.()` synchronously inside `onClick` (connecting `browserHost` / `AudioContext` inside the gesture) before `closeAndRun(mobileActions.onLiveVoice!)` closes the drawer and opens the dialog cleanly after `onCloseAutoFocus`.

### 4. Voice Dictation Collapsed Controls & iOS Touch Hardening

- **iOS long-press protection (expanded + collapsed):** Apply `touch-action: none`, `user-select: none`, `-webkit-user-select: none`, and `-webkit-touch-callout: none` to `.iconBtn` and `.pill` in `VoiceButton.module.css`, and prevent `contextmenu` during `hold` mode so iOS Safari does not hijack a hold gesture into text selection or `pointercancel`.
- **Same-element reconciliation for `setPointerCapture`:** Keep the primary `{control}` `<button>` at child index 0 inside `.root` across `idle → connecting → recording` so the captured DOM element is never remounted mid-hold.
- **In-place collapsed recording pill & multi-line live preview:** Uses a compact 8-bar waveform (hiding bars below `300px` viewport width). Streaming `interimText` renders inside a full-width multi-line scrollable card (`14px`, `white-space: normal`, `max-height: min(160px, 28vh)`, auto-scrolled to the newest spoken words) anchored via `.collapsedRoot { position: static }` to `.collapsedComposerBar` (`right: 0`, width capped by `min(360px, calc(100vw - max(32px, env(safe-area-inset-left) + env(safe-area-inset-right))))`) so it stays symmetric and overflow-free in both LTR and RTL without magic offsets.
- **No-blind-send Direct Send + post-recording collapsed review card:**
  - Direct Send (`data-web-shell-collapsed-voice-send`) appears beside the recording pill only once visible `interimText` is present (so non-streaming/batch ASR models never permit blind submission before words are visible); tapping it invokes `core.submitText()` → `voiceButtonRef.flush()` and stays collapsed.
  - On normal stop / hold release, `onFinal(text)` opens an in-place collapsed review card (`data-web-shell-collapsed-voice-review`) above the capsule displaying the complete multi-line transcript with three explicit `>= 44×44px` actions: **Discard** (clears without touching the draft), **Edit** (inserts without `focus()` and expands the composer for editing), and **Send** (inserts without `focus()` and submits directly while staying collapsed). Manually expanding in the same session hands the pending transcript off to the composer without losing text; switching sessions, switching workspaces, or disabling voice clears pending state and drops late finals from superseded sessions.

### 5. Narrow-Viewport Clearance (`<= 560px`, 320px, 240px)

- When `!collapsedComposerHasExtras`, `scrollToBottomLayerCollapsed` and `.btwPanel` behave identically to today (side-by-side above 280px, stacked at `<= 280px`).
- When `collapsedComposerHasExtras` is `true`, apply `.scrollToBottomLayerCollapsedStacked` and `.btwPanelCollapsedStacked` so at `max-width: 560px` (covering all portrait phones: 240px, 320px, 390px, 412px, 430px) `scrollToBottomButton` stacks cleanly above the 56px capsule inset and `/btw` adds `--web-shell-collapsed-scroll-clearance` (`42px`), guaranteeing zero overlap at every viewport width while keeping tablets (`> 560px`) side-by-side.

## Key Design Decisions and Rationale

| Decision                                  | Chosen Approach                                                                                        | Alternatives Considered & Rejected                                                                                                                                                    |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reuse vs. duplicate voice/live instances  | Single-instance React portals from `ChatEditor` into `CollapsedComposerBar` slots                      | Mounting second instances in `App.tsx` would duplicate daemon polling, split WebSocket/AudioContext ownership, and break ongoing calls on expand/collapse.                            |
| Destructive controls in collapsed capsule | Keep Live Hangup inside dialog and omit turn Stop; expose only safe mic mute toggle                    | Putting Hangup or Stop in the thumb zone invites accidental call drops or turn aborts on touch screens (`#19425`).                                                                    |
| Post-dictation focus when auto-expanding  | Insert text and expand without `focus()`                                                               | Calling `textarea.focus()` inside an async WebSocket callback wedges `document.activeElement` on iOS Safari without opening the keyboard, or forces the keyboard over the transcript. |
| Narrow-screen scroll-to-bottom avoidance  | Stack `scrollToBottomButton` above the multi-slot capsule at `<= 560px`, keeping solo Expand unchanged | Leaving 3-button or recording capsules side-by-side with centered `scrollToBottomButton` collides on 320px–390px phones.                                                              |
| File-size ratchet compliance              | Extract `CollapsedComposerBar.tsx` and keep CSS in `App.module.css`                                    | Growing `App.tsx` (7 lines below its 31,414-line ceiling) or `ChatEditor.tsx` (24 lines below 6,100) would trip CI's TS file-size ratchet.                                            |

## Constraints and Risks

- **HTTPS / Secure Context on real iOS devices:** `navigator.mediaDevices.getUserMedia` requires a secure context (`https://` or `localhost`). Plain LAN HTTP origins cannot open the microphone on iOS Safari regardless of UI placement.
- **iOS backgrounding:** Locking the phone or switching apps suspends WebKit audio and can trigger `pagehide` disconnection in `useLiveBrowserHost`. The closed-reason dot + single-tap reconnect mitigate recovery friction without pretending background calls stay alive.
- **WebKit Playwright testing on this Linux host:** Native host WebKit lacks system codecs; `mobile-webkit` Playwright checks and screenshots must run inside the `node:22-bookworm` container alongside host `mobile-chromium`.

## Validation Plan and Acceptance Criteria

1. **Unit & contract tests (`vitest`):**
   - `VoiceButton.test.tsx`: collapsed portal rendering, `onAvailableChange`, compact 8-bar pill + Direct Send button, `hold` pointer-capture preservation across `connecting → recording`, `contextmenu` suppression in `hold` mode, and `VoiceButton.module.css` iOS touch-guard declarations (`touch-action: none`, `-webkit-user-select: none`, `-webkit-touch-callout: none`).
   - `LiveVoiceButton.test.tsx`: `portalVariant="collapsed"` idle trigger (synchronous `browserHost.connect()` inside click), closed-reason indicator dot, active status trigger + quick mic mute toggle (no Hangup button in collapsed slot), `inputDropping` propagation while dialog is closed, and `prepareOpenFromGesture()` synchronous pre-connect.
   - `AddMenu.test.tsx` & `ChatEditor.test.tsx`: synchronous `onPrepareLiveVoice` before drawer close, `onCollapsedVoiceStateChange`, non-focusing `insertVoiceText` + `onVoiceTranscriptInserted` auto-expand on collapsed stop, and stay-collapsed Direct Send via `flush()`.
   - `AppPresentation.test.tsx` & `App.css.test.ts`: single-slot pixel parity when voice/live unavailable, multi-slot capsule + stacked scroll-to-bottom / `/btw` classes when enabled, portal precedence (`liveVoiceSlot` > `liveVoicePageSlot` > `collapsedLiveSlot`), and preserved `#19425` running-ring / no-stop CSS contract.
2. **Mobile Browser E2E (`web-shell.composer.mobile.spec.ts` on `mobile-chromium` + `mobile-webkit`):**
   - Collapsed capsule with Voice + Live enabled at 390px, 320px, and 240px: zero horizontal overflow, `>= 44px` hit targets, zero overlap with `scrollToBottomButton`, `TodoPanel`, `/btw`, and last transcript block.
   - Collapsed Voice hold/tap capture: recording pill + Direct Send works in place while staying collapsed; stop-to-review inserts draft and auto-expands without focusing textarea.
   - Collapsed Live call: active status orb + quick mute toggle stay visible and functional while collapsed; tapping status opens Live dialog; idle tap starts synchronous browser-host connection.
   - Capture both Chromium and WebKit screenshots for PR evidence.
3. **Static & build gates:** `node scripts/ts-file-size-ratchet.mjs`, `npm run build`, `npm run typecheck`, `npm run lint`, and targeted vitest + Playwright runs all pass.

## Open Questions

None.
