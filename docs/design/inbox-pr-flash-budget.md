# Inbox PR Flash budget

[English](inbox-pr-flash-budget.md) | [简体中文](inbox-pr-flash-budget.zh-CN.md)

## Scope

Serve needs a per-review model and spending boundary. This slice adds an isolated Unix socket listener, not daemon wiring. The caller supplies a private directory, a fresh usage path and a trusted HTTPS endpoint.

## Decisions

- `github-pr-flash.ts`: `listenPrFlash` accepts only `POST /v1/chat/completions` for the configured model and forwards only an explicit top-level allowlist of Chat Completions request keys; unknown or routing keys are rejected with 403. Successful responses pass through unchanged with the upstream content type; metering mode follows that content type, falling back to the client's `stream` flag when absent. Each admitted request has a bounded lifetime (`requestTimeoutMs`, default `300000` ms; invalid values fall back to it), while request bodies have a separate capped deadline and 408/destroy guard; listener headers and request timeouts are explicit.
- Socket publication uses an exclusive startup lock, a private per-start socket target and a relative `model.sock` symlink; startup removes stale sockets only after probing finds no live listener, concurrent starts have one winner, paths above the conservative Unix limit are rejected, and `stop()` removes only its own link and target. `maxConnections` is 256 so concurrency rejection stays with the budget gate.
- `github-pr-usage.ts`: admit one request at a time. Count JSON usage or the last SSE usage frame, not intermediate totals, merging partial frames into an earlier complete frame; empty usage frames and oversized SSE lines do not erase an earlier measured frame, and abort discards only an incomplete pending line. Unreported per-field counts stay null per request and, once reported, later missing fields accumulate as 0; unreported `cached_tokens` stays null and reported values are clamped to `prompt_tokens`. Create a private `0600` JSONL file exclusively and append counts, limits and elapsed time, never content or credentials.
- Unknown totals or reached limits block the next request with 429 and a reason callback. Concurrent requests get 429 without that callback. A single response can exceed the remaining token allowance.
- A non-2xx upstream response or a 2xx response without a body releases the slot, appends a refusal record with null per-request token fields and unchanged cumulative totals, and returns the upstream status (or 502 when body-less) without a body. It does not mark usage unknown or block retry; request limits still count the attempt.
- A usage write failure emits a warning with the filesystem error for operators, immediately signals `usage_unknown` once to stop the lease and permanently blocks further requests. Complete the HTTP response only after recording usage; on write failure return an empty 502 if possible, otherwise abort the response without exposing filesystem errors.

## Acceptance

Run `github-pr-flash.test.ts` and `github-pr-flash.r2.test.ts` in Serve with mocked fetch. Verify allowlisted routing rejection and endpoint/header assertions, model locking and structural `stream_options` merging, split and oversized SSE lines in both orders, empty usage frames, partial-frame merging and cumulative counters, `cached_tokens` clamping/fallback, JSON totals, upstream refusal and body-less refusal, missing or aborted usage, timeout validation/backpressure/body guard, both limits, concurrent sockets, stale-socket recovery and concurrent single-winner startup, path-length rejection, successor-safe stop, and private file creation without overwrite plus warning on write failure.
