# Daemon Model Route Health (Dual-Source: Provider-Reported + Local Observation)

[English](2026-12-16-daemon-model-route-health.md) | [简体中文](2026-12-16-daemon-model-route-health.zh-CN.md)

- **Date**: 2026-12-16
- **Status**: Implemented

## 1. Problem and current state

Users running multiple concurrent sessions on a Qwen Code daemon frequently configure multiple providers for the same model family (either distinct `model.id` entries across `openai`/`anthropic`/custom providers, or identical `(authType, model.id)` entries disambiguated by `baseUrl` via opaque `qwen-route:v1:...` IDs). When one provider slows down, starts returning `429` rate limits, or hits `403` quota exhaustion, running sessions already observe the degradation, yet:

1. **Speed and error metrics stay trapped inside individual sessions.** `LoggingContentGenerator` already records `ttft_ms`, `generation_ms`, `output_token_count`, `status_code`, and display-safe `failure_reason`, but the child-to-daemon bridge channel (`apiActivityTracker` on `agent_message_chunk._meta`) aggregates only anonymous process-level counts without route attribution.
2. **Purely failing routes are invisible in real time.** `apiActivityTracker.drain()` rides on successful usage frames; when a provider fails immediately (for example HTTP `403` quota exhaustion or persistent `429`/`5xx`), no frame is pushed to the daemon in real time.
3. **No first-class slot exists for provider-reported health.** Model providers and gateways often know authoritative global speed, TTFT, and error status directly. Health reporting must support **both** provider-supplied telemetry (authoritative, not local estimation) and local daemon observation (zero-config fallback when a provider does not publish health).
4. **The Web Shell model picker offers no runtime health context.** Both new-session creation and existing-session model switching share the composer model picker, which currently renders only static labels and context limits.

## 2. Goals and scope boundaries

### Goals

- Introduce a unified dual-source model route health schema with explicit provenance (`source: 'provider' | 'local'`).
- Emit route-attributed model telemetry (`routeKey = getModelPreferenceKey(authType, modelId, baseUrl)`) from `LoggingContentGenerator` to the daemon immediately on both successes and failures (excluding internal background prompts, `timing_excluded` calls, and user cancellations).
- Aggregate cross-workspace local sliding-window metrics (default 15-minute window, bounded memory) plus active session concurrency in a process-global daemon `ModelRouteHealthTracker`.
- Support provider-supplied health as a first-class authoritative source via:
  - `POST /daemon/model-health/provider` (daemon-authenticated push API for providers/gateways/probes), and
  - optional per-model `healthUrl` on-demand fetching (policy-checked via `fetchWithPolicy`, cached with TTL, never polling blindly in the background).
- Merge provider-supplied and local data cleanly: when fresh provider data exists, top-level speed/TTFT/error-rate/status come from the provider (`source: 'provider'`), while recent local hard failures (HTTP `401`/`402`/`403`, auth/quota/billing failures, or `>= 2` consecutive local failures newer than the last local success) still raise a local fault warning so account-specific outages are never masked.
- Expose `GET /daemon/model-health` (`process-global` route) and SDK helpers (`DaemonClient.daemonModelHealth`, `DaemonClient.reportProviderModelHealth`).
- Surface compact health badges (speed, TTFT, error code/count, active sessions, source-aware tooltips), a subtle trigger dot only when the current model is degraded/unhealthy, and an opt-in "Sort by health & speed" toggle in the Web Shell model picker (desktop popover + mobile sheet), preserving zero daemon runtime imports in managed-host bundles.

### Non-goals (deferred to follow-up slices)

- Automatic virtual model pools / dynamic provider failover selection (`S3`).
- Bulk cross-session model migration from an unhealthy provider (`S4`).
- Persisting model health across daemon restarts by scanning historical transcripts.

## 3. Proposed design

### 3.1 Canonical route identity and dual-source contract (`packages/core`)

- New module `packages/core/src/telemetry/model-route-health.ts`:
  - Reuses `getModelPreferenceKey(authType, modelId, baseUrl)` as the canonical `routeKey`, matching `ServeWorkspaceProviderModel.preferenceKey` so same-ID routes on different `baseUrl` endpoints never collide.
  - Extracts `endpointHost` via URL parsing (`url.host` only; credentials, paths, and query parameters are never stored or sent).
  - Defines display-safe types: `ModelRouteHealthSource`, `ModelRouteHealthStatus`, `ModelRouteHealthError`, `ModelRouteHealthMetrics`, `ModelRouteHealthEvent`, `ProviderModelHealthReport`.
  - Provides an in-process pub-sub (`subscribeModelRouteHealth` / `emitModelRouteHealthEvent`) with zero overhead when no listener is registered (plain CLI).
  - Provides a defensive parser (`parseProviderModelHealthPayload`) accepting standard JSON objects/arrays from `POST /daemon/model-health/provider`, provider `healthUrl` endpoints, or `/v1/models`-style responses carrying optional `health`/`metrics` blocks. `lastError.message` is accepted only as a bounded (160-char) provider-supplied display string; local emission never includes raw provider error bodies.
- `ModelConfig` (`packages/core/src/models/types.ts`) adds optional `healthUrl?: string`.
- `LoggingContentGenerator` emits `ModelRouteHealthEvent` on non-internal (`!isInternalPromptId(userPromptId)`) non-cancelled completions and failures:
  - Successes with `timing_excluded` are skipped so auxiliary requests do not skew speed metrics.
  - Failures emit immediately from `safelyLogApiError` with display-safe `statusCode`, `failureReason`, and `errorType` (no raw provider message body).

### 3.2 ACP child → bridge → daemon transport (`packages/acp-bridge`, `packages/cli`)

- `packages/acp-bridge/src/status.ts` defines `MODEL_ROUTE_HEALTH_NOTIFICATION_METHOD = 'qwen/notify/daemon/model-route-health'` and runtime validation.
- `acpAgent.ts` subscribes to `subscribeModelRouteHealth` only when the initialize `_meta[MODEL_ROUTE_HEALTH_META_KEY]` (`qwen.daemon.modelRouteHealth`) capability is announced by the daemon, forwards each event via fire-and-forget `connection.extNotification(...)`, and unsubscribes on dispose/re-init.
- `BridgeClient.extNotification` forwards validated payloads to `onModelRouteHealth`, wired through `SessionControlPlane` into `BridgeTelemetry.metrics.modelRouteHealth`.
- `run-qwen-serve.ts` creates one process-global `ModelRouteHealthTracker` and feeds events from both the primary workspace runtime and all secondary workspace runtimes via `createRuntimeBridgeTelemetry`.

### 3.3 Daemon aggregation, provider ingestion, and routes (`packages/cli`)

- `packages/cli/src/serve/model-route-health.ts` (`ModelRouteHealthTracker`):
  - **Local sliding window**: 15 minutes (`900_000 ms`), capped at 60 events per route and 256 local route buckets (LRU eviction by `lastEventAt`). Provider snapshots are separately capped at 256 entries; up to 4096 sessions are tracked for active-session attribution.
  - **Effective speed calculation**: aligns with `tokenUsageTotals.ts` (`outputTokens / ((ttftMs + generationMs) / 1000)` when timing samples exist, fallback `outputTokens / (durationMs / 1000)`), plus `generationTokensPerSec` and `ttftP50Ms`.
  - **Active sessions**: counts distinct `sessionId`s whose most recent model request was on this `routeKey` within the last 5 minutes (`300_000 ms`). Switching a session to another route immediately moves its active attribution.
  - **Local status grading**:
    - `unknown`: `requests === 0`
    - `unhealthy`: `consecutiveErrors >= 2`, OR latest failure is `401`/`402`/`403` / `authentication_failed` / `permission_denied` / `payment_required` / `quota_exceeded` newer than `lastSuccessAt`, OR (`requests >= 3` and `errorRate >= 0.5`)
    - `degraded`: `errors >= 1`, OR `ttftP50Ms >= 6000`, OR `outputTokensPerSec < 12`
    - `healthy`: otherwise
  - **Provider ingestion & fusion**:
    - Stores provider snapshots per `routeKey` (and optional `(authType, modelId)` fallback key when `baseUrl` is unspecified) with bounded TTL (default `5 * 60_000 ms`, max `30 * 60_000 ms`).
    - When `healthUrl` entries exist in current settings, `refreshConfiguredProviderHealthUrls()` resolves each target with the `allow-private` network policy (blocking metadata/link-local/CGNAT/NAT64 targets and pinning DNS-selected addresses) and fetches each unique URL at most once per cache TTL (`30_000 ms`, bypassable with `?refresh=1`) via `fetchWithPolicy` with a 3-second timeout, never failing the endpoint if a URL is unreachable.
    - Effective merged entry: if a non-expired provider snapshot exists, top-level metrics use `source: 'provider'`. Provider entries carrying only a note or an explicit `unknown` status yield to local observations so they cannot mask useful local metrics. If local observations show a recent hard local failure (401/402/403/auth/quota/billing or `>= 2` consecutive failures newer than `lastSuccessAt` within 5 minutes), top-level `status` becomes `'unhealthy'` and `lastError` surfaces the local failure while preserving both `provider` and `local` sub-objects.
- Routes (`packages/cli/src/serve/routes/daemon-model-health.ts`, classified as **process-global**):
  - `GET /daemon/model-health` (`?refresh=1` forces re-fetch of configured `healthUrl` endpoints).
  - `POST /daemon/model-health/provider` ingests a single report or `{ routes: [...] }` batch from a model provider/gateway/probe (max 128 items per request).
  - Both routes require the primary daemon listener with an authenticated daemon credential (runtime token or paired Web Shell device token) or trusted loopback mode, and sit behind standard daemon authentication; the POST route also requires the strict mutation gate. Both are normalized in `packages/cli/src/serve/server/telemetry.ts`.

### 3.4 SDK and Web Shell UI (`packages/sdk-typescript`, `packages/web-shell`)

- `packages/sdk-typescript/src/daemon/model-health-types.ts` + `DaemonClient`: exposes `daemonModelHealth({ refresh, signal })` and `reportProviderModelHealth(payload)`.
- **Managed-host isolation**:
  - `packages/web-shell/client/components/model-health.ts` and `model-health-messages.ts` are pure, daemon-free modules defining `WebShellModelRouteHealth`, compact display formatters, source-aware tooltips, and health/speed sorting.
  - `packages/web-shell/client/daemon/session/mappers.ts` propagates `preferenceKey`, `registryRouteKey`, and `endpointHost` onto `DaemonModelInfo`.
  - `packages/web-shell/client/daemon/workspace/hooks/useDaemonModelHealth.ts` fetches `/daemon/model-health` on demand (when opening the picker, with deduplication) and maps routes to `availableModels[i].id` via exact `preferenceKey` / `registryRouteKey` match first, falling back to `(authType, baseModelId)` only when unambiguous across configured models.
- **Model picker UX (`ChatEditor.tsx`, desktop popover + mobile sheet)**:
  - Trigger button keeps zero extra width (the 6px status dot is positioned out of flow) and shows it only when the currently selected model is `degraded` or `unhealthy`; the trigger tooltip includes alerting health details.
  - Web Shell Settings → UI exposes `ui.showModelHealth` (default off). Off means no health queries, dot, metrics or sort control in any pane. Passive daemon observation continues. Changing the setting takes effect without reloading.
  - When enabled, opening the picker refreshes health. Keep the adaptive desktop list and show speed or error code inline without adding a second line. Hover on desktop or tap the metric on mobile for source, timing, errors and active sessions without selecting the model. Missing data takes no space.
  - When at least one model has health data, a compact sort toggle (`Default` / `Health & speed`) sits next to the search bar and lets the user put healthy fastest providers first and push unhealthy routes to the bottom without disturbing muscle memory by default.

## 4. Constraints, risks, and mitigations

- **Managed-host bundle invariance**: All daemon fetching stays under `client/daemon/` and `App.tsx`; the daemon-aware `ChatPane` calls the health hook and forwards optional props to `ChatEditor`, which accepts only optional props and keeps zero daemon runtime imports. Verified by existing managed-host daemon-free checks.
- **No secret leakage**: `baseUrl` is hashed into `routeKey` and only `URL.host` is emitted as `endpointHost`. Error summaries carry status codes and display-safe `ModelFailureReason` codes. Local emission never sends raw provider error bodies; provider-supplied `lastError.message` is bounded to 160 characters and rendered as untrusted display text.
- **Memory & request bounds**: Tracker caps 256 local routes, 256 provider entries, 4096 tracked sessions, 60 per-route samples, and batch push payloads (128). `healthUrl` targets are resolved under the `allow-private` DNS-pinned policy before fetching; refreshes are deduplicated, TTL-cached, and timeout-bounded (3s) via `fetchWithPolicy`.
- **Callback signature stability**: Adding `onModelRouteHealth` to `BridgeClient` preserves existing positional callback argument shapes (especially `onTokenUsage`) so no existing spy assertions break.

## 5. Validation plan and acceptance criteria

1. **Unit tests**:
   - Core: route key calculation, URL host sanitization, pub-sub emission, internal/cancelled exclusion, provider payload parsing.
   - ACP bridge: `MODEL_ROUTE_HEALTH_NOTIFICATION_METHOD` validation and forwarding through `BridgeClient` → `SessionControlPlane` → `BridgeTelemetry.metrics`.
   - Daemon: sliding-window math (tok/s, TTFT P50), 4-state grading, immediate error visibility without successful usage frames, active session migration across route switches, provider-over-local precedence, local 403/consecutive-error override protection, `GET /daemon/model-health` & `POST /daemon/model-health/provider` route auth/gates and behavior, and `healthUrl` fetch caching, resolved-address blocking, and timeout tolerance.
   - SDK & Web Shell: exact same-ID multi-provider route matching without cross-talk, compact badge & source-aware tooltip rendering, sort toggle behavior next to the search bar, trigger status dot/tooltip, and managed-host zero-daemon-import verification.
2. **Build, typecheck, and real-environment verification**:
   - Full workspace `npm run build` and `npm run typecheck`.
   - Isolated real `qwen serve` daemon + loopback fake model gateways verifying: (a) local multi-provider speed & immediate 403/429 tracking, (b) provider push & `healthUrl` authoritative precedence (`source: 'provider'`), and (c) real Chromium desktop & mobile screenshots of the Web Shell model picker.
