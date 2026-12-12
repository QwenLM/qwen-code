# Session Content Search: Searchable-Text Projection Cache

[English](2026-12-11-session-search-text-projection-cache.md) | [简体中文](2026-12-11-session-search-text-projection-cache.zh-CN.md)

Status: implemented in this change. Benchmark numbers below are measured on the
production corpus of the development host; they are observations, not guarantees.

## Problem

Cross-session content search (`SessionService.searchSessionContent`, served by
`GET /workspace/:key/sessions/search`) streams every candidate transcript and
matches `user`/`assistant` message text. On a real production store the searchable
text is a tiny fraction of the bytes:

- Sampling the 20 newest `qwen-code` sessions in
  `~/.qwen/projects/-home-shaojin-wensj-git-qwen-code/chats`: 3,011.3 MB of raw
  JSONL across 262,820 lines, of which only 15.43 MB (0.51%) is searchable
  `user`/`assistant` plain text.
- The other 99.49% is `tool_result`, `attribution_snapshot`, `ui_telemetry`,
  `file_history_snapshot` and similar records that content search never matches.

Two consequences follow:

1. **Cold-disk latency.** Scanning the 200 newest `qwen-code` transcripts reads
   gigabytes to match megabytes. With a cold OS page cache this takes tens of
   seconds, and the work is repeated in full on every search because nothing is
   retained between requests.
2. **Silent coverage ceiling.** `maxFiles` defaults to 200, so sessions 201..N are
   never searched at all. On the sampled store that hides the large majority of
   the history from content search, with no signal to the user that the result
   set is truncated.

## Current state

- `packages/core/src/services/session-search-scanner.ts` owns the dual track:
  the native `search-sessions` helper does parallel I/O and byte-level candidate
  prefiltering, TypeScript performs the authoritative match, project-membership
  check and snippet construction, and re-reads each reported line to confirm it.
- `packages/core/vendor/session-scan/src/search.rs` implements the helper. It
  stops at the first match per file and never retains what it parsed.
- Sidecar and cache conventions already exist:
  `session-prompt-time-sidecar.ts` (per-session JSON sidecar, atomic write,
  mode `0600`), `session-transcript-index-cache.ts` (per-runtime cache directory
  under `cache/`, symlink-safe creation, realpath containment, size/count caps,
  orphan pruning), and `allowSidecarWrite` as the read-only trust gate.

## Goals

- Search an unchanged transcript without reading its raw bytes.
- Update a grown transcript by parsing only the appended region (while
  sequentially re-hashing the cached prefix to detect in-place rewrites).
- Never produce a false negative or a false positive relative to the
  authoritative TypeScript search.
- Never write cache files on a read-only runtime.
- Never regress cold-disk search latency, including the first search on a cold
  store (while documenting the small warm-page-cache early-exit overhead on
  ubiquitous terms).
- Expand content-search coverage beyond 200 sessions up to the cache's
  saturation caps (`4096` entries / `512 MiB`, retaining the most recently
  modified transcripts) without making the worst case slower than today.

## Non-goals

- No Web Shell UI change, no SDK streaming method, no SSE route. Streaming
  search results is a separate effort.
- No change to the authoritative TypeScript matching semantics
  (`extractRecordSearchText`, `normalizeSessionSearchQuery`, `normalizeSigma`,
  `indexOfCaseInsensitive`, `buildSearchSnippet`, `belongsToProject`).
- No new native dependency. The helper remains a zero-dependency Rust crate.
- No full-text index, ranking, or regex search.

## Proposed solution

Two native subcommands split the work so that **a search never pays for
projection construction**:

- `search-sessions-text` answers a query. For each candidate it either searches a
  current projection or delegates to the existing `scan_one_search_file`. It
  performs no write of any kind.
- `build-search-text` builds and extends projections. It is fired by TypeScript
  as a background, throttled, byte-bounded task after a successful
  cached search, and never runs on the request path.

### Projection sidecar

One compact binary sidecar per session, `<sessionId>.qst`, in a
per-chats-directory cache folder. Each sidecar stores:

- source identity: `dev`, `ino`, `size`, `mtime_secs`, `mtime_nanos`;
- `prefix_sha256` of the source bytes `[0, size)`;
- the first record's `sessionId` and `cwd` (the project-membership owner);
- one entry per searchable record: exact source `lineOffset`, `lineLength`, and
  the folded searchable text.

The text is folded with the same `fold_js_string_into` the matching path uses
(lowercase, `ς → σ`, JS whitespace collapsed), so a warm search is a plain
`contains` over a few kilobytes instead of a parse of hundreds of megabytes.
Entries are searched as borrowed byte slices, so a query that hits early never
allocates a string per record.

### Search path

For each candidate, in the same mtime-desc / name-asc order as `search-sessions`
(shared via `enumerate_search_candidates`):

1. Open the transcript with `open_regular_nofollow` and stat it. No byte is read.
2. If a `QST1` sidecar exists and its `dev`/`ino`/`size`/`mtime_secs`/`mtime_nanos`
   all equal the transcript's, search its entries and report the first match. The
   reported `lineOffset`/`lineLength` are confirmed by the existing TypeScript
   `readAndConfirmMatchedLine`, exactly as for `search-sessions`.
3. Otherwise record a cache miss at `file_idx`. Raw-scan slots are assigned
   strictly in mtime-desc candidate order through a contiguous classification
   watermark (never raced by whichever worker finishes first). The first
   `max_raw_files` misses are scanned by the unchanged legacy matcher (reusing
   one `SearchWorkerScratch` per worker, and fanning out uncached transcripts at
   or above 8 MiB via the shared `probe_large_search_file` /
   `run_tail_chunk_task` pool on Unix, whose probe-slot and continuation
   bookkeeping lives in one shared `ProbeQueue` used by both search loops, and
   whose listing-time fan-out predicate `fans_out` and pool-width decision
   `search_worker_count` are shared by pool sizing and slot claiming); misses
   beyond `max_raw_files` emit
   `NoMatch`, matching today's truncation behavior. Cache hits consume zero raw
   slots.

Because step 3 reuses the unchanged legacy matcher and large-file fan-out, a
cold search costs what it costs today — including the O(1) discard of a
non-matching giant line, early-exit before a glued line, and multi-thread
chunking of large transcripts. If an older helper binary rejects
`search-sessions-text` with exit code 2, TypeScript disables only the text
subcommand for that binary and falls back to legacy `search-sessions` without
retiring the binary or penalizing its gate.

### Builder path

`build-search-text` walks the same ordered candidates. For each candidate it
opens the file once with `open_regular_nofollow`, inspects its `fstat` identity,
and skips already-current `QST1` projections and `QSS1` skip markers **before**
reserving any byte budget:

| Condition                                                                                                                      | Action                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| `dev`/`ino`/`size`/`mtime` matches an existing `QST1` sidecar or `QSS1` skip marker                                            | Nothing to do; zero byte budget consumed.                                                       |
| single transcript `size > max_bytes`                                                                                           | Count in `oversize` (never fits in this budget); zero byte budget consumed.                     |
| `dev`/`ino` equal, `size` grew, byte at `cachedSize-1` is a line break, and `sha256([0, cachedSize))` equals the stored digest | Reserve full `fstat` size, parse only `[cachedSize, size)`, extend entries, rewrite atomically. |
| anything else (missing, truncated, replaced, inode swap, rewritten prefix, corrupt sidecar)                                    | Reserve full `fstat` size, rebuild from the raw transcript.                                     |

The append check re-hashes the cached prefix. That is a sequential
memory-bandwidth pass with no JSON parsing, and the live hasher is carried into
the extraction so the new prefix digest costs no second pass. Skipping it would
let an in-place rewrite that also grows the file serve stale text, which is a
false negative.

Extraction enforces `MAX_PROJECTION_BYTES` (16 MiB), `MAX_PROJECTION_ENTRIES`
(2,000,000), and `MAX_OWNER_BYTES` (64 KiB) incrementally as lines are parsed,
aborting immediately if exceeded instead of buffering unbounded memory. When a
file cannot be projected — glued objects, a depth-limited record, a line over
`MAX_SEARCH_LINE_BYTES` (64 MiB), or a projection exceeding the caps — the
builder atomically writes an 80-byte `QSS1` skip marker carrying its identity
and SHA-256 trailer. `parse_header` refuses `QSS1`, so searches always fall back
to the raw matcher (zero false negatives), while subsequent builds skip the
unchanged file without re-reading or charging budget.

The build is bounded twice: `--max-files` candidates and `--max-bytes` of raw
transcript read across uncached/updated files (default 1 GiB). A whole file's
opened `fstat` size is reserved before reading any byte (and reading stops at
`stamp.size`), so the budget is never overshot by a partially-read or growing
transcript. Because already-current entries consume zero budget, later
invocations continue where the previous budget stopped; single files larger than
the whole `--max-bytes` are reported in the `done` summary's `oversize` field
and answered by the raw scan.

### Cache location, writes and lifecycle

- Directory: `<runtimeBaseDir>/cache/search-text/<sha256(chatsDir)>`. Keying by the
  chats directory keeps active and archived stores apart, and living under the
  resolved runtime base dir means a secondary workspace can never write into the
  primary runtime's store.
- Creation mirrors `session-transcript-index-cache.ts`: `0700` directories,
  `lstat` symlink refusal at every level, and a `realpath` containment check
  against the runtime base dir. TypeScript owns creation; the helper only writes
  into an existing directory.
- Writes are `O_CREAT | O_EXCL | O_NOFOLLOW` with mode `0600` into a unique temp
  name, then `rename`. A planted symlink at the temp path is refused; a planted
  symlink at the final path is replaced, never written through. `O_NOFOLLOW` is
  taken from `platform.rs` because its value differs on arm64 Linux.
- Sidecars above 16 MiB are not cached (`QSS1` skip marker written instead); the
  raw scan stays correct.
- TypeScript prunes best-effort asynchronously after a successful cached search,
  throttled to once per 5 minutes per directory: entries whose transcript fails
  `lstat` with `ENOENT` are removed (transient errors like `EACCES`/`EIO` leave
  the sidecar untouched), stranded `.tmp` files older than the 5-minute build
  deadline are swept, and oldest-transcript-first eviction (keyed on the
  transcript's `mtimeMs`, not the sidecar's write time) enforces `4096` entries
  and `512 MiB` total.

### Read-only trust boundary

`SessionContentSearchOptions.allowSidecarWrite` flows from the route's existing
`runtime.trusted` through `searchWorkspaceSessionsForResponse`. The guarantee is
structural rather than a flag:

- `search-sessions-text` contains no write path at all, so it is safe on any
  runtime.
- When `allowSidecarWrite` is `false`, TypeScript resolves the cache directory
  only if it already exists, never creates one, and never fires the builder.

### Lifting the coverage ceiling

`maxFiles` keeps its meaning as a hard cap when the caller passes it explicitly.
When it is defaulted, the cached native path considers **every** session
(`--max-files <sessionFileCount>`) while `--max-raw-files` stays at the legacy
default of 200. Cache hits consume no raw budget, so:

- cold, the worst case is exactly today's work — at most 200 raw transcript scans
  in deterministic mtime-desc order;
- as the background builder warms the cache, each search reaches deeper up to
  the cache's saturation caps (`4096` sessions / `512 MiB`, retaining the newest
  transcripts);
- the JavaScript fallback and the legacy native path keep the 200-file slice, so
  a disabled or unavailable helper never turns into an unbounded scan.

`AbortSignal` is honored throughout: the existing helper watchdog, the in-order
emission merge, and the mid-loop yields are unchanged. The background builder uses
`unrefSessionScannerChild` and `terminateSessionScannerChild` with an idempotent
settlement guard on its 5-minute deadline, never inherits the caller's signal,
and ignores exit codes so it never gates or retires the helper binary.

## Design decisions and rationale

- **Build off the request path.** Extracting every searchable line is strictly
  more work than a matcher that stops at the first hit. Measured on the real
  corpus, folding a common query's 200 files costs ~91 s while the legacy matcher
  answers it in ~0.7 s. Doing that work inside the search would be a severe
  regression, so the builder runs in the background, throttled and byte-bounded instead.
- **Folded text, not raw text.** Storing the folded form makes a warm search a
  plain substring test and keeps the sidecar small. The fold is shared with the
  matching path through a single `select_search_text` selector, so the two cannot
  drift. The projection fold omits only the per-segment early exits, which makes
  it a superset filter: it can over-report (TypeScript confirms against the raw
  line) but never under-report.
- **Per-session sidecar, not one workspace pack.** A single pack would need a
  full rewrite on every append and would serialize concurrent writers. Per-session
  files make append a local rewrite, need no cross-session lock, and match the
  prompt-time sidecar convention. The cost is one extra small open per session,
  which is negligible against the gigabytes it avoids.
- **Binary format with a SHA-256 trailer.** A bounds-checked cursor plus a digest
  over the whole body detects truncation, bit flips and torn writes. Identity
  alone cannot detect sidecar corruption, and a corrupted text byte could hide a
  match, so the digest is load-bearing for the zero-false-negative guarantee.
- **Nanosecond mtime in the identity.** Millisecond rounding would let a rewrite
  inside the same millisecond pass as unchanged.
- **Borrowed entry iteration.** A warm search validates UTF-8 per entry and stops
  at the first match, so a common query does not pay to materialize every record.

## Constraints

- Changing any `.rs` in the crate moves the embedded source digest, so every
  vendored target must be rebuilt with
  `node scripts/build_session_scan.mjs <target>` and verified by
  `.github/scripts/verify-session-scan-helper-parity.cjs`. All four targets are
  synced in this change: x86-64 Linux and riscv64 Linux rebuilt locally, the two
  ARM64 targets taken from the verification lane artifacts after confirming each
  embeds the current source digest and carries both new subcommands.
- `packages/core/src/services/sessionService.ts` is pinned at its current line
  count by `scripts/ts-file-size-ratchet.json`. The two search interfaces moved to
  `session-search-scanner.ts` (which already consumed them) and are re-exported, so
  the public import surface is unchanged and the pin is not exceeded.
- The helper stream protocol is unchanged (`header` / `match` / `fallback` /
  `done`), so the TypeScript consumer, gate, cooldown and watchdog are reused
  verbatim.
- The existing parity harnesses pin "one native search spawn per search". They
  disable the background builder via `setSessionSearchTextBuildForTesting(false)`
  so every spawn is counted verbatim and no unawaited background helper runs
  during parity tests; the background builder has its own dedicated suite.

## Risks

- **Stale identity.** A rewrite that preserves `dev`, `ino`, `size` and nanosecond
  `mtime` is indistinguishable from an unchanged file. This is the same contract
  the persisted transcript index uses. TypeScript's per-hit confirmation still
  rejects any candidate whose real line no longer matches, so the failure mode is
  a missed hit on a pathological rewrite, never a false positive.
- **Coverage grows gradually.** A cold store does not immediately search all
  sessions; it reaches deeper as the background builder warms the cache. This is
  deliberate: it trades instant full coverage for a bounded worst case and no
  search-path regression.
- **Background disk work.** The builder reads up to 1 GiB per invocation,
  throttled to at most once per minute per cache directory (tracked in a
  bounded 256-entry table). The 5-minute deadline is enforced by the
  spawning parent, not by the builder. Both the child and the deadline timer are
  unref'd — two separate unrefs, each load-bearing — so neither holds the process
  open, which also means a one-shot CLI can exit before the timer fires and leave
  a byte-bounded, not wall-clock-bounded, build running. The child is not
  `detached`: it shares the parent's process group, so a foreground terminal
  interrupt still reaches it. An orphan left behind stays safe: its `.tmp` may
  be reclaimed by another process's prune, and its rename then simply fails.
- **Disk growth.** Bounded by the per-sidecar cap, the entry count cap, the total
  byte cap and orphan pruning. At the measured 0.51% text ratio the whole store
  projects to roughly 0.5% of its raw size.

## Validation plan

- Rust unit tests: sidecar round trip plus every single-byte flip and every
  truncation rejected; entries escaping the snapshot rejected; exact offsets for
  LF, CRLF, lone CR, unterminated tail, records spanning multiple 256 KiB reads,
  and CRLF split across the exact `READ_BUF - 1` / `READ_BUF` boundary;
  first-hit retention with full extraction; non-searchable and subtype records
  skipped; hit/append/mid-line-boundary/truncate/inode-swap/in-place-rewrite
  classification; `create_new_nofollow` refusing existing files, live symlinks,
  and dangling symlinks (with mode `0600` positive control); planted symlink at
  `.qst` replaced without touching its target; oversized projections and owners
  over 64 KiB refused; a planted sidecar above the read cap refused before any
  byte is read, with an at-cap positive control; incremental 16 MiB cap abort
  writing 80-byte `QSS1` skip markers that `parse_header` refuses while
  `build-search-text` skips with 0 bytes; build budget skipping current entries
  and resuming across runs; single-file `oversize` reporting; deterministic
  mtime-desc raw-slot assignment under parallel workers; the shared
  `ProbeQueue` claim boundary (size threshold and thread count), its idle
  predicate, and that slot claiming consults the same listing-time `fans_out`
  predicate that sizes the worker pool; the shared pool-width decision widens
  to the full thread count for a fan-out run and otherwise caps at the file
  count; the `LargeProbeOutcome::Immediate` arm of the projection search loop
  returns a probe-region match and releases its probe slot without hanging.
- A Rust parity test asserts that for a diverse corpus (CJK, Greek final sigma,
  `İ`, Kelvin sign, escaped quotes, lone surrogates, `displayText`, hook context,
  subtype, multi-part, and cross-part queries) every match the raw fold reports
  survives in the projection fold, with anti-vacuity guards on the number of
  checks, hits, distinct hitting queries, and explicit cross-part hits.
- TypeScript tests: cold search answers from the legacy matcher and schedules a
  throttled, in-flight-deduplicated background build; the build spawn is not
  `detached` with `ignore` stdio, its deadline timer is unref'd, kills a stalled
  child and frees the in-flight slot so a later search can warm again, and a
  late `close` from the timed-out child does not clear the replacement build's
  in-flight slot; warm search reuses the
  projection without rewriting it (sidecar inode stability); stale-candidate
  rejection; append extension parsing only the appended region; truncation,
  same-size/same-mtime inode swap, sub-second nanosecond mtime change, and
  same-length in-place prefix rewrite all verified to rebuild (`built === 1`,
  full `extracted`); corrupt sidecar repair and warm reuse; planted symlink
  safety and `resolveSessionSearchTextCacheDir` symlink + realpath containment
  refusal; read-only no-write and no-create guarantee with trusted control;
  Unicode (including real `\u212A` Kelvin sign) and projection parity against
  the JavaScript reader; `ENOENT`-only orphan pruning with `EACCES`
  preservation, throttle, aged `.tmp` sweep, and transcript-mtime-ordered count
  and byte-cap eviction; multi-run bounded build warming past the 200-file
  ceiling; explicit `maxFiles` honored; kill switch; exit-2 text-subcommand
  fallback without retiring legacy `search-sessions`; single-file `oversize`;
  real mid-flight `AbortSignal` cancellation; secondary-runtime isolation on the
  same `chatsDir`.
- A route-level test searches an untrusted secondary workspace over HTTP and
  asserts correct results with no cache directory created, with a trusted control
  in the same test so the assertion is not vacuous.
- Existing suites must stay green: `session-search-scanner.test.ts`,
  `sessionService.search.test.ts`, `session-search-probe-deadline.test.ts`,
  `session-scanner.test.ts`, `session-scan-gate.test.ts`,
  `scripts/tests/session-scan-build.test.js`.
- Real-corpus A/B against the merge-base helper on a frozen copy of the newest 200
  transcripts, with explicit `posix_fadvise(DONTNEED)` eviction so cold is real,
  and exact match-event parity.

## Measured results

<!-- BENCH:BEGIN -->

Measured on the development host (Linux x86_64, 32 cores, 125 GiB RAM) against a
frozen copy of the 200 most recently modified transcripts of
`~/.qwen/projects/-home-shaojin-wensj-git-qwen-code/chats`: **9.972 GiB raw**.
The baseline arm is the merge-base helper (`search-sessions`); the new arm is
`search-sessions-text`. "Cold page cache" means every corpus and sidecar file was
evicted with `posix_fadvise(POSIX_FADV_DONTNEED)` immediately before the run, so
cold is real rather than inferred. Each number is a single run of one arm; the
two arms were interleaved across the two queries.

Projection size: **48.36 MiB for 9.972 GiB of transcript, a 211.2x reduction**,
with all 200 sessions cached.

Absent query (`zzqxjvabsentneedle`, 0 matches — the cold-disk bottleneck):

| Arm                                               |      ms |
| ------------------------------------------------- | ------: |
| Baseline, cold OS page cache                      |  82,053 |
| Baseline, warm OS page cache                      |     905 |
| New, no cache yet, cold page cache                |  81,275 |
| Background build, production 1 GiB budget         |   6,603 |
| Background build, remaining 181 files             |  11,564 |
| **New, cache warm, cold OS page cache**           | **287** |
| New, cache warm, warm OS page cache               |     126 |
| Append build (65.2 MB read, **258 bytes parsed**) |   1,053 |
| Search after append                               |     175 |

Once cached, a cold-disk search is **286x faster** (82,053 ms → 287 ms) because it
reads 48 MiB of projection instead of 9.97 GiB of transcript. The first search on
a cold store is unchanged (81,275 ms vs 82,053 ms). The append update parses only
the 258 appended bytes; the 65.2 MB it reads is the prefix re-hash that makes the
append safe.

Common query (`the`, 200 matches — the early-exit case):

| Arm                                       |  ms |
| ----------------------------------------- | --: |
| Baseline, cold OS page cache              | 667 |
| Baseline, warm OS page cache              |  28 |
| New, no cache yet, cold page cache        | 659 |
| New, cache warm, cold OS page cache       | 265 |
| New, cache warm, warm OS page cache       |  44 |
| Append build (65.2 MB read, 243 B parsed) | 536 |
| Search after append                       |  44 |

No cold regression (659 ms vs 667 ms). With a warm page cache the legacy matcher
is still faster for this query (28 ms vs 44 ms) because it stops at the first
match in each file while the cached path opens and stats a sidecar per session;
with a cold page cache the cached path wins (265 ms vs 667 ms). This is the
honest tradeoff: the cache pays off on the queries that are slow today.

Both queries reported `parityExact: true` — the match events (session id, cwd,
line offset, line length, file size, dev, ino) are byte-identical between the
merge-base helper, the uncached new path, the warm cached path, and the
post-append search compared against a fresh baseline run. Zero fallback events
on either arm.

<!-- BENCH:END -->

## Acceptance criteria

- The search subcommand never writes a cache file — warming happens only in the
  background, throttled builder — and a search never regresses cold-disk latency
  (including large uncached transcripts via shared tail-chunk fan-out).
- An unchanged transcript is searched from its sidecar; the sidecar is not
  rewritten and no raw transcript byte is read for the match decision.
- An appended transcript is updated by parsing only the appended region (with a
  sequential prefix re-hash), and a same-length in-place prefix rewrite that
  also grows the file forces a full rebuild.
- Truncation, inode swap, sub-second mtime change, sidecar corruption, and a
  planted symlink all recover without a wrong answer.
- A read-only runtime never creates a cache directory, sidecar or temp file, and
  never fires the builder.
- Cached results are identical to the authoritative JavaScript reader on the
  Unicode and projection corpus, and to the merge-base helper on the real corpus.
- Bounded background builds skip already-current entries and continue across
  invocations up to the cache's saturation caps (`4096` entries / `512 MiB`,
  evicting oldest transcripts first); with the cache warm, content search
  reaches sessions beyond index 200, and with the cache cold, raw scanning stays
  bounded by the legacy 200-file budget in deterministic mtime-desc order.
- Explicit `maxFiles` is honored exactly as before.
- `npm run build`, `npm run typecheck`, `npm run lint`,
  `node scripts/ts-file-size-ratchet.mjs` and the helper parity battery pass.

## Open questions

- Whether the raw-scan and build byte budgets should become configurable per
  workspace once real warm-up behavior is observed in production.
- Whether a future persistent native worker should own the projection in memory
  and skip the sidecar read entirely; that is the stage-two architecture item and
  is out of scope here.
