# Shared Sidebar Workspace Group (sidebar-core S2)

[简体中文](shared-sidebar-workspace-group.zh-CN.md)

Status: implemented locally in worktree `sidebar-core-workspace-1228ca`
(base `2b7e9e899d7`); not committed. Verification results are recorded in the
Validation section.

## Problem

The daemon sidebar (`components/sidebar/WorkspaceSection.tsx`) and the managed
navigation (`components/managed/ManagedWorkspaceNavigation.tsx`) each render
their own workspace group: a folder header with a name and tooltip, an
expand/collapse toggle persisted to `localStorage`, a search-forced open
state, a session body, an empty notice, and a "show more" affordance. The two
implementations duplicate the same interaction and accessibility wiring while
sharing only CSS. A fix on one side (keyboard semantics, persistence, empty
state) silently drifts from the other.

This is slice S2 of the `sidebar-core` unification plan (S1 shared session
row, S2 workspace group, S3 sidebar frame, S4 managed adoption, S5
search/archive, S6 backend capabilities). S2 does not depend on the
uncommitted S1 work.

## Current state

- `WorkspaceSection.tsx` (daemon, ~1700 lines) owns catalog queries, grouping,
  session trees, content search, git polling, overview tooltips, selection
  mode, and the group shell. Its expansion state machine supports controlled
  expansion, expansion requests, auto-expand keys, and a temporarily
  collapsed state whose body stays mounted but hidden.
- `ManagedWorkspaceNavigation.tsx` (managed) owns workspace cursor paging,
  provider-scoped storage keys, capability-gated header actions (new task,
  artifact library), and a per-group expansion state with a selection reveal
  effect.
- Both persist expansion through `components/sidebar/workspaceExpansion.ts`
  and style the group with `WorkspaceSection.module.css`.

## Goals

- One neutral workspace group view under `client/sidebar-core/` genuinely
  shared by both consumers: header/title, expand/collapse, search-forced
  opening, empty state, and the show-more display.
- Session rows stay host-rendered and enter the shared view as `children`.
- Zero intended behavior change for either entry (daemon web shell, managed
  standalone/dual-track/host-embedded).

## Scope boundaries

Changed:

- `packages/web-shell/client/sidebar-core/WorkspaceGroup.tsx` (new)
- `packages/web-shell/client/sidebar-core/ShowMoreButton.tsx` (new)
- `packages/web-shell/client/sidebar-core/WorkspaceGroup.test.tsx` (new)
- `packages/web-shell/client/sidebar-core/boundary.test.ts` (new)
- `packages/web-shell/client/components/sidebar/WorkspaceSection.tsx`
- `packages/web-shell/client/components/managed/ManagedWorkspaceNavigation.tsx`
- This design pair.

Not changed: `WebShellSidebar.tsx`, `App.tsx`, `ManagedSessionsPage.tsx`,
`ManagedAgentWebShell.tsx`, Java code, public CSS, `workspaceExpansion.ts`,
and the chat-core boundary gate. `WorkspaceSection`'s public props are
unchanged, so all existing callers (sidebar live view, fan-out host projects)
keep their contracts.

## Proposed solution

### `WorkspaceGroup` (neutral view)

Renders the group skeleton both hosts had duplicated:

- `div.section` (host data attributes via `sectionProps`) → `div.headerRow`
  (host classes/events via `headerRowProps`) → `button.header` with
  `aria-expanded`, optional `disabled`, and `dragHandleProps`.
- Default header content: folder open/closed icon (14px, strokeWidth 1.4,
  `aria-hidden`) plus `span.name` with the label and tooltip title. Hosts with
  bespoke header content (daemon chevron, remote badge, execution/trust
  badges, live-view header) pass `renderHeader(open)`.
- Body `div.sessions` mounted while open, containing `children`, the empty
  state, and the show-more button. `bodyHidden` keeps it mounted with
  `display: none` (daemon temporarily-collapsed). `wrapHeader` wraps only the
  header row so the daemon details tooltip trigger keeps its exact scope.

Expansion contract:

- Uncontrolled (managed): internal state seeded from
  `readWorkspaceExpanded(storageKey)`; toggling writes
  `writeWorkspaceExpanded(storageKey, next)`. The host scopes `storageKey`
  (managed uses `JSON.stringify(['managed', provider.storageKey, id])`), so
  storage isolation stays a host responsibility.
- Controlled (daemon): `expanded` wins; toggling only calls
  `onExpandedChange(next)` and never writes storage. The daemon keeps its own
  state machine (expansion requests, auto-expand keys, storage re-read,
  preview-count resets) because those concepts are daemon-specific.
- `searchActive` forces the body open without persisting; toggling still
  flips the persisted base.
- `revealWhen` expands without persisting whenever it becomes true;
  `revealKey` re-runs the reveal while `revealWhen` stays true (managed
  passes `sessionId`, preserving the original effect's re-expand on selection
  moves within the group).
- `headerOpen` overrides the header's open state (aria/icon/renderHeader
  argument) when it differs from the body's: the daemon passes
  `expanded && !temporarilyCollapsed`, so a search-forced body does not flip
  the daemon header aria, while managed (no override) keeps aria in sync with
  the search-forced open — both exactly as before.

Empty state: `isEmpty` + `emptyLabel` render the standard `div.empty`
paragraph; `emptyNode` replaces it (daemon `hideHeader` large-icon `Empty`).
The host computes `isEmpty` (daemon: no visible sessions, no grouped members,
no pending session, no first-page loading flash, no load error).

### `ShowMoreButton` (shared pagination display)

One `type="button"` affordance with `label`, `onClick`, `disabled`,
`ariaLabel`, and an optional host `className`. Without a className it uses
the shared ghost look (`buttonVariants({ variant: 'ghost' })`); the daemon
passes its `showAllSessions` class. Pagination logic stays per host: daemon
preview-count expansion inside the group body, managed cursor paging at the
navigation level.

### Consumer wiring

- `WorkspaceSection` passes its default header content as `renderHeader`,
  its selection-toggle/header-actions node as `headerActions`, its hover/focus
  handlers and self-click toggle as `headerRowProps`, the details tooltip as
  `wrapHeader`, and the grouped/channel/direct session JSX as `children`.
  The empty condition and show-more configuration are computed where the old
  ternary lived; the direct-list show-more button moved into the `showMore`
  prop with identical gating.
- `ManagedWorkspaceGroup` delegates shell, expansion, persistence, and empty
  state to `WorkspaceGroup`, passing the original `ManagedSessionNavigationRow`
  rows as children and the capability-gated action buttons as `headerActions`.
  The navigation-level load-more button renders through `ShowMoreButton`.

## Design decisions and rationale

- **Controlled/uncontrolled split instead of one state machine.** The daemon
  expansion machine (expansion requests, preference-gated auto-expand,
  temporary collapse) and the managed selection reveal are genuinely
  different; merging them would add props one host never sets. The shared
  view owns the interaction mechanics and the uncontrolled persistence; the
  daemon keeps orchestration it alone needs.
- **`renderHeader` escape hatch for the daemon header.** The daemon's chevron,
  remote badge, and trust/execution badges are host customizations; the
  shared default header serves the managed shape. This mirrors the existing
  `renderHeader` contract embedders already use.
- **No UI duplication.** The shared view imports the existing
  `WorkspaceSection.module.css`; no new CSS and no public CSS edits.
- **Boundary.** `sidebar-core` imports no SDK/daemon module and no managed
  provider, and never branches on `managedMode`. A new
  `sidebar-core/boundary.test.ts` pins zero daemon imports (static, dynamic,
  type-only) with a negative control, and pins both consumers to the shared
  view by resolved import path. The existing `chat-core/boundary.test.ts`
  managed-host graph walk continues to cover the transitive path.

## Constraints

- Managed host zero-daemon-dependency boundary must stay green.
- Storage keys, provider scoping, and capability gates unchanged.
- Accessibility unchanged: `aria-expanded` semantics per host, button
  semantics, disabled states, tooltip trigger scope, drag handle forwarding.
- No changes to `WebShellSidebar`, `App`, `ManagedSessionsPage`,
  `ManagedAgentWebShell`, Java, or public CSS.

## Risks

- The shared view's prop surface is wide because it preserves two hosts'
  behaviors; every prop has a real consumer (daemon or managed), pinned by
  the shared tests.
- Two presentational deltas, both intentional and covered: the managed group
  empty notice changes from `<p>` to the shared `<div>` (same class, same
  text), and the managed load-more button loses the ui `Button`'s
  `data-slot`/`data-variant`/`data-size` attributes (no CSS or test consumes
  them; classes are identical via `buttonVariants`).
- The daemon header aria intentionally excludes search-forced opening while
  managed includes it; the `headerOpen` override preserves both. A future
  unification of that asymmetry is out of scope.

## Validation plan

1. Shared view unit tests (`sidebar-core/WorkspaceGroup.test.tsx`):
   persistence, storage isolation, search-forced open, controlled mode,
   reveal/re-reveal, headerOpen override, disabled, hideHeader, renderHeader,
   empty states, show-more, headerRowProps/sectionProps/wrapHeader,
   bodyHidden, drag handle, renderBody.
2. Existing consumer suites: `WorkspaceSection.test.tsx`,
   `WorkspaceSection.session-tree.test.tsx`,
   `ManagedWorkspaceNavigation.test.tsx`, `WorkspaceHostProjects.test.tsx`,
   `ManagedSessionsPage.test.tsx`, sidebar workspace-removal suite.
3. Boundary gates: `sidebar-core/boundary.test.ts` and
   `chat-core/boundary.test.ts` (managed-host graph).
4. Repo build + typecheck; `build:managed-host`.
5. Real-browser Chromium verification against a private-port dev server:
   daemon multi-workspace scenario (title/tooltip, collapse persistence,
   empty workspace, five-row preview + "Show 2 more", details tooltip) and
   managed fixture (group header, session row children, empty state, cursor
   load-more, provider-scoped collapse persistence). Evidence screenshots in
   `.qwen/e2e-tests/sidebar-core-workspace-group-evidence/`.

## Acceptance criteria

- Both consumers render through `WorkspaceGroup`; the managed load-more and
  daemon session show-more render through `ShowMoreButton`.
- All suites above green; boundary gates green; build/typecheck green.
- Real-browser runs confirm unchanged interactions on both entries.
- No file outside the declared scope is modified.

## Open questions

- Whether the daemon/managed header-aria asymmetry during search should be
  unified in a later slice (S3/S4) — deliberately not decided here.

## Validation results

All counts below were produced on Node v22.23.4 (the `.nvmrc` baseline) in
this worktree on 2026-12-12; the host default Node 26 reproduces a known
jsdom `localStorage` baseline failure and was not used for any count.

- Unit batch 1: 7 files / 155 tests, 0 failures — `WorkspaceGroup.test.tsx`
  19, `sidebar-core/boundary.test.ts` 3, `WorkspaceSection.test.tsx` 87,
  `WorkspaceSection.session-tree.test.tsx` 4,
  `ManagedWorkspaceNavigation.test.tsx` 23, `WorkspaceHostProjects.test.tsx`
  13, `chat-core/boundary.test.ts` 6. Per-file counts verified against junit.
- Unit batch 2: 3 files / 469 tests, 0 failures — `ManagedSessionsPage`,
  `WebShellSidebar.workspace-removal`, `rtl-title-marquee.css`. Cumulative
  10 files / 624 tests.
- Lint: `oxlint packages/web-shell` 0 warnings / 0 errors; scoped ESLint on
  the six changed/added source files passes. Typecheck: web-shell
  `tsconfig.json`, `tsconfig.e2e.json`, `tsconfig.type-tests.json` pass, and
  the repo-wide `npm run typecheck` passes after the final build.
- Build: repo-wide `npm run build` exits 0; `build:managed-host` exits 0.
  (A typecheck run started mid-build failed on sibling `dist/` outputs that
  did not exist yet — `web-templates` exports and web-shell self-types; both
  disappeared once the build finished, confirming a build race, not a code
  defect.)
- Real browser (Chromium, private port 5197, ownership verified by served
  content): daemon arm passed — header label/title, five-row preview plus
  `Show 2 more`, collapse/expand persistence under the workspace id, empty
  workspace notice, details tooltip on hover. Managed arm passed — group
  header with the original session row as children, `Load more Workspace`
  cursor paging to a second workspace with the empty notice, provider-scoped
  collapse persistence. Six evidence screenshots in
  `.qwen/e2e-tests/sidebar-core-workspace-group-evidence/`; the plan and
  harness notes live in `.qwen/e2e-tests/shared-sidebar-workspace-group.md`.
- Search-forced opening is unit-covered on both hosts (the daemon live
  sections receive no sidebar search query and the managed home layout has
  no title-search input); mobile/WebKit legs are left to CI.
