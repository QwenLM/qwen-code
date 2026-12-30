# Inbox PR Flash budget

[English](inbox-pr-flash-budget.md) | [简体中文](inbox-pr-flash-budget.zh-CN.md)

## Scope

Serve needs a per-review model and spending boundary. This slice adds an isolated Unix socket listener, not daemon wiring. The caller supplies a private directory, a fresh usage path and a trusted HTTPS endpoint.

## Decisions

- `github-pr-flash.ts`: `listenPrFlash` accepts only the configured model on `POST /v1/chat/completions`, rejects alternate routing and requests streaming usage. Responses pass through unchanged.
- `github-pr-usage.ts`: admit one request at a time. Count JSON usage or the last SSE usage frame, not intermediate totals. Create a private `0600` JSONL file exclusively and append counts, limits and elapsed time, never content or credentials.
- Unknown totals or reached limits block the next request with 429 and a reason callback. Concurrent requests get 429 without that callback. A single response can exceed the remaining token allowance.
- A usage write failure immediately signals `usage_unknown` once to stop the lease and permanently blocks further requests. Complete the HTTP response only after recording usage; on write failure return an empty 502 if possible, otherwise abort the response without exposing filesystem errors.

## Acceptance

Run `github-pr-flash.test.ts` in Serve with mocked fetch. Verify model locking, split and oversized SSE lines, JSON totals, missing or aborted usage, both limits, concurrent rejection and private file creation without overwrite.
