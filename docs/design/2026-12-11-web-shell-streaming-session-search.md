# Web Shell cross-session search: streaming, progress, and bounded work

- Date: 2026-12-11
- Status: Implemented (Phase 1)
- 中文版: [2026-12-11-web-shell-streaming-session-search.zh-CN.md](2026-12-11-web-shell-streaming-session-search.zh-CN.md)

## Problem

Cross-session search in the Web Shell sidebar is slow and opaque on a daemon
that hosts many workspaces. Measured on a production daemon with 23 registered
workspaces and roughly 25 GB of transcripts:

1. **The browser does the server's work.** `use-session-search.ts` paginates
   every trusted workspace on every keystroke and on every catalog poll:
   `listWorkspaceSessionsPage` with `pageSize=50`, no `AbortSignal`, and no
   cache across keystrokes. The `qwen-code` workspace alone holds 1,873
   sessions, so one search crawls 38 sequential HTTP pages (16.58 s measured),
   repeatedly outliving the 2 s `persisted-session-list-cache` TTL. In parallel
   it fires one `GET /workspaces/:workspace/sessions/search` per workspace — 23
   concurrent requests competing for the browser's 6-connection HTTP/1.1 pool.
2. **A silent native scan looks like a wedged one.** `search.rs` emits nothing
   for a file that does not match, so a cold-cache scan of 11.14 GB (the
   `qwen-code` top 200 files) produces no stdout at all. The TS inactivity
   watchdog (`SEARCH_TIMEOUT_MS = 30_000`) cannot distinguish "still reading"
   from "hung", kills the helper, and falls back to a single-threaded JavaScript
   walk of the same 11 GB — a >120 s hang that also stalls the event loop.
3. **Thread multiplication.** `default_threads()` spawns up to 16 workers per
   helper. Six concurrent workspace searches therefore run up to 96 threads
   against the same disk.
4. **No progress, no control.** `SessionSearchDialog` shows a 16 px header
   spinner and hides "Searching…" as soon as one entry exists. The user cannot
   see which workspace is slow, how far the scan got, whether results are
   truncated, and cannot stop a search.

## Design

### Rust helper: throttled progress heartbeats

`packages/core/vendor/session-scan/src/search.rs` gains a `SearchOutState`
struct that owns the ordered stdout drain plus a `scanned` counter and a
`last_progress` instant. `emit_search_file_result` increments `scanned` for
every finished file — including `NoMatch`, which previously wrote nothing — and
then emits at most one `{"type":"progress","scannedFiles":N,"totalFiles":M}`
line per 200 ms, flushed immediately.

`scanned` counts files whose result is known, not files drained in order: a
large file probed first holds the ordered drain back while every other file has
already finished, and progress must still advance. A tail chunk that finishes
without resolving its file also ticks the heartbeat, so a single multi-GB file
cannot silence the stream for minutes.

`header`, `match`, `fallback`, and `done` lines are byte-for-byte unchanged, and
progress lines only ever appear after the header. An older TS reader that does
not know the `progress` type still treats an unknown line as a protocol error,
so the vendored binary and its reader ship together; a newer reader against an
older binary simply sees no progress and behaves as before.

### Core scanner: heartbeat-aware watchdog, partial results on deadline

`session-search-scanner.ts`:

- `progress` events reset the inactivity watchdog and invoke `onProgress`.
- A separate total budget (`SEARCH_TOTAL_TIMEOUT_MS = 120_000`, overridable via
  `setSearchTotalTimeoutForTesting`) bounds a helper that keeps reporting
  progress without ever finishing.
- **A deadline no longer falls back to JavaScript.** Both the inactivity and the
  total deadline return `{ hits, timedOut: true }` with whatever was confirmed
  before the kill. Rescanning a multi-GB directory single-threaded is strictly
  worse than serving a partial result. The JavaScript fallback remains for the
  cases where the native path is genuinely unusable: a retired or unsupported
  binary, spawn errors, exit codes 2/126/127, malformed protocol, and per-file
  `fallback` events.
- Foreground deadlines release their shared-gate slot rather than settling
  `transient`, so repeated slow-directory timeouts do not arm the 60 s cooldown
  and re-introduce the single-threaded JavaScript walk. Detached recovery probes
  still settle `transient` so a broken helper keeps backing off up the cooldown
  ladder.
- `SessionContentSearchOptions` gains `threads` (forwarded as `--threads`,
  clamped to the helper's own 1–32 range), `onProgress`, and `onHit`.
- `searchSessionContentInDir` and `SessionService.searchSessionContent` now
  return `SessionContentSearchResult` (`{ hits, timedOut, truncated? }`), where
  `truncated: true` is set only when the directory holds more session files than
  `maxFiles`. The native flag reads a name-only count (no JS `lstat` walk), which
  both scanners treat as an upper bound because they skip symlinks and non-files:
  it never misses a real cap, and over-reports only in a chats dir holding more
  than `maxFiles` matching symlinks, where the JS path reports none. The search
  types moved into `session-search-scanner.ts` and are
  re-exported from `sessionService.ts`, which keeps that file under its
  size-ratchet ceiling.
- Merging the projection-cache work (#19908) added a third native arm. All three
  arms — projection cache, legacy-helper fallback, and plain raw scan — forward
  the same `threads` / `onProgress` / `onHit`, so a warm cache does not silently
  lose progress visibility or bounded disk parallelism; a suite in
  `session-search-text-cache.test.ts` pins that, and the Rust text-search path
  shares `SearchOutState` so it emits the same throttled heartbeat. `truncated`
  stays keyed on the raw-scan budget rather than the candidate cap: cache hits
  consume no raw slot, so a fully warm cache can make the flag over-report, while
  a cold cache that exhausts its raw slots must never hide the cap. The helper
  reports no coverage count, so the conservative bound is the only one that
  cannot under-report.

### Daemon: one streaming route, per-workspace authorization

New module `packages/cli/src/serve/routes/session-search-stream.ts` registers
`POST /sessions/search/stream` and advertises `session_search_stream`.

**Ownership.** The route itself is process-global (no `:workspace` param), but
every workspace it touches is resolved through the shared
`resolveWorkspaceEntryBySelectorAsync` resolver (supporting workspace id,
absolute path, canonical path, and duplicate-selector deduplication up to 256
selectors), currency-checked via `captureWorkspaceEntryCurrency` before and
after each phase so a mid-search drain, reload, or removal fails closed without
serving stale results, and executed inside `runWithWorkspaceRuntimeStorage`.
Unlike the sibling catalog/search routes, this route needs no non-trusted log
policy wrapper: target resolution refuses every untrusted workspace before a
target exists, and `trusted` is readonly on the runtime, so a trust change
arrives as a new generation that the currency check rejects. Unknown and
internal workspaces report
`workspace_not_found`; `draining`, `transitioning`, `blocked`, and `removed`
report `workspace_unavailable`; every untrusted workspace (primary and secondary
alike) reports `untrusted_workspace`. None of these ever falls back to the
primary runtime. Sidecar writes follow `allowSidecarWrite: runtime.trusted`, and
reads run against the runtime's own `sessionRuntimeBaseDir` and worktree root.

**Phase A — server-side metadata matching.** For each target in priority order
the route pages the workspace catalog internally (`size=100`, `recencyAt`) and
matches `displayName`, `sessionId`, bound PR numbers and the numbers of the
issues those PRs close (with or without `#`), branch name, worktree branch, and
worktree slug. This mirrors the browser's `sessionMatchesGitQuery` plus
title/id matching, so the server finds exactly what the client used to find by
crawling every page itself. Matches stream as `metadata_hits` immediately. When
the request specifies `sourceType`, Phase A forwards it to the catalog listing
so the per-target `maxResults` cap (20 when omitted) is spent only on matching
sources rather than rows the active tab would discard, and reaching that cap
stops further catalog paging. Catalog `liveMergeFailed` and `truncated` markers
are recorded alongside Phase A errors so Phase B's single terminal
`workspace_done` frame surfaces partial metadata coverage without interrupting
streaming hits. Because this read-only POST is
issued while refining a query, it uses the daemon's shared read rate-limit tier
rather than the mutation budget.
Targets start in priority order but overlap (concurrency 6): catalog paging is
cheap cached I/O, and serialising it dominated the warm-cache latency in the
first measurement round. Metadata-phase errors are recorded and merged into
Phase B's single terminal `workspace_done` frame so each target emits strictly
one terminal frame.

**Phase B — bounded content search.** `runWithConcurrency` scans at most 3
workspaces at a time, each helper capped at `--threads 6`, so the worst case is
18 native workers instead of 96. Sidecar and recency enrichment run **per
confirmed hit** rather than in one batch at scan end:
`SessionContentSearchOptions.onHit` hands each scanned hit to a shared flush
queue (with per-hit `getSessionListItem` lookups bounded by
`PAGE_SIDECAR_CONCURRENCY`), which enriches it and immediately emits a
`content_hit` frame whenever the workspace generation is still current. The
organization snapshot is read once and the runtime-roots loader is shared across
flushes, so streaming costs no extra `git rev-parse --show-toplevel` per hit, and
a tail flush covers only hits the scanner never streamed. A search-wide identity
set also drops repeated confirmations before they reach a second flush. Once
`done` is consumed, an exit watchdog kills a hung helper and reports the exit
hang as a transient gate failure (so repeated 30 s exit hangs still arm the
cooldown), while keeping the completed scan's `timedOut: false`. Stop therefore no longer discards hits the scanner had already confirmed
in the in-flight workspace, including hits confirmed before a deadline returned
`timedOut`. Callers that omit `onHit` keep the previous batch-at-end result.
`session-list.streaming.test.ts` pins the per-hit shape, the dedupe and the
timeout flush with an emission-gated driver; dropping `onHit` or removing the
tail dedupe both kill it.
`progress` frames carry `stage`, `completedWorkspaces`,
`totalWorkspaces`, `activeWorkspace`, `scannedFiles`, and `totalFiles`;
`workspace_done` carries per-workspace `timedOut`, `truncated`, and `error`.

**Cancellation.** `req` abort and `res` close both abort one controller that is
threaded through every read and every helper spawn, so closing the tab kills
in-flight native processes. The route reuses the shared SSE admission gate and
occupancy counter (`sessionSearch` surface) and the existing named-SSE writer,
so a saturated daemon refuses the stream with the same 503 + `Retry-After` as
every other stream surface.

`GET /workspace/:id/sessions/search` and
`GET /workspaces/:workspace/sessions/search` are unchanged apart from optional
`timedOut` and `truncated` flags, both omitted when false.

### SDK

`DaemonClient.searchSessionsStream(request, { signal })` is an async generator
over the named-SSE frames, validated by `parseSessionSearchStreamEvent`.
Unknown event names and malformed payloads are dropped rather than thrown, so a
newer daemon adding a frame type cannot break an older client mid-search.
`listWorkspaceSessionsPage` (both the client and the workspace-scoped facade)
and `listStandaloneSessionsPage` accept an optional `{ signal }` second
argument for the legacy fallback. The signal is a separate parameter rather
than a field on `DaemonSessionListPageOptions` because that type is reused as
the JSON body of `POST /sessions/catalog`.

The existing artifact-library stream-event parser moved verbatim into
`daemon/stream-event-parsers.ts`, which also hosts the new search-stream parser;
this keeps `DaemonClient.ts` under its size-ratchet ceiling.

### Web Shell

`use-session-search.ts`:

- Uses the streaming route when the daemon advertises the capability and at
  least two Unicode code points are present. Empty and single-code-point queries
  fetch only the first recent page per workspace and standalone source, bypass
  the full-crawl cache, and skip content search. Degrades
  to the legacy path when the method is absent or the route answers 404/501 or
  400 `invalid_search_workspaces`.
- Never omits `workspaces` when the allowed set is empty (e.g. `Current
workspace` while the primary workspace is untrusted or unresolved), so the
  toggle cannot widen to all trusted workspaces.
- Keeps standalone session pagination running alongside the stream in `all`
  scope when `includeStandalone` is enabled.
- `catalogKey` is no longer part of the search key. A background catalog poll
  merges fresh rows in place and clears the metadata page cache instead of
  aborting and re-crawling an active search.
- The legacy path passes `AbortSignal` to every page fetch and caches completed
  metadata crawls per workspace and list options for the dialog's lifetime, so
  typing a longer query does not re-crawl 38 pages. A crawl whose catalog
  generation changed before completion cannot populate that new generation's
  cache; an empty query bypasses it and always gets a fresh recent page.
- Exposes `progress` (including `truncatedWorkspaces`), `stopped`, `stop()`,
  and `retry()`.

`SessionSearchDialog.tsx` adds a persistent compact status row between the
header and the results: stage label, `completed / total` workspaces, the active
workspace with its `scanned / total` files, a progress bar, and a Stop button.
The row stays visible after the first hits arrive. Only stage changes are
announced through its screen-reader-only live node; the frequently-changing
counters stay outside it and the bar exposes progressbar semantics. The notice
owns the stopped message, so it is not duplicated in the stage label. Russian
and Arabic counters select their plural form from the total. A partial/timeout notice with
Retry renders when a workspace timed out or the user stopped, and the
200-file-per-workspace cap notice renders only when at least one workspace
reported `truncated: true`. A two-button scope group (`All workspaces` /
`Current workspace`) sits in the results header row; it is a plain
`role="group"` of `aria-pressed` buttons, so it needs no portal and behaves
identically on desktop and mobile viewports. `Current workspace` restricts the
search to the primary workspace, and the primary workspace is always ordered
first.

New strings are added to the English catalog and the zh-CN, zh-TW, ru, and ar
catalogs alongside the existing `sidebar.search*` keys.

## Scope boundaries

- **No persistent searchable-text projection or sidecar cache.** That is a
  separate change; this PR only stops re-reading and re-crawling work that is
  already in flight.
- **Standalone sessions stay on the legacy path.** The streaming route covers
  registered workspaces; the sidebar's standalone pagination is small and
  unchanged.
- The 200-file-per-workspace scan cap and the 20-result default are unchanged.

## Files affected

| Area        | Files                                                                                                                                            |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Rust helper | `packages/core/vendor/session-scan/src/search.rs`, vendored binaries                                                                             |
| Core        | `session-search-scanner.ts`, `sessionService.ts`                                                                                                 |
| Daemon      | `routes/session-search-stream.ts` (new), `routes/session.ts`, `server/session-list.ts`, `sse-occupancy.ts`, `capability-parity.ts`               |
| SDK         | `daemon/stream-event-parsers.ts` (new), `daemon/DaemonClient.ts`, `daemon/types.ts`, `daemon/capabilities.ts`, `daemon/index.ts`, `src/index.ts` |
| Web Shell   | `use-session-search.ts`, `SessionSearchDialog.tsx`, `WebShellSidebar.tsx`, five i18n catalogs                                                    |

## Verification

- Rust: `cargo test --release` (49 tests, including three new progress tests).
- Core: `session-search-scanner.test.ts`,
  `session-search-scanner.deadline.test.ts`, `sessionService.search.test.ts`.
  The deadline and bounded-scan suites live in the focused sibling file: the
  diff-scoped test-file size guard blocks net growth above +30 lines in a file
  already over 2,500 lines, so the four suites moved there verbatim rather than
  taking a bypass label. The watchdog test pins the new contract — a silent
  stall yields partial hits with `timedOut` and zero JavaScript rescans,
  heartbeats alone keep a scan alive past 30 s, and a forever-heartbeating helper
  still hits the total budget. A further suite pins that matching symlinks
  inflating the name-only count never hide a real cap.
- CLI/serve, SDK, and Web Shell unit tests for the new route, client method,
  hook, and dialog.
- `npm run build`, `npm run typecheck`, `npm run lint`,
  `npm run check:serve-boundary`, `node scripts/ts-file-size-ratchet.mjs`, and
  `.github/scripts/verify-session-scan-helper-parity.cjs`.

## Measured results

Production daemon (24 trusted workspaces, 3,237 sessions), read-only pagination
probe reproducing today's client path: **81 HTTP page requests, 4.44 s wall**
before any content search; the `qwen-code` workspace alone is 38 pages / 1,884
sessions / 4.44 s.

Local A/B on one daemon built from this branch, 7 registered workspaces,
2,822 sessions, query `worktree`, three rounds with the arm order alternated so
neither systematically enjoys a warmer cache. The before arm mirrors today's
client fan-out (full pagination plus one concurrent content search per
workspace) and is _optimistic_: Node's fetch has no browser 6-connection cap.

| Metric                                                              | Before (legacy client path)              | After (streaming route)          |
| ------------------------------------------------------------------- | ---------------------------------------- | -------------------------------- |
| HTTP requests per search                                            | 68 (61 pages + 7 searches)               | 1                                |
| Metadata hits surfaced                                              | only after the client crawled every page | 8, streamed from 267 ms (median) |
| Content hits                                                        | 99                                       | 99 (identical set)               |
| Progress frames                                                     | 0                                        | 18                               |
| First content hit                                                   | 304 ms (median, warm)                    | 3,334 ms (median, warm)          |
| Total wall, warm cache                                              | 3,001 ms (median)                        | 3,628 ms (median)                |
| Total wall, cold cache (first round of the earlier 6-workspace run) | 78,026 ms                                | 10,691 ms                        |

Read honestly: on a **warm** cache the bounded scan is ~20% slower in total
wall time than an unbounded 7-way fan-out of 16-thread helpers, because it
deliberately caps disk parallelism at 18 workers. The wins are the cold-cache
case (7.3×, and no single-threaded JavaScript rescan of 11 GB), 68→1 requests,
metadata hits arriving while the scan is still running, and progress plus
cancellation that did not exist before. The first content hit is later because
phase A completes before phase B starts; metadata hits cover the title/branch/PR
queries that previously required the full crawl.

## Open questions

- Whether the metadata phase should eventually read a persisted projection
  instead of paging the catalog (Phase 2, separate change).
- Whether the total scan budget should scale with `maxFiles` rather than being
  a flat 120 s.
