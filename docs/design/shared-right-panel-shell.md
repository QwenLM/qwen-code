# Shared Right-Panel Shell for Managed and Daemon Web Shell

[English](shared-right-panel-shell.md) | [简体中文](shared-right-panel-shell.zh-CN.md)

Status: landed in `main` via #20197 (squash `24ca329d1ad3`, 2026-12-13). S1 of the
Managed/Daemon UI unification initiative; stacked slices rebase onto `main`.

## Problem statement and current state

The Daemon Web Shell renders its right-hand panel through
`packages/web-shell/client/components/artifacts/ArtifactPanel.tsx`: a tabbed
container with an add menu, an empty state, docked/drawer/fullscreen layout,
and per-session tab state owned by `App.tsx`. The Managed experience (both the
unified Web Shell's managed mode and the standalone `ManagedAgentWebShell`,
which both render `ManagedSessionsPage`) instead opens tool results as a modal
`ManagedToolResultPanel` dialog. The two surfaces share no container code, so
menu, tabs, empty state, layout, and mobile behavior must be maintained twice,
and Managed users get a different interaction model from Daemon users.

`ArtifactPanel` cannot be rendered directly in Managed: it calls
`useWorkspace()` / `useConnection()` from the daemon React SDK and
`useDaemonTargetOptional()` at the top level, and the standalone Managed entry
deliberately creates no daemon workspace/session context. Faking those
contexts would couple Managed to the Daemon protocol, which the initiative
forbids.

## Goals

- One backend-agnostic right-panel container UI shared by Daemon and Managed:
  tab strip, add menu, empty state, docked/drawer/fullscreen layout, header
  actions, and the mobile drawer interaction.
- Both Managed entries consume the container with the existing tool-results
  capability as the first tab.
- A documented extension contract so slices S3–S8 (trajectory, usage & time,
  context usage, tool results & artifacts refinement, tasks & subagents,
  terminal) each plug in through their own module without touching the shared
  wiring.
- Session isolation: a session's tabs are never shown for another session.

## Non-goals and scope boundaries

- No change to the Daemon experience. `App.tsx` wiring, per-session state,
  persistence, resize, split view, and fullscreen behavior stay as they are;
  `ArtifactPanel` keeps every daemon-specific behavior and renders the same
  DOM through the shared shell.
- No change to `ManagedToolResultPanel.tsx` internals (owned by S6). The
  dialog component stays in the tree; `ManagedArtifactContent` and
  `ManagedToolResultSummary` remain exported and are reused as-is.
- No change to the left sidebar, `ManagedTaskPanel`,
  `ManagedArtifactLibraryPage`, or any daemon API. Managed keeps its neutral
  provider (`ManagedToolResultReader`) and its auth/tenant isolation; no
  fallback to Daemon endpoints.
- No fake data. The tab renders only what the Managed reader returns.
- No new i18n keys: the container reuses `common.rightPanel`, `rightPanel.add`,
  `artifact.closeTab`, and the tab reuses the existing `managed.result.*`
  catalog entries in every language.
- No persistence of Managed tabs across reloads and no tab carry-over across
  session switches in this slice; Managed keeps its existing
  close-on-session-switch semantics (see Design decisions).

## Proposed solution

### 1. `components/right-panel/RightPanelShell.tsx` (new)

The container chrome is extracted from `ArtifactPanel` into a shared,
backend-agnostic component. It imports only `useI18n`, shared UI primitives
(`DropdownMenu`, `Skeleton`), `measureSessionTitleScroll`, and the existing
`ArtifactPanel.module.css` (no CSS duplication). It never calls daemon hooks.

Inputs (all generic):

- `tabs: RightPanelTabDescriptor[]` — `{ id, title, icon?, iconClassName? }`;
  the host resolves titles and icons. A tab without an icon renders no icon
  slot (the Daemon `session` tab behavior).
- `activeTabId`, `onSelectTab`, `onCloseTab`.
- `menuEntries: (RightPanelMenuItem | RightPanelMenuSeparator)[]` — the add
  menu; rendered only when an active tab exists and entries are non-empty,
  matching the current `showAddMenu` rule.
- `emptyActions: RightPanelEmptyAction[]` — `{ key, icon?, title?, hint?,
disabled?, busy?, testId?, chevronStrokeWidth?, onSelect?, node? }`; `node`
  lets a host replace one action with custom markup (the Daemon side-task hover
  dropdown) while keeping the shared button shape for everything else.
- `headerLeading?`, `banner?`, `explain?` ReactNode slots for host-specific
  header buttons, the connection banner (rendered only in fullscreen/drawer,
  as today), and the task-explanation block.
- `variant` (`docked` | `drawer`), `fullscreen`, `onToggleFullscreen`,
  `tabpanelAccessibility?`, `panelWidth`, `onClose`, `bodyClassName`,
  `restoring`, and `children` (the tab content). With no tabs it renders the
  restoring skeleton or the empty actions, exactly as `ArtifactPanel` does
  today.

### 2. `ArtifactPanel.tsx` delegates its chrome

The aside/header/tab-strip/add-menu/empty-state JSX is replaced by
`<RightPanelShell …>`. The per-kind tab icon chain becomes a local helper that
produces the descriptor `icon`; menu entries and empty actions are built from
the existing `show*` flags with the same separator conditions; the side-task
hover dropdown is passed as the `node` of its empty action. All tab content
rendering, daemon hooks, and callbacks stay in `ArtifactPanel`. The rendered
DOM is unchanged.

### 3. `components/managed/ManagedRightPanel.tsx` (new composition module)

The Managed consumer of the shell. Props: `reader`, `provider`,
`capabilities?`, `running`, `sessionId`, `clientId`, `initialItemId?`,
`openRequestId?`, `onClose`, `restoreFocus?`, `floating?`, `interactive?`.

- Tab state lives in the composition, keyed by the mounted session. S1
  registers exactly one tab contribution: tool results. Opening a specific
  item opens a tab scoped to that item (labelled with its scope suffix so
  multiple open scopes remain distinguishable); the header entry opens the
  all-outputs tab. Within a layout, each open tab's content stays mounted
  (hidden while inactive) so switching tabs preserves pagination and selection
  without re-fetching (switching between docked and drawer variants or across
  a drawer `interactive` dip preserves the tab strip while remounting the
  shell's body). Closing the last tab leaves the panel open on the shared
  empty state (a deliberate S1 Managed choice so the user can pick another
  panel from the empty state without reopening; Daemon closes the panel
  instead); the header close button closes the panel and restores focus.
- The add menu and empty state are derived from the registered contributions,
  so a future slice adding a contribution automatically gets its menu entry
  and empty action.
- Layout mirrors Daemon: docked at `useIsLargeScreen('(min-width: 1001px)')`
  (the same breakpoint `App.tsx` uses), vaul drawer below it with the same
  width (`min(520px, 100vw - 16px)`), RTL direction, fullscreen expansion,
  IME-safe Escape, Escape-shrinks-fullscreen, focus restore, and an sr-only
  drawer title. Fullscreen state is local to the composition and resets when
  the panel docks (the docked fullscreen toggle is Daemon App-level portal
  machinery, out of S1 scope; the shell already supports it for later
  slices). A `floating` prop forces the drawer even on large screens; the
  page sets it while the wide task panel owns the dock, so the two panels
  never squeeze the chat column (the same choice Daemon makes for split
  view).
- The initial tab opens on mount, when the requested scope changes, or when
  the host increments `openRequestId` (so re-clicking the same item or Outputs
  re-focuses or reopens its tab after the user switched tabs or closed it),
  guarded by a ref on `{ itemId, requestId }` so a lazy i18n catalog rebuild
  (which changes `t` and therefore the tab-opening callback) cannot yank the
  user's active tab back.

### 4. `components/managed/ManagedToolResultsTab.tsx` (new, first consumer)

Tab content for the tool-results contribution. It orchestrates the existing
`ManagedToolResultReader` (list artifacts / get result / paging / refresh /
error surfacing) and renders the existing exported presentational components
`ManagedToolResultSummary` and `ManagedArtifactContent` unchanged. It reuses
the dialog's i18n keys and information architecture (summary, preview,
artifact selector, paged content, load more) in a vertical panel layout.
`ManagedToolResultPanel.tsx` itself is not modified; S6 owns its evolution.

### 5. `ManagedSessionsPage.tsx` wiring

The dialog render is replaced by `ManagedRightPanel`. Existing triggers are
kept: the chat-header right-panel toggle, the Outputs button, and
`openResult(itemId)` from tool calls. `outputTarget` remains the open/close
and initial-item carrier; the existing reset effects (provider/session change,
capability loss) are unchanged, so the panel closes on session switch and a
tab can never borrow another session's data. Docked, the panel is a grid
sibling with its own column (added only at the dock breakpoint); below it the
composition renders its own drawer. The `ManagedToolResultPanel` import is
removed from this page; the component file stays for S6 and its
`ManagedArtifactContent` export still serves `ManagedTaskPanel` and
`ManagedArtifactLibraryPage`. While the wide task panel is open the page
passes `floating`, so the right panel overlays instead of adding a fourth
grid column.

`App.tsx` only imports the two shared drawer class constants
(`RIGHT_PANEL_DRAWER_WIDTH_CLASSES` and
`RIGHT_PANEL_DRAWER_FULLSCREEN_CLASSES`) from `RightPanelShell.tsx` so Daemon
and Managed drawer geometry cannot drift; Daemon wiring, rendered classes, and
behavior are unchanged, and managed mode gets the panel through
`ManagedSessionsPage`.

## Extension contract for S3–S8

Each slice owns its data layer and tab content in its own module and adds
exactly one contribution to the list in `ManagedRightPanel.tsx` (one import
plus one array entry — the only shared-file edit allowed per slice):

```ts
// Exported from ManagedRightPanel.tsx so a slice can type its contribution
// object in its own module and import it here.
export interface ManagedRightPanelContribution {
  kind: string; // stable tab kind, e.g. 'trajectory'
  title: string; // resolved i18n title
  hint: string; // resolved i18n empty-state hint
  icon: ReactNode; // tab icon node
  tabId: (itemId?: string) => string; // namespaced tab id factory
  render: (tab: ManagedRightPanelTab, host: ManagedRightPanelHost) => ReactNode;
}

export interface ManagedRightPanelHost {
  reader: ManagedToolResultReader; // tool-results reader (S1 consumer)
  provider: ManagedAgentProvider; // neutral Managed provider for other slices
  capabilities?: ManagedAgentSessionSummary['capabilities']; // session flags
  running: boolean; // session running state, for polling cadence
  sessionId: string;
  clientId: string;
}
```

Gating is expressed by conditionally including the entry in the contributions
list, e.g. `...(provider.getTranscript ? [trajectoryContribution] : [])` or
`...(capabilities?.diagnostics && provider.diagnostics ? [usageContribution] : [])`,
and any gating input must join the list's `useMemo` dependencies. Rules:

- Gate on capabilities/provider fields, never on `managedMode`-style host
  checks; an unavailable contribution adds no new tab, menu entry, or empty
  action (retiring an already-open tab when a contribution leaves the list
  mid-session lands in stacked S4 via `visibleTabs`, as noted under Open
  questions). Follow the existing convention: an optional provider reader
  (like `provider.toolResults`) plus the session capability flag when the
  backend advertises one (like `capabilities.artifacts`).
- Tab ids are namespaced by kind and session-scoped; the composition remounts
  per session, so contributions never see another session's state.
- Contributions must not call daemon APIs or import daemon React SDK hooks;
  data comes from `host.provider` / `host.reader`.
- No placeholder entries are added ahead of time; the list contains only
  landed consumers (S1: tool results). Each slice lands its own single entry
  together with its module.

## Design decisions and rationale

- **Extract, don't copy.** The shell is the single implementation of the
  container chrome; `ArtifactPanel` delegates to it, so Daemon and Managed
  cannot drift. Importing the existing CSS module avoids a second copy of the
  styles.
- **Shell stays daemon-free.** All daemon hooks remain in `ArtifactPanel`;
  the shell takes ReactNode slots for the banner/explain/leading actions.
  This is what lets the standalone Managed entry render it without daemon
  context.
- **Generic menu/empty descriptors with a `node` escape hatch.** The Daemon
  side-task hover dropdown is intricate; keeping it as a host-rendered node
  preserves its behavior byte-for-byte while every standard action shares the
  shell's button.
- **Managed keeps close-on-session-switch.** Daemon carries per-session tab
  state across switches (LRU 20, persisted). Replicating that in Managed
  would change more behavior than S1 needs; the existing reset already
  guarantees isolation. Carry-over/persistence is a follow-up for the
  initiative, not a regression.
- **Managed bounds mounted keep-alive tabs at 20 (in-session LRU).** Every open
  tab body stays mounted, so a long session could otherwise accumulate artifact
  lists and paged bytes without bound. Past 20 open tabs the least-recently-used
  inactive tab is evicted; the active tab is never evicted. Recency is touched
  on open (including a host re-open of an already-open tab), on select, and when
  closing the active tab activates a neighbour. Recency lives in a
  `setBoundedMapEntry` map whose insertion order is recency order, and eviction
  happens outside the state updater so the updater stays pure. This is the
  in-session analogue of Daemon's cross-session LRU 20 and adds no cross-session
  carry-over.
- **The docked grid drops the sidebar track for home/gateway.** The sidebar grid
  child renders null in home and gateway modes, so the docked right-panel
  template uses two tracks there — the same rule the floating branch already
  applies. A three-track template would crush the conversation into the
  180–240px sidebar track in the standalone gateway entry.
- **One tab per scope, not per artifact.** S1 opens a tool-results tab per
  scope (`all` or an item id), matching the dialog's semantics; richer
  per-artifact tab behavior belongs to S6.
- **Empty actions get `min-width: 0`.** Grid items default to
  `min-width: auto`, so a long nowrap hint (the Managed outputs description)
  pushed the chevron out of the panel instead of ellipsizing. The shared
  `.emptyAction` rule now allows shrinking; Daemon hints that already fit
  render unchanged. Witnessed by an E2E assertion that the empty row stays
  inside the panel and the chevron stays in the viewport.

## Constraints

- Managed auth and tenant isolation are untouched: the reader carries
  `clientId`/credentials exactly as the dialog did.
- No change to Daemon DOM, classes, test ids, or keyboard behavior; the
  existing `ArtifactPanel` test suite is the regression gate.
- The docked Managed column only exists at ≥1001px; below it the drawer is
  the only surface, so narrow layouts never gain a third permanent column.

## Risks

- Chrome extraction could subtly change Daemon DOM. Mitigation: the existing
  `ArtifactPanel.test.tsx` suite plus a before/after DOM comparison of the
  rendered panel in the E2E harness.
- The new tab orchestration resembles the dialog's; divergence is possible
  until S6 unifies them. Mitigation: shared presentational exports and shared
  i18n keys; the dialog remains the reference for S6.
- Drawer focus/Escape handling is re-implemented for Managed (the Daemon
  wrapper is entangled with daemon state). Mitigation: mirror the generic
  parts (IME guard, fullscreen shrink, genuine-open autofocus, close-only
  focus restore) and cover them in unit tests and mobile E2E.

## Validation plan

- Unit: new `RightPanelShell.test.tsx` (tab strip, menu, empty state,
  skeleton, slots, variants); new `ManagedRightPanel.test.tsx` (tab lifecycle,
  session isolation, menu/empty derivation); new
  `ManagedToolResultsTab.test.tsx` (list/selection/paging/refresh/error
  shapes). Existing `ArtifactPanel.test.tsx` and
  `ManagedSessionsPage.test.tsx` must pass.
- Build/typecheck/bundle at the repo root; web-shell typecheck.
- E2E (real Chromium, desktop + mobile viewports, private dev-server port):
  baseline capture on the base commit (dialog), then after the change
  (docked panel with tab on desktop, drawer on mobile), screenshots for the
  PR. Daemon right-panel regression check in the same harness.

Verified results (Node 22.23.4, worktree at base `2b7e9e899d7` plus this
change):

- Unit: 517/517 across `RightPanelShell`, `ManagedRightPanel`,
  `ManagedToolResultsTab`, `ArtifactPanel`, `ManagedSessionsPage` suites
  (includes 25 new cases; the ArtifactPanel suite is the Daemon gate).
- Browser: baseline dialog captured on the reverted page (2/2); after the
  change, desktop docked + empty-state + session-isolation 2/2 and mobile
  drawer 1/1 (Pixel 7 emulation; host WebKit cannot run, left to CI);
  Daemon `web-shell.artifact-layout` 2/2 (en, zh-CN).
- Repo root `build`, `bundle`, `typecheck` and web-shell's three tsconfigs
  pass; oxlint and targeted ESLint clean.

## Acceptance criteria

- Daemon right panel renders and behaves identically (existing tests green,
  DOM unchanged).
- Both Managed entries open tool results in the shared container: docked with
  a tab strip on desktop, drawer on mobile; empty state after closing the last
  tab; the empty-state action reopens it.
- Switching sessions never shows another session's tabs or data.
- `ManagedToolResultPanel.tsx` and the left sidebar are untouched; `App.tsx`
  only imports the two shared drawer class constants with identical output.
- Bilingual design doc and E2E report accompany the PR.

## Open questions

- Whether Managed should eventually carry tabs across session switches like
  Daemon (initiative follow-up, not S1).
- S6 may retire the dialog once the tab reaches parity; the unused
  `ManagedToolResultPanel` export is left for that slice to decide.
- Integration follow-up (after S6 lands, per the S1→S6 merge batch order):
  replace `ManagedToolResultsTab`'s reader orchestration with S6's embeddable
  `ManagedToolResultContent` (same props, `onClose` omitted so the shell's tab
  close is the only close affordance), deleting the duplicated
  list/selection/paging/refresh logic. Until S6 merges, S1 keeps its own tab
  body so this PR does not depend on an unmerged slice. Verified against S6
  head `889b096b7f8`: the content component keeps the refresh row, the summary,
  and the `data-managed-output-bytes` anchor the E2E asserts; S1's existing
  imports (`ManagedArtifactContent`, `ManagedToolResultSummary`) remain valid
  there.
- Container evolution lands through the stacked consumer PRs, not this PR:
  S4 #20203 (compliant line `276a917d882`, rebased on this head) carries
  `reader` optional, the registration-time gates for tool-results/usage, the
  page `rightPanelAvailable` derivation (artifacts/toolResults OR
  diagnostics with the signals parity), and the `visibleTabs` derivation that
  retires an open tab when its contribution leaves the list mid-session; S5
  #20207 then adds only `initialKind`, `compression`, `contextRevision`,
  `outputTarget.kind`, the context contribution, and the composer
  context-usage rewiring. Each slice rebases on the previous one so the
  container delta stays single-sourced; the `available?(host)` predicate was
  rejected in favour of registration-time conditional spread plus
  `visibleTabs`. S4's stale PR head `a9b2a342a56` (pre-`capabilities`/`running`
  base, deleted `running` test props) must be replaced by the compliant line
  before merge.
