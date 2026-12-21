# Mobile iOS Keyboard Viewport Clearance and Control Deduplication

[English](mobile-ios-keyboard-layout.md) | [简体中文](mobile-ios-keyboard-layout.zh-CN.md)

Status: Implemented and verified. Baseline: `origin/main` `04c661548333` (2026-12-14).

## Problem

On iPhone browsers (iOS Safari, iOS Chrome/Edge, and Home Screen PWAs — all backed by WebKit), focusing the touch composer `<textarea>` triggers three stacked vertical-space and ergonomics issues above the software keyboard:

1. **Unremovable system Form Input Accessory Bar duplicates Web Shell's dismiss button**: WebKit/UIKit attaches a native Form Input Accessory Bar (`∧ ∨ ✓` on iOS 26 Liquid Glass; `‹ › Done` on iOS 18 and earlier) above the keyboard for every editable web element. Web pages cannot hide or suppress `inputAccessoryView`. In a single-composer chat view, `∧ ∨` are permanently disabled while `✓` duplicates Web Shell's own `Hide keyboard` (`<KeyboardIcon />`) button rendered in the composer's editing row and expanded-editor header.
2. **Double-counted `env(safe-area-inset-bottom)` black gap**: `.app` unconditionally applies `padding-bottom: env(safe-area-inset-bottom)` (~`34px` on Face ID iPhones in portrait), shifting `.chatPane` upward by `34px` from `.app`'s border box. Meanwhile, `App.tsx` computes `--web-shell-visual-viewport-inset-bottom` from `root.getBoundingClientRect().bottom` (which includes that `34px` padding) and `App.module.css` applies the full inset again to `.chatPane` and `.chatViewWrap`. When the keyboard covers the home indicator, the `34px` bottom safe area is subtracted twice, leaving an empty black band directly above the iOS accessory bar.
3. **Under-composer usage stats consume another line while typing**: `ComposerUsageStats` (`[data-web-shell-composer-usage]`, ~`26px` including margins) remains visible beneath the composer while the software keyboard already compresses the transcript to a few visible lines.

## Goals

- Eliminate the double-counted bottom safe-area gap inside `.chatPane` and `.chatViewWrap` (both active sessions and the compact empty welcome state) without disturbing viewport-fixed overlays (`Dialog`, `AlertDialog`, `Drawer`, sheets, popovers, fullscreen tables) or home-indicator protection when the keyboard is closed.
- Reclaim the ~`26px` under-composer usage-stats row while a software keyboard occludes a compact mobile viewport, and restore it immediately when the keyboard dismisses without unmounting or re-fetching `/stats`.
- Deduplicate the redundant `Hide keyboard` button on iOS / iPadOS WebKit browsers (both inline and inside the expanded editor dialog) while preserving `Hide input` (`data-web-shell-mobile-collapse-composer`) when blurred, preserving equal key widths in narrow `<= 313px` containers, and keeping Android / non-iOS `Hide keyboard` behavior unchanged.

## Non-Goals

- Hiding iOS Safari's native Form Input Accessory Bar (`∧ ∨ ✓`) from web content — iOS WebKit exposes no web API to suppress `inputAccessoryView`; only a native `WKWebView` wrapper can override it.
- Changing desktop/fine-pointer composer layouts, Android Chrome `Hide keyboard` behavior, or viewport-fixed modal/sheet geometry.

## Design

### 1. Split content-box inset from full visual-viewport inset

- `packages/web-shell/client/utils/visualViewportInset.ts` adds `visualViewportContentBottomInset(inset, paddingBottom)`:
  - Computes `Math.max(0, inset - reserved)`, where `reserved` is `paddingBottom` when finite and positive, otherwise `0`.
- `packages/web-shell/client/hooks/useVisualViewportInset.ts` (called from `App.tsx` and `ManagedAgentWebShell.tsx`) keeps `--web-shell-visual-viewport-inset-bottom` equal to the full border-box occlusion `inset` (preserving exact positioning for every `position: fixed` / portal-hosted overlay that reads it), and additionally writes `--web-shell-chat-viewport-inset-bottom` equal to `contentInset = visualViewportContentBottomInset(inset, Number.parseFloat(getComputedStyle(root).paddingBottom))`.
- `data-visual-viewport-occluded` toggles on `contentInset > 0` instead of `inset > 0`:
  - When `paddingBottom === 0` (Android, non-notched phones, desktop), `contentInset === inset`, so behavior is identical.
  - When `paddingBottom === 34` (notched iPhone), minor visual-viewport shifts `<= 34px` (browser toolbar animation with no keyboard) stay inside the already-reserved bottom safe area and do not prematurely flip `data-visual-viewport-occluded`, shift the centered welcome view, or flicker the usage bar.
  - When the software keyboard opens (`inset > 34`), total clearance from `root.bottom` is `paddingBottom + (inset - paddingBottom) = inset`, placing the composer flush above the keyboard / accessory bar.
  - Reading live `getComputedStyle(root).paddingBottom` automatically adapts to portrait/landscape orientation changes (`34px` ↔ `21px`) and embedded hosts that override `.app`'s bottom padding.
- `packages/web-shell/client/App.module.css` updates `.app[data-compact-sidebar] .chatPane, .app[data-visual-viewport-occluded] .chatPane` (`padding-bottom`) and `.app:not(.appChatEmpty)[data-compact-sidebar] .chatViewWrap` (`bottom`) to consume `var(--web-shell-chat-viewport-inset-bottom, var(--web-shell-visual-viewport-inset-bottom, 0px))`, preserving fallback compatibility if an external caller sets only `--web-shell-visual-viewport-inset-bottom`.

### 2. CSS-hide `ComposerUsageStats` while keyboard-occluded

- `packages/web-shell/client/App.module.css` adds:
  ```css
  .app[data-compact-sidebar][data-visual-viewport-occluded]
    [data-web-shell-composer-usage] {
    display: none;
  }
  ```
- Applies to any compact shell root carrying `.app[data-compact-sidebar]`: the shell `App.tsx` renders (including `ManagedSessionsPage.tsx`), and the standalone `ManagedAgentWebShell`, which also imports `App.module.css`'s `.app` class and sets `data-compact-sidebar` below `COMPACT_SHELL_BREAKPOINT` (`760px`); `ManagedSessionsPage.tsx` renders `ComposerUsageStats`, so the usage bar hides there too while keyboard-occluded. `data-compact-sidebar` is produced by `App.tsx` and `ManagedAgentWebShell.tsx`; the two inset variables and `data-visual-viewport-occluded` are written by the shared `useVisualViewportInset` hook (used by both).
- Hiding in CSS rather than unmounting keeps the fetched stats snapshot alive so dismissing the keyboard restores the bar on the next frame with zero extra `/stats` requests.

### 3. Omit redundant `Hide keyboard` on iOS / iPadOS WebKit browsers

- `packages/web-shell/client/utils/iosBrowser.ts` exports the pure `isIosBrowser(nav?)` (re-exported from `hooks/useIsTouchComposer.ts`) plus `isIosMobileDevice(use)`, which maps a Playwright project's device emulation through the same predicate so e2e specs branch on the same decision the app makes:
  - Returns `true` when `userAgent` contains `iPhone`, `iPad`, or `iPod` (excluding `Android`), or when desktop-mode iPadOS reports `maxTouchPoints > 1` with a `Macintosh` user agent or `MacIntel` platform.
  - Returns `false` on Android, desktop macOS (`maxTouchPoints <= 1`), Linux/Windows desktop, and missing `navigator`.
  - Works on both real iOS devices and Playwright's Linux `mobile-webkit` (`iPhone 13` profile, where `maxTouchPoints` is `0` but `userAgent` includes `iPhone`).
- `packages/web-shell/client/components/ChatEditor.tsx`:
  - In `.mobileEditingTail`: keeps `mobile-collapse-composer` (`Hide input`) when `!mobileFocused && onCollapseComposer`; otherwise omits `mobile-hide-keyboard` (including its hidden placeholder on welcome/empty sessions) when `isIosBrowser()` is `true`.
  - In `.mobileExpandedHeader`: omits the `<KeyboardIcon />` button when `isIosBrowser()` is `true`, keeping `Done` and the iOS native accessory bar.
- `packages/web-shell/client/hooks/useComposerCore.ts`: `handleMobileBlur` now also closes the `@`-mention menu. The removed inline button used to call `closeAtMenu()` itself, and the native accessory bar fires no in-page pointer event, so `ChatEditor`'s window-level outside-pointer guard never sees that dismissal. The close is skipped when focus moved into the panel itself (`relatedTarget` inside `[data-web-shell-mobile-at-mention-panel]`) or while the composer's 400 ms panel-pointer window (`keepAtMenu`) is active — iOS fires `focusout` with `relatedTarget: null` between `touchend` and the row's synthetic click, so a bare close on that blur would swallow the tap. The same pointer window already guarded the slash panel; it is now shared by both panels.
- `packages/web-shell/client/components/ChatEditor.module.css`:
  - Inside `@container (max-width: 313px)`, adds `.editorShell[data-web-shell-mobile-composer] .mobileEditingTail:has(> :only-child) { flex: 1 1 0; }` so a single-button tail (`Expand editor` alone when `Hide keyboard` is omitted on iOS) shares equal `1/7` width with the 6 editing keys instead of stretching to `2/7` under the 2-button `flex: 2 1 0` rule.

## Constraints and Risks

- `ChatEditor.tsx` is above `scripts/ts-file-size-ratchet.mjs`'s 5,000-line hard limit (`HARD_LIMIT_LINES = 5000`), so this diff-scoped guard allows it at most +30 net lines per PR (`HARD_MAX_NET_GROWTH = 30`). The iOS detection helper lives in a separate module to keep that budget flat.
- Real iOS physical devices were not directly instrumented in this Linux environment; layout and iOS browser behavior are verified in both Chromium and Debian 12 containerized WebKit (`devices['iPhone 13']`, WebKit 26.5) with explicit `padding-bottom: 34px` safe-area and `visualViewport` keyboard simulation. Linux WebKit differs from physical iOS Safari in `maxTouchPoints === 0`, `-webkit-touch-callout` support, and native UIKit keyboard rendering; none of those affect `isIosBrowser()` (which matches the `iPhone` UA token), `visualViewportContentBottomInset`, or the CSS layout rules verified here.

## Verification and Acceptance Criteria

- Unit & CSS contract suites:
  - `visualViewportInset.test.ts`: safe-area subtraction, sub-safe-area clamping to `0`, and zero/negative/`NaN` padding handling.
  - `useIsTouchComposer.test.tsx`: `isIosBrowser` coverage across iPhone Safari/Chrome, Playwright WebKit iPhone, iPad/iPod, desktop-UA iPadOS, Android (including `Android ... iPhone` guard), desktop macOS (`maxTouchPoints` 0 and 1), and `undefined`; also pins that `isIosMobileDevice` agrees with `isIosBrowser` for the iPhone, desktop-UA iPadOS, `Android ... iPhone`, Pixel 7, and touchless desktop shapes.
  - `ChatEditor.ios-keyboard.test.tsx`: inline and expanded `Hide keyboard` omitted on iPhone and desktop-UA iPadOS, `Hide input` preserved when blurred, Android inline/expanded `Hide keyboard` kept functional, and the mention panel survives the iOS tap ordering (`touchstart`/`touchend` → `focusout(null)` keeps `keepAtMenu: true`) while a bare accessory-bar blur closes it and the 400 ms window expires.
  - `useComposerCore.mobile.dom.test.tsx`: pins the real hook's `handleMobileBlur` honoring `keepAtMenu` (panel stays) versus an ordinary blur (panel closes).
  - `App.css.test.ts`: `--web-shell-chat-viewport-inset-bottom` fallback chain on `.chatPane` and `.chatViewWrap`, `display: none` on `[data-web-shell-composer-usage]` under occlusion, and `:has(> :only-child) { flex: 1 1 0; }` in `@container (max-width: 313px)`.
- Dual-engine mobile Playwright E2E (`mobile-chromium` Pixel 7 and `mobile-webkit` iPhone 13):
  - `web-shell.ios-keyboard-layout.mobile.spec.ts` (`@smoke`): verifies 34 px safe-area deduplication (`356px` full vs `322px` chat inset), sub-safe-area non-occlusion (`12px` → `0px`), composer resting within `<= 16px` of keyboard top (reclaiming `60px`: `74px → 14px`), usage bar hidden during occlusion and restored on dismiss with zero extra `/stats` fetch, welcome composer flush clearance, narrow `240px`/`310px` equal-width single-child tail on WebKit, and iOS vs Android `Hide keyboard` parity.
  - `web-shell.ios-keyboard-layout.mobile.spec.ts` also pins mention-panel dismissal: blurring the composer unmounts `[data-web-shell-mobile-at-mention-panel]`, while tapping a category row keeps the panel mounted and focuses its search field. Removing the `closeAtMenu()` call, or dropping its panel-focus guard, each turn that test red on WebKit.
  - Existing mobile suites (`web-shell.composer.mobile.spec.ts`, `web-shell.followup.mobile.spec.ts`, `web-shell.welcome.mobile.spec.ts`, `web-shell.slash-menu-height.mobile.spec.ts`) updated for the intentional iOS 7-key focused row while keeping all 8-key Android assertions intact. The slash-menu cover test carries `@smoke` so its iOS branch actually executes under the `mobile-webkit` project, which filters on that tag.
