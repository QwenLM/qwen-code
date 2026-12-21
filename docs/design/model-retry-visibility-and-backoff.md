# Model Retry Visibility and Backoff Governance

[English](model-retry-visibility-and-backoff.md) | [简体中文](model-retry-visibility-and-backoff.zh-CN.md)

Status: Implemented (S1–S4 integrated locally on `feat/retry-ux-integration`; baseline `origin/main @ 8c7e1097e5f7`, 2026-12-16)

## Problem Statement

When a model provider or proxy gateway returns sustained HTTP `429` or `503` responses (such as proxy credential-pool exhaustion `503 auth_unavailable: no auth available`), daemon-hosted Web Shell sessions can appear silently frozen for tens of minutes:

1. **Multiplicative double-retry amplification (`7 × 11 = 77` attempts)**: `retryWithBackoff` (`DEFAULT_RETRY_OPTIONS.maxAttempts = 7`) runs up to 7 inner attempts before throwing `429`/`503`; `LlmChat` catches it via `isRateLimitError` (`RATE_LIMIT_ERROR_CODES` includes `429` and `503`) and runs up to 10 outer backoff sleeps (`60s → 120s → 240s → 300s`), re-entering the 7-attempt inner loop after every sleep.
2. **Proxy `503 auth_unavailable` treated as ordinary rate limiting**: Account-pool exhaustion 503s (often wrapping permanent upstream 4xx such as `404 NOT_FOUND`) stall a session for 20–40+ minutes instead of failing within a short recovery window.
3. **Silent retries in ACP / daemon / Web Shell**: While TUI and headless modes consume `StreamEventType.RETRY` (`retryInfo`), ACP `Session.ts` only resets stream state and emits no notification to `acp-bridge`, daemon SSE, `/status`, or Web Shell.
4. **No recovery actions during backoff**: During a 1–5 minute backoff sleep, Web Shell users cannot trigger `skipDelay` ("Retry now"), and switching models via `POST /session/:id/model` neither wakes the sleep nor switches the in-flight retry route. Fleet views (sidebar and Session Overview) also render stalled-in-retry sessions identically to actively working sessions.

## Goals & Scope Boundaries

### Goals

- **S1 (Core backoff governance & retry metadata)**: Eliminate inner × outer retry multiplication via differentiated outer-round `maxAttempts` budgets (single-attempt probes for `503` and bounded 4-attempt short bursts for `429`/`529`/statusless throttling without leaking `singleAttempt` into `retryContext`), narrow outer backoff bounds for proxy `503 auth_unavailable` / nested permanent 4xx and default stream-establishment HTTP `429`/`529` while keeping transient `503` and `429` recovery intact, enrich `RetryInfo` with `statusCode` and `phase`, and surface inner HTTP retry waits (`delayMs >= 2000` or `attempt >= 2`) with skippable delays.
- **S2 (End-to-end live retry visibility)**: Emit `qwen/notify/session/retry-status` from ACP `Session`, project live in-memory `retryStatus` in `acp-bridge` (SSE `retry_status` + `GET /session/:id/status`), and render a compact single-line countdown + concise reason inside Web Shell `StreamingStatus` without adding extra vertical cards.
- **S3 (In-backoff escape hatches)**: Add `POST /session/:id/retry-now` (`_qwencode/skip_retry_delay`) with an inline "Retry now" button in `StreamingStatus`, and wake + re-resolve the session's updated model route when `setModel` is invoked during a retry wait (unless the turn is pinned by an explicit `modelOverride`).
- **S4 (Fleet-level retry projection)**: Surface live `retryStatus` in workspace session summaries (`/workspaces/:ws/sessions`), reusing the existing single status dot slot in the sidebar and Session Overview (amber pulse + tooltip/aria-label) so stalled sessions are immediately distinguishable and actionable with bulk model switching.

### Non-Goals

- Do not add standalone retry warning cards or banners in Web Shell (preserves mobile and desktop vertical viewport budget).
- Do not fail-fast all HTTP `503` responses (ordinary transient `503 UNAVAILABLE` / `overloaded` must remain retryable).
- Do not persist ephemeral `retryStatus` frames into `chats/*.jsonl`.
- Do not duplicate cross-provider automatic fallback or model route health scoring (tracked separately in the model route health workstream).

## Proposed Solution & Design Decisions

### S1: Core Retry Layer (`packages/core`)

- **Differentiated outer-round inner probe budgets (without `singleAttempt` leakage)**: In `LlmChat`, round 0 (`rateLimitRetryCount === 0`) retains full inner `retryWithBackoff` attempts (`maxAttempts = 7`), except for `503 auth_unavailable` / nested permanent 4xx which skips the round-0 inner retry loop immediately. Once `rateLimitRetryCount > 0`, `makeApiCallAndProcessStream` bounds inner retries via `maxAttempts` (while keeping `boundedRetries: true` to disable provider SDK retries, and reserving `singleAttempt: true` strictly for `answerOnly` so outer retries do not disable OAuth 401 refresh or redirect handling):
  - `503` (including `503 auth_unavailable`, ordinary `503 UNAVAILABLE`, and HTTP `503` responses carrying conflicting body error codes such as `429`): `maxAttempts = 1` per outer round (capping ordinary `503` at `7 + 10 = 17` attempts and `503 auth_unavailable` at `1 + 2 = 3` attempts / 45s, including `503 auth_unavailable` responses with numeric upstream 401/403/404 body codes unless `x-should-retry: false` or `maxRetries: 0`); HTTP transport status always takes precedence over conflicting body codes for both inner budget and outer delay selection.
  - Transient rate-limit contention (`429`, `529`, or statusless provider throttling such as `1302`/`1305`): bounded short burst of `maxAttempts = 4` (`~10.5s` across `1.5s + 3s + 6s`), preventing single-probe misses under sustained concurrency 429/529 load from cascading into multi-minute sleeps or exhausting all 10 outer retries while still eliminating `7 × 11 = 77` amplification. Short server `Retry-After` headers (<10s) are honored in `retryWithBackoff` across `429`, `503`, and `529`; if an outer-round response carries `Retry-After >= 10s`, the inner burst exits immediately and defers the wait to the outer rate-limit loop so long `Retry-After` waits are never multiplied across the 4-attempt burst.
  - Stream-establishment HTTP `529` enters the outer capacity-retry ladder by default (without requiring `retryErrorCodes: [529]`), while mid-stream SSE `529` keeps its fast server-stream replay path and `maxRetries: 0` model fallback remains immediate.
  - Switching models mid-inner-retry restarts a fresh round 0 (`RetryRouteSwitchedError`) so the new route gets its own full attempt budget, delay ladder, and provider config instead of inheriting the previous model's consumed attempts, while preserving an already-armed `#9026` quiet tool-result completion flag in both the main loop and the `MAX_TOKENS` recovery loop.
- **Narrowed `503 auth_unavailable` and default stream-establishment HTTP `429`/`529` outer delays**:
  - `isAuthUnavailable503Error` matches HTTP `503` whose message or provider message carries `auth_unavailable` / `no auth available` or a nested permanent upstream 4xx (`401`/`403`/`404`). `getStreamRateLimitRetryPolicy` clamps such errors to `maxRetries <= 2`, `initialDelayMs <= 15_000`, `maxDelayMs <= 30_000` without loosening caller-configured shorter limits.
  - For stream-establishment HTTP `429`/`529` (`streamEstablished === false`, which already spent ~76.5s across round-0 inner retries) when the route did not explicitly configure `retryInitialDelayMs` or `retryMaxDelayMs`, `planStreamRateLimitRetry` narrows the default outer ladder to `15s → 30s → 60s` with `±25%` jitter to prevent 5-minute lockstep stalls across concurrent workers, while preserving server `Retry-After` headers up to the route's `maxDelayMs` (300s) and leaving mid-stream SSE throttling (`streamEstablished === true`) and explicit route configs untouched.
- **Inner retry progress & skippable delay**: `retry.ts` uses `createSkippableDelay` to expose `skipDelay` on `RetryAttemptInfo`. `LlmChat.establishStreamWithRetryEvents` forwards inner waits (`delayMs >= 2000 || attempt >= 2`) as `StreamEventType.RETRY` with `phase: 'http'`, accurate `maxRetries` (`7`, `4`, or `1`), and `statusCode`, checking stream settlement before draining queued retry notices so a resolved or failed stream never emits a stale retry event.

### S2: ACP → `acp-bridge` → Daemon → Web Shell (`StreamingStatus`)

- **ACP notification**: `retry-status-notifier.ts` formats normalized single-line error summaries (≤ 160 chars) and extracts fallback HTTP status codes when absent. `Session.ts` emits `qwen/notify/session/retry-status` (`active: true`) on `StreamEventType.RETRY` and emits a deduplicated `active: false` clear notice upon resumed content/thought/tool output, turn completion, error, or cancellation.
- **Bridge & REST projection**: `acp-bridge` validates session ownership (`ownsSession`), stores ephemeral `retryStatus` on live session state, broadcasts SSE `retry_status`, and exposes optional `retryStatus` on `GET /session/:id/status` so reloads and mobile tab switches immediately restore the remaining countdown.
- **Web Shell UI & isolation**: `StreamingStatus` accepts pure `retryStatus` props (keeping `managed-host` bundles strictly daemon-free), ticks the remaining countdown per second in the existing single status row, keeps the compact retry label visible on narrow mobile viewports, and provides full localized strings across all Web Shell locales.

### S3: Active Recovery Controls

- **Immediate retry (`retry-now`)**: `Session.ts` retains the active `retryInfo.skipDelay` handle while a retry sleep is in flight (cleared on resume/end/cancel) and exposes ACP extMethod `_qwencode/skip_retry_delay`, wired through `acp-bridge` to `POST /session/:id/retry-now` and an inline action button in `StreamingStatus`.
- **Hot model switch during backoff**: When `Session.setModel` actually changes the session's model, auth type, or registry base URL while a retry sleep is active on a non-`modelOverride`-pinned turn, `LlmChat` re-resolves the active model/content generator config on the next iteration and `Session` immediately triggers `skipDelay` so the turn retries on the newly selected route without stop/resend friction. Re-selecting the same route leaves the backoff wait untouched.

### S4: Fleet Status Projection

- **Workspace session list**: `session-list.ts` and `session-list-live-fingerprint.ts` project ephemeral live `retryStatus` onto workspace session summaries (live-only, zero disk I/O).
- **Sidebar & Session Overview**: Reuse the existing single status dot slot (amber pulse when `retryStatus` is active, with accessible label and tooltip showing status code and remaining wait). Retrying sessions remain under the existing Running filter (no extra filter chip added) so stalled sessions are visually distinguished without widening the filter bar and can be bulk-migrated with model switching.

## Constraints & Risks

- **Managed-host isolation**: `packages/web-shell` managed-host builds must remain free of daemon runtime imports (`npm run build:managed-host --workspace=@qwen-code/web-shell`).
- **Oversized-file net-line budgets**: Keep additions to `Session.ts`, `llm-chat.ts`, `App.tsx`, `ChatPane.tsx`, and `routes/session.ts` minimal by placing pure helpers in sibling modules.
- **Race safety**: `skipDelay` and hot model switching must be idempotent and safe against concurrent cancellation, stream completion, or `modelOverride`-pinned turns.

## Validation Plan & Acceptance Criteria

- **S1**: Unit tests in `packages/core` verify differentiated outer-round inner `maxAttempts` (`7 + N` for ordinary `503`, `1 + 2` for `503 auth_unavailable`, bounded 4-attempt bursts without `singleAttempt` leakage for `429`/`529`/statusless throttling), narrowed `503 auth_unavailable` and default stream-establishment `429`/`529` outer backoff vs. intact mid-stream SSE and explicit config, inner retry progress + `skipDelay`, and abort cleanup.
- **S2**: Unit tests across `acp-integration`, `acp-bridge`, `serve`, `sdk-typescript`, and `web-shell` verify notification emission/deduped clear, ownership guarding, `/status` snapshot recovery, single-line countdown + non-English locale rendering, and clean `build:managed-host`.
- **S3**: Unit tests verify `POST /session/:id/retry-now` wakes active retry waits (and idempotently returns `200 { skipped: false }` when idle), and mid-backoff `setModel` switches route + wakes sleep while leaving `modelOverride`-pinned turns untouched.
- **S4**: Unit tests verify workspace session list fingerprint/projection for `retryStatus` and sidebar / Session Overview status dot differentiation without adding extra row width.
- **End-to-end integration**: Full build, typecheck, and targeted real-runtime verification on the integrated S1–S4 branch.
