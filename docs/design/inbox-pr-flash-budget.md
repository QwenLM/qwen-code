# Inbox PR Flash budget

[English](inbox-pr-flash-budget.md) | [简体中文](inbox-pr-flash-budget.zh-CN.md)

## Scope

Serve needs a per-review model and spending boundary. This slice adds an isolated Unix socket listener, not daemon wiring. The caller supplies a private directory, a fresh usage path and a trusted HTTPS endpoint.

## Decisions

- `github-pr-flash.ts`: `listenPrFlash` accepts only the configured model on `POST /v1/chat/completions`, rejects alternate routing and requests streaming usage. Successful responses pass through unchanged. It removes a stale `model.sock` only after a connect probe finds no live listener; a live holder is still rejected. Each admitted request has a bounded lifetime (`requestTimeoutMs`, default `300000` ms); expiry aborts the upstream request and destroys the client response.
- `github-pr-usage.ts`: admit one request at a time. Count JSON usage or the last SSE usage frame, not intermediate totals; empty usage frames and oversized SSE lines do not erase an earlier measured frame. Read nested `prompt_tokens_details.cached_tokens` first and fall back to top-level `cached_tokens`. Create a private `0600` JSONL file exclusively and append counts, limits and elapsed time, never content or credentials.
- Unknown totals or reached limits block the next request with 429 and a reason callback. Concurrent requests get 429 without that callback. A single response can exceed the remaining token allowance.
- A non-2xx upstream response releases the slot, appends a refusal record with null per-request token fields and unchanged cumulative totals, and returns the upstream status without a body. It does not mark usage unknown or block retry; request limits still count the attempt.
- A usage write failure emits a warning with the filesystem error for operators, immediately signals `usage_unknown` once to stop the lease and permanently blocks further requests. Complete the HTTP response only after recording usage; on write failure return an empty 502 if possible, otherwise abort the response without exposing filesystem errors.

## Acceptance

Run `github-pr-flash.test.ts` in Serve with mocked fetch. Verify model locking and structural `stream_options` merging, split and oversized SSE lines in both orders, empty usage frames, top-level cached tokens, JSON totals, upstream refusal, missing or aborted usage, timeout backpressure, both limits, concurrent rejection, stale-socket recovery and live-holder rejection, and private file creation without overwrite plus warning on write failure.
