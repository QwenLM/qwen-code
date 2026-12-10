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

| Aspect         | Behavior                                                                         |
| -------------- | -------------------------------------------------------------------------------- |
| Trigger        | status exactly `304`; every other status, including other 3xx, is unchanged      |
| Window         | 60 s, flushed lazily by the next `304` after it elapses                          |
| Summary record | INFO `access polls aggregated` with `route`, `polls`, `status=304`, `windowMs`   |
| Cardinality    | at most 32 distinct routes per window; further polls fold into `(other routes)`  |
| Budgets        | a `304` spends no operator or reject token and is not counted as suppression     |
| stderr         | the summary carries the same access-log opt-in, so it follows the file-only rule |
| Shutdown       | the seal flushes the open window with its true elapsed span                      |

`windowMs` is the actual elapsed span, not the nominal 60 s, so a late flush reports the period it really covers. The poll that triggers a flush belongs to the new window, not the flushed one.

No timer is added. The flush is driven by the next request, matching how the existing rate-limit summaries are already flushed, and the daemon's shutdown path flushes whatever remains.

The signal the issue asked to preserve is kept: an operator still sees which routes are being polled and how often, and a client that stops polling stops producing summaries.

## Scope boundaries

- Only `304` is aggregated. `301`, `302`, `307`, `308`, errors, and lifecycle records keep their per-request behavior.
- The existing exclusions (`GET /health`, `POST */heartbeat`, successful `GET */events`) and the rate-limit budgets and counters are unchanged. A `304` does not spend a token, but it does release an already-pending `access logs suppressed` summary from either budget, each charging its own token: a client that drains a budget and then settles into conditional polling must not hide the dropped records for the rest of the run. Releasing a reject summary still never spends an operator token.
- No new environment variable, setting, or CLI flag. The window and the route cap are constants.
- The aggregate is a diagnostic record, not an admission control: HTTP results, headers, and caching behavior are untouched.

## Constraints and risks

- A window is flushed by traffic, not by a clock. If polling stops, the open window's counts wait for the next `304` or for shutdown. At most one window's summary is delayed; nothing is lost, because the seal flushes it.
- Beyond 32 distinct routes in one window the overflow line reports a poll count but not how many routes were folded, so the map stays bounded against a client walking unbounded paths.
- Route keys use the same 2 KiB truncation as per-request records, so two very long paths sharing a prefix can share a counter. This matches the existing per-request behavior.
- Session attribution is not a separate field on the summary, but a session-scoped route carries the session id in its path, so it remains visible.
- A summary spans many requests, so it is emitted in the root context and carries no single request's trace id — the same choice the existing rate-limit summary makes.

## Verification

Unit coverage is in `packages/cli/src/serve/server/access-log.test.ts`: per-route aggregation and window rollover, the operator budget staying untouched by a poll flood, a single flush at seal, the route cap and its overflow line, and non-304 redirects still recorded per request. Seven further cases pin the window's invariants: a rollover flushed 90 s late reports `windowMs: 90000`, overflow is reported per window rather than cumulatively, no re-flush happens until the next window elapses, non-304 traffic never flushes the poll window, the summary is emitted in the root context in a 304-only run, pending counts survive an interleaved operator request, and a 304-only tail releases a pending loss summary. The seam suite `access-log.stderr-mirror.test.ts` adds a real-logger case: twelve polls produce no per-request record on either sink, and the seal writes one aggregate to the file with `polls=12` while stderr stays clean.

Each behavior has a distinguishing mutation: disabling the `304` branch reds five cases, removing the route cap reds the overflow case, removing the seal flush reds three, making a `304` spend an operator token reds the budget case, widening the trigger to all 3xx reds three, and dropping the summary's access-log opt-in reds three. Seven more cover the invariants above: removing the pending-summary release, reporting the nominal window instead of the real span, not resetting the overflow counter, not advancing the window start, hoisting the elapsed check onto the shared path, dropping the root context, and clearing pending counts on the shared path each red exactly their case.

## Acceptance criteria

- Steady-state `304` polling produces a bounded number of records per window instead of one per poll.
- Which routes are polled and how often remains visible.
- Non-304 traffic, the rate-limit budgets, and HTTP behavior are unchanged.
- The summary follows the same stderr policy as the routine access record.
