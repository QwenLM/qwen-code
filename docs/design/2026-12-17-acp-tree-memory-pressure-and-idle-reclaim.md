# ACP Tree Memory Pressure and Proactive Idle ACP Reclamation

[English](2026-12-17-acp-tree-memory-pressure-and-idle-reclaim.md) | [简体中文](2026-12-17-acp-tree-memory-pressure-and-idle-reclaim.zh-CN.md)

Status: Implemented in PR #21008 (branch `perf/issue-8051-acp-tree-pressure-idle-reclaim`). Design baseline: `a74776e471e944fd448f194f02a8f933cd35b725`.

## 1. Problem Statement

Issue [#8051](https://github.com/QwenLM/qwen-code/issues/8051) tracks bounded multi-workspace daemon resource usage, and issue [#17888](https://github.com/QwenLM/qwen-code/issues/17888) reports that a long-running `qwen serve` daemon can be the host OOM killer's first pick while reporting no actionable memory signal.

Two high-certainty gaps remain on the current baseline:

1. `packages/cli/src/serve/daemon-memory-pressure.ts` classifies only the daemon root process. `runtime.memory.children.rssBytes` already aggregates sampled ACP children, but `runtime.memory.pressure` and the periodic detached-session reclamation trigger ignore them. On a constrained cgroup, a root process that reports `normal` can sit beside several ACP children totaling multiple gigabytes.
2. Zero-session ACP children can stay resident longer than an operator's immediate-reap expectation in two documented situations: a completed preheat or workspace `ensure()` keeps the primary channel warm for `ENSURE_KEEP_ALIVE_MS` (10 minutes), and an explicit positive `--channel-idle-timeout-ms` keeps any channel warm by configuration. PR2 capacity reclamation only runs when admission fills (`admit`/`enforce` plus committed count at the limit), so there is no steady-state active sweep.

### Live observation (2026-12-17, local 4170 daemon, `v0.30.3`)

- 25 registered workspaces, 44 active sessions across 3 workspaces (`qwen-code` 24 sessions / 4 children, `qwen-code-x1` 19 sessions / 3 children, primary work workspace 1 session / 1 child).
- 8 live ACP children (not 7 at this snapshot), totaling about 5.6–6.1 GiB RSS across checks (individual roughly 400–933 MiB), with 3,822 cumulative major GCs and 101.7 seconds of major GC pause. The daemon root was about 1.3 GiB RSS; `runtime.memory.pressure` reported `normal`, `source: "heap"`, `ratio ≈ 0.16–0.17`, `mode: "observe"`.
- Every observed ACP child hosted live sessions; none was a zero-session child at that instant. Shards exist because `--max-sessions-per-child` defaults to 8: `ceil(24 / 8) = 4` children for one workspace and `ceil(19 / 8) = 3` for another, not because of empty idle channels.
- A zero-session channel would linger only through the mechanisms above (primary 10-minute soft keep-alive, or an explicit positive channel idle timeout); with the default `channelIdleTimeoutMs = 0` the idle timer reaps an empty channel as soon as channel work drains. Non-zero-session children stay resident because active sessions or retained sessions with background work are protected.
- Each child's 348–933 MiB RSS comes from multiplexing up to 8 sessions per child with large session histories/transcripts and a generous child heap ceiling; the high-water heap metrics show individual children near 920 MiB committed old generation.

## 2. Goals and Non-Goals

Goals:

- Add a process-tree memory pressure reading that combines root RSS with the already-sampled ACP child RSS, preserves the existing root-only `DaemonMemoryPressure` contract, and distinguishes cgroup `constrained` from bare-metal `host` denominators.
- Use the tree reading in memory-pressure reclamation so hard/critical tree pressure can release detached sessions when root pressure alone stays `normal`.
- Add a safe periodic sweep of zero-session ACP channels with a configurable minimum idle time, an explicit disable switch, and reuse of the existing bridge candidate guard and daemon activity gates. Under hard/critical tree pressure the sweep threshold drops to zero.
- Keep the daemon's existing graceful shutdown path: the sweep runs on the existing 5-second metrics sampler timer (`unref()`ed and cleared on dispose), and the bridge's shutdown guard rejects candidates once shutting down.

Non-goals:

- Changing the root-only `runtime.memory.pressure` object shape or its issue semantics.
- Closing loaded, subscribed, recovering, or busy sessions; changing session reaper defaults; or closing a channel that has pending work.
- Adding new persistence, routes, or a second timer loop; or releasing workspace registrations/services.
- Claiming the summed child RSS is exact: it remains a floor for each child's MCP descendants and an over-count for shared pages.

## 3. Design

### 3.1 Tree pressure signal (`daemon-memory-pressure.ts`, `daemon-status.ts`)

New exported type `DaemonTreeMemoryPressure` and function `computeDaemonTreeMemoryPressure(input)`:

- Inputs: `rootRssBytes`, `childrenRssBytes`, `childrenSampled`, `activeAcpChildren`, `heapUsedBytes`, `availableBytes`, `availableMemorySource` (`'constrained' | 'host'`), optional `heapLimitBytes`.
- Output: `level`, `ratio`, `source`, `treeRssBytes`, `rootRssBytes`, `childrenRssBytes`, `treeRssRatio`, `availableBytes`, `availableMemorySource`, `childrenSampled`, `activeAcpChildren`, `coverageComplete`.
- `level` classifies `max(treeRssRatio, rootHeapRatio)` with the same thresholds as root pressure. `coverageComplete` is `childrenSampled >= activeAcpChildren`; when false the child sum is a lower bound.
- `availableMemorySource` is carried through verbatim: under `constrained` the denominator is the cgroup limit the OOM killer enforces; under `host` the ratio is a lower bound on machine pressure.
- Invalid child RSS retires only the RSS side (source becomes `heap` or `unknown`), mirroring the existing unusable-numerator rule.

`runtime.memory.treePressure` is additive and appears only when `children.sampled > 0`. When no child contributed a reading, the field is omitted and `runtime.memory.pressure` remains the root reading; existing exact-shape status tests and `Object.keys(pressure)` pin remain unchanged.

`summarizeManagedChildMemory(runtimes)` aggregates deduplicated live bridges into `{ rssBytes, sampled, activeAcpChildren }` for the metrics sampler without changing `aggregateManagedChildResources`' existing return contract.

### 3.2 Pressure reclamation (`daemon-memory-pressure.ts`, `run-qwen-serve.ts`)

`reclaimDetachedSessionsUnderMemoryPressure` accepts optional `children` and `availableMemorySource`. When provided it classifies the tree pressure instead of root-only pressure; when omitted behavior is byte-for-byte the previous contract. The sampler computes the child summary each 5-second tick and passes it with the resolved budget source. Hard/critical tree pressure now releases detached retained sessions even if the root process alone reports `normal`.

### 3.3 Proactive idle ACP sweep (`idle-acp-reclamation.ts`, `server.ts`, `run-qwen-serve.ts`)

`createIdleAcpReclamation(options)` returns `{ reclaim, sweep }`; `createIdleAcpReclaimer(options)` remains exported as a compatibility wrapper.

Sweep safety invariants mirror PR2's idle pass:

- Runtime ownership gates: active registered entry, current runtime, not closed, trusted, existing/unspecified provenance, owned bridge, and bridge supports `reclaimIdleChannel`.
- Workspace activity must be observed and all-zero (`sessions`, `activePrompts`, `pendingSessionStarts`, `acpConnections`, `memoryTasks`, `channelWorkers`, `voiceSessions`, `workspaceRuntime`); missing observation is not zero.
- The bridge's `getIdleChannelCandidate()` is the authoritative zero-session/no-work/no-restore/no-reservation check; the candidate is re-fetched and compared by channel ID, runtime epoch, and `lastUsedAt` immediately before reclaiming.
- `lastUsedAt` older than `minIdleMs` (`now - lastUsedAt >= minIdleMs`); negative or non-finite thresholds and aborted signals reclaim nothing; overlapping sweep calls coalesce onto the in-flight promise; at most one candidate per eligible runtime per sweep.

Configuration: `--idle-acp-reclaim-after-ms` / `idleAcpReclaimAfterMs`.

- Default: `300000` (5 minutes). `0` disables the sweep entirely. An explicit positive `channelIdleTimeoutMs` raises the effective threshold to at least that value (`resolveIdleAcpReclaimAfterMs`), so the sweep never shortens an operator's configured warm retention.
- Validated as a non-negative integer; forwarded by the full CLI, fast path, and managed-local front-door parity options.
- Wired into the existing 5-second metrics sampler with a 30-second throttle; hard/critical tree pressure bypasses the throttle and passes `minIdleMs: 0`.
- Graceful shutdown: no additional timer exists; the sampler is `unref()`ed and cleared on dispose, and the bridge candidate rejects while shutting down.

## 4. Constraints and Risks

- File-size ratchets: oversized files (`run-qwen-serve.ts`, `server.ts`) receive small net changes; logic lives in the small `daemon-memory-pressure.ts` / `idle-acp-reclamation.ts` modules. Large existing test files are left untouched; new tests are collocated in new files.
- Sampling coverage: tree pressure is reported only when a watcher or shard selection has warmed child RSS readings; absence of `treePressure` means "not sampled", not "normal".
- Over/under-count caveats remain: sum of per-process RSS double-counts shared pages and omits each child's MCP descendants.
- `channelIdleTimeoutMs` semantics remain unchanged. The sweep only acts on a bridge-confirmed idle channel older than the configured threshold and never closes sessions.
- Older daemon consumers ignore the additive `treePressure` field; no SDK public type file is changed in this slice.

## 5. Validation Plan and Acceptance Criteria

- `daemon-memory-pressure.test.ts`: tree RSS sum classification, heap-vs-rss source selection, `availableMemorySource` propagation, incomplete coverage, unusable child RSS retirement, and `summarizeManagedChildMemory` dedupe/live gate/cap.
- `daemon-memory-pressure-reclamation.test.ts`: child RSS triggers reclamation at hard pressure while root stays normal; omitting children preserves root-only behavior.
- `daemon-status.tree-pressure.test.ts`: omitted when no child sampled; reported with root+children arithmetic and `constrained`; `host` source and incomplete coverage for partial sampling; existing status exact-shape tests remain green.
- `idle-acp-reclamation.test.ts`: idle-age filtering and oldest-first ordering, zero threshold, overlap coalescing, busy/missing-observation/unowned/draining skips, invalid/aborted inputs, candidate revalidation, and sweep independence from child-heap policy mode.
- `serve-option-validation.idle-acp.test.ts`, `fast-path.test.ts`, and `managed-local-frontdoor-options.test.ts`: new option validation, parsing, and front-door forwarding.
- Build affected packages, run targeted vitest suites, typecheck, eslint, and prettier checks.
