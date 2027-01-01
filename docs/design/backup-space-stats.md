# Logical backup space

[English](backup-space-stats.md) | [简体中文](backup-space-stats.zh-CN.md)

## Contract

`qwen backup list` shows counts, not sizes. Keep its array and warnings unchanged. Only `list --stats` in `backup.ts` selects a strict report: `snapshotCount`, `totalLogicalBytes`, `dataBlocksVerified: false` and `snapshots`. Each row adds `logicalBytes` and signed `growthBytes` to the usual fields. Order by creation time (UTC milliseconds), then ID. Growth compares adjacent full snapshots; the first has `null`. Empty repositories return zero counts and bytes with no rows.

## Implementation and limits

`engine.ts` enumerates distinct IDs and authenticates each manifest once. Sum plaintext file lengths (v1 ≤ 256 MiB, v2 ≤ 1 TiB); `space-stats.ts` counts repeated content in every snapshot and rejects totals above `Number.MAX_SAFE_INTEGER`. A bad or missing listed manifest or failed page aborts without a partial report. Enumeration is not an atomic inventory. Unpublished objects are invisible and missing blocks are undetected. No block reads, writes, cleanup, physical usage or OSS billing estimates.

## Acceptance

Use synthetic directory and mock OSS tests plus the offline CLI bundle. Check default compatibility, empty and shrinking histories, ties, safe integer limits, strict failure and GET-only metadata access. No open decisions.
