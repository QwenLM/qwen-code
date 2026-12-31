# Daemon Model Route Performance Monitoring (TTFT P95, Retry/Cache Rates, 24h Baseline Persistence, and Daemon Status Comparison)

[English](2026-12-19-daemon-model-performance-monitoring.md) | [简体中文](2026-12-19-daemon-model-performance-monitoring.zh-CN.md)

- **Date**: 2026-12-19
- **Status**: Implemented

## 1. Problem and current state

[Daemon Model Route Health](2026-12-16-daemon-model-route-health.md) introduced process-global dual-source model route health (`GET /daemon/model-health`, `POST /daemon/model-health/provider`) and single-line picker indicators. In sustained high-concurrency daemon usage, four gaps remained:

1. **Missing tail latency, retry pressure, and prompt cache visibility.** `ModelRouteHealthMetrics` tracked `ttftP50Ms` and `errorRate`, but did not expose `ttftP95Ms`, `retryRate`, or `cacheReadRate`, leaving tail-latency spikes, silent retry storms, and broken prompt caching invisible when comparing providers.
2. **All route metrics vanished on daemon restart or 15-minute idle gaps.** Because `ModelRouteHealthTracker` held only an in-memory 15-minute sliding window, restarting the daemon wiped all historical speed and latency reference points until fresh traffic arrived.
3. **No cross-route comparison surface in Daemon Status.** Operators inspecting the Daemon Status `Metrics` tab could see aggregate LLM latency and error charts, but had no side-by-side table comparing individual model routes across providers and endpoints.
4. **Contract alignment with Managed Agent monitoring.** Managed Agent performance monitoring (`S1`) and Daemon route health (`S2`) need shared optional metric names (`ttftP95Ms`, `retryRate`, `cacheReadRate`) without breaking existing callers or wire compatibility.

## 2. Goals and scope boundaries

### Goals

- Extend `ModelRouteHealthEvent` with optional `promptTokens` and `cachedTokens`, forwarded from `LoggingContentGenerator` (respecting `cachedInputTokensReported` provenance) through `acp-bridge` to the daemon tracker.
- Extend `ModelRouteHealthMetrics`, `ProviderModelHealthReport`, and SDK/Web Shell types with backward-compatible optional fields:
  - `ttftP95Ms?: number` (rounded integer ms using nearest-rank `Math.ceil(0.95 * n) - 1`)
  - `retryRate?: number` (`0..1`, 3 decimals; defensive ratio and explicit `*Percent` parsing for provider payloads)
  - `cacheReadRate?: number` (`0..1`, 3 decimals, clamped `cachedTokens <= promptTokens`; defensive ratio and explicit `*Percent` parsing for provider payloads)
- Add `ModelRouteHealthBaseline` (`baseline?: ModelRouteHealthBaseline` on `DaemonModelRouteHealth`) backed by a dedicated, bounded, sanitized 24-hour hourly-bucket store (`packages/cli/src/serve/model-route-health-store.ts`).
- Preserve strict live-vs-baseline honesty: routes with 24h baseline data but no live 15-minute traffic or fresh provider snapshot report top-level `status: 'unknown'` (never fabricating live `healthy`), and live faults always dominate top-level status.
- Enhance Web Shell picker tooltips and single-line baseline-only references while preserving `ui.showModelHealth` default-off and strict single-line picker rows.
- Add a standalone `DaemonModelPerformanceSection` comparison table inside the Daemon Status `Metrics` tab that fetches on demand when active, supports manual refresh and sorting, and preserves the `managed-host` zero-daemon-runtime invariant.

### Non-goals

- Modifying Managed Agent Java services (`packages/managed-agent-server/**`) or Managed UI (`packages/web-shell/client/components/managed/**`).
- Automatic failover routing pools (`S3`) or bulk cross-session migration (`S4`).
- Background polling loops in the Daemon Status model performance section or transcript-scanning backfill across historical chats.

## 3. Proposed design

### 3.1 Backward-compatible metric and baseline contract (`packages/core`, `packages/acp-bridge`, `packages/sdk-typescript`)

- `packages/core/src/telemetry/model-route-health.ts`:
  - Adds optional `promptTokens?: number` and `cachedTokens?: number` to `ModelRouteHealthEvent`.
  - Adds optional `ttftP95Ms?: number`, `retryRate?: number`, and `cacheReadRate?: number` to `ModelRouteHealthMetrics` and `ProviderModelHealthReport`.
  - Adds `ModelRouteHealthBaseline` with `windowMs`, `updatedAt`, `outputTokensPerSec`, `generationTokensPerSec`, `ttftP50Ms`, `ttftP95Ms`, `errorRate`, `retryRate`, `cacheReadRate`, `requests`, and `sampleCount`.
  - Unifies ratio (`[0, 1]`) and explicit percent (`[0, 100]` scaled by `/ 100`) parsing in `parseProviderModelHealthEntry` across `errorRate`, `retryRate`, and `cacheReadRate`, and recognizes `ttftP95Ms` / `ttft_p95_ms`.
- `packages/core/src/core/loggingContentGenerator/loggingContentGenerator.ts`:
  - Emits non-negative integer `promptTokens` from `usageMetadata.promptTokenCount` and `cachedTokens` from `usageMetadata.cachedContentTokenCount` only when `getGenAiUsageProvenance(usageMetadata)?.cachedInputTokensReported` is not `false` (clamping `cachedTokens <= promptTokens`), avoiding false `0%` readings when an OpenAI-compatible provider omits cache usage details.
- `packages/acp-bridge/src/model-route-health-notification.ts`:
  - Validates and forwards optional non-negative integer `promptTokens` and `cachedTokens` (clamping `cachedTokens <= promptTokens` when both are present).
- `packages/sdk-typescript/src/daemon/model-health-types.ts` and `index.ts`:
  - Mirrors `ttftP95Ms`, `retryRate`, `cacheReadRate`, and `DaemonModelRouteHealthBaseline` on `DaemonModelRouteHealth` and `DaemonProviderModelHealthInput`.

### 3.2 Bounded 24-hour baseline persistence (`packages/cli/src/serve/model-route-health-store.ts`)

- Dedicated sibling module `ModelRouteHealthBaselineStore` isolates disk persistence from `model-route-health.ts`:
  - **Path**: `<globalQwenDir>/daemon-model-health-baseline.json` via `defaultModelRouteHealthBaselinePath(core.Storage.getGlobalQwenDir())`, injectable via `baselineStorePath` for isolated tests.
  - **Sanitized schema (`v: 1`)**: stores at most `MAX_TRACKED_ROUTES` (256) routes with 24-hour hourly buckets (`hourStart`, counters for `requests`, `errors`, `retries`, `effectiveTokens`, `effectiveDurationMs`, `genTokens`, `genDurationMs`, `promptTokens`, `cachedTokens`, `cacheObserved`, `sampleCount`, and bounded integer `ttfts` capped at 60 samples per route via deterministic downsampling). Raw `baseUrl`, API keys, `sessionId`, and raw error bodies are never persisted.
  - **Hard file size cap (`MAX_BASELINE_FILE_BYTES = 256 KiB`)**: `serializeBounded()` prunes expired buckets first, then progressively reduces per-route TTFT sample counts (`16 -> 8 -> 4 -> 0`) and finally evicts oldest routes if needed so serialized output never exceeds 256 KiB.
  - **Safe read & atomic write**:
    - Synchronous startup load (`loadSync()`) opens with `O_NOFOLLOW` (or `lstat` symlink check on Windows), verifies regular file and `size <= 256 KiB`, validates schema/bounds (clamping counters, merging duplicate hourly buckets, normalizing integer timestamps), and silently ignores missing, malformed, oversized, or symlinked files.
    - Debounced asynchronous persistence (default `5_000 ms`, timer `.unref()` so it never pins Node process exit) writes via `atomicWriteFile(..., { mode: 0o600, forceMode: true, noFollow: true, flush: true })` with single-flight serialization; failed writes keep the store dirty so a later flush can retry.
    - Explicit `flush()` awaits in-flight writes and flushes dirty state during daemon shutdown and before replacing the tracker on runtime re-init in `run-qwen-serve.ts`.

### 3.3 Tracker aggregation and live-vs-baseline fusion (`packages/cli/src/serve/model-route-health.ts`)

- `ModelRouteHealthTracker` computes `ttftP95Ms` (nearest-rank `Math.ceil(0.95 * n) - 1`), `retryRate`, and `cacheReadRate` in both the 15-minute live window and the 24-hour baseline store, and propagates provider-reported `ttftP95Ms`, `retryRate` (or derived `retries / requests`), and `cacheReadRate`.
- `snapshot()` merges the union of 15-minute live local routes, unexpired provider routes, and 24-hour baseline routes:
  - Routes with live provider or live local data keep existing precedence (including `localFaultOverride`) and attach `baseline` when present.
  - Routes with only 24-hour baseline data emit top-level `source: 'local'`, `status: 'unknown'`, `activeSessions: 0` (unless an active session exists), no top-level live speed/TTFT/error fields, and the historical summary under `baseline`.
- `run-qwen-serve.ts` wires `baselineStorePath` on tracker construction, awaits `flushBaseline()` + `dispose()` before replacing the tracker on runtime re-init, and flushes + disposes in shutdown cleanup (minimal diff within file-size ratchet limits).

### 3.4 Web Shell picker indicators and Daemon Status comparison panel (`packages/web-shell`)

- **Picker indicators (`model-health.ts`, `model-health-messages.ts`, `ModelHealthBadge.tsx`)**:
  - Remains daemon-free, default-off (`ui.showModelHealth`), and strictly single-line.
  - Tooltips and mobile detail disclosures append `TTFT P50 / P95` (when P95 differs from P50 or sample count >= 2), retry rate (when retries > 0), and cache read rate (when available).
  - Baseline-only (`status: 'unknown'` with `baseline`) rows render a muted single-line reference (`~45 tok/s`, hollow muted dot, never green) and clearly explain `Historical baseline (24h) · No live traffic in last 15m` in details. Health sorting ranks baseline-only routes within the `unknown` tier by historical speed without placing them above live `healthy` routes.
- **Daemon Status comparison panel (`DaemonModelPerformanceSection.tsx`, `.module.css`, `daemon-model-performance-messages.ts`)**:
  - Mounted exclusively inside the `activeTab === 'metrics'` branch of `DaemonStatusDialog.tsx` so it is never imported by `managed-host`, fetches once on demand via `client.daemonModelHealth()` when the tab activates (no background polling loop), and does not depend on `ui.showModelHealth`.
  - Displays one row per route inside an `overflow-x: auto` container with 7 columns: Model / Endpoint (with sanitized `endpointHost` and `Provider` / `Local` / `24h baseline` / `Local fault` badges), Status (with recent error hint), Speed (`tok/s`), `TTFT P50 / P95`, `Error / Retry`, `Cache hit`, and `Active` sessions.
  - Supports sorting by `Status & speed` (default), `Speed`, `TTFT`, `Error rate`, and `Active sessions`, plus a manual `Refresh` button (`refresh: true`), trilingual copy (`en` / `zh-CN` / `zh-TW`), and scaled typography tokens (0 raw `px` font-size declarations). Status ranking, TPS rounding, and localized error hints reuse shared helpers from `model-health.ts`; a present-but-invalid daemon payload renders the load-failed alert while only a valid zero-route snapshot renders the empty hint.

## 4. Constraints, risks, and mitigations

- **No fabricated live status after restart**: baseline-only routes strictly set top-level `status: 'unknown'` and keep historical metrics inside `baseline`, preventing pickers or monitoring consumers from mistaking stale data for a live green route.
- **Security and privacy**: persisted baseline files enforce `0o600`, atomic `noFollow` replacement, `O_NOFOLLOW` reads, 256 KiB hard ceiling, and strict schema sanitization without URLs, credentials, session IDs, or raw error bodies.
- **File size and boundary ratchets**: persistence lives in `model-route-health-store.ts` and comparison UI lives in `DaemonModelPerformanceSection.*`, keeping `run-qwen-serve.ts` and `DaemonStatusDialog.tsx` well below `ts-file-size-ratchet.mjs` limits and preserving the `managed-host` zero-daemon-import graph.
- **Unreported cache zeros**: `LoggingContentGenerator` honors `cachedInputTokensReported` provenance so providers that do not report cached tokens do not pollute routes with artificial `0%` cache hit rates.

## 5. Validation plan and acceptance criteria

1. **Core & ACP bridge unit tests**:
   - `packages/core/src/telemetry/model-route-health.test.ts`: ratio/percent parsing for `ttftP95Ms`, `retryRate`, `cacheReadRate`, and bounds rejection.
   - `packages/core/src/core/loggingContentGenerator/loggingContentGenerator.route-health.test.ts`: forwarding of `promptTokens` and clamped `cachedTokens`, plus skipping unreported default `0` cache values.
   - `packages/acp-bridge/src/model-route-health.test.ts`: notification validation, clamping, and forwarding through `BridgeClient`.
2. **Daemon baseline store, tracker, and routes unit tests**:
   - `packages/cli/src/serve/model-route-health-store.test.ts`: nearest-rank P95, atomic `0o600` persistence and reload, secret-free output, corrupted/oversized/symlink tolerance, 256 KiB cap at 256 routes × 24 buckets, and debounced save.
   - `packages/cli/src/serve/model-route-health.test.ts` and `packages/cli/src/serve/routes/daemon-model-health.test.ts`: live P95/retry/cache aggregation, 15m live expiry into `unknown` + `baseline`, 24h expiry cleanup, restart reload, and live fault precedence over healthy baseline.
3. **Web Shell UI & guard tests**:
   - `model-health.test.ts`, `ChatEditor.model-health.test.tsx`, `DaemonModelPerformanceSection.test.tsx`, `DaemonStatusDialog.test.tsx`, `raw-px-font-size-ratchet.test.ts`, and `chat-core/boundary.test.ts`.
4. **Build, typecheck, lint, and file-size gates**:
   - Affected package builds and typechecks, `node scripts/ts-file-size-ratchet.mjs`, ESLint/Oxlint, and Prettier formatting check.
