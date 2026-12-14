# Background Shell Runtime Health, Monitor Event Ring Buffer, and Detail View Enhancements

[English](2026-12-14-shell-monitor-observability-details.md) | [简体中文](2026-12-14-shell-monitor-observability-details.zh-CN.md)

**Status:** Implemented  
**Date:** 2026-12-14

## Problem Statement

Long-running background shell tasks and monitor tasks in Web Shell currently lack the operational signals operators need to tell whether a task is healthy, busy, quiet-by-design, or stuck:

1. **Silent or redirected background shells look hung.** For example, a background shell such as `bash -c "node .../gh-pr-watch.mjs 20309 > /tmp/s4-r13-ciwatch-20309.log 2>&1"` can run cleanly for hours while holding ~95 MB RSS, yet `ShellTaskDetail` only displays `0 B · No output yet`. Operators cannot see whether child processes are running, whether CPU time is advancing, or that stdout was redirected by the command itself. Operators also cannot filter/search logs, pause auto-follow while reading history, or download the captured log tail.
2. **Monitor details lack event visibility, quota context, and live refresh.** `MonitorTaskDetail` does not poll independently for updates, omits metadata already shown in `ShellTaskDetail` (`startedAt`, `endedAt`, `cwd`, command copy), does not surface `maxEvents` quota progress or `idleTimeoutMs` idle countdown, and cannot show the actual events emitted by the monitor.
3. **File-size and export-bundle guardrails.** `packages/cli/src/acp-integration/acpAgent.ts`, `packages/cli/src/acp-integration/session/Session.ts`, `packages/sdk-typescript/src/daemon/types.ts`, and `packages/web-shell/client/daemon/session/actions.ts` sit at or near TypeScript file-size ceilings, and `packages/web-templates` enforces a strict JS byte cap on the HTML transcript export renderer.

## Goals

1. **Non-blocking, backward-compatible Shell runtime health probe** on `GET /session/:id/tasks/:taskId/runtime` (and ACP `qwen/status/session/task_runtime`), exposing optional process state, cumulative process-tree CPU time, bounded child-process summaries, static stdout redirection target detection, and bounded `?tailBytes=` reads up to 64 KiB.
2. **Bounded in-memory Monitor event ring buffer and metadata pass-through**, storing up to 50 sanitized recent events on `MonitorTask` and exposing `recentEvents`, `maxEvents`, `idleTimeoutMs`, and `cwd` through the existing tasks snapshot API.
3. **Deep upgrade of `ShellTaskDetail` and `MonitorTaskDetail`** in dedicated modules under `packages/web-shell/client/components/tasks/` with smooth 1-second duration updates, health strips, redirection explanation, log filtering/auto-follow/download, monitor quota/idle countdown, live event stream, explicit stopping feedback, and graceful fallback when talking to older daemons.
4. **Zero-conflict file boundaries and strict guardrail hygiene:** keep `Session.ts` at net `<= 0` lines, reduce `acpAgent.ts` and `packages/sdk-typescript/src/daemon/types.ts` below their ratchet ceilings by extracting dedicated helper/type modules, keep `packages/cli/src/serve/routes/session.ts` net growth `<= 15` lines, shrink `TasksStatusMessage.tsx` via extraction, and stub interactive detail components and i18n strings out of the transcript export bundle.

## Scope Boundaries

### In Scope

- `packages/core/src/services/shell-process-probe.ts` (new): cross-platform process-tree health sampling (`sampleShellProcessHealth`) and static command redirection heuristic (`detectShellOutputRedirectionTarget`).
- `packages/core/src/services/backgroundShellRegistry.ts`: extend `readBackgroundShellOutputTail` with optional bounded `maxBytes` (default `8192`, capped at `MAX_RUNTIME_OUTPUT_TAIL_BYTES = 65536`), preserving `openSyncNoFollow` + `O_NONBLOCK` + regular-file verification.
- `packages/core/src/services/monitorRegistry.ts` & `packages/core/src/tools/monitor.ts`: bounded `recentEvents` ring buffer (max 50 entries, sanitized and truncated to 500 chars each) and optional `cwd`.
- `packages/acp-bridge/src/status.ts`, `bridgeTypes.ts`, `session-control-plane.ts`: optional runtime/monitor fields and optional `tailBytes` RPC forwarding.
- `packages/cli/src/acp-integration/session/shell-task-runtime.ts` (new), `acpAgent.ts`, `tasksSnapshot.ts`, `packages/cli/src/serve/routes/session.ts`, `packages/cli/src/serve/acp-http/dispatch.ts`: runtime assembly extraction, monitor metadata serialization, and bounded `tailBytes` query validation.
- `packages/sdk-typescript/src/daemon/task-runtime-types.ts` (new), `types.ts`, `DaemonClient.ts`, `DaemonSessionClient.ts`, `daemon/index.ts`, `index.ts`: extracted task-runtime/monitor types and optional `tailBytes` parameter.
- `packages/web-shell/client/daemon/session/types.ts`, `actions.ts`: optional `tailBytes` parameter on `getTaskRuntime`.
- `packages/web-shell/client/components/tasks/*` (new): `ShellTaskDetail.tsx`, `MonitorTaskDetail.tsx`, `ShellRuntimeHealthStrip.tsx`, `ShellOutputViewer.tsx`, `MonitorEventsViewer.tsx`, `task-runtime-format.ts`, `task-observability-messages.ts` (+ `.transcript-stub.ts` and detail `.transcript-stub.tsx`), `tasks-detail.module.css`.
- `packages/web-shell/client/components/messages/TasksStatusMessage.tsx`, `vite.lib.config.ts`, and all 5 Web Shell i18n catalogs (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`).

### Out of Scope (Owned by Other Slices)

- No changes to `App.tsx`, `EnvironmentPanel.tsx`, `ComposerTaskChips.tsx`, `useBackgroundTasks.ts`, `ToolGroup.tsx`, `SubagentDetail.tsx`, `WebShellSidebar.tsx`, `SessionDetailsTooltip.tsx`, `SessionOverviewPanel.tsx`, `SessionPrHeaderStatus.tsx`, or `session-pr-bindings.ts`.
- Never reading arbitrary redirection target files from disk.

## Proposed Solution

### 1. Background Shell Runtime Health Probe (`packages/core/src/services/shell-process-probe.ts`)

`sampleShellProcessHealth(rootPid: number)` returns `Promise<ShellProcessHealthSnapshot | undefined>`:

```ts
export interface ShellChildProcessSummary {
  pid: number;
  command: string;
  state?: string;
}

export interface ShellProcessHealthSnapshot {
  memoryBytes?: number;
  processState?: string;
  cpuTimeMs?: number;
  childProcesses?: ShellChildProcessSummary[];
}
```

- **Linux fast path (`/proc`)**: Reads `/proc` asynchronously with bounded concurrency and no external process spawns. Parses `/proc/<pid>/stat` using `lastIndexOf(')')` so process names containing spaces or parentheses never corrupt field offsets, extracts `ppid`, normalized single-character state (`R`/`S`/`D`/`Z`/`T`), and `utime + stime` ticks (converted to ms using Linux `USER_HZ = 100`). Walks descendants from `rootPid` with cycle protection. Only for PIDs inside the tree, reads `/proc/<pid>/status` (`VmRSS:` in KiB, accurate across 4 KiB / 16 KiB / 64 KiB page sizes) and `/proc/<pid>/cmdline` (NUL-separated, sanitized with `stripDisplayControlChars`, truncated to 160 chars). If `/proc` is unavailable or unreadable, falls back to POSIX `ps`.
- **macOS / POSIX fallback**: Runs a single bounded `ps -axo pid=,ppid=,rss=,state=,cputime=,args=` (2s timeout, 4 MiB buffer) and parses tree RSS, process states, cumulative CPU time (`[[dd-]hh:]mm:ss[.ff]`), and child commands.
- **Windows fallback**: Reuses existing PowerShell `Win32_Process` probing to obtain bounded RSS (and best-effort CPU/child info) and omits unsupported fields without throwing.
- **Active process state selection**: Prioritizes leaf/descendant processes over the wrapper shell (`bash`/`sh`) using activity precedence `R > D > S > T > Z`, so a running `node` child under a sleeping `bash` reports `R` (or its active state) rather than hiding behind the wrapper shell.
- **Bounded child summaries**: Emits up to `MAX_CHILD_PROCESS_SUMMARIES = 5` non-root descendant processes sorted by activity precedence then depth/PID, sanitized and length-capped.
- **Static stdout redirection heuristic (`detectShellOutputRedirectionTarget`)**: Tokenizes `command` (including one layer of `sh -c "..."` / `bash -c "..."` unwrapping) without executing anything or touching the filesystem. Recognizes top-level stdout redirection operators (`>`, `>>`, `1>`, `1>>`, `&>`, `&>>`, `>|`), ignores stderr-only redirections (`2>`) and fd duplications (`>&2`, `1>&2`), strips quotes and control characters, and caps length at 200 characters.

### 2. Bounded Output Tail Reads (`packages/core/src/services/backgroundShellRegistry.ts` & `packages/cli/src/acp-integration/session/shell-task-runtime.ts`)

- `readBackgroundShellOutputTail(outputFile, options?: { maxBytes?: number })` keeps `MAX_NOTIFICATION_OUTPUT_TAIL_BYTES = 8192` as the default for model notifications and default runtime polls, while allowing callers to request up to `MAX_RUNTIME_OUTPUT_TAIL_BYTES = 65536` (64 KiB).
- `openSyncNoFollow(outputFile, { nonBlocking: true })` followed by `fs.fstatSync(fd)` and `stat.isFile()` remains the sole read path, guaranteeing symlinks and FIFOs are rejected without blocking the event loop.
- Route ownership: `GET /session/:id/tasks/:taskId/runtime` stays **live-session-owner** scoped via `withOwnerReadSession` → `runtime.bridge.getSessionTaskRuntime(sessionId, taskId, options)` → ACP `qwen/status/session/task_runtime` → `buildShellTaskRuntimeStatus`.
- Optional query `?tailBytes=<positive-int>`: validated at HTTP route, ACP-HTTP dispatch, and ACP agent boundaries (invalid values fail with `400` / `INVALID_PARAMS`); values exceeding `65536` are clamped to `65536` on the reader side; omitted `tailBytes` preserves identical wire payloads and call signatures for backward compatibility.

### 3. Monitor Event Ring Buffer & Metadata Pass-Through

- `MonitorTask` adds optional `cwd?: string` and `recentEvents?: MonitorRecentEvent[]` (`{ at: number; line: string }`).
- `MonitorRegistry.register()` initializes `entry.recentEvents ??= []`.
- `MonitorRegistry.emitEvent()` stamps `const now = Date.now()`, sanitizes `line` with `stripDisplayControlChars`, truncates to `MAX_RECENT_MONITOR_EVENT_LINE_CHARS = 500`, and appends `{ at: now, line }` while evicting the oldest entry past `MAX_RECENT_MONITOR_EVENTS = 50`.
- `MonitorToolInvocation.execute()` passes `cwd` when constructing `MonitorTaskRegistration`.
- `serializeMonitorTask` in `packages/cli/src/acp-integration/session/tasksSnapshot.ts` forwards optional `maxEvents`, `idleTimeoutMs`, `cwd`, and `recentEvents` (omitted when empty/absent). `Session.ts` requires zero edits.

### 4. Web Shell Detail View Enhancements (`packages/web-shell/client/components/tasks/`)

- **Anchor-based smooth duration (`useLiveRuntimeMs`)**: Uses `useSharedNow(status === 'running')` anchored to `(baseRuntimeMs, syncedAt)` when snapshots arrive, advancing 1 second at a time while running, locking on terminal status, and avoiding clock-skew artifacts or synthetic-timestamp drift in tests.
- **`ShellTaskDetail` (`ShellTaskDetail.tsx`, `ShellRuntimeHealthStrip.tsx`, `ShellOutputViewer.tsx`)**:
  - Live 1s elapsed timer + health strip showing process state badge, CPU cumulative time + per-sample active delta (`+X ms`), child process summary pills, and quiet-since-last-output indicator (with prominent warning after 60s of silence unless stdout redirection is detected).
  - Clear informational banner when `outputBytes === 0` (or no captured output yet) and `outputRedirectedTarget` is present, explaining that stdout is redirected to the detected target path.
  - Output viewer toolbar: auto-follow toggle (pauses automatically when the user scrolls upward and offers jump-to-bottom resume), live keyword filter with match counter and inline highlighting, on-demand larger tail load (`64 KiB`) when truncated, and one-click `.log` download (fetches up to `64 KiB` when truncated and falls back to the loaded tail on error).
  - Explicit "Stopping…" button state while waiting for process exit, reverting cleanly with an error banner on failure.
  - Respects `useDaemonAvailability()` / `useDaemonAvailabilityController()`.
- **`MonitorTaskDetail` (`MonitorTaskDetail.tsx`, `MonitorEventsViewer.tsx`)**:
  - Independent 3-second polling via `actions.getTasks({ silent: true })`, respecting `daemonAvailability`, non-overlapping in-flight protection, session/task changes, and stopping automatically once terminal.
  - Parity metadata with `ShellTaskDetail`: `startedAt`, `endedAt`, smooth live duration, command with copy button, optional `cwd` with copy button, `pid`, `exitCode`, `droppedLines`.
  - Quota bar (`eventCount / maxEvents`, warning tone at `>= 80%`), time since last event, and 1-second `idleTimeoutMs` countdown.
  - Live event stream panel displaying timestamped `recentEvents` with auto-follow toggle, keyword filter/highlighting, one-click copy, and graceful fallback notice when connected to an older daemon that does not send `recentEvents`.
  - Explicit "Stopping…" feedback while cancellation is in flight, with clean error recovery.
- **i18n and export bundle isolation**:
  - New UI strings live in `packages/web-shell/client/components/tasks/task-observability-messages.ts` across all 5 locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) with a companion `.transcript-stub.ts`.
  - `ShellTaskDetail.tsx`, `MonitorTaskDetail.tsx`, and `task-observability-messages.ts` are stubbed in `packages/web-shell/vite.lib.config.ts` (`TRANSCRIPT_STUBS`), keeping `packages/web-templates` export JS bytes at or below baseline.

## Security and Trust Constraints

- `outputRedirectedTarget` is purely static string inspection of `entry.command`. Neither core nor daemon ever opens, stats, or reads the redirected path on disk.
- All process commands, monitor event lines, and redirection targets pass through `stripDisplayControlChars` and strict length caps before reaching the UI.
- `readBackgroundShellOutputTail` strictly uses `openSyncNoFollow(..., { nonBlocking: true })` and verifies `fstatSync(fd).isFile()`, preventing symlink traversal and FIFO event-loop hangs even with `?tailBytes=`.
- `GET /session/:id/tasks/:taskId/runtime` remains owner-scoped (`withOwnerReadSession`) and never falls back to another workspace runtime.

## Risks and Mitigations

- **Linux `/proc` races (short-lived child exits mid-scan):** Missing `/proc/<pid>/*` entries during a scan are treated as benign and skipped; if `rootPid` itself disappears, the probe returns `undefined`.
- **Timer leaks in JSDOM tests (`vi.getTimerCount() === 0`):** `useSharedNow(enabled)` unsubscribes and clears its shared interval immediately when `enabled` flips to `false` or on unmount.
- **Backward compatibility with older daemons and existing tests:** All new fields are optional; `MonitorTaskDetail` starts its 3s interval without firing an unrequested mount-time `getTasks()` call so snapshot props remain authoritative until the next tick; `actions.getTaskRuntime(taskId)` omits the second argument when `options` is undefined.

## Validation Plan and Acceptance Criteria

1. `npm run build && npm run typecheck` pass cleanly across all workspace packages.
2. `node scripts/ts-file-size-ratchet.mjs` and `scripts/tests/ts-file-size-ratchet.test.js` pass with zero violations, `Session.ts` has `<= 0` net lines, `session.ts` has `<= 15` net lines, and `TasksStatusMessage.tsx` shrinks.
3. Unit and real-process tests pass:
   - `packages/core`: `shell-process-probe.test.ts` (real spawned `bash -c "node -e ..."` verifying live `childProcesses`, `processState`, `cpuTimeMs`, `memoryBytes`, plus static redirection cases), `backgroundShellRegistry.test.ts` (`maxBytes` clamping, symlink and FIFO negative controls), `monitorRegistry.test.ts` (50-event ring buffer cap, sanitization, truncation, backward compatibility).
   - `packages/cli`: `shell-task-runtime.test.ts`, `tasksSnapshot.test.ts`, `acpAgent.test.ts`, `server.test.ts`, `transport.test.ts` (`tailBytes` validation & forwarding).
   - `packages/sdk-typescript`: `DaemonClient.test.ts` (`sessionTaskRuntime` with and without `tailBytes`).
   - `packages/web-shell`: `ShellTaskDetail.test.tsx`, `MonitorTaskDetail.test.tsx` (new), `TasksStatusMessage.test.tsx`, `ArtifactPanel.test.tsx`, `i18n.test.ts` (all 5 locales pinned), `build-artifact.test.ts`.
   - `packages/web-templates`: export HTML build and renderer JS byte-budget gate pass.
4. Mutation verification on core logic (probe/redirection/ring-buffer/UI guards) confirms new tests kill injected faults.
5. Real Chromium Playwright screenshots of before/after `ShellTaskDetail` and `MonitorTaskDetail` uploaded and embedded in the PR description.
