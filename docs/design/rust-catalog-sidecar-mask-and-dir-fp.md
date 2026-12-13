# Rust catalog sidecar masks and directory fingerprints (W10)

[English](rust-catalog-sidecar-mask-and-dir-fp.md) | [简体中文](rust-catalog-sidecar-mask-and-dir-fp.zh-CN.md)

2026-12-13 · Implemented; cross-platform verification pending.

## Problem and scope

A cold page of 50 sessions normally probes five metadata files per row, although the catalog already enumerated their names. Without a watcher (including macOS), thousands of individual metadata reads also compete with unrelated daemon I/O on the libuv pool. Reduce both costs without changing the session response, ordering, recency or archive ownership.

## Presence hints

During the existing `scan-catalog` directory walk, accumulate bits by ASCII-lowercased ID, without opening files. A case twin may cause an extra probe. The bits are PR (1), worktree (2), artifacts (4), goal (8) and ledger (16). Worktree snapshots also set 2, including timestamp/PID and legacy tagged variants. Zero means known absent. Unsafe IDs, fallback entries and older helpers provide no hint.

Only the daemon catalog requests `includeSidecarMask`. A weak map keyed by summary identity keeps `sidecarMask` off the wire. Use it only under a healthy watcher for that snapshot. Preserve worktree revalidation for existing projections. Row, worktree and transcript/title events discard the hint; worktree events retain the previous projection for torn reads. Buffer up to 256 dirty IDs during cold scans, then invalidate all hints on overflow. Reconciliation without IDs clears all hints. New incremental rows have no hint. The 15-second row watchdog also drops the hint on expiry so silent watcher misses can recover. Until an event or revalidation, the filesystem is not an atomic snapshot.

A snapshot filename is ambiguous: the producer keys its bit under the full prefix, the timestamp/PID-stripped stem and the first-dot stem, so a legacy `<id>.<tag>.worktree-snapshot.*` and a dotted ID are both covered. The watcher therefore discards the hint for every one of those ids. Extra invalidation only costs a probe; a missed one would keep a stale bit until the watchdog.

## Directory fingerprints

At 64 relevant files by default (`QWEN_DIR_FINGERPRINT_MIN_FILES`), use `dir-fingerprint` for capture and full verification with the standard predicate only. Capture still reads names to check the threshold; verification uses the previous count. Settled unchanged clocks without forced verification retain the JS names-only check.

Follow the directory with `stat`, but use parallel `lstat` for `.jsonl` except `.ledger.jsonl`, plus `.title.json`. Return directory device, inode and clocks, and tuples of name, inode, size and clocks. Convert seconds and nanoseconds separately to milliseconds as in Node. Preserve `missing`, `stat_failed` and `oversized` (above 50,000) states. Non-UTF-8 names and non-Unix builds report `unsupported`. Unavailable helpers, unsupported output or execution failure use JS; cancellation still propagates. Process launch and JSON parsing may outweigh savings on small directories.

Relevance is decided on raw filename bytes before any UTF-8 validation, mirroring the JS predicate exactly, so one badly encoded unrelated name cannot disable the offload for the whole directory. A malformed payload is rejected without retiring the helper. The helper path is resolved once per target and memoised while it exists; the disable flag stays a live per-call read, and a missing helper is still retried so an update can adopt it.

## Acceptance

- Check each bit separately, an empty row, new PR and worktree files, mid-scan writes, watchdog expiry, watcher failure and missing masks. Compare real 50-row outputs and file opens with and without hints.
- Compare native stamps against Node, including dangling symlinks. Verify append, create, deletion, directory replacement, custom predicates and helper fallback. Confirm full native verification avoids JS file stats.
- Run Rust tests, check all five targets including Windows, and compare vendored digests and rebuilt behavior. Record alternating A/B measurements and platform limitations in the PR.
