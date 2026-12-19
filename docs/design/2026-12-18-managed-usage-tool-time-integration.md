# Managed Usage & Time: Tool Execution Timing and Subtree Rollup Integration (S1)

[English](2026-12-18-managed-usage-tool-time-integration.md) | [简体中文](2026-12-18-managed-usage-tool-time-integration.zh-CN.md)

- **Status:** Implemented (Slice S1)
- **Date:** 2026-12-18
- **Scope:** `@qwen-code/web-shell` Managed `Usage & Time` (`ManagedUsageTab` -> `TokenUsagePanel`)

## Problem Statement

The Managed Agent backend already exposes durable tool execution timing and bounded subtree rollups through `POST /api/agent/web-shell/v1/session-activity-stats/query` and the `includeChildren` request option on both `session-stats/query` and `session-activity-stats/query` (landed in PR #20183 and PR #20317). However, the Web Shell Managed `Usage & Time` tab (`ManagedUsageTab`) previously queried only `getStatistics` without `includeChildren` and always left `SessionUsagePanelSnapshot.tools` undefined, causing the shared `TokenUsagePanel` to display `"Tool time is unavailable from this backend."` and omit the Tools board and child-agent breakdown.

## Current State

- `JavaManagedAgentClient.getDiagnosticStatistics` and `getActivityStatistics` send only `{ sessionId }`, without forwarding `includeChildren`.
- `ManagedUsageTab` queries only `diagnostics.getStatistics(sessionId, { clientId })`.
- `managedDiagnosticStatsToPanelSnapshot` projects model token/latency/speed statistics only; `tools` and `sources` stay `undefined`.
- `TokenUsagePanel` assumes any reported tool duration follows Daemon semantics (`tokenUsage.approvalTimeNote`: `"Tool durations include time spent waiting for approval."`) and has no partial-coverage indicator for tool timing.

## Goals

1. Wire `includeChildren?: boolean` through `ManagedDiagnosticsProvider`, `JavaManagedAgentClient`, and `JavaManagedAgentProvider` for `getStatistics` and `getActivityStatistics` without breaking existing callers or wire payloads when omitted/false.
2. Fetch `getStatistics` and optional `getActivityStatistics` in parallel in `ManagedUsageTab` with fail-closed graceful degradation: missing, throwing, rejecting, foreign, wrong-schema, `unsupported`, `not_recorded`, or unmeasured activity envelopes must degrade only tool timing to `tools: undefined` without blocking model statistics.
3. Project `ManagedDiagnosticActivityStats` (both self-scope `toolBuckets` + `otherTools` and subtree `rollup` with `attributedMs`/`overlapMs`) and `ManagedDiagnosticStats.rollup` (subtree model totals and `sources`) into `SessionUsagePanelSnapshot`.
4. Preserve honest timing semantics in `TokenUsagePanel`:
   - `toolTimingScope: 'execution_only'` replaces Daemon's approval-wait note with an execution-only explanation.
   - `toolTimingPartial: true` displays a partial-coverage disclosure whenever coverage reasons, omitted/truncated descendants, unmeasured calls, or `timingComplete: false` apply.
5. Keep Daemon `TokenUsagePanel` rendering byte-for-byte unchanged and keep `@qwen-code/web-shell/transcript` export bundles free of `tokenUsage.*` strings.

## Scope Boundaries

- **In scope (S1):**
  - `packages/web-shell/client/components/managed/managed-agent-provider.ts`
  - `packages/web-shell/client/components/managed/java-managed-agent-client.ts`
  - `packages/web-shell/client/components/managed/java-managed-agent-provider.ts`
  - `packages/web-shell/client/components/managed/managed-usage-stats.ts`
  - `packages/web-shell/client/components/managed/ManagedUsageTab.tsx`
  - `packages/web-shell/client/components/artifacts/tokenUsageTotals.ts`
  - `packages/web-shell/client/components/artifacts/TokenUsagePanel.tsx`
  - `packages/web-shell/client/components/artifacts/token-usage-messages.ts`
  - `packages/web-shell/client/i18n-zh-tw.ts`
  - Collocated unit/topic tests and this bilingual design document pair.
- **Out of scope:** `packages/managed-agent-server/**`, `packages/cli/**`, `ManagedDiagnosticsPanel.tsx`, `ManagedRightPanel.tsx`, `ManagedSessionsPage.tsx`, and `UsageTimeline.tsx` (owned by parallel slices S2/S3/S4).

## Proposed Solution

### 1. Transport and Provider Forwarding

- Add `includeChildren?: boolean` to `ManagedDiagnosticsProvider.getStatistics` and `getActivityStatistics` options, and export `ManagedDiagnosticActivityStats`.
- In `JavaManagedAgentClient`, add an optional 3rd parameter `options?: { includeChildren?: boolean }` to `getDiagnosticStatistics` and `getActivityStatistics`. Include `includeChildren: true` in the JSON body only when `options?.includeChildren === true`; omission and `false` keep `{ sessionId }` unchanged.
- In `JavaManagedAgentProvider`, forward `request.includeChildren ? { includeChildren: true } : undefined` to the client while retaining `requireDiagnosticSnapshot` identity checks.

### 2. Safe Projection (`managed-usage-stats.ts`)

- Extend `managedDiagnosticStatsToPanelSnapshot(stats, labels?, options?)` with `options?: { activityStats?: ManagedDiagnosticActivityStats | null; includeChildren?: boolean }` and `labels.otherTools?: string`.
- **Subtree vs. self selection:** When `includeChildren === true` and `stats.rollup` has `scope === 'subtree'`, usable availability (`'available' | 'partial'`), and non-null `statistics`, project model buckets from `stats.rollup.statistics` and project usable child entries from `stats.rollup.sources` into `SessionUsagePanelSnapshot.sources` (omitting `sources` when empty or unrecorded so the "By agent" toggle does not appear for single-session runs).
- **Activity identity and eligibility:** Reject `activityStats` unless `schemaVersion === 1` and `sessionId === stats.sessionId`. When `includeChildren === true` and `stats.rollup` is either absent or usable, prefer `activityStats.rollup` if `scope === 'subtree'` and availability is `'available' | 'partial'`; otherwise fall back to `activityStats.statistics` (marking `toolTimingPartial: true` if model rollup includes/omits descendants).
- **Zero-fabrication rule:** Count measured samples across all projected buckets (`executionDurationSamples` in self-scope; `measuredCount` in rollup). If `totalMeasuredSamples <= 0`, return `tools: undefined` instead of fabricating `0s`.
- **Counter parsing & saturation:** Parse `ManagedDiagnosticDecimalCounter` strings strictly via `/^\d+$/` + `BigInt`, saturating at `Number.MAX_SAFE_INTEGER` and using saturating addition for totals. Malformed strings never produce `NaN`; they degrade that bucket's timing to unmeasured and set `toolTimingPartial: true`. Clamp `overlapMs <= durationMs` and `attributedMs <= durationMs - overlapMs`.
- **Tool name normalization & stable keys:** Strip leading `hosted: `, `builtin: `, and `mcp: ` prefixes for clean display and `TOOL_DISPLAY_NAMES` localization. Use the stripped name as the `byName` key when unique, safe (guarding `__proto__`/`constructor`/`prototype`), and not an MCP tool colliding with `NESTED_RUN_TOOLS` (`agent`, `task`, `workflow`, `advisor`, `exec`). On collision or guarded names, retain the stable bucket key and attach `label` for display. Project `otherTools` with localized `labels.otherTools`.
- **Honest partial coverage:** Set `toolTimingScope: 'execution_only'` whenever Managed tool timing is projected, and set `toolTimingPartial: true` whenever `availability === 'partial'`, `coverageReasons` is non-empty, `rollup.truncated`, `rollup.childSessionsOmitted > 0`, any rollup tool has `timingComplete === false`, any self-scope bucket has `executionDurationSamples < expectedTimed` (excluding `not_started` calls), or any counter fails validation.

### 3. Shared Panel & Five-Locale Copy

- Add optional `label?: string` on `SessionUsageToolMetrics`, plus optional `toolTimingScope?: 'execution_only'` and `toolTimingPartial?: boolean` on `SessionUsagePanelSnapshot` (`DaemonSessionStatsStatus` remains 100% assignable without changes).
- In `TokenUsagePanel`:
  - Render `tool.label ?? name` in `TimeSection` and `ToolSection` while keeping `title={name}` and `key={name}`.
  - When `toolTimingScope === 'execution_only'`, render `tokenUsage.executionOnlyTimeNote` instead of `tokenUsage.approvalTimeNote`.
  - When `toolTimingPartial` is `true`, render `tokenUsage.toolTimingPartialNote`.
  - When both fields are omitted (Daemon), DOM output is byte-for-byte unchanged.
- Add `tokenUsage.executionOnlyTimeNote`, `tokenUsage.toolTimingPartialNote`, and `tokenUsage.otherTools` across all 5 locales (`en`, `zh-CN`, `ru`, `ar` in `token-usage-messages.ts`; `zh-TW` in `i18n-zh-tw.ts`), preserving transcript stub isolation.

### 4. Parallel Fetch in `ManagedUsageTab`

- On initial load (or while a turn/approval is in progress), issue `diagnostics.getStatistics(sessionId, { clientId, includeChildren: true })`, optional `diagnostics.getActivityStatistics(sessionId, { clientId, includeChildren: true })`, and optional `diagnostics.getTurnTimeline(sessionId, { clientId })` in parallel.
- While the session is idle and model/activity signatures are unchanged, reuse the cached validated timeline snapshot instead of repeating `getTurnTimeline` on every 5-second poll, and refresh immediately when stats/activity change or when switching sessions.
- Wrap `getActivityStatistics` and `getTurnTimeline` invocations in synchronous `try/catch` + `.catch(() => null)` so missing methods, `vi.fn()` stubs returning `undefined`, synchronous throws, or rejected promises never block `getStatistics` or trigger unhandled rejections.

## Design Decisions and Rationale

- **Automatic subtree rollup when available (no extra scope toggle):** Mirrors Daemon's `TokenUsagePanel` UX where the full session tree is shown with a "By model / By agent" toggle in Tokens and wrapper overlap disclosed in `Excluded tool time`. Avoids adding unrequested chrome while keeping `includeChildren: false` available at the projection layer.
- **Saturating `BigInt` parser over `Number()`:** Backend counters use `BigInteger.toString()` and can exceed IEEE-754 safe integer precision; strict digit validation + `BigInt` saturation eliminates precision loss and `NaN` propagation.
- **Disambiguating MCP tools named like wrappers:** `TokenUsagePanel` treats keys in `NESTED_RUN_TOOLS` as nested subagent wrappers. Keeping the raw `mcp:*` key with `label` prevents an MCP tool named `mcp: agent` from being misclassified as a nested wrapper.

## Constraints and Risks

- **Scope mismatch risk:** Pairing self-only models with subtree tools would misalign wrapper overlap calculations. Guarded by blocking `activityStats.rollup` whenever `stats.rollup` is explicitly present and unusable, and by marking `toolTimingPartial: true` when model rollup has descendants but activity falls back to self-scope.
- **Transcript bundle isolation:** All new i18n keys live exclusively in `token-usage-messages.ts` (stubbed for `dist/transcript.js`) and `i18n-zh-tw.ts` (excluded from `dist/transcript.js`), verified by `build-artifact.test.ts`.
- **Integration with S2/S3/S4 (completed in this PR):** `ManagedUsageTab` merges persisted turn timeline spans from `getTurnTimeline` into `SessionUsagePanelSnapshot.executionSpans` (rendered by the shared `UsageTimeline`) and passes the capability-gated `ManagedComponentTimingsSection` through `TokenUsagePanel`'s `footer` slot only when `capabilities.componentTimings === true`.

## Validation Plan and Acceptance Criteria

1. Focused unit suites pass:
   - `TokenUsagePanel*.test.tsx` (including Daemon and neutral contract tests)
   - `managed-usage-stats*.test.ts` (including new `managed-usage-stats.tool-time.test.ts`)
   - `ManagedUsageTab.test.tsx`
   - `java-managed-agent-client*.test.ts` & `java-managed-agent-provider*.test.ts`
   - `managed-usage-polling-parity.test.tsx` & `ManagedRightPanel.usage.test.tsx`
   - `build-artifact.test.ts` (after rebuilding `@qwen-code/web-shell` dist)
2. `oxlint`, `eslint`, `prettier --check`, and `@qwen-code/web-shell` `typecheck` pass cleanly.
3. At least two consecutive clean self-audit passes over the full diff confirm zero cross-session leaks, zero partial-coverage misreporting, zero counter overflow/NaN bugs, and zero Daemon regressions.
