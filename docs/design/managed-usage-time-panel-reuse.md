# Managed Usage & Time Panel Reuse (S4)

[English](managed-usage-time-panel-reuse.md) | [简体中文](managed-usage-time-panel-reuse.zh-CN.md)

Status: implemented in this PR (S4 of the Managed/Daemon Web Shell UI unification initiative). Mounting into the Managed right panel depends on S1's `ManagedRightPanel` composition; this PR delivers the reusable usage component, the neutral panel contract, and the Managed statistics adapter.

## Problem statement and current state

The Daemon Web Shell renders a docked "Usage & Time" panel (`TokenUsagePanel`) with a hero summary, token composition, time breakdown, per-model performance, tool call counts, and a speed trend. Both Managed entries (the unified Web Shell's managed mode and the standalone `ManagedAgentWebShell`, which both render `ManagedSessionsPage`) have no equivalent: they only show the `ComposerUsageStats` bar, which opens the `ManagedDiagnosticsPanel` dialog's statistics tab. The two surfaces differ in interaction model (docked panel vs dialog), information density (no trend, no per-model performance cards), and maintenance cost.

`TokenUsagePanel` cannot be rendered with Managed data today:

- Its `sessionActions` prop is typed as `DaemonSessionActions` and its internals consume `DaemonSessionStatsStatus` from the daemon SDK, including a required `tools` aggregate that the Managed statistics envelope does not carry.
- Managed statistics (`ManagedDiagnosticStats.statistics`, a `ManagedModelStatisticsSnapshot`) have a different shape: request/token/`usageKnown` buckets, a `recent` sample window (≤ 20 entries), per-model entries keyed by opaque hashes with separate display names, an `overflow` bucket, and `modelBreakdownOmitted` / `samplesTruncated` flags. The Java contract guarantees `modelBreakdownOmitted ⇒ models empty` and unique model keys.
- The existing `managedDiagnosticStatsToUsageSnapshot` adapter projects only `totals` into a single `totals` model entry for the composer bar; it carries no trend samples, failures, or per-model rows.

Initiative constraints: one UI with two data adapters, capability-gated display, no copied Daemon components, no fabricated data for missing fields, no fallback to Daemon APIs, and Managed auth/tenant isolation preserved.

## Goals

- Both Managed entries can render the same `TokenUsagePanel` UI and its usage-and-time interactions (refresh, retry, collapsible boards, trend) through a narrow statistics adapter.
- Missing fields render as unavailable, never as fabricated zeros: tool time is absent from the statistics envelope, and cache usage can be unknown.
- The Daemon experience is unchanged: same DOM, same polling cadence, same call sites, zero edits to `App.tsx` or `ArtifactPanel.tsx`; the S1-owned `ManagedSessionsPage.tsx` / `ManagedRightPanel.tsx` are touched only through the two user-authorized extensions in section 6.
- Existing Managed diagnostics capabilities are preserved untouched: the diagnostics dialog, its statistics/resources/agents/context tabs, and the composer bar keep their current behavior.

## Non-goals and scope boundaries

- No tool-time integration from `session-activity-stats/query` in this slice. Its measurements are execution-only durations with partial-coverage semantics (`available` / `partial` / `not_recorded` / `unsupported`) that differ from the daemon's full-call durations including approval wait; projecting them into the time board would either overclaim or silently underreport. The diagnostics dialog already surfaces activity statistics in full, so no capability is lost. The time board marks tool time unavailable.
- No context usage (S5), tool results (S6), trajectory (S2/S3), tasks (S7), or terminal (S8).
- Behavior of `ComposerUsageStats`, `ManagedDiagnosticsPanel`, and daemon routes is preserved; `managedDiagnosticStatsToUsageSnapshot` receives only the same `timedRequests` (`ttftCount`) / `generationWindowCount` and `totalErrors` (`total - success`) semantic corrections so both Managed projections stay aligned.
- No new Managed backend routes; the adapter consumes the existing `session-stats/query` surface through `ManagedDiagnosticsProvider.getStatistics`.
- Mounting wiring is limited to the one contribution entry plus the two user-authorized contract extensions in section 6; no other S1-owned code changes, and no composer-bar retarget in this slice.

## Proposed changes

### 1. Neutral panel contract (`components/artifacts/tokenUsageTotals.ts`)

The module already hosts the backend-neutral `SessionUsageStatsSnapshot` consumed by `ComposerUsageStats`. Extend it minimally:

- `SessionUsageModelMetrics` gains optional `timingSamples` and `failures` fields structurally identical to the daemon's, plus an optional `label` display name. Daemon metrics remain assignable; when `label` is absent the panel keeps using the record key, so Daemon rendering is unchanged.
- New `SessionUsagePanelSnapshot extends SessionUsageStatsSnapshot` with optional `tools` (`totalCalls`, `totalFail`, `totalDurationMs`, optional `byName`) and optional `sources` (subagent token attribution). Both are absent in Managed projections.
- New `UsageStatsReader` interface: `{ getStats(): Promise<SessionUsagePanelSnapshot> }`. `DaemonSessionActions` satisfies it structurally, so the panel's existing call sites compile unchanged.

### 2. `TokenUsagePanel` generalization

- The `sessionActions` prop type widens from `DaemonSessionActions` to `UsageStatsReader` (prop name kept so S1-owned call sites need no edit). All internal types move to the neutral snapshot.
- New optional `pollIntervalMs` prop (default 2000, the daemon cadence). The Managed tab passes 5000, matching the Managed diagnostics polling rhythm; Managed reads are POST side-queries, heavier than the daemon's local GET.
- `tools === undefined` (Managed): the time board shows API rows only, an explicit "tool time unavailable" note instead of the tool legend, and no approval-wait note or excluded-time details; the hero time figure is labeled "API time" instead of "Total time". The tool board already renders nothing without `byName`.
- `cacheHitUnknown` (session-level or per-model): when no request reported cache counts, the hero cache-hit figure reads "Unavailable" instead of `0.0%`; the tokens composition bar renders an unsplit `input` segment sized by `totals.prompt` alongside `output` so input stays proportional without fabricating a cached/uncached split; the legend omits "Uncached input". In mixed sessions where some models reported cache counts and others did not, per-model `cacheHitUnknown` suppresses that row's cache-rate caption and shows plain input + `Cache: Unavailable` in details, excludes that bucket's prompt tokens from the session cache-hit denominator, and renders its input tokens under the `input` segment and `tokenUsage.unknownCacheInput` legend item.
- `tools === undefined` also drops the percent from the API time legend (a share over a total without tool time would claim tools take 0%), and the collapsed time board keeps its composition label as an accessible `role="img"` name when the bar is absent.
- `unavailable` snapshot marker: the panel renders its unavailable state instead of "no API calls" when the backend never measured usage.
- `timingSamplesTruncated` / `timingWindowSize` / `trendUsesSampleCount`: the speed board summary counts plotted samples when the backend's `timedRequests` covers a wider population than `timingSamples` (Managed), while preserving Daemon's full-session count, and discloses a trimmed tail window of the retained `recent` size.

### 3. Managed adapter (`components/managed/managed-usage-stats.ts`)

New `managedDiagnosticStatsToPanelSnapshot(stats, labels?)` beside the existing composer projection, sharing its fail-closed rules:

- `unsupported` / `not_recorded` / null statistics → empty snapshot with `unavailable: true`, which the panel renders as its unavailable state (the composer projection keeps its established fail-closed empty shape). Zero requests → empty snapshot rendered as "no data". A session that recorded requests but never reported token counts keeps its request and failure counts with zero tokens and `cacheHitUnknown`, instead of claiming "no API calls". `partial` availability is accepted, the established convention of the composer adapter.
- Per-model entries when the breakdown is present: key = `model.key`, `label` = display name (with `…` when `nameTruncated`) or the first 12 key characters, matching the diagnostics dialog's convention. An `overflow` entry is added when it carries requests. When `models` is empty (breakdown omitted), a single aggregate `totals` entry is projected exactly like the composer adapter; its label comes from the caller (`labels.aggregate`) so the adapter stays i18n-free.
- Token fields follow the composer convention: `cached` is zeroed when `usageKnown.cached` is 0; session-level `cacheHitUnknown` is set from `totals.usageKnown.cached <= 0`, and each model/overflow/aggregate bucket sets per-model `cacheHitUnknown: true` when its own `usageKnown.cached <= 0`.
- Non-succeeding outcomes: `api.totalErrors` is computed as `Math.max(0, requests.total - requests.success)` in both projections so cancelled and interrupted calls are never certified as successes.
- Generation timing maps the generation-window fields and omits `totalOutputSpeedDurationMs`, selecting the legacy generation-window speed formula already used by the composer bar. `timedRequests` projects `ttftCount` — the population the TTFT sum was taken over, matching the neutral field's daemon semantics — while `generationWindowCount` carries `generationCount` separately so the generation average divides by its own population; backends without the optional field fall back to `timedRequests`.
- `samplesTruncated` rides on the snapshot as `timingSamplesTruncated` with `timingWindowSize` = the retained `recent` length, and `trendUsesSampleCount: true` instructs the speed summary to count the plotted main-source samples rather than the wider `ttftCount` total.
- `recent` samples become per-model `timingSamples`: only `main`-source, successful, fully timed entries (TTFT, generation window, and output tokens all present), sorted oldest-first — matching the daemon's "timed, non-internal responses" semantics; hook/compression maintenance calls are excluded. Failed entries become `failures.recent` with kind = HTTP status code when present, else the failure kind, else `unknown`; `failures.byKind` comes from the bucket's failure counters. Samples attach to the matching model entry, or to the aggregate entry in fallback mode.
- `tools` and `sources` stay undefined; `promptCount` stays 0 (Managed tracks LLM requests, not user turns).

### 4. `ManagedUsageTab` (`components/managed/ManagedUsageTab.tsx`, new)

The tab content S1's composition mounts. Props: `diagnostics: ManagedDiagnosticsProvider`, `sessionId`, `clientId`. It builds a stable `UsageStatsReader` that calls `diagnostics.getStatistics` with the tenant's `clientId`. Foreign-session envelopes and unsupported schema versions — whether rejected upfront by `JavaManagedAgentProvider`'s `requireDiagnosticSnapshot` (`Managed diagnostics identity mismatch`) or returned directly by another provider — degrade to `{ sessionId, promptCount: 0, models: {}, unavailable: true }` so the panel renders its documented unavailable state instead of a raw alert; transport/server errors still reject onto the retryable error path. It renders `TokenUsagePanel` with `pollIntervalMs={5000}`. The module imports no daemon SDK code and calls no daemon API.

### 5. i18n

Eight new keys in all five catalogs (EN/ZH/RU/AR in `token-usage-messages.ts`, plus `i18n-zh-tw.ts`): `tokenUsage.unknown`, `tokenUsage.apiTimeOnly`, `tokenUsage.toolTimeUnavailable`, `tokenUsage.allModels`, `tokenUsage.otherModels`, `tokenUsage.tokenCompositionNoCache`, `tokenUsage.trendWindow`, `tokenUsage.unknownCacheInput`.

### 6. Composition integration (user-authorized minimal cross-slice wiring)

This PR stacks on S1's `ManagedRightPanel` (PR #20197), whose neutral host is `{ reader?, provider, capabilities?, running, sessionId, clientId }`. S4 adds exactly one contribution entry — `kind: 'usage'`, title `tokenUsage.title`, hint `tokenUsage.open`, a GaugeIcon, `tabId: () => 'usage'` — rendering `ManagedUsageTab` from `host.provider.diagnostics`. Gating follows S1's contract idiom: conditional spreads in the contributions array (`tool_results` on `reader !== undefined`, `usage` on `capabilities?.diagnostics && provider.diagnostics`), with `capabilities`/`provider` in the memo deps; an absent contribution renders no tab, menu entry, or empty action, and the visible tab set is derived from the current contributions so a capability dropping mid-session removes its open tab. Two minimal contract extensions remain, explicitly authorized by the user because they live in S1-owned files:

- `reader` stays optional on the panel props/host, so a diagnostics-only session can mount the panel without a tool-results reader.
- `ManagedSessionsPage` derives `rightPanelAvailable` = (artifacts capability && toolResults reader) OR (diagnostics capability && diagnostics provider) from the effective capabilities (`summary?.capabilities` falling back to a last-known ref while a revision bump reloads the summary), and uses it for the home header toggle, the embedded header opener (labeled Outputs with the artifacts capability, Usage & Time otherwise), the panel mount gate, and the reader/capabilities props. A transient failed summary read no longer unmounts the panel — the usage tab surfaces its own read failure — and the reload window keeps the open tab instead of re-registering Outputs from the provider-wide reader.

The composer bar keeps opening the diagnostics statistics dialog; retargeting it to the usage tab remains a follow-up decision. The diagnostics dialog and all its tabs are untouched.

### 7. Review round 4 refinements (R1 ledger)

The first full review of the stacked head produced 19 findings; all are addressed in this revision:

- **TTFT population (R1-1).** `timedRequests` now projects `ttftCount` in both projections; the optional `generationWindowCount` keeps the generation average exact. Panel averages divide each sum by its own population, and a session with recorded TTFT but no qualifying generation windows still shows its First token figure.
- **Unavailable vs no-data (R1-5, R1-16).** `unsupported` / `not_recorded` / null statistics carry `unavailable: true`; the all-failed shape (requests recorded, tokens never reported) keeps request/failure counts with zero tokens and unknown cache instead of asserting "no API calls".
- **Unknown-cache honesty (R1-4).** The uncached legend entry and bar share are suppressed under `cacheHitUnknown`.
- **Time board honesty and accessibility (R1-18, R1-19).** The API-only legend drops the fabricated 100% share; the collapsed board exposes its composition label as an accessible name when the bar is absent.
- **Truncation disclosure (R1-13).** `timingSamplesTruncated` + `timingWindowSize` ride on the snapshot; the speed summary states the retained window.
- **Panel lifetime (R1-8, R1-15).** `rightPanelAvailable` no longer keys on the transient session signal; a last-known capabilities ref carrying its owning `provider` and `sessionId` (matched at render time rather than cleared in a passive effect, so the synchronous first frame of a switch never reads stale capabilities) keeps the reader, capabilities, and open tab stable across the summary reload window.
- **Embedded entry (R1-12).** The embedded header opener is gated on `rightPanelAvailable`, labels itself Usage & Time when only diagnostics exist, and passes `kind: 'usage'` (or `'tool_results'` with artifacts) so the first click opens the tab directly instead of stopping on the empty-actions card.
- **Test topology (R1-3, R1-7, R1-11).** The page-level usage cases live in a focused sibling `ManagedSessionsPage.usage.test.tsx` (the oversized page suite shrinks); `renderLoaded` accepts the neutral snapshot so the contract cases type-check; the capability-loss case changes only the capability flag.
- **Evidence honesty (R1-9, R1-10, R1-14, R1-17).** The E2E fixture mounts a themed portal host inside the token scope, rebalances every timing bucket so TTFT + generation ≤ latency (asserted in the rich case), the mobile overflow assertions measure the actual scroll container, and the new specs carry `@smoke` so the smoke lane and the WebKit mobile project collect them.
- **Merge hygiene (R1-2).** The unrelated CLI-test import edit is dropped; the file matches the base byte-for-byte.

### 8. Review round 5 refinements (R2 ledger + S5/S1 integration)

After S5 (#20207) landed onto `feat/panel-s4` and `feat/panel-s1` advanced (`3d1addb78676`), all 21 findings from the second full review (plus verify round-3 Finding #1) are addressed:

- **Non-succeeding outcomes (R2-1, Critical).** Both projections compute `api.totalErrors = Math.max(0, requests.total - requests.success)` so cancelled and interrupted calls are never certified as successes.
- **Unknown-cache bar and per-model honesty (R2-2, R2-3, verify Finding #1).** Session-unknown cache renders an unsplit `input` segment (`data-kind="input"`) alongside `output` so output never fills 100% of the bar; per-model `cacheHitUnknown` drops fabricated `cache 0.0%` captions and details, excludes unknown-cache buckets from the session cache-hit rate denominator, and discloses their input share via `tokenUsage.unknownCacheInput`.
- **Embedded opener direct open (R1-12).** The embedded header button passes `kind: 'tool_results' | 'usage'` through `openRightPanel`, landing directly on Usage & Time on the first click while keeping the generic home toggle's contribution picker (now hosting both Usage & Time and S5's Context Usage).
- **Identity mismatch degradation (R2-4).** `ManagedUsageTab` maps `JavaManagedAgentProvider`'s `Managed diagnostics identity mismatch` rejection (and direct mismatched envelopes) to `{ sessionId, promptCount: 0, models: {}, unavailable: true }` so the documented unavailable state renders in production.
- **Trend plotted count (R2-9).** Managed projections set `trendUsesSampleCount: true` so the speed summary reports the plotted sample count while Daemon keeps its full-session count (preserving Daemon DOM parity and existing tests).
- **Witness hardening (R2-5, R2-6, R1-14, R2-7, R2-8).** Page reload tests use embedded page-level `Refresh` to drop `summary` and switch `provider` mid-reload to exercise the `provider` key; adapter/panel/right-panel tests pin zero-request `unavailable === undefined`, distinct `totals` vs row buckets, two-model + overflow recent filtering, `partial` availability, non-sample `timingWindowSize`, unknown-cache `aria-label`, and `?? visibleTabs[0]` fallback; fixture call `r5` matches `bucketO` and the E2E checks every card; the mobile drawer test measures the drawer's inner shell and `[role="tabpanel"]` directly (excluding vaul's `::after` backdrop pseudo-element); programmatic focus return from closing the right panel marks `data-focus-restore="1"` so focus-open popovers like the context ring do not re-pop on Escape; both design docs align with the shipped code.

## Design decisions and rationale

- **Widen the prop type in place instead of adding a parallel prop.** A second `source` prop would duplicate the read path and force edits in S1-owned call sites. Structural compatibility of `DaemonSessionStatsStatus` with the neutral snapshot is enforced by typecheck, and the existing 2000-line panel test suite is the Daemon regression gate.
- **Optional `label` on model metrics.** Managed model keys are opaque 64-character hashes; rendering them raw would be unreadable. The neutral optional field keeps the daemon (which omits it) byte-identical while letting Managed show display names.
- **No activity-stats tool time in v1.** Honesty over completeness: execution-only, partially measured durations cannot be presented as the daemon's full-call time without a semantic flag and partial-coverage policy. The diagnostics dialog remains the full-fidelity surface; the usage panel states tool time is unavailable. A follow-up can add it with explicit semantics.
- **Fail-closed rules shared with the shipped composer adapter, with two panel-only honesty refinements.** `partial` acceptance and `usageKnown` gating follow the 2026-11-27 managed usage stats design. The panel projection additionally marks `unsupported` / `not_recorded` / null statistics unavailable (R1-5) and keeps request/failure counts with zero tokens for the all-failed shape (R1-16); the composer projection keeps its established empty fail-closed shape.
- **5 s Managed polling.** Matches `useManagedDiagnostics`' statistics cadence; the panel's visibility gating, in-flight dedup, manual refresh, and error pause/retry are reused unchanged.
- **Session identity and schema mismatches degrade uniformly to unavailable.** `JavaManagedAgentProvider`'s `requireDiagnosticSnapshot` rejects foreign-session envelopes and unsupported schema versions with `Managed diagnostics identity mismatch`; `ManagedUsageTab` maps that rejection — as well as any mismatched envelope returned directly by another provider — to `{ sessionId, promptCount: 0, models: {}, unavailable: true }` so the tab never borrows another session's data and renders the documented unavailable state instead of a raw error alert.

## Files affected

| File                                                                        | Change                                                                                     |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `packages/web-shell/client/components/artifacts/tokenUsageTotals.ts`        | Neutral panel snapshot, reader interface, optional metric fields                           |
| `packages/web-shell/client/components/artifacts/TokenUsagePanel.tsx`        | Neutral types, missing-tools/unknown-cache rendering, `pollIntervalMs`, sample trend count |
| `packages/web-shell/client/components/artifacts/TokenUsagePanel.module.css` | Neutral `--usage-input` token and `[data-kind='input']` bar/legend color                   |
| `packages/web-shell/client/components/artifacts/token-usage-messages.ts`    | New keys (EN/ZH/RU/AR)                                                                     |
| `packages/web-shell/client/i18n-zh-tw.ts`                                   | New keys (zh-TW)                                                                           |
| `packages/web-shell/client/components/managed/managed-usage-stats.ts`       | Panel projection adapter                                                                   |
| `packages/web-shell/client/components/managed/ManagedUsageTab.tsx`          | New tab content                                                                            |
| `packages/web-shell/client/components/managed/ManagedRightPanel.tsx`        | One usage contribution via conditional spread; optional reader                             |
| `packages/web-shell/client/components/managed/ManagedSessionsPage.tsx`      | Authorized `rightPanelAvailable` derivation, embedded opener, reload-window capabilities   |
| Collocated tests                                                            | Adapter, tab, panel missing-data, composition gating cases                                 |
| `docs/design/managed-usage-time-panel-reuse{,.zh-CN}.md`                    | This design                                                                                |

## Validation plan

- Unit: adapter projection (per-model, aggregate fallback, overflow, samples, failures, cache-unknown, fail-closed shapes, foreign session id); panel missing-data rendering (tools-undefined time board, unknown cache hero/legend/details, `pollIntervalMs`); tab reader wiring (identity, schema version, tenant options). The existing `TokenUsagePanel.test.tsx`, `managed-usage-stats.test.ts`, and `ComposerUsageStats.test.tsx` suites must pass unchanged as the Daemon/composer regression gate.
- `npm run build && npm run typecheck && npm run bundle` at the repo root.
- E2E (real Chromium, desktop + mobile viewports, private dev-server port): a harness mounting `ManagedUsageTab` with a mock diagnostics provider; baseline capture of the current diagnostics statistics dialog; Daemon panel before/after DOM parity on the same fixture. Screenshots accompany the PR.

## Acceptance criteria

- The Managed usage tab renders the same `TokenUsagePanel` boards as Daemon for the data the statistics envelope carries: token composition, per-model rows with display names, API time, performance cards, and the speed trend from real `recent` samples.
- Tool time and unknown cache usage render explicit unavailable states; no fabricated zeros appear for missing fields.
- Daemon rendering, cadence, and call sites are unchanged (existing suites green; DOM parity on fixture).
- A foreign-session statistics envelope never renders data in the tab.
- S1-owned files are edited only through the two authorized extensions in section 6; no daemon API is called from Managed code; diagnostics capabilities are untouched.

## Open questions

- Whether the composer bar should open the usage tab instead of the diagnostics statistics tab (S1 wiring decision; diagnostics entry preserved either way).
- Whether a follow-up should project activity-statistics tool time with an explicit execution-only semantics flag and partial-coverage policy.
