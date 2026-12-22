# Web Shell Page Panel Registry

[English](2026-12-18-web-shell-panel-registry.md) | [简体中文](2026-12-18-web-shell-panel-registry.zh-CN.md)

- **Status:** S1–S2 implemented; S3–S5 proposed
- **Date:** 2026-12-18
- **Code baseline:** `origin/main` @ `a644f4695a81`
- **Scope:** `packages/web-shell` (main-area panel metadata registry, `InlinePanelHost` shell extraction, `LiveSettingsPanel`, Shadow DOM plugin panel lookup, and `App.tsx` wiring); follow-up slices also cover `packages/cli/src/serve/web-shell-preauth.ts` route-contract parity and optional sandboxed extension panels.

## Problem statement

Web Shell panels have grown across five independent string unions and parallel lookup chains without a shared descriptor model:

1. **`BuiltinActivePanel`** (`packages/web-shell/client/App.tsx`): 14 in-place panels (`settings`, `status`, `sessions`, `monitor`, `extensions`, `mcp`, `skills`, `plugins`, `agents`, `channels`, `channel-events`, `event-inbox`, `live`, `workspaces`), plus `CustomSidebarPageKey` for embedded hosts.
2. **`WebShellMainView`** (`packages/web-shell/client/hooks/useMobileComposerCollapse.ts`): 8 views, of which 6 are full-pane pages (`cockpit`, `scheduledTasks`, `prWatches`, `workflows`, `goals`, `artifacts`) alongside `chat` and `split`.
3. **`WebShellRightPanelItem`** (`packages/web-shell/client/customization.tsx`): 7 right-panel tab kinds (`files`, `review`, `sideTask`, `terminal`, `webPreview`, `trajectory`, `changeOverview`).
4. **`WebShellEnvironmentPanelItem`** (`packages/web-shell/client/customization.tsx`): 8 environment-panel sections.
5. **`WEB_SHELL_PAGES` / `WEB_SHELL_PAGE_PATHS`** (`packages/web-shell/client/utils/navigationUrl.ts` and `packages/cli/src/serve/web-shell-preauth.ts`): 10 URL-addressable pages kept in sync manually.

Because main-area panel metadata is duplicated across handwritten branches in `App.tsx` and `shadowDom.ts` (`aria-label`, `panelTitle`, `panelHasOwnHeader`, `panelInitialFocusRef`, `sidebarPage`, `visibleNavigationPage`, URL route sync, and `PLUGIN_SHADOW_PANELS`), every new panel creates merge hotspots in a 31,891-line `App.tsx` and invites silent drift.

One real drift bug already exists on `origin/main`: `PLUGIN_SHADOW_PANELS` in `packages/web-shell/client/shadowDom.ts` lists `'channels'` but omits `'channel-events'`. After Channels and Activity logs were consolidated into `ChannelsHubPage`, switching from Configuration (`channels`) to Activity logs (`channel-events`) under `shadowDom: { plugins: true }` flips `ShadowDomBoundary` from `true` to `false`, unmounting `ChannelsHubPage` out of the shadow root into light DOM and dropping CSS isolation.

## Goals

1. Establish a single source of truth for main-area page panel metadata (`page-panel-registry.ts`) with compile-time exhaustiveness across `BuiltinActivePanel` and non-chat/non-split `WebShellMainView` pages.
2. Eliminate the handwritten metadata switches in `App.tsx` and `shadowDom.ts`, reducing `App.tsx` line count while preserving existing behavior for every built-in and custom host panel.
3. Fix the `channel-events` Shadow DOM drift by deriving plugin Shadow DOM eligibility from the shared registry and enforcing hub-group consistency in unit tests.
4. Define a staged, low-conflict roadmap (S1–S5) that keeps main-area page panels and per-session right-panel tabs separate, and prepares a safe sandboxed boundary for any future external Extension panels.

## Non-goals

- Do not introduce a third-party client-side router; reuse `navigationUrl.ts`, `activePanel`, and `mainView` per `web-shell-navigation-rail.md`.
- Do not delete `extensions`, `mcp`, `skills`, or `agents` as `BuiltinActivePanel` values: they are slash-command in-place panels that intentionally keep the Home sidebar selection and column visible, unlike the full-width `plugins` page.
- Do not fold `'chat'`, `'split'`, or per-session right-panel tabs into the global single-selection page registry; their lifecycle and persistence semantics are distinct.
- Do not expose in-process React `renderContent` hooks to third-party Extensions; `WebShellSidebarCustomItem.renderContent` remains strictly for trusted compile-time embedded hosts.
- Do not rewrite `App.tsx` session, composer, or split-view state machines, and do not change sidebar primary-nav visibility (owned separately by the sidebar navigation consolidation roadmap).

## Architecture and design decisions

### 1. Two focused registries instead of one monolithic table

Web Shell has two fundamentally different panel lifecycles:

- **Main-area page panels** (`components/panels/page-panel-registry.ts`): globally mutually exclusive surfaces (`mount: 'inline' | 'main-view'`) with shared concerns — `titleKey`, URL slug, primary-nav mapping, header ownership, initial focus target, Shadow DOM isolation, hub grouping, and sidebar highlight semantics.
- **Right-panel tabs** (`components/right-panel/`, paired with existing `RightPanelShell.tsx`, planned in S4): per-session / per-draft multi-tab surfaces with persistence, restore, and empty-state capability rules.

Keeping these two registries separate avoids artificial fields and matches existing boundaries (`panel-item-defaults.ts`, `RightPanelShell.tsx`).

### 2. Main-area panel metadata contract (S1)

`packages/web-shell/client/components/panels/page-panel-registry.ts` defines two exhaustive maps:

- `INLINE_PAGE_PANELS: Readonly<Record<BuiltinActivePanel, InlinePagePanelMeta>>` (14 entries)
- `MAIN_VIEW_PAGE_PANELS: Readonly<Record<MainViewPageId, MainViewPagePanelMeta>>` (6 entries, `Exclude<WebShellMainView, 'chat' | 'split'>`)

Each `InlinePagePanelMeta` declares:

- `id`: canonical `BuiltinActivePanel` identifier.
- `mount`: `'inline'`.
- `titleKey`: i18n message key used for both `aria-label` and the shared `panelTitle` header.
- `urlPage?`: corresponding `WebShellPage` slug when URL-addressable.
- `primaryNavItem?`: corresponding `WebShellSidebarPrimaryNavItem` when gated by primary navigation.
- `ownHeader`: whether the panel renders its own header/back control (replaces `panelHasOwnHeader`).
- `initialFocus?`: `'heading' | 'plugin-tab'` (omitted for panels that rely on the shared Back button or manage focus internally).
- `shadowDom`: whether `shadowDom.plugins` wraps the panel body in `ShadowDomBoundary` (replaces `PLUGIN_SHADOW_PANELS`).
- `sidebarHighlight?`: `'home'` for slash-command panels (`extensions`, `mcp`, `skills`, `agents`) that stay within the Home sidebar context.
- `hubGroup?`: `'channels'` for panels (`channels`, `channel-events`) that share a single mounted hub component, mount key, and collapsed-rail sidebar highlight.

Each `MainViewPagePanelMeta` declares `id`, `mount: 'main-view'`, optional `urlPage`, and optional `primaryNavItem`.

Helper selectors derived from these tables:

- `getInlinePagePanel(panel)` / `getMainViewPagePanel(view)` (own-property checked, safe against `null`, `CustomSidebarPageKey`, and prototype keys)
- `getPagePanelByUrlPage(page)` (O(1) reverse map over all 10 `WebShellPage` slugs)
- `isShadowDomPagePanel(panel)` (consumed directly by `shadowDom.ts`'s `isPluginShadowPanel`)
- `isChannelsHubPanel(panel)` / `getInlinePanelMountKey(panel)`
- `resolveSidebarPageForInlinePanel(panel, { channelNavigationEnabled })`
- `getVisibleNavigationPage(activePanel, mainView)`

### 3. Hub-group invariant and Shadow DOM fix

Panels sharing a `hubGroup` (currently `'channels'` and `'channel-events'`) mount inside the same keyed React subtree (`getInlinePanelMountKey(id) === 'channels'`). Therefore they must share the same `shadowDom` setting (`true`). The unit test suite pins this invariant so switching hub tabs can never silently remount the page across a Shadow DOM boundary.

### 4. Phased rollout plan (S1–S5)

| Slice  | Priority | Scope                                                                                                                                                                                                                                        | Status                                                 |
| ------ | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| **S1** | P0       | Single-source `page-panel-registry.ts` + tests; migrate `shadowDom.ts` and the handwritten metadata switches in `App.tsx`; fix `channel-events` Shadow DOM drift                                                                             | **Implemented**                                        |
| **S2** | P0       | Extract `InlinePanelHost.tsx` (availability gate, focus lifecycle, shared header/back, `ShadowDomBoundary`, `CustomSidebarPageKey` + `ErrorBoundary`) and `LiveSettingsPanel.tsx`; replace the 14-branch ternary with an exhaustive `switch` | **Implemented**                                        |
| **S3** | P1       | Pin `WEB_SHELL_PAGES` against `packages/cli/src/serve/web-shell-preauth.ts` (`WEB_SHELL_PAGE_PATHS`) via a cross-package contract test and consolidate URL route guards in `App.tsx`                                                         | Proposed                                               |
| **S4** | P1       | Extract `components/right-panel/right-panel-registry.ts` for right-panel tab metadata and persistence codecs alongside `RightPanelShell`                                                                                                     | Proposed                                               |
| **S5** | P2       | Optional declarative `panels` contribution on `ExtensionConfig` (`surface: 'in-place' \| 'right-panel'`), rendered strictly inside the existing `McpApp` iframe sandbox + `postMessage` bridge                                               | Proposed (gated on a real official extension consumer) |

## Constraints and risks

- **`App.tsx` file-size ratchet:** S1 must produce a net line reduction in `packages/web-shell/client/App.tsx`.
- **Behavioral parity:** Every existing panel's `aria-label`, header/back visibility, initial focus target, sidebar active item (including legacy `channelNavigationEnabled` mode), and URL sync must stay identical, with the single intentional bug fix that `channel-events` stays inside `ShadowDomBoundary` when `shadowDom.plugins` is enabled.
- **No circular imports:** `page-panel-registry.ts` uses only `import type` references to `useMobileComposerCollapse`, `navigationUrl`, and `WebShellSidebar`, keeping zero runtime circular dependencies with `shadowDom.ts` or `App.tsx`.
- **Test-file size gate:** New App-level regression tests live in a dedicated small file (`AppPanels.registry.test.tsx`) rather than appending to large legacy test files.

## Validation plan and acceptance criteria (S1–S2)

1. **Registry contract tests (`page-panel-registry.test.ts`):**
   - Exhaustive key/id/mount checks for all 14 `INLINE_PAGE_PANELS` and 6 `MAIN_VIEW_PAGE_PANELS`.
   - Bijective match between `WEB_SHELL_PAGES` (all 10 entries) and `urlPage` entries in the registry, plus `primaryNavItem` coverage for every non-`settings` URL page.
   - Every `titleKey` resolves to a real translation in the English i18n catalog (`getTranslator('en-US')(key) !== key`).
   - All panels sharing a `hubGroup` share identical `shadowDom` and `getInlinePanelMountKey` values.
   - Pinned per-panel metadata for all 14 inline panels (`titleKey`, `urlPage`, `primaryNavItem`, `ownHeader`, `initialFocus`, `shadowDom`, `sidebarHighlight`, `hubGroup`) and all 6 main-view pages (`urlPage`, `primaryNavItem`).
   - Prototype-key safety (`__proto__`, `toString`), `CustomSidebarPageKey`, and `null` handling.
   - Full matrix coverage for `resolveSidebarPageForInlinePanel` and `getVisibleNavigationPage`.
2. **Inline host shell and Live settings tests (`InlinePanelHost.test.tsx`, `LiveSettingsPanel.test.tsx`):**
   - `canRenderInlinePanel` gate matrix for `status`, `settings`, `projectFeaturesAvailable`, and custom host panels.
   - Shared header/back rendering vs `ownHeader` suppression, shared hub mount-key retention across `channels` ↔ `channel-events`, focus restoration (including deferred restoration across `approvalOverlayActive`), and custom-panel focus/close/`ErrorBoundary` isolation.
   - `LiveSettingsPanel` supported card rendering with heading/slot refs, back-action visibility, and loading/unavailable/error status branches.
3. **Shadow DOM tests (`shadowDom.test.ts` & `AppPanels.registry.test.tsx`):**
   - `isPluginShadowPanel('channel-events')` returns `true`, matching `'channels'`.
   - Under `shadowDom: { plugins: true, portals: false }`, switching from Channels Configuration (`channels`) to Activity logs (`channel-events`) keeps `ChannelsHubPage` mounted on the same DOM node inside the shadow root rather than remounting into light DOM; cold navigation to `/channel-events` also renders inside the shadow root while `/settings` stays outside it.
4. **Regression & static checks:**
   - Existing `packages/web-shell` panel/navigation/command/custom-sidebar tests pass.
   - `packages/web-shell` build, typecheck, lint, and repository TS file-size ratchet check pass with a net line reduction in `App.tsx`.

## Open questions

- For S5 (external Extension panels): wait until the first official extension needs a workbench-level panel before finalizing the manifest schema, capability permissions, and lazy activation events.
