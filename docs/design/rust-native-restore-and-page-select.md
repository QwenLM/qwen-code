# Native cold restore and transcript page selection (W9)

[English](rust-native-restore-and-page-select.md) | [简体中文](rust-native-restore-and-page-select.zh-CN.md)

Status: implemented, pending cross-platform verification (2026-12-13).

## Problem and scope

The daemon spent 22.7% of observed request time loading sessions and 3.0% fetching transcripts. Even a 50-record cold page sent tens of MiB of pruned JSON to Node for parsing and indexing. W9 targets local cold reads, not managed journals, turn indexes, or the transport. The public response and cursor formats stay unchanged.

## Selection and ownership

The reader keeps cursor authentication and snapshot checks. Existing memory hits, pending builds, extendable bases and eligible on-disk index files take precedence. Even a stale disk file can defer selection to the existing lookup. Snapshots below 2 MiB (`QWEN_TRANSCRIPT_SELECT_MIN_BYTES`), above 1 GiB, or with less than the full 512 MiB index admission budget stay on the old path. `QWEN_DISABLE_RUST_TRANSCRIPT_SELECT=1` disables only selection; the scanner and transcript-index kill switches also apply.

`select-restore` and `select-transcript-page` share the build semaphore with indexing. Rust opens a regular file without following symlinks, checks identity and length, and scans only the frozen prefix. Unix workers split at LF boundaries from 4 MiB onward. Merging in physical order preserves fragment order, the active parent chain, gaps, side-task boundaries and checkpoint resolution. Page selection respects cursor, before/at anchors, turn expansion, tool pairing and byte budgets. Node validates navigation anchors.

Restore selects model history from the last compression, pending notifications, metadata including the last assistant, goals, active artifacts, sources, file history, telemetry and replay. The v1 manifest packs ordered UUIDs, role bits and segment offsets/lengths alongside folded turn state. Non-lifecycle telemetry is part of the result: restore can require thousands of reads, not just the replay window. Node reads up to 16 records or 32 MiB of pending record bytes concurrently, whichever binds first, processes fragments sequentially per UUID, checks record ownership and dispatches in order. Restore checks the first record and final snapshot signature.

## Tradeoffs and fallback

Selection does not populate the full index, so subsequent cold pages rescan the prefix. Native memory scales with physical records; concurrent reads are bounded by both count and bytes, so a batch of maximum-size lines cannot hold 16 buffers at once. The 32 MiB stdout cap and inactivity watchdog bound helper output and stalls. Unsupported helpers, managed headers, malformed or oversized lines, unknown subtypes and prompt reconciliation defer to the existing reader. A replay budget rejection remains an error. No new persistent format is introduced.

Side-record reads (`readSessionSources`, `readGeneratedUiStates`) still need the full index, so the first such read after a native cold restore builds it and streams the snapshot once; later reads reuse the warm index. In production these readers are bound only for trusted Managed parents, whose journals carry a Managed header and therefore fall back to the legacy restore, so the extra read is not on the daemon's local session-load path.

## Verification and acceptance

Require full output equality, no fallback on supported samples, no full index retention, and matching vendored binaries. Exercise forks, compression, fragment aggregation, metadata, signed cursors, anchors and fallback in dual-track tests. Compare single-thread and parallel outputs with an independently rebuilt helper. Run Rust tests and cross-target checks, build, typecheck, reader suites and size gates before merge.

Linux x64, Node 26.12.1, cold ABBA (two runs per arm, median milliseconds; maximum observed heap growth in MiB across both runs, 2 ms sampling plus completion, not RSS). Disk caching disabled, index reset and GC before each call. The second copy uses the first 83,490 LF-delimited records (193,615,301 bytes). Each run checked the actual helper command, counted stdout bytes and compared the full result to the first baseline. Shared-host timings are illustrative, not HTTP latency guarantees.

| MiB    | Request     | ms before → after | Bytes before → after | Heap MiB before → after |
| ------ | ----------- | ----------------- | -------------------- | ----------------------- |
| 526.73 | recent 50   | 8486.5 → 2232.5   | 22512119 → 400727    | 63.2 → 36.6             |
| 526.73 | backward 50 | 6637.7 → 1168.8   | 22512119 → 5245      | 54.5 → 6.4              |
| 184.65 | recent 50   | 10259.1 → 2713.3  | 43954490 → 1037096   | 111.7 → 46.1            |
| 184.65 | backward 50 | 7778.8 → 1127.7   | 43954490 → 6001      | 90.2 → 3.7              |

Live `qwen serve` over loopback, isolated home and workspace, transcript copied in after the runtime became ready so the first read is cold. Both arms returned 200 with byte-identical replay events for the first page and the cursor page. A counting wrapper proved the native arm ran `select-transcript-page` while the kill-switch arm ran `prune-transcript`.

| Corpus MiB | Cold page ms before → after | Cursor page ms before → after |
| ---------- | --------------------------- | ----------------------------- |
| 525.12     | 4476.4 → 289.2              | 92.6 → 242.6                  |
| 181.22     | 3642.7 → 299.0              | 58.5 → 268.3                  |

Measured at head `1878440891d2`. The cursor page is the cost of not retaining an index: the legacy arm reuses its warm index while the native arm rescans the prefix. Two pages still favour native overall; browsing many pages of one huge transcript can favour the legacy track. Sizes differ from the reader table because the fixture rewrites each record's workspace field.
