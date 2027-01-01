# Native cold restore and transcript page selection (W9)

[English](rust-native-restore-and-page-select.md) | [简体中文](rust-native-restore-and-page-select.zh-CN.md)

Status: merged in #20210 (2026-12-13). Attribution-sidecar precedence, helper segment bounds and the remaining review items are carried by #20287; native Windows execution is uncovered, and macOS runs natively only on the CI arm64-darwin runner.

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

Linux x64, Node 26.12.1, head `40541a9fbf66`. Cold ABBA, two runs per arm, mean milliseconds; maximum observed heap growth in MiB across both runs, sampled every 2 ms and at completion, not RSS. Disk caching disabled, index reset and GC before each call. The second copy uses the first 83,490 LF-delimited records. Each run checked the actual helper command and compared the full result to the other track. The legacy arm's helper output is the pruned index; the byte column is the native manifest only. Shared-host timings are illustrative, not HTTP latency guarantees.

| MiB    | Request           | ms A → B        | Selector stdout B | Heap MiB A → B |
| ------ | ----------------- | --------------- | ----------------- | -------------- |
| 524.97 | restore recent 50 | 4528.7 → 1121.6 | 400574            | 63.4 → 36.2    |
| 524.97 | backward 50       | 3429.1 → 262.5  | 5245              | 53.4 → 6.6     |
| 180.90 | restore recent 50 | 4150.9 → 906.7  | 1035816           | 114.7 → 49.1   |
| 180.90 | backward 50       | 2403.4 → 258.0  | 6000              | 93.6 → 3.8     |

Live `qwen serve` over loopback, isolated home and workspace, transcript copied in after the runtime became ready and the persisted disk index disabled so every run is cold. Both arms returned 200 with byte-identical replay events for the first page and the cursor page. A counting wrapper proved the native arm ran `select-transcript-page` twice while the kill-switch arm ran `prune-transcript`. Mean of two runs per arm.

| Corpus MiB | Cold page ms A → B | Cursor page ms A → B |
| ---------- | ------------------ | -------------------- |
| 524.97     | 3667.2 → 542.9     | 51.8 → 660.3         |
| 180.90     | 3189.6 → 519.4     | 49.4 → 383.1         |

The cursor page is the cost of not retaining an index: the legacy arm reuses its warm index while the native arm rescans the prefix. Two pages still favour native overall; browsing many pages of one huge transcript can favour the legacy track. Sizes differ from the reader table because the fixture rewrites each record's workspace field.

Fail-closed is cheap on Managed prefixes: on a 38.3 MiB fixture the helper returns `fallback` in 7–14 ms when the first record is a Managed header, versus 25–31 ms for a full scan and selection, so the fallback does not rescan the whole file.
