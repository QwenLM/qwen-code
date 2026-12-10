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
- Update a grown transcript by reading only the appended region.
- Never produce a false negative or a false positive relative to the
  authoritative TypeScript search.
- Never write cache files on a read-only runtime.
- Never make a search slower than it is today, including the first search on a
  cold store.
- Expand content-search coverage beyond 200 sessions without making the worst
  case colder or slower than today.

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
  as a detached, throttled, byte-bounded background task after a successful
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

For each candidate, in the same mtime-desc / name-asc order as `search-sessions`:

1. Open the transcript with `open_regular_nofollow` and stat it. No byte is read.
2. If a sidecar exists and its `dev`/`ino`/`size`/`mtime_secs`/`mtime_nanos` all
   equal the transcript's, search its entries and report the first match. The
   reported `lineOffset`/`lineLength` are confirmed by the existing TypeScript
   `readAndConfirmMatchedLine`, exactly as for `search-sessions`.
3. Otherwise consume one raw-scan slot and answer with `scan_one_search_file`.
   When the slots are exhausted the remaining uncached files are skipped, which
   is exactly today's truncation behavior.

Because step 3 is the unchanged legacy matcher, a cold search costs what it costs
today — including the O(1) discard of a non-matching giant line and the
early-exit before a glued line.

### Builder path

`build-search-text` walks the same ordered candidates and classifies each:

| Condition                                                                                                                      | Action                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| `dev`/`ino`/`size`/`mtime` all equal                                                                                           | Nothing to do.                                                                      |
| `dev`/`ino` equal, `size` grew, byte at `cachedSize-1` is a line break, and `sha256([0, cachedSize))` equals the stored digest | Extract only `[cachedSize, size)`, extend the retained entries, rewrite atomically. |
| anything else (missing, truncated, replaced, inode swap, rewritten prefix, corrupt sidecar)                                    | Rebuild from the raw transcript.                                                    |

The append check re-hashes the cached prefix. That is a sequential
memory-bandwidth pass with no JSON parsing, and the live hasher is carried into
the extraction so the new prefix digest costs no second pass. Skipping it would
let an in-place rewrite that also grows the file serve stale text, which is a
false negative.

A file holding a line the projection cannot represent — glued objects, a
depth-limited record, or a line over `MAX_SEARCH_LINE_BYTES` (64 MiB) — is left
uncached, so the legacy matcher keeps answering it.

The build is bounded twice: `--max-files` candidates and `--max-bytes` of raw
transcript (default 1 GiB). A whole file's size is reserved before it is read, so
the budget is never overshot by a partially-read large transcript. Later
invocations continue where the budget stopped.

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
  name, then `rename`. A planted symlink is replaced, never written through.
  `O_NOFOLLOW` is taken from `platform.rs` because its value differs on arm64
  Linux.
- Sidecars above 16 MiB are not cached; the raw scan stays correct.
- TypeScript prunes best-effort after a successful cached search, throttled to
  once per 5 minutes per directory: entries whose transcript is gone are removed,
  then oldest-first eviction enforces 4096 entries and 512 MiB total.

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

- cold, the worst case is exactly today's work — at most 200 raw transcript scans;
- as the background builder warms the cache, each search reaches deeper, until
  all sessions are covered;
- the JavaScript fallback and the legacy native path keep the 200-file slice, so
  a disabled or unavailable helper never turns into an unbounded scan.

`AbortSignal` is honored throughout: the existing helper watchdog, the in-order
emission merge, and the mid-loop yields are unchanged. The detached builder has
its own deadline and never inherits the caller's signal, so a cancelled request
cannot cancel it and it cannot outlive its budget.

## Design decisions and rationale

- **Build off the request path.** Extracting every searchable line is strictly
  more work than a matcher that stops at the first hit. Measured on the real
  corpus, folding a common query's 200 files costs ~91 s while the legacy matcher
  answers it in ~0.7 s. Doing that work inside the search would be a severe
  regression, so the builder is detached, throttled and byte-bounded instead.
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
- The existing parity harnesses pin "one native search spawn per search". They now
  scope that count to the search subcommands, because the detached builder is a
  separate background spawn with its own suite.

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
- **Background disk work.** The builder reads up to 1 GiB per invocation, at most
  once per minute per cache directory, with a 5-minute deadline. It is unref'd so
  it never holds the process open.
- **Disk growth.** Bounded by the per-sidecar cap, the entry count cap, the total
  byte cap and orphan pruning. At the measured 0.51% text ratio the whole store
  projects to roughly 0.5% of its raw size.

## Validation plan

- Rust unit tests: sidecar round trip plus every single-byte flip and every
  truncation rejected; entries escaping the snapshot rejected; exact offsets for
  LF, CRLF, lone CR and an unterminated tail; first-hit retention with full
  extraction; non-searchable and subtype records skipped; hit/append/truncate/
  inode-swap/in-place-rewrite classification; planted symlink replaced without
  touching its target; oversized projection not cached.
- A Rust parity test asserts that for a diverse corpus (CJK, Greek final sigma,
  `İ`, Kelvin sign, escaped quotes, lone surrogates, `displayText`, hook context,
  subtype, multi-part) every match the raw fold reports survives in the projection
  fold, with anti-vacuity guards on the number of checks, hits and distinct
  hitting queries.
- TypeScript tests: cold search answers from the legacy matcher and schedules a
  build; warm search reuses the projection without rewriting it (sidecar inode
  stability); stale-candidate rejection; append extension reading only the
  appended region; truncation, replacement and in-place prefix rewrite; corrupt
  sidecar recovery; planted symlink safety; read-only no-write and no-create
  guarantee; Unicode and projection parity against the JavaScript reader; orphan
  pruning, throttle and cap eviction; coverage past the 200-file ceiling; explicit
  `maxFiles` honored; kill switch; raw-scan and build byte budgets; abort;
  secondary-runtime isolation.
- A route-level test searches an untrusted secondary workspace over HTTP and
  asserts correct results with no cache directory created, with a trusted control
  in the same test so the assertion is not vacuous.
- Existing suites must stay green: `session-search-scanner.test.ts`,
  `sessionService.search.test.ts`, `session-search-probe-deadline.test.ts`,
  `session-scanner.test.ts`.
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

- A search never writes a cache file, and never costs more than the legacy search
  on a cold store.
- An unchanged transcript is searched from its sidecar; the sidecar is not
  rewritten and no raw transcript byte is read for the match decision.
- An appended transcript is updated from the appended region only, and an
  in-place prefix rewrite that also grows the file forces a rebuild.
- Truncation, replacement, inode swap, sidecar corruption and a planted symlink
  all recover without a wrong answer.
- A read-only runtime never creates a cache directory, sidecar or temp file, and
  never fires the builder.
- Cached results are identical to the authoritative JavaScript reader on the
  Unicode and projection corpus, and to the merge-base helper on the real corpus.
- With the cache warm, content search reaches sessions beyond index 200; with the
  cache cold, raw scanning stays bounded by the legacy 200-file budget.
- Explicit `maxFiles` is honored exactly as before.
- `npm run build`, `npm run typecheck`, `npm run lint`,
  `node scripts/ts-file-size-ratchet.mjs` and the helper parity battery pass.

## Open questions

- Whether the raw-scan and build byte budgets should become configurable per
  workspace once real warm-up behavior is observed in production.
- Whether a future persistent native worker should own the projection in memory
  and skip the sidecar read entirely; that is the stage-two architecture item and
  is out of scope here.
