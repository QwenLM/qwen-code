# Reusing a cold transcript build for turn navigation

[English](transcript-warm-coordination.md) | [简体中文](transcript-warm-coordination.zh-CN.md)

## Problem and scope

After a native restore, the ACP process can build a full index and publish a compact turn projection. Serve has a separate in-memory cache. A live navigation request that arrives before publication can start a second scan of the same bytes, competing with the next restore. Waiting for a sources request is unreliable because it can finish from memory before publication.

The goal is to avoid this duplicate work while preserving navigation, snapshot validation and the existing cold fallback. This does not serialize unrelated restores, change the persisted format or guarantee a single writer.

## Protocol

- A cold build following native selection advertises work only when it can publish directly to disk. A queued warm, an incremental build, a cache hit or a writer with debounced persistence makes no promise about publication. A reader can still join another process when its own writes are debounced.
- The advisory marker lives in the runtime's transcript cache. Its name hashes the transcript path, device, inode, byte length and modification timestamp and includes the cache version. It uses the existing atomic owner record and a distinct lock name so it never blocks cache publication. Only its owner removes it, including on errors.
- A live, disk-eligible turn request without a memory base checks for an active build before taking a build permit. An existing projection goes through the regular lookup immediately. Otherwise the shared request waits at most 6.5 seconds, checking for completion every 30 ms. Frozen requests skip the wait. Cancelling the last waiter leaves the producer alone.
- A missing, unsafe, stale or failed marker falls through. The reader always uses the ordinary cache, budget and snapshot checks. A marker contains no transcript data and cannot establish a cache hit.

## Tradeoffs and verification

A failed or slow producer can delay navigation up to the wait budget. A request that beats the marker, encounters an existing stale projection or times out can still scan independently. No global flush or additional work queue is needed.

Use two processes with one isolated runtime. Start a cold native restore and request turn navigation during its index build. Expect the original turns, one full build and a validated projection hit. Check cancellation, failed publication, changed snapshots, disabled persistence and frozen cursors. Compare repeated alternating loads using the same synthetic inputs and a fresh runtime per round.
