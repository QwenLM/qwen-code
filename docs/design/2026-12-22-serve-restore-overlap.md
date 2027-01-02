# Serve cold restore and the first return to a large session

[English](2026-12-22-serve-restore-overlap.md) | [简体中文](2026-12-22-serve-restore-overlap.zh-CN.md)

## Problem and scope

This local follow-up to #21843 targets same-host Serve loads. The daemon normally
waits for the ACP restore before scanning an uncached transcript for the last
user prompt. The child can be building a full index at the same time. If a user
returns immediately, the daemon can miss the pending index and scan the file
again. In-process access tracking cannot close that gap across processes.
Managed restores, client rendering and wire formats are outside this change.

## Decisions

1. Start the read-only Rust prompt-time scan alongside local ACP load when a
   cold candidate meets the existing threshold and the shared transcript
   semaphore is idle. Reserve one permit until the scan settles. Cancel it on
   restore failure. Read recency, check ownership and publish timeline metadata
   after restore as usual. Reject a stale prefetch through the existing batch
   identity and limit checks and allow the normal Rust path to try again.
2. For an eligible Serve child restoring an unfiltered recent page, publish
   the selected UUIDs, offsets and replay metadata through the persisted index
   cache. The body is capped at 256 KiB and excludes message bodies. Use
   `<digest>.page.v4.json` so an orphan is subject to normal eviction.
   Only reuse an exact snapshot and matching page limits for an unanchored
   backward read. Verify the opened file identity again. A missing or damaged
   selection falls back to normal selection.
3. Keep the full-index warm for other pages and later edits. Use the same
   publish lock for both files and remove the temporary selection when the
   full index for the current snapshot is published. Respect the existing
   persistence opt-out and reader trust settings.

## Trade-offs and validation

Prefetch overlaps work and can use spare CPU. The temporary page adds one
small write. A changed file, different request, disabled persistence or a busy
scanner can reduce the benefit. Compare the parent, #21843 and this patch with
two 100 MiB transcripts, opening A and B then switching five times. Check
immediate and spaced requests, changed limits, per-request scan counts, total
HTTP time and ordered message payloads. Test failed restore cancellation,
cache damage, replacement, append, opt-out, and full-index cleanup. Accept the
change if it reduces aggregate local latency and avoids repeated selection on
matching warm-up reads without changing message payloads. Measure browser
latency separately before drawing conclusions about UI speed.
