# Session Recency Async Reads and Snapshot Cache

[English](session-recency-async-cache.md) | [简体中文](session-recency-async-cache.zh-CN.md)

## Status

Implemented for the Daemon 0.29.9 performance slice S1. The verification section is updated from measurements against the final change set.

## Problem and current state

`sortBy=recencyAt` resolves every matched session through `SessionService.getSessionRecencyAt()`. Its existing sidecar hit is synchronous: a no-follow open, descriptor stat, descriptor read, JSON parse, and close all execute on the daemon main thread. The persisted catalog snapshot caches prompt times but has no equivalent recency cache, so repeated catalog requests repeat the full sidecar walk even when no session changed.

The production 0.29.9 observation supplied for this slice covers 23 workspaces and 3,362 sessions. Synchronous sidecar reads stall the main thread; a hot-page-cache reproduction of the complete walk stalls it for 235.7 ms. This change targets that recency-specific work only.

## Goals

- Move the asynchronous recency sidecar read off the main thread without weakening its security or schema checks.
- Reuse recency values across requests through the existing persisted-list snapshot.
- Invalidate exactly the affected session on recency and transcript changes, without turning a sidecar write into a catalog rescan.
- Preserve live-session freshness, read-only behavior, cancellation, and all existing response and cursor semantics.
- Measure cold and warm behavior with a real isolated daemon and more than 2,000 persisted sessions.

## Non-goals and scope boundaries

- No changes to catalog routes, ETag handling, general row-sidecar enrichment, standalone sessions, or the vendored native scanner.
- No removal or behavior change of the synchronous `readSessionRecency()` API used by existing synchronous callers.
- No process-global recency cache and no cross-workspace sharing.
- No new TTL freshness guarantee beyond the existing catalog snapshot lifecycle and its watcher/reconcile paths.

## Proposed changes

### Core asynchronous read

`packages/core/src/services/session-recency.ts` exports `readSessionRecencyAsync(filePath, { signal })`. It uses the established asynchronous `openNoFollow(..., { nonBlocking: true })`, which opens with `O_NOFOLLOW | O_NONBLOCK` where available and retains the compensating identity check on other platforms. The opened handle is statted before reading; only regular files of at most 4096 bytes are accepted. JSON parsing and the version/timestamp/turn schema are shared with the synchronous reader. Handles close in `finally` on success and every failure path.

Missing files, symlinks, non-regular files, oversized files, malformed JSON, and invalid records fail closed to `undefined`, matching the synchronous reader. Abort is different: it remains observable to the caller instead of being mistaken for absent data. `SessionService.getSessionRecencyAt()` awaits this asynchronous read before applying its existing transcript fallback and optional initialization. `readSessionRecencyAt()` and recency writers keep their synchronous behavior.

### Snapshot-local recency entries

`PersistedSessionListSnapshot` gains `recencyBySessionId`, mirroring the prompt-time entry lifecycle. Each entry contains the resolved persisted value, whether a write-enabled read was allowed to persist it, and an optional self-write echo deadline.

The cache is carried by cold scans and incremental snapshot replacements. `enrichRecencyTimes()` receives the snapshot map and the live-session ID set:

- A non-live cache hit fills both the cursor floor (`persistedTimes`) and `session.recencyAt` without calling `SessionService`.
- A miss uses the existing concurrency bound and asynchronous service read, then stores the result only for a non-live session.
- A live session always resolves and merges again so its in-memory recency cannot be hidden by an older persisted entry.
- A value obtained with `allowSidecarWrite=false` can serve later read-only requests, but a later write-enabled request must resolve it again so initialization is not skipped.
- Internal list results carry the same snapshot map to the final page-only enrichment pass, avoiding an untracked second cache.

### Precise invalidation and write echoes

The watcher classifies `.recency.json` separately from general row sidecars. An external recency event deletes only that session's recency entry and advances the existing sidecar version. It does not queue a transcript refresh, invoke a catalog loader, or delete unrelated sidecar projections. The corresponding `.jsonl` event and daemon-observed session reconcile also remove that session's recency entry because its transcript fallback may have changed.

Only a resolver whose fallback initialization actually returns a readable sidecar marks its new entry with a short 500 ms echo window, following the prompt-time cache. A recency watcher echo inside that window preserves the just-installed value; an ordinary sidecar hit has no such window, so an external update cannot be mistaken for initialization work. A transcript event always invalidates, and an expired or unrelated recency event invalidates normally. The window only suppresses duplicate observation of the resolver's own initialization, not a general timestamp-based freshness check.

## Correctness and concurrency

- Cache maps remain scoped to a `PersistedSessionListSnapshot`, whose identity already includes runtime base directory, workspace, and archive state.
- Existing list-cache generation checks govern snapshot replacement and teardown; this slice does not add another invalidation authority.
- Reads retain `RECENCY_ENRICH_CONCURRENCY = 16` and the caller's `AbortSignal`. Aborted requests do not turn cancellation into a cacheable `createdAt` fallback.
- Cache hits and misses use the same `createdAt` fallback and `laterActivityTimestamp` merge, preserving sort keys and emitted-cursor floors.
- Read errors retain the existing per-row fallback behavior; they do not fail the entire page.

## Files affected

- `packages/core/src/services/session-recency.ts` and its collocated tests.
- `packages/core/src/services/sessionService.ts` (the asynchronous recency getter, including the narrow initialization observation used for echo suppression).
- `packages/cli/src/serve/server/persisted-session-list-cache.ts` and focused watcher tests.
- `packages/cli/src/serve/server/session-list.ts` and its collocated tests.
- This bilingual design document.

## Validation plan

1. Unit-test async reads for parity with sync reads, valid input, symlinks, FIFOs/non-regular files, oversized and malformed input, handle closure, and pre-aborted or in-flight aborts.
2. Unit-test cache hits, misses, live bypass, read-only versus write-enabled reuse, cancellation, and unchanged ordering.
3. Exercise watcher events for `.recency.json` and `.jsonl`, proving one-entry eviction, no full scan, no incremental transcript refresh for a recency-only event, and self-echo suppression/expiry.
4. Run `npm run build && npm run typecheck && npm run bundle`, focused Vitest files, changed-file Prettier/ESLint checks, and `npm run test:scripts:unit` for the ratchet gates.
5. Run isolated, random-port daemons from the pre-change `d891a1c9165` bundle and the final local bundle against equivalent 2,048-session fixtures. The globally installed 0.29.9 package was dry-run first but rejected `recencyAt` in its older catalog schema, so it is not a valid protocol-matched arm. Measure catalog-warm/recency-cold and repeated/recency-warm `POST /sessions/catalog` requests plus the maximum 1 ms timer delay during single cold and warm windows. Compare all returned recency ordering and values as a correctness oracle.

## Acceptance criteria

- No synchronous recency sidecar read remains in `getSessionRecencyAt()`.
- Warm non-live recency enrichment performs no `getSessionRecencyAt()` calls until the relevant snapshot entry is invalidated.
- Recency-only events never trigger a full workspace rescan; transcript changes cannot leave a stale entry behind.
- Live, read-only, abort, symlink, non-regular-file, size-limit, and schema behavior is covered by focused tests.
- The real-daemon A/B report includes fixture, baseline identity, sampling method, cold/warm timings, event-loop maxima, and measurement limitations.
- Both language versions of this document remain structurally and substantively aligned.

## Measurement results

Measured on this Linux host with Node v26.14.0 and no concurrent build/test workload. Each arm ran an isolated daemon on a random loopback port against an equivalent fixture of 2,048 valid UUID transcripts and 2,048 pre-existing recency sidecars. The before arm was the unmodified `d891a1c91653f89ce7da67c9e3048bbf37442958` bundle built before editing; the after arm was the final local `build && typecheck && bundle` output.

A one-row default request first warmed the catalog and touched one recency entry. The timed cold request used `sortBy=recencyAt&size=100`, so it exercised 2,047 uncached candidates. Five subsequent requests measured the warm median. A test-only preload sampled the actual delay of a 1 ms timer inside each daemon for one cold and one warm window; the signal snapshot covered request work plus any daemon activity in that window.

| Metric                                | Before (`d891`) |      After |      Change |
| ------------------------------------- | --------------: | ---------: | ----------: |
| Catalog-warm / recency-cold wall time |      347.037 ms | 598.887 ms | **+72.57%** |
| Warm wall-time median (5 samples)     |      109.927 ms |  57.384 ms | **-47.80%** |
| Cold-window maximum timer delay       |       93.180 ms |  23.631 ms | **-74.64%** |
| Warm-window maximum timer delay       |      127.986 ms |  30.283 ms | **-76.34%** |

The warm samples were `167.964, 109.927, 118.503, 109.325, 91.096 ms` before and `72.342, 60.105, 50.695, 57.384, 52.052 ms` after. All 2,048 paginated `(sessionId, recencyAt)` pairs were identical across arms. After timing, replacing one watched recency sidecar with `2027-01-01T00:00:00.000Z` moved session `00000000-0000-4000-8000-000000001023` to the top of the real response.

The cold wall-time regression is part of the result, not hidden overhead: thousands of tiny asynchronous open/stat/read/close operations pay the libuv bridge cost, bounded here to 16 reads, while the synchronous variant completes those operations directly. In return, main-thread scheduling no longer waits for the whole cold traversal, and subsequent snapshot hits avoid recency service reads entirely as pinned by the unit spies. Remaining warm wall time includes catalog response and other row-sidecar work; it is not asserted to be zero-I/O time. Timer delay measures scheduling stalls rather than pure filesystem time and includes unrelated daemon activity in the same window. These loopback results make no network-path or cross-machine absolute-latency promise.

## Open questions

None. Platform-specific asynchronous file timing still varies with filesystem and host load; the benchmark reports its local Linux loopback environment rather than promising the same absolute latency elsewhere.
