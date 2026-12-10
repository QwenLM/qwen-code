# Web Shell Settings Mobile UX, URL Deep-Link Sync, and Structural Cleanup

[English](web-shell-settings-mobile-and-structure.md) | [简体中文](web-shell-settings-mobile-and-structure.zh-CN.md)

Status: Implemented (2026-12-10)

## Problem Statement

The Web Shell Settings panel currently has three usability and structural gaps, most noticeable on mobile and narrow viewports:

1. **Mobile / narrow-screen friction**:
   - The horizontal category `<nav>` under `max-md` does not scroll the active category into view when opened via deep link (such as `initialCategory="Daemon"`) or after asynchronous descriptor loading shifts later categories offscreen, and provides no visual edge cue that more categories exist horizontally. Category buttons also use desktop `size="sm"` height (`28px`), below comfortable 44px touch targets.
   - The top scope bar (`Workspace` / `User` tabs + multi-workspace selector `w-48`) wraps onto two lines on 390px viewports, stacking multiple chrome bars above the settings list.
   - `OutputLanguageCombobox` renders its suggestion listbox inside a non-portaled `absolute start-0 top-full z-20` container, which can be clipped near the bottom of scrolling containers and is vulnerable to touch/iOS Safari blur-before-click races where input `blur` closes and commits the draft before the option `click` fires.
2. **No URL state persistence for category and scope**:
   - Navigating to `/settings` does not reflect the selected category or scope in the URL, so refreshing the page or sharing a deep link resets the view back to the default category and scope.
3. **Imbalanced category density, scattered daemon access surfaces, and dead code**:
   - `General` carries 18 rows (including 7 `review.*` code-review settings), while `Privacy` is a 1-row island (`privacy.usageStatisticsEnabled`).
   - Related daemon access controls are split across `Settings -> Daemon` (`LocalControlSettingsCard`), `Settings -> Connections` (`RemoteAccessSettingsCard` + target switcher), and `DaemonStatusDialog`, forcing repeated manual navigation between panels on mobile.
   - Legacy table-navigation helpers (`FlatRow` / `nextSettingIdx` in `SettingsMessage.tsx` and its sole test `SettingsMessage.test.ts`) and an unreachable `else if (key === 'tools.approvalMode')` branch in `App.tsx` remain in the tree.

## Goals and Scope Boundaries

### Goals

- Improve mobile usability of Settings (auto-scroll active category into view, subtle horizontal scroll cues, ≥44px touch targets, compact single-row top scope bar on narrow viewports, Portal Popover combobox).
- Support optional `?category=<id>&scope=<workspace|user>` deep links on `/settings` and synchronize user category/scope switches via `history.replaceState` without polluting browser history or breaking bare `/settings` URLs.
- Rebalance presentation categories (`review.*` into `Review`, `privacy.usageStatisticsEnabled` into `General`) without altering backend schemas or `WEB_SHELL_SETTING_ITEM_IDS` / `presentation` host contracts.
- Add lightweight bidirectional cross-links between `Settings -> Daemon`, `Settings -> Connections`, and `DaemonStatusDialog`.
- Remove confirmed dead legacy code (`FlatRow`, `nextSettingIdx`, `SettingsMessage.test.ts`, and unreachable `tools.approvalMode` `onSubDialog` branch).

### Non-Goals

- Backend `settingsSchema.ts` category changes or new daemon API endpoints.
- Settings search, reset-override controls, or scope badges (tracked separately).
- Changes to `WEB_SHELL_SETTING_ITEM_IDS`, `presentation.includeItems`, or `presentation.excludeItems` semantics.

## Design

### 1. Mobile & Narrow-Screen Improvements

- **Active category auto-scroll**: Store button refs keyed by category ID in `SettingsMessage`. Whenever `activeCategory` or the ordered visible category list changes (covering async settings load pushing deep-linked categories offscreen), invoke `button.scrollIntoView({ inline: 'center', block: 'nearest' })` guarded by `typeof button.scrollIntoView === 'function'` for jsdom safety.
- **Horizontal scroll affordance & touch targets**: Wrap `<nav>` in a relative container and measure horizontal overflow via `scroll` + `ResizeObserver` using first/last child bounding rects against the nav container (handling both LTR and RTL without browser-dependent `scrollLeft` sign quirks). Render subtle `pointer-events-none` edge fade overlays under `max-md` only when overflow exists on that side. Give category buttons `max-md:min-h-11 max-md:px-3` (44px touch target) and set `max-md:grid-rows-[auto_minmax(0,1fr)]` on `TabsContent` so `<nav>` is never compressed.
- **Compact narrow-screen header chrome**: Keep the scope `TabsList` and multi-workspace `SelectTrigger` (`max-md:w-full max-md:max-w-[180px] max-md:min-w-0`) on a single line at 390px width, omit the right-hand container when empty, and tighten vertical padding/gaps under `max-md`.
- **Portal Popover `OutputLanguageCombobox`**:
  - Extract `OutputLanguageCombobox` to `packages/web-shell/client/components/messages/OutputLanguageCombobox.tsx` using shared `Popover`, `PopoverAnchor`, and `PopoverContent` from `packages/web-shell/client/components/ui/popover.tsx` (upgrading `PopoverAnchor` to `React.forwardRef` for React 18/19 parity).
  - Render suggestions inside the Web Shell portal root (`useWebShellPortalRoot()`) with collision flipping so the dropdown is never clipped by scroll containers.
  - Prevent Radix auto-focus hijacking (`onOpenAutoFocus` / `onCloseAutoFocus` prevented) so keyboard typing stays in the input.
  - Keep `onMouseDown={(e) => e.preventDefault()}` on `[role="listbox"]` for desktop focus preservation, and guard touch taps against blur-before-click races with a pointer-selection ref (`onPointerDown` on the listbox + `relatedTarget` containment check in `onBlur`, with safe cleanup on `pointerup`/`pointercancel`/unmount). Preserve all keyboard, custom free-form, exact/unique-prefix, in-flight deduplication, and rejection-restore semantics.

### 2. URL Deep-Link Synchronization (`/settings?category=...&scope=...`)

- **Route model (`navigationUrl.ts`)**:
  - Export `SettingsScope = 'workspace' | 'user'`.
  - Extend the `settings` branch of `WebShellRoute` with optional `category?: string` and `scope?: SettingsScope`.
  - `parseNavigationUrl`: parses trimmed non-empty `category` and validated `scope` (`'workspace' | 'user'`); invalid or empty values are omitted so callers fall back cleanly.
  - `buildNavigationUrl`: always clears `category` and `scope` before setting them when `route.page === 'settings'`, so leaving `/settings` strips settings query parameters while preserving host query parameters (such as `instanceId`, `sidebar`, `fanout`).
- **Controller (`navigation.tsx`)**:
  - Extend `routesEqual` to compare `category` and `scope` on `settings` routes.
  - Extend `openPage('settings', options)` to accept optional `{ category, scope }` (using `'replace'` if already on `settings`, `'push'` otherwise).
  - Add `replaceSettingsParams(params)` which merges updates onto the current `settings` route via `history.replaceState` without growing browser history.
- **Integration (`App.tsx` & `SettingsMessage.tsx`)**:
  - Opening `/settings` without specifying a category/scope keeps the bare `/settings` URL intact (full backward compatibility with existing URL navigation tests).
  - Explicit user category or scope switches invoke `onNavigationChange`, syncing query parameters via `replaceSettingsParams`.
  - Direct visits, page reloads, and `popstate` navigations hydrate `initialCategory` and `initialScope`; unknown/hidden categories and invalid scopes fall back to the first visible category and default scope.

### 3. Category Reorganization, Daemon Cross-Links, and Dead Code Removal

- **Presentation-level category remapping (`SettingsMessage.tsx`)**:
  - `resolveDisplayCategory(setting)`: maps `review.*` keys to `'Review'` (with `FileSearchIcon` and localized title across EN, ZH-CN, ZH-TW, RU, AR) and `privacy.usageStatisticsEnabled` to `'General'`.
  - Backend schema categories and `WEB_SHELL_SETTING_ITEM_IDS` / `presentation` filtering remain completely unchanged.
- **Bidirectional Daemon access cross-links**:
  - In `Settings -> Daemon` (gated on `showLocalControl` so `presentation` exclusions/allowlists still empty the page cleanly), render compact quick-jump buttons for **Remote access & connections** (when `Connections` category is visible) and **Daemon status** (when `onOpenDaemonStatus` is provided).
  - In `DaemonStatusDialog` and `DaemonConnectionsSettings`, add optional `onOpenDaemonSettings?: () => void`; when supplied by `App` (gated on `settingsAvailable && isItemVisible('builtin:local-control', settingsPresentation)`), render a compact **Open Local Control in Settings** button inside the Connections card that jumps straight to `/settings?category=Daemon`.
- **Dead code removal**:
  - Remove unused `FlatRow` and `nextSettingIdx` from `SettingsMessage.tsx` along with `SettingsMessage.test.ts` (which tested only those removed exports).
  - Remove the unreachable `else if (key === 'tools.approvalMode')` branch from `App.tsx`'s `onSubDialog` handler.

## Constraints and Risks

- **File-size ratchet**: `App.tsx` (limit `31414`), `SettingsMessage.tsx` (must stay `<= 2000`), and `DaemonStatusDialog.tsx` (must stay `<= 2000`) are guarded by `npm run test:scripts:unit`. Extracting `OutputLanguageCombobox.tsx` keeps all three comfortably within budget.
- **Existing E2E URL expectations**: Existing tests that click a category and assert exact `/settings` URL (`web-shell.model-configuration.spec.ts` and `web-shell.remote-workspace-add.spec.ts`) are updated to reflect the new `?category=...` preservation on reload and return; tests that open bare `/settings` remain unchanged.
- **iOS Safari simulation boundary**: Local WebKit verification runs Playwright WebKit (`iPhone 13` profile) inside a `node:22-bookworm` container because the host lacks `libx264`. Linux WebKit differs from physical iOS Safari on `maxTouchPoints` (`0`) and `-webkit-touch-callout` (`false`), which do not affect the portal popover positioning, flex/grid layout, or touch blur-before-click guard tested here.

## Validation Plan and Acceptance Criteria

- **Unit tests**:
  - `navigation.test.tsx`: parse/build `/settings?category=...&scope=...`, invalid/empty fallback, host query preservation, stripping on exit, `replaceSettingsParams` non-pushing history, `openPage('settings', { category })`.
  - `SettingsMessage.dom.test.tsx`: `Review` separation and `Privacy` merge into `General` with allowlist/exclusion preservation; active category `scrollIntoView({ inline: 'center', block: 'nearest' })` on deep link, click, and async load (plus safe no-op when `scrollIntoView` is absent); Portal Popover `OutputLanguageCombobox` rendering into portal root, touch pointerdown-blur-click selection, and full keyboard/rejection parity; `initialScope` restoration and `onNavigationChange` emission only on user action; Daemon cross-links respecting `builtin:local-control` visibility.
  - `DaemonStatusDialog.test.tsx`: `onOpenDaemonSettings` link rendering and click invocation in both `DaemonStatusDialog` and `DaemonConnectionsSettings`, omitted when callback absent.
  - `AppVoiceAndSettings.test.tsx`: `/settings?category=Daemon&scope=user` deep-link restore, replaceState URL sync, and cross-panel navigation between Daemon Status and Settings -> Daemon.
  - `i18n.test.ts`: key coverage across EN / ZH-CN / ZH-TW / RU / AR and zero simplified glyphs in ZH-TW.
- **Browser visual & behavioral verification**:
  - Before/after captures on mobile (`390x844`) and desktop (`1280x900`) viewports using both Chromium (host Playwright) and WebKit (`iPhone 13` in `node:22-bookworm` container), confirming no clipping, no horizontal overflow, active category scrolled into view, compact mobile header, and working touch combobox selection.
- **Repository gates**:
  - `npm run build`, `npm run typecheck`, `npm run lint`, targeted vitest suites, and `npm run test:scripts:unit`.
