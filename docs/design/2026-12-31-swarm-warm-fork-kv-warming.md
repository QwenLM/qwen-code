# Swarm Warm Context Forking, `fork_reset`, and Gated KV-Cache Warming

> Chinese version: [2026-12-31-swarm-warm-fork-kv-warming.zh-CN.md](./2026-12-31-swarm-warm-fork-kv-warming.zh-CN.md)

## 1. Background & Scope

Daemon-first Swarm orchestration (`packages/serve/src/swarm/`, landed in #22615) previously rejected `fork` on worker spawn (`swarm(action: "add")`), had no trajectory flush action for long-running workers, and had no mechanism to keep a parked coordinator's KV cache warm during long worker runs.

This design covers **Wave 3 — PR 3b** of #23370:

1. **Warm Context Forking (`swarm(action: "add", fork: "coordinator" | "<member>")`)** via ACP session branching (`bridge.branchSession` with `sourceType: "side_task"`).
2. **Trajectory Flush (`swarm(action: "fork_reset", name, summary)`)** to replace a decayed or entrenched worker trajectory with a fresh context seeded with a compact verified summary and active board pointers while preserving roster slot, isolated Git worktree, and `board.jsonl` audit history.
3. **Opt-in Parent KV-Cache Warming** for parked coordinators while workers are active and coordinator context exceeds a configurable token threshold, gated behind `experimental.swarmKvCacheWarming` (disabled by default) and cleanly cancelled with zero leaked timers on wake, worker completion, or Swarm stop.

## 2. Architectural Constraints

1. **Zero changes to `packages/harness/`** — Harness internals and CLI benchmark baselines remain untouched.
2. **Zero changes to `packages/core/`, `packages/cli/`, or `packages/acp-bridge/`** — All three capabilities reuse existing ACP bridge primitives (`branchSession` with `sourceType: "side_task"`, `changeSessionCwd`, `setSessionWorktree`, `setSessionModel`, `setSessionConfigOption`, `getSessionContextUsageStatus`, `generateSessionBtw`).
3. **Opt-in KV-cache warming** — Per triage feedback on #23370, KV-cache warming defaults (`240s` interval, `32K` token threshold) are gated behind `experimental.swarmKvCacheWarming.enabled` (default `false`) and optional per-activation `kvCacheWarming` overrides, so speculative tuning never fires without explicit opt-in.
4. **Workspace settings isolation** — `session-swarm.ts` reads `experimental.swarm` and `experimental.swarmKvCacheWarming` through a shared `readSettingsSnapshot` helper without mutating daemon `process.env`.

## 3. Design

### 3.1 Warm Context Forking (`swarm(action: "add", fork)`)

- Lifts the previous explicit rejection of `args['fork']` in `SwarmMcpServer` and exposes `fork` in `SWARM_TOOL_DEF`.
- Validates that `fork` names an existing, non-killed Swarm member with a live session (`coordinator` or an active worker) and rejects combining `fork` with `resume: true`.
- Uses `bridge.branchSession(forkFromSessionId, { name, sourceType: 'side_task', sourceId: forkFromSessionId, replayInheritedHistory: false })`. Using `sourceType: 'side_task'` allows forking while the source session (most notably the coordinator invoking `swarm(action: "add", fork: "coordinator")`) is mid-turn without triggering `BranchWhilePromptActiveError`, keeps inherited conversation history in the model context for prefix-cache reuse, and hides duplicated parent turns from child UI replay.
- When `workspace: "branch"` is requested, creates the isolated worktree, relocates the forked session via `ensureSessionInWorktree` (`changeSessionCwd`) and `setSessionWorktree`, and rolls back both session and worktree on any failure.
- Records `forkedFrom` on the roster entry and `status` output, and notes inherited context in the worker brief prompt so the worker avoids redundant file re-reads.
- Tool-restriction boundaries remain enforced by `SwarmMcpServer.listTools(role)` and role checks; deeper fork-profile presets can layer on once #7625 lands.

### 3.2 Trajectory Flush (`swarm(action: "fork_reset", name, summary)`)

- Exposes `fork_reset` on `SWARM_TOOL_DEF` taking required worker `name` and non-empty `summary`. Rejects `coordinator` (bound to the host conversation), killed workers, concurrent resets on the same member, and unauthorized peers (allowed for coordinator, self-resetting worker, or the parent worker that added the helper).
- Samples usage from the old session before swap, then spawns a fresh empty ACP session via `resetSwarmWorkerSession` inside the worker's existing worktree (verifying `worktreePath` and `worktreeBranch` without creating or deleting the worktree).
- Appends a durable system audit post to `board.jsonl`, atomically updates the roster entry (`sessionId`, `resetCount`, `lastDeliveredSeq`, clearing stale `forkedFrom`) while preserving `name`, `role`, `addedBy`, worktree paths/branch, model, and board history.
- Guards bridge event handlers (`handleBridgeEvent`, `retireUnwatchedMember`) by `m.sessionId === sessionId` and aborts the superseded session's event watcher before swap so late close events from the old session cannot overwrite the reset worker's live state.
- Seeds the fresh session with `buildForkResetPrompt` containing the verified summary plus active board pointers (head, audit post seq, Swarm goal, owned plan work items, open `FAIL` posts, and recent `FACT`/`PATCH_SUMMARY` seqs).
- Retires the superseded session without touching the worktree; for self-resetting workers (`callerName === member.name`), defers `cancelSession`/`closeSession` via an unref'd `setImmediate` (tracked in `retiringSessionIds` for `stopSwarm` cleanup) so the in-flight MCP tool response flushes cleanly.

### 3.3 Gated Parent KV-Cache Warming (`SwarmKvWarmingController`)

- Implemented in `packages/serve/src/swarm/swarm-kv-warming.ts` and wired into `SwarmOrchestrator`.
- Configured via `experimental.swarmKvCacheWarming` (`enabled: false` by default, `intervalMs: 240_000`, `minContextTokens: 32_000`) and optional `POST /session/:id/swarm/activate` `kvCacheWarming` overrides.
- Arms a single unref'd timer only when `enabled === true`, Swarm budget is not hard-tripped, the coordinator is parked (`waiting`, live, not `awaitingApproval`), and at least one non-coordinator worker is actively `working`.
- On each tick, reads coordinator context tokens via `getSessionContextUsageStatus` (falling back to `getSessionStatsStatus`). If context is below `minContextTokens`, suppresses further ticks for the current park cycle until the coordinator wakes and parks again.
- When above threshold and still eligible, invokes `bridge.generateSessionBtw(coordinatorSessionId, SWARM_KV_WARMING_PROMPT, signal)`, which runs `runForkedAgent` on the cache path (`fullHistory: true`, `preserveTools: true`, `disableFunctionCalls: true`) to refresh the provider KV-cache prefix without writing to the coordinator transcript.
- Applies exponential backoff on consecutive failures (stopping after 3 consecutive failures until the next park cycle) and cancels the timer plus aborts any in-flight probe immediately when the coordinator wakes, all workers go idle, or `stopSwarm()`/`dispose()` runs.

## 4. Acceptance Criteria

- `swarm(action: "add", fork: "coordinator")` (and `fork: "<member>"`) spawns a working member from a warm branched session with inherited context and prefix-cache reuse metrics captured by `SwarmBudgetTracker`.
- `swarm(action: "fork_reset", name, summary)` resets a worker's active context into a fresh session seeded with the verified summary and active board pointers without losing its worktree, roster slot, or `board.jsonl` history, for both coordinator-initiated and self-initiated resets.
- Coordinator KV-cache warming is disabled by default, runs only when opted in while workers are active and coordinator context meets the threshold, and stops cleanly on wake, worker completion, or Swarm stop with zero leaked timers.

## 5. Follow-Up Work

- **PR 3c**: Post-Swarm asynchronous Dream consolidation to Git team memory (`--ff-only` in an isolated worktree) and optional thin `packages/qwen` `AppPlugin`.
