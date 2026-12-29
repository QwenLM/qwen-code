# ACP skill discovery and restore lifetime (W5)

[English](acp-workspace-shared-cache-memory.md) | [简体中文](acp-workspace-shared-cache-memory.zh-CN.md)

## Motivation and scope

The reported 34-session process used 2,852 MiB RSS. This does not imply that 84 MiB per session is reclaimable. In a separate 15-Config profile on `11b3725024f` (no model or MCP startup), heap grew 50.63 MiB after GC. A V8 snapshot showed repeated skill bodies among the largest duplicate strings (38 skills, 1,069.5 KiB of UTF-8 bodies per scan). Sessions 2–15 averaged 77.87 ms including settings, configuration and lazy discovery; hierarchical memory took 38.62 ms, skills 10.20 ms and extensions 6.67 ms. These are not ACP request timings.

Target duplicate skill bodies. Do not cache instruction imports, extension transactions or ignore matchers: their dependency and mutation boundaries differ. Do not infer disconnected clients from elapsed time. No idle sweeper, history truncation, bridge eviction, standby changes or changes to prompts, background work, cron or loop wakeups.

## Ownership and freshness

A process-local LRU keeps 64 directory snapshots for session-context discovery. Keys include working directory, project root, pinned runtime base, custom directories, disabled levels, safe mode, level and absolute source path. Different lexical aliases may miss independently. Only the initial non-forced list or initial watcher startup opts into reuse. Refresh scans replace the entry in session context; outside it, discovery reads directly. Extension skills are assembled from the current active extensions, not cached here.

Validate directory and candidate manifest stamps (device, inode, size, nanosecond modification and change times, or absence) before reuse and across fills. A new manifest in an existing directory must invalidate an empty result. Discovery errors and unverifiable metadata prevent publication. Hits skip directory enumeration and parsing, not stat calls. The private snapshot shares immutable body strings; nested metadata is cloned on insertion and retrieval. Enablement, activation, hooks, approval mode, MCP and watchers remain session-owned.

Stamp a candidate only after it survives entry validation. `<entry>/SKILL.md` under a symlink to a regular file is `ENOTDIR`, a structural shape that never heals, so stamping it would suppress publication for the whole directory permanently. A skipped symlink is stamped through the link itself instead, which still moves when its target becomes a skill directory without touching the link or the skills directory. Hits, refused publications and evictions are logged under `SKILL_DISCOVERY_CACHE`.

Both ordinary and deferred ACP restore paths finalize after replay. Release only the source callback there, after writer-lease retries. Leave pending projection consumption, chat history and prior-read records untouched. Abandoned restores release the same callback through the shared projection teardown, which also serves session rotation and shutdown; it is never cleared at first consumption, because one restore awaits the source up to three times.

## Verification and limits

Linux, Node 26.12.1, `--expose-gc`, isolated homes, same workspace. Eight fresh `--acp` processes in ABBAABBA order, A = merge-base `ab9fca864d75`, B = this branch. A loader transpiled the two changed existing modules identically from each revision. Each process ran 12 sequential `session/new` then 12 distinct `session/load` requests (16 JSONL messages of approximately 32 KiB each per transcript), retaining earlier sessions. Medians of four runs per arm. Times sum RPC durations per phase; memory is phase-end minus phase-start after three GCs per sample.

| Phase | Total ms A → B (median) |   A range |   B range | Heap MiB A → B | RSS MiB A → B | SKILL.md reads A → B |
| ----- | ----------------------: | --------: | --------: | -------------: | ------------: | -------------------: |
| New   |         2974.5 → 2739.5 | 2782–3387 | 2565–2893 |  41.36 → 18.93 |  26.75 → 8.93 |             456 → 38 |
| Load  |           2895 → 2865.5 | 2820–3090 | 2535–3150 |  39.28 → 14.75 |  20.95 → 1.81 |              456 → 0 |

Read counts and retained-callback counts are identical in all four runs of each arm; timing is not. All 12 restore callbacks remained attached after finalization on A versus none on B. This measures references, not bytes freed by that change alone. `readdir` calls on paths ending in `/skills` fell from 72 to 28 and 72 to 24 respectively; other readers remain. Median latency moved −7.9% and −1.0% with fully overlapping ranges, so no speedup is claimed. An earlier round on an older base reported +18.8% for new sessions; that did not reproduce here and is superseded by this table.

A separate real-filesystem A/B isolates the symlink shape: with one real skill plus a symlink to a regular file in the project skills directory, six `session/new` requests read the probe manifest 6 times before the ordering fix (5 of them warm) and once after (0 warm), with heap growth 18.03 → 13.69 MiB, identical across two runs per arm. Editing the body afterwards makes both arms read again, so neither serves a stale body; that count is dominated by per-session watcher refreshes and is not a precise invalidation count.

Acceptance: a fresh manager skips the unchanged directory scan on both its first list and its initial watcher startup, while an already-warm manager rescans when its watchers start; changes, forced reload, partition changes, parse failures, in-flight edits, symlinked entries, LRU eviction and the rescanning default of a no-argument refresh are exercised by `workspace-discovery-cache.test.ts`, and the restore-lifetime pair lives in the focused sibling `config.session-restore-lifetime.test.ts`, next to the config coverage it guards. Concurrent cold misses may duplicate work. The publish-side re-check is defence in depth: an edit during a scan is already caught by the pre-reuse check on the next call, so no case in the suite distinguishes it. Metadata-preserving mutations can escape detection; force reload bypasses reuse. The bound is by entry count, not bytes. Native macOS and Windows behavior was not measured.
