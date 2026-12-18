# Daemon Turn-Hooks Compact Projection, Telemetry Sidecar Cache, and Bounded Index Persistence

[English](2026-12-18-daemon-transcript-hooks-index-cache-perf.md) | [简体中文](2026-12-18-daemon-transcript-hooks-index-cache-perf.zh-CN.md)

Status: Implemented and locally verified (base `812d5fc9092e`, slice head `eb56a7e6d96c`, integrated A/B `05ab03514824`).

## Problem Statement

Production profiling of a 4.9-hour `v0.30.6` daemon revealed four interacting transcript-index bottlenecks:

1. `GET /workspaces/:ws/session/:id/turns/:promptId/hooks` took **8,229ms** on an 832 MiB transcript (and **5,445ms** on another large session). In `session-transcript-telemetry.ts`, `readProjectedHookTurn` bypassed and refused to populate the projection hook-turn cache whenever `.telemetry.json` contained any `hook_lifecycle` record for that turn, and unconditionally invoked `loadFullIndex()` solely to read `deletedTelemetry` and `runtimeUuids` — defeating the compact `.v4.proj.json` projection.
2. Active `.telemetry.json` sidecars grew to 1.4–3.5 MiB and were re-read from byte 0 with full `readline + JSON.parse` on every request without caching.
3. `configureSessionTranscriptIndexCacheLimits` was called only in ACP child processes (`16 MiB / 64 MiB`), never in the main daemon process, leaving the daemon with default `64 MiB / 256 MiB` estimates (~450–600 MiB real V8 heap; live daemon `heapUsed` reached 589–742 MiB while all 31 active `eventRing` buffers totaled 30.5 MiB).
4. `session-transcript-reader.ts` synchronously awaited full `.v4.json` (up to 11 MiB) and `.v4.proj.json` atomic writes on the HTTP read critical path after every incremental append, contributing to **10.5 GiB** of disk writes over 4.9 hours and P95 latency spikes on `/transcript` (401ms) and `/turn-index` (515ms).

## Goals and Non-Goals

### Goals

- Serve `readProjectedHookTurn` with sidecar `hook_lifecycle` records directly from `CompactTurnHookProjection` with **0 calls to `loadFullIndex()`** on the steady path, preserving exact deletion and active-branch filtering semantics.
- Add a bounded incremental `(dev, ino, parsedBytes)` LRU cache for `.telemetry.json` sidecars with per-file serialization and torn-tail immunity.
- Explicitly bound the main daemon process's `indexCache` limits according to host memory budget without polluting the pre-listen fast-path bundle.
- Coalesce and debounce `.v4.json` / `.v4.proj.json` disk writes off the HTTP read path while preserving synchronous writes for short-lived CLI commands and flushing cleanly on daemon shutdown.

### Non-Goals

- Changing the `.jsonl` transcript or `.telemetry.json` on-disk record schema.
- Weakening deletion filtering or archival integrity checks for sidecar telemetry records.

## Proposed Design

### 1. Projection-Embedded Telemetry Filter (`session-transcript-projection-telemetry-filter.ts`)

- Extend `CompactTurnHookProjection` with a compact optional `telemetryFilter` payload (disk key `tf`, encoding active UUIDs, `deletedTelemetry`, `linearAllPhysicalActive`, and anchor UUIDs). Legacy `.v4.proj.json` files without `tf` safely fall back to `loadFullIndex()`.
- Key the in-memory `hookTurns` cache on both transcript identity and sidecar stat signature so cached hook turns are reused when neither transcript nor sidecar changed.

### 2. Bounded Incremental `.telemetry.json` Cache (`session-telemetry-sidecar.ts`)

- Maintain a bounded LRU cache (64 entries, <=8 MiB/file, <=16 MiB/entry, <=24 MiB total estimated) keyed by file path and `(dev, ino, size, mtimeMs, ctimeMs)`.
- On append-only growth, validate 64-byte head/tail fingerprints before reading only the appended tail and advance `parsedBytes` strictly to the last complete `\n`. Truncation, inode swap, mtime regression, or in-place overwrite triggers a full reload.
- Serialize concurrent incremental reads per file via `inFlightSidecarLoads` and maintain an O(1) `promptId` hook index, invalidating proactively on write/delete/move.

### 3. Main Daemon `indexCache` Budget (`run-qwen-serve.ts`)

- In deferred runtime loading (`loadServeRuntimeModules`), call `configureSessionTranscriptIndexCacheLimits` (`32 MiB / 64 MiB` on normal hosts, `16 MiB / 32 MiB` under `<=1024 MiB` or `insufficientMemory`, plus `persistedWriteDebounceMs: 5_000`) and flush pending writes during daemon shutdown via `flushPersistedTranscriptIndexWrites()`.

### 4. Coalesced Debounced Index Persistence (`session-transcript-persist-scheduler.ts`)

- Schedule `.v4.json` and `.v4.proj.json` persistence per `(runtimeBaseDir, filePath)` slot, keeping only the latest/largest snapshot, serializing single-flight writes, enforcing `maxWait = 4 * debounceMs` against starvation, `.unref()`-ing timers, and degrading silently on write failures. Default `debounceMs = 0` preserves synchronous CLI behavior.

## Design Decisions, Constraints, and Risks

- **Backward compatibility**: Older `.v4.proj.json` files without `tf` fall back cleanly to `loadFullIndex()` rather than misfiltering deleted turns.
- **Fast-path bundle hygiene**: Configuring limits inside `loadServeRuntimeModules` keeps `scripts/tests/serve-fast-path-bundle-check.test.js` green.
- **File size ratchet**: `session-transcript-reader.ts` (+26 < +30 hard cap) and `run-qwen-serve.ts` (+19 < +30 hard cap) stay within limits; `session-transcript-turn-projection.ts` (+96) emits one non-blocking Advisory.

## Validation Plan and Acceptance Criteria

- Unit tests: 11 `packages/core` suites (483/483 passed) + 4 `packages/cli` suites (20/20 passed) + 2 meta-test suites (52/52 passed), covering 0-call `loadFullIndex()` with sidecar hooks and deletions, incremental `.telemetry.json` append/truncate/swap, debounced persistence coalescing and shutdown flush, and daemon `indexCache` cap configuration.
- Packaged Daemon A/B (integrated `05ab03514824` vs base `812d5fc9092e`, 35 MiB `.jsonl` + 2 MiB `.telemetry.json` cold restart with only `.v4.proj.json` on disk): `GET .../turns/:id/hooks` `200 OK` drops from `435.4ms` to `72.8ms` (6.0× faster), warm hits from `23.6/16.2ms` to `6.9/7.1ms` (3.4×), and `.v4.json` full-index rebuilds drop from `1` to `0`.

## Follow-up Work

- Extract cohesive helpers out of `session-transcript-turn-projection.ts` if further changes touch it, to clear the non-blocking Advisory.
