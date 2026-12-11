# Access-Log 304 Poll Aggregation

[English](2026-12-09-access-log-304-aggregation.md) | [简体中文](2026-12-09-access-log-304-aggregation.zh-CN.md)

- **Status:** Implemented
- **Date:** 2026-12-09
- **Issue:** [QwenLM/qwen-code#19652](https://github.com/QwenLM/qwen-code/issues/19652)
- **Scope:** `qwen serve` access log recording of steady-state conditional polling

## Problem

An idle daemon with several registered workspaces and an open Web Shell client revalidates the same handful of routes continuously: roughly ten `304 Not Modified` responses every 10 seconds, plus status polls on a 5-second cycle. Each one produces an individual access record.

The access-log rate limiter does not collapse this traffic. Its budget is a 60-record burst refilling at 2 records per second, and idle polling stays below that, so every poll is recorded individually. Measured locally: 1 request/second for 30 seconds produced 30 access records, 15 of them `304`, with zero suppression warnings.

[Part 1](2026-12-09-daemon-access-log-stderr-mirror.md) removed the external supervisor capture's growth by keeping routine access records out of stderr on a healthy stable sink. The rotating file is still capped at 10 MiB plus four archives, so this is not unbounded growth — but steady polling consumes the retained window and pushes older, more useful diagnostics out of it faster.

## Decision

A `304` response is counted, not recorded. Counts accumulate per route in a window; when the window elapses, the next `304` flushes one summary record per route and starts a new window.

| Aspect         | Behavior                                                                                                                |
| -------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Trigger        | status exactly `304`; every other status, including other 3xx, is unchanged                                             |
| Window         | 60 s from the first counted `304`, flushed lazily by the next `304` after it elapses                                    |
| Summary record | INFO `access polls aggregated` with `route`, `polls`, `status=304`, `windowMs`, and `routeOriginalBytes` when truncated |
| Cardinality    | at most 32 route keys; a new key evicts the least-polled one into `(other routes)`                                      |
| Budgets        | a `304` spends no operator or reject token and is not counted as suppression                                            |
| stderr         | the summary carries the same access-log opt-in, so it follows the file-only rule                                        |
| Shutdown       | the graceful-shutdown seal flushes the open window, reporting elapsed time since its first counted `304` as `windowMs`  |

`windowMs` starts at the first `304` counted in the window, so idle time between middleware installation and that poll is excluded. It is the elapsed time from that poll through the rollover-triggering `304` or the shutdown seal, not the nominal 60 s or the span between the first and last counted polls. A late flush therefore includes idle time after the last poll. The poll that triggers a flush belongs to the new window, not the flushed one.

No timer is added. The flush is driven by the next `304`, matching how the existing rate-limit summaries are already flushed lazily, and the daemon's shutdown path flushes whatever remains.

The signal the issue asked to preserve is kept: an operator still sees which tracked routes are being polled and how often, while evicted routes contribute only to `(other routes)`. A client that stops polling stops producing summaries.

## Scope boundaries

- Only `304` is aggregated. `301`, `302`, `307`, `308`, errors, and lifecycle records keep their per-request behavior.
- The existing exclusions (`GET /health`, `POST */heartbeat`, successful `GET */events`) and the rate-limit budgets and counters are unchanged. A `304` does not spend a token, but it does release an already-pending `access logs suppressed` summary from either budget, each charging its own token: a client that drains a budget and then settles into conditional polling must not hide the dropped records for the rest of the run. Releasing a reject summary still never spends an operator token.
- No new environment variable, setting, or CLI flag. The window and the route cap are constants.
- The aggregate is a diagnostic record, not an admission control: HTTP results, headers, and caching behavior are untouched.

## Constraints and risks

- A window is flushed lazily by the next `304`, not by a clock. If polling stops, the open window's counts wait for that `304` or for shutdown. At most one window's summary is delayed; a graceful shutdown flushes it, but a hard exit (SIGKILL, OOM, or a forced `process.exit()` after the drain budget) loses the open window's counts, like any record still in flight.
- When all 32 slots are occupied, a new route evicts a least-polled route and its count joins the single overflow line. Already-tracked routes keep incrementing even when overflow exists. The overflow line does not report how many routes were folded, and the map stays bounded against a client walking unbounded paths.
- Route keys use the same 2 KiB truncation as per-request records, so two very long paths sharing a prefix can share a counter. A truncated aggregate key carries `routeOriginalBytes`, matching the per-request record's truncation marker.
- Aggregate counts and the overflow counter are snapshotted and reset before any logger emission. A logger throw therefore cannot replay an earlier window; the triggering poll starts and is counted in the new window.
- Session attribution is not a separate field on the summary, but a session-scoped route carries the session id in its path, so it remains visible.
- A summary spans many requests, so it is emitted in the root context and carries no single request's trace id — the same choice the existing rate-limit summary makes.

## Verification

Unit coverage is in `packages/cli/src/serve/server/access-log.test.ts`: per-route aggregation, first-poll window anchoring, late and half-open windows, trigger-in-new-window semantics, the 32-slot minimum-count eviction and overflow behavior, tracked-route increments under saturation, truncation markers, and seal behavior. Logger-failure coverage throws on both an ordinary route call and the overflow call and proves that neither old counts nor the old window start are replayed. Budget coverage uses full frozen-clock bursts on both the operator and reject sides, including 304-only release of pending summaries. The seam suite `access-log.stderr-mirror.test.ts` adds a real-logger case: twelve polls produce no per-request record on either sink, and the seal writes one aggregate to the file with `polls=12` while stderr stays clean.

Distinguishing mutations cover minimum-count eviction, increment-before-cap ordering, removal of `routeOriginalBytes`, reset-before-emission, reject-summary budget separation, and the first-poll window anchor, in addition to the existing 304 trigger, seal, token, window, and access-log opt-in checks.

## Acceptance criteria

- Steady-state `304` polling produces a bounded number of records per window instead of one per poll.
- Poll counts remain visible for tracked routes; evicted routes remain represented in `(other routes)` without individual route names.
- Non-304 traffic, the rate-limit budgets, and HTTP behavior are unchanged.
- The summary follows the same stderr policy as the routine access record.
