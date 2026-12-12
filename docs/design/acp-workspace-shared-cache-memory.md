# ACP skill discovery and restore lifetime (W5)

[English](acp-workspace-shared-cache-memory.md) | [简体中文](acp-workspace-shared-cache-memory.zh-CN.md)

## Motivation and scope

The reported 34-session process used 2,852 MiB RSS. This does not imply that 84 MiB per session is reclaimable. In a separate 15-Config profile on `11b3725024f` (no model or MCP startup), heap grew 50.63 MiB after GC. A V8 snapshot showed repeated skill bodies among the largest duplicate strings (38 skills, 1,069.5 KiB of UTF-8 bodies per scan). Sessions 2–15 averaged 77.87 ms including settings, configuration and lazy discovery; hierarchical memory took 38.62 ms, skills 10.20 ms and extensions 6.67 ms. These are not ACP request timings.

Target duplicate skill bodies. Do not cache instruction imports, extension transactions or ignore matchers: their dependency and mutation boundaries differ. Do not infer disconnected clients from elapsed time. No idle sweeper, history truncation, bridge eviction, standby changes or changes to prompts, background work, cron or loop wakeups.

## Ownership and freshness

A process-local LRU keeps 64 directory snapshots for session-context discovery. Keys include working directory, project root, pinned runtime base, custom directories, disabled levels, safe mode, level and absolute source path. Different lexical aliases may miss independently. Only the initial non-forced list or initial watcher startup opts into reuse. Refresh scans replace the entry in session context; outside it, discovery reads directly. Extension skills are assembled from the current active extensions, not cached here.

Validate directory and candidate manifest stamps (device, inode, size, nanosecond modification and change times, or absence) before reuse and across fills. A new manifest in an existing directory must invalidate an empty result. Discovery errors and unverifiable metadata prevent publication. Hits skip directory enumeration and parsing, not stat calls. The private snapshot shares immutable body strings; nested metadata is cloned on insertion and retrieval. Enablement, activation, hooks, approval mode, MCP and watchers remain session-owned.

Both ordinary and deferred ACP restore paths finalize after replay. Release only the source callback there, after writer-lease retries. Leave pending projection consumption, chat history and prior-read records untouched.

## Verification and limits

Linux, Node 26.12.1, `--expose-gc`, isolated homes, same workspace. Eight fresh `--acp` processes in ABBAABBA order, A = `da271a25091`, B = W5. A loader transpiled the two changed existing modules identically from each revision. Each process ran 12 sequential `session/new` then 12 distinct `session/load` requests (16 JSONL messages of approximately 32 KiB each per transcript), retaining earlier sessions. Medians of four runs per arm. Times sum RPC durations per phase; memory is phase-end minus phase-start after three GCs per sample.

| Phase | Total ms A → B | Heap MiB A → B | RSS MiB A → B | SKILL.md reads A → B |
| ----- | -------------: | -------------: | ------------: | -------------------: |
| New   |    4145 → 4926 |  41.36 → 18.94 | 26.33 → -0.88 |             456 → 38 |
| Load  |  4163 → 4207.5 |  39.32 → 14.79 |  22.77 → 3.40 |              456 → 0 |

All 12 restore callbacks remained attached after finalization on A versus none on B. This measures references, not bytes freed by that change alone. `readdir` calls on paths ending in `/skills` fell from 72 to 28 and 72 to 24 respectively; other readers remain. RSS can fall during a phase. Median latency increased by 18.8% and 1.1%; ranges overlap and no speedup is claimed. Investigate new-session timing before rollout.

Acceptance: a warm manager skips the unchanged directory scan; changes, forced reload, partition changes, parse failures, in-flight edits and LRU eviction are exercised by `workspace-discovery-cache.test.ts`. Concurrent cold misses may duplicate work. Metadata-preserving mutations can escape detection; force reload bypasses reuse. The bound is by entry count, not bytes. Native macOS and Windows behavior was not measured.
