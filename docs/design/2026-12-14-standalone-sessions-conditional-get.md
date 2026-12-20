# Conditional GET for Standalone Session Listings

[English](2026-12-14-standalone-sessions-conditional-get.md) | [简体中文](2026-12-14-standalone-sessions-conditional-get.zh-CN.md)

## Problem Statement

Web Shell polls `GET /standalone/sessions` every 10 seconds to refresh the standalone session list. In a 12.78-hour run of a live v0.30.0 daemon, 862 of 862 `GET /standalone/sessions` polls returned `200 OK` with `0` `304 Not Modified` responses.

Investigation and live end-to-end verification uncovered two separate gaps that together caused a `0%` `304` hit rate for real `fetch()` clients:

1. **Client gap (`packages/sdk-typescript/src/daemon/DaemonClient.ts`)**: `DaemonClient.listStandaloneSessionsPage()` called `standaloneJsonRequest()`, which forwarded directly to `jsonRequest()` without enabling `conditionalGet`. `DaemonClient` never consulted `this.etagCache` for `/standalone/sessions`, never sent `If-None-Match`, and left `StandaloneSessionService.listConditional()` with `ifNoneMatch === undefined` (`armRecord === false`).
2. **Server route gap (`packages/cli/src/serve/routes/standalone-sessions.ts`)**: The route returned `304 Not Modified` directly only when `listConditional()` took its fast-path shortcut (`result === undefined`). On every recomputed path (`result !== undefined`, including the cold-arm request and every 10-second poll on macOS after `UNWATCHED_LIST_MAX_AGE_MS = 2_000` expires), the route relied on Express `req.fresh` inside `res.status(200).json(result)` / `gzipJsonResponses`. Per the WHATWG Fetch specification, browsers and Node 22 undici automatically inject `Cache-Control: no-cache` and `Pragma: no-cache` whenever a caller sets a custom `If-None-Match` header, which makes Express's `fresh` helper return `false`. Unlike `routes/capabilities.ts`, `routes/workspace-git.ts`, `routes/workspace-input-history.ts`, and `routes/session-catalog.ts`, `routes/standalone-sessions.ts` did not check `matchesIfNoneMatch(ifNoneMatch, etag)` on the recomputed path and therefore still replied `200 OK` with the full JSON body even when `If-None-Match` matched `ETag` byte-for-byte.

## Goals and Scope

- Route `GET /standalone/sessions` (`listStandaloneSessionsPage()` and `listStandaloneSessions()`) through `DaemonClient`'s existing `DaemonEtagCache` via `fetchConditionalJson()`.
- Validate every response inside `DaemonEtagCache.handleResponse()` using `parseStandaloneListPage` so malformed payloads never poison the ETag cache.
- Check `matchesIfNoneMatch(ifNoneMatch, etag)` in `packages/cli/src/serve/routes/standalone-sessions.ts` before falling through to `200 OK`, matching the other conditional-GET routes in `packages/cli/src/serve/routes/`.
- Keep all non-ETag standalone routes (`GET /standalone/sessions/:id`, `GET /standalone/session-options`, `GET /standalone/sessions/:id/export`, and all `POST`/`PATCH` mutations) outside conditional GET.
- Do not modify Web Shell callers, server-side persisted session list caching, or unrelated `DaemonClient` routes.

## Proposed Solution

### Client (`packages/sdk-typescript/src/daemon/DaemonClient.ts`)

1. Extend `DaemonClient.standaloneJsonRequest()` with an optional `conditionalGet?: boolean` flag.
2. When `conditionalGet` is `true`, `body === undefined`, and `method` is absent or `'GET'`, call `this.fetchConditionalJson()` with `mode: 'rest'` and `validate: (value) => parse(value, route)`.
3. For all other standalone calls, keep forwarding options to the existing `jsonRequest()` path, whose `conditionalGet` gate requires no body and a `GET` method (so mutations and non-GET calls are not conditionally fetched).
4. Enable `conditionalGet: true` in `listStandaloneSessionsPage()`. `listStandaloneSessions()` delegates to `listStandaloneSessionsPage()` and inherits the same behavior automatically.

### Server route (`packages/cli/src/serve/routes/standalone-sessions.ts`)

1. Capture `const ifNoneMatch = req.header('if-none-match');` once and pass it to `deps.service.listConditional(options, ifNoneMatch)`.
2. After setting `Cache-Control: private, no-cache` and `ETag`, reply `304 Not Modified` (with `Vary: Accept-Encoding` when `acceptsGzip` is true and an empty body) when `result === undefined || matchesIfNoneMatch(ifNoneMatch, etag)`.

## Design Decisions and Rationale

### Schema validation inside `fetchConditionalJson`

`DaemonClient.fetchConditionalJson()` already accepts a `validate` callback and forwards it to `DaemonEtagCache.handleResponse()`. Passing `validate: (value) => parse(value, route)` guarantees two properties:

- If a `200 OK` response carries an `ETag` header but fails `parseStandaloneListPage` (throwing `DaemonStandaloneProtocolError`), `DaemonEtagCache` evicts any prior stale entry for that key and does not cache the malformed body or validator.
- On `304 Not Modified`, `DaemonEtagCache` deep-clones the stored payload with `structuredClone` before passing it to `validate`. Because `parseStandaloneListPage` is pure and idempotent, callers receive a fresh validated clone on every `304`, and downstream mutations cannot corrupt cached entries.

### Explicit `matchesIfNoneMatch` on the server route

Under RFC 9110 §5.2.1.4 and §13.1.2, sending `Cache-Control: no-cache` together with `If-None-Match` asks the origin server to revalidate the cached representation and return `304 Not Modified` when the current validator matches. Express's legacy `fresh` package returns `false` whenever request `Cache-Control` contains `no-cache`, breaking real WHATWG `fetch()` clients on the recomputed path while hiding in `supertest` tests that do not inject `Cache-Control: no-cache`. Checking `matchesIfNoneMatch(ifNoneMatch, etag)` explicitly fixes both browsers and Node `fetch()` and skips unnecessary gzip compression on unchanged polls.

### Unwatched watcher arming guard on the server

When `If-None-Match` matches but the conditional list record is missing or expired (`UNWATCHED_LIST_MAX_AGE_MS = 2_000`), `listConditional()` recomputes the list. Arming a new record requires capturing the reverse archive state's persisted versions. On an unwatched runtime (including macOS where `fs.watch` is disabled), the reverse state typically has no fresh version entry, so an unconditional fallback would run a second full listing for the other archive state on every 10-second poll. `captureReversePersistedListVersions()` now checks the current state's fresh watcher signal (`readFreshPersistedListVersions(...).hasHealthyWatcher`) before falling back to a full reverse listing; when the requested archive scope has no healthy watcher and no fresh reverse version or missing archive state is available, it skips the fallback and arming. The route still compares the recomputed ETag with `If-None-Match` and returns `304`, so the poll costs one active listing instead of two while the healthy-watcher path still primes the reverse scope once. This revises the priming contract in [Standalone Session List Concurrency and Conditional Revalidation](./standalone-sessions-list-perf.md).

### Query, client, and transport isolation

- **Query isolation**: `fetchConditionalJson()` keys `DaemonEtagCache` by `${effectiveMode}:${url}`. Because `listStandaloneSessionsPage()` appends deterministic `URLSearchParams` (`sortBy`, `cursor`, `size`, `archiveState`), every distinct filter, sort, page size, or pagination cursor uses an independent cache key.
- **Mode isolation**: `standaloneJsonRequest()` passes `mode: 'rest'`, so `effectiveMode` is always `'rest'` regardless of whether `DaemonClient` uses a REST or ACP transport.
- **Client isolation**: `etagCache` is an instance field on `DaemonClient`, so separate clients never share validators or payloads. `dispose()` calls `this.etagCache.clear()`, invalidating stored entries and ignoring late in-flight responses via the cache generation counter.

### Write operations and cache invalidation

Client write methods (`createStandaloneSession`, `renameStandaloneSession`, `archiveStandaloneSessions`, `unarchiveStandaloneSessions`, `deleteStandaloneSessions`, `repairStandaloneSessionDirectory`, `loadStandaloneSession`, `resumeStandaloneSession`) do not clear `this.etagCache`:

- `DaemonEtagCache` is a revalidation cache (`Cache-Control: private, no-cache`), not a skip-network TTL cache. Every `listStandaloneSessionsPage()` call still sends `GET /standalone/sessions` to the daemon with `If-None-Match`.
- All server-side standalone write paths (`createUnderExclusive`, `rename`, `archiveMany`, `unarchiveMany`, `deleteUnderExclusive`, `cleanRollbackBeforePersistence`, `reconcileCatalogAfterLifecycleError`) call `invalidateListCaches(runtime)`, and live state transitions update `liveFingerprint`. Any state change immediately yields a new body hash (`W/"sl-..."`) and a `200 OK` response, including mutations triggered by other clients or disk writes.
- Preserving `etagCache` across writes avoids evicting unrelated cached validators (`/capabilities`, `/workspaces/:ws/sessions`, or unaffected standalone views such as `archiveState=archived`) and matches the existing contract of `listWorkspaceSessionsPage()`.

### Error, untagged, and abort degradation

- Non-2xx responses (such as `400`, `401`, `500`, `503`) evict the matching key (guarded by generation and entry identity against concurrent newer writes) and throw `DaemonHttpError`.
- A `200 OK` without an `ETag` header clears the stored validator and returns the parsed payload.
- An unsolicited `304` when no cached entry exists throws `DaemonHttpError` with `status: 304`.
- An aborted request (`AbortSignal`) fails before `handleResponse()` and leaves any previously valid cached validator intact.

### Scope exclusion of other standalone GET routes

- `GET /standalone/sessions/:id` returns `202` (`creating`) or `200` for creation-recovery polling and has no server-side conditional ETag path; caching `202` or unversioned lookup responses is unsafe.
- `GET /standalone/session-options` is not on the 10-second polling path and does not implement conditional ETag handling on the server.
- `GET /standalone/sessions/:id/export` streams transcript downloads rather than JSON pages.

## Constraints and Risks

- `packages/sdk-typescript/src/daemon/DaemonClient.ts` exceeds the 5,000-line hard ceiling in `scripts/ts-file-size-ratchet.mjs`, so net growth must remain at or below `+30` lines (actual change: `+7` net lines, `+11/-4`).
- Extending macOS unwatched server-side freshness beyond `UNWATCHED_LIST_MAX_AGE_MS` (`2_000` ms) is out of scope for this change; even when the server recomputes the list on a 10-second poll, this fix now returns `304 Not Modified` with a zero-byte body and aggregates the poll in `daemon.log`.

## Validation and Results

### Unit tests and mutation checks

- `packages/sdk-typescript/test/unit/DaemonClientStandalone.test.ts` (41 tests passed) plus `DaemonClientStandalone.conditional-get.test.ts` (4 tests passed, sharing helpers from `daemon-standalone-test-helpers.ts`): covers `If-None-Match` / `304` clone isolation for both `listStandaloneSessionsPage()` and `listStandaloneSessions()`, ETag updates on `200`, independent query keys (`archiveState`, `cursor`, `pageSize`, `sortBy`), malformed `200` with `ETag` non-poisoning, `503` / untagged `200` / unsolicited `304` degradation, `AbortSignal`, multi-client isolation, REST mode enforcement on non-REST transport, `dispose()` cleanup + late in-flight suppression, and exclusion of `getStandaloneSession()` and mutations. Shared `jsonRequest()` conditional-GET delegation keeps validation inert for existing callers; mutation arms dropping `conditionalGet` pass-through and `validate` forwarding were killed (`expected undefined to be 'W/"sl-page-1"'` and `promise resolved ... instead of rejecting`).
- `packages/cli/src/serve/routes/standalone-sessions.test.ts` (36 tests passed) and `standalone-session-service.list-perf.test.ts` (42 tests passed): pins `304 Not Modified` on the recomputed path behind `gzipJsonResponses()` when `Cache-Control: no-cache` accompanies a matching `If-None-Match`, and `200 OK` on a stale validator. Removing `matchesIfNoneMatch(ifNoneMatch, etag)` fails the regression test with `expected 200 to be 304`. The new unwatched-runtime regression test blocks reverse-archive priming when no watcher is healthy; removing the watcher guard fails with `expected [ 'archived' ] to have a length of +0 but got 1`.
- Full `packages/sdk-typescript` suite (`85 passed, 2793 tests`), `packages/web-shell` focused standalone tests (`2 passed, 113 tests`), `npm run build`, `npm run typecheck`, `oxlint`, `eslint`, `prettier --check`, and `node scripts/ts-file-size-ratchet.mjs` all pass.

### Live `qwen serve` end-to-end verification (isolated `HOME`)

Tested against a real `dist/cli.js serve` daemon with two live standalone sessions, comparing the unmodified `HEAD` (`a4ebcbd4c3`) `DaemonClient` against the fixed `DaemonClient` + route:

- **Before (baseline `DaemonClient`, 5 steady-state polls)**: `5` × `200 OK`, `0` × `304` (`0%`), `ifNoneMatch: null` on every request, `6,980` response bytes (`1,396` bytes × 5).
- **After (fixed `DaemonClient` + route, 5 steady-state polls + 1 `listStandaloneSessions()`)**: Poll 1 `200 OK` (`1,396` bytes, `ETag: W/"sl-fc53cd26075a411ec41a038c"`), Polls 2–6 all `304 Not Modified` (`0` bytes each; `100%` `304` after prime, `80.0%` bytes saved across 5 polls).
- **Query isolation**: `archiveState=archived` (`W/"sl-a1179f88a4a67a27ff6c7922"`), `size=1` (`W/"sl-58198f97533be1d2d5596672"`), and `size=1&cursor=...` (`W/"sl-834dd6cef71e8bd63804ec58"`) each produced independent ETags and transitioned `200` → `304` (`0` bytes).
- **Mutation invalidation**: `rename`, `archive` (both active and archived views), `unarchive`, `delete`, and `create` each returned `200 OK` with a new `ETag` and updated list on the immediate next poll, followed by `304 Not Modified` (`0` bytes) on the subsequent poll.
- **`daemon.log` aggregation**: On graceful `SIGTERM`, `access-log.ts` flushed `route=GET /standalone/sessions polls=14 status=304 windowMs=709 access polls aggregated`.

## Status

Implemented and verified locally (unit tests, mutation checks, full build/typecheck/lint/ratchet, and live `qwen serve` end-to-end before/after test).
