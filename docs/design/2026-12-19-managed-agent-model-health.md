# Managed Agent Cross-Session Model Health Read Model & Picker Integration

**Status**: Implemented (integrated with S2)
**Date**: 2026-12-19
**Language**: English | [中文](./2026-12-19-managed-agent-model-health.zh-CN.md)

## 1. Context & Problem

Local daemon sessions already expose a cross-session model route health snapshot (`GET /daemon/model-health`) that surfaces live throughput, time-to-first-token (TTFT), error signals, and active session load inside the Web Shell model picker.

Managed Agent deployments previously only exposed per-session model statistics (`GET /v1/agents/sessions/{sessionId}/stats` and `POST /api/agent/web-shell/v1/session-stats/query`), persisted as durable `hosted_session_statistics` domain records in MySQL. Users switching models in Managed Web Shell had no cross-session visibility into whether a model was slow, returning authentication/quota errors, or heavily loaded across their visible sessions.

## 2. Goals & Non-Goals

### Goals

- Provide a passive, stateless cross-session model health read model on `managed-agent-server` with zero Flyway schema migrations and zero node-local in-memory authority.
- Enforce strict multi-tenant, actor, Workspace role (`READER` / `OPERATOR` / `OWNER`), and `owner_only` visibility isolation identical to `AgentSessionQueries.listSessions`.
- Expose an aligned camelCase response schema shared with the daemon model health contract (`v: 1`, `generatedAt`, `windowMs`, `activeSessionWindowMs`, `routes[]` with `status`, throughput, TTFT P50/P95, `errorRate`, `retryRate`, `cacheReadRate`, `activeSessions`, display-safe `lastError`, and historical `baseline`).
- Expose both Public (`GET /v1/agents/model-health`) and WebShell (`POST /api/agent/web-shell/v1/model-health/query`) read-only endpoints with `Cache-Control: no-store, private`.
- Wire Managed Web Shell (`ManagedSessionsPage` and `WorkspaceBindingCreator`) to fetch model health on demand when the model picker opens, strictly gated by `ModelHealthEnabledContext` (default off; zero network requests when disabled) while preserving the `managed-host` zero-daemon boundary.

### Non-Goals

- Adding new database tables, Flyway migrations, or background write-path aggregators.
- Modifying local daemon, core, CLI, ACP bridge, or shared `ModelHealthBadge` / `ChatEditor` components (handled in parallel slice S2 and parent integration).
- Enabling model health indicators by default or adding permanent layout height to the model dropdown.
- Falling back to tenant-wide or global data when an explicit `workspaceId` is unauthorized or missing.

## 3. Architecture & Key Decisions

### 3.1 Zero-Migration Durable Read Path

All Managed server replicas serve identical views by reading directly from existing durable tables:

- `ma_session_record` (`record_kind = 'DOMAIN'`, `domain = 'hosted_session_statistics'`, `record_id = 'latest'`)
- `ma_session` (`session_kind = 'PUBLIC'`, `deleted_at IS NULL`, `status <> 'DELETED'`)
- `ma_resource` (`state = 'REFERENCED'`, `storage_kind = 'MYSQL_INLINE'`, verified digest & schema)

Queries are encapsulated in a dedicated `persistence` class (`ManagedModelHealthQueries implements ManagedModelHealthStore`) to preserve module boundaries (`contracts` has no Spring/SQL; `control-plane` has no SQL) and avoid growing ratcheted persistence classes (`JdbcManagedExtensionRecordStore`, `ManagedAgentStore`).

### 3.2 Strict Visibility & Bounded Scan

- Every request requires an authenticated actor (`tenant.requireActorId()`); anonymous calls fail with `401`.
- When `workspaceId` / `workspace_id` is supplied:
  - Blank, control-character, or over-length (>512 chars) values fail closed with `400 invalid_request`.
  - Unknown or unreadable workspaces fail closed via `ManagedWorkspaceRegistry.findReadable` with `404 workspace_not_found`, never falling back to another workspace or global scope.
- The SQL projection applies the exact visibility predicates used by session listing:
  - `r.tenant_id = ?`
  - `s.workspace_id IS NULL OR EXISTS (SELECT 1 FROM ma_workspace_access wa WHERE wa.tenant_id = s.tenant_id AND wa.workspace_id = s.workspace_id AND wa.actor_id = ? AND wa.role IN ('READER', 'OPERATOR', 'OWNER'))`
  - `s.owner_only = 0 OR COALESCE(s.owner_actor_key, s.creator_actor_key) = ?`
- Results are ordered by `COALESCE(r.settled_at, r.gmt_create) DESC, s.session_id DESC` with `LIMIT 64`. This bounds the returned row count and application-level JSON decoding to at most 64 sessions; because existing indexes do not cover `COALESCE(r.settled_at, r.gmt_create)` ordering directly, MySQL still scans and sorts eligible candidate rows for the tenant before taking the top 64.
- Corrupt digests, malformed JSON, or schema-invalid payloads (validated via `ManagedModelDiagnostics.requireBody`) are logged and skipped individually without failing the request.

### 3.3 Aggregation & Health Classification Semantics

`ManagedModelHealthAggregator` runs purely in `control-plane`:

- **Model Resolution**: Maps each session's `models[].key -> models[].name`, ignoring entries where `name` is null or blank. Session statistics record the stable requested model ID (`ModelInvocationObservation.model`); provider-echoed `modelVersion` aliases do not rename or split routes, so pre-response failures and alias-returning successes aggregate into one complete route.
- **Sample Filtering & Deduplication**: Aggregates `recent[]` entries where `source == "main"` and `outcome != "cancelled"` (`"success"` vs `"error"` / `"interrupted"`), deduplicating globally by `executionId`. Samples with far-future timestamps (`at > nowMs + 60_000`) are ignored while tolerating bounded cross-replica clock skew.
- **Windows**:
  - Live window: `windowMs = 900_000` (15 minutes).
  - Active sessions window: `activeSessionWindowMs = 300_000` (5 minutes); counts distinct `sessionId` whose latest `main` sample falls on that `modelId` within the active window.
  - Historical baseline window: `24h` (`86_400_000 ms`) computed strictly per model from timestamped `recent[]` samples falling inside `[nowMs - 24h, nowMs + 60s]`, so switching models in a long-lived session never drags older (>24h) models back into the 24h baseline or refreshes their `updatedAt`.
- **Metrics**:
  - `outputTokensPerSec` (1 decimal): `sum(outputTokens) / (sum(effectiveDurationMs) / 1000)` over successful samples with `outputTokens > 0`, where `effectiveDurationMs = ttftMs + generationMs` when both are present and sum > 0, falling back to `durationMs > 0`.
  - `generationTokensPerSec` (1 decimal): `sum(outputTokens) / (sum(generationMs) / 1000)` over successful samples with `outputTokens > 0 && generationMs > 0`.
  - `ttftP50Ms` (rounded integer ms): exact median over successful samples with non-null `ttftMs`.
  - `ttftP95Ms` (rounded integer ms): nearest-rank percentile (`ceil(0.95 * n) - 1`).
  - `errorRate` (3 decimals, 0..1): `errors / requests`.
  - `retryRate` (3 decimals, 0..1): `retries / requests` where `backoffRetryOrdinal > 0` counts as a retry.
  - `cacheReadRate` (3 decimals, 0..1): aggregated `cached / prompt` from `models[].metrics.tokens` across sessions contributing samples in the respective window, only when `usageKnown.prompt > 0 && usageKnown.cached == usageKnown.prompt && prompt > 0` (matching Web Shell's `bucketCacheKnown` rule so unreported cache counts are omitted rather than misreported as `0%`, while measured zero-cache responses still return `0.0`). When copying usage into `ModelInvocationObservation`, `cachedContentTokenCount` is dropped if `getGenAiUsageProvenance(reportedUsage)?.cachedInputTokensReported === false` (the placeholder zero synthesized by the OpenAI / Anthropic converters for absent cache fields), so `usageKnown.cached` only counts responses that actually reported cache usage while an explicitly reported zero remains measured.
  - `lastError`: display-safe closed-set mapping from `statusCode` / `failureKind` (`authentication_failed`, `payment_required`, `permission_denied`, `not_found`, `rate_limited`, `timeout`, `service_unavailable`, `server_error`, `invalid_request`, `network_error`, `unknown`), never exposing raw error message bodies.
- **Status Classification** (strict precedence):
  1. `unknown`: `requests === 0` (even when `baseline` is present — historical baselines never synthesize a live green status).
  2. `unhealthy`: `consecutiveErrors >= 2`, OR latest error is newer than latest success and has a hard-fault `statusCode` in `{401, 402, 403}`, OR `requests >= 3 && errorRate >= 0.5`.
  3. `degraded`: `errors >= 1`, OR `ttftP50Ms >= 6000`, OR `outputTokensPerSec < 12`.
  4. `healthy`: remaining live-sampled routes.

### 3.4 HTTP Surface & OpenAPI Alignment

Two read-only routes are registered on `ManagedDiagnosticsController`, documented in `managed-agent-public-api.openapi.json`, and registered in `SurfaceRegistry` under `RuleClass.WORKSPACE_DISCOVERY` / `Capability.MODEL_HEALTH`:

- `GET /v1/agents/model-health` (optional query param `workspace_id`)
- `POST /api/agent/web-shell/v1/model-health/query` (optional JSON body `{ workspaceId?: string | null }`, unknown fields rejected with `400`)

Both return `Cache-Control: no-store, private` and are passive persisted reads that never start a Runtime, Harness, or model call.

### 3.5 Web Shell Managed Wiring & Zero-Daemon Boundary

- `packages/web-shell/client/components/managed/generated/managed-agent-api.ts` is regenerated from OpenAPI via `npm run generate:managed-agent-api --workspace=packages/web-shell`.
- `ManagedAgentProvider` gains an optional `modelHealth?: { query(request?, options?) }` capability backed by `JavaManagedAgentClient.queryModelHealth`.
- `useManagedModelHealth` reads `ModelHealthEnabledContext` (with optional `enabled` and `workspaceId` overrides):
  - Default off (`false`): sends zero network requests and returns an empty `Map`.
  - When enabled: stays passive on mount; only fetches when `refreshModelHealth` is triggered by model picker open (`onRefreshModelHealth`), deduplicates concurrent in-flight requests, aborts and clears stale state on disable/unmount/workspace switch, and swallows transport errors so model selection is never disrupted.
  - Maps `routes` by trimmed `modelId` to `WebShellModelRouteHealth`, including `ttftP95Ms`, `retryRate`, `cacheReadRate`, and `baseline` so Managed and Daemon pickers render the same detail popover and 24h baseline cues.
  - Imports zero daemon modules, preserving the `dist-managed-host` zero-daemon invariant.
- `ManagedSessionsPage` wires `useManagedModelHealth` into both the active session `ChatSurface` (`editorProps`) and the new-session `WorkspaceBindingCreator` composer with minimal net line growth, passing the session workspace ID (falling back to the page `workspaceId`) so workspace-scoped queries are active in production; `JavaManagedAgentProvider` forwards query requests unchanged to `JavaManagedAgentClient`, which owns `workspaceId` body shaping.

## 4. Constraints & Risks

- **Capability Parity Registration**: `Capability.MODEL_HEALTH` is registered in `packages/cli/src/serve/capability-parity.ts` under `MANAGED_ONLY_NOT_A_GAP` because the local daemon already serves `GET/POST /daemon/model-health`.
- **Stale Cumulative Cache Read Rate**: `hosted_session_statistics` tracks `prompt`/`cached` tokens on session-level `models[]` buckets rather than per-recent-sample records, so `cacheReadRate` reflects cumulative tokens of sessions active in the live window (and is omitted when `requests === 0`).
- **Returned-Row Cap Trade-Off**: `LIMIT 64` caps the returned rows and application-layer JSON decoding to the 64 most recently settled visible sessions (idle historical sessions beyond the top 64 are excluded from the 24h baseline), while database-side sorting over `COALESCE(r.settled_at, r.gmt_create)` still scans eligible candidate rows for the tenant until a dedicated ordering index is added.
- **Host Enablement**: In unified Web Shell (`App.tsx`), `ModelHealthEnabledContext` follows the user's `ui.showModelHealth` preference across both Daemon and Managed modes while local Daemon `/daemon/model-health` polling remains gated by `!managedMode`; standalone hosts (`ManagedAgentWebShell`) opt in explicitly via `showModelHealth={true}` (default `false`).

## 5. Acceptance Criteria

1. `ManagedModelHealthAggregatorTest` verifies cross-session aggregation, `executionId` deduplication, non-main/cancelled/null-name exclusion, throughput/TTFT/retry/cache calculations, all status classifications (`healthy`, `degraded`, `unhealthy`, `unknown` with baseline), and 5-minute `activeSessions` tracking.
2. `ManagedModelHealthServiceTest` verifies `400` validation for invalid `workspaceId`, `404 workspace_not_found` fail-closed isolation without global fallback, and `LIMIT 64` delegation.
3. `ManagedModelHealthIntegrationTest` (H2) verifies tenant isolation, unauthorized workspace isolation, `owner_only` isolation, deleted-session exclusion, corrupt-payload resilience, `Cache-Control: no-store, private`, anonymous `401` rejection, and `LIMIT 64` ordering.
4. `ModuleArchitectureTest`, `ClassSizeRatchetTest`, `SurfaceRegistryGateTest`, `ManagedSurfaceCaptureTest`, `ManagedAgentApiContractTest`, `SurfaceAdmissionAcceptanceTest`, and both Checkstyle executions pass.
5. `use-managed-model-health.test.tsx`, `java-managed-agent-client.test.ts`, `ManagedSessionsPage.model-health.test.tsx`, `ManagedSessionsPage.test.tsx`, `managed-host` zero-daemon boundary tests (`chat-core/boundary.test.ts`, `build:managed-host`), `packages/web-shell` typecheck, and `scripts/ts-file-size-ratchet.mjs` pass.
