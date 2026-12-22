# Managed Local Per-Request Model Telemetry via OpenTelemetry (PR 2 of 2)

[English](2026-12-22-managed-otel-per-request-telemetry.md) | [简体中文](2026-12-22-managed-otel-per-request-telemetry.zh-CN.md)

- **Status:** Implemented (PR 2 of 2; follows merged [PR #21300](2026-12-18-managed-per-request-telemetry-parity.md))
- **Date:** 2026-12-22
- **Scope:** `packages/core` (`telemetry`, `loggingContentGenerator`), `packages/serve` (`managed-local`), `packages/web-shell` (`managed` Usage & Time and Trajectory P4)
- **Non-scope:** Zero changes to `packages/managed-agent-server` (Java control-plane/persistence), OpenAPI contract, or core database tables (`ma_session_record` / `ma_resource` / `ma_resource_ref`).

## 1. Background & Design Goals

PR #21300 delivered the O(1) session-wide telemetry contract (`statistics.version = 2` output-speed accumulators and authoritative `promptCount`) that works identically across cloud multi-tenant and `managed-local` deployments. Per the PR #21300 review decision, per-request observability (`UsageHistory` minute/turn tables, 200-sample timing trends, 50-sample failure breakdowns, and Trajectory P4 per-request token/context curves) is consolidated directly onto OpenTelemetry rather than duplicated into the transactional Managed Agent database:

1. **Single collection source of truth (`packages/core`):** Enrich the existing `qwen-code.llm_request` OTel span with the four missing attributes (`execution_id`, `llm_request.source`, `generation_ms`, `first_visible_offset_ms`), normalize `gen_ai.usage.output_tokens` through `gen-ai-usage.ts` `outputTokenCount`, and retain raw `candidates_token_count` for daemon throughput parity.
2. **Zero core-DB intrusion in `managed-local`:** Add a lightweight local OTel `SpanProcessor` (`LocalSessionLlmSpanProcessor`) writing only `qwen-code.llm_request` spans sharded by `session.id` under `<managedDataDir>/telemetry/sessions/<sessionId>.jsonl`, supporting multi-`SpanProcessor` coexistence with remote OTLP/outfile, local 100% sampling via `LocalLlmRecordingSampler` (`SamplingDecision.RECORD` without mutating remote `SAMPLED` flags), bounded per-session disk retention (1,000 records / 2 MiB), and Turn/compression-end flush (`forceFlushTraces`).
3. **Stateless shared TypeScript aggregation:** Extract `accumulateGenerationTiming` and `classifyRequestFailureKind` shared with `UiTelemetryService`, and reuse `UsageHistory` directly inside pure stateless `aggregatePerRequestTelemetry`, so Local Daemon, `managed-local`, and future cloud OTel/SLS readers share one aggregation implementation.
4. **Local read surface & Web Shell consumption:** Expose read-only `GET /managed/local/telemetry/sessions/:sessionId` only when the local Managed gateway owns the backend (`localOps && dataDirectory`), advertise `localTelemetryAvailable: true` on `/managed/boot`, and consume it optionally via `ManagedDiagnosticsProvider.getModelTelemetry` in `ManagedUsageTab` and `managed-trajectory` (preserving graceful cloud fallback).

## 2. Span Enrichment & Storage Layout

### 2.1 Added `qwen-code.llm_request` Attributes

| Attribute                    | Source                                                                                           |
| ---------------------------- | ------------------------------------------------------------------------------------------------ |
| `execution_id`               | Per-request UUID created in `LoggingContentGenerator`                                            |
| `llm_request.source`         | Active `ModelObservationScope` source (`main` / `compression` / `hook`)                          |
| `generation_ms`              | Non-negative rounded stream generation window from `loggingStreamWrapper`                        |
| `first_visible_offset_ms`    | Non-negative rounded offset from request start to first visible output                           |
| `candidates_token_count`     | Raw provider candidates output tokens before reasoning normalization (throughput parity)         |
| `gen_ai.usage.output_tokens` | Normalized via `gen-ai-usage.ts` `outputTokenCount` (prevents Gemini/OpenAI drift; output speed) |

`gen_ai.usage.cache_read.input_tokens` remains stamped only when `cachedInputTokensReported === true`, preserving exact unreported-cache vs explicit-zero cache semantics.

### 2.2 Local Session-Sharded OTel Exporter & Multi-SpanProcessor Coexistence

- **Local-only mode (`telemetry.enabled === false` + `QWEN_MANAGED_LOCAL_TELEMETRY_DIR` set by `managed-local-serve.ts`):** Starts `NodeSDK` with `LocalLlmRecordingSampler(new AlwaysOffSampler())` so only `qwen-code.llm_request` spans are recorded, `instrumentations: []` (no HTTP/Undici monkey-patching), `logRecordProcessors: []`, `metricReaders: []`, and `spanProcessors: [SessionIdSpanProcessor, LocalSessionLlmSpanProcessor]`.
- **Coexistence mode (`telemetry.enabled === true` + `QWEN_MANAGED_LOCAL_TELEMETRY_DIR`):** Keeps all external OTLP/outfile span, log, metric exporters and instrumentations intact, appends `LocalSessionLlmSpanProcessor` alongside the remote `BatchSpanProcessor`, and wraps the env-configured sampler in `LocalLlmRecordingSampler` (upgrades `NOT_RECORD` to `RECORD` for `qwen-code.llm_request` only, leaving `TraceFlags.SAMPLED` untouched so remote sampling ratio is preserved).
- **Turn-end flush:** `hosted-harness-session/turn.ts` (before terminal `wake()`) and `hosted-context-compression.ts` (`finally`) await bounded non-throwing `forceFlushTraces(500)`.
- **Untruncated local identity:** `session-tracing.ts` records the complete `sessionId`, `executionId`, `promptId`, model name, request `source`, cancellation state, normalized failure reason, and raw error type in a span-keyed WeakMap before SDK attribute-length limits (`OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT`) can rewrite them; external OTLP export still honors the configured limit while local sharding, model-key hashing, source classification, cancelled detection, and failure-reason classification stay exact. The local failure reason uses the same allowlist normalization as the span attribute (omitted on success), and when SDK truncation shortens `error_type`, local records retain the preserved full raw error type so failure-kind classification matches the live daemon while HTTP status codes still take precedence.
- **Terminal outcome parity:** an early consumer-closed stream (`streamCompleted === false`) is recorded as a failed span (not success) so local OTel mirrors Managed reporting.
- **Security & disk bounds:** Session IDs must match `^[A-Za-z0-9._-]{1,128}$` (rejecting `.` / `..`); files use `0o700` dir / `0o600` file modes and `O_NOFOLLOW` on both write and read; each session file compacts atomically when its line count (including retained lines) reaches 1,200 or its size exceeds 1.25× the retention budget (2 MiB by default), trimming from the newest records by both record count (1,000) and UTF-8 byte budget (2 MiB) while preserving whole lines. Persisted string fields are capped (512 chars; model 1,024), oversized newest records are skipped instead of clearing older history, compaction temp files are `datasync`'d before rename, and orphaned temp files are swept on first write.
- **Fast-path bundle safety:** Read-side JSONL parsing lives in zero-OTel `local-session-llm-store.ts` so `managed-local-telemetry.ts` never pulls `@opentelemetry/*` into the `qwen serve` fast-path bundle.

## 3. Route Ownership & Web Shell Consumption

- **Route:** `GET /managed/local/telemetry/sessions/:sessionId`
  - **Ownership:** Process-global local Managed gateway route (mounted alongside `/managed/local/ops/*` in `managed-local-gateway.ts` and `server.ts`, gated behind bearer auth, Host/CORS checks, and primary-listener `403` enforcement; never mounted on external `--managed-web-config` gateways).
  - **Semantics:** Returns `400 invalid_session_id` on malformed IDs, `200` with empty aggregate on missing/symlinked files, `Cache-Control: no-store`.
- **`/managed/boot`:** Emits `localTelemetryAvailable: true` iff `localOps && dataDirectory`. `ManagedStandaloneApp` forwards it to `createJavaManagedAgentProvider({ enableLocalTelemetry })`.
- **Usage & Time (`managed-usage-stats.ts` / `ManagedUsageTab.tsx`):** When `childSessionsIncluded === 0` (single session, including zero-child subtree rollups), enriches per-model `timingSamples` (up to 200), `failures` (up to 50 recent + cumulative `byKind`; recent samples carry `executionId` and dedupe by it across snapshot and OTel, while `byKind` keeps the larger cumulative side and adds unmatched `executionId`-tagged failures from the other side so disjoint mixed legacy/OTel kinds stay consistent with `recent`), and `usageHistory` (`minutes[]`, `turns[]`). Telemetry maps use the same stable model key as `ManagedModelStatistics`, keeping long/truncated model labels matched. Trend window size is recomputed from the final adopted sample rows (and merged-totals truncation counts as truncated) while incomplete history is still flagged; `usageHistory` tool counts stay unknown (`—`) unless a complete turn timeline supplies them. Multi-child subtree rollups (`childSessionsIncluded > 0`) never mix self-only local OTel data.
- **Trajectory P4 (`managed-trajectory-stats.ts` / `managed-trajectory.ts`):** Caches `getModelTelemetry` across older-page cursor loads and projects all `main` OTel attempts into positioned `_meta.timing` + `_meta.usage` frames (including validated `firstVisibleOffsetMs`, unlocking per-request token counts, `mostTokens`, and growth insights beyond the 20-sample `recent[]` window), falling back transparently to `statistics.recent[]` on cloud or legacy sessions.

## 4. Verification & Acceptance Criteria

- Core unit tests cover span enrichment including raw candidate token counts (`logging-content-generator.otel-attributes.test.ts`), stateless aggregator throughput/output-speed parity with `UiTelemetryService` and `UsageHistory` (`request-telemetry-aggregation.test.ts`), and local exporter/sampler/SDK coexistence including byte hysteresis, string caps, symlink write refusal, orphan temp cleanup, failure-reason/error-type truncation, and sampler env mapping (`local-session-llm-exporter.test.ts`).
- Serve unit tests cover route gating, auth/primary-listener placement, sessionId validation, symlink refusal, JSONL aggregation (`managed-local-telemetry.test.ts`), `/managed/boot` (`managed-local-web.test.ts`), `process-env-guard.test.ts`, and `check-serve-fast-path-bundle.js`.
- Web Shell unit tests cover `enableLocalTelemetry` fail-closed provider gating, Usage & Time 200-sample/50-failure/`UsageHistory` enrichment + multi-child exclusion + disjoint failure-kind union, and Trajectory P4 25-request projection + cursor caching (`managed-otel-telemetry.test.tsx`).
- Real full-stack `qwen serve --managed` + headless Chromium verification confirms JSONL persistence on disk, `/managed/local/telemetry/sessions/:sessionId` aggregation (including 429 retry and manual compression), Usage & Time `Live history` rendering, and Trajectory P4 per-request token & growth insight rendering with zero page errors or 5xx responses.
