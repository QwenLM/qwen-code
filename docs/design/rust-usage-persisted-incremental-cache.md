# Persistent usage replay and checked tail parsing

[English](rust-usage-persisted-incremental-cache.md) | [简体中文](rust-usage-persisted-incremental-cache.zh-CN.md)

2026-12-13 · W8 · Proposed for integration after [#20131](https://github.com/QwenLM/qwen-code/pull/20131)

## Problem and scope

Process-local replay state is lost at restart. A growing transcript invalidates a whole parse, and every refresh parses the durable usage ledger again. Cache read-only live replay, not authoritative migrations. Opening a dashboard may write disposable data under the runtime root, never ledger records. There is no API migration.

## Decisions

- A private snapshot under `cache/usage-summary/usage-summary.v2.json` contains a SHA-256 line, a version/readline/time-zone header and one JSON tuple per path. Validate the checksum, schema, root, file identity and replay scope. Accept only a single-link, owner-private regular file, and only keys inside this runtime root's `projects` tree. Refuse linked cache components, use nonblocking no-follow reads and exclusive 0600 sibling creation followed by rename. Discard corrupt snapshots and clean obsolete versions and stale temporary files. A concurrent writer can replace the snapshot; a lost cache update costs work, not durable records.
- Bound the snapshot to 10,000 entries, 4 MiB per tuple and 64 MiB serialized. Prefer recent changes. Avoid writing unchanged snapshots. `QWEN_DISABLE_USAGE_SUMMARY_CACHE=1` bypasses disk reads and writes. The checksum detects corruption, not malicious changes by the owning account. Synchronous snapshot I/O and validation can stall the event loop.
- For Unix discovery, `C` includes decimal device and inode alongside size, mtime and nanosecond ctime. An unchanged signature skips transcript contents. Restoring mtime after an edit no longer suffices to hit the cache on filesystems that advance ctime. Coarse filesystem timestamps remain a limitation. Cold hydration preserves original replay order even when durable records cover a session. Each operation retains the exact prefix map sent to the helper. Discovery learns about duplicate session paths only after the manifest is built, so a residual pass reconciles the execution-ID policy in both directions before results are returned.
- On Unix an `I` hint or extra stdin columns allow a growing file to resume at a complete LF boundary. Hash **every byte** of the old prefix on the opened descriptor: sampling cannot exclude an interior rewrite followed by growth. Only new lines undergo JSON replay. Extend the verified hash through the tail. Full scans also pay an extra hash pass for eligible checkpoints. There is no constant-I/O append guarantee. Identity changes, shrinkage, hash mismatch, observed concurrent modification, fork markers in the tail, incompatible scope or ID mode, fractional inputs and unsafe sums prevent delta reuse. Preserve first-seen order, timestamps, raw counters and the 10,000-ID overflow rule. Unsupported inputs retain full replay or JS recovery.
- For `usage_record.jsonl`, retain parsed rows for at most 16 paths. Check descriptor device, inode, size, mtime and ctime at nanosecond resolution. Changes including appends reparse the file using readline and existing tolerant recovery. Do not retain failed reads or unstable snapshots.

## Acceptance and evidence

Require identical ordered results after restart, unchanged frames without transcript reads, full replay on unsafe growth, safe cache failure and ledger invalidation. Linux, cold Node processes; wall time includes replay, not Node startup. Independent copies of 531 transcripts (605,673,552 bytes) plus 5,099 durable rows returned 5,181 records in 2,625 ms initially and 1,458 / 1,468 ms after restart. Returned ledger and replay rows are independent copies; repeat ledger loads including cloning cost 226–253 ms. All hashes matched (`8556be8375c0`); 520 unchanged, seven deferred, four fallback. This is a subset, not the entire 35-day dashboard.

A separate 526.7 MiB copy without durable history took 3,671.8 ms to build and 57.7 ms to reuse across discovery modes. After 119 new rows (65,825 bytes), interleaving delta/full/full/delta gave mean delta vs full 2,635.5 vs 3,208.5 ms for explicit paths and 2,502.2 vs 3,379 ms for project discovery. All eight outputs matched (`53603884aba9`); no reliable discovery speedup. Full means this build without disk cache, not upstream. Earlier sample-only timings do not apply. Recheck on other platforms and larger mixed histories before generalizing.
