# Managed Trajectory Phase Timings & Trace Drill-Down (P0 + P1)

> Language: English | [简体中文](./2026-12-17-managed-trajectory-phase-timings.zh-CN.md)

- **Status:** Implemented across **S1–S5** — Slices **S1** (P0), **S2** (Java sanitized phase timing model & `V7__add_phase_timings.sql`), and **S3** (`@qwen-code/sdk-protocol`) are merged; **S4** (read-only diagnostics API + OpenAPI + `capability-parity` + Web Shell provider/client) and **S5** (Web Shell segmented timeline bars, `Trace ID` copy & safe `buildTraceUrl` drill-down, and Playwright E2E) are implemented in this stack.
- **Date:** 2026-12-17
- **Related designs:**
  - [Managed Agent Trace Phase Timings](./2026-12-14-managed-agent-trace-phase-timings.md)
  - [Web Shell Managed Trajectory Reuse](./web-shell-managed-trajectory-reuse.md)

## 1. Problem Background

In a Managed Agent deployment, a single user Turn and its Tool calls traverse multiple distributed components: the Java Control Plane (`HarnessCoordinator`, Action Parking), Harness placement and request queues (`HarnessPoolConnector`, `HarnessRequestChannel`), the Runtime Broker (`RuntimeExecutionDispatcher`, `SharedDispatchWait`), and the remote/sandboxed Worker runtime.

Two observability gaps make slow Managed turns difficult to diagnose in Web Shell Trajectory today:

1. **Unexplained wall-clock gaps in Trajectory:** Managed Trajectory currently projects model request durations and Worker-side `executionDurationMs` (from `managed-tool-measurements/1`), but omits the time spent waiting for Harness claim, Harness queue delivery, Runtime environment provisioning, approval parking, shared Runtime slot waits, Broker dispatch overhead, and result settlement/delivery. Users see long empty stretches between blocks with no visibility into which subsystem waited.
2. **Disconnect between OpenTelemetry and Trajectory:** The Java Control Plane and Runtime Broker already emit OTel spans, Micrometer histograms, and persist W3C `traceparent` on `ma_turn` and `ma_tool_execution` (see [Managed Agent Trace Phase Timings](./2026-12-14-managed-agent-trace-phase-timings.md)), yet Trajectory surfaces neither sanitized phase breakdowns nor a validated W3C `traceId` for operator trace drill-down.

## 2. Architecture Boundaries & Invariants

Every slice (S1–S5) must uphold the following hard boundaries:

1. **History page vs. live SSE granularity:** Detailed phase breakdowns are served on demand alongside Trajectory history reads rather than bloating live SSE delta frames. Live streaming keeps its existing lightweight delta contract; once a Turn enters streaming or a Tool execution settles, phase timings become queryable via the read-only diagnostics surface.
2. **Zero protocol or journal mutation:**
   - Do **not** modify `managed-tool-measurements/1` (`ManagedToolMeasurements`) or any Worker measurement packet schema.
   - Do **not** touch `ma_session_journal_tx`, `ma_turn.payload_digest`, `ma_tool_execution.request_digest`, canonical JSON signatures, or optimistic lock `version` / `record_version` columns.
   - `phase_timings_json` has the exact same diagnostic-only status as `traceparent` and `tracestate`: strictly excluded from all digests, journal hash chains, and idempotency checks. Idempotent replay (matching `Idempotency-Key` / `ma_request_receipt`) must never overwrite the originally recorded values or alter replay equivalence.
3. **Frozen V1 baseline & additive V7 Flyway migration:**
   - `V1__managed_schema.sql` is frozen by `ManagedSchema.FROZEN_V1_SHA256` and must never be edited in place.
   - Schema changes land in an incremental Flyway migration: `packages/managed-agent-server/persistence/src/main/resources/db/managed-schema/V7__add_phase_timings.sql`.
   - Both `ma_turn` and `ma_tool_execution` gain a nullable `phase_timings_json VARCHAR(1024)` column with no foreign keys and strict MySQL 8.4 `sql_mode` compatibility.
4. **Closed allowlist sanitization (zero topology leakage):**
   - Only non-negative integer millisecond durations (`>= 0`) and bounded non-negative integer counters (`dispatchAttempts >= 0`) may be persisted or returned.
   - Never persist or expose `instance_id`, `boot_id`, hostnames, SSH paths, Worker URLs, tool payloads, credentials, `tracestate`, `spanId`, or exception stack traces.
   - Trace drill-down exposes only a validated 32-character lowercase hexadecimal W3C `traceId` via `TraceContext.extractTraceId(String)`. Invalid or missing `traceparent` yields `null`.
   - Missing phases stay absent (`null` in Java, omitted in JSON) and are **never fabricated as `0`**.
5. **Zero daemon dependency in `managed-host`:** Web Shell Trajectory and Managed diagnostics clients operate solely through Managed HTTP/SDK contracts; `managed-host` requires zero local daemon dependency.
6. **Non-blocking best-effort capture:** Any failure while recording `phase_timings_json` must be caught and logged at debug/warn level without failing, delaying, or altering Turn or Tool execution state machines.
7. **Module architecture & class-size ratchet:** `contracts` and `runtime-broker` depend on neither Spring nor SQL; `control-plane` does not depend on SQL; no split packages across modules; `ClassSizeRatchetTest` thresholds are never raised.

## 3. End-to-End Slice Plan (P0 + P1: S1–S5)

| Slice       | Scope                                                                                                                                                                  | Primary Packages / Modules                                                                                                 | Delivery Status               |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| **S1 (P0)** | Surface existing wall-clock/request/Worker `executionDurationMs` gaps clearly in Trajectory without new backend persistence                                            | `packages/web-shell`                                                                                                       | Merged                        |
| **S2 (P1)** | Java sanitized timing models, `TraceContext.extractTraceId`, `V7__add_phase_timings.sql`, persistence read/write, and Control-Plane / Adapters / Broker capture wiring | `packages/managed-agent-server/{contracts,persistence,adapters,control-plane,runtime-broker,verification}`, `docs/design/` | Merged                        |
| **S3 (P1)** | Shared TypeScript protocol types and schemas for Turn/Tool phase timings and optional `traceId`                                                                        | `packages/sdk-protocol`, `packages/sdk-typescript`                                                                         | Merged                        |
| **S4 (P1)** | Read-only Managed diagnostics HTTP endpoints, OpenAPI specification, capability parity, and Web Shell provider/client wiring                                           | `packages/managed-agent-server/{contracts,control-plane,server,verification}`, `packages/cli`, `packages/web-shell`        | Implemented in base slice     |
| **S5 (P1)** | Web Shell Trajectory segmented phase timing bars, breakdown tooltip/details, `Trace ID` copy & safe `buildTraceUrl` drill-down, and Playwright E2E                     | `packages/web-shell`                                                                                                       | **Implemented in this slice** |

## 4. Detailed Contracts

### 4.1 P0 Baseline (S1)

- Clarifies existing Trajectory timing gaps using already-available transcript timing frames and `managed-tool-measurements/1` `executionDurationMs`.
- Establishes clear visual distinction between measured execution duration and unattributed wall-clock gaps so P1 segments drop into the same timeline grammar cleanly.

### 4.2 Java Sanitized Models & Persistence (S2 — Implemented)

#### Schema Migration (`V7__add_phase_timings.sql`)

```sql
ALTER TABLE ma_turn
    ADD COLUMN phase_timings_json VARCHAR(1024)
        COMMENT 'Trace-only sanitized JSON object of non-negative Turn phase timings; excluded from all digests and idempotency checks.';

ALTER TABLE ma_tool_execution
    ADD COLUMN phase_timings_json VARCHAR(1024)
        COMMENT 'Trace-only sanitized JSON object of non-negative Tool execution phase timings; excluded from all digests and idempotency checks.';
```

`ManagedSchemaContract.COLUMN_PHASE_TIMINGS_JSON` (`"phase_timings_json"`), `ManagedSchemaContract.PHASE_TIMINGS_JSON_MAX_LENGTH` (`1024`), and `ManagedSchemaProjection` (`TURN` and `TOOL_EXECUTION`) stay synchronized with V7.

#### Sanitized Value Objects (`com.alibaba.qwen.code.managedagent.contracts.telemetry`)

- **`TurnPhaseTimings`** (`MAX_JSON_BYTES = 1024`, closed allowlist):
  - `claimWaitMs` (`Long`, nullable, `>= 0`) — observed wait for a Harness holder claim in `HarnessPoolConnector.awaitClaim`.
  - `harnessQueueWaitMs` (`Long`, nullable, `>= 0`) — observed request queue wait in `HarnessRequestChannel` (`Outcome.queueWaitMillis()` with monotonic clock fallback matching OTel/Micrometer).
  - `harnessExecutionMs` (`Long`, nullable, `>= 0`) — observed Harness request execution duration in `HarnessRequestChannel` (`Outcome.executionMillis()` with monotonic clock fallback when delivered).
  - `environmentProvisionMs` (`Long`, nullable, `>= 0`) — observed Runtime/workspace warm-up duration in `HarnessCoordinator.prepareRuntime` (omitted when no workspace warming ran).
  - `dispatchAttempts` (`Integer`, nullable, `>= 0`) — monotonic maximum dispatch attempt count (`claimed.retryCount() + 1`) observed by `HarnessCoordinator`.
- **`ToolPhaseTimings`** (`MAX_JSON_BYTES = 1024`, closed allowlist):
  - `approvalWaitMs` (`Long`, nullable, `>= 0`) — observed wait between approval Action creation (`ma_session_record.gmt_create`) and decision settlement (`settled_at`), strictly matched by `(tenant_id, session_id, prompt_id = turn_id, functionCallId = tool_call_id)` and recorded only when `settled_at >= gmt_create`. Omitted when no approval occurred or clocks moved backward.
  - `runtimeWaitMs` (`Long`, nullable, `>= 0`) — observed Broker wait from `RuntimeExecutionDispatcher.beginDispatch` (including `claimDispatch` / `claimValidatedDispatch`, `SharedDispatchWait`, `enterExecuting`, and external Shell channel opening) until Worker invocation begins.
  - `brokerDispatchMs` (`Long`, nullable, `>= 0`) — observed pure Broker dispatch/transport/polling overhead:
    - For `managed-tool-measurements/1` (v4 measured) calls where Worker `diagnostics.measurements.executionDurationMs` is present: `max(0, invokeRoundTripMs - workerExecutionMs)`.
    - For asynchronous v3/v4 calls where the initial dispatch RPC returns before settlement (and no `executionDurationMs` is available): the initial dispatch RPC round-trip duration.
    - For synchronous legacy v2 calls without Worker `executionDurationMs`: **omitted (`null`)** so Worker execution time is never misreported as Broker overhead.
  - `deliveryMs` (`Long`, nullable, `>= 0`) — observed post-invocation delivery duration in `RuntimeExecutionDispatcher` covering external Shell result move, `settleExecution`, and `acknowledgePersistedTools` (omitted on failed/unknown executions).
- **`TraceContext.extractTraceId(String rawTraceparent)`**: validates W3C `traceparent` and returns only the 32-character lowercase hex `traceId` or `null`. Never returns `tracestate` or `spanId`.
- **Serialization & strict validation rules:**
  - `toJson()` omits `null` fields, returns `null` when empty, and enforces `<= 1024` UTF-8 bytes.
  - `parse(String)` enables `FAIL_ON_TRAILING_TOKENS` and `FAIL_ON_READING_DUP_TREE_KEY`, enforces `<= 1024` UTF-8 bytes, requires a JSON object, rejects any key outside the closed allowlist, requires exact non-negative integral numbers within `Long`/`Integer` bounds, and returns `null` for blank or all-null objects.
  - `parseOrNull(String)` degrades gracefully to `null` for malformed persisted rows on read/merge paths.

#### Repository Read/Write Interfaces Prepared for S4

- **`TurnExecutionStore`**:
  - `mergeTurnPhaseTimings(String tenantId, String sessionId, String turnId, TurnPhaseTimings timings)` — compare-and-set merge without a transaction, updating only `ma_turn.phase_timings_json`: a Turn's first write is one conditional UPDATE, and a write that lost a race re-reads the column and retries (at most three attempts, best effort).
- **`SessionQueryStore`** (returns `TurnPhaseDiagnostics(String turnId, String promptId, TurnPhaseTimings phaseTimings, String traceId)`):
  - `findTurnPhaseDiagnostics(String tenantId, String sessionId, String turnId)`
  - `listTurnPhaseDiagnostics(String tenantId, String sessionId)`
  - `findTurnPhaseDiagnosticsByPromptIds(String tenantId, String sessionId, Collection<String> promptIds)`
- **`ToolExecutionRepository`** (returns `ToolExecutionPhaseDiagnostics(String executionCallId, String turnId, String toolCallId, ToolPhaseTimings phaseTimings, String traceId)`):
  - `mergePhaseTimings(String executionCallId, ToolPhaseTimings timings)` — transactional row-locked merge updating only `ma_tool_execution.phase_timings_json`, with best-effort multi-tenant `approvalWaitMs` backfill from settled `ma_session_record` `ACTION` rows.
  - `mergePhaseTimingsByToolCall(String harnessSessionId, String turnId, String toolCallId, ToolPhaseTimings timings)`
  - `findPhaseDiagnostics(String executionCallId)`
  - `listPhaseDiagnosticsBySession(String harnessSessionId)`
  - `listPhaseDiagnosticsByToolCalls(String harnessSessionId, Collection<String> toolCallIds)`

### 4.3 Shared Protocol Contract (S3 — Implemented Locally)

- Adds optional, backwards-compatible TypeScript definitions in `packages/sdk-protocol` mirroring the exact camelCase field names of `ToolPhaseTimings` (`DaemonTranscriptToolPhaseBreakdown`) and optional `traceId?: string` (32-char lowercase hex), together with strict validators `normalizeTranscriptTraceId` and `extractToolPhaseBreakdown`.
- All timing fields remain optional so older servers or partial captures decode cleanly without fabricating `0`.

### 4.4 Read-Only Diagnostics API, OpenAPI & Web Shell Provider (S4 — Implemented in This Slice)

- **Configuration toggle (`qwen.managed-agent.diagnostics.expose-trace-id`, default `true`):**
  - Declared in `ManagedAgentSettings.Diagnostics`, `ManagedAgentProperties.Diagnostics`, and `application.yml`, synchronized with `packages/managed-agent-server/configuration-descriptions.json` and the generated EN/ZH configuration references.
  - When `false`, Turn and Tool diagnostic responses return `traceId: null`, and component-timing diagnostics (`component-timings` / `session-component-timings/query`) redact `recentTurns[].traceId`, `recentTurns[].traceUrl`, and `slowCalls[].traceId` to `null` while keeping all timing fields. On turn-timings pages whose entries only carry a redacted `traceId`, `availability` reports `not_recorded` so hidden trace presence is not leaked. When `true`, only a non-zero 32-char lowercase hex `traceId` validated via `TraceContext.normalizeTraceId` is emitted; `tracestate` and `spanId` are never exposed.
- **Persistence toggle (`qwen.managed-agent.diagnostics.phase-timings-persistence-enabled`, default `true`, follow-up #21706):**
  - Declared alongside `expose-trace-id` in `ManagedAgentSettings.Diagnostics`, `ManagedAgentProperties.Diagnostics`, and `application.yml` (`QWEN_MANAGED_AGENT_DIAGNOSTICS_PHASE_TIMINGS_PERSISTENCE_ENABLED`), synchronized with `configuration-descriptions.json` and EN/ZH configuration references.
  - When `false`, Turn dispatch/retries (`HarnessCoordinator`, `AgentTurnPhaseTimings`), approval settlement (`JdbcManagedActionStore`), and Tool execution (`RuntimeExecutionDispatcher`, `JdbcToolExecutionPhaseTimings`) skip all `phase_timings_json` reads/writes and approval-wait backfill queries, while OpenTelemetry spans, span attributes, Micrometer metrics, and `traceparent` propagation remain intact under their own settings.
  - Externally managed schema validation (`ManagedSchema.ValidationOptions.forPhaseTimingsPersistence(false)`, wired into `ManagedAgentPersistenceConfiguration` when `schema.initialize-enabled=false` and `ManagedAgentPreflight`) tolerates either or both `ma_turn.phase_timings_json` and `ma_tool_execution.phase_timings_json` being absent, continues strictly validating any column that is present (`VARCHAR(1024)`, nullable), and keeps rejecting all unrelated schema mismatches. Non-diagnostic hot-path readers (`AgentStoreRows`, `JdbcToolExecutionRepository.findHarnessExecutions`, `WorkspaceRecoveryReader`) exclude `phase_timings_json` via `ManagedSchemaProjection.columnsWithout(...)` so missing V7 columns never break execution or recovery. `V7__add_phase_timings.sql`, Flyway history, Flyway baseline strictness, and existing data are preserved.
  - On read-only diagnostics when disabled, neither Turn nor Tool queries select `phase_timings_json`; both consistently return `phaseTimings: null` (never `0`) while preserving Session authorization and `expose-trace-id` rules (`ManagedSessionActivityService` skips `ma_tool_execution` entirely when both persistence and `expose-trace-id` are `false`). `ManagedSessionTurnTimingsService` reports `availability: "partial"` when visible `traceId` values are present and `"unsupported"` otherwise (preventing hidden `traceId` side-channel leaks when `expose-trace-id=false`).
  - **Web Shell impact & re-enabling prerequisites:** Web Shell Trajectory degrades to P0 coarse Turn phases (`wallMs`, `dispatchWaitMs`, event-derived `environmentProvisionMs`, model `requestMs`), executor-measured Tool `executionDurationMs`, and optional `traceId` drill-down (when `expose-trace-id=true`) without rendering `0 ms` placeholders; server-persisted P1 Turn/Tool phase breakdowns are absent. Before re-enabling `phase-timings-persistence-enabled=true` on an externally managed database, apply the V7 nullable `VARCHAR(1024)` `phase_timings_json` columns on both `ma_turn` and `ma_tool_execution`.
- **Dual-surface read-only Turn phase timings endpoints (`Cache-Control: private, no-store`, strictly gated by `sessions.requireReadableSession` with uniform 404 for cross-tenant/unauthorized actors):**
  - Public: `GET /v1/agents/sessions/{sessionId}/turn-timings` (optional `turn_id` single-turn filter, or subject-bound `cursor` + `limit` in `1..100`, default `20`; `cursor` and `turn_id` are mutually exclusive and combining them returns HTTP 400 `invalid_cursor`).
  - WebShell: `POST /api/agent/web-shell/v1/session-turn-timings/query` (`WebShellTurnTimingsQueryRequest`: required `sessionId`, optional `turnIds` up to 100 items, `cursor` mutually exclusive with `turnIds` returning HTTP 400 `invalid_cursor`, `limit` in `1..100` — defaults to `20` when paginating without `turnIds`, returns all matching requested `turnIds` up to 100 when `limit` is omitted, and caps at `limit` with `nextCursor` omitted and `hasMore: true` only when matches exceed `limit`; unknown fields rejected).
  - Response `ManagedDiagnosticTurnTimingsPage`: `{ schemaVersion: 1, sessionId, availability: "available" | "partial" | "not_recorded" | "unsupported", items: [{ turnId, promptId, phaseTimings, traceId }], hasMore, nextCursor }`.
- **Incremental `session-activity/query` (`kind=tools`) enrichment:**
  - `ManagedSessionActivityService` optionally injects `ToolExecutionRepository` and runs tenant-scoped batched lookups by `(tenantId, session.sessionId())` (joining `ma_runtime_binding` on `(binding_id, runtime_generation)` with Java-side tenant re-verification), matching by `executionCallId` first and unambiguously by `functionCallId` (excluding `:process` child rows) second, gracefully degrading to `null` when the repository is not wired. Appends optional `phaseTimings` and toggle-gated `traceId` without modifying existing `measurements.executionDurationMs` or any other legacy fields.
- **OpenAPI, `SurfaceRegistry`, `capability-parity`, and Web Shell TS Provider/Client:**
  - Updated `managed-agent-public-api.openapi.json` (advancing `info.version`), `SurfaceRegistry` (`SESSION_TURN_TIMINGS`), `SurfaceAdmissionAcceptanceTest`, `ManagedAgentApiContractTest`, `managed-surface.txt`, and `packages/cli/src/serve/capability-parity.ts`, and regenerated `packages/web-shell/client/components/managed/generated/managed-agent-api.ts`.
  - Exported `ManagedTurnPhaseTimings`, `ManagedToolPhaseTimings`, `ManagedDiagnosticTurnTimingItem`, `ManagedDiagnosticTurnTimingsPage`, `ManagedDiagnosticToolActivity`, and `ManagedDiagnosticTurnTimingsQuery` from `managed-agent-provider.ts`, adding optional `listTurnTimings?(sessionId, options?)` on `ManagedDiagnosticsProvider`.
  - Wired `/api/agent/web-shell/v1/session-turn-timings/query` in `java-managed-agent-client.ts` and `java-managed-agent-provider.ts` with `enableTurnTimings?: boolean` capability gating, `requireDiagnosticSnapshot` identity verification, and backwards compatibility with legacy servers lacking the new fields.

### 4.5 Web Shell Trajectory Segmented Bars & Trace Drill-Down (S5 — Implemented Locally)

- **Parallel Turn timings read & graceful degradation (`managed-trajectory.ts`, `managed-trajectory-phases.ts`):**
  - Collects deduplicated valid `turnId`s from the current transcript page (capped at `<= 100`) and calls `provider.diagnostics.listTurnTimings(sessionId, { ...request, turnIds })` in parallel with `listActivity` and `getStatistics`.
  - Any error (e.g., legacy `404`/`501` or transient `500`), missing method, or empty response silently degrades to P0 coarse phases without failing the transcript read or marking the page `partial`.
  - Merges P1 `claimWaitMs`, `harnessQueueWaitMs`, `harnessExecutionMs`, `dispatchAttempts`, and validated `traceId` onto `TrajectoryTurn` while preserving P0 `wallMs`, `dispatchWaitMs`, `environmentStartedAt`, and `environmentStatus`. When the server returns `environmentProvisionMs`, it overrides the P0 timestamp diff; absent fields remain `undefined` (never `0`).
- **Tool phase breakdown & strict `executionDurationMs` contract:**
  - `readToolTimings` reads and sanitizes `item.phaseTimings` via S3 `extractToolPhaseBreakdown` and `item.traceId` via `normalizeTranscriptTraceId`.
  - When `measurements.executionDurationMs` is present, `phaseBreakdown` and `traceId` travel on `_meta.timing` (decoded by S3 `extractTranscriptTiming`). When `measurements.executionDurationMs` is absent, `phaseBreakdown` and `traceId` are carried via a private `_meta.managedToolPhase` frame so `row.timing` remains `undefined` and waiting overhead is never fabricated into `durationMs`.
- **Low-noise UI presentation (`TrajectoryPanel.tsx`, `TrajectoryDetail.tsx`, `turn-phase-detail.tsx`, `tool-phase-detail.tsx`):**
  - Tool rows stay single-line and never expand into sub-component RPC rows; only when recorded non-execution overhead (`approvalWaitMs + runtimeWaitMs + brokerDispatchMs + deliveryMs`) reaches `>= 1000ms` does a compact trailing wait note appear in the row metrics cell.
  - Tool detail keeps `Duration` strictly bound to executor-measured `executionDurationMs` and renders a segmented horizontal bar + compact legend below it (`approval`, `runtime`, `broker`, `execution`, `delivery`), omitting unrecorded stages with zero `0 ms` placeholders.
  - Turn detail upgrades its segmented breakdown bar and fact rows when P1 schedule fields exist (`claim`, `queue`, `environment`, `model` / `harness`, plus `dispatchAttempts`) and preserves P0 layout when only P0 fields are present.
- **Collapsible `Trace ID` copy & strict `buildTraceUrl` security guard:**
  - Surfaces validated 32-char lowercase hex `traceId` in the collapsed `Identifiers` section of Turn, Tool, and Request details with read-only monospace display and one-click clipboard copy.
  - Optional `buildTraceUrl?: (traceId: string) => string | undefined` is forwarded optionally from `ManagedAgentWebShell` / `ManagedSessionsPage` / `ManagedRightPanel` / `managed-trajectory-contribution` / `ManagedTrajectoryView` to `TrajectoryPanel` → `TrajectoryDetail`.
  - `resolveSafeTraceUrl` validates the `traceId` and parses the callback result with `new URL(url)` without a base URL, strictly allowing only `protocol === 'http:' || protocol === 'https:'` and rejecting `javascript:`, `data:`, `vbscript:`, relative paths, protocol-relative URLs, and thrown exceptions. Approved links always render with `target="_blank" rel="noopener noreferrer"`.
  - All 12 new UI strings are localized across `en`, `zh-CN`, `zh-TW`, `ru`, and `ar` (`window-messages.ts` & `i18n-zh-tw.ts`).

## 5. Acceptance Criteria

### S2 Acceptance Criteria (This Slice)

1. `V1__managed_schema.sql` is untouched and `ManagedSchema.requireFrozenBaseline` passes.
2. Fresh H2 and upgraded V1 -> V7 H2 databases migrate cleanly, preserve existing V1 rows, and match `ManagedSchemaProjection` and `ManagedSchemaContract`.
3. `TurnPhaseTimings` and `ToolPhaseTimings` strictly reject negative values, non-integers, out-of-range numbers, duplicate keys, unknown/topology keys, and payloads exceeding 1024 UTF-8 bytes; omitted fields serialize as absent and never `0`.
4. `TraceContext.extractTraceId` accepts valid W3C `traceparent` strings (normalizing uppercase hex to lowercase), returns `null` for absent/malformed/all-zero inputs, and never returns `tracestate` or `spanId`.
5. Writing `phase_timings_json` on `ma_turn` and `ma_tool_execution` leaves `payload_digest`, `request_digest`, `version`, `record_version`, `ma_session_journal_tx`, and idempotent replay behavior completely unchanged.
6. Control-Plane (`HarnessCoordinator`), Adapters (`HarnessPoolConnector`, `HarnessRequestChannel`), Persistence (`JdbcManagedActionStore`, `JdbcToolExecutionPhaseTimings`), and Broker (`RuntimeExecutionDispatcher`) capture real observed durations without altering existing OTel spans or Micrometer histograms, and gracefully ignore storage failures.
7. `ModuleArchitectureTest`, `ClassSizeRatchetTest`, both Checkstyle profiles (`checkstyle:check` and `checkstyle:check@runtime-broker-checkstyle`), and SpotBugs (`compile spotbugs:check`) pass. MySQL 8.4 upgrade, migration, phase-timing merge/read and lock-timeout integration gates are verified locally against MySQL 8.4 (`PhaseTimingsMySqlIT`) and in CI.

### S4 Acceptance Criteria (This Slice)

1. `qwen.managed-agent.diagnostics.expose-trace-id` defaults to `true`, forces `traceId: null` across Turn and Tool diagnostics and redacts component-timing `recentTurns[].traceId`/`traceUrl` and `slowCalls[].traceId` when `false`, and passes `generate-managed-agent-configuration-reference.mjs --check` with synchronized `configuration-descriptions.json` and EN/ZH reference docs.
2. `GET /v1/agents/sessions/{sessionId}/turn-timings` and `POST /api/agent/web-shell/v1/session-turn-timings/query` return identical `ManagedDiagnosticTurnTimingsPage` payloads with `Cache-Control: private, no-store`, enforce uniform 404 on cross-tenant/unauthorized access, and validate `turnIds`/`limit`/`cursor` bounds.
3. `session-activity/query` (`kind=tools`) merges tool `phaseTimings` and `traceId` without altering existing `measurements.executionDurationMs`, degrades cleanly to `null` when `ToolExecutionRepository` is absent, and leaves `kind=files|skills` unchanged.
4. `ManagedAgentApiContractTest`, `SurfaceRegistryGateTest`, `SurfaceAdmissionAcceptanceTest`, `ManagedSurfaceCaptureTest`, `ModuleArchitectureTest`, `ClassSizeRatchetTest`, both Checkstyle profiles, SpotBugs, and `packages/cli` `capability-parity.test.ts` all pass.
5. `packages/web-shell` regenerates `managed-agent-api.ts` with zero drift, passes focused provider/client/boundary tests plus package typecheck/build, and remains compatible with legacy servers omitting the new fields.

### Follow-up #21706 Acceptance Criteria (Phase Timings Persistence Toggle)

1. Omitting `qwen.managed-agent.diagnostics.phase-timings-persistence-enabled` or setting it to `true` preserves existing schema validation, persistence, and Turn/Tool diagnostics identically.
2. When set to `false`, Turn dispatch/retries, approval settlement, and Tool execution issue zero phase-timing SQL reads/writes (verified via captured SQL), while OTel spans, span attributes, and Micrometer metrics continue working under their own settings (verified via exported spans).
3. Externally managed schema validation (`ManagedSchema.validate` without Flyway history) covers all four presence/absence combinations of `ma_turn.phase_timings_json` and `ma_tool_execution.phase_timings_json` on MySQL 8.4: disabled mode accepts all four when present columns match DDL, still rejects invalid present columns or unrelated mismatches, and preserves `V7__add_phase_timings.sql`, Flyway history, and existing data.
4. Turn and Tool diagnostics omit `phase_timings_json` from SQL when disabled, consistently return `phaseTimings: null` without fabricating zeros (`availability` reports `"partial"` with visible `traceId` and `"unsupported"` otherwise), preserve Session authorization and `expose-trace-id` rules, and document Web Shell impact and schema prerequisites for re-enabling persistence.

### S1 / S3 / S5 Acceptance Criteria (Locally Verified)

1. **S1:** Trajectory accurately distinguishes measured execution durations from unattributed wall-clock gaps without adding backend schema changes.
2. **S3:** `@qwen-code/sdk-protocol` schemas validate the exact S2 camelCase keys and optional 32-char hex `traceId` with backwards-compatible optionality.
3. **S5:**
   - Web Shell queries `listTurnTimings` in parallel (capped at `<= 100` unique `turnId`s), overrides P0 `environmentProvisionMs` when server-measured, and silently degrades to P0 on `404`/`500`/`501` without marking the transcript `partial`.
   - Tool `phaseBreakdown` and `traceId` flow cleanly without fabricating `durationMs` when `executionDurationMs` is absent; the main list stays single-row with an inline overhead note only when non-execution overhead `>= 1000ms`.
   - Turn and Tool segmented bars omit absent phases without `0 ms` placeholders; `Trace ID` stays in the collapsed `Identifiers` section with copy + strict `http:`/`https:`-only `buildTraceUrl` validation (`javascript:`/`data:`/`vbscript:`/relative paths blocked).
   - Verified locally via focused unit tests (`managed-trajectory-phases.p1.test.ts`, `TrajectoryPhase.p1.test.tsx`, `boundary.test.ts`), desktop (`1280px`) and mobile (`390px`) Playwright E2E (`managed-trajectory-phase-timings.spec.ts` with zero horizontal overflow), package build/typecheck, and TS file-size ratchet checks while preserving `managed-host` zero-daemon isolation.
