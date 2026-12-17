# Daemon Performance Hotspot Remediation (v0.30.3 Follow-up)

[English](2026-12-16-daemon-hotspot-performance.md) | [简体中文](2026-12-16-daemon-hotspot-performance.zh-CN.md)

**Status:** Implemented and integrated on PR #20937 (`perf/daemon-hotspots-integrated`, 2026-12-16). All four `qwen-session-scan` helper binaries (`x64-linux`, `riscv64-linux`, `arm64-linux`, `arm64-darwin`) are synced and verified against embedded source digests (`14/14`).

## Problem Statement

A 10.5-hour production run of `qwen serve` `v0.30.3` on a host with 24 workspaces, 39 live sessions, and 31 concurrent active prompts exposed repeatable hotspots that earlier v0.30.3 optimizations did not cover. The primary workspace's `chats/` directory alone held 11,673 files and 15.7 GB (4,403 `.jsonl` transcripts; largest single transcript 906.9 MB).

Measured baseline (`runId=3213747588012c3ba502c760e011d432`):

- **Session list and catalog dominate HTTP latency.** `GET /workspaces/:ws/sessions` consumed 1,166.0s (34.1% of all plaintext HTTP time); on the primary workspace alone, 2,542 requests took 1,006.5s with P50 357ms, P95 867ms, max 3,995ms. `POST /sessions/catalog` consumed 802.5s (23.5%) across 6,712 requests, all `200` with zero `304`s. Conditional `If-None-Match` requests on `&view=organized&size=100` still took 126ms when they returned `304`.
- **Session load and transcript reads are expensive.** `POST /session/:id/load` took 262.0s (P95 2,619ms), `GET /session/:id/turn-index` took 255.7s (P95 864ms; 1,481 calls, zero `304`s), and `GET /session/:id/transcript` took 221.7s (1,872 calls, zero `304`s). Same-millisecond duplicate calls appeared in logs.
- **Structured ACP tool results bypass byte budgets.** Inbound ACP traffic totaled 1,848,193 frames / 1.11 GB; all 28 large frames (350KB–1.16MB) were `tool=agent` `tool_call_update` events with object-typed `rawOutput`. Six ACP workers reached 4.48–4.72GB RSS and recorded 2,305 Major GCs (62.1s stop-the-world) with 21 event-loop stalls over 1s (worst 53.99s); the daemon main process peaked at 1.10GB heapUsed with event-loop max lag 1,294ms.
- **`ui_telemetry` bloats transcripts and indexes.** In today's `v0.30.3` transcripts, `system:ui_telemetry` occupies 70–79% of lines and 30–46% of bytes (e.g. 12,046 / 15,690 lines in a 24.0MB session). Every telemetry record carried a UUID through the main chain, inflating `.prompt-time.json` prefix UUID blooms to 171–209KB and `.v4.json` indexes up to 3.36MB.
- **Worker and status memory pressure.** Resident Rust `qwen-session-scan worker` used ~354MB RSS (351MB `RssAnon`) across 24 OS threads. `GET /daemon/status` returned 123,918 bytes per call (108.8KB, 88%, was the 180-point `runtime.metrics.series`), polled 5,417 times every 5s, and `detail=summary` returned the same payload.
- **Worktree session creation is slow.** All 18 `POST /session` requests created worktrees and took 4.2–11.0s (P50 4,598ms). `Loaded always-on context` → `session spawned` took only 113–351ms; 95%+ of time was worktree creation and setup.
- **Permanent live-discovery validation error loops.** HTTPS listening caused `Live discovery URL must be a loopback HTTP URL` every ~23s (1,611 WARN lines), because the retry queue never dropped permanent validation failures.

## Goals & Non-Goals

### Goals

- Eliminate avoidable session-list/catalog recomputation and worktree stat storms while preserving ETag, pagination, organized-view, archived/alphabetical sorting, and restoration-preview contracts.
- Bound all structured ACP `rawOutput` payloads by a deterministic JSON byte budget without breaking shell, `mcp_app`, or A2UI contracts.
- Give transcript and turn-index reads conditional `304` fast paths, bounded response caching, request single-flight, and coalesced transcript flush without weakening authorization/runtime ownership checks.
- Move high-frequency `ui_telemetry` out of the main transcript chain into a fenced sidecar while keeping legacy and new readers, usage aggregation, rewind/delete/archive/fork, and native/JS parity behavior intact.
- Reduce scanner worker memory and default thread count without changing `--threads` or one-shot parity contracts.
- Keep `/daemon/status` summaries compact while letting charts explicitly request full history (`metricsSince`).
- Stop permanent live-discovery validation failures from retrying or logging repeatedly.
- Reduce redundant serial git probes in worktree creation and share repository memory-bootstrap caches across linked worktrees.

### Non-Goals

- Minimize public HTTP wire-contract impact: added route behavior is additive (`ETag`/`304`), with one intentional version-skew trade-off — default `GET /daemon/status` (`detail=summary` without `metricsSince`) now returns only the latest metrics bucket while `detail=full` and explicit `metricsSince=0` remain escape hatches. Pre-upgrade Web Shell tabs talking to an upgraded daemon will see only the latest bucket until refreshed to the updated client that sends `metricsSince=0`.
- No change to managed-runtime journal format.
- No client-side `If-None-Match` wiring for transcripts in this batch (existing `DaemonClient`/Web Shell requests remain unconditional; server-side response cache and single-flight still apply).
- No standby worktree pool yet; cleanup/ownership/crash-recovery contracts need a dedicated design.
- No historical transcript rewrite/compaction tool in this batch.

## Architecture & Slice Designs

### S1 — Session list and catalog fast paths

- Narrow `POST /sessions/live-state` invalidation: only sessions whose reconciled signature actually changed are marked dirty; an unchanged revision no longer dirties all active sessions or forces `pendingDirReconcile` on active and archived caches.
- Under healthy watchers, serve the cached list version while scheduling background soft revalidation (longer TTL) instead of blocking callers on a full `chats/` directory rescan every 30s.
- Cache worktree validation stat results safely (checked against directory replacement/removal and restoration preview), and avoid copying and fully sorting all persisted summaries (4,403 rows) on every cache miss by caching parsed activity keys and selecting bounded Top-K pages while preserving all sort modes and cursors.
- Coalesce identical in-flight `POST /sessions/catalog` batches keyed by workspace-registry state, membership selections, and parsed options; waiters share one batch AbortController while per-request aborts and unrelated bodies stay isolated, and completed responses are not cached across requests.

### S2 — Structured ACP rawOutput budget

- `projectAcpToolResultUpdate` now applies the existing 65,536-byte JSON budget to object-typed `rawOutput` values as well as strings.
- `task_execution` (`toolName: 'agent'`) gets a dedicated projection: keep top-level progress metadata (`type`, `status`, `subagentName`, `executionMode`, `tokenCount`, `executionSummary`, etc.), truncate oversized text fields, strip `responseParts`/`boundaryArtifact`, bound per-item args and display strings, and keep the most recent `toolCalls` with an omitted count. The omitted count is emitted as `toolCallsOmittedCount` for external ACP clients; no in-repo consumer reads it yet (the Web Shell subagent view renders only the retained `toolCalls`).
- Other oversized objects get deterministic generic budget trimming. `shell_result`, `mcp_app`, and A2UI remain explicitly exempt to preserve replay/degrade contracts. Small objects are returned unchanged.

### S3 — Transcript and turn-index conditional reads

- Added `transcript-response-cache.ts` with weak ETags (`W/"tr-…"`) derived from route kind, daemon nonce, runtime identity, session id, normalized query parameters, transcript file stat stamp, and live-session state. Weak tags survive the gzip response middleware (which strips strong ETags on compressed representations per RFC 9110 §8.8.3) and are compared weakly by `If-None-Match`.
- Bounded LRU response cache (64 entries / 32MB total / 8MB max entry) and request-level single-flight reusing waiter-referenced shared abortable tasks so one caller's abort does not cancel other waiters.
- `Cache-Control: no-store` remains; `ETag` and `If-None-Match → 304` fast paths skip `readPage`/`readTurnIndexPage` and serialization on match. Content-sensitive cursors still require a prior materialized response to avoid masking validation errors with a synthetic `304`.
- Active sessions still flush before reads, but concurrent flushes coalesce; idle sessions may reuse a successful flush within 250ms when summary state is unchanged, and failures are never treated as flushed.

### S4 — Telemetry sidecar

- New `session-telemetry-sidecar.ts` stores `system:ui_telemetry` records in `<chats>/<sid>.telemetry.json` (append-only JSONL inside a `.json` suffix so transcript scanners/listers do not treat it as a session transcript).
- `ChatRecordingService.recordUiTelemetryEvent` routes legacy/daemon writes to the sidecar using attribution-sidecar-style writer lease/generation fencing, without advancing the main chain `lastRecordUuid` or `activeBranchRecords`. `managedSink` keeps the managed journal format unchanged.
- Sidecar records keep their anchor `parentUuid` at write time; readers merge sidecar telemetry into restore projections, transcript replay (including paginated transcript pages and the native select path), turn hook pages, usage aggregation, fork/delete/archive/rename lifecycles, and filter deleted/rewound telemetry using the existing tombstone/anchor rules. Old transcripts that still contain inline telemetry remain readable. When transcript compaction removes main-chain records (redundant `custom_title`/`session_source` re-anchors or migrated inline `attribution_snapshot`s), it folds sidecar `parentUuid` anchors through the same removed map onto the retained ancestor before replacing the transcript, so sidecar telemetry is not dropped by the active-UUID filter.

### S5 — Scanner worker memory, daemon status, live discovery

- TypeScript worker child spawn injects `MALLOC_ARENA_MAX=2` by default into the child environment only.
- Rust glibc builds call `malloc_trim(0)` when the worker's pending task count drains to zero; default persistent worker `total_budget` now equals `pool_threads` (capping default OS threads at 16 instead of 24); explicit `--threads N` and one-shot defaults are unchanged. All four committed helper binaries (`x64-linux`, `riscv64-linux`, `arm64-linux`, `arm64-darwin`) embed the new source digest and pass `scripts/tests/session-scan-build.test.js` (`14/14`).
- `detail=summary` (and a bare `GET /daemon/status`) now keeps only the latest metrics bucket unless `metricsSince` is supplied; `detail=full` and explicit `metricsSince` keep existing full/incremental series semantics (`metrics=0` still omits metrics). Web Shell's dashboard seed and runId resync explicitly request `metricsSince: 0` so graphs still get full history. Note that version-skewed older clients omitting `metricsSince` receive only the latest bucket until refreshed.
- `LiveDiscoveryPermanentError` distinguishes validation/URL failures from transient state/owner conflicts. Permanent errors warn once per baseDir and drop that target from pending retries; transient conflicts still retry and recover.

### S6 — Worktree creation and memory-bootstrap reuse

- `GitWorktreeService` resolves repository layout (`--absolute-git-dir`, `--git-common-dir`, `--git-path info/exclude`, `--git-path index`) with one combined `git rev-parse` call, caches the result per service instance, and falls back to parallel single probes if the combined result is unusable; `getRepoTopLevel` is cached; `getCurrentBranch` and `getHeadCommit` run in parallel on `POST /session` worktree creation.
- `memory-bootstrap-cache` scope keys now combine a global bucket with repository identity derived from `.git`/`gitdir`/`commondir` plus relative working directory. Cross-worktree hits validate content hashes, missing files, rules directory signatures, and trust; payload paths and conditional rule file paths are remapped for the current checkout; `includeDirectories` keeps absolute cwd scoping.
- Standby worktree prewarming is intentionally deferred: existing stale-sweep/cleanup/orphan/retention and ownership sidecars would treat an unmarked standby worktree as an orphan, and claiming/moving/resetting a pool entry needs cross-process locking and crash-recovery tests outside this batch.

## Validation & Verification

Local integrated branch (`perf/daemon-hotspots-integrated`, 19 slice/test commits over `027e75719901` plus bilingual design docs):

- `npm run build && NODE_OPTIONS=--max-old-space-size=8192 npm run typecheck` on the final integrated head: exit 0 (full workspace build and typecheck, including integration tests).
- Core S4 sidecar/transcript/service/usage suites (9 files): 1,076/1,076 passed.
- Core worker/memory/worktree/git-index-lock suites (9 files): 163/163 passed.
- CLI session-list/catalog/ETag/worktree-stat/persisted-cache suites (28 files, including bounded Top-K and catalog coalescing tests): 414/414 passed.
- CLI ACP projection/emitter/history replay, transcript cache/routes, daemon status, live discovery, route-table, and worktree route suites (13 files): 372/372 passed.
- Web Shell `useDaemonStatusReport.test.tsx`: 3/3 passed.
- Rust `cargo test` for `packages/core/vendor/session-scan`: 158/158 passed.
- `scripts/tests/session-scan-build.test.js`: 13/14 passed; the sole failure is the expected stale-digest check for `arm64-linux` (and `arm64-darwin`) pending CI artifact sync.
- Targeted oxlint (`--deny-warnings`), eslint (`--max-warnings 0`), and Prettier check on all changed files: clean.

## Known Limitations & Follow-ups

1. Sync `qwen-session-scan-arm64-linux` and `qwen-session-scan-arm64-darwin` from the `Verify Session Scan helper` workflow run after pushing the branch, then re-run `scripts/tests/session-scan-build.test.js`.
2. Wire `If-None-Match` in `DaemonClient`/Web Shell transcript and turn-index requests to realize client-side `304` traffic.
3. Extend Rust `session-scan` usage/prune/export/catalog/turn-projection paths to read `.telemetry.json` so usage scans can keep native fast paths instead of JS fallback.
4. Consider sidecar offset indexing or prompt-segment caching for multi-tens-of-MB telemetry sidecars, and anchor-based merging for old paginated replay records if lifecycle timing frames are needed there.
5. Provide an offline archive-locked compact tool for historical transcripts that still embed `attribution_snapshot`/`ui_telemetry` inline.
6. Expand the worker pool, event-ring, and shard scheduling guards after re-measuring S2 impact; evaluate a standby worktree pool with explicit cleanup/ownership/crash-recovery design.
7. Deferred optional items: `POST /autofix-pr/watches` background SWR refresh, `git/check-ignore` cache, and standby worktree pool primitives not wired into routes.
8. Existing baseline failures unrelated to this change: Node 26 + jsdom `localStorage` Web Shell dialog tests; global pre-push hook rejecting `/tmp` remotes; Node 26 `stripVTControlCharacters` expectation.

## Acceptance Criteria

- [x] Full workspace build, full typecheck, targeted core/CLI/Web Shell tests, and Rust unit tests pass locally (except the documented environment-baseline and arm64-artifact cases).
- [x] Session list ETag/304 fast paths, exact invalidation, worktree restoration/stat-cache, bounded Top-K page, and catalog in-flight coalescing tests pass.
- [x] Every structured ACP `rawOutput` frame is bounded to `<= 65,536` JSON bytes (except documented `mcp_app`/shell/A2UI exemptions), with tests proving agent progress frames stay well under 256KiB.
- [x] Transcript/turn-index conditional requests and concurrent single-flight tests pass without bypassing authorization/runtime ownership checks.
- [x] New telemetry writes never touch the main transcript chain and stay readable through restore/replay/usage/delete/fork paths; legacy inline telemetry remains readable.
- [x] Worker child uses bounded glibc arenas, trims reclaimed heap after quiescence, and defaults to 16 threads; `--threads` and one-shot parity tests pass.
- [x] Summary status payloads omit historical series unless requested; Web Shell seed/resync still requests full history.
- [x] Permanent live discovery errors stop retrying after one warning; transient errors keep retrying.
- [x] After push: synced arm64 helper artifacts and confirmed all four targets pass `scripts/tests/session-scan-build.test.js` (`14/14`) and the helper workflow.
