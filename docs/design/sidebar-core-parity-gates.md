# sidebar-core parity gates (S6)

[English](sidebar-core-parity-gates.md) | [简体中文](sidebar-core-parity-gates.zh-CN.md)

Status: implemented (test-only slice). Base commit `2b7e9e899d7`. At this base
`packages/web-shell/client/sidebar-core/` has **no production files yet** — the
shared-row slice (PR1) is developed separately and has not landed. This design
therefore distinguishes what is verified now from what arms itself when the
production slices land.

## Problem

The Daemon sidebar (`components/sidebar/WebShellSidebar.tsx`) and the Managed
session navigation (`components/managed/ManagedSessionNavigationRow.tsx`,
rendered by `ManagedSessionsPage` in host-slot mode) are two implementations
that share only part of their surface. The sidebar-core unification proposal
(one shared UI + two controllers + capability gating) needs anti-divergence
gates landed before or alongside the production slices, so a change on one end
cannot silently drift away from the other.

## Current state at the base commit

- Shared surface today: the `WebShellSidebar.module.css` row vocabulary
  (`sessionRow`, `sessionText`, `sessionTextInner`, `sessionStatusSlot`,
  `sessionStatusDot`, `sessionStatusDotRunning`, `sessionMetaSlot` with
  `--session-actions-width`, `sessionLoading`, `currentSession`,
  `runningSession`), `SessionDetailsTooltip`, and `measureSessionTitleScroll`.
- Hard constraint: `managed-host.tsx` must stay free of transitive daemon
  value imports. That gate lives in `chat-core/boundary.test.ts` (BFS from the
  managed-host entry) and is **not modified by this slice**.
- `chat-core/boundary.test.ts` also pins zero daemon imports (value or type)
  inside `chat-core/**` and provides the analysis shape reused here: AST
  import extraction, tsconfig-aware resolution, fail-closed handling of
  computed imports, synthetic negative controls.

## Goals and scope boundaries

Goals:

1. A dependency boundary gate for `client/sidebar-core/**` that forbids the
   Daemon SDK and the Managed feature/backend layer, with proven
   discrimination even while no production files exist.
2. A shared-interaction parity gate executed against the two **real**
   consumers, pinning both the shared contract and the remaining divergences.
3. A real-browser geometry/visual regression across desktop/mobile viewports
   and light/dark themes, comparing only class-owned geometry and documenting
   legitimate chrome differences.
4. Preserve the managed-host zero-daemon gate unchanged.

Out of scope (this slice must not touch): product code, CI workflow
definitions, other slices' tests, `chat-core/boundary.test.ts` itself. Only
tests, test-only harnesses/fixtures, and this bilingual design are added.

## Design

### 1. Dependency boundary gate — `client/sidebar-core/boundary.test.ts`

Rules for sidebar-core production files (test files excluded):

- Zero Daemon imports: `@qwen-code/sdk` (any subpath),
  `@qwen-code/web-shell/daemon-react-sdk`, any `daemon/` module — **value or
  type**, static, dynamic `import()`, `require()`, `import=`, or inline
  `import()` types. Same predicate as chat-core.
- Zero imports of `components/managed/**` (backend clients, provider, data
  hooks, and Managed-specific UI) — value or type. Managed-specific behavior
  stays in the Managed caller; shared UI lives in sidebar-core itself.
- Unresolved specifiers and computed dynamic imports/requires fail closed.

Empty-scan protection. The production scan is self-arming and never claims an
empty scan passed:

- The scanner's file list is cross-checked against an **independent** walker
  (`fs.readdirSync` recursive), so "zero files" must mean real absence, not a
  walker bug.
- The integrated scan must include `SessionRow.tsx` and reject `managedMode` branches.
- The scan must have extracted at least one
  specifier (a real positive witness inside sidebar-core itself) and report
  zero violations.

Discrimination proof, independent of the production state:

- Synthetic negative control: a fixture exercising every violation class
  (SDK root/subpath, daemon-react-sdk, relative `daemon/`, Managed provider
  through real module resolution via an absolute specifier, inline `import()`
  type, computed `import()`/`require()`, unmodeled alias) with an exact
  expected violation list; a violating `.test.tsx` sibling proves test files
  are excluded; a clean fixture proves zero false positives on a non-empty
  scan.
- Real positive witnesses: the same scanner reads real `chat-core/`
  production code (non-empty file list, >10 extracted specifiers, zero
  violations — no false positives on real shared code), and flags real
  violations in the real consumers: `WebShellSidebar.tsx` (daemon-react-sdk,
  `@qwen-code/sdk/daemon`, `daemon/availability-context.js`, and the Managed
  type import) and `ManagedSessionNavigationRow.tsx` (its two
  `components/managed` imports, while the shared sidebar UI edges are **not**
  flagged).

Transitive coverage: the existing managed-host BFS in
`chat-core/boundary.test.ts` automatically covers sidebar-core once a slice
wires it into the Managed entry (PR4). No duplicate BFS is added here.

### 2. Shared-interaction parity gate — `client/sidebar-core/parity.test.tsx`

Mounts the real `WebShellSidebar` (shared `test/sidebarHarness` mocked-daemon
skeleton, `currentSessionActive`) and the real `ManagedSessionNavigationRow`
side by side in jsdom. Shared contract pinned for both consumers:

- Row is `role="button"`, `tabIndex=0`; `aria-current="page"` only on the
  active row.
- Click and Enter activate the session.
- Title renders through `sessionText`/`sessionTextInner` with the row carrying
  `sessionRow`; active/running rows carry `currentSession`/`runningSession`.
- Running rows paint `[data-web-shell-session-running]` with
  `sessionStatusDot` + `sessionStatusDotRunning` inside `sessionStatusSlot`;
  idle rows stay quiet.
- Both reserve trailing action width through `sessionMetaSlot`'s
  `--session-actions-width` and show the shared `sessionLoading` spinner while
  running.
- Hover opens the shared `SessionDetailsTooltip` dialog containing the row
  title.

Documented divergences pinned as explicit pre-integration tests (a slice that
converges them must update this file in the same change):

- **D1** keyboard: Managed accepts Space; the Daemon row handles Enter only.
  Convergence owner: shared-row slice (PR1).
- **D2** after shared-row integration, both desktop rows apply `aria-hidden="true"`
  to the decorative running dot, not the status slot.

jsdom performs no layout; pixel geometry is deliberately not asserted here.

### 3. Real-browser geometry/visual regression —

`client/e2e/visuals/sidebar-core-parity.spec.ts` +
`client/e2e/fixtures/sidebar-parity-managed.{html,tsx}`

Matrix: {dark, light} × {desktop 1280×800, mobile 390×844 (iPhone 13
emulation)} × {Daemon, Managed}. The Daemon leg drives the real app entry with
the shared `mockDaemon` scenario; the Managed leg mounts the real
`ManagedAgentWebShell` in host-slot (`navigationTarget`) mode — the entry shape
whose nav renders `ManagedSessionNavigationRow` — over a mocked Java backend
(`page.route`). The test-only host chrome gives the nav a 300px column
(85vw on phones) comparable to the Daemon sidebar default/drawer band, and
paints a theme-consistent host column background — a real embedding host
owns its nav column background, so the fixture models one instead of leaving
the rows on an unthemed page background.

Asserted parity (class-owned geometry only, measured on the running+active
row in the same theme/viewport): padding-block/inline-start, border-radius,
gap, active-row background, title font-size/line-height/overflow,
status-slot box/position, running-dot box/color, and row height on desktop.
Mobile row height is content-dependent (D5) and is pinned by a structural
floor instead, with both measurements attached per cell. Plus shared
behavior: running dot present / idle row quiet, hover tooltip with the title,
desktop title-overflow measurement (`data-web-shell-title-overflow`), and
selection (desktop: `aria-current` flips on both; mobile: Daemon navigates,
Managed flips in place). Screenshots are captured for every cell as evidence
(`sidebar-parity-{daemon,managed}-{desktop,mobile}-{dark,light}.png`).

A suite-level warmup boots the app once with reload retries before the
measured cells: on a cold dev server the first navigation transforms the
whole app graph and can outrun the app's own 15s boot watchdog under parallel
host load. The watchdog is product behavior and is not modified.

The Managed leg additionally advances the frozen capture clock while the
session list is still loading: the Java provider retries failed reads with
`setTimeout` sleeps, which never elapse under a fixed clock, so a transient
first-read failure would otherwise pin the list at "Loading…" forever
(observed once under host load; isolated re-run green). Advancing the fake
clock is test-harness behavior only.

Legitimate differences exercised, not compared:

- Container chrome: Daemon sidebar/drawer vs Managed host slot; widths and
  x-positions are excluded from parity.
- **D3** the Daemon mobile action-sheet form skips title measurement by
  design; the Managed row measures on every form factor. The spec asserts
  both sides of this divergence.
- **D4** Daemon mobile selection navigates (drawer chrome); Managed host-slot
  selection flips `aria-current` in place.
- **D5** mobile row height is content-dependent: both rows carry a trailing
  actions trigger, but the Daemon action-sheet form sizes its "More actions"
  button at 36px (measured row height 40px) while the Managed row's shared
  `sessionActionButton` dropdown trigger measures 26px (row height 34px).
  The spec asserts the divergence witnesses (one trigger per row, both
  heights measured) and a structural height floor, and attaches both
  measurements.
- Daemon-only affordances (tree, pinning, rename, PR badges, two-line mobile
  secondary meta) and Managed-only phase/worktree semantics stay out of the
  parity fixture so the shared row axis is compared without noise.

Lane note: the visuals Playwright lane is `continue-on-error` in CI and is not
collected by the gating vitest run (`vitest.config.ts` excludes `e2e/**`).
The gating assertions therefore live in the two vitest files; the browser leg
is executed locally for this slice and by the visuals lane, and its geometry
claims are evidence, not a merge gate.

### 4. managed-host zero-daemon gate preserved

`chat-core/boundary.test.ts` is untouched and re-run as part of verification.
Its BFS asserts zero transitive daemon value edges and zero unresolved
imports from `managed-host.tsx`; when PR4 wires sidebar-core into the Managed
entry, the same BFS covers the new subtree without any change here.

## Pending-integration acceptance items

Recorded for the integration pass; none of these can be verified at this base
because the production slices have not landed:

1. **PR1 (shared session row)**: the production boundary scan must arm itself
   (non-empty file list, >0 extracted specifiers, zero violations); if PR1
   converges D1/D2, `parity.test.tsx` divergence pins must be updated in the
   same change; the shared-row regression must keep both consumers green.
2. **PR2 (workspace grouping) / PR3 (sidebar frame)**: re-run the browser
   geometry matrix; any change to class-owned row geometry must update the
   parity expectations consciously, not silently.
3. **PR4 (Managed integration)**: `chat-core/boundary.test.ts` managed-host
   BFS must stay green with sidebar-core inside the graph; the host-slot
   fixture must still render the shared row (no Managed fork of the row).
4. **PR5 (search/archive)**: extend the parity matrix to the search/archive
   surfaces when they become shared; until then they are Daemon-only and out
   of parity scope.
5. **D3 convergence** (mobile title measurement) is a product decision for
   the frame/shared-row slices; until converged, the spec keeps asserting the
   divergence explicitly.

## Validation plan and results

Environment: Node 22 (`.nvmrc`), worktree
`.qwen/worktrees/sidebar-core-parity-1228ca`, independent Playwright port
(no reuse of other sessions' dev servers), serve-session environment
variables stripped for test runs.

- `npm run build` (full repo) — result recorded in the session report.
- `npm run typecheck` in `packages/web-shell` — result recorded in the
  session report.
- Targeted vitest: `sidebar-core/boundary.test.ts`,
  `sidebar-core/parity.test.tsx`, `chat-core/boundary.test.ts` (preserved
  gate), `visual-capture-contracts.test.ts` (fixture-date and harness
  contracts) — results recorded in the session report.
- Targeted Playwright visuals: `sidebar-core-parity.spec.ts` on an independent
  port with the local Chromium library prefix — results and screenshot paths
  recorded in the session report. WebKit cannot run on this host; the mobile
  leg uses Chromium device emulation and the WebKit cell is left to CI.

## Risks and open questions

- The boundary rule forbids `components/managed/**` wholesale (bright line).
  If a future slice needs a genuinely shared Managed module, it must be
  promoted out of `components/managed/` into the shared layer first, not
  exempted ad hoc.
- The parity pins intentionally freeze today's divergences; they will go red
  when a slice converges them. That is the ratchet working, not a regression —
  the slice must update the pins and this ledger in the same change.
- Browser geometry equality assumes both consumers keep consuming the same
  CSS module; a slice that forks the CSS must re-scope the parity spec.
