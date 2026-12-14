# Web Shell stacked sub-session view

[English](2026-12-13-sub-session-stack-view.md) | [简体中文](2026-12-13-sub-session-stack-view.zh-CN.md)

Status: implemented on `feat/sub-session-stack-view`, verified locally. Base
`20ef5141a0`.

## Problem

A parent session often fans out several sub-sessions whose pull requests build
on each other: PR #102 targets the head branch of PR #101, PR #103 targets the
head branch of PR #102. The Web Shell sidebar shows those sub-sessions as a
flat list of siblings ordered by activity. Nothing tells the reader which
session is the base of the stack, which one is next, or where the current
session sits in the chain.

The same gap exists for worktree isolation: a sub-session whose worktree was
cut from a sibling's branch depends on that sibling, and the sidebar shows only
the branch name.

## Current state

- `packages/web-shell/client/components/sidebar/sessionTree.ts` builds a
  two-level tree (depth 0 parents, depth 1 children) and orders children by the
  page's own activity order.
- `DaemonSessionPrInfo` (`packages/sdk-typescript/src/daemon/session-pr-types.ts`)
  carries `number`, `url`, `state`, `source`, `role`, `activity`, `issues`. It
  carries no branch names, so a client cannot tell what a PR targets.
- `GitHubPullRequest` already carries `headRefName`; the slim refresh field set
  requests `number,url,headRefName,state`. `baseRefName` is requested nowhere in
  the session-PR path.
- `DaemonWorktreeInfo.baseBranch` and `DaemonBranchInfo.baseBranch` already
  reach the client, so branch-cut relations are derivable today.
- `ChatContextHeader` renders a parent breadcrumb. `SessionDetailsContent`
  renders a parent row and a child count. Neither shows siblings.

## Goals

1. Publish a bound PR's head and base branch names to the client, without a new
   network call and without breaking sidecars written before this change.
2. Derive stacked-session relations in the client from data the daemon already
   publishes, plus an optional explicit dependency field a later slice adds.
3. Show the relation with the smallest possible information-density cost:
   one compact position pill on stacked child rows, one pill in the chat
   header, and the full chain in the details surfaces.

## Non-goals

- No new scheduler. Execution order stays with the parent session,
  `wait_sub_sessions`, Workflow and Plan.
- No `dependsOn` parameter on `create_sub_session`, no `baseRef` worktree
  cutting, and no change to `DaemonSessionSummary` **in this slice**. It only
  reads `dependsOnSessionIds` defensively. The integrated PR ships all three
  from the P1 slice, so the field has a real producer and must not be removed
  as speculative code.
- No stale/retarget detection, no upstream-sync card, and no follow-up prompt
  sent to a sub-session. Those belong to the P2 slice.
- No deeper nesting. Child rows stay at depth 1.

## Proposed changes

### Core: branch refs on the PR sidecar

`SessionPr` gains two optional fields, `headRefName` and `baseRefName`.
`isValidSessionPrRefName` accepts a non-empty string of at most
`SESSION_PR_REF_NAME_MAX_LENGTH` (255) UTF-16 units with no control character.
An empty string is not a ref: GitHub reports one for a deleted branch, and
storing it would make every such PR match every other one.

`parseSessionPrListOnRead` drops a malformed ref per entry and records it in
`droppedSnapshots`, exactly as it already does for `state`, `source`, `activity`
and `issues`. One bad ref never voids the sibling bindings.

`toSessionPrInfo` projects both fields, so every published surface (session
list, ACP dispatch, refresh route, backfill) carries them without a per-route
change.

`updateSessionPrStates` accepts both refs in its map, treats an omitted ref as
"leave the stored one alone", and counts a ref-only change as a rewrite.
`upsertSessionPr` preserves the stored refs of the same PR across a re-bind, so
a `/review` backfill or a shell re-bind does not erase the topology until the
next sweep.

### Core: extract refs from gh

- `GH_PR_LIST_FIELDS` and `GH_PR_LIST_FIELDS_SLIM` add `baseRefName`. The slim
  set is what the workspace sweep already runs, so this costs no extra call.
- `GitHubPullRequest.baseRefName` is optional and set only when gh reports a
  non-empty value.
- `GH_PR_VIEW_FIELDS` and the `PrViewFields` GraphQL fragment add `headRefName`
  and `baseRefName`; `GitHubPullRequestView` carries both as optional fields.
  This covers PRs outside the listing window and explicit single-PR refresh.

### Serve: carry refs through the watch snapshot

`PrWatchState` and `PrWatchObservation` gain both refs. The store validator
rejects an empty, overlong or control-character-bearing value; the serializer
writes them; `applyObservation` keeps the stored value when an observation
omits it, so a slim listing never erases refs learned from a detail view.

`watchProjectionForBinding` returns the refs alongside state and activity.
Refs project even for a merged or closed PR: a merged PR's base still names the
upstream its stacked children were built on.

In the sweep, the listing is the fresher source and wins where it carries refs;
a beyond-window PR resolved only by closing-issues has none, so the watch
snapshot fills the gap. `refreshSessionPr` persists the projection's refs on an
explicit refresh.

The session list's live merge must carry them too. `mergeSummaryPrs` overlays
the sidecar onto a live binding, and the sweep writes the sidecar only — so
without this a live session would never publish refs. The merge now carries
both refs alongside `state`, `activity` and `issues`. Because the bridge-owned
`SessionPrInfo` declaration does not name them yet, the merge uses a local
`SessionPrInfoWithRefs` widening rather than editing that interface.

All imports in `session-pr-refresh.ts` stay static, as its header comment
requires: the module must not pull a dynamic import into the serve pre-listen
closure.

### SDK: wire types and guard

`DaemonSessionPrInfo` gains both optional fields. `isDaemonSessionPrInfo`
validates them with the same bound and control-character rule
(`MAX_SESSION_PR_REF_NAME_LENGTH` = 255). `SessionMetadataInput.pr` therefore
accepts them structurally, but `upsertSessionPr` takes no ref argument, so a
client cannot stamp refs — they stay daemon-derived, like `issues`.

### Client: pure derivation

`packages/web-shell/client/components/sidebar/session-stack.ts` exports
`deriveSessionStacks(sessions)` and `sortSessionStackSiblings(siblings, stacks)`.

Three kinds of evidence produce an edge, strongest first:

1. `pr-branch` — the session's latest bound PR that names a base targets a head
   branch owned by another session's PR **in the same repository** (repo key
   parsed from the PR url, host lowercased).
2. `worktree-branch` — `worktree.baseBranch` or `branch.baseBranch` equals
   another session's `worktree.branch` or `branch.name`, **in the same
   workspace**. One index covers all four pairings.
3. `explicit` — `dependsOnSessionIds`, now a typed field on
   `DaemonSessionSummary`, still validated at runtime: accepted only when it is
   an array of non-empty strings naming sessions on the page **in the same
   workspace**.

All three are collected, so a session may legitimately build on two others.
For one pair the strongest evidence labels the edge. The trunk (`main`,
`master`) cannot form a stack: a PR whose base names it is skipped, and a
session whose own branch names it is never indexed as an upstream. Every
session in a repository shares the trunk, so matching it would chain the whole
workspace into one false stack. Self-edges are refused by the same
reachability check that refuses cycles.

An edge is accepted only when it cannot close a cycle: adding
`downstream → upstream` is refused when the upstream already reaches the
downstream. The traversal therefore always terminates, and a cyclic input
degrades to a chain instead of hanging.

Sessions connected by accepted edges form a component. Each component of two or
more members is ordered bottom → top by Kahn's algorithm, ties broken on the
page's own order. The result maps session id to `upstreamSessionIds`,
`downstreamSessionIds`, `stackPosition` (1-based), `stackSize` and
`stackChain`. Sessions outside a stack are absent from the map.

`useSessionTree` derives the map once per session page and passes it to every
group section, so a chain never breaks because a surface renders a subset.
`WorkspaceSection` therefore hands it a superset of the rendered rows as
`stackPageSessions` while still rendering only the searched rows: the page
before search filtering (still excluding sessions the section hides) unioned
with any content-search ghost rows the section renders. An edge whose
counterpart is filtered out is refused, so deriving from the visible rows
would renumber a member and truncate its chain while the chat header still
reads the whole page; deriving from only the page would drop a ghost that
cross-links a catalog row. A pinned row outside the tree gets its stack from
the same derivation over the page unioned with the pinned rows.

### Client: restrained presentation

- **Sidebar.** `buildSessionTree` orders each parent's stacked children bottom
  → top and pins every other child to the exact index the page gave it. Depth
  stays 1. A stacked child row gains one non-interactive pill (`1/3`, `2/3`)
  beside the tree toggle, outside the meta slot the row actions overlay, so it
  neither hides on hover nor widens the sidebar. On touch the pill lives on the
  secondary meta line and is deliberately **not** part of
  `hasMobileSecondaryMeta`: a stack marker alone must not turn a single-line
  phone row into two. Stacked sessions almost always carry a worktree badge, so
  the line already exists.
- **Chat header.** `SessionStackHeaderEntry` renders a compact `2/3` pill after
  the title (and after the parent breadcrumb when there is one). It owns its
  catalog subscription, so a page refresh re-renders only the pill, not the app
  shell. Clicking opens the upstream session. The cached page is
  workspace-scoped, so an upstream is always a sibling in the current
  workspace; the only navigation gate is the parent breadcrumb's trust rule.
  An untrusted workspace, and the bottom of a stack (no upstream), render a
  read-only pill.
- **Details card, desktop dialog and mobile sheet.** `SessionDetailsContent`
  renders the whole chain (`#101 ← #102 (current) ← #103`) with a clickable
  member for every session the workspace gate allows, and marks the current
  one. All three mounts carry it. Navigation dismisses the card, as the parent
  row already does. Each member's accessible name says it opens a stacked
  session; the visible text stays the short label.

New copy: `sidebar.sessionStackPosition`, `sidebar.sessionStackCurrent`,
`sidebar.sessionStackMember`, `chatHeader.openStackUpstream`, in EN, zh-CN,
zh-TW, RU and AR.

## Design decisions

- **Refs are daemon-derived, never client-bound.** `upsertSessionPr` has no ref
  parameter, so the metadata route cannot stamp a topology. The sweep and the
  watch snapshot are the only writers.
- **The listing wins over the watch snapshot for refs.** Both are current
  GitHub truth; the listing was fetched this tick. Spreading the fetched entry
  last expresses the priority without a per-field conditional.
- **Refs outlive the open state.** Activity clears on a terminal view; refs do
  not, because a merged PR's base is still the upstream its children used.
- **Collect all evidence, label with the strongest.** Fallback-only matching
  would hide a real second upstream. A diamond stays one component and one
  topological chain.
- **Pin non-stack children to their index.** A lexicographically-smallest
  topological sort would move unrelated rows; pinning keeps the sidebar's
  activity order intact for everything the evidence does not relate.
- **No new indent level and no new phone line.** The pill reuses the height the
  parent toggle already occupies, and on touch it joins an existing line.
- **The header entry owns its subscription.** Deriving stacks in `App.tsx`
  would re-render the whole shell on every catalog publish.

## Files affected

Core: `services/session-pr-service.ts`, `utils/github-prs.ts`.
Serve: `server/pr-watch-store.ts`, `server/pr-watch-observation.ts`,
`server/session-pr-refresh.ts`, `server/session-list.ts`.
SDK: `daemon/session-pr-types.ts`, `daemon/session-pr.ts`.
Client: `components/sidebar/session-stack.ts` (new), `sessionTree.ts`,
`useSessionTree.ts`, `SessionTreeControls.tsx`, `SessionRowMeta.tsx`,
`WebShellSidebar.tsx`, `WebShellSidebar.module.css`,
`SessionDetailsTooltip.tsx`, `SessionActionSheet.tsx`,
`components/ChatContextHeader.tsx`, `ChatContextHeader.module.css`,
`components/SessionStackHeaderEntry.tsx` (new),
`session-catalog/session-catalog-store.ts`, `App.tsx`, five i18n catalogs.
Budget: `packages/web-templates/src/export-html/build.mjs` re-tracks the
measured document-runtime size.

## Constraints and risks

- **Export renderer budget.** The sidebar and header components are not
  reachable from the document entry, but the catalog keys and the catalog
  store's workspace-page peek are. On the integrated tree this PR ships, the
  document renderer JS measures **2,197,862 bytes** against
  `MEASURED_DOCUMENT_RUNTIME_BYTES` **2,197,696**, warning **2,198,409** and
  ceiling **2,199,409** — 547 bytes below the warning line, with the existing
  713 / 1,713 byte margins. Re-measure in CI before trusting it.
- **TS file-size ratchet.** `App.tsx` measures **31351** lines against its
  31354-line pin, so only 3 lines of headroom remain on the integrated tree.
  New logic lives in `session-stack.ts` and `SessionStackHeaderEntry.tsx`
  rather than in the pinned files.
- **First sweep after upgrade.** Every bound PR gains refs on the first sweep,
  so `updated` counts one extra rewrite per binding once. Existing tests that
  assert exact counts seed the listed ref to keep measuring their own change.
- **Trunk exclusion is a heuristic.** A repository whose default branch is
  neither `main` nor `master` can still chain on that name if a session's PR
  head uses it. The alternative — asking the daemon for the default branch —
  is a new field and a new call, out of scope here. The check runs on the short
  name, so every remote-qualified trunk spelling (`origin/main`, `origin/HEAD`)
  is excluded too.
- **The header reads the page its own session is on.** A cache entry is one
  query, not one workspace: an archived section, a cursored page and the
  `pageSize: 1` reuse lookup coexist for the same cwd. The peek requires the
  page to hold the session and prefers the fullest such page, so an unrelated
  or partial query cannot make the pill vanish or show a wrong position.
  Sorting and organization variants stay eligible because they hold the same
  rows.
- **A failed jump is reported.** The pill wraps the loader the same way the
  parent breadcrumb does, so a rejected load surfaces an error instead of
  doing nothing visible.
- **The stack marker reserves the hover actions' width.** It sits right before
  the meta slot, so a stack-only row without a PR badge must reserve too, or
  hovering slides the marker and the title left.
- **Cross-workspace stacks are invisible to the header.** The cached page is
  workspace-scoped. Two checkouts of one repository can stack by PR branch, and
  the sidebar derives that within its own page, but the header pill only sees
  its own workspace.
- **The ACP re-bind still drops the refs (follow-up, out of this slice).**
  `packages/acp-bridge/src/bridgeTypes.ts`'s `SessionPrInfo` now names both
  refs, but `session-control-plane.ts`'s re-bind rebuilds a bound PR from
  explicit fields, preserving only `activity` and `issues` from the known
  entry. The user-visible feature is unaffected: the session list reads the
  sidecar through `mergeSummaryPrs`, which restores the refs on every response.
  The follow-up is to preserve them on an ACP re-bind, mirroring what
  `upsertSessionPr` already does in core.
- **The phone header trades the session title for an interactive pill.** At
  `<=640px` the pill and the back-to-parent icon leave no room for a readable
  title, so `.titleLine` drops `.titleText` when it holds a pill that is
  actually shown. The read-only pill (`1/N`, or an untrusted upstream) is
  hidden at that width and must not suppress the title: the rule excludes
  `.stackEntryReadOnly`, or the bottom of a stack would lose both its pill and
  its title and render an empty title line.
- **Explicit dependencies are workspace-scoped.** A declared dependency in
  another workspace is not a stack edge, matching the lifecycle resolver, so
  the pill never shows a stack the sync card cannot act on.
- **Equal-strength edges break ties by session id.** Edge acceptance no longer
  depends on catalog position, so contradictory evidence (two sessions each
  declaring the other) resolves to one direction on every page order and a
  session lists several upstreams in a stable order. The chain's own ordering
  still uses the page order, as above.
- **A remote-qualified base names the same branch.** A base recorded from
  `origin/feat/x` matches an upstream on `feat/x`. Only the `origin/` prefix is
  dropped: a local branch legitimately contains slashes.
- **Remote-prefix normalization is a heuristic.** A local branch literally named
  `origin/feat/x` is indistinguishable from a remote-tracking ref of `feat/x`
  without asking the daemon for its remote list, so the two collapse to one
  key. The cost is a mis-attributed stack label, not a wrong jump or a wrong
  send: navigation still opens a real session and every sync stays confirmed.

## Validation plan

- Unit: `session-stack.test.ts` (30 cases: repo scoping, trunk exclusion,
  self-edges, empty refs, latest-PR selection, all four branch pairings,
  explicit deps, malformed deps, two- and three-session cycles, diamond,
  sibling ordering and array identity), `sessionTree.test.ts` stack ordering,
  `session-pr-service.test.ts` branch refs (projection, round-trip, per-entry
  drop, write refusal, omitted-ref preservation, retarget, cross-repo, re-bind),
  `github-prs.test.ts` / `github-prs.batch.test.ts` field sets and parsing,
  `session-pr-refresh.test.ts` sweep persistence, `sessionPr.test.ts` guard,
  `SessionRowMeta.test.tsx` placement and phone-line density,
  `ChatContextHeader.test.tsx` slot order, `SessionDetailsTooltip.lineage.test.tsx`
  chain and jumps, `SessionStackHeaderEntry.test.tsx` navigation gates and
  catalog refresh, `i18n.test.ts` catalog parity.
- Static: `npm run build`, `npm run typecheck`, `node scripts/ts-file-size-ratchet.mjs`,
  prettier and eslint on every changed file.
- Real environment: a live `qwen serve` with a parent and stacked sub-sessions,
  driven in a real browser at desktop and phone widths.

## Acceptance criteria

1. A bound PR's `headRefName` and `baseRefName` reach the client after a sweep,
   and a sidecar written before this change still reads.
2. Stacked child rows render bottom → top at depth 1 with a `position/size`
   pill; unrelated children keep their index; no pill appears without a stack.
3. A phone row with no other secondary meta stays single-line.
4. The chat header shows the position and opens the upstream; an untrusted
   workspace or a stack bottom shows a read-only pill.
5. The details card, the desktop dialog and the mobile sheet show the whole
   chain and jump to any permitted member.
6. A cyclic dependency input neither hangs nor drops rows.
7. Build, typecheck, ratchet, lint and the focused suites pass.

## Open questions

- Should the trunk exclusion ask the daemon for the repository's default branch
  instead of naming `main` and `master`? Deferred: it needs a new published
  field.
- Should the header pill open a stack overview rather than the single upstream
  once P1 publishes explicit dependencies? Deferred to the P1/P2 slices.
