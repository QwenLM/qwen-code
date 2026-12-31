# Swarm Offline Dream Consolidation to Git Team Memory

> Chinese version: [2026-12-31-swarm-offline-dream-consolidation.zh-CN.md](./2026-12-31-swarm-offline-dream-consolidation.zh-CN.md)

## 1. Background & Scope

Daemon-first Swarm orchestration (`packages/serve/src/swarm/`, landed in #22615, extended by PR #23379 and PR #23391) archives completed Swarm runs as raw `board.jsonl` and `plan.json` files under the session runtime directory. Raw board logs do not compound across sessions into shared team knowledge.

This design covers **Wave 3 — PR 3c** of #23370:

1. **Post-Swarm asynchronous Dream consolidation** triggered on `stopSwarm()` without blocking the stop response, distilling finalized Swarm artifacts (`board.jsonl`, `plan.json`, `meta.json`) into structured team-memory entries (`resolved FAIL` constraints, verified `FACT` posts with concrete `basis`, and completed plan work items with `verificationState: "passed"`).
2. **Isolated Git worktree + `--ff-only` merge safety**: All Dream file writes, schema validation, secret scanning, index regeneration (`MEMORY.md`), and commits happen strictly inside a temporary isolated Git worktree (`carryDirtyState: false`, `safeGitExecution: true`). Results merge back into the live checkout exclusively via `git merge --ff-only`, leaving live team memory untouched on any validation failure, dirty team memory, branch switch, or branch divergence.
3. **Settings gating**: Consolidation is opt-in and disabled by default. Automatic execution on Swarm stop requires `experimental.swarm === true`, `memory.enableTeamMemory === true`, and `experimental.swarmDreamConsolidation.enabled === true` (or an explicit per-activation `dreamConsolidation.enabled` override when `experimental.swarm` and `memory.enableTeamMemory` are enabled).

Per triage guidance on #23370, the optional thin `packages/qwen` `AppPlugin` for terminal-native `/swarm` forwarding is intentionally kept out of this PR so the Dream Git merge-safety surface can be reviewed and reverted independently.

## 2. Architectural Constraints

1. **Zero changes to `packages/harness/`** — Harness internals remain untouched.
2. **Zero changes to `packages/core/`, `packages/cli/`, or `packages/acp-bridge/`** — Reuses existing core memory validation, secret scanning, deterministic team index rebuilding, and safe no-exec Git worktree helpers directly from `packages/serve`.
3. **Workspace settings isolation** — `session-swarm.ts` reads `experimental.swarm`, `memory.enableTeamMemory`, and `experimental.swarmDreamConsolidation` through `readSettingsSnapshot` without exporting workspace `.env` into daemon `process.env`.
4. **No surprise remote pushes** — Background post-Swarm consolidation commits locally via `--ff-only` only; remote syncing remains governed by explicit `team-memory-sync` lifecycle flows.

## 3. Design

### 3.1 Artifact Distillation (`distillSwarmArtifacts`)

Implemented in `packages/serve/src/swarm/swarm-dream.ts`. Reads finalized Swarm artifacts and extracts verified knowledge in priority order up to `maxEntries` (default `20`, bounded `1..50`):

- **Resolved `FAIL` constraints**: `messageType === "fail"` posts whose `seq` is resolved by one or more subsequent posts via `resolvesFailSeqs`. Emitted as `type: feedback`, `category: common_pitfall` with failure context in `Why:` and verified resolution steps in `How to apply:`. Unresolved `FAIL` posts are excluded.
- **Verified `FACT` posts**: `messageType === "fact"` posts carrying a non-empty `basis`. Emitted as `type: project`, `category: important_decision`.
- **Verified plan outcomes**: Plan work items with `status === "done"` and `verificationState === "passed"`. Emitted as `type: project`, `category: task_summary`.

All frontmatter is serialized via `yaml.stringify` and rendered with `renderAutoMemoryBody`. An optional `SwarmDreamDistiller` hook allows future LLM-backed distillers to reuse the exact same validation and `--ff-only` merge pipeline.

### 3.2 Validation, Secret Scanning & Symlink Safety

Before any Git worktree is created, every candidate entry is checked:

- Relative path must stay strictly inside `.qwen/team-memory/`, end in `.md`, contain no `..` or control characters, and never target `MEMORY.md`.
- Markdown frontmatter and required metadata fields must pass `validateStructuredAutoMemoryDocument`.
- Content must pass `checkWorkspaceTeamMemorySecrets`; entries containing detected secrets are rejected (`rejectedSecretCount`) and never written or committed.

Inside the isolated worktree, directory traversal checks every path component with `lstat` (rejecting any symlink), writes files with `atomicWriteFile(..., { noFollow: true })`, rebuilds `.qwen/team-memory/MEMORY.md` via `rebuildTeamAutoMemoryIndex` (which enforces `TeamMemoryRootSecurityError` against symlink escapes), and re-validates persisted files before staging.

### 3.3 Isolated Worktree & `--ff-only` Merge Safety

1. Pre-flight read-only checks on `workspaceCwd` verify a Git repository, valid `HEAD`, non-detached branch, non-ignored `.qwen/team-memory/`, and clean live `.qwen/team-memory/` status.
2. Creates an isolated worktree at `baseSha` on temporary branch `swarm-dream/<hash>-<nonce>` using `GitWorktreeService` with `carryDirtyState: false` and `safeGitExecution: true` (hooks, filters, and non-file protocols disabled).
3. Stages and commits strictly `.qwen/team-memory/` (`--no-gpg-sign`) and verifies via `git diff-tree` that zero files outside `.qwen/team-memory/` appear in the commit.
4. Re-verifies current branch and live `.qwen/team-memory/` cleanliness on the main checkout, then executes `git merge --ff-only <branchName>`.
5. On branch divergence, dirty live team memory, branch switch, or abort, returns `status: "conflict"` / `"skipped"` without touching live team memory or unrelated dirty files.
6. Always removes the temporary worktree, exclude rule, and temporary branch in `finally`.

### 3.4 Asynchronous Lifecycle & Persistence

- `SwarmOrchestrator.stopSwarm()` returns `{ stopped: true }` immediately and schedules Dream consolidation asynchronously onto a per-runtime serialized queue (`dreamQueue`) when live workspace policy enables it.
- Results are persisted to `<swarmDir>/dream.json`, surfaced on persisted `SwarmSnapshotResponse.dream`, and broadcast via SSE `swarm_updated` with `reason: "dream_<status>"`.
- `SwarmOrchestrator.dispose()` aborts in-flight consolidations and awaits cleanup so zero orphaned worktrees or branches survive daemon shutdown.

## 4. Acceptance Criteria

- Post-Swarm Dream runs asynchronously in an isolated Git worktree after `stopSwarm()` without blocking stop.
- Distilled entries cover verified `FACT` posts, resolved `FAIL` constraints, and `verificationState: "passed"` items, pass structured memory validation and secret scanning, and rebuild `.qwen/team-memory/MEMORY.md`.
- Entries merge into the live repository strictly via `--ff-only`; concurrent divergence, dirty live team memory, validation failures, secrets, or symlink escapes leave live team memory untouched and clean up temporary worktrees/branches.
- Respects `experimental.swarm`, `memory.enableTeamMemory`, and `experimental.swarmDreamConsolidation` settings without leaking workspace `.env`, with zero modified files in `packages/harness/`.

## 5. Follow-Up Work

- Optional thin `packages/qwen` `AppPlugin` for terminal-native `/swarm` command forwarding via ACP `extMethod` (split per #23370 triage recommendation).
