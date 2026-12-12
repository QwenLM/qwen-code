# Shared Sidebar Shell (sidebar-core S3)

[English](shared-sidebar-shell.md) | [简体中文](shared-sidebar-shell.zh-CN.md)

Status: implemented locally on branch `refactor/sidebar-core-shell-1228ca`
(base `2b7e9e899d7`); not committed, not pushed, no PR. Daemon-side adoption is
complete; Managed-only adoption is deferred to slice S7.

## Problem

The Daemon sidebar (`packages/web-shell/client/components/sidebar/WebShellSidebar.tsx`,
~12k lines) owns the outer frame, navigation rail, brand header, footer,
collapse control, and drag-to-resize interaction inline. The standalone Managed
entry (`ManagedSessionsPage`) draws its own flat navigation and shares none of
that shell, so the two products drift in layout, keyboard behavior, and theming.
The unification initiative extracts shared sidebar surface into
`packages/web-shell/client/sidebar-core/` following the `chat-core` pattern
(contract + shared views + boundary guard). S3 covers the shell only.

## Goals

- One shared implementation of the sidebar outer frame, rail, brand header,
  footer, collapse control, and width/drag interaction.
- The Daemon sidebar consumes the shared views with zero intended behavior or
  DOM change.
- The shared views carry no backend dependency and no `managedMode` branch, so
  S7 can mount them under `managed-host.tsx` without breaking the zero-daemon
  import boundary pinned by `chat-core/boundary.test.ts`.

## Scope boundaries

Owned by S3 (extracted into `client/sidebar-core/`):

- `SidebarShell.tsx` — the `<aside>` frame: class composition
  (`sidebar`/`railLayout`/`collapsed`/`resizing`/`mobileOpen`/`withVersion`),
  width CSS variables, `data-compact`/`data-narrow`/`data-ultra-narrow`/
  `data-action-sheet` attributes, the `role="separator"` resize handle, and the
  touch grip.
- `useSidebarResize.ts` + `sidebarWidth.ts` — width preference persistence
  (`qwen-code-web-shell-sidebar-width`), window/container clamps,
  collapse-by-drag threshold, RTL drag direction, pointer capture/teardown,
  window-resize re-clamp, and the rail-width minimum adjustment.
- `SidebarRail.tsx` — rail layout: Home entry slot, overflow-aware primary nav
  (`RAIL_ITEM_HEIGHT=40`, `RAIL_ITEM_GAP=6`, `RAIL_SECTION_GAP=16`), rail height
  measurement, navigation-hint popover, More popover with overflow entries,
  rail footer (settings/More/collapse). Also exports `SidebarPrimaryNav` for
  the plain layout's nav list.
- `SidebarHeader.tsx` — the brand `topRow`: built-in Qwen marks (dark/light),
  `BrandLogoImage` decode-failure fallback, host `branding.render` override,
  brand name visibility, and a trailing `actions` slot.
- `SidebarFooter.tsx` — footer layout: version row, settings entry, theme
  toggle (Dark↔Light flip), host custom items, and slots for update, local
  files, desktop relay, overview/status buttons, and the collapse control.
- `SidebarCollapseButton.tsx` — collapse/expand vs mobile-drawer close.
- `contract.ts` — `SidebarNavEntry`, `SidebarFooterCustomItem`.
- `boundary.test.ts` — zero daemon imports (static/dynamic/type) across
  `sidebar-core/**`, plus a `managedMode` token guard.

Explicitly not touched: session rows, session menus, workspace sections,
search/archive, mobile drawer/Action Sheet/long-press behavior, `App.tsx`,
`ManagedSessionsPage`, `ManagedAgentWebShell`, and any backend. The mobile
drawer open/close state stays controlled by the host (`mobileOpen` /
`onMobileClose` props); S3 only renders the frame classes it implies.

## Design decisions

1. **Controlled props + children/slots, no controller in the shared view.**
   Every backend-specific affordance (update control, daemon status button,
   local files, desktop relay, overview pages, health strips, activity/search
   toggles, session-status badge) is passed as a host-rendered `ReactNode`
   slot or resolved data (`SidebarNavEntry`, `SidebarFooterCustomItem`). The
   shared view never reads capabilities, pages, or connection state.
2. **CSS stays in place.** Shared components import
   `components/sidebar/WebShellSidebar.module.css` directly (the precedent set
   by the S1 shared session row). No CSS is copied or moved, so hashed class
   names, RTL rules, and theme tokens are byte-identical and the existing CSS
   contract tests keep their meaning.
3. **DOM fidelity.** The extraction preserves element order, attributes,
   `data-web-shell-*` hooks, aria labels, and refs (`asideRef`, home trigger
   ref). `WebShellSidebar` re-exports `SIDEBAR_RAIL_WIDTH` from
   `sidebar-core/sidebarWidth` for existing consumers (`App.tsx`).
4. **State ownership.** Width state, drag teardown, rail height measurement,
   and the navigation-hint state move into sidebar-core because they are pure
   interaction mechanics. `moreOpen`, `homePreviewOpen`, collapse preference,
   and mobile open/close stay with the host because navigation policy
   (`openNavigation`, column restoration) depends on them.
5. **Theme toggle side effects stay with the host.** The shared footer flips
   Dark↔Light and calls `onThemeChange`; the Daemon caller additionally closes
   the More popover, exactly as before.

## Constraints

- `sidebar-core/**` must not import `@qwen-code/sdk`, `daemon-react-sdk`, or
  any `daemon/` module (value or type, static or dynamic); enforced by
  `sidebar-core/boundary.test.ts` with a negative-control fixture.
- No `managedMode` (or equivalent backend-mode) branch in shared views.
- Shared views may use backend-free client infrastructure: `i18n`,
  `brandContext`, `themeContext`, `components/ui/popover`, and the pure
  `mobile-sidebar-layout` hint predicate.

## Risks

- The rail overflow math is sensitive to measured height; a regression would
  surface as entries disappearing into More early/late. Covered by unit tests
  with stubbed rail heights and by the existing rail E2E specs.
- Drag persistence semantics (container cap vs window preference) are subtle;
  the hook keeps the original branches verbatim and is covered by dedicated
  unit tests including the capped-container and RTL arms.
- The inherited red in `WebShellSidebar.current-session-delete.test.tsx`
  (4 selection/bulk-delete cases) exists at the base commit as well (verified
  by a base-arm run); it is unrelated to S3 and left untouched.

## Validation

- `sidebar-core` unit suite: 8 files / 44 tests (width helpers, resize hook
  incl. collapse-by-drag/click/cancel/RTL/container-cap/window-shrink, shell
  attributes/ref/resize surfaces, collapse button, header brand fallbacks,
  footer theme/settings/custom items/slots, rail overflow/hint/settings,
  boundary guard with negative control).
- Regression: `WebShellSidebar.*` family + `chat-core/boundary.test.ts` +
  `App.custom-sidebar.test.tsx` — 26 files, 645 passed / 4 inherited red
  (base-arm verified). Adjacent navigation suites — 8 files / 298 passed.
- `npm run build --workspace=@qwen-code/web-shell`, repository `npm run
typecheck` (all workspaces green), targeted ESLint (0 errors/0 warnings) and
  Prettier (clean), and `build:managed-host` (green). The `web-templates`
  document-runtime byte warning observed during the rebuild is inherited: the
  transcript bundle contains no sidebar code (zero sidebar markers in
  `dist/transcript.js`), and the size stays under the hard cap.
- Browser acceptance: 26/27 chromium E2E tests green across the
  navigation-rail, footer-overflow, minimal-navigation, and workspace-sidebar
  suites on a dedicated this-worktree dev server. The single failure
  (`navigation-rail.spec.ts:503`, composer click never stabilizes) reproduces
  identically on the base commit (base-arm verified) and is inherited.
  Details in `.qwen/e2e-tests/shared-sidebar-shell.md`.

## Acceptance criteria

- Daemon sidebar renders the same DOM/attributes/classes as the base commit
  for the shell regions; collapse, drag-resize, rail More/overflow, theme
  toggle, and brand fallback behave identically.
- `sidebar-core` passes its boundary guard; `managed-host` graph stays
  daemon-free.
- No changes outside the owned surface (verified by diff audit).

## Follow-ups

- S7: mount the shared shell in the Managed-only entry with a Managed
  controller; add capability gating and dual-entry visual regression.
- S2/S4–S6 slices (workspace grouping, Managed adoption, search/archive,
  backend capabilities) remain separate.
