# Session tree for derived sub-sessions in the Web Shell sidebar

[English](web-shell-sidebar-session-tree.md) | [简体中文](web-shell-sidebar-session-tree.zh-CN.md)

## Problem and current state

A session can spawn derived sessions through `create_sub_session` (the `agent`
tool's background path, side tasks, isolated scheduled-task dispatch). Each
derived session is a full top-level session: it persists its own transcript,
appears in the daemon session list, and carries its spawner's id in
`parentSessionId`. Nesting is capped at one level, so the lineage is always a
two-level tree.

The sidebar does not render that lineage. Three surfaces behave differently:

| Surface                   | Derived sessions | Shape                                                     |
| ------------------------- | ---------------- | --------------------------------------------------------- |
| Projects / workspace list | shown            | Flat rows interleaved with their parents                  |
| Organized group view      | shown            | Flat rows, `groupId: null` lands them in Ungrouped        |
| Recent sessions           | hidden           | `sortRecentSessions` skips any row with `parentSessionId` |

Measurement against a running daemon (`/Users/wenshao/git/qwen-code`, 396
persisted sessions) shows one parent with eight derived sessions
(`🧵 codex-tools`, `🧵 codex-ide-research`, ...) rendered as eight sibling rows.
The parent label gives no hint that these rows are its children, and a burst of
derived sessions pushes unrelated sessions out of the five-row preview
(`SIDEBAR_SESSION_PREVIEW_LIMIT`).

## Goals

- Render derived sessions under their parent in the workspace list, one
  indentation level, collapsed by default.
- Keep the parent row's own affordances (open, rename, pin, archive, delete)
  unchanged.
- Make collapsed children stop consuming the ten-row preview budget.

## Scope boundaries

In scope: every session list the sidebar renders — the primary workspace list
and the grouped views, which `WebShellSidebar` renders itself, plus the secondary
workspace lists `WorkspaceSection` renders, including their organized group
sections (Ungrouped included) and channel groups.

Out of scope: the Recent sessions section (it deliberately excludes derived
sessions), the Pinned section (a pinned row is an independent reference, not a
tree node), the Archived section, and the standalone-session list. None of them
gains a tree in this change; derived sessions keep their current treatment
there. No daemon, SDK, storage, or protocol change is required: the list
response already carries `parentSessionId`, and the parent filter
(`?parentSessionId=`) is not used by this design.

## Proposed solution

Build the tree in the render layer, from the page the sidebar already holds.

A new pure module `sessionTree.ts` turns a page's session array plus the set of
expanded parent ids into a render sequence:

- A row with no `parentSessionId` is a root at depth 0.
- A row whose `parentSessionId` matches a root in the same page becomes a child
  at depth 1. Children appear only when the parent is expanded.
- Depth 1 is the maximum; a nested parent id cannot occur because the daemon
  rejects nested spawns.
- An ordering rule keeps each child directly after its parent, preserving the
  activity order of the roots.

The parent row gains a chevron whose accessible label carries the number of
children known in the current page. Clicking it toggles that parent only; the
state is stored per workspace and parent session id, so it survives re-renders
and reloads.

Truncation and counting follow top-level roots (`depth === 0`), not raw page
rows or flattened rendered rows: the preview limit, "Show more" remainder, and
each group header's count all count roots, while every child under an expanded
visible root renders alongside it without consuming root budget or changing the
group header count. When the active session (or its auto-expanded parent) sits
beyond the stored preview bound, the effective slice limit widens to include
that root without overwriting the user's stored count.

One case falls back to the flat row: when the parent is not in the list at all —
archived away from the active page, lifted into the Pinned section, filtered into
another group, or outside the loaded page. The child then keeps its own row,
because no other sidebar list would show it: the Archived query only returns
archived sessions, and the Recent section excludes derived sessions. Hiding it
would make a session that still exists unreachable from the sidebar.

Searching expands the matched parents: when a child matches and its parent is in
the filtered result, the parent's children are shown regardless of the stored
toggle, so a matched row is never hidden behind a collapsed parent.

Manually collapsing a search-forced parent while searching applies to the
current hit set only: for a parent that is not already stored-expanded, the
parent is re-forced open when the hit set changes and the dismissal expires
with the search, and a collapse-intent click never _adds_ the parent to the
stored set. A parent already stored-expanded loses that stored entry and stays
collapsed after the search ends, including when its own child is open but
filtered out of the search hit set. That manual collapse also suppresses the
active child's automatic expansion until the active session changes. A
search-only collapse of an unstored parent does not create that session-level
dismissal: it expires when the hit set changes or the search ends. If the open
child and its parent are present in the unfiltered tree, automatic expansion
can then return; other unstored parents return to their normal collapsed
state.

With an active session, session-scoped dismissals retain a set of parent IDs
rather than one slot. Collapsing a stored parent adds its ID without
discarding another stored parent's dismissal, both inside and outside search;
explicitly re-expanding a parent removes only that ID. Changing the active
session clears the set.

The main sidebar's session search currently lives in its own dialog and no
production host passes `searchQuery` to `WorkspaceSection`, so this search-state
contract is carried today by `useSessionTree` and its unit tests.

## Design decisions and rationale

**Render-layer tree, not a daemon change.** The page already carries the lineage
field and the daemon's list contract exposes it on every path. Adding a server
aggregate would duplicate paging, sorting, and merge-live rules for a purely
visual grouping.

**Page-scoped tree rather than on-demand child fetches.** Derived sessions are
typically newer than their spawner, so the parent is usually inside the loaded
preview. A fetch per parent would add one request per row on a list that polls
every ten seconds. The cost of the page-scoped choice is the unanchored case
above, which the fallback rules make explicit.

**One level, because the daemon enforces one level.** `create-sub-session`
rejects a spawn whose caller already has a parent ("nesting is capped at one
level"), so no recursive rendering path is needed.

**Collapsed by default.** Derived sessions arrive in bursts (eight in the
measured case). Expanding by default would recreate today's problem in
indented form.

## Files affected

- `packages/web-shell/client/components/sidebar/sessionTree.ts` (new) and its
  collocated test: tree building, expansion persistence, search overrides.
- `packages/web-shell/client/components/sidebar/useSessionTree.ts` (new): the
  expansion state, persistence, and search overrides both list renderers share.
- `packages/web-shell/client/components/sidebar/WorkspaceSection.tsx`: build the
  sequence for each secondary-workspace render path, pass tree options to
  `renderSession`, count rendered rows.
- `packages/web-shell/client/components/sidebar/WebShellSidebar.tsx`: build the
  sequence for the primary workspace's flat list, grouped sections, and channel
  sections; accept the tree option in `renderSessionRow`, render the chevron and
  the indentation.
- `packages/web-shell/client/components/sidebar/WebShellSidebar.module.css`:
  chevron slot and child indentation.
- `packages/web-shell/client/i18n.tsx`: the chevron's accessible label in both
  languages.

## Risks and constraints

- The children count on a parent reflects only the loaded page. A parent with
  older parents outside the page shows a smaller number than the transcript
  holds. Acceptable: the count labels what the row expands.
- `SessionGroupSection` truncates its children by `Children.toArray`, so a
  collapsed tree must not emit hidden children as elements. This design builds
  only rendered rows.
- `view=organized` rejects `parentSessionId` (HTTP 400), which is why the design
  never fetches children separately.
- Archiving a parent does not imply archiving its children. The archived parent
  leaves the active page, so its still-active children fall back to flat rows
  there and stay openable. The Archived section only carries archived sessions,
  so it does not show them.
- An untrusted secondary workspace keeps its read-only flat list: those rows
  render through a separate path with no hover actions and no chevron.

## Validation plan

Focused unit tests for the pure module cover: flat input without lineage,
parent-child grouping, expansion and collapse, unanchored children in the
default list, unanchored children under search, group-membership splits, and
row-count effects on truncation. Component tests cover the rendered chevron,
indentation, the accessible label, and that the parent's own actions still fire.

Browser verification against a local `qwen serve` uses the measured workspace:
before, eight `🧵 ...` rows sit beside their parent; after, the parent shows one
chevron with eight children collapsed, and expanding reveals the eight indented
rows. The E2E plan and results live under `.qwen/e2e-tests/`.

## Acceptance criteria

- Derived sessions never render as siblings of their parent in the workspace
  list, the organized groups, or channel groups.
- A collapsed parent occupies one preview slot; descendants do not consume the
  preview limit.
- Expanding a parent reveals exactly the children present in the loaded page,
  indented one level, in activity order.
- A content search that matches only a child still shows that child.
- Archiving only a parent leaves its still-active child reachable from the
  sidebar list.
- The Recent, Pinned, and Archived sections keep their current behavior.

## Open questions

None blocking. A later change could replace the page-scoped children count with
an exact count if the daemon ever exposes a child total per summary.

## Follow-up: visual hierarchy, root-based preview, collapsed status rollup, and parent navigation

### Gaps observed after initial landing

1. **Flat-looking expanded rows.** Both parent and child rows shared a single
   `.sessionTreeRow` rule (`padding-inline-start: 40px`) with no depth-1 CSS
   indentation, guide rail, or status-slot shift. Expanded children aligned
   flush with their parent and with any adjacent parent below them.
2. **Preview clipping swallowed expanded children.** Flat lists and
   `SessionGroupSection` sliced rendered rows against
   `SIDEBAR_SESSION_PREVIEW_LIMIT` (5). Expanding a parent in the 5th slot
   flipped its chevron while clipping every revealed child out of view; group
   header counts also jumped when toggling a parent.
3. **Hidden collapsed counts and child attention states.** The child count lived
   only in `title`/`aria-label` (invisible on touch), collapsed parents hid
   child approval/input/error/running/unread states, and the Activity bell
   excluded all unpinned child sessions even when blocked on approval, input,
   or a turn error.
4. **Lost orientation when viewing a child session.** Opening a child session
   via link, composer chip, or URL did not auto-expand its parent in the
   sidebar, and neither `ChatContextHeader` nor `SessionDetailsTooltip` /
   `SessionActionSheet` surfaced a back-to-parent link.
5. **Undersized touch target for the chevron.** `.sessionTreeToggle` stayed at
   `14px × 14px` under coarse pointers / mobile drawers while neighboring row
   actions were enlarged to `36px × 36px`.

### Follow-up design

- **Aligned top-level edges and distinct depth-1 presentation.** Fold the
  expand/collapse chevron into the inline count pill right after the title
  (`[N ▸]` / `[● N ▸]` / `[N ▾]`) instead of placing a separate leading chevron
  before the title. Every top-level session (with or without derived children)
  and its sibling `Show more` / notice rows share the exact `30px` leading text
  axis established by workspace folder headers (`8px` padding + `16px` folder
  icon + `6px` gap) on both desktop and mobile, with `.sessionStatusSlot`
  centered inside the `8..24px` icon column. Parent rows join
  `reserveActionsWidth` so desktop hover actions never slide the toggle under
  the pointer, and touch/mobile rows clear `.sessionMetaSlot` trailing padding
  so the `More` button column aligns across plain, parent, child, and
  marker-bearing rows. Only depth-1 child rows indent further (`44px`), with a
  subtle vertical guide rail painted via `::after` aligned to the parent title's
  leading edge (`31px`, so `.currentSession::before` keeps ownership of the 2px
  primary active-session bar on selected child rows) and trimmed on the last
  child via `data-session-tree-last-child='true'`, a shifted
  `.sessionStatusSlot`, and a slightly softer resting text tone that restores on
  `:hover`, `:focus-visible`, and `.currentSession`. All spacing uses CSS
  logical properties for RTL parity.
- **Root-based preview slicing and group counts.** Add pure helpers in
  `sessionTree.ts` (`countSessionTreeRoots`, `sliceSessionTreeRows`,
  `findSessionTreeRootIndex`, `resolveSessionTreeVisibleRootCount`,
  `resolveSessionTreePreview`) so `SIDEBAR_SESSION_PREVIEW_LIMIT`, "Show more",
  editing-row reveal bounds, active-session reveal bounds, selection-all visible
  sets, and group header counts all count top-level roots (`depth === 0`) while
  keeping every child attached to an expanded visible root intact.
- **Visible child count badge and collapsed state rollup.** Summarize each
  parent's direct children in `sessionTree.ts` in priority order
  (`approval > input > error > running > unread > null`). Render a compact count
  badge on the parent row; when collapsed and a child carries an
  actionable/active/unread state, highlight the badge with a status dot and
  append the status to the toggle's accessible label and tooltip. In
  `activity-model.ts`, let unpinned child sessions that require intervention
  (`isWaitingForPermission`, `isWaitingForUserQuestion`, or `hasTurnError`) pass
  `isActivityEligible` while keeping idle/running/unread children filtered as
  before.
- **Auto-expand active child's parent without polluting storage.** Accept
  `activeSessionId` in `useSessionTree`: when the active session is a child
  whose parent is present in the list, temporarily expand that parent without
  writing to `localStorage`; if the user explicitly collapses it while staying
  on the same child, honor the collapse until `activeSessionId` changes.
- **Touch-friendly toggle target.** Under `@media (pointer: coarse)` and
  `.sidebar.mobileOpen`, size the inline `.sessionTreeToggle` pill to a
  comfortable thumb target (`min-height: 28px; min-width: 38px`) while keeping
  every row's trailing `More` button flush on the same right column.
- **In-chat back-to-parent breadcrumb and details lineage.** Add an optional
  `parentSession` breadcrumb button to `ChatContextHeader` (resolved from
  `currentSessionSummary.parentSessionId` and `peekSessionCatalogSummary`,
  supporting cross-workspace cached lookups) and surface parent/child lineage
  in `SessionDetailsContent` (shared by desktop `SessionDetailsTooltip` and
  mobile `SessionActionSheet`).
- **sessionId index for cached parent lookups.** `SessionCatalogStore`
  `.peekSessionSummary` no longer reads each cached page's session list on
  every lookup: the store keeps a per-sessionId index validated against
  snapshot object identity on each peek, so any code path that replaces a
  snapshot or adds or removes an entry invalidates it without a version
  counter. A warm peek reads zero session rows, but still walks every cached
  page entry once (one entry identity and one snapshot identity comparison) to
  validate freshness — so the cost is linear in cached page entries, not in the
  number of sessions those entries contain.
- **One derivation for workspace facts.**
  `resolveParentNavigationWorkspaceFacts` lives in `SessionTreeControls.tsx`.
  It computes `catalog advertised` and `primaryWorkspaceCwd` from the full
  workspace list (including `kind: 'live'` entries), workspace/connection
  capabilities, and the connected cwd; the chat header, sidebar, and overview
  panel all call it. Its callers still own source acquisition: the header
  and sidebar parent-navigation surfaces use the current workspace's complete
  list, while the overview keeps its connection-first list for its own scope
  and actions. Sharing this derivation does not replace those explicit inputs
  with a global connection catalog. The sidebar and overview each have a
  real-mount test that wraps, rather than stubs, this helper and records its
  call; the chat header path is covered by the App real-mount test asserting
  the raw workspace and connection context passed to `useHeaderParentSession`,
  whose raw-context resolution is exercised against this helper. Replacing a
  caller with a private derivation must turn the corresponding test red. In
  addition to the pre-existing `client/utils/inputHistoryTypes.test.ts` and
  `client/components/dialogs/daemon-status-export.freshness.test.ts`, the
  `tsconfig.type-tests.json` project explicitly includes the five focused
  fixtures: `SessionTreeControls.header-scope.test.tsx`,
  `useSessionTree.search-dismissal.test.tsx`,
  `SessionTreeControls.caller-wiring.test.tsx`,
  `SessionTreeControls.connection-cwd-fallback.test.tsx`, and
  `SessionTreeControls.parent-catalog.test.tsx`. It deliberately excludes
  `AppSessionPrHeader.test.tsx`: importing its shared `app-fixture.tsx`
  exposes unrelated historical transcript, model, pane, and dialog mock errors
  outside this focused gate. The App caller's evidence is its real-mount test
  and runtime private-derivation mutation; neither is presented as full App
  fixture type coverage.

### Additional acceptance criteria

- Depth-1 child rows visibly indent beyond their parent with a guide rail and
  shifted status slot in both LTR and RTL.
- Expanding a parent at the 5th preview slot reveals all of its children
  immediately, and group header counts remain stable on toggle.
- A collapsed parent displays a visible child count badge; when a child needs
  approval, input, hits an error, runs, or has unread completion, the collapsed
  parent badge and accessible label reflect the highest-priority child state.
- Unpinned child sessions waiting for approval/input or hitting a turn error
  appear in Activity attention, while idle/active/unread unpinned children stay
  excluded.
- Viewing a child session auto-expands its parent in the sidebar without
  persisting the auto-expansion, and manual collapse still works.
- A collapse-intent click never adds the parent to the stored expanded set:
  for a parent that was not stored-expanded, the parent is re-forced open when
  the hit set changes and its search dismissal expires with the search. A
  parent that was already stored-expanded loses that stored entry and stays
  collapsed after the search ends, including when its child is open but is not
  in the search hit set. The search-only collapse does not become a
  session-level dismissal; if the open child and its unstored parent are
  present in the unfiltered tree, their automatic expansion can return.
- With an in-preview parent expanded, select-all includes its expanded children
  and excludes the roots kept behind `Show more`, including the primary
  sidebar's separate `sessionsOverride` selection path.
- Repeated cached parent lookups read zero session rows from cached pages and
  only walk the number of cached page entries to validate the index; a replaced
  snapshot yields the latest row while unchanged cached workspaces retain
  their correct lookups, an evicted entry releases the old index
  before subsequent lookups stop yielding its sessions, and a workspace first
  cached later resolves its rows correctly.
- Viewing a child session shows a clickable parent breadcrumb in
  `ChatContextHeader` (and lineage info in session details/action sheet) that
  navigates back to the parent session.
- Touch drawers give `.sessionTreeToggle` an enlarged hit target without
  overlapping the status slot or session title.

## Follow-up: one parent-navigation workspace boundary for both surfaces

The first landing resolved parent openability differently per surface. The chat
header hid the breadcrumb when the sidebar was locked to another workspace, but
the details popover and mobile action sheet only rejected an `untrusted` scope,
so a parent in a `restricted` or `unknown` workspace still rendered a clickable
link while the sidebar was locked elsewhere. The header also accepted a parent
whose cwd was absent from the advertised workspace catalog, because its guard
only fired when a matching catalog entry existed.

Both surfaces now share one predicate:

- A missing target cwd is never navigable.
- While the sidebar is locked to a workspace, only that workspace is navigable.
- An `unknown` scope (cwd absent from the advertised catalog) is navigable only
  when it is the workspace the child session already runs in — this preserves
  the catalog-less primary workspace case instead of hiding a reachable parent.
- Otherwise the scope must be `primary`, `locked`, or `restricted`; `untrusted`
  stays refused.

For `unknown` scopes, the current child summary's cwd takes precedence over
the connection cwd when it is available. Before an uncached parent inherits
that cwd, the header normalizes it through the same scope resolver as the
details surfaces, so an empty summary cwd follows their current primary scope
instead of remaining an empty navigation target. The details `readOnly`
restriction is an independent action guard, separate from the parent
workspace's trust classification. Parent ownership is independently tracked:
a parent record cached for a definite workspace is never confused with a generic
child-cwd fallback. A restricted workspace without that record keeps the generic
label without an open action until the owner becomes known; the explicit
primary/current-workspace and no-client details fallbacks retain their prior
semantics on both surfaces.

The header also subscribes to committed page changes across the catalog, rather
than only its current workspace or its current-session props. These are passive
notifications, not new per-parent requests or a polling loop. A parent's real
summary arriving after the initial breadcrumb render changes both its label and
navigation owner, even when the page belongs to another workspace. Subscription
release is tied to the component's external-store lifecycle, and store disposal
clears its additional page listeners. The committed-page counter invalidates
the header's cached resolution only; it does not replace the peek index's
per-entry and snapshot identity checks.

The header no longer re-implements the rule inline: it shares
`resolveSessionPrWorkspaceScope` and `canOpenParentWorkspace` with the details
surfaces and is fed the same full workspace list (including `kind: 'live'`
entries) and the same `workspaceCatalogAdvertised` / `primaryWorkspaceCwd`
facts. A parent in a trusted live workspace and a parent in the primary
workspace of a catalog-less daemon therefore get the same navigation verdict on
the header and on the details surfaces. A refused parent still shows its label
(or the localized generic "Parent session" fallback) so lineage stays readable
without offering navigation.

### Additional acceptance criteria

- With the sidebar locked to workspace A, neither the header breadcrumb nor the
  details/action-sheet parent row offers navigation to a parent in workspace B,
  while a parent inside A stays navigable on both surfaces.
- An untrusted parent workspace is refused on both surfaces.
- A parent in an unadvertised workspace is refused unless it is the connected
  workspace; a catalog-less primary workspace keeps its parent navigation.
- With a child in a restricted workspace and no resolved parent record, the
  header and details surfaces retain lineage text but offer no fallback open
  action to the child cwd. Once any workspace's committed page supplies the
  parent, the mounted header resolves both the real display name and its owner.
- The header's catalog subscription adds no automatic catalog fetch. Its memo
  invalidates on a later committed page, not on generic re-renders or inline
  callback identities, and listener cleanup prevents post-unmount updates.
- A parent in a trusted `kind: 'live'` workspace, and a parent in the primary
  workspace of a catalog-less daemon even when the child runs in another cwd,
  are navigable on both the header and the details surfaces.
- For an uncached parent of a catalog-less child whose summary cwd is empty,
  both surfaces resolve the same primary navigation target after
  normalization.
- While the optional current-summary argument is unavailable but a valid
  cached child carries lineage, the mounted production hook forwards its
  `connection.workspaceCwd` to the resolver, preserving it for uncached parent
  navigation. SDK child summaries still carry a required `workspaceCwd`; this
  does not mean omitting that field from their records.
- The actual row-hover details tooltip renders an empty child cwd as the current
  primary after normalization. The real sidebar `Session details` dialog also
  navigates the uncached parent to that primary, without inserting a fabricated
  parent summary.
