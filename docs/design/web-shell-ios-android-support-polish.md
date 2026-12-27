# Web Shell iOS / Android Browser Support Polish

[English](web-shell-ios-android-support-polish.md) | [简体中文](web-shell-ios-android-support-polish.zh-CN.md)

Status: proposed. Baseline: `main` at `97227afc4bb` (2026-11-30).

## Problem

The Web Shell already carries a broad mobile adaptation layer: `viewport-fit=cover`
with safe-area padding, `interactive-widget=resizes-content` for Chrome on Android,
pinned overscroll, `touch-action: manipulation`, the iOS focus-zoom font floor
(including portaled inputs, #17938), dynamic viewport units with `vh` fallbacks, a
PWA manifest plus service worker, and the mobile textarea composer. PR #17883 added
a `visualViewport`-derived bottom inset (`--web-shell-visual-viewport-inset-bottom`)
that keeps the in-flow mobile composer and the welcome composer above the software
keyboard on iOS, where the keyboard overlays the layout viewport instead of
resizing it.

Two gaps remain against that baseline:

1. **Portaled dialogs ignore the keyboard inset.** The inset is consumed only by
   the chat pane and the composer wrap inside the app root. Dialogs portal outside
   the app root and stay centered on the full layout viewport:
   - `components/ui/dialog.tsx` `DialogContent` uses `fixed top-1/2 -translate-y-1/2`.
   - `components/ui/alert-dialog.tsx` `AlertDialogContent` uses the same centering
     and `max-h-[calc(100vh-2rem)]`.
   - `components/dialogs/DialogShell.module.css` `.viewportPanel` caps height at
     `min(80dvh, calc(100dvh - 48px))` (fullscreen: `calc(100dvh - 32px)`).
   - `components/ChatEditor.module.css` `.mobileExpandedEditor` is `height: 85dvh`.

   On iOS Safari the software keyboard covers roughly the bottom 40% of the screen
   without shrinking the layout viewport, so the bottom half of these surfaces —
   including the lower part of the expanded editor textarea, the primary long-form
   mobile input surface — sits behind the keyboard. `dvh` tracks browser chrome,
   not the keyboard, so it does not help here.

2. **iOS Add-to-Home-Screen metadata is missing.** `index.html` ships the manifest
   but no `apple-touch-icon` link and no `apple-mobile-web-app-*` metas. Outside the
   EU-only iOS 17.4+ manifest install path, iOS reads the apple-\* tags for
   Add-to-Home-Screen: without an icon link the home-screen icon is a page
   screenshot, and without the capable meta the installed app launches as a browser
   tab rather than a standalone window. Android installability is already complete
   through the manifest and service worker.

## Goals

- Keep every dialog surface (expanded editor, DialogShell panels, confirmations)
  fully visible and interactive above the software keyboard whenever the existing
  inset reports occlusion, with zero geometry change when it does not.
- Make iOS Add-to-Home-Screen produce a standalone, correctly branded window with
  the Qwen icon and a theme-consistent status bar.

## Out of Scope

- The inset computation itself: `visualViewportBottomInset`, its pinch-zoom guard,
  the compact-shell gate, and the app-root wiring from #17883 stay untouched.
- iOS launch splash screens (`apple-touch-startup-image`), Web Push, offline
  sessions, and any manifest change.
- White-label wiring of the home-screen icon (the manifest icons are static today;
  the apple-touch-icon follows the same convention).
- Non-compact embedded hosts: the inset is only computed for compact shells, and
  dialogs there keep their current behavior, consistent with the composer.
- Bottom drawers (vaul): they manage their own drag/snap transforms, so keyboard
  clearance there is a separate change. The command-search input inside the add
  menu drawer keeps its current behavior on iOS.

## Design

### Keyboard-aware dialogs (CSS only)

The app root already syncs every computed `--*` custom property to the portal root
(and the shadow host) through a MutationObserver + `requestAnimationFrame` loop in
`App.tsx`, so `--web-shell-visual-viewport-inset-bottom` is already readable by
portaled dialog content. No JavaScript change is needed; four CSS sites consume it
with a `0px` fallback:

| Site                                            | Change                                                                                                                                                        |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ui/dialog.tsx` `DialogContent`                 | `top-1/2` → `top-[calc(50%_-_var(--web-shell-visual-viewport-inset-bottom,0px)/2)]`: center within the visible region above the keyboard.                     |
| `ui/alert-dialog.tsx` `AlertDialogContent`      | Same centering shift; `max-h` additionally subtracts the inset.                                                                                               |
| `DialogShell.module.css` `.viewportPanel`       | Subtract the inset from the `max-height` caps and the fullscreen `height`/`max-height`, in both the `vh` fallback and the `@supports (height: 100dvh)` block. |
| `ChatEditor.module.css` `.mobileExpandedEditor` | `height: 85dvh` → `height: min(85dvh, calc(100dvh - var(--web-shell-visual-viewport-inset-bottom, 0px) - 16px))`.                                             |

When the inset is `0` (desktop, keyboard closed, Android `resizes-content`, pinch
zoom) every expression degenerates to exactly the current geometry: `calc(50% -
0px/2)` = `50%`, `min(85dvh, 100dvh - 16px)` = `85dvh`.

#### Height-cap closure (review R1-1)

Centering alone regresses any dialog taller than the visible band: the box is
centered in `[0, 100dvh - inset]`, so a taller box puts its header above the top
of the screen. Three-arm real-browser evidence (839px viewport, keyboard top
437.5px, 90vh content): pre-PR geometry y=41.95 with the bottom occluded;
centering without an inset-aware cap y=-158.8 (header lost); with the cap y=8,
bottom 429.5, fully above the keyboard. The closure:

- `DialogContent` itself gains
  `max-h-[calc(100dvh_-_var(--web-shell-visual-viewport-inset-bottom,0px)_-_16px)]`
  and `overflow-y-auto`, so consumers without their own cap fit the band and
  scroll instead of overflowing.
- Ten consumers override `max-h` via `className` (twMerge keeps the consumer's
  cap); each subtracts the inset: ExtensionsManagerPage, AgentCreatePage,
  SkillInstallDialog, ManagedPermissionRulesDialog, ManagedExtensionsManagerPage,
  ManagedSessionWorktrees, ManagedSurfaceDecisionsDialog,
  ManagedArtifactLibraryPage, ManagedToolResultPanel, ManagedSideQueryPanel.
- Tailwind v4 utilities are layered; CSS-module rules are unlayered and win over
  the primitive's layered cap. Module caps on dialog content must therefore be
  inset-aware themselves: DialogShell and the expanded editor already are;
  `LiveVoiceButton.module.css` `.dialog` gains the inset term. Consumers using
  utility `h-[…]` (ManagedTerminalPanel, ManagedTaskPanel, ManagedChildSessionView,
  ManagedDiagnosticsPanel) are constrained by the primitive's `max-height`, which
  beats `height` regardless of layer order.
- A closure pin (`dialog-keyboard-centering.test.ts`) asserts every override site
  carries the inset term and the old literal is gone, so reverting any single
  site turns the suite red.

The expanded-editor e2e also measures the focused state directly: with the
keyboard up and the expanded textarea holding focus, both the dialog box and the
textarea box must clear the keyboard top (measured: dialog y=8 bottom=429.5,
textarea bottom=417.5, keyboard top 437.5).

### iOS Add-to-Home-Screen metadata

Add to `index.html`, next to the manifest link:

- `<link rel="apple-touch-icon" href="/assets/icon-192.png" />` — reuses the
  committed, pre-auth-served PNG; iOS scales it to the home-screen size. No new
  binary asset.
- `<meta name="apple-mobile-web-app-capable" content="yes" />` and
  `<meta name="mobile-web-app-capable" content="yes" />` — standalone launch on iOS
  and legacy Android home-screen installs.
- `<meta name="apple-mobile-web-app-status-bar-style" content="black" />` —
  opaque black bar with white text, readable in both themes. `black-translucent`
  was rejected: iOS forces white status-bar text in that mode even on the light
  theme, where it would be unreadable. With `black`, content sits below the bar
  and `env(safe-area-inset-top)` evaluates to 0 in standalone mode, so the app's
  existing safe-area padding adds nothing extra.
- `<meta name="apple-mobile-web-app-title" content="Qwen Code" />` — home-screen
  label, matching the manifest `short_name`.

## Design Decisions

- **Reuse the existing inset and portal sync** instead of a second document-level
  hook: one source of truth, and the pinch-zoom guard plus compact gate apply to
  dialogs automatically.
- **Shift the centering reference, not the anchor**: dialogs keep their centered
  look; bottom-anchoring would change the desktop appearance and fight the
  open/close zoom animation.
- **`min()` height cap** preserves the 85dvh expanded-editor appearance whenever
  the keyboard is absent.
- **Reuse icon-192.png** rather than generating a 180×180 asset: Apple's 180px
  recommendation is not a requirement, and a new binary would need its own
  provenance and publish-gate coverage.
- **Static apple-touch-icon** mirrors the static manifest icons; white-label
  branding of install metadata is a separate concern.
- **`black` over `black-translucent`**: readability in both themes wins over the
  edge-to-edge look; the black bar approximates the default dark theme's
  `#0d0d0d` background. On the light theme it is a visible black strip — a
  disclosed cosmetic trade-off, not a readability defect.

## Files Affected

- `packages/web-shell/client/components/ui/dialog.tsx`
- `packages/web-shell/client/components/ui/alert-dialog.tsx`
- `packages/web-shell/client/components/ui/dialog-keyboard-centering.test.ts`
- `packages/web-shell/client/components/dialogs/DialogShell.module.css`
- `packages/web-shell/client/components/dialogs/DialogShell.test.tsx`
- `packages/web-shell/client/components/ChatEditor.module.css`
- `packages/web-shell/client/components/ChatEditor.css.test.ts`
- `packages/web-shell/client/index.html`
- `packages/web-shell/client/index-html.test.ts`
- `packages/web-shell/client/e2e/web-shell.composer.mobile.spec.ts`
- `packages/web-shell/client/live/LiveVoiceButton.module.css`
- `packages/web-shell/client/components/extensions/ExtensionsManagerPage.tsx`
- `packages/web-shell/client/components/agents/AgentCreatePage.tsx`
- `packages/web-shell/client/components/skills/SkillInstallDialog.tsx`
- `packages/web-shell/client/components/managed/ManagedPermissionRulesDialog.tsx`
- `packages/web-shell/client/components/managed/ManagedExtensionsManagerPage.tsx`
- `packages/web-shell/client/components/managed/ManagedSessionWorktrees.tsx`
- `packages/web-shell/client/components/managed/ManagedSurfaceDecisionsDialog.tsx`
- `packages/web-shell/client/components/managed/ManagedArtifactLibraryPage.tsx`
- `packages/web-shell/client/components/managed/ManagedToolResultPanel.tsx`
- `packages/web-shell/client/components/managed/ManagedSideQueryPanel.tsx`

## Constraints and Risks

- WebKit does not run on the development host; the `mobile-webkit` CI shard and
  maintainer device runs provide the Safari evidence. Local real-browser evidence
  uses `mobile-chromium` with the established mocked-`visualViewport` keyboard
  harness from #17883.
- The portal variable sync is rAF-debounced: a dialog can lag the composer by at
  most one frame while the keyboard animates.
- The inset is measured against the app root rect. In the standalone mobile shell
  that equals the layout viewport bottom; in compact embedded hosts it is the same
  approximation the composer fix already uses.
- Physical-device confirmation of the iOS standalone launch and icon is separate
  device evidence; an automated fixed viewport does not prove installability.

## Validation Plan

- Unit: updated DialogShell source pins (both fullscreen pairs and normal caps
  include the inset term); a PostCSS pin for `.mobileExpandedEditor` in
  `ChatEditor.css.test.ts`; a `dialog-keyboard-centering.test.ts` guard keeping
  both primitives on the identical inset-aware centering expression, the
  primitive's own cap, and every `max-h` override site (ten consumers plus the
  LiveVoiceButton module cap) inset-aware; an `index-html.test.ts` document
  contract for the apple metas and the apple-touch-icon target (file committed,
  title equal to manifest `short_name`).
- E2E (`mobile-chromium`; the PR CI smoke shards run `--grep @smoke` across all
  projects, including `mobile-webkit`): with the test software keyboard open, the
  expanded editor dialog's bottom edge stays at or above the keyboard top, its
  textarea center passes an `elementFromPoint` hit test, the focused-state boxes
  of both dialog and textarea clear the keyboard top, and closing the keyboard
  re-centers the dialog. A baseline dry-run must show the dialog occluded before
  the fix.
- Tall-dialog A/B (disposable probe, real App + portal sync): pre-PR geometry,
  centering without the inset cap (header lost above the screen top), and the
  capped head geometry, measured on one harness.
- `npm run build && npm run typecheck`, targeted vitest suites, lint and format.

## Acceptance Criteria

- With the simulated keyboard open on a mobile project, the expanded editor dialog
  is fully above the keyboard band and its textarea is tappable, including while
  the textarea itself holds focus; with the keyboard closed it re-centers on the
  full viewport.
- A dialog taller than the visible band keeps its header on screen (primitive cap
  plus inset-aware consumer caps); no consumer cap reverts silently.
- With inset `0`, dialog geometry is unchanged from the baseline (no desktop
  regression).
- `index.html` ships the apple-touch-icon link and the four metas; the icon route
  is served without a bearer token.
- Targeted unit suites and the mobile e2e group pass; build and typecheck are green.

## Open Questions

- Physical iOS device confirmation of the standalone launch, icon, and status bar
  (device arm; not provable by automation).
- Whether white-label deployments should later brand the apple-touch-icon alongside
  the manifest icons (out of scope here).
