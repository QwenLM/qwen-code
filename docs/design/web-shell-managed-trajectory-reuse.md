# Web Shell: reuse the Daemon trajectory panel for Managed sessions

[English](web-shell-managed-trajectory-reuse.md) | [简体中文](web-shell-managed-trajectory-reuse.zh-CN.md)

Status: merged to `main` in PR #20220 (commit `270bb760acf6`, S3 of the S1–S8
Managed/Daemon right-panel unification; S1 #20197 and S2 #20192 also landed on
`main`). This slice adds exactly one contribution entry to S1's new composition
module and does not modify `App.tsx`, `ArtifactPanel.tsx`, or
`ManagedSessionsPage.tsx`.

## Problem

The trajectory panel (`trajectory.title`: turn table, timeline waterfall,
detail inspector, filters, live follow) is daemon-only today. Managed
sessions — both the unified Web Shell managed mode and the standalone
`ManagedAgentWebShell` — render `ManagedToolResultPanel` and friends instead,
so Managed users have no trajectory view at all.

The panel itself is already backend-neutral at its boundary: it takes a
`TrajectoryPageLoader` prop and reads live lifecycle from
`TrajectoryLiveContext`. S2 delivered the Managed data layer that produces
those two inputs from the neutral Managed provider protocols. S3 is the UI
reuse: one self-contained view that wires the S2 contract into the existing
panel, plus the minimal panel surface needed to refresh on turn settlement.

## Goals

- Managed sessions in both entries render the **same** `TrajectoryPanel`
  component: window navigation (latest/older/newer bookmarks), timeline
  waterfall, detail inspector, type/status/text filters, and live follow.
- No copied or forked trajectory UI. No daemon client, daemon URL, or daemon
  fallback anywhere in the Managed path.
- No fabricated measurements: everything carried is recorded data per the S2
  contract; absent measurements stay absent (em dash / the panel's existing
  notices), never zero.
- Session and tenant isolation: loader and live-store identity are scoped to
  `(provider.storageKey, sessionId)`; every read carries the caller's
  `clientId` through the provider's authenticated transport; frames for any
  other session are dropped before ingestion.
- Capability-gated entry and reads via `managedTrajectoryCapabilities`.

## Non-goals

- Host wiring (right-panel entry, tab host, page capability flag) — S1.
- Data-layer changes (paging, frame mapping, measurement joins, live feed) —
  S2 owns `components/managed/managed-trajectory.ts`.
- Per-request history timing and per-round token usage: not exposed by the
  Managed read surface (S2 producer trace). The panel's existing
  "not recorded" surfaces stand in; S4 owns the session-level usage summary.
- Subagent rollups: Managed child sessions are separate sessions; trajectory
  rows are depth 0.

## Design

### `ManagedTrajectoryView` (new, `client/trajectory/`)

Self-contained view following the established Managed panel pattern
(`ManagedToolResultPanel` takes reader/sessionId/clientId and fetches its own
data). Props:

```ts
{
  provider: ManagedAgentProvider;
  sessionId: string;
  clientId: string;
  session: Pick<ManagedAgentSessionSummary, 'capabilities'>;
}
```

- Capabilities come from `managedTrajectoryCapabilities(provider, session)`.
  Without `history` the view renders nothing (the host should not mount it);
  without `live` it renders the history-only panel and skips the feed.
- The page loader is exactly the S2-prescribed conversion:
  `createTrajectoryPageLoader(createManagedTrajectoryTranscriptClient(provider,
{ clientId }, { toolTiming }), sessionId, provider.storageKey)`. The client
  clamps pages to the server's 100-item cap; the window hook's default 250
  request is clamped there, so no panel change is needed for paging.
- One `TrajectoryLiveStore` per mount, provided through
  `TrajectoryLiveContext`. `begin` replays the bootstrap page events with
  epoch `managed:<storageKey>:<sessionId>`, scope `storageKey`, and
  `lastEventId = bootstrap.lastEventId` so the store's sequence dedupe floor
  matches the transcript coverage (S2 contract).
- On mount and session change it reads
  `readManagedTrajectoryBootstrap(provider, sessionId, { clientId, signal })`
  for the coverage sequence, then consumes
  `createManagedTrajectoryLiveFeed(provider, sessionId, { request, lastEventId,
onTurnSettled })` and ingests every frame into the store. The feed itself
  emits the synthetic `replay_complete` on establishment (store goes `live`),
  started tool lifecycle frames, measured ended frames on turn settlement,
  and `state_resync_required` on `stream_gap`.
- `onTurnSettled` bumps a `refreshRevision` passed to the panel, which
  re-reads the latest window once the current read settles, so measured
  overlays materialize as rows without a manual refresh. A reader paged into
  an older window is returned to latest — what the panel's own refresh action
  already does.
- Feed end without resync → `store.invalidate('stream_closed')` and a
  re-bootstrap + re-subscribe after the exported `failureRetryDelayMs`
  backoff; feed error → `invalidate('stream_error')` + the same ladder.
  `state_resync_required` → bump `refreshRevision` (reload retracted history)
  and re-bootstrap after the same bounded delay, so a persistent resync state
  cannot spin.
- Defense in depth: `session_update` frames whose `data.sessionId` differs
  from the selected session are dropped before ingestion.
- Cleanup on unmount/session change aborts the bootstrap/feed signal, clears
  retry timers, and `store.clear()`.

The view opens one extra event stream while mounted. The chat bootstrap's
stream lives inside `useManagedSession` and is not exposed as a tap; the S2
feed is self-contained so either wiring works (S2 open question). The extra
stream is bounded to the view's lifetime.

### `TrajectoryPanel` additive prop (co-owned with S1)

`refreshRevision?: number` — when it increments, the panel calls its existing
`refreshWindow()` once the window is idle. A revision that arrives while a
read is in flight stays unseen until that read settles: a read started before
the settlement need not carry it, so the refresh lands afterwards as one
extra read instead of being consumed. `refreshWindow()` runs a `latest`
operation, so a reader paged into an older window is returned to latest —
the same semantics the panel's own refresh action already had for an idle
settle. The daemon entry passes nothing, so its behavior is unchanged; the
prop only adds the settle-triggered refresh the Managed flow needs. No other
panel change.

### Entry in S1's composition module (one item, owned here)

S1's `ManagedRightPanel` exposes a contribution list with an explicit
extension point ("S3–S8: add one contribution per slice here, from its own
module"). This slice adds exactly one import plus one conditional array
entry: `managedTrajectoryContribution(t)` from
`trajectory/managed-trajectory-contribution.tsx`, included only when
`typeof provider.getTranscript === 'function'` (provider-field gating per the
S1 extension contract; hosts whose stub provider lacks the transcript surface
simply do not offer the entry). The contribution renders
`ManagedTrajectoryView` with the neutral host's provider/sessionId/clientId.

The shared host carries the selected session's capability declarations
(S1 `eb76300200f8`), and the contribution passes them to the view's optional
`session` prop. While the summary is still loading the prop is absent and the
diagnostics capability gate falls back to the provider's diagnostics surface
(`provider.diagnostics !== undefined`). Every read stays server-authorized; a
denied or unavailable diagnostics read degrades to "no timing frames" exactly
as with the summary-declared gate.

The entry title/hint reuse the daemon panel's existing i18n keys
(`trajectory.title`, `trajectory.description`); no new locale keys are added.
The daemon wiring (`main.tsx` right-panel items, `openTrajectoryPanel`,
`ArtifactPanel`) is untouched.

Mount example (the contribution's render; the host mounts the panel itself):

```tsx
render: (_tab, host) => (
  <ManagedTrajectoryView
    provider={host.provider}
    sessionId={host.sessionId}
    clientId={host.clientId}
    session={
      host.capabilities ? { capabilities: host.capabilities } : undefined
    }
  />
);
```

The tab id is the namespaced constant `trajectory` (one trajectory tab per
mounted session; the container keys the panel by sessionId, so ids never
collide across sessions). Menu entries and empty-state actions derive from
the contribution list automatically.

## Data boundaries rendered (from the S2 contract)

- Tool durations are executor-measured (`measurements.executionDurationMs`),
  joined by `functionCallId` within a bounded activity walk; unavailable or
  failed reads degrade to no timing frames, never a failed page.
- Historical tool timing carries no `startedAt` (execution start is not
  recorded; `requestedAt` is admission). The waterfall therefore renders the
  same components but plots no bars for history: the overview shows its
  existing `trajectory.noStart` notice and cells show the missing marker.
  Live tool activity appears in the executions strip with server-recorded
  starts.
- No request rows from statistics: samples carry no turn identity and must
  not be attributed to rows. The summary bar's request/token totals stay
  absent for Managed; S4 owns the session-level usage surface.

## Constraints

- No changes to `App.tsx`, `ArtifactPanel.tsx`, `ManagedSessionsPage.tsx`.
- No daemon fallback: the Managed path never constructs a daemon client or
  reads daemon URLs; absent data renders the panel's existing empty/error
  states.
- All reads ride the provider's authenticated transport with the caller's
  `clientId`; tenant/actor authorization stays server-side. Loader/live
  identity includes `provider.storageKey` so two tenants never share a loader
  or snapshot.

## Risks and limitations

- Row identity: resolved by S2 (`cd95b7728e2`). Text frames stamp
  `_meta['qwen.session.recordId']` = materialized itemId and
  `qwenTranscript.segmentId` = contentPartId (itemId fallback); same-part
  deltas merge into one block, different parts stay separate, and a
  multi-block prompt merges into a single user row. Row keys stay stable
  across older-page prepends (S2 unit + real-link witnesses); the view
  benefits without changes.
- Historical waterfall bars stay absent until the server records execution
  starts: S2 maintains the boundary because a live-observed `tool_started.at`
  is a client-transient observation, not a persisted record, and writing it
  into history frames would mix observation into replay. The panel's
  `trajectory.noStart` notice is the correct rendering.
- The bootstrap read and the window hook's initial latest read fetch the same
  first page twice per mount. Bounded (one 100-item page); accepted to keep
  the S2 contract and the panel's window ownership unchanged.
- A live hosted Managed backend is not available locally; E2E rides the real
  `JavaManagedAgentProvider` over routed contract-faithful HTTP responses.
- Parity follow-up (integration, non-blocking, agreed with S1): registration
  gates on the provider transcript surface, so when the server declares no
  trajectory capability the Trajectory tab still appears and renders the
  panel's honest empty state — unlike `tool_results`, whose registration is
  capability-gated. Reads stay gated server-declared at render; nothing is
  fabricated. Tightening registration to a server-declared key is an
  integration-period follow-up once such a key exists.

## Validation plan

- Unit tests (collocated, vitest, jsdom): view renders the panel from the S2
  client; live tool execution after establishment; turn settlement refreshes
  the window; cross-session frames dropped; `stream_gap` reload +
  re-bootstrap; unmount aborts; diagnostics-off skips activity reads; the
  summary-less host falls back to the provider diagnostics surface; stream
  end re-subscribes with backoff; the bootstrap page is replayed into the live
  store; a settle arriving during the window's first read is re-read once
  idle; a settlement resolving after a session switch is ignored; no
  transcript surface renders nothing, and no live surface reads history once
  without subscribing. The store boundary is instrumented, so the isolation
  and replay pins fail when the view's own guard or replay is removed — the
  rendered panel alone cannot distinguish them (the executions projection
  also drops foreign frames, and replayed history frames carry no lifecycle
  metadata). Contribution tests mount S1's `ManagedRightPanel`: the Trajectory
  entry appears and opens the panel when the provider serves transcripts,
  stays absent when it does not, and forwards the session capability
  declaration (a diagnostics-off session reads no activity even though the
  provider exposes it).
- Regression: the full `client/trajectory/` suite, S2's
  `managed-trajectory.test.ts`, S1's `ManagedRightPanel.test.tsx` and
  `RightPanelShell` suites, and `TrajectoryPanel.test.tsx` pass with the
  additive prop and the added contribution.
- Real-browser E2E (Playwright, Chromium): fixture page mounts
  `ManagedTrajectoryView` with the real provider against routed
  `transcript/query`, `session-activity/query`, and `events/stream` SSE.
  Desktop 1280px and 390px plus touch emulation (Pixel 7): rows, measured
  duration, waterfall boundary notice, detail inspector, search/type filters,
  live executions strip. S1's `managed-right-panel` specs run in the same
  round to prove the added contribution does not regress the shared container.
  Screenshots attached to the PR. Both fixture pages declare
  `<meta name="viewport" content="width=device-width, initial-scale=1.0" />`
  so device-emulated projects lay out at the device width instead of a scaled
  980px page; `mobile-webkit` (iPhone 13) is exercised in a Debian 12
  container (the host lacks the WebKit system libraries) as well as in CI.
- `npm run build`, `npm run typecheck`, bundle, prettier/eslint on changed
  files.

### Round 4 — closure of the sandbox verify findings

Measured with S2 `cdb21027fea6` merged into this branch:

- F1 (blocking): the missing viewport meta reproduced in Linux WebKit — a
  980px layout at scale 0.398, `locator.tap` intercepted by `<html>`, red on
  all 3 attempts. With the meta: 390px / scale 1 / dpr 3, `mobile-webkit`
  2 passed (21.3s).
- F2/F3/F5/N1: seven committed pins kill their mutants one-for-one (capability
  forwarding, history gate, live gate, store-level isolation, bootstrap
  replay, settle-during-load, post-switch settlement). The late-settlement
  guard became observable once F4 landed: with the revision deferred, a bump
  from the departed session would re-read the new session's idle window.
- F4: a revision arriving while loading stays unseen, so the settle lands as
  one extra read after the held read resolves (2 → 2 → 3 in the probe).
- F6/N2 (S2 contract carried by this stacked PR): the unconsumed
  `usageSummary` capability and `readManagedTrajectoryUsage` are dropped — the
  usage panel reads `diagnostics.getStatistics` itself — and every
  terminal-status branch has an isolating pin (four clause mutants killed).
- Suites: 31 files / 639 unit tests, routed E2E 10/10 (Chromium + Pixel 7),
  real-environment rig 3/3, root build + typecheck green, eslint over 27
  changed lintable files and prettier over all 36 changed files clean.

## Acceptance criteria

- Both Managed entries can mount the same `TrajectoryPanel` through
  `ManagedTrajectoryView` with no UI duplication and no daemon dependency.
- Rows, turns, and executor-measured tool durations appear from real Managed
  data; nothing is fabricated; absent surfaces render the panel's existing
  notices.
- Filters, detail inspector, window navigation, and live follow behave
  identically to the daemon panel because they are the same component; turn
  settlement re-reads the latest window, returning a history reader to latest
  exactly as the panel's refresh action does.
- Session/tenant isolation holds: switching sessions or providers resets
  window, loader identity, and live snapshot; foreign-session frames never
  enter the snapshot.

## Open questions

None outstanding. Row identity landed in S2 (`cd95b7728e2`); the historical
execution-start boundary is maintained by S2 until the server records starts
(see Risks and limitations).

## Neutral protocol package (confinement resolution, 2026-12-13)

The managed-host zero-daemon ratchet (`chat-core/boundary.test.ts`) counts any
`@qwen-code/sdk/*` value import reachable from `managed-host.tsx`. Reusing the
daemon trajectory panel therefore introduced five daemon value-import edges
(attribution arm: removing the S3 contribution import and array entry makes the
guard pass 6/6; restoring reproduces the five edges). Resolution approved by the
maintainer: a neutral single-source package `@qwen-code/sdk-protocol` owns the
pure protocol values; the SDK keeps thin re-exports at the old paths.

- Moved verbatim in four batches: ui helpers + execution/tool/hook lifecycle
  reducers + the timing meta type; ui types + tool preview + session-agent meta
  - shell-result wrapper; normalizer + transcript reducer + event guards + pure
    session-PR guards + error-kind taxonomy + background-turn parsing; then the
    web-shell consumers switch to the neutral package (tool-call content uses the
    existing neutral shell-result wrapper).
- Types stay single-source in the SDK; neutral modules reference them type-only
  (erased at runtime, outside the ratchet), resolved through tsconfig `paths`
  because the neutral package builds before the SDK in dependency order.
- The two client-facing session-PR fetchers stay in the SDK; only pure guards
  move.
- Workspace dependencies use `file:` in `devDependencies` (rewritten to
  `workspace:*` by `.pnpmfile.mjs`; not runtime `dependencies`, because
  `@qwen-code/sdk-protocol` is `private: true` and inlined at build time) so
  pnpm links the package cleanly under `node-linker=hoisted` and orders
  `@qwen-code/sdk-protocol` strictly ahead of `@qwen-code/sdk` and
  `@qwen-code/web-shell` in recursive builds (root build and `--cli-only`).
  Standalone / single-package builds (`pnpm --filter <pkg> build`,
  `npm run build --workspace <pkg>`) do not traverse workspace edges, so
  standalone workflows build `@qwen-code/sdk-protocol` first and the SDK's
  conditional `prebuild` self-heals when `sdk-protocol`'s emitted declaration
  is missing or older than its sources (no duplicate build during recursive
  runs).
- Each SDK shim re-exports only its matching `@qwen-code/sdk-protocol/<module>`
  subpath (no barrel pollution). `tsconfig.build.json` maps
  `@qwen-code/sdk/daemon/types` back to `./src/daemon/types.ts` (so type-only
  back-references from `sdk-protocol` never collide with or trigger `TS5055`
  against a cached `dist/daemon/types.d.ts`) and excludes compile-time-only
  `src/daemon/types-sync.ts` (still checked by `npm run typecheck`). The SDK
  build bundles `dist/index.d.ts` and `dist/daemon/transcript.d.ts` with
  `--external-inlines @qwen-code/sdk-protocol`, inlines protocol `.d.ts` bodies
  in place over the SDK's shim `.d.ts` files (keeping a 1:1 `src/` ↔ `dist/`
  map for composite project references), splices the four
  `acp-bridge/daemonEventTypes` string literal declarations into
  `dist/daemon/events.d.ts`, removes the temporary self-check tsconfig, and
  fails the build if a post-emit `skipLibCheck: false` check fails or any
  emitted `.d.ts` imports a repo-only workspace package
  (`@qwen-code/sdk-protocol`, `@qwen-code/acp-bridge`,
  `@qwen-code/qwen-code-core`). `projectHistoricalLifecycle` carries an explicit
  return type from `@qwen-code/sdk/daemon` (type-only) so
  `packages/web-shell/scripts/verify-publish-artifacts.mjs` passes with zero
  repo-only declaration leaks.
- On merged `8c305194997d`, the document runtime measures 2,197,561 JS bytes
  (283 bytes below main's 2,197,844 baseline, zero warnings, forbidden-input
  guard passes), so `packages/web-templates/src/export-html/build.mjs` needs no
  budget bump.
- Verification & residuals are tracked per head in the PR's verification report
  comment (full unit union, managed-host boundary 6/6, `verify-publish-artifacts`,
  routed/real/S1-container Playwright E2E, and daemon trajectory regression;
  mobile-webkit remains CI-owned).
