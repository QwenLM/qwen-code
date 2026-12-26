# Usage Dashboard Failure Analysis & Quota Window Countdown

[English](usage-dashboard-errors-and-quota.md) | [简体中文](usage-dashboard-errors-and-quota.zh-CN.md)

Status: Implemented

## Problem Statement

The Daemon Status **Usage** tab (`GET /usage/dashboard` and Web Shell `UsageDashboardTab`) currently surfaces token spend, cache read rates, model share, skill calls, and activity trends, but omits two operational signals users need when model calls fail or hit provider limits:

1. **Failure visibility**: `logApiError` already classifies failures into structured `ModelFailureReason` categories (such as `rate_limited`, `quota_exceeded`, `authentication_failed`, `timeout`, `network_error`, `context_length_exceeded`, `server_error`), yet historical usage records only keep an uncategorized per-model `errors` integer and the per-request token ledger (`token-usage-YYYY-MM.jsonl`) only records successful responses. Users cannot inspect failure rates, error categories, daily failure trends, or per-model failure rankings over `Today / 7D / 30D`.
2. **Quota and rate-limit reset visibility**: When a provider returns a subscription quota exhaustion (`subscription_quota.reset_at`), quota reset timestamp in an error message, HTTP rate-limit headers (`anthropic-ratelimit-*`, `x-ratelimit-*`), or a `Retry-After` cooldown, that reset time is lost after the turn fails rather than shown as a live countdown in the Usage dashboard.

## Goals & Non-Goals

### Goals

- Persist structured API failure records per runtime root without storing raw error message bodies or altering existing `token-usage-YYYY-MM.jsonl` / `usage_record.jsonl` / Rust scanner contracts.
- Aggregate backward-compatible `errors` metrics inside `buildUsageDashboard` across `today`, `week`, `month`, and single-day `date` queries, reconciling legacy session-record `errors` without double counting.
- Extract and persist genuinely observed quota and rate-limit window signals (`quotaWindows`) with strict provenance and automatic expiry filtering.
- Expose a restrained `Overview | Errors` segmented view switcher in Web Shell `UsageDashboardTab`, plus a live countdown panel for active quota/rate-limit windows that refreshes once per minute and pauses while `document.hidden` is true.

### Non-Goals

- Fabricating utilization percentages, remaining counts, or reset timestamps when upstream providers do not report them.
- Modifying the prebuilt Rust session scanner binary or `usage-summary.v2.json` cache schema.
- Adding background polling against upstream provider account/billing APIs.

## Real Data Sources & Boundaries

### Directly Persisted in This Change

| Signal                            | Source                                                                                                           | Stored Artifact                                   | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Structured model failures         | `logApiError` (`ApiErrorEvent`) when `getUsageStatisticsEnabled()` is enabled                                    | `<runtimeBaseDir>/usage/api-errors-YYYY-MM.jsonl` | Stores `failureReason`, `model`, `authType`, `statusCode`, `errorType`, `durationMs`, `executionId`, `sessionId`, `localDate`. Raw `error_message` is never persisted.                                                                                                                                                                                                                                                                                                                                                       |
| Legacy historical error counts    | Existing `UsageSummaryRecord.models[model].errors`                                                               | `usage_record.jsonl` & transcript replay          | Reconciled per run record against loaded ledger rows: execution IDs first (`requestExecutionIds`), then the record's `[startTime, timestamp]` window when either side lacks ID evidence, consuming each ledger row at most once. Ledger rows keep their true `localDate`; unmatched legacy errors become `unknown` on that run's end day. Request denominators replace legacy record errors with the reconciled failure total.                                                                                               |
| Subscription quota exhaustion     | `subscriptionQuotaFromError(error)` on HTTP 402 (`insufficient_quota`) in `LoggingContentGenerator._logApiError` | `<runtimeBaseDir>/usage/quota-windows.json`       | Persists `tier` (`lite`/`plus`/`pro`), `window` (`weekly`/`subscription`), `utilization: 1`, `status: 'exhausted'`, and `resetAt`.                                                                                                                                                                                                                                                                                                                                                                                           |
| Quota-exhausted error messages    | `isQuotaExhaustedError(error)` / `failureReason === 'quota_exceeded'`                                            | `<runtimeBaseDir>/usage/quota-windows.json`       | Parses explicit reset timestamps (ISO 8601 or `MM-DD HH:MM:SS UTC`) and window descriptors (`1-week`, `5-hour`, `daily`, `monthly`). Skips ambiguous messages lacking both.                                                                                                                                                                                                                                                                                                                                                  |
| Error response rate-limit headers | `error.headers` / `error.response.headers` on failed requests                                                    | `<runtimeBaseDir>/usage/quota-windows.json`       | Parses `anthropic-ratelimit-unified-{5h,7d}-*`, `anthropic-ratelimit-{requests,tokens,input-tokens,output-tokens}-*`, `x-ratelimit-*-{requests,tokens}`, generic `x-ratelimit-*`, and `retry-after` / `retry-after-ms`. Utilization is computed only when valid `limit > 0` and `0 <= remaining <= limit` are both present; `retry-after` records an independent `throttled` cooldown with `resetAt` and omits `utilization`, deduped only when an existing `throttled`/`exhausted` window's `resetAt` covers the full wait. |

### Deferred / Requires Future Upstream Wire Extension

- **Successful (HTTP 200) response headers**: OpenAI, Anthropic, and Gemini SDKs discard HTTP response headers by default in normal streaming/non-streaming paths. `extractQuotaWindowSignalsFromHeaders` is already implemented as a pure helper so future transport hooks can feed 200-response rate-limit headers into `recordQuotaWindowSignals` to surface proactive utilization before a 429/402 occurs.
- **Provider account quota query endpoints**: Out of scope; no extra outbound network calls are made by the dashboard.

## Architecture & Storage Design

### 1. API Error Ledger (`packages/core/src/services/usage-error-ledger.ts`)

- Stored alongside `token-usage-YYYY-MM.jsonl` under `<runtimeBaseDir>/usage/api-errors-YYYY-MM.jsonl` via `jsonl.writeLine` (mutex-protected append).
- `logApiError` invokes `recordApiErrorFromEventBestEffort(config, event, ownerSessionId)` (the session active when the failure is logged, matching the UI metrics bucket and persisted run record even if the request started in another session before a mid-stream switch) under the same `config.getUsageStatisticsEnabled()` guard used by `recordTokenUsageFromApiResponseBestEffort`.
- `loadApiErrorLedgerSince` reads only the month files spanning `[sinceLocalDate, today]`, skips corrupt lines, and deduplicates by `(sessionId, executionId)` (falling back to record `id`).
- `loadApiErrorLedgerAcrossRoots` reads only the trusted runtime roots resolved by `loadUsageDashboardSources` via `Storage.runWithResolvedRuntimeBaseDir`, preserving multi-workspace trust isolation.

### 2. Quota Window Tracker (`packages/core/src/services/quota-window-tracker.ts`)

- Stored in `<runtimeBaseDir>/usage/quota-windows.json` via serialized per-path write chains and `atomicWriteJSON` (`0o600`), capped at 64 entries with 24-hour post-expiry pruning.
- `LoggingContentGenerator._logApiError` invokes `recordQuotaWindowSignalsFromErrorBestEffort` (zero disk I/O unless a genuine signal is extracted).
- Active filtering (`filterActiveQuotaWindows`):
  - Windows with `resetAt` stay active strictly while `Date.parse(resetAt) > nowMs` and `resetAt - observedAt <= 31 days`; reset timestamps more than 31 days in the future are rejected at parse time, and past `resetAt` values are treated as expired (filtered out as inactive).
  - Windows without `resetAt` stay active for up to 24 hours after `observedAt`.
- Ordering: severity descending (`exhausted` > `critical` > `throttled` > `warning` > `normal`), then earliest `resetAt`, then newest `observedAt`.
- Signals with the same window ID are merged before cooldown dedupe, keeping the higher severity, the higher utilization (and its matching remaining/limit when the incoming window wins), and the later explicit `resetAt` instead of dropping an earlier signal's reset time. Explicit `5-hour`/`5h` and `7-day`/`7d` error-message quotas share the model-level `5h`/`7d` IDs with the unified header windows (subscription-level `weekly` stays separate), and duplicate utilization buckets from Anthropic and `x-ratelimit` header families all flow into the same merge. On persistence, a newer same-ID observation keeps its own explicit `resetAt` (so a shorter cooldown wins over an older longer one) and only carries forward a still-future stored `resetAt` when the new signal omits one, while keeping the newer status/utilization/observedAt. If the stored window's reset has already passed, the new observation is used as-is without inheriting utilization, remaining, or limit from the expired period.
- `Retry-After` cooldown extraction is independent of utilization bucket windows: a normal bucket (e.g. 20% with a 5s reset) does not suppress a 429 `Retry-After: 120` cooldown; dedupe only happens when a final merged `throttled`/`exhausted` window (bucket, subscription, or quota-error) has `resetAt >= retryAfterResetAt`.

### 3. Dashboard Aggregation & Route (`usage-dashboard-service.ts`, `usage-dashboard-errors.ts` & `usage-stats.ts`)

- `UsageDashboard` adds two optional backward-compatible fields:
  - `errors?: UsageDashboardErrors` (`totalRequests`, `totalFailed`, `errorRate`, `byReason`, `daily`, `byModel`)
  - `quotaWindows?: UsageQuotaWindow[]` (omitted when no window is active)
- `buildUsageDashboardErrors` lives in its sibling module `usage-dashboard-errors.ts`; `buildUsageDashboard` accepts `errorRecords` and `quotaWindows` on its options bag (`BuildUsageDashboardOptions`) rather than trailing positional parameters.
- `buildUsageDashboard` reconciles ledger error rows per run record (not per session) over all ended runs before applying the requested range:
  - Matching runs exact `requestExecutionIds` attribution for all ledger rows first, then resolves remaining rows by the record's `[startTime, timestamp]` window only when either side lacks execution-ID evidence and each run has unmatched failure capacity (`matched < count`). Time fallback is a capacitated bipartite maximum matching with augmenting paths: single-candidate rows consume capacity in place (they can never be relocated), a row assigns directly while its run still has spare capacity, and each run is visited at most once per search, so a later row that fits only one run can relocate an earlier ambiguous assignment, the result is independent of ledger row order, and a single run with many unresolved failures (including more ledger rows than its failure capacity) stays linear instead of degrading cubically. Ledger rows are attributed against all ended run records, so a single-day query still knows that an out-of-range run owns its ledger row instead of absorbing it into an in-range run; only failures and legacy surplus whose day falls inside the query range are counted.
  - Ledger rows inside the range are counted on their actual `localDate`; out-of-range rows still participate in run matching so a single midnight-spanning run is not double-counted, while earlier runs in the same session are never absorbed by a later run's ledger row.
  - Only an unmatched legacy surplus (`unit.count - unit.matched`) is attributed to `unknown` (visible in `byReason`) on that run's end day.
  - `totalRequests`, daily, and per-model denominators replace the legacy record error count already embedded in request totals with the reconciled failure total, so `errorRate` always stays within `[0, 1]`.
  - `summary.requests` mirrors `errors.totalRequests`; the hourly aggregator adds error-ledger failures to their local hour request and session buckets, and summary/daily session counts include error-ledger sessions, so error-only sessions stay aligned across overview, daily and hourly views. It keeps `partial` true whenever legacy run-summary failures cannot be located to an hour.
  - `summary.requests` returns the same reconciled request total as `errors.totalRequests` so Overview and Errors views never disagree (e.g. ledger-only failures show requests >= failures).
- `GET /usage/dashboard` passes `entry.sources.errorRecords` and `entry.sources.quotaWindows` inside the options bag of `buildUsageDashboard` and re-filters cached `quotaWindows` against `Date.now()` before writing the JSON response so SWR cache hits never serve expired cooldowns.

### 4. SDK & Web Shell UI

- `@qwen-code/sdk/daemon` defines the additive `DaemonUsageErrors`, `DaemonUsageErrorReason`, `DaemonUsageErrorDay`, `DaemonUsageErrorModel`, `DaemonUsageFailureReason`, `DaemonUsageQuotaWindow`, `DaemonUsageQuotaWindowStatus`, and `DaemonUsageQuotaWindowSource` types in `packages/sdk-typescript/src/daemon/usage-types.ts` and re-exports them from `types.ts` and `index.ts`; Web Shell's daemon React SDK re-exports them.
- `UsageDashboardTab` adds a complete WAI-ARIA tabs pattern (`role="tablist"`, `role="tab"` with `id`/`aria-controls`/roving `tabIndex` and Arrow/Home/End keyboard navigation, linked `role="tabpanel"` with `aria-labelledby`) for the `Overview | Errors` switcher alongside the existing `[role="group"]` (`Today / 7D / 30D`) range controls, displaying a subtle count on `Errors` only when `totalFailed > 0`. The switcher is hidden when an older daemon response omits `errors`, so it never misleads users into a false zero-failure view.
- `UsageErrorsView` renders:
  - Active quota windows (`UsageQuotaWindows`), when present.
  - An explicit unavailable notice when `errors` is missing (never a zero-failure message), and the clean empty state only when `totalFailed === 0` is explicitly reported.
  - 3-card KPI row (`Failed requests`, `Failure rate`, `Top reason`), daily failure trend (`SvgLineChart` when `daily.length > 1`), failure-reason distribution bars, and per-model failure table.
- `UsageQuotaWindows` renders nothing when no active windows exist; otherwise displays severity-coded badges (`normal`, `warning`, `critical`, `exhausted`, `throttled`), real progress bars only when `utilization` is defined, and minute-granularity reset countdowns paused on `document.hidden` and reconciled immediately on `visibilitychange`. Client-side active filtering mirrors the server (24-hour TTL for `resetAt`-less observations and a 31-day cap for future resets), and localized countdown unit suffixes come from the locale messages. Windows without `resetAt` also run the minute timer and visibility catch-up so an observation expires at `observedAt + 24h` even while the page stays open; the timer/listener gate only stays on while at least one window is active and tears itself down once all expire. The Errors panel also keeps the host notice and compact loading progress visible when switching away from Overview.
- Chart day keys are parsed and formatted in UTC so DST transitions never shorten multi-day span labels, and quota countdown/remaining text does not force `dir="ltr"` on whole localized sentences.
- All new strings live in `usage-errors-messages.ts` across all 6 Web Shell locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`, `ja`).

## Constraints & Risks

- **Clock skew**: Reset countdowns compare provider `resetAt` timestamps against local wall clock; reset timestamps more than 31 days in the future are rejected (and over-cap stored windows are treated as inactive), while past `resetAt` values are treated as expired and filtered out.
- **SWR staleness**: Error counts follow the existing 60-second `/usage/dashboard` SWR cache (`?refresh=1` forces reload), while expired `quotaWindows` are pruned on every response.
- **Untrusted workspaces**: Multi-root loading reads `api-errors-*.jsonl` and `quota-windows.json` strictly from `uniqueLedgerRoots`, matching token ledger trust boundaries.

## Validation Plan & Acceptance Criteria

- Core unit tests (`usage-error-ledger.test.ts`, `quota-window-tracker.test.ts`, `usage-dashboard-errors-quota.test.ts`): persistence, redaction of raw `error_message`, deduplication, multi-root isolation, header/message/subscription parsing, legacy error reconciliation without double counting, and active-window filtering.
- CLI serve route tests (`usage-stats.errors-quota.test.ts` and existing `usage-stats*.test.ts`): `GET /usage/dashboard` exposes `errors` and prunes expired `quotaWindows` during SWR cache hits.
- Web Shell tests (`UsageDashboardTab.errors-quota.test.tsx` and existing `UsageDashboardTab.test.tsx`): view switching with linked ARIA tab/tabpanel attributes and Arrow/Home/End keyboard navigation, chart/breakdown/table rendering, empty state, utilization vs cooldown-only rendering, 1-minute countdown refresh + `document.hidden` pause + expiry hiding (including reset-less TTL windows while continuously mounted), old-daemon omission of `errors`, and 6-locale + `zh-TW` glyph checks.
- Package builds, typechecks, and lint pass cleanly across `packages/core`, `packages/sdk-typescript`, `packages/serve`, and `packages/web-shell`.
