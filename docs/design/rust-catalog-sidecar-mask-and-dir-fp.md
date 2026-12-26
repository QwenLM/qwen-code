# Rust catalog sidecar masks and directory fingerprints (W10)

[English](rust-catalog-sidecar-mask-and-dir-fp.md) | [简体中文](rust-catalog-sidecar-mask-and-dir-fp.zh-CN.md)

2026-12-13 · Merged in #20214 (`39b45a303806`). The follow-up section below is delivered by #20294.

## Problem and scope

A cold page of 50 sessions normally probes five metadata files per row, although the catalog already enumerated their names. Without a watcher (including macOS), thousands of individual metadata reads also compete with unrelated daemon I/O on the libuv pool. Reduce both costs without changing the session response, ordering, recency or archive ownership.

## Presence hints

During the existing `scan-catalog` directory walk, accumulate bits by ASCII-lowercased ID, without opening files. A case twin may cause an extra probe. The bits are PR (1), worktree (2), artifacts (4), goal (8) and ledger (16). Worktree snapshots also set 2, including timestamp/PID and legacy tagged variants. Zero means known absent. Unsafe IDs, fallback entries and older helpers provide no hint.

Only the daemon catalog requests `includeSidecarMask`. A weak map keyed by summary identity keeps `sidecarMask` off the wire. Use it only under a healthy watcher for that snapshot. Preserve worktree revalidation for existing projections. Row, worktree and transcript/title events discard the hint; worktree events retain the previous projection for torn reads. Buffer up to 256 dirty IDs during cold scans, then invalidate all hints on overflow. Reconciliation without IDs clears all hints. New incremental rows have no hint. The 15-second row watchdog also drops the hint on expiry so silent watcher misses can recover. Until an event or revalidation, the filesystem is not an atomic snapshot.

A snapshot filename is ambiguous: the producer keys its bit under the full prefix, the timestamp/PID-stripped stem and the first-dot stem, so a legacy `<id>.<tag>.worktree-snapshot.*` and a dotted ID are both covered. The watcher therefore discards the hint for every one of those ids. Extra invalidation only costs a probe; a missed one would keep a stale bit until the watchdog.

## Directory fingerprints

At 2048 relevant files by default (`QWEN_DIR_FINGERPRINT_MIN_FILES`), use `dir-fingerprint` for capture and full verification with the standard predicate only. Capture still reads names to check the threshold; verification uses the previous count. Settled unchanged clocks without forced verification retain the JS names-only check.

Follow the directory with `stat`, but use parallel `lstat` for `.jsonl` except `.ledger.jsonl`, plus `.title.json`. Return directory device, inode and clocks, and tuples of name, inode, size and clocks. Convert seconds and nanoseconds separately to milliseconds as in Node. Preserve `missing`, `stat_failed` and `oversized` (above 50,000) states. Non-UTF-8 names and non-Unix builds report `unsupported`. Unavailable helpers, unsupported output or execution failure use JS; cancellation still propagates. Process launch and JSON parsing may outweigh savings on small directories.

Relevance is decided on raw filename bytes before any UTF-8 validation, mirroring the JS predicate exactly, so one badly encoded unrelated name cannot disable the offload for the whole directory. A malformed payload is rejected without retiring the helper. The helper path is resolved once per target and memoised while it exists; the disable flag stays a live per-call read, and a missing helper is still retried so an update can adopt it.

## Follow-up after merge

Four non-blocking review notes landed just before the merge and are addressed here, together with the fixture and guard gaps found while auditing the merge of current `main` and the independent verification rounds.

**Streamed payload.** A single JSON array forced one synchronous parse of up to 50,000 tuples plus the object and `Map` rebuild, blocking the event loop for the whole capture, where the JS track it replaced yielded between batches of 16. `dir-fingerprint` now emits NDJSON: a header carrying `entryCount`, then one tuple per line. The consumer parses the header, then entries in batches of 2,000, yielding a macrotask between batches so unrelated HTTP/SSE work and timers still run. A pre-streaming single-array payload has no `entryCount` and is rejected, so an older external helper falls back to JS instead of being half-read. Count drift, a truncated tuple and trailing non-empty lines are rejected too. Cancellation is checked between batches: a case aborts while a 5,000-entry payload is mid-parse and pins the rejection with the signal's reason, then captures again to pin that the helper stays usable. The admission slot is settled in the exec callback before parsing starts, so that second capture guards against unrelated breakage; it is not evidence that the abort released a slot.

**Remembered `unsupported`.** A non-UTF-8 catalog-relevant name makes the helper report `unsupported` deterministically, and nothing used to remember it, so every capture and full verify re-spawned and re-enumerated only to discard the result. The outcome is now cached per directory identity _and_ directory clocks, so a create, rename or delete retries immediately while an unchanged directory skips the spawn. Other kinds are not cached. The cache holds 256 entries and evicts the oldest, which a case pins by pushing 257 distinct directory states through it: the oldest must spawn again while the second-oldest and the newest stay remembered, so neither the capacity nor the eviction order can drift unnoticed.

**Predicate agreement.** The relevance predicate exists in TypeScript and Rust. The helper parity lane has no built TypeScript, so it must not grow a third hand-synced copy; it keeps comparing committed against rebuilt output and checks `entryCount` against the emitted line count. Agreement between the helper and the _live exported_ JS predicate is pinned in the CLI suite over a generated filename matrix covering every sidecar suffix, dotted and quoted and spaced and non-ASCII stems, and an extensionless name.

**Threshold corrected.** The merged default of 64 relevant files was a regression, not just an unmeasured guess. Interleaved capture measurements (median of 9–15 AB/BA rounds, three directory entries per relevant file, warm cache) show the helper's fixed ~3ms spawn plus second enumeration losing badly at the small end:

| Relevant files | JS ms         | Rust ms       | Rust speedup  |
| -------------- | ------------- | ------------- | ------------- |
| 32             | 0.69          | 2.96          | 0.23x         |
| 64             | 0.87          | 3.11          | 0.28x         |
| 128            | 1.58          | 3.62          | 0.44x         |
| 256            | 3.37          | 4.59          | 0.73x         |
| 2048           | 28.87 / 30.84 | 21.57 / 20.55 | 1.34x / 1.50x |
| 4096           | 57.20         | 28.96         | 1.98x         |

The default is now **2048**, the smallest count where the offload won in every run on a quiet host (1.17x, 9/9; the independent verification lane measured 1.16x, 5/5 on arm64). The crossover is load-sensitive, so the condition belongs to the result: under heavy parallel load on the same 32-core machine (load1 ≈ 51) the measured speedups were 64 → 0.09x (0/9 rounds), 256 → 0.28x (0/9), 512 → 0.44x (1/9), 1024 → 0.60x (0/9), 1536 → 0.96x (2/9), 2048 → 1.09x (5/9) and 4096 → 1.43x (8/9). A counting wrapper around the real binary proved the JS arm spawned 0 and the Rust arm 1 at every count, and both arms returned identical relevant-name sets, so neither arm was vacuous. Two things hold under every condition measured: 64 loses in every round (0.09x–0.31x across three runs, quiet and loaded), and nothing in the 512–1536 band wins consistently, so the default sits above that band rather than on it. Under load the consistent crossover moves towards 4096 and 2048 is roughly parity; the default is a tuning choice, not a correctness boundary. Operators can still lower or raise `QWEN_DIR_FINGERPRINT_MIN_FILES`. The large-directory win the slice targets is unchanged.

Re-measured after merging current `main` (which adds the W11 persistent worker), with real UUID-shaped session filenames and the same interleaved method: 64 → 0.22x, 256 → 0.56x, 2048 → 1.36x, 4096 → 1.50x. A factor isolation over filename shape (short vs real UUID) and per-call scanner-cache reset kept 2048 winning in all four combinations (1.32x–1.62x) and 64 losing in all four (0.19x–0.36x), so the crossover is not an artifact of either factor. `dir-fingerprint` is not worker-multiplexed, so the persistent worker does not change its framing.

**Fixtures that had stopped discriminating.** Raising the default to 2048 put it above both counts in the offload-gate fixture, so a gate keyed on all directory entries instead of relevant names passed unchanged; the fixture now pins the threshold between the two counts and that mutation is killed. The negative-cache retry fixture assumed a create always advances the directory stamp, but these clocks are coarse and only advance on modification, so a create landing in the same tick as the cached stat left the stamp unchanged forever and the assertion was a coin flip; it now creates until the stamp actually moves. The predicate matrix additionally pins that no JS `lstat` ran, so a helper fallback cannot silently turn it into a JS-vs-JS tautology.

One guard is deliberately redundant rather than unpinned. Requiring the header line to end in a newline cannot change any outcome: with no newline in the payload the tuple cursor starts at 0, so the trailing-output check inspects the whole payload, which necessarily contains the non-whitespace header and is rejected. Driving 43 structured payloads (every kind × terminator × entry count, including legacy-array, truncated and CR-only shapes) and 120 randomized newline-free payloads through the clean and the mutated consumer gave identical outcomes on all 163, with positive controls at 2 and 2001 entries proving the probe reaches the parse loop and crosses a batch boundary. The check stays as a cheap early exit; it is an equivalent mutant, not a coverage gap.

## Acceptance

- Check each bit separately, an empty row, new PR and worktree files, mid-scan writes, watchdog expiry, watcher failure and missing masks. Compare real 50-row outputs and file opens with and without hints.
- Compare native stamps against Node, including dangling symlinks. Verify append, create, deletion, directory replacement, custom predicates and helper fallback. Confirm full native verification avoids JS file stats.
- Run Rust tests, check all five targets including Windows, and compare vendored digests and rebuilt behavior. Record alternating A/B measurements and platform limitations in the PR.
