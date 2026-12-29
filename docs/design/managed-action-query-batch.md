# Managed Web Shell Action query batching

[English](managed-action-query-batch.md) | [简体中文](managed-action-query-batch.zh-CN.md)

## Scope

Fleet needs full pending Actions. Sidebar flags cannot prove emptiness, count Actions or describe children. D2a reduces HTTP round trips only. It changes the Web Shell API, OpenAPI and generated types, not SQL, Legacy, clients or decisions. D2b can group up to 50 eligible sessions into five first-page calls; database work remains per target. Sequential execution bounds concurrency but can increase tail latency.

## Contract

Only use `POST /api/agent/web-shell/v1/actions/query-batch` when `capabilities.actionQueryBatch` and `actions` are true. Older clients keep `/actions/query`; missing support means use that route. Send 1–10 distinct `targets` (each `sessionId`, optional `includeChildren` and `cursor`) and an optional common `limit` of 1–20 (default 20). Each ordered result echoes `sessionId` with either `page` or `error`. Each result is capped at 256 KiB of compact UTF-8 JSON (whole response below 3 MiB); `page_too_large` requires a smaller page or the single route, never truncation.

`ManagedActionController` calls `listWebShell` for each target under the same tenant and actor. Preserve direct v1 children, actual Action session IDs, per-session read checks including lookahead, grants, requested state and expiry timestamps. Keep client expiry filtering. Continue only unfinished pages with their own opaque cursors and original scope. No cross-target snapshot or cache. Refresh from scratch on changes.

Malformed batches fail before reads. Missing and unreadable sessions both yield `session_not_found`; invalid cursors and unsupported aggregation retain their codes. Never forward exception details or treat errors as empty pages. Authentication, cancellation and unexpected infrastructure failures abort the batch. D2b must preserve warnings and not retry authorization failures or cancellation.

## D2b: Fleet reads

The Java Web Shell client posts the generated contract. The provider exposes optional batch reads; the Fleet adapter schedules groups of up to 10 dual-capable targets and individual reads for other Action-enabled sessions under the same concurrency limit. No changes to SQL, Legacy, chat or sidebar. State is local to one provider and refresh.

Validate ordered identities before consuming pages. Keep each target's scope, cursor history and deduplicated Actions separate. Fetch 20 at a time. Only `page_too_large` switches that target to sequential single reads from the current cursor for the rest of this refresh. Publish only completed targets; warn on failures, propagate cancellation and never retry authorization errors. Keep existing expiry, ownership and sorting logic.

Compare old and new HTTP traffic and Chromium UI for 50 single-page sessions (50 → 5 Action calls), pagination, clearing, permissions and cancellation. Measure latency separately: fewer requests need not mean lower latency.

## Acceptance

Compare signed loopback HTTP on isolated H2 against the old route for mixed pages, child ownership and revocation, expired rows, wrong actors and tenants, missing sessions and cursor failures. Check unsigned rejection, bounds, contract drift and generated types. Measure browser requests and latency separately in D2b.
