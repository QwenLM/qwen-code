# Standalone Session List Concurrency and Conditional Revalidation

[English](./standalone-sessions-list-perf.md) | [简体中文](./standalone-sessions-list-perf.zh-CN.md)

## Status

Implemented for the S3 daemon performance slice. This document describes the bounded, fail-closed design; measured results and verification are reported in the pull request.

## Problem and current state

`GET /standalone/sessions` first obtains a persisted/live page. It then validates each candidate sequentially. Every validation repeats deletion-journal checks, case-folded discovery, active/archive location reads, and creation-metadata reads. This makes the final standalone safety filter, rather than response serialization, a dominant cost. The serial validation loop and the response-body ETag behavior already existed in v0.29.8; this PR optimizes that pre-existing cost profile and adds a pre-list conditional shortcut rather than fixing a newly introduced serial loop.

The route historically relied on a response-body ETag. A matching `If-None-Match` could save response bytes, but the server still ran the complete validation pipeline before discovering that its body was unchanged.

The leading candidate for the observed v0.29.8 → v0.29.9 P50 regression is the per-session recency enrichment added by #19539 (`enrichRecencyTimes` / `getSessionRecencyAt`), which can fall back to a transcript scan plus a sidecar write when the sidecar is absent. This PR does not touch that path; profiling or bounding it is an explicit follow-up candidate.

The existing workspace-list ETag machinery cannot be applied blindly. Standalone listing additionally filters deletion-journal records, foreign or child records, case conflicts, and active/archive mismatches. A correct fast path must cover all of those inputs, including the archive scope opposite the requested page.

The isolated global `qwen` 0.29.9 baseline uses 100 short, valid standalone transcripts on an independent loopback daemon:

| Baseline (two independent runs) |    Cold 200 | Warm 200 mean of 5 | 304 after a full list |
| ------------------------------- | ----------: | -----------------: | --------------------: |
| Run 1                           | 1785.017 ms |        1248.902 ms |           1175.125 ms |
| Run 2                           | 1918.558 ms |        1159.777 ms |            603.418 ms |

Each response contains all 100 sessions and 39,914 uncompressed bytes. The baseline establishes a real performance gap, not a promised result for every filesystem or transcript size.

## Goals

1. Validate one page with bounded concurrency while preserving its exact output order, per-session lifecycle lock, abort behavior, and `SessionArchivingError` handling.
2. Reuse verified durable standalone metadata only while the transcript and its containing directories have the same file fingerprint and no deletion record applies.
3. Answer a proven, unchanged conditional request before the full standalone list pipeline and retain `Cache-Control: private, no-cache` on both 200 and 304 responses.
4. Fail back to the existing complete validation whenever cache state or an input cannot be proven stable.

## Proposed changes

### Ordered bounded validation

`StandaloneSessionService.list()` uses the existing `runWithConcurrency` helper with a fixed concurrency of eight. Each candidate has its own indexed result slot and still executes under `lifecycle.runSharedMany([sessionId], ...)`. The service combines those indexed results after all started work finishes, so completion timing cannot reorder or drop the wrong rows. Existing abort checks surround the work and passed `AbortSignal` is forwarded to the helper.

### Durable metadata cache

Each runtime owns a separate, insertion-ordered LRU of at most 512 verified single-session validations. Only a readable top-level standalone record can be cached; missing, foreign, conflict, child, parent-lineage-dependent, deletion-journal-covered, and otherwise unverifiable entries are not cached.

A per-file fingerprint is read before and after the creation-metadata read. It includes `lstat` identity, regular-file/link constraints, size, `mtimeNs`, and `ctimeNs` at the candidate transcript path. Separately, each list or conditional revalidation builds one case-folded directory index per present chats directory — directory `dev`/`ino` identity plus the case-folded candidate filenames — and reuses that index across the page while still running fresh per-file `lstat` under each session's shared lock. A conditional fast check re-reads the directory index instead of trusting the build-time copy, so the directory component is not a before/after per-file snapshot. Omitting directory `mtimeNs`/`ctimeNs` from per-session durable keys keeps unaffected sessions cached when an unrelated transcript or sidecar updates the directory. Conditional 304 records additionally carry a fingerprint of the complete case-folded directory listing for both archive scopes, so external file creation, rename, or deletion invalidates the memo even when persisted directory timestamps or content/sidecar versions have not yet drifted. The directory containing the durable transcript must exist, but the opposite directory may be absent; that absence is represented by a stable sentinel rather than creating it. Reuse requires an identical after-read snapshot and exact expected filename placement. This covers append, rename, active/archive moves, deletion, replacement, and case-twin directory changes without weakening storage ownership rules or relying solely on filesystem clock granularity. Entries must have stable snapshots during the read, and only one normal transcript location is accepted.

Successful standalone mutations clear the runtime's memoized response records so the next request does not reuse a pre-mutation decision. Physical snapshots still provide the fail-closed check for external writes and paths where mutation cleanup is pending. The per-session deletion-journal test remains ahead of cache reuse.

### Pre-list conditional validation

The service exposes a conditional-list operation used only by the standalone route. It normally delegates to the same complete listing as `list()`, computes a weak ETag over the exact response body, and records the inputs that produced it. A later request first checks a matching record before invoking the full listing.

Each query key includes the runtime identity, resolved runtime base directory, worktree root, trust-dependent sidecar policy, global persisted-cache clear epoch, and normalized list query options. There are at most 32 response memo records per runtime. Abort signals and conditional headers are inputs to one request, not cache keys.

A record is eligible only when the request carried an `If-None-Match` validator, the full listing captured its live summaries and selected persisted snapshot, the final page has no merge failure, truncation, or suppressed case conflicts, no raw page row was dropped by the standalone filter without a durable validation (invalid-id/worktree/branch/child/source rows therefore refuse to arm), retirement-fence state did not drift during the build, the complete deletion-journal ID set is bounded and unchanged across the build, and every durable candidate matched the requested archive state and produced an accepted fingerprint. If an existing reverse archive scope has no fresh version yet (absent, in-flight, dirty, or past the persisted TTL without a healthy watcher), memo construction primes it through the existing read-only list API with sidecar writing disabled only when the requested archive scope reports a healthy watcher (`readFreshPersistedListVersions(...).hasHealthyWatcher === true`); when the requested archive scope has no healthy watcher and the reverse directory exists without a fresh version, priming and arming are skipped and the route falls back to comparing the recomputed ETag via `matchesIfNoneMatch()` (see [Conditional GET for Standalone Session Listings](./2026-12-14-standalone-sessions-conditional-get.md)). That priming can repeat on a later conditional miss whenever the reverse snapshot is not fresh; it is not part of a later fast 304. Each fast check verifies:

1. The canonicalized visible live summaries (hidden `agent`/`agent-host` rows filtered with `isHiddenCatalogSource`, matching the workspace fast path) and bridge retirement-fence state (`isBridgeSessionRetirementFenced`) for every raw page session id are unchanged. Archived pages use an explicit `no-live` sentinel for live summaries while still checking retirement-fence state; active pages still require the actual live observation.
2. Each present archive scope's persisted-list snapshot is fresh and has the recorded content/sidecar versions. If the opposite directory was absent, `missingArchiveState` replaces version inference and its absence must be observed again; creation, replacement, or another error forces a miss. This negative case never invents a version or requires an otherwise absent directory to exist.
3. The complete case-folded directory listing fingerprint for both archive scopes is unchanged. This catches external transcript creation, rename, or deletion even when directory timestamps and persisted versions have not drifted.
4. With no healthy watcher on the materialized persisted scopes, the record is less than two seconds old, matching the existing workspace-list policy.
5. The complete journal ID set is unchanged. More than 100 records disables response memoization rather than accepting a truncated set. A journal listing that cannot be read is treated the same way: no record arms and a fast check misses, so a validator-carrying request degrades to the same complete list an unconditional request would serve instead of failing, and a rate-limited daemon warning records the degradation.
6. Every recorded durable candidate still has its accepted file/directory fingerprint under its per-session shared lifecycle lock. The journal set is checked again afterwards.

Any missing observation, stale version, changed live summary or journal, bad/missing file stamp, or uncertain state is a miss, not a cached body replay. A miss performs the complete list and computes its current ETag.

`computeSessionListBodyEtag()` supplies the same weak-body digest format as the workspace list. `matchesIfNoneMatch()` provides the existing weak-tag comparison. Response codes and ETag semantics become deterministic; normal 200 responses still go through the existing Express/gzip response middleware. The early 304 ends the response itself, so for gzip-accepting clients it explicitly sets `Vary: Accept-Encoding` to match the header the middleware would have added to the corresponding 200.

## Files and boundaries

- `packages/cli/src/serve/conversations/standalone-session-service.ts`: ordered concurrency, bounded runtime-local durable and response records, conditional-list validation, and mutation invalidation.
- `packages/cli/src/serve/routes/standalone-sessions.ts`: forward the conditional header, set explicit weak ETags, and return early 304 responses without changing query or error contracts.
- Collocated tests for ordering, bounded concurrency, abort/error handling, cache expiration and ETag behavior.
- These English and Chinese design documents.

The change does not alter core session storage, `session-recency.ts`, `session-catalog.ts`, persisted-list internals, live-session summary production, pagination, deletion-journal format, or the workspace-list fast ETag implementation. It reuses their existing read-only observation/API surfaces.

## Correctness and operational constraints

- The cache is process-local and runtime-scoped; it is never a replacement for durable journal or transcript persistence.
- A cache miss may cost more than a hit but never returns a previously cached body. URL, runtime, trust, archive, and query changes are isolated by key.
- An existing complete response remains authoritative for the duration of an HTTP request; no lock can freeze a third-party filesystem indefinitely. Snapshot stability and shared locks preserve the existing request-level consistency model while preventing reuse after a detected change.
- Non-regular files, conflicting case entries outside the observed safe shape, unavailable freshness data, and oversized journals disable memoization.
- Absolute speedup depends on transcript count and disk overhead. Only a valid fast-path 304 with a zero-byte body is a deterministic transport savings.

## Validation plan

1. Unit tests prove output ordering with reverse-completing tasks, a peak concurrency of eight, exceptions propagated unchanged, only archiving errors skipped, and abort behavior unchanged.
2. Real-file fixtures prove cache reuse, append/mtime invalidation, active/archive moves, rename, deletion, journal add/remove, foreign and child state exclusion, and bounded caches.
3. Conditional tests prove a matching unchanged request skips complete durable inspection, query variants miss, persisted/live/journal/durable changes produce 200 with the correct new body, and incomplete observations cannot arm the shortcut.
4. Route tests prove identity and gzip `private, no-cache` behavior, weak-Etag 304/200 semantics, early exit, and unchanged malformed-query, cursor, and disconnect handling.
5. Run build, typecheck, focused Vitest files, Prettier, scoped ESLint, and the repository TS file-size ratchet.
6. Run the same independently isolated, 100-transcript, zero-model loopback daemon A/B against global 0.29.9 and the new bundle. Record cold 200, warm 200, 304 latency, bytes, file/journal mutation responses, and cleanup evidence. Do not connect to the resident daemon on port 4170.

## Acceptance criteria

- Output bytes and filtering semantics match the complete list on every cache miss or invalidation.
- No path that lacks a full durability and freshness guard can return pre-list 304.
- The bounded concurrent implementation respects order and lifecycle/abort/error semantics.
- Every memo structure is bounded and runtime-scoped.
- The PR contains reproducible measurements and transparently states all untested or platform-specific limits.

## Open questions

None. If both-scope freshness or durable fingerprints prove too expensive on another platform, the prescribed safe behavior is to disable only affected memoization, not weaken validation.
