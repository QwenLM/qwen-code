# Conditional Batch Catalogs and Sidecar Read Coherency

- Status: Implemented
- Date: 2026-12-11
- [中文版](./catalog-batch-etag-sidecars.zh-CN.md)

## Background

The 0.29.9 production access-log sample attributes 52.9% of HTTP service time to `POST /sessions/catalog` and `GET /workspaces/:workspace/sessions`. Batch refreshes always rebuild every selected page even when none changed, and live-list fingerprints are produced by serializing whole summary objects. These costs make idle Web Shell refreshes needlessly expensive.

The current `main` baseline already contains important parts of the solution: bounded fast ETag records for single-workspace lists, a cached persisted-presence probe, row-level PR/artifact/goal/prompt-ledger read caching, and exact `onSidecarDirty` invalidation. This design extends those mechanisms rather than introducing parallel caches. The newer cached presence probe means the old `size: 1` full-list probe is not reintroduced.

## Goals

1. Let each `POST /sessions/catalog` selector optionally carry the validator from its previous response. Unchanged members return a small `notModified` result instead of rebuilding and serializing their page.
2. Share the single-workspace and batch fast-record implementation without allowing different pagination or group representations to reuse one another.
3. Hash only the public live-summary fields that can affect list membership, ordering, or response content; unknown runtime-only fields cannot invalidate an otherwise unchanged response.
4. Use row-sidecar snapshots only while the owning watcher is healthy. Exact dirty events evict one session; degraded watchers bypass retained reads.
5. Let Recent Sessions reuse a cached page when its member is `notModified`, while older daemons and non-conditional callers keep their existing behavior.

## Non-goals

- Recency storage or `enrichRecencyTimes` changes (slice S1).
- Standalone-session service changes (slice S3).
- Rust/native scanner changes (slices S6–S8).
- A whole-batch HTTP 304. The envelope remains HTTP 200 because members can change or fail independently.
- Changing live fields that are intentionally present in list responses. Volatile fields such as `updatedAt`, active state, or pending interactions still invalidate when they change the response.

## Current-state analysis

`session-list-etag.ts` already records the exact live observation and persisted content/sidecar versions used to build a single-workspace response. Its fast path compares live state, organization stamps, persisted versions, and worktree markers before touching page construction. Batch listing already exposes the two observers required to capture the same live and persisted observations in one read.

`session-list.ts` already caches page-row PR, artifact, goal, prompt-ledger, and worktree loads. `PersistedSessionListCache` removes the exact session entry when `.pr.json`, `.artifacts.json`, `.goal.json`, `.jsonl`, or `.ledger.jsonl` becomes dirty. The remaining coherency issue is that the retained read path can still be used with an unhealthy watcher.

The OpenAPI file previously omitted this capability-gated route. Adding it to that supported integration document also requires adding the matching integration-guide row and contract-test operation mapping; merely adding an unlisted JSON path would fail the repository's documentation contract.

## Design

### 1. Per-member conditional catalog reads

Each selector accepts optional `etag` (maximum 256 characters). A successful full member may return `etag`. A conditionally unchanged member returns:

```json
{
  "workspace": "workspace-a",
  "workspaceId": "workspace-a",
  "cwd": "/canonical/workspace-a",
  "ok": true,
  "status": 304,
  "notModified": true,
  "etag": "W/\"sl-…\""
}
```

This is a member representation, not an HTTP 304. The batch keeps response ordering, trust checks, runtime-generation checks, member error isolation, concurrency limits, abort handling, and the 512 KiB full-member limit.

For a resolved workspace, the route first tries the existing fast record using `usePersisted: true` and `paginateMerged: true`. On a hit it returns immediately without page or group reads. On a miss it captures pre-read state, registers the existing live/catalog observers, builds the identical full member (including groups and canonical `workspaceCwd`), hashes the canonical member — the full member without the echoed `workspace` selector and without its `etag` property — and records the exact observation. If the resulting validator matches the request validator, the member is replaced by `notModified`.

Callers that omit `etag` execute the same read as before, with only validator generation added. Invalid, stale, or unknown validators fall back to a full member. A member error never gains a success validator.

If the final per-row check observes active work and removes `needsContinuation`, the page no longer reflects the earlier live snapshot. Both GET and batch reads discard the version observation for that response: the body still gets a validator, but cannot seed a fast record. Sampling again at insertion would miss work that had already finished.

### 2. Representation isolation and live fingerprinting

Fast-record keys include `paginateMerged` and `includeGroups` in addition to the existing workspace, cursor, filter, archive, and persisted/live dimensions. `includeGroups: true` validates the organization-store stamp even when `view` is not `organized`, because groups-only changes alter the member body.

The live fingerprint uses a sorted, explicit projection of `BridgeSessionSummary` public fields. This removes unlisted runtime bookkeeping from the hash while preserving every field that can currently affect response bytes, membership, activity order, or cursor order. Fingerprinting the same summaries used by the response builder remains mandatory; no approximate live-state TTL is introduced.

### 3. Sidecar snapshot coherency

The existing exact dirty-event deletion remains the primary invalidation mechanism. With a healthy watcher, retained row-sidecar reads may use their existing bounded TTL. With no healthy watcher, that retained read is bypassed rather than reused, including within the same millisecond. Warm metadata may still be refreshed once per resolved list snapshot. This fails closed toward disk reads and does not change transcript or artifact contents.

### 4. Web Shell replay cache

Recent Sessions retains successful member pages and validators across refreshes, keyed by daemon client, workspace identity, cursor, filters, page size, sort, and group inclusion. The next request includes a validator only after a server supplied one. The cache is bounded to the 200 most recently written member pages.

A `notModified` member replays its cached page through the existing pagination, deduplication, and sorting code. If no matching cached page exists, the client discards that validator and retries the member unconditionally; it never treats `notModified` as an empty page. Scope changes clear retained pages. Ordinary polling and live-state wakeups preserve them. Errors and legacy unsupported-route fallbacks retain their current behavior.

The SDK exposes the optional request validator and the new member union. Welcome Suggestions sends no validator and explicitly ignores a `notModified` member rather than treating it as a page.

### 5. API documentation

The batch protocol documents request/response validators and mixed member outcomes. The OpenAPI document, REST integration guide, and contract-test operation map describe the same route and schemas. The envelope is `Cache-Control: no-store`; member `status: 304` is only a compact reuse instruction and is not an HTTP cache response.

## Alternatives considered

- **Whole-batch ETag:** rejected because one changed or failed member would force every workspace to rebuild.
- **A separate batch-only version counter:** rejected because it would duplicate the existing live/persisted/organization/worktree validation rules and risk false 304s.
- **Dropping all volatile live fields from fingerprints:** rejected because many are returned to clients. The safe optimization is excluding non-public fields, not serving stale visible state.
- **Time-only sidecar caching:** rejected for degraded watchers; bypassing retained reads is simpler and safer.
- **A new global Web Shell catalog store:** rejected. Recent Sessions already owns its pagination and reload lifecycle, so a small member-page cache there has fewer consumers and clearer reset rules.

## Acceptance criteria

1. Existing requests without member validators preserve all prior page fields and error behavior; a successful full member may additionally return `etag`.
2. An unchanged conditional member returns `notModified` without invoking page/group construction; changed members return full content with a new validator.
3. Mixed batches preserve unchanged, changed, empty, and failed members independently.
4. Live public-field changes invalidate; non-public field churn does not. `paginateMerged` and `includeGroups` records cannot cross-hit, and groups-only changes invalidate.
5. Warm sidecar reads avoid repeated disk reads; exact dirty events evict one session; unhealthy watchers bypass retained reads.
6. Recent Sessions sends learned validators, replays cached pages, retries missing-cache conditionals, and resets on scope changes.
7. Real loopback A/B runs compare identical 20-workspace corpora at the base and final heads, reporting full and conditional latency/bytes plus single-workspace 304 latency.
8. Build, typecheck, focused Vitest suites, SDK/OpenAPI contracts, formatting, lint, and the file-size ratchet are run. Any inherited baseline failure is reported separately from regressions.

## Implementation checklist

- [x] Batch member ETag protocol and server fast path
- [x] Live fingerprint projection and representation-isolated fast keys
- [x] Watcher-degraded sidecar bypass and focused tests
- [x] SDK and Recent Sessions conditional replay
- [x] Protocol, OpenAPI, and integration-guide contracts
- [x] Real A/B benchmark and bilingual final verification results

## Validation results (2026-12-11)

The final loopback A/B used 20 workspaces with 50 persisted sessions each, real PR/artifact/goal/prompt-ledger sidecars, three daemon rounds with alternating arm order, and isolated runtime directories. The base was a clean build of `d891a1c91653f89ce7da67c9e3048bbf37442958`; the final bundle used the same production diff as this change. A structural gate required zero member ETags from base and 20 from final before timing. Each arm produced 9 full-batch, 15 warm-refresh, and 15 single-workspace samples.

| Measurement (median; P95) |                 Base |                Final |             Change |
| ------------------------- | -------------------: | -------------------: | -----------------: |
| Full 20-workspace batch   | 175.03 ms; 305.37 ms | 230.47 ms; 305.91 ms |       31.7% slower |
| Warm refresh batch        | 181.49 ms; 278.67 ms |  52.57 ms; 137.85 ms |       71.0% faster |
| Single-workspace 304      |    5.45 ms; 28.47 ms |     5.22 ms; 7.52 ms | 4.2% faster median |

Warm-refresh bytes fell from 628,616 to 4,776 (99.2% less), with 300/300 unchanged members reused. At a hypothetical 10-second idle cadence, this corresponds to 226.30 MB to 1.72 MB and 65.34 s to 18.92 s of median service time per hour. These are loopback measurements, not remote-network guarantees; absolute timings vary with corpus and machine load. Full responses grew by 860 bytes (20 member validators) and paid the recording cost shown above. A real PR-sidecar mutation returned one full changed member while the other 19 remained `notModified`.

Build and full-repository typecheck passed. Focused suites passed 200 CLI/OpenAPI tests, 651 SDK tests, and 50 Web Shell tests. ESLint and Prettier passed for every changed file. The file-size ratchet reported only the pre-existing `acpAgent.ts` one-line overflow (two repository assertions fail on that same baseline issue); no changed file added a ratchet violation.

## Follow-up validation (2026-12-11, main `e7da6a4c0fb`)

The first CI run found that the new SDK serialization case grew an already oversized test file by 39 lines, beyond the 30-line net-growth buffer. The case moved to a 56-line `DaemonClient.catalog.test.ts` sibling without changing test counts. The guard's own evaluator then reported zero blocking findings and two non-blocking advisories for larger existing suites.

CI also reproduced the inherited production ratchet overflow because it checks the PR head rather than the latest merge ref. Merging `origin/main` at `e7da6a4c0fb3ffdd9ea97057e3f1ebafe3850c3d` brought in the upstream reduction. The production files in this design had an empty diff across that merge, so the A/B above still describes the same production delta. After the merge, build and full-repository typecheck passed again, all 200/651/50 focused tests passed again, and the production ratchet passed 9/9.

## Adversarial audit and real-daemon hardening (2026-12-11, main `95cc58ece57`)

Open-ended and adversarial audit rounds identified and fixed six edge cases:

1. Guarded `session-catalog.ts` with immediate `isCurrent()` checks after both session-list and group reads so drained/replaced generations never record partial (group-less) fast ETag entries.
2. Hashed the selector-independent canonical member (excluding echoed request `workspace`) so addressing the same workspace by id or canonical cwd shares one validator and one fast-cache slot without thrashing, while keeping the 512 KiB wire-size check exact over `{ workspace, ...canonical, etag }`.
3. Reused `checkFastSessionListNotModified`'s `orgStamp` on misses and ignored wildcard `"*"` in selector `etag` so `"*"` never emits a synthetic 304.
4. Derived `LIST_SUMMARY_FIELDS` from an exhaustive `Record<keyof BridgeSessionSummary, true>` so any future public field forces a compile-time decision.
5. Tightened Web Shell `notModified` checks to `member.notModified === true`, cleared cached validators and retried all chunks once unconditionally on HTTP 400 from older strict-schema daemons, deleted cached keys on 413 fallback, and moved cache clearing on `batchCatalogEnabled=false` into an effect.
6. Moved real-filesystem batch ETag tests into a dedicated `session-list-etag.catalog.test.ts` with a pure groups-only invalidation witness (verified with mutation kills for `includeGroups` orgStamp, wildcard rejection, and degraded-watcher read-through).

After merging `origin/main` (`95cc58ece57`), an isolated real bundled daemon (20 workspaces × 50 sessions + real PR/artifact/goal/prompt-ledger sidecars, `includeGroups: true`) passed all 8 end-to-end checks: warm 20-workspace 304 median 40.66 ms (613,136 B → 5,176 B), single-workspace 304 median 3.67 ms, cross-selector id/cwd 304 reuse, wildcard `"*"` rejection, pure `POST /workspaces/:ws/session-groups` groups-only single-workspace invalidation, individual PR/artifact/goal/prompt-ledger single-workspace invalidations (19/19 siblings kept 304 each time), representation isolation, and mixed 304/200/404 batch isolation.

## Round-3 bot verification closure and degraded-watcher measurement (2026-12-11, main `427c2224cfb`)

Sandboxed verification round 2 and triage stages 1–3 raised the following actionable items; all are closed on the current head:

- **F1 (undeclared bridge properties reaching the wire without fingerprint coverage):** `projectListSummary` is now exported and applied to every catalog member session (`{ ...projectListSummary(session), workspaceCwd: runtime.workspaceCwd }`). Undeclared own properties never reach the catalog wire, so wire bytes and the fast fingerprint cover exactly the same declared field set. A real-filesystem test injects `runtimeRevision` / `internalBookkeeping` on the live bridge summary and asserts they are absent from the response, that changing only `runtimeRevision` still yields 304, and that changing `displayName` rebuilds.
- **F2 (vacuous GET isolation & missing canonical-hash / displayName assertions):** Batch runtimes in `session-list-etag.catalog.test.ts` now carry `env: { effectiveEnv: process.env }` so `worktreeRoot` matches the `createServeApp` GET runtime. Added full-rebuild ETag equality between id and cwd selectors, a `displayName` fingerprint invalidation test, and a pure `includeGroups: false` isolation assertion on the same multi-workspace registry.
- **Unsolicited `notModified` protocol violation:** When a daemon returns `notModified` for a selector that never sent an `etag`, Web Shell now falls back to single-workspace GET (`fallbackStates`) instead of failing/hiding the workspace.
- **Live fingerprint getter limits:** The fingerprint projects declared public fields. Mutable bridge getters (`isBridgeSessionRetirementFenced`, and sources feeding `activeWorkState` / `pendingPromptCount`) can change without a public-field change. On a healthy watcher a fast record has no age expiry at all: it is invalidated by live-state changes plus the dirty-sidecar, organization-store, and worktree checks. The only age bound in this layer is `UNWATCHED_ETAG_MAX_AGE_MS = 2_000 ms`, applied solely when the watcher is unhealthy (`WATCHED_PERSISTED_SIDECAR_TTL_MS = 15_000 ms` bounds persisted sidecar projection reuse, not getter values). This is the same window the existing single-workspace fast path already has, not a new unbounded staleness class.
- **Multi-client / cross-origin fast-record slot:** `buildFastEtagCacheKey` is workspace-scoped, not Origin/Host-scoped. Two clients polling the same workspace share one LRU slot; worst case is mutual eviction → full read (correctness unaffected). The advertised idle-refresh win holds for the common single-client-per-workspace case.
- **`includeGroups` surface:** Web Shell `RecentSessions` calls the catalog without groups; the `includeGroups` cache-key dimension is exercised by raw REST callers and pinned by the contract and real-filesystem suites.
- **OpenAPI stability promise:** `x-qwen-stability: stable` explicitly covers the additive `etag` / `notModified` validator contract. Older daemons never receive speculative validators (client only sends learned ETags; HTTP 400 clears cache and retries unconditionally).
- **Degraded-watcher read-through cost:** Measured on Linux with `fs.watch` forced to fail (non-darwin fallback path), 5 workspaces × 50 rows, `includeGroups: true`, unconditional full batch: healthy median **39.02 ms**, degraded median **70.95 ms** (+31.93 ms / +81.8%). The two wins split cleanly on degraded or watcherless hosts (such as macOS):
  - **Latency / page-construction saving:** bounded by `UNWATCHED_ETAG_MAX_AGE_MS = 2_000 ms` (a pre-existing constant and control flow). Inside that 2 s window the fast path skips rebuilding and sidecar reads; at slower polling cadences the fast check expires and the route pays the full rebuild above.
  - **Transfer / byte saving:** holds at **any** cadence. After a slow degraded poll rebuilds the member, the miss-path comparison (`session-catalog.ts:463-467`, which has no watcher-health guard and does not depend on the 2 s fast path) still matches the client validator and returns the compact `{ status: 304, notModified: true, etag }` member instead of a full page.
    The trade-off on the rebuild path is correctness: when the watcher is degraded, retained row-sidecar reads are bypassed rather than serving stale projections.

## Round-4 review closure (2026-12-12, main `a9a529b4a5c`)

Round 4 posted one Critical and eleven Suggestions; the round-3/4 verification reports left `F2-residual` (two cache-key bits unpinned by the author suite) and the degraded-host 2 s caveat open. All are closed on this head.

- **R1-1 (Critical, documented header never sent):** `POST /sessions/catalog` now sets `Cache-Control: no-store` at handler entry, covering the success envelope and all three handler `400` exits (schema, semantic/source, and `too_many_workspaces`); Round 5 also added the header on the route's JSON body-parser `400`/`413` path in `error-handlers.ts`. `gzip-response.ts` is unaffected: it mirrors an ETag only for `GET` and only when the response has no `no-store`.
- **R1-7 + F2-residual R2/R3 (fast-hit oracles were vacuous):** counting `listSessions` / `listGroups` is **not** a decisive fast-hit test — a rebuild also skips both when the persisted snapshot and `page.groups` are warm, and a rebuild whose recomputed tag re-matches the client validator returns the same `notModified` member. The suite now counts page-builder invocations through a delegating `vi.mock` of `session-list.js`, and a bounded warm-settle loop accepts a settling request only when it returns `notModified` **and** the page builder did not run. Two new cells pin the key bits: an organized-view `includeGroups` toggle (both values read the same org-store stamp, so only the key bit separates them) and a batch-record-then-single-GET cell with `includeGroups: false` on both sides (so only `paginateMerged` separates them).
- **R1-8 (unreachable retry cap):** the `conditionalRetries` guard could never fire — the entry is deleted before the check, and only a full member repopulates the cache, which clears the retry mark first. Removed the set and the dead branch; the `!cached` GET fallback already bounds the loop. Behaviour is unchanged.
- **R1-10 (OpenAPI narrower than the payload):** added `SessionCatalogListSummary` declaring all 36 emitted list fields and pointed `SessionCatalogPage.sessions` at it; `SessionSummary` stays untouched for `/session/{id}/status`. A new sibling contract test derives the expected field set from an exhaustive `Record<keyof BridgeSessionSummary, true>` passed through the real `projectListSummary`, so schema drift and producer drift both fail, and asserts every request `sortBy` enum value is declared.
- **R1-2:** the mocked `notModified` member now carries `sessions: []`, so the `notModified` clause is the reason the guard rejects it rather than the missing-`sessions` sibling.
- **R1-3:** the removed `PERSISTED_SIDECAR_TTL_MS` contract was still documented in both language versions of the rust-scanner design and in two test comments; all four now describe the healthy-watcher-only 15 s retention with degraded read-through.
- **R1-4:** all eight operation counts in both `daemon-rest-api-reference` design files moved 25 → 26.
- **R1-5 / R1-12:** the protocol and both design versions now state the hash input precisely — the canonical member, i.e. the full member without the echoed `workspace` selector and without `etag`.
- **R1-6:** the worked example's `notModified` member now echoes the validator the request sent, which is the only shape the daemon can emit.
- **R1-9 / F3:** the getter-blind-spot bullet no longer claims a 15 s bound. On a healthy watcher a fast record has no age expiry; the only age bound is `UNWATCHED_ETAG_MAX_AGE_MS = 2_000 ms` on an unhealthy watcher. The degraded-host bullet splits the latency win (bounded by 2 s) from the transfer win (holds at any cadence via the miss-path comparison).
- **R1-11:** added the 257-character `etag` row to the malformed-envelope table, asserting `400` with no list/groups reads.

Verification on this head: full build and repository typecheck pass; CLI focused suites 210/210, SDK 2710/2710, Web Shell 54/54; ESLint on all 20 changed TypeScript files (confirmed non-vacuous) and Prettier on every changed file; the test-size evaluator reports 0 blocking findings and 1 pre-existing advisory; the production ratchet passes over 4,165 files. Eight mutations were each killed by the intended assertion and restored byte-identically: live projection, `includeGroups` key bit, `paginateMerged` key bit, `no-store` header, `etag` length bound, `notModified` clause, OpenAPI `recencyAt` removal, and the exhaustive-Record compile-time fence. A positive control disabling the fast path turns all five real-filesystem cells red. The bundled daemon passed 9/9 real adversarial scenarios (20 workspaces × 50 sessions with real PR/artifact/goal/ledger sidecars), including the new `Cache-Control` contract on full, `notModified`, schema-`400`, semantic-`400`, and over-long-`etag` responses, with the single-workspace GET still `private, no-cache`; warm batch median 32.64 ms, 613,136 B → 5,176 B, single-workspace 304 median 2.63 ms.

CI attribution: the two red lanes on this head (`Linux unit tests (shard 2/2)` and its `Test (ubuntu-latest, Node 22.x)` aggregate) are inherited from main. A pure-main push run (`2252cd31147`) fails the same four `packages/acp-bridge` cases with the identical assertion (`promise resolved "undefined" instead of rejecting`); this PR touches no `acp-bridge` file. The previously inherited TS size-ratchet red is resolved by upstream `#20036`, which arrived in this merge.

## Round-5 review and verification closure (2026-12-12, main `f197feea1c4`)

Merged latest `origin/main` (`f197feea1c4`, bringing in `#20065` which fixed the inherited `packages/acp-bridge` shard 2/2 failure; `Linux unit tests (shard 2/2)` and `Test (ubuntu-latest, Node 22.x)` are now green). Closed all five follow-up threads from review `6308278083`, the one deferred OpenAPI 400 description note, and all five findings from verification report `7640970910`, plus two additional edge cases uncovered by local adversarial audit:

- **R1-10 (fix-induced, PR binding OpenAPI & SDK drift):** added `SessionPrCommentActivity` (3 fields) and `SessionPrActivity` (17 fields) to `docs/developers/daemon-rest-api.openapi.json` and widened `SessionPr` additively with optional `source`, `role`, and `activity` while keeping `additionalProperties: false` (surgical 134 insertions / 1 deletion). Exported `DaemonSessionPrRole` and added optional `role?: DaemonSessionPrRole` to `DaemonSessionPrInfo` in `packages/sdk-typescript`, pinned by `daemon-public-surface.test.ts` (`npm run typecheck:public-surface`) and `DaemonClient.catalog.test.ts`. Extended `rest-integration-docs-contract.catalog.test.ts` to derive the expected PR, activity, and comment field sets from `toSessionPrInfo` and exhaustive `Record` checks over Core's producer types.
- **R2-2 (body-parser `Cache-Control: no-store` gap & handler exit count):** `installJsonBodyParser` (`packages/cli/src/serve/server/error-handlers.ts`) now sets `Cache-Control: no-store` on error responses for `POST /sessions/catalog` (covering malformed JSON `400` and >10 MiB `413`) without altering sibling routes such as `GET /workspaces/:ws/sessions` (`private, no-cache`) or other POST endpoints. Narrowed the protocol wording to responses emitted by the route or its JSON body parser, corrected the Round-4 handler `400` count from two to three (schema, semantic/source, `too_many_workspaces`), and added real `createServeApp` tests for malformed JSON `400`, >10 MiB `413`, and the `GET` negative control.
- **R1-9 (fix-induced, degraded-watcher two-win split):** updated both design languages to separate the two wins explicitly on degraded or watcherless hosts — latency/page-construction saving is bounded by `UNWATCHED_ETAG_MAX_AGE_MS = 2_000 ms`, while the 99.2% byte-transfer saving holds at any cadence because the miss-path comparison (`session-catalog.ts:463-467`) still returns a compact `notModified` member after rebuilding.
- **R2-1 (sidecar freshness bound):** narrowed both language versions of `docs/design/2026-12-03-rust-session-scanner` line 108 to the enforced `WATCHED_PERSISTED_SIDECAR_TTL_MS = 15_000 ms` bound against silently dropped or coalesced watcher events while keeping degraded-watcher immediate read-through.
- **R2-3 (sort-key route/doc drift guard):** exported `SESSION_CATALOG_SORT_KEYS` from `session-catalog.ts`, built `catalogRequestSchema.options.sortBy` from it, and updated `rest-integration-docs-contract.catalog.test.ts` to compare the route's exported keys against the OpenAPI enum bidirectionally while keeping the four-key sidebar replay existence loop.
- **Deferred OpenAPI `400` note (`openapi.json:217`):** clarified that top-level `400` covers malformed JSON, envelope/selector syntax (including over-long cursor/validator strings), shared options, and workspace count limits, while lookup, trust, runtime availability, and cursor-decoding failures return isolated member errors inside the `200` envelope and non-matching validators fall back to full members.
- **Local adversarial audit hardening:** in `RecentSessions.tsx`, retained a per-request `sentEntries` map of the cached entries attached to an outgoing chunk so concurrent LRU eviction cannot misclassify a valid `notModified` response as an unsolicited protocol violation; in `RecentSessions.test.tsx`, replaced a duplicated unsolicited-`notModified` test with a dedicated rotated-validator witness verifying stale-entry deletion and immediate unconditional retry within the same refresh pass.

Verification on this head: full `npm run build`, `npm run bundle`, whole-repository `npm run typecheck`, and SDK `npm run typecheck:public-surface` pass; CLI focused suites (8 files including `error-handlers.test.ts`) 215/215, SDK full unit suite (77 files) 2711/2711, Web Shell 54/54; ESLint on all 22 changed TS/TSX files reports 0 errors / 0 warnings / 0 ignored; Prettier check passes on every changed file; test-size evaluator reports 0 blocking findings (1 pre-existing advisory); production ratchet passes over 4,165 files. Six new mutations were each KILLED by their named assertion and restored byte-identically (body-parser `no-store`, route-only `sortBy` drift, OpenAPI `SessionPr.role` removal, OpenAPI `SessionPrActivity.approvedByTotal` removal, SDK `DaemonSessionPrInfo.role` removal via `typecheck:public-surface`, and Web Shell rotated-validator mismatch). Real bundled daemon (`dist/cli.js serve`, 20 workspaces × 50 sessions) passed **10/10** adversarial end-to-end scenarios — warm batch 304 median 48.24 ms (613,136 B → 5,176 B), single-workspace 304 median 7.83 ms, full `Cache-Control` contract including malformed JSON `400` and >10 MiB `413` via body parser, and live `.pr.json` (`source`/`role`/`activity`/`issues`) end-to-end validation of the real HTTP response envelopes against `docs/developers/daemon-rest-api.openapi.json` via Ajv. The compressed-trailing-body behavior of `installJsonBodyParser` was additionally verified via a direct probe (`COMPRESSED_AND_NO_STORE_SCOPING_PASS`); the standalone `compressed-body-security.test.ts` file hit its 10 s child `tsx` startup timeout locally under load average 34.27 (cold import measured 11.55 s, exit 0).
