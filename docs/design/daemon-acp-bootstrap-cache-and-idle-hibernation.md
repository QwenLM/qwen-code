# ACP `newSession` Shared Bootstrap Cache and Idle Session Memory Hibernation

[English](daemon-acp-bootstrap-cache-and-idle-hibernation.md) | [简体中文](daemon-acp-bootstrap-cache-and-idle-hibernation.zh-CN.md)

Status: Implemented (0.30.0 Daemon Performance Slice D)
Date: 2026-12-14

## Problem Statement

Production telemetry from 7.24 hours of running `qwen serve` 0.30.0 identified two major bottlenecks inside ACP child processes:

1. **Slow `POST /session` (`newSession`) latency (`7.84s` mean, `8.16s` p50, `11.95s` max)** accompanied by event-loop freezes (`1.5s–2.6s` synchronous stalls) and repeated `Warning: Loaded always-on context` emissions:
   - Controlled profiling against the real `qwen-code` repository with 1,762 auto-memory topic files and a 60 KiB global `QWEN.md` exposed two dominant costs inside `Config.initialize()`:
     - **Synchronous `execFileSync('git', ...)` in `LlmClient.getCachedGitStatus()`**: `startChat()` calls `getRecentGitStatus(cwd)`, running `git status --short --branch` (~605 ms clean, up to 2.6 s+ under I/O contention) and `git log --oneline -n 5` (~55 ms) synchronously on the Node.js event loop for every new session, blocking every sibling session hosted in the same ACP child.
     - **Repeated full scans of auto-memory and hierarchical context files**: In structured memory recall mode (`enableStructuredRecall: true`), `scanMemoryMetadataCorpusStatus()` sequentially reads, YAML-parses, and SHA-256 hashes all 1,762 memory topic files on every session creation (`1,042–1,461 ms` per `session/new`). `loadServerHierarchicalMemory()` also re-walks parent directories, expands `@import`s, and re-loads `.qwen/rules/` on every session, creating separate string copies in V8 heap.
     - **Duplicate bootstrap warnings and missing slow-start diagnostics**: `runAcpAgent()` discards the warning set emitted during bootstrap `config.initialize()`, causing `emitAcpConfigWarnings()` to re-evaluate `this.config.getWarnings()` on first `newSession`, and `createAcpSessionStartProfiler` emits no structured log summary when a session creation exceeds 1 s.
2. **High ACP child RSS (`6.11 GiB` RSS / `5.32 GiB` `Private_Dirty` across 7 ACP processes, `872 MiB` average) and `1,049` Major GC pauses (`59.9s` STW)**:
   - Out of 40 live sessions across 7 ACP processes, 23 were idle yet kept full conversation histories and recording buffers pinned in V8 old space.
   - Real V8 heap snapshot profiling uncovered **three compounding memory retainers**:
     1. **V8 closure context leak in `LlmClient.startChat()`**: `profiler.timeSync('gemini_chat_construct', () => new LlmChat(..., history, ...))` lifts the mutable `history` array (along with `extraHistory`, `snapshotEntries`, and `systemInstruction`) into `startChat()`'s shared lexical V8 `Context`. The immediately following `chat.setSystemInstructionResolver((model) => this.getMainSessionSystemInstruction(model))` shares that exact `Context` for the entire lifetime of `LlmChat`. Even after `/compress`, `/clear`, or `chat.setHistory([])`, the original multi-MB `history` array could never be garbage-collected (measured: `0.8%` freed before fixing vs `104.4%` freed after fixing).
     2. **Unbounded `ChatRecordingService.activeBranchRecords` mirror**: Every `ChatRecord` (full user text, assistant text, and multi-KB/MB tool results) is appended to `activeBranchRecords` and retained for the session's entire lifetime even when idle and flushed to `.jsonl`.
     3. **Oversized per-child `SessionTranscriptReader` `indexCache` cap**: Each ACP child inherits the standalone `64 MiB` shared + `256 MiB` oversized (`320 MiB` worst case) transcript index cache ceiling (`7 × 320 MiB = 2.24 GiB` aggregate ceiling across 7 children).

## Goals

- Eliminate synchronous event-loop stalls during `session/new` by making initial git-snapshot collection asynchronous, parallelized (`status` + `log`), single-flight coalesced, and short-TTL cached per workspace `cwd`.
- Cut repeated `newSession` bootstrap latency on large memory corpora (`1,762+` files) and hierarchical context trees via immutable, mtime-validated, strictly isolated in-process bootstrap caches, while preserving `InstructionsLoaded` hooks and W5 skill discovery contracts (`reuseDiscovery = false`).
- Eliminate the `LlmClient.startChat()` V8 closure context leak so `/compress`, `/clear`, and idle hibernation actually release old conversation arrays to GC.
- Introduce safe, transparent **ACP Idle Session Memory Hibernation** that releases heavy in-memory conversation history (`LlmChat.history`), recording branch mirrors (`ChatRecordingService.activeBranchRecords`), and per-model generator caches for genuinely idle sessions backed by durable `.jsonl` transcripts, and transparently rehydrates on demand with 100% API and KV-cache prefix equivalence.
- Lower the default `SessionTranscriptReader` `indexCache` budget inside ACP child processes (`16 MiB` shared / `64 MiB` oversized) without affecting hot paging for sessions owned by that child.
- Surface concise stage-breakdown diagnostics for slow `session_start` (`>= 1000 ms`) and prevent redundant bootstrap warning re-evaluation.

## Scope Boundaries and Orthogonality

This slice is strictly orthogonal to concurrent 0.30.0 Daemon optimization slices and **does not modify**:

- `session-list*`, `session-catalog.ts`, or `acp-bridge` live timestamp sorting (Slice A).
- `packages/core/vendor/session-scan/` (Slice B).
- `session-restart-recovery*` (Slice C).
- `autofix-pr-watches.ts`, `workspace-git.ts`, or `generation/start` log levels (Slice E).
- `packages/web-shell/`.
- W5 skill discovery cache (`packages/core/src/skills/workspace-discovery-cache.ts` and `skill-manager.ts`).

To comply with `scripts/ts-file-size-ratchet.mjs`, all new caching, profiling, and hibernation logic lives in dedicated `kebab-case.ts` modules, keeping pinned large files (`config.ts`, `client.ts`, `chatRecordingService.ts`, `acpAgent.ts`, `Session.ts`) net-zero or net-negative in line count.

## Proposed Solution

### 1. Async Short-TTL Git Status Cache (`packages/core/src/utils/git-status-cache.ts`)

- Provide `getRecentGitStatusAsync(cwd, options)` using `child_process.execFile` (non-blocking) with parallel `git status --short --branch` and `git log --oneline -n 5` execution, formatting output through the shared formatter in `gitUtils.ts`.
- Cache results in a bounded LRU map (max 32 normalized `cwd` entries) with `DEFAULT_GIT_STATUS_CACHE_TTL_MS = 5_000` ms and per-`cwd` single-flight coalescing so concurrent `session/new` requests in the same workspace issue only one async git probe.
- `bypassCache: true` (used on `LlmClient.resetChat()` and `addWorkingDirectoryChangedContext()`) refreshes asynchronously without blocking the event loop.
- `ClientGitStatusState.invalidate()` bumps a generation counter checked after each probe await, so a pre-invalidate probe resolving late cannot overwrite the forced-fresh snapshot.
- Preserve synchronous `getRecentGitStatus()` and `LlmClient.getCachedGitStatus()` unchanged for existing callers and tests.

### 2. Mtime-Validated Memory Bootstrap Cache (`packages/core/src/memory/memory-bootstrap-cache.ts`)

Two bounded, process-scoped LRU caches with **racy-mtime protection** (`MIN_RACY_FILE_AGE_MS = 50` ms, mirroring Git's racy-clean rule so files/directories modified within 50 ms of capture are never served solely from mtime):

1. **Structured Auto-Memory File Validation Cache** (used in `scanMemoryMetadataCorpusStatus()` in `packages/core/src/memory/metadata-migration.ts`):
   - Bounded LRU (max 8,192 resolved file paths) storing `{ dev, ino, size, mtimeNs, ctimeNs, relativePath, sourceHash, legacy }`.
   - Replaces the sequential file-reading loop with bounded-concurrency (32) parallel `fs.stat(path, { bigint: true })` checks. Files with unchanged `(dev, ino, size, mtimeNs, ctimeNs, relativePath)` and age `>= 50 ms` skip `fs.readFile`, YAML frontmatter parsing, and SHA-256 hashing; any added, removed, renamed, or edited file is detected immediately on the next call.
2. **Hierarchical Memory Snapshot Cache** (used in `loadServerHierarchicalMemory()` in `packages/core/src/memory/memoryDiscovery.ts`):
   - Bounded LRU (max 32 entries) keyed by **every isolation boundary**:
     - Canonical `currentWorkingDirectory`, ordered canonical `includeDirectories`, `explicitOnly` (`bareMode`), `folderTrust` (strictly separating trusted vs untrusted), `importFormat`, `extensionContextFilePaths`, `extensionRuleSources`, `contextRuleExcludes`, configured memory filenames, `Storage.getGlobalQwenDir()`, and `homedir()`.
   - Stores a `watchedPaths` list (`<= 128` entries) recording `(exists, dev, ino, size, mtimeNs, ctimeNs)` for every loaded file (including `@import` targets and rules files) and every probed parent/global/include/rules directory.
   - On cache hit, verifies all `watchedPaths` in parallel via `fs.stat(..., { bigint: true })`, replays recorded `InstructionsLoadedNotification` callbacks for `options.onInstructionsLoaded`, and returns a fresh container sharing the immutable `memoryContent` string reference (eliminating per-session string duplication in V8 heap).
   - Never caches snapshots containing racy paths (`age < 50 ms`), any watched path whose mtime/ctime lies within its coherence window of load start (50 ms minimum, or the timestamp's sub-second quantization derived from its gcd with one second, 2 s for whole-second timestamps — guarding against coarse clocks and FAT/exFAT/SMB/NFS timestamp quantization), or exceeding 128 watched paths.

### 3. Slow `session_start` Diagnostics and Bootstrap Warning Dedup (`packages/cli/src/acp-integration/acp-session-start-profiler.ts`)

- Extract `createAcpSessionStartProfiler` from `acpAgent.ts` into `acp-session-start-profiler.ts`.
- When `finish()` observes total duration `>= 1000 ms`, emit a structured `debugLogger.warn` breakdown naming each recorded stage (`settings_load`, `config_setup`, `auth`, `file_system_setup`, `session_register`, `response_build`, etc.).
- Thread the bootstrap `Set<string>` returned by `emitAcpConfigWarnings(config)` in `runAcpAgent()` into `QwenAgent` so the first `newSession` does not re-evaluate `this.config.getWarnings()` and re-emit identical bootstrap warnings.

### 4. Fix V8 Closure Leak in `LlmClient.startChat()` (`packages/core/src/core/client.ts`)

- Bind `resolveMainSessionSystemInstruction` as a class field outside `startChat()`'s lexical scope and pass it to `chat.setSystemInstructionResolver(...)`, so the long-lived resolver closure captures only `this` (`LlmClient`) rather than `startChat()`'s shared V8 `Context` containing `history`, `extraHistory`, `snapshotEntries`, and `systemInstruction`.

### 5. Safe Idle Branch-Record Release (`packages/core/src/services/chatRecordingService.ts`, `packages/core/src/services/chat-recording-idle-trim.ts`)

- Maintain two tiny incremental fields (per-compression chain anchors holding only `summaryPrefixLength` plus the summary-prefix slice of `compressedHistory`, and lightweight `hookLifecycleExecutions` pairs `{ promptId, executionId }`) inside `ChatRecordingIdleTrimState` alongside `activeBranchRecords` so `recordChatCompression()` and `rewindRecording()` retain exact behavior — including a rewind that prunes the newest compression after a release — while superseded history tails remain collectable.
- Add `getIdleHibernationInfo()` and `releaseIdleBranchRecords()`:
  - Report `canHibernate: false` (and refuse release) if `writeFailure` is latched, `state !== 'active'`, `topologyFence` is open, `managedSink` is active, `pendingBranchToolCalls.length > 0`, `lastRecordUuid === null`, or no persisted conversation file (`binding?.lease.transcriptPath ?? cachedConversationFile`) exists.
  - Clear `activeBranchRecords = []`, anchor `activeBranchBaseUuid = this.lastRecordUuid`, mark prior compression entries as trimmed before base, and reset `externalRecordIndex` (matching the existing `restoreProjectedState()` invariant).

### 6. ACP Idle Session Memory Hibernation (`packages/cli/src/acp-integration/session/idle-session-hibernation.ts`)

- Attach a per-session `SessionHibernationController` to `Session` and a process-level `IdleSessionHibernationManager` timer (`.unref()`) to `QwenAgent`.
- Default idle threshold: `5 * 60_000` ms (`QWEN_ACP_HIBERNATE_IDLE_MS`, `0` disables automatic sweeps); sweep interval `60_000` ms.
- **Eligibility guards (checked before `flush()` AND re-checked synchronously after `flush()` to eliminate TOCTOU races)**:
  - Session is live, not disposed/closing, not already hibernated/rehydrating, and idle for `>= idleThresholdMs`.
  - `session.isIdle()` is true AND `session.collectActiveWorkHolds({ includeScheduledTasks: true }).length === 0` AND `!session.hasRunningBackgroundTasks()` AND `!session.hasPendingPermission()` AND `!session.hasPendingDeletedMessages()` AND `!session.shouldHintAskUserQuestionRestore()` AND `!session.isWaitingForManagedConversationBinding()` AND `!session.hasPendingExternalAgentContext()` AND `!session.hasPendingRecovery()`.
  - `recording.getIdleHibernationInfo().canHibernate` is true AND the flushed `.jsonl` file on disk is verified via `fs.stat()` to exist with `size > 0`.
  - Session actually holds heavy in-memory state (`history.length > startupPreludeLength || activeBranchRecords.length > 0`).
- **Hibernation action**:
  - Save the small startup prelude (`history.slice(0, getStartupContextLength(history))`, preserving exact KV-cache prefix and original git/date reminder) and `completedToolCallIds`.
  - Call `chat.setHistory([])`, `recording.releaseIdleBranchRecords()`, and `baseLlmClient.clearPerModelGeneratorCache()`.
  - Keep `Session` registered in `this.sessions`, retaining `SessionWriterLease`, `Config`, `FileReadCache`, `FileHistoryService`, `uiTelemetryService` metrics, and `cumulativeUsage`.
- **Transparent on-demand rehydration (`ensureHydrated()`)**:
  - Zero-cost synchronous fast path when not hibernated; single-flight coalesced `Promise` when waking.
  - Reads the persisted active chain via `recording.readActiveTranscriptChain()`, reconstructs exact `apiHistory` and `completedToolCallIds` via `buildSessionHistoryFromConversation()`, prepends the saved startup prelude only when the rebuilt history does not already open with the startup context (`getStartupContextLength(rebuilt) === 0`), and restores `llmClient.setHistory(...)` and `memoryManager.restoreMemoryBodiesPresentInHistory(...)`.
  - Fail-closed if the persisted transcript cannot be read (leaves `hibernated = true` and propagates error rather than silently continuing with empty history).
  - External agent record writes wake before persisting (the `sessionExternalRecord` ext route is in the hydrating set, and `#writeExternalRecord` also awaits `ensureHydrated()` for deferred drains), so the transcript replay and live `pendingExternalAgentContext` injection never double up.
  - Invoked automatically by every history-dependent path (`prompt`, cron/notification/goal drain, `sessionContextUsage`, `sessionRewindSnapshots`, `sessionRewind`, `sessionMessagesDelete`, `sessionBranch`, `sessionSideTask`, `sessionForkAgent`, `sessionBtw`, `sessionGenerationStart`, `sessionContinue`, `sessionChapterTitle`, `sessionRecap`, `sessionTitleSuggest`, `sessionLiveTranscript`, `sessionCd`, `sessionShellHistory`, `sessionExternalRecord`, `loadSession` live hit); lightweight read-only status routes (`sessionStats`, `sessionContext`, `sessionTurnStatus`, `sessionTasks`, `sessionAgents`, `sessionHooks`, `activeWorkReporter`) do **not** wake hibernated sessions.

### 7. ACP Child `indexCache` Cap (`packages/core/src/services/session-transcript-reader.ts`)

- Add `configureSessionTranscriptIndexCacheLimits(limits)` (test overrides still take precedence) and call it during `runAcpAgent()` startup with `{ maxBytes: 16 * 1024 * 1024, oversizedMaxBytes: 64 * 1024 * 1024 }`.

## Constraints and Risks

- **Trust and worktree isolation**: Hierarchical memory cache keys include canonical `cwd`, `folderTrust`, `explicitOnly`, `includeDirectories`, `Storage.getGlobalQwenDir()`, and `homedir()`. Untrusted folders never reuse trusted snapshots; distinct worktrees never collide.
- **Same-tick and coarse filesystem edits**: The `50 ms` racy-mtime guard plus granularity-aware load-start separation (up to 2 s for whole-second timestamps, or the timestamp's sub-second quantization) ensures rapid edits within a filesystem timestamp quantum bypass the cache rather than serving stale content.
- **Durability / zero data loss**: Sessions without an active durable local `.jsonl` file (e.g. `chatRecording: false`, write failures, pending tool calls, or managed-only sinks) are never hibernated.
- **Rehydration latency**: Waking an idle session performs one local `.jsonl` read (typically 5–40 ms) before sending the LLM request; negligible compared to LLM TTFT.

## Validation Plan and Acceptance Criteria

1. **Unit tests (dedicated topic files)**:
   - `git-status-cache.test.ts`: async non-blocking execution, short-TTL reuse, single-flight coalescing, `bypassCache`, per-`cwd` isolation, non-git directories.
   - `memory-bootstrap-cache.test.ts`: hierarchical memory cache hit/miss, mtime/size/content invalidation, `@import` and `.qwen/rules/` invalidation, `folderTrust` / `bareMode` / worktree `cwd` / `HOME` isolation, `InstructionsLoaded` callback replay on cache hit, structured auto-memory file validation cache hit and instant invalidation on add/delete/edit.
   - `client-closure-leak.test.ts`: `--expose-gc` / `WeakRef` test proving pre-`setHistory([])` history is actually collected after fixing `startChat()`.
   - `idle-session-hibernation.test.ts`: eligibility guard matrix (active prompt, pending permission, background agent/shell/monitor/workflow, scheduled cron, write failure, pending tool calls, missing file, TOCTOU activity during flush), hibernation memory release, transparent single-flight rehydration with exact history/prelude/compression fidelity, non-waking status queries, and fail-closed behavior if backing file is unreadable.
2. **Real isolated A/B benchmarks & mutation witnesses**:
   - Interleaved A/B benchmark (`d5c5d3df4627` vs branch) in isolated `HOME` with real `qwen-code` repo + 1,762 auto-memory files measuring `session/new` latency (cold/warm, legacy/structured), event-loop max stall, and 15-session idle RSS / V8 `heapUsed` / Major GC counts.
   - Mutation witnesses confirming each new test suite kills mutations that disable caching, isolation keys, closure leak fix, or hibernation eligibility guards.
3. **Full repository gates**:
   - `npm run build && npm run typecheck`, targeted vitest suites, `node scripts/ts-file-size-ratchet.mjs`, `eslint`, and `prettier` all pass.
