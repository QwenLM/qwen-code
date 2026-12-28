# Display-Safe Failure Reason for Model Attempts

[English](2026-12-12-model-attempt-failure-reason.md) | [简体中文](2026-12-12-model-attempt-failure-reason.zh-CN.md)

Status: Implemented (PR 2 of QwenLM/qwen-code#20045), 2026-12-12.

## 1. Problem and current state

In the default telemetry configuration (`telemetry.includeSensitiveSpanAttributes = false`), `LogToSpanProcessor` (`packages/core/src/telemetry/log-to-span-processor.ts`) strips `SENSITIVE_ATTRIBUTE_KEYS` (`error`, `error.message`, `error_message`, `prompt`, `function_args`, `request_text`, `response_text`) from bridged log spans so raw provider error messages, prompts, and tool payloads are excluded from exported traces. Similarly, native `qwen-code.llm_request` spans record only static status text (`API call failed`, `API call aborted`, or `Stream span timed out (idle)`), `error_type` / `error.type`, and `error_status_code`.

As a result, when a model attempt fails or triggers a controlled retry in Hosted Managed Agent sessions (or CLI / ACP sessions):

1. Exported `qwen-code.llm_request` spans lack a stable, display-safe failure reason code alongside `error_type` / `error.type` and `error_status_code` (for example, distinguishing rate-limit throttling from permanent quota exhaustion on HTTP 429, context-length overflow or content filtering from generic HTTP 400 rejections, or stream idle timeouts and transport errors without HTTP statuses).
2. Bridged `qwen-code.api_error` and `qwen-code.api_retry` spans have `error_message` / `error.message` stripped by default, leaving consumers with only raw error class names (`Error`, `APIError`) and optional status codes rather than a documented, localizable reason code.
3. Core already maintains allowlisted retry/error detectors (`packages/core/src/utils/retryErrorClassification.ts`, `quotaErrorDetection.ts`, `contextLengthError.ts`, and `InvalidStreamError`), but no telemetry-boundary classifier maps them into a closed, fail-closed reason vocabulary for model attempt spans and events.

## 2. Goals and scope boundaries

### Goals

- Define one documented, low-cardinality attribute (`failure_reason`) and a closed `ModelFailureReason` vocabulary in `packages/core/src/telemetry/constants.ts` that callers can localize safely.
- Implement a pure, fail-closed classifier (`packages/core/src/telemetry/model-failure-reason.ts`) that reuses existing error detectors (`classifyRetryError` + `toRetryDiagnostics`, `isQuotaExhaustedError`, `isContextLengthExceededError`, `InvalidStreamError`, and `getRateLimitErrorDetails`) and never emits raw provider text or arbitrary upstream codes.
- Emit `failure_reason` alongside error type and status code across all model-attempt trace signals:
  - Native `qwen-code.llm_request` spans (`endLLMRequestSpan` / `LoggingContentGenerator`, including non-streaming failures, stream setup failures, mid-stream failures, stream idle timeouts, and cancellations).
  - `qwen-code.api_error` log events (`ApiErrorEvent` / `logApiError` / `LoggingContentGenerator._logApiError`).
  - `qwen-code.api_retry` log events (`ApiRetryEvent` / `logApiRetry`).
- Keep default sensitive-attribute exclusion unchanged (`telemetry.includeSensitiveSpanAttributes` remains `false`; `LogToSpanProcessor` continues stripping `SENSITIVE_ATTRIBUTE_KEYS` while forwarding `failure_reason`, error type, and status code).
- Document the attribute and closed vocabulary in `docs/developers/development/telemetry.md`.

### Non-goals (out of scope for PR 2)

- Extending `getWebShellToolDetails` in `managed-agent-server` / WebShell (PR 3 of #20045).
- Changing retry decisions, retry budgets, backoff timing, fallback rules, or UI/WebShell error rendering.
- Adding `failure_reason` to metric tags (preserves low-cardinality metric series) or changing `QwenLogger` RUM payloads.
- Relaxing default sensitive-attribute exclusion (`error`, `error.message`, `error_message`, `prompt`, `function_args`, `request_text`, `response_text` remain excluded by default).

## 3. Proposed design

### 3.1 Attribute name and closed vocabulary (`packages/core/src/telemetry/constants.ts`)

Use one canonical attribute key `MODEL_FAILURE_REASON_ATTRIBUTE = 'failure_reason'` across `qwen-code.llm_request`, `qwen-code.api_error`, and `qwen-code.api_retry` so trace consumers query a single attribute key alongside `error_type` / `error.type` and `error_status_code` / `status_code` / `http.status_code`.

Export a closed set `MODEL_FAILURE_REASONS`, the union type `ModelFailureReason`, `isModelFailureReason(value)`, and `sanitizeModelFailureReason(value)` (which fails closed to `'unknown'` for any value outside the allowlist):

| Reason code               | Meaning                                                                                                                                                                                                                                                         |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cancelled`               | Caller aborted/cancelled the attempt (`AbortError`, `APIUserAbortError`, `CanceledError`, or `endLLMRequestSpan` with `cancelled: true`).                                                                                                                       |
| `authentication_failed`   | HTTP `401`, or provider auth code/type (`invalid_api_key`, `authentication_error`, `unauthorized`).                                                                                                                                                             |
| `permission_denied`       | HTTP `403`, or provider permission/entitlement code/type (`permission_error`, `model_access_denied`, `forbidden`, `access_denied`).                                                                                                                             |
| `payment_required`        | HTTP `402`, or provider billing code/type (`billing_error`, `arrearage`, `payment_required`).                                                                                                                                                                   |
| `quota_exceeded`          | Permanent/allocated quota exhaustion (`qwen-oauth-free-tier-quota`, `allocated-quota-exceeded`, `isQuotaExhaustedError`, `insufficient_quota`).                                                                                                                 |
| `rate_limited`            | Transient rate-limit/throttling (HTTP `429` when not quota-exhausted, provider `rate_limit_error`/`rate_limit_exceeded`, DashScope/Z.AI 1302/1305).                                                                                                             |
| `context_length_exceeded` | Prompt/input exceeded context window (HTTP `413`, `context_length_exceeded`, `request_too_large`, or `isContextLengthExceededError` on 400/413/422/status-less).                                                                                                |
| `content_filtered`        | Content moderation or safety rejection (`content_filter`, `data_inspection_failed`, `response_data_inspection_failed`).                                                                                                                                         |
| `not_found`               | HTTP `404` (excluding transient empty-body/network-wrapped 4xx) or provider `not_found_error` / `model_not_found`.                                                                                                                                              |
| `invalid_request`         | Other HTTP `4xx` client rejections or permanent invalid-request provider codes (`invalid_request_error`, `invalid_parameter`).                                                                                                                                  |
| `timeout`                 | HTTP `408`/`504`, timeout transport codes (`ETIMEDOUT`, `UND_ERR_*_TIMEOUT`), timeout error classes (`APIConnectionTimeoutError`, `TimeoutError`, `StreamInactivityTimeoutError`, `StreamLifetimeExceededError`), or stream idle watchdog (`stream.timed_out`). |
| `overloaded`              | HTTP `529` or provider `overloaded_error` / `overloaded`.                                                                                                                                                                                                       |
| `service_unavailable`     | HTTP `503`.                                                                                                                                                                                                                                                     |
| `server_error`            | Other HTTP `5xx` (`500`, `502`, etc.) or status-less upstream gateway errors carrying a provider request ID (`upstream-error-without-status`).                                                                                                                  |
| `network_error`           | Non-timeout socket/DNS/connection transport failures (`ECONNRESET`, `ECONNREFUSED`, `ENOTFOUND`, `UND_ERR_SOCKET`, `network-error`, `APIConnectionError`).                                                                                                      |
| `invalid_response`        | Malformed/empty/degraded stream or response (`InvalidStreamError` or transient empty-body 4xx `empty-body-4xx`).                                                                                                                                                |
| `unknown`                 | Fail-closed fallback when no rule matches or when a sink sanitizes an unallowlisted input.                                                                                                                                                                      |

### 3.2 Pure classifier (`packages/core/src/telemetry/model-failure-reason.ts`)

`classifyModelFailureReason(error: unknown, context?: { authType?: string; statusCode?: number }): ModelFailureReason`:

- Runs inside a top-level `try/catch` and passes the result through `sanitizeModelFailureReason` so hostile getters, circular errors, or non-Error values never throw and never leak raw strings.
- Precedence order prevents known overlaps:
  1. `InvalidStreamError` → `invalid_response`.
  2. `classifyRetryError(error, { authType })` + `toRetryDiagnostics(classification)` (plus `getRateLimitErrorDetails(error)` and direct `.code`/`.type`/`.error` string fields matched only against closed patterns — never echoed). Effective `statusCode` prefers `diagnostics.statusCode` and falls back to a valid HTTP `100..599` `context.statusCode`.
  3. `diagnostics.reason === 'aborted'` → `cancelled`.
  4. Timeout: `TIMEOUT_TRANSPORT_CODES` (`ETIMEDOUT`, `UND_ERR_BODY_TIMEOUT`, `UND_ERR_CONNECT_TIMEOUT`, `UND_ERR_HEADERS_TIMEOUT`), HTTP `408`/`504`, `timeout_error`/`request_timeout` provider token, or timeout error class (`TimeoutError`, `APIConnectionTimeoutError`, `StreamInactivityTimeoutError`, `StreamLifetimeExceededError`, `/TimeoutError$/`) when `statusCode` is absent or `408`/`504` → `timeout`.
  5. Quota exhaustion (`qwen-oauth-free-tier-quota`, `allocated-quota-exceeded`, `isQuotaExhaustedError`, `insufficient_quota`/`quota_exceeded`) → `quota_exceeded` (before `rate_limited` so 429 quota exhaustion is not mislabeled as transient throttling).
  6. Non-timeout transport/network (`transport-error`, `network-error`) → `network_error`; transient `empty-body-4xx` → `invalid_response`.
  7. Capacity/throttling: `capacity-overload` / HTTP `529` / `overloaded_error` → `overloaded`; HTTP `503` → `service_unavailable`; `rate-limit` / HTTP `429` / `rate_limit*` → `rate_limited`.
  8. Auth/permission/billing: HTTP `401` or auth token → `authentication_failed`; HTTP `403` or permission token → `permission_denied`; HTTP `402` or billing/arrearage token → `payment_required`.
  9. Content filter / context length: content-filter token → `content_filtered`; HTTP `413`, context-length token, or `isContextLengthExceededError(error)` on status-less/400/413/422 → `context_length_exceeded`.
  10. Not found: HTTP `404` or `not_found_error`/`model_not_found` → `not_found`.
  11. Client error: `client-error`, `permanent-provider-code`, or remaining HTTP `4xx` → `invalid_request`.
  12. Server error: `server-error`, `upstream-error-without-status`, or remaining HTTP `5xx` → `server_error`.
  13. Connection error class (`APIConnectionError` without socket code) → `network_error`.
  14. Fallback → `unknown`.

### 3.3 Telemetry signal propagation

1. **`qwen-code.llm_request` (`packages/core/src/telemetry/session-tracing.ts` + `packages/core/src/core/loggingContentGenerator/loggingContentGenerator.ts`)**:
   - Add optional `failureReason?: ModelFailureReason` to `LLMRequestMetadata`.
   - In `endLLMRequestSpan`:
     - When `metadata.cancelled` is `true`, stamp `failure_reason = 'cancelled'` (matching `endToolSpan`'s `tool.failure_kind = 'cancelled'`; span status remains `UNSET`, and `error_type` / `error.type` remain omitted).
     - When `!metadata.success && !metadata.cancelled`, stamp `failure_reason = sanitizeModelFailureReason(metadata.failureReason)` (defaulting to `'unknown'` if omitted or unallowlisted, matching `error.type = 'llm_error'`).
     - When `metadata.success && !metadata.cancelled`, omit `failure_reason`.
   - In `LoggingContentGenerator`:
     - `generateContent` catch, `generateContentStream` setup catch, and `loggingStreamWrapper` `finally` error branch pass `failureReason: cancelled ? undefined : classifyModelFailureReason(error, { authType: this.generatorAuthType })`.
     - `loggingStreamWrapper` idle-timeout callback passes `failureReason: cancelled ? undefined : lastError !== undefined ? classifyModelFailureReason(lastError, { authType: this.generatorAuthType }) : MODEL_FAILURE_REASON_TIMEOUT`.

2. **`qwen-code.api_error` (`packages/core/src/telemetry/types.ts`, `loggers.ts`, `loggingContentGenerator.ts`)**:
   - Add optional `failure_reason?: ModelFailureReason` to `ApiErrorEvent` (constructor accepts optional `failureReason?: ModelFailureReason`, sanitized via `sanitizeModelFailureReason`).
   - `LoggingContentGenerator._logApiError` computes `failureReason: classifyModelFailureReason(error, { authType: this.generatorAuthType })` and passes it to `new ApiErrorEvent(...)`.
   - `logApiError` enforces `sanitizeModelFailureReason` at the OTel emit boundary when `event.failure_reason !== undefined`.

3. **`qwen-code.api_retry` (`packages/core/src/telemetry/types.ts`, `loggers.ts`)**:
   - Add `failure_reason: ModelFailureReason` to `ApiRetryEvent`, derived in the constructor via `classifyModelFailureReason(opts.error, { statusCode })` (accepting numeric or 3-digit numeric-string `statusCode`), covering all four retry call sites in `llm-chat.ts`, `client.ts`, and `baseLlmClient.ts` without modifying size-ratchet-pinned files.
   - `logApiRetry` enforces `sanitizeModelFailureReason` at the OTel emit boundary.

4. **Default redaction (`packages/core/src/telemetry/log-to-span-processor.ts`)**:
   - No relaxation of `SENSITIVE_ATTRIBUTE_KEYS`. When `includeSensitiveSpanAttributes` is `false` (default), `error`, `error.message`, `error_message`, `prompt`, `function_args`, `request_text`, and `response_text` are still stripped while `failure_reason`, `error_type`, `error.type`, `status_code`, and `http.status_code` are exported.

## 4. Constraints and risks

- **Defense-in-depth allowlist enforcement**: Every OTel export boundary (`endLLMRequestSpan`, `logApiError`, `logApiRetry`) sanitizes `failure_reason` through `sanitizeModelFailureReason` so no raw provider error text, API key, or arbitrary provider code can reach exported traces even if a caller constructs or mutates an event object directly.
- **No circular imports**: `constants.ts` has zero dependencies; `model-failure-reason.ts` depends only on `constants.ts`, `utils/*`, and `core/invalid-stream-error.ts`, none of which import `telemetry/*`.
- **No behavioral drift**: Retry loops, fallback rules, `SpanStatus` semantics (`UNSET` on cancelled, `ERROR` on failure), and default sensitive-attribute stripping remain unchanged.
- **File size ratchet compliance**: No pinned file in `scripts/ts-file-size-ratchet.json` needs edits.

## 5. Validation plan and acceptance criteria

- `npm run build && npm run typecheck`, `node scripts/ts-file-size-ratchet.mjs`, `prettier`, `oxlint`, and `eslint --max-warnings=0` pass cleanly.
- Unit tests cover:
  - `packages/core/src/telemetry/model-failure-reason.test.ts`: closed-vocabulary classification across HTTP statuses (`401`, `402`, `403`, `404`, `408`, `413`, `429`, `4xx`, `500`, `502`, `503`, `504`, `529`), quota vs rate-limit disambiguation, context-length and content-filter detection (including HTTP 400 and status-less SSE bodies), transport vs timeout codes (`ETIMEDOUT`, `UND_ERR_*_TIMEOUT`, `ECONNRESET`, `APIConnectionTimeoutError`, `APIConnectionError`, `StreamInactivityTimeoutError`, `StreamLifetimeExceededError`), `ResponsesHttpError`, `InvalidStreamError`, abort/cancellation, hostile/throwing error objects, and fail-closed redaction proving raw provider messages/keys/codes never appear in `failure_reason`.
  - `packages/core/src/telemetry/session-tracing.model-failure.test.ts`: `endLLMRequestSpan` emits allowlisted `failure_reason` on failures alongside `error_type`/`error.type`/`error_status_code`, defaults to `'unknown'` when omitted or unallowlisted, emits `'cancelled'` with `UNSET` status on cancelled spans, and omits `failure_reason` on successful spans.
  - `packages/core/src/telemetry/log-to-span-processor.model-failure.test.ts`: end-to-end `logApiError` and `logApiRetry` through `LogToSpanProcessor` in the default configuration (`includeSensitiveSpanAttributes: false`) verifying raw `error`, `error.message`, `error_message`, `prompt`, `function_args`, `request_text`, and `response_text` remain excluded while `failure_reason`, error type, and status code are exported, and verifying unallowlisted/mutated `failure_reason` values fail closed to `'unknown'`.
  - `packages/core/src/core/loggingContentGenerator/logging-content-generator.failure-reason.test.ts`: controlled model retry via `retryWithBackoff` (attempt 1 HTTP 429 failure + `ApiRetryEvent` → attempt 2 success), streaming setup (HTTP 401) and mid-stream (HTTP 503) failures, stream idle timeout (`failure_reason: 'timeout'`), and user cancellation (`failure_reason: 'cancelled'`), asserting exported `qwen-code.llm_request`, `qwen-code.api_error`, and `qwen-code.api_retry` telemetry carry the safe `failure_reason` alongside error type and status code with zero raw provider error text or user prompt on spans under the default telemetry configuration.
