# Session Recency Async Reads and Snapshot Cache

[English](session-recency-async-cache.md) | [简体中文](session-recency-async-cache.zh-CN.md)

## Status

Merged in PR #20002 (`2109c398a27`, 2026-12-12) for the Daemon 0.29.9 performance slice S1. The verification section reflects measurements against the final delivered change set.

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

`packages/core/src/services/session-recency.ts` exports `readSessionRecencyAsync(filePath, { signal })`. It uses the established asynchronous `openNoFollow(..., { nonBlocking: true })`, which opens with `O_NOFOLLOW | O_NONBLOCK` where available and retains the compensating identity check on other platforms. The opened handle is statted before reading; only regular files of 1 to 4096 bytes are accepted. Rather than calling `handle.readFile('utf8')` (which performs an extra internal `fstat`, an extra EOF `read`, and does not bound heap reads if a file grows after `stat`), it reads directly via bounded `handle.read(...)` into a 4097-byte buffer and rejects any file that yields more than 4096 bytes. JSON parsing and the version/timestamp/turn schema are shared with the synchronous reader. Handles close in `finally` on success and every failure path.

Missing files, empty files, symlinks, non-regular files, oversized files (including post-`stat` growth), malformed JSON, and invalid records fail closed to `undefined` through `readSessionRecencyAsync()`, matching the synchronous reader. Abort is different: the whole operation races against the caller `AbortSignal` (`Promise.race` + handle close on abort) so cancellation remains prompt and observable instead of being mistaken for absent data. Internally, `readSessionRecencyOutcomeAsync()` classifies lookups into four states — `valid`, `missing` (`ENOENT`/`ENOTDIR`), `unreadable` (an existing entry that fails regular-file, 1..4096-byte, JSON/schema, `EISDIR`/`ENXIO`, or POSIX `O_NOFOLLOW` `ELOOP` checks; on platforms without `O_NOFOLLOW`, `ELOOP` stays classified as `error` because it can also come from a concurrent atomic replace), and `error` (transient/unclassified I/O failures such as `EMFILE`, `EACCES`, or `EIO`). `SessionService.getSessionRecencyAt()` awaits this asynchronous read before applying its transcript fallback: for `unreadable` sidecars it skips synchronous `initializeSessionRecencyAt()` (whose `linkSync` would always hit `EEXIST` without overwriting) and reports `onSidecarUnreadable`, while for `error` it reports `onTransientReadError`. `readSessionRecencyAt()` and recency writers keep their synchronous behavior.

### Snapshot-local recency entries

`PersistedSessionListSnapshot` gains `recencyBySessionId` and `recencyInFlight`, mirroring the prompt-time entry lifecycle. Each cached entry contains a resolved non-empty persisted value (`string`), whether the entry is authoritative (`persisted: true` for valid sidecar reads, successful fallback writes, or persistently unreadable sidecar fallbacks; `persisted: false` for read-only fallbacks over missing sidecars), and an optional self-write echo deadline. `recencyInFlight` tracks active recency reads per lowercase session ID (empty in steady state) with a monotonic invalidation epoch so an in-flight read cannot write a stale value after a concurrent watcher or reconcile eviction.

The cache is carried by cold scans and incremental snapshot replacements. `enrichRecencyTimes()` receives the snapshot map, in-flight tracker, and live-session ID set:

- A non-live cache hit fills both the cursor floor (`persistedTimes`) and `session.recencyAt` without calling or instantiating `SessionService`.
- A miss uses the existing concurrency bound, asynchronous service read, and immediate abort racing (`waitForQuestionTime`), then stores the result only for a non-live session when the resolved value is non-empty (`!== undefined`), the signal is not aborted, the session's in-flight epoch did not advance during the read, and the lookup is either authoritative (`onSidecarRead`, `onSidecarWrite`, or `onSidecarUnreadable`) or a clean read-only fallback (`!allowSidecarWrite && !transientReadErrorObserved`).
- Persistently unreadable sidecars (malformed JSON, 0-byte, oversized, invalid schema, non-regular, or POSIX symlinks) cache their non-empty transcript fallback as `persisted: true` without an echo window, so warm write-enabled requests do zero sidecar I/O and any external repair, deletion, or transcript update evicts immediately.
- Transient I/O failures (for example, `EMFILE`/`EACCES`), failed write-enabled initializations, and transient `undefined` results are never pinned into the 30 s snapshot cache on either write-enabled or read-only requests.
- A live session always resolves and merges again so its in-memory recency cannot be hidden by an older persisted entry.
- A value obtained with `allowSidecarWrite=false` over a missing sidecar can serve later read-only requests, but a later write-enabled request must resolve it again so initialization is not skipped.
- Internal list results carry the same snapshot maps to the final page-only enrichment pass, avoiding an untracked second cache.

### Precise invalidation and write echoes

The watcher classifies `.recency.json` separately from general row sidecars. An external recency event deletes only that session's recency entry (removing all case-insensitive twins on non-exact casing), bumps any matching `recencyInFlight` epoch, and advances the existing `sidecarVersion`. It does not queue a transcript refresh, invoke a catalog loader, or delete unrelated sidecar projections. The corresponding `.jsonl` event and daemon-observed session reconcile also invoke the same per-session recency eviction because the transcript fallback may have changed.

Only a resolver whose fallback initialization actually returns a readable sidecar marks its new entry with a short 500 ms echo window, following the prompt-time cache. Skipping the `sidecarVersion` bump during that self-echo window is safe because `onSidecarWrite` fires when `initializeSessionRecencyAt` returns a readable sidecar — either this daemon's own persisted fallback, or a value concurrently created by an external writer during the transcript fallback (the EEXIST-race winner). In the latter case the returned value already equals the cached value, so swallowing its echo is harmless; the only staleness case is a second distinct write inside the 500 ms window, which follows the prompt-time precedent and is bounded by the snapshot TTL / next event. Read-only entries have `persisted: false` and never set `ignoreSidecarEchoUntil`. Keeping `ignoreSidecarEchoUntil` on the entry itself (rather than in a separate map) is an intentional fail-safe choice matching `promptTimesBySessionId`: any transcript or reconcile eviction immediately clears the echo window so a subsequent external recency write can never be swallowed; at worst a stray self-echo after eviction causes one conservative `sidecarVersion` bump. An ordinary sidecar hit has no echo window, so external updates invalidate immediately.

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

- `getSessionRecencyAt()` reads the sidecar asynchronously on the lookup path; fallback initialization (`initializeSessionRecency`) keeps its synchronous read and write by design, so the first write-enabled request against sessions with no `.recency.json` still performs a synchronous sidecar read/write on the daemon main thread.
- Warm non-live recency enrichment performs no `getSessionRecencyAt()` calls until the relevant snapshot entry is invalidated.
- Recency-only events never trigger a full workspace rescan; transcript changes cannot leave a stale entry behind.
- Live, read-only, abort, symlink, non-regular-file, size-limit, and schema behavior is covered by focused tests.
- The real-daemon A/B report includes fixture, baseline identity, sampling method, cold/warm timings, event-loop maxima, and measurement limitations.
- Both language versions of this document remain structurally and substantively aligned.

## Measurement results

Measured on this Linux host with Node v26.14.0 and no concurrent build/test workload. Each arm ran an isolated daemon on a random loopback port against an equivalent fixture of 2,048 valid UUID transcripts and 2,048 pre-existing recency sidecars. The before arm was the unmodified `d891a1c91653f89ce7da67c9e3048bbf37442958` bundle built before editing (whose four recency/session-list production files are byte-identical to the merged `95cc58ece57f` main); the after arm was the final local `build && typecheck && bundle` output with bounded 4-op `handle.read(...)`.

A one-row default request first warmed the catalog and touched one recency entry. The timed cold request used `sortBy=recencyAt&size=100`, so it exercised 2,047 uncached candidates. The fixture pre-creates every `.recency.json`, so the synchronous fallback-initialization cost (see Acceptance criteria) is structurally outside these measurements. Five subsequent requests measured the warm median. A test-only preload sampled the actual delay of a 1 ms timer inside each daemon for one cold and one warm window; the signal snapshot covered request work plus any daemon activity in that window. Two independent after trials were run for repeatability:

| Metric                                | Before (`d891`) | After (Trial 1) | After (Trial 2) | Change (Trial 1 / Trial 2) |
| ------------------------------------- | --------------: | --------------: | --------------: | -------------------------: |
| Catalog-warm / recency-cold wall time |      347.037 ms |      284.527 ms |      322.897 ms |       **-18.01% / -6.96%** |
| Warm wall-time median (5 samples)     |      109.927 ms |       28.013 ms |       51.865 ms |      **-74.52% / -52.82%** |
| Cold-window maximum timer delay       |       93.180 ms |        8.586 ms |       10.133 ms |      **-90.79% / -89.13%** |
| Warm-window maximum timer delay       |      127.986 ms |       21.850 ms |       24.330 ms |      **-82.93% / -80.99%** |

The warm samples were `167.964, 109.927, 118.503, 109.325, 91.096 ms` before, `44.764, 29.088, 27.692, 25.500, 28.013 ms` in Trial 1, and `51.865, 58.916, 75.465, 51.475, 30.370 ms` in Trial 2. All 2,048 paginated `(sessionId, recencyAt)` pairs were identical across arms in both trials. After timing, replacing one watched recency sidecar with `2027-01-01T00:00:00.000Z` moved session `00000000-0000-4000-8000-000000001023` to the top of the real response.

Replacing the initial `handle.readFile('utf8')` implementation (which incurred 6 libuv operations per file and measured 598.887 ms cold, +72.57%) with bounded `handle.read(...)` (4 libuv operations per file, 4,097-byte cap) eliminated the cold wall-time regression while preserving main-thread scheduling improvements. An additional 8-scenario real isolated daemon E2E script also passed all scenarios end to end: cold/warm ordering and legacy sidecar initialization, real `fs.watch` `.recency.json` update, real `fs.watch` `.jsonl` append invalidation, symlink no-follow attack, prefilled FIFO (18 ms non-blocking rejection), exact 4,096-byte accept vs 4,097-byte reject, 0-byte/malformed fallback, and a 10-request concurrent burst with 5 mid-flight HTTP aborts.

Remaining warm wall time includes catalog response and other row-sidecar work; it is not asserted to be zero-I/O time. Timer delay measures scheduling stalls rather than pure filesystem time and includes unrelated daemon activity in the same window. These loopback results make no network-path or cross-machine absolute-latency promise.

## Open questions

- **macOS (Darwin) freshness without `fs.watch`**: By design, `PersistedSessionListCache` disables `fs.watch` on Darwin and relies on directory fingerprinting + 30 s watched TTL. On macOS: (1) in-daemon turns invoke `reconcileWorkspaceSessionListCache`, which falls back to full slot invalidation when unwatched (immediate freshness); (2) external CLI turns update `.jsonl` alongside `.recency.json`, which directory fingerprinting detects and evicts via `refreshPersistedCatalogFiles` (immediate freshness on next lookup); (3) only an external recency-only write that modifies `.recency.json` without touching `.jsonl` is bounded by the 30 s snapshot TTL — matching the existing `promptTimesBySessionId` behavior.
- **Cross-platform timing**: Asynchronous tiny-file I/O latency varies with filesystem and host load; the benchmark reports this Linux loopback environment rather than promising the same absolute latency elsewhere.
- **S6 native recency handoff (documented follow-up, not consumed in this slice)**: After merging upstream S6 (`rust-catalog-annotations-recency`), the native Rust catalog walk reads valid `.recency.json` sidecars and exposes an additive optional `SessionListItem.recencyAt`. The serve-layer `toSummary` projection does not copy that field, so this slice's bounded async reader remains the sole recency source at the serve layer and results are unchanged (no correctness regression). On the cold native path the sidecar is therefore read once by Rust and once by this slice's async reader; consuming the scan-provided `recencyAt` to skip the redundant async read is the explicit S6→S1 handoff ("S1 can start consuming recencyAt after both slices land") and is intentionally left as a follow-up to keep this slice inside its orthogonal boundary.
