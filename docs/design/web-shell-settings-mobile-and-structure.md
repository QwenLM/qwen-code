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
- **Horizontal scroll affordance & touch targets**: Wrap `<nav>` in a relative container and measure horizontal overflow via `scroll` + `ResizeObserver` (observing both `<nav>` and the category buttons so UI-language changes that widen pills also re-measure) by comparing first/last child bounding rects against the nav's content box (subtracting inline padding, handling both LTR and RTL without browser-dependent `scrollLeft` sign quirks). Render subtle `pointer-events-none` edge fade overlays under `max-md` only when overflow exists on that side. Give category buttons `max-md:min-h-11 max-md:px-3` (44px touch target) and set `max-md:grid-rows-[auto_minmax(0,1fr)]` on `TabsContent` so `<nav>` is never compressed.
- **Compact narrow-screen header chrome**: Keep the scope `TabsList` and multi-workspace `SelectTrigger` (`max-md:w-full max-md:max-w-[180px] max-md:min-w-0`) on a single line at 390px width, omit the right-hand container when empty, and tighten vertical padding/gaps under `max-md`.
- **Portal Popover `OutputLanguageCombobox`**:
  - Extract `OutputLanguageCombobox` to `packages/web-shell/client/components/messages/OutputLanguageCombobox.tsx` using the existing shared `Popover`, `PopoverAnchor`, and `PopoverContent` from `packages/web-shell/client/components/ui/popover.tsx` (which already forward refs via `React.forwardRef` for React 18/19 parity).
  - Render suggestions inside the Web Shell portal root (`useWebShellPortalRoot()`) with collision flipping so the dropdown is never clipped by scroll containers.
  - Prevent Radix auto-focus hijacking (`onOpenAutoFocus` / `onCloseAutoFocus` prevented) so keyboard typing stays in the input.
  - Keep `onMouseDown={(e) => e.preventDefault()}` on `[role="listbox"]` for desktop focus preservation, and guard touch taps against blur-before-click races with a pointer-selection ref (`onPointerDown` on the listbox + `relatedTarget` containment check in `onBlur`, releasing one macrotask after `pointerup`/`pointercancel` and cleaning up on unmount). Preserve all keyboard, custom free-form, exact/unique-prefix, in-flight deduplication, and rejection-restore semantics.

### 2. URL Deep-Link Synchronization (`/settings?category=...&scope=...`)

- **Route model (`navigationUrl.ts`)**:
  - Export `SettingsScope = 'workspace' | 'user'` and `parseSettingsScope`.
  - Extend the `settings` branch of `WebShellRoute` with optional `category?: string` and `scope?: SettingsScope`.
  - `readNavigationUrl`: parses trimmed non-empty `category` and validated `scope` (`'workspace' | 'user'`); invalid or empty values are omitted so callers fall back cleanly.
  - `buildNavigationUrl`: always clears `category` and `scope` before setting them when `route.page === 'settings'`, so leaving `/settings` strips settings query parameters while preserving host query parameters (such as `instanceId`, `sidebar`, `fanout`).
- **Controller (`navigation.tsx`)**:
  - Extend `openPage('settings', options)` to accept optional `{ category, scope }` with inline `category`/`scope` equality checks (using `'replace'` when already on `settings`, `'push'` otherwise, and keeping the active query parameters unchanged when called without `options` while already on `settings`).
  - Add `replaceSettingsParams(params)` which acts only while on the `settings` route (no-op on other pages), merges updates onto the current `settings` route, and commits via `history.replaceState` without growing browser history.
- **Integration (`hooks/use-settings-panel-navigation.ts`, `App.tsx`, and `SettingsMessage.tsx`)**:
  - Extract settings navigation state, route sync (`syncFromSettingsRoute`), transition-only panel-exit reset (avoiding StrictMode mount-replay clobbering of cold-loaded deep links), and sub-dialog dispatch (`dispatchSettingsSubDialog`) into `packages/web-shell/client/hooks/use-settings-panel-navigation.ts`.
  - Opening `/settings` without specifying a category/scope keeps the bare `/settings` URL intact (full backward compatibility with existing URL navigation tests).
  - Explicit user category or scope switches invoke `onNavigationChange`, syncing query parameters via `replaceSettingsParams`. Switching to a scope that drops the active category (such as leaving the workspace-only `Workspace` group for `User`) emits the resolved fallback category in the same update so the URL never claims a hidden category.
  - Direct visits, page reloads, and `popstate` navigations hydrate `initialCategory` and `initialScope`; unknown/hidden categories and invalid scopes fall back to the first visible category and default scope, and standalone sessions (`workspaceSettingsWritable={false}`) clamp deep-linked `scope=workspace` to `User` while repairing the URL.
  - When a deep-linked category cannot be shown at all (for example `?category=Archived` without archive management), the fallback also emits the resolved category so the URL stops claiming a category the panel does not display. The repair waits for the first hydration and never consumes the pending deep link, so a category that only appears with a later descriptor batch (such as `Model`) still wins.
  - The Daemon Status cross-link carries the last settings scope across the panel transition, so `Settings -> Daemon status -> Open Local Control in Settings` returns to the tab the user had chosen instead of the default one.

### 3. Category Reorganization, Daemon Cross-Links, and Dead Code Removal

- **Presentation-level category remapping (`SettingsMessage.tsx`)**:
  - `resolveDisplayCategory(setting)`: maps `review.*` keys to `'Review'` (with `FileSearchIcon` and localized title across EN, ZH-CN, ZH-TW, RU, AR) and `privacy.usageStatisticsEnabled` to `'General'`.
  - Backend schema categories and `WEB_SHELL_SETTING_ITEM_IDS` / `presentation` filtering remain completely unchanged.
- **Bidirectional Daemon access cross-links**:
  - In `Settings -> Daemon`, render compact quick-jump buttons for **Remote access & connections** (when `Connections` category is visible, moving keyboard focus to the destination nav pill so unmounting the pressed button never drops focus to `document.body`) and **Daemon status** (when supplied by `App`, gated symmetrically on `!managedMode && hostSidebar?.footer !== false && (hostSidebar?.footer?.items?.includes('daemonStatus') ?? true)`) inside the `local-control` item renderer, which is filtered through `isItemVisible('builtin:local-control', presentation)` so host allowlists/exclusions keep empty views clean.
  - In `DaemonStatusDialog` and `DaemonConnectionsSettings`, add optional `onOpenDaemonSettings?: () => void`; when supplied by `App` (gated on the same settings route guard `settingsAvailable && hostSidebar?.footer !== false && (hostSidebar?.footer?.items?.includes('settings') ?? true)` plus `isItemVisible('builtin:local-control', settingsPresentation)`), render a compact **Open Local Control in Settings** button inside the Connections card that jumps straight to `/settings?category=Daemon`.
- **Dead code removal**:
  - Remove unused `FlatRow` and `nextSettingIdx` from `SettingsMessage.tsx` along with `SettingsMessage.test.ts` (which tested only those removed exports).
  - Remove the unreachable `else if (key === 'tools.approvalMode')` branch from settings sub-dialog handling.

## Constraints and Risks

- **File-size ratchet**: `scripts/ts-file-size-ratchet.json` enforces `largeFileThreshold: 5000` and pins `packages/web-shell/client/App.tsx` at `31354` (`globalMaxLines: 31354`); `SettingsMessage.tsx` and `DaemonStatusDialog.tsx` are unpinned and well below the 5000-line threshold. Extracting `OutputLanguageCombobox.tsx`, `SettingsWorkspaceSelector.tsx`, and `hooks/use-settings-panel-navigation.ts` keeps `App.tsx` under its `31354` ceiling (`31319` lines, 35 lines of headroom) and `DaemonStatusDialog.tsx` at `1771` lines.
- **Diff-scoped test file size guard**: `.github/scripts/check-test-file-size.mjs` blocks a test file above 2,500 lines that grows by more than +30 net lines in one diff. The new settings cases therefore live in topic suites (`SettingsMessage.mobile-nav.dom.test.tsx`, `OutputLanguageCombobox.dom.test.tsx`, `AppSettingsNavigation.test.tsx`) sharing `test/settingsMessageHarness.tsx`, and the Daemon cross-link case is table-driven on the suite's own mount helpers; the guard evaluates this diff to 0 red / 0 yellow.
- **Existing E2E URL expectations**: Existing tests that click a category and assert exact `/settings` URL (`web-shell.model-configuration.spec.ts` and `web-shell.remote-workspace-add.spec.ts`) are updated to reflect the new `?category=...` preservation on reload and return; tests that open bare `/settings` remain unchanged.
- **iOS Safari simulation boundary**: Local WebKit verification runs Playwright WebKit (`iPhone 13` profile) inside a `node:22-bookworm` container because the host lacks `libx264`. Linux WebKit differs from physical iOS Safari on `maxTouchPoints` (`0`) and `-webkit-touch-callout` (`false`), which do not affect the portal popover positioning, flex/grid layout, or touch blur-before-click guard tested here.

## Validation Plan and Acceptance Criteria

- **Unit tests**:
  - `navigation.test.tsx`: parse/build `/settings?category=...&scope=...`, invalid/empty fallback, host query preservation, stripping on exit, `replaceSettingsParams` non-pushing history, `openPage('settings', { category })`, and `popstate` hydration.
  - `SettingsMessage.mobile-nav.dom.test.tsx` (new topic suite sharing `test/settingsMessageHarness.tsx` with `SettingsMessage.dom.test.tsx`): `Review` separation and `Privacy` merge into `General` with allowlist/exclusion preservation; active category `scrollIntoView({ inline: 'center', block: 'nearest' })` receiver verification on deep link, click, and async load (plus safe no-op when `scrollIntoView` is absent); manual click consuming pending deep-link category; content-box edge scroll cues, `ResizeObserver` pill-resize re-measurement, the true→false clearing branch, and effect teardown (observer disconnect plus scroll-listener removal); `initialScope` mount, prop re-apply, standalone clamp, and scope-switch category clearing pinned with `toStrictEqual` so an omitted key cannot pass as an explicit clear; URL repair for an unshowable deep link (both synchronous and after async hydration, plus empty-category host exclusion) and its hydration gate; Daemon cross-links focus transfer, fetch stubbing, and `builtin:local-control` exclusion with surviving Daemon items.
  - `OutputLanguageCombobox.dom.test.tsx` (new topic suite): Portal Popover `OutputLanguageCombobox` rendering into portal root, touch pointerdown→pointerup→gap-blur→click and post-macrotask blur semantics, rejection rollback, and keyboard parity.
  - `DaemonStatusDialog.test.tsx`: table-driven `onOpenDaemonSettings` link rendering and click invocation across `DaemonStatusDialog` / `DaemonConnectionsSettings` / callback-absent, reusing the suite's own mount helpers.
  - `AppSettingsNavigation.test.tsx` (new topic suite): `/settings?category=Daemon&scope=user` deep-link restore, `React.StrictMode` cold-load preservation of hydrated categories, `popstate` route sync, `replaceState` URL sync, cross-panel navigation between Daemon Status and Settings -> Daemon including scope preservation from a deliberate User choice, and hiding the cross-links when `builtin:local-control` is excluded or the host footer hides `'settings'` / `'daemonStatus'`.
  - `i18n.test.ts`: key coverage across EN / ZH-CN / ZH-TW / RU / AR, zero simplified glyphs in ZH-TW, and a parity case pinning the four new settings-navigation keys in every shipped catalog.
- **End-to-end & browser visual verification**:
  - `packages/web-shell/client/e2e/web-shell.settings-mobile.mobile.spec.ts` (`@smoke`): runs under both `mobile-chromium` and `mobile-webkit`, verifying deep-link restore, horizontal nav overflow (`navScrollWidth > navClientWidth`) + active pill scrolled into view + 44px touch targets, single-row scope/workspace header, category reorg, portaled combobox selection, `replaceState` reload preservation, and Daemon cross-link round-trip.
  - Updated `web-shell.model-configuration.spec.ts` (reload preserves `?category=Model` under Vite dev/StrictMode) and `web-shell.remote-workspace-add.spec.ts` (returns to `/settings?category=Connections`), plus existing `web-shell.url-navigation.spec.ts`.
  - Before/after captures on mobile (`390x844`) and desktop (`1280x900`) viewports using both Chromium and WebKit (`iPhone 13` in `node:22-bookworm` container).
- **Repository gates**:
  - `npm run build`, `npm run typecheck`, `npm run lint`, targeted vitest suites, `scripts/tests/ts-file-size-ratchet.test.js`, and `npm run test:scripts:unit`.

## Follow-up: combobox IME safety and category memo stability

Landed separately after the initial slice merged, closing the four non-blocking review notes it carried into `main`. The counts and ratchet figures above describe the original change and are kept as its historical record.

- **IME composition safety**: the output-language field accepts free-form language names, so CJK composing is a primary path. Both Escape paths now ignore composing input — the input's `onKeyDown` and the popover layer's `onEscapeKeyDown`, which receives a native event from Radix's document-level listener and therefore bypasses the input guard. A composing Enter no longer persists a half-composed draft, and a composing Escape no longer discards it or closes the suggestion list.
- **Highlight reset on Escape**: Escape does not blur the input, so `onFocus` never runs on that path. Both Escape branches reset the active index, making the next ArrowDown start from the first row instead of resuming a stale one.
- **One shared option list**: the listbox and the Enter/blur resolver consume a single shared memo of options, so the two cannot drift on which options and labels exist. Case-folding is applied per consumer and the match predicates stay separate — the listbox filters with `includes()`, the resolver resolves with `===` and `startsWith()` — so sharing the memo guarantees neither the folding nor the matching; what the case pins is that label matching and case-folding are load-bearing.
- **Category memo stability**: the grouping depends on section _presence_ booleans rather than the section nodes themselves. App passes fresh JSX and a fresh model-management object on every render, so depending on the nodes rebuilt the groups on each live-state poll tick while Settings was open and re-ran the selection and URL-repair effects.

### Follow-up validation

- Mutation witnesses: deleting either IME guard (including the popover layer's legacy `keyCode === 229` arm, pinned by its own document-dispatched Escape case), deleting the popover-layer index reset, removing normalization from **both sides** of the resolver's comparisons, removing normalization from both comparisons of the unique-prefix branch, dropping label matching from both the exact and the unique-prefix branches, replacing the unique-prefix resolution with a raw-fragment commit, and restoring the node-based deps each turn their own case red.
- The resolver case drafts four shapes; three are individually load-bearing and the fourth is input-shape coverage plus the only witness of the cross-branch scope probe. A label draft byte-identical to the option label pins label matching but not normalization — removing `toLowerCase()` from both sides leaves it matching. A **label prefix** (`日本` resolving to `Japanese`) matches no value and no whole label, so it is the only draft that pins the unique-prefix branch's label comparison. A **casing-differing prefix** (`engl` resolving to `English`) is, on its own, a pair-only witness for the unique-prefix branch's normalization: removing `toLowerCase()` from both of its comparisons reds this draft, while removing it from either comparison alone leaves this draft matching because the English option's value and label are the same text; its target differs from every earlier commit in that case, so in-flight dedup cannot answer for the assertion. Within the single-operand family the suite is not pair-only — the IME case's `Chi` draft independently pins the value side there, so a value-only drop reds that case and a both-sides drop reds two cases; the symmetric family is pair-only (either comparison alone survives, both together red via `engl`). The **casing-differing full value** (`chinese` resolving to canonical `Chinese`) is the only draft that reaches the exact branch through normalization, via its value comparison — the option's label is `中文 (Chinese)`, which no casing of the draft equals — but no single-guard mutant depends on it: deleting that draft leaves every single-guard resolver and listbox kill intact, because the unique-prefix fallback resolves the same text. It is the only witness for the across-both-branches value-only probe in the limits bullet below, so deleting it costs that probe its kill; it is kept both as input-shape coverage — a lowercased full value is what a user types — and as that scope probe's witness. Commit assertions name the canonical value rather than a call count: counting calls alone stayed green when the unique-prefix resolution was replaced by a commit of the raw fragment.
- Two limits are stated rather than implied. First, sharing one list is behavior-preserving by construction: a duplicate that keeps normalization identical is unobservable, so no test can distinguish the refactor from the old duplicate — what the case pins is that label matching and normalization are load-bearing, and the change removes a future-drift hazard. Dropping only exact-label matching, or the exact branch's normalization on either or both sides, survives through the unique-prefix fallback. In the unique-prefix branch, dropping the value-side normalization alone is pinned by the IME case's `Chi` draft (1 failed | 5 passed); dropping the label side alone survives, because no prefix draft needs label case-folding; dropping both reds two cases — the IME `Chi` draft and `engl` (2 failed | 4 passed). Dropping only the branch's label comparison is pinned by the `日本` draft on its own. These single-operand numbers keep the query lowercased. Every red/green count in this bullet is suite-wide over the six-test file; the named draft is the one whose assertion fails. The weaker symmetric family — applied inside the unique-prefix branch only, with the exact branch left normalized — removes case-folding from both operands of a comparison (raw value vs raw draft) and splits into two named mutants: de-folding the value comparison alone survives 6/6, because `Chi` already matches `Chinese` case-sensitively; de-folding both the value and the label comparisons reds one case via `engl` (1 failed | 5 passed). Applied across both branches instead, the same value-comparison de-fold reds the resolver case via the `chinese` draft (1 failed | 5 passed), so the branch scope is part of the claim. Second, the input-branch index reset is defensive redundancy — the popover-layer branch also runs for that gesture — so its mutation survives and is disclosed rather than claimed as load-bearing.
- Real-environment: against an isolated real `qwen serve` daemon, Chromium and container WebKit (`iPhone 13`) both confirm normal typing/tap commit still works and Escape+ArrowDown highlights the first row. Chromium additionally drives a **real IME composition through CDP `Input.imeSetComposition`**: the composing draft survives Enter unchanged with the suggestion list still open.
