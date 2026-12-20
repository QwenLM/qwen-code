# Managed Agent Turn Timeline and Coarse Platform Wait Summary

[English](2026-12-18-managed-turn-timeline.md) | [简体中文](2026-12-18-managed-turn-timeline.zh-CN.md)

- **Status**: Implemented (S4 slice — standalone backend service/controller and Web Shell client/projection; parent integration completed in the same PR)
- **Date**: 2026-12-18

## Problem Statement

Managed Agent sessions already expose aggregate token/latency counters (`ManagedSessionDiagnosticsService`), activity counters (`ManagedSessionActivityService`), and sub-agent trace rows (`ManagedAgentTraceService`). However, they do not yet expose a unified, user-facing execution timeline (`executionSpans`) or coarse per-turn wall-clock and platform-wait summary that Web Shell's shared `UsageTimeline` component can render directly.

Without this layer:

1. Managed sessions cannot render the shared `UsageTimeline` in `TokenUsagePanel`, leaving users unable to distinguish model execution time, sub-agent/workflow spans, approval waiting, and pre-work setup/queueing delay.
2. Any naive synthesis risks fabricating tool timestamps, attributing truncated calls as platform wait, or leaking internal service/RPC terminology to end users.

## Goals

1. **Read-only, zero-DDL backend synthesis**: Add `ManagedTurnTimelineService` (`control-plane`) and `ManagedTurnTimelineController` (`server`) using only already-persisted session records.
2. **User-facing semantics only**: Emit coarse, end-user-comprehensible categories (`model_call`, `model_hook`, `model_compression`, `tool_call`, `child_agent`, `workflow`, `approval_wait`, `setup_or_queue`) without exposing internal infrastructure component names.
3. **Strict honesty and fail-closed boundaries**:
   - Enforce `ManagedAgentService.requireReadableSession(tenantId, actorId, sessionId)` before reading any store.
   - Never fabricate missing timestamps or convert unknown durations into `0`.
   - Record explicit `coverageReasons` and `availability: "partial"` whenever a data source lacks exact boundaries or is truncated.
4. **Standalone Web Shell client & pure projection**: Provide typed read-only fetching with strict `schemaVersion === 1` and `sessionId` identity verification, plus a pure projection module aligned 100% with `UsageTimeline.tsx` validation rules and zero `daemon/**` imports.

## Scope Boundaries

- **In scope (S4)**:
  - `ManagedTurnTimelineService` and `ManagedTurnTimelineController` (both `POST /api/agent/web-shell/v1/session-turn-timeline/query` and `GET /v1/agents/sessions/{sessionId}/turn-timeline`, returning `Cache-Control: no-store, private`).
  - Web Shell standalone files: `managed-usage-timeline-types.ts`, `managed-usage-timeline-client.ts`, `managed-usage-timeline.ts`, and their unit tests.
  - Java unit tests (`ManagedTurnTimelineServiceTest`), Spring Boot + H2 MockMvc integration tests (`ManagedTurnTimelineControllerTest`), `ModuleArchitectureTest`, Checkstyle, and SpotBugs.
- **No database DDL changes required**:
  - The timeline is synthesized purely from already-persisted records; `V1__managed_schema.sql` and Flyway migrations are untouched.
- **Completed by parent integration in the same PR (outside the isolated S4 slice)**:
  - Shared contract updates (`managed-agent-public-api.openapi.json`, `ApiModels.java`, `SurfaceRegistry.java`, `capability-parity/managed-surface.txt`).
  - UI wiring into `ManagedUsageTab.tsx`, `TokenUsagePanel.tsx`, and i18n message catalogs.

## Persisted Data Sources and Honesty Rules

| Interval / Summary                                                                        | Persisted Source                                                                                                     | Bounded Limit                     | Emission & Honesty Rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Turn boundaries                                                                           | `SessionQueryStore.listTurns` (`ma_turn`)                                                                            | `20` turns                        | Keeps valid non-negative timestamps (`<= 8.64e15`). `wallMs = completedAt - createdAt` only when `completedAt >= createdAt`; otherwise `null`. Records `turns_truncated` when `hasMore` is true.                                                                                                                                                                                                                                                                                                                                                                   |
| Model intervals (`kind: "model"`)                                                         | `ManagedExtensionRecordStore.findModelDiagnostics` (`recent` + `models`)                                             | Persisted `recent` cap (`20`)     | Emits when `at > 0` and `durationMs > 0` (`startMs = max(0, at - durationMs)`, `endMs = at`). Maps `modelKey` to sanitized display name; never exposes raw 64-hex hashes. Records `model_samples_truncated`, timing-relevant model `coverage.gaps` (excluding token-only `missing_usage`), and `model_timestamps_incomplete`.                                                                                                                                                                                                                                      |
| Tool intervals (`kind: "tool"`)                                                           | `ManagedExtensionRecordStore.findActivityStatistics` + `listActivity`                                                | `50` items                        | Emits only when explicit `executionStartedAt`/`startedAt` and `executionCompletedAt`/`completedAt` exist with `startMs < endMs`. Current persisted tool facts record `requestedAt` and `measurements.executionDurationMs` without exact execution start/end; these are skipped honestly with `coverageReasons += "tool_timestamps_unavailable"`.                                                                                                                                                                                                                   |
| Sub-agent / workflow intervals (`kind: "agent"`)                                          | `ManagedExtensionRecordStore.listChildRuns` (`domain = 'child_run'`, `task_kind IN ('child_agent', 'workflow')`)     | `50` tasks                        | Emits when `startedAt` and `settledAt` exist with `settledAt > startedAt`, omitting `label` so the client localizes `child_agent` and `workflow`. Unfinished or incomplete tasks are skipped with `agent_timestamps_incomplete`; sets `agent_tasks_truncated` when `hasMore`.                                                                                                                                                                                                                                                                                      |
| Approval wait intervals (`kind: "wait"`, `category: "approval_wait"`)                     | `EventProjectionStore.findTranscriptEvents` (`action.updated`) + optional `ManagedActionStore.find` / `publicTurnId` | `500` events, `30` action lookups | Pairs `"requested"` with terminal `"decided"`, `"expired"`, or `"cancelled"` events where `resolvedAt > requestedAt`. Open approvals are never closed with current wall-clock time; they record `approval_wait_in_progress` and keep the turn's `approvalWaitMs` as `null`. Truncated histories or orphan resolutions record `approval_events_truncated` / `approval_timestamps_incomplete` and also keep `approvalWaitMs` as `null`.                                                                                                                              |
| Preparation / queue wait (`kind: "wait"`, `category: "setup_or_queue"`, `inferred: true`) | Derived from `turn.createdAt` to first observed work/wait start attributed to that turn                              | Per-turn                          | Emits a span when `firstWorkStartMs - turn.createdAt >= 50 ms` and the turn is not affected by `model_samples_truncated` eviction, missing model statistics (`statistics == null` with gaps), or an unattributed overlapping work span (`spans_unattributed`). Sticky session-level gaps such as `legacy_history` still mark `availability = "partial"` in `coverageReasons` without suppressing clean subsequent turns; whenever `coverageReasons` is non-empty, `workMs` is a lower bound on observed work and `setupWaitMs` is an upper bound on platform wait. |

## API Contract (`schemaVersion: 1`)

### Endpoints

- `POST /api/agent/web-shell/v1/session-turn-timeline/query` (request body: `WebShellSessionRequest { "sessionId": "<id>" }`)
- `GET /v1/agents/sessions/{sessionId}/turn-timeline`

Both routes require tenant + actor authentication, authorize via `sessions.requireReadableSession(tenantId, actorId, sessionId)`, and respond with `Cache-Control: no-store, private`.

### Response Shape

```json
{
  "schemaVersion": 1,
  "sessionId": "sess_...",
  "availability": "available | partial | not_recorded",
  "coverageReasons": ["..."],
  "truncated": false,
  "spans": [
    {
      "id": "wait:setup:turn_1",
      "kind": "wait",
      "category": "setup_or_queue",
      "turnId": "turn_1",
      "startMs": 10000,
      "endMs": 10500,
      "inferred": true
    }
  ],
  "turns": [
    {
      "turnId": "turn_1",
      "status": "COMPLETED",
      "createdAt": 10000,
      "completedAt": 20000,
      "wallMs": 10000,
      "setupWaitMs": 500,
      "approvalWaitMs": 1500,
      "workMs": 5000
    }
  ]
}
```

### Invariants

1. `spans` is bounded to at most `200` entries; overflow keeps the latest `200`, sets `truncated: true`, and appends `"spans_truncated"`.
2. Every emitted span satisfies `0 <= startMs < endMs <= 8_640_000_000_000_000`, has a unique `id`, omits `null` optional fields (`category`, `label`, `agentId`, `turnId`), and is sorted ascending by `(startMs, endMs, id)`.
3. `turns` is bounded to at most `20` entries sorted ascending by `(createdAt, turnId)`. Overlapping `work` or `approval_wait` intervals within a turn are merged via interval union before summing, and clipped to `[turn.createdAt, turn.completedAt]`.
4. `availability` is `"not_recorded"` when both `spans` and `turns` are empty, `"available"` when data is present with empty `coverageReasons` and `truncated === false`, and `"partial"` otherwise.

## Web Shell Client and Projection Design

1. **`managed-usage-timeline-types.ts`**: Declares `ManagedTurnTimelineSnapshot`, `ManagedTurnTimelineSpan`, `ManagedTurnTimelineTurnSummary`, `ManagedUsageTimelineProjection`, and `ManagedUsageTimelineLabels`.
2. **`managed-usage-timeline-client.ts`**:
   - Validates `schemaVersion === 1`, `sessionId === expectedSessionId`, `availability` membership, and array/boolean field types via `validateManagedTurnTimelineSnapshot` (invoked by `JavaManagedAgentProvider.getTurnTimeline`), throwing `ManagedTurnTimelineIdentityError` on mismatch so cross-session payloads can never bleed into the active tab.
3. **`managed-usage-timeline.ts`**:
   - Pure projection `projectManagedTurnTimeline(snapshot, labels?)` that mirrors `UsageTimeline.tsx`'s `recorded()` filter (unique non-empty `id`, valid `kind`, safe-integer `0 <= startMs < endMs <= 8.64e15`, control-character stripping, caller-supplied localized category labels so shared helpers never call `t()` outside `I18nProvider`).
   - Provides `mergeManagedTimelineIntoPanelSnapshot(base, timeline, labels?)` with strict `schemaVersion === 1` and `sessionId` matching for minimal integration in `ManagedUsageTab`.

## Constraints and Risks

- **Surface registry & OpenAPI synchronization**: Adding `@RestController` routes requires registering both endpoints in `SurfaceRegistry`, `capability-parity/managed-surface.txt`, and `managed-agent-public-api.openapi.json` during parent integration so `SurfaceRegistryGateTest` and `ManagedAgentApiContractTest` stay green.
- **Tool timestamp coverage**: Until tool activity persistence records exact execution start/end timestamps, tool calls remain honestly omitted from `spans` with `tool_timestamps_unavailable`.
- **Event window depth**: `MAX_EVENT_SCAN = 500` bounds per-request read cost on long sessions; very chatty sessions may mark `approval_events_truncated` for older turns.

## Validation Plan and Acceptance Criteria

1. Java unit tests (`ManagedTurnTimelineServiceTest`) verify authorization-before-read, empty `not_recorded`, full span synthesis without internal-term leakage, honest skipping of unlocated tool activity, truncation guard for `setup_or_queue`, open approval non-fabrication, and `MAX_SPANS = 200` bounding.
2. Java Spring Boot + H2 MockMvc tests (`ManagedTurnTimelineControllerTest`) verify both HTTP routes, `Cache-Control: no-store, private`, cross-tenant/foreign-actor `404`, and blank `sessionId` `400`.
3. `ModuleArchitectureTest`, both Checkstyle executions (`checkstyle:check` and `checkstyle:check@runtime-broker-checkstyle`), and SpotBugs pass with zero violations.
4. Web Shell unit tests (`managed-usage-timeline-client.test.ts`, `managed-usage-timeline.test.ts`) verify client identity checks, pure projection invariants, and real `UsageTimeline` component rendering; Oxlint, ESLint, Prettier, and `packages/web-shell` TypeScript typecheck pass with zero errors.
