# Swarm: Shared-Message-Board Multi-Session Orchestration (Phases 1–3)

[English](2026-12-25-swarm-orchestration.md) | [简体中文](2026-12-25-swarm-orchestration.zh-CN.md)

- **Status:** Split across four dependent PRs behind `experimental.swarm` (off by default).
- **Date:** 2026-12-25
- **Tracking:** Epic #22251 · Phase 1 #22378 · Phase 2 #22379 · Phase 3 #22380
- **Feature gate:** `experimental.swarm` (default `false`)

## 1. Problem Statement

Qwen Code currently supports single-shot subagents (`AgentHeadless`), task-board `Agent Team` sessions (`experimental.agentTeam`), and inline cross-CLI `@mention` collaboration (`experimental.agentCollaboration`). None of them provides a lightweight, core-native way to turn the active session into a Coordinator that dynamically spins up persistent peer workers, collaborates through a single ordered public message board outside the main chat transcript, and wakes both idle workers and the Coordinator root session on `@mention` with zero idle token spend.

For exploratory, cross-cutting, or multi-module engineering tasks (for example, parallel codebase investigation, concurrent fixes across packages, or direct implementer-to-verifier handoffs), users need to invoke `/swarm <goal>`, let the Coordinator partition work and publish clear briefs, allow workers to hand off directly to peers (such as `@verifier`) on an auditable, monotonically numbered board (`#1..#head`), and inspect or resume individual worker conversations cleanly.

## 2. Positioning Against Existing Multi-Agent Surfaces

Swarm is **peer multi-agent orchestration**, not one-shot parent-child subagent delegation (`AgentHeadless`). To avoid duplicating or fragmenting multi-agent primitives, `experimental.swarm` occupies a distinct, non-overlapping boundary alongside the two existing experimental capabilities:

| Surface                                                                                                              | Runtime scope           | Primary UX                                                                       | Coordination model                                                                                                                                             |
| -------------------------------------------------------------------------------------------------------------------- | ----------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `experimental.agentCollaboration` ([session-multi-agent design](2026-10-05-session-multi-agent.md), #13467 / #13583) | Daemon / Web Shell only | Inline `@agent` / `@squad` replies inside the main chat transcript               | Pre-registered local/remote CLIs (Qwen, Claude, Codex) and Squads; explicitly declares separate boards and work-item state machines as non-goals               |
| `experimental.agentTeam` (`packages/core/src/agents/team/`, panel in #22225)                                         | Core (CLI + Web Shell)  | Explicit `team_create` + `SwarmTask` table                                       | Task-board ownership (`blockedBy`) + point-to-point compacted `inboxes/*.json`; no ordered public board ledger or zero-token `@mention` wake engine            |
| `experimental.swarm` (this design, #22251 / #22378)                                                                  | Core (CLI + Web Shell)  | `/swarm <goal>` auto-coordinator + dedicated CLI/Web board outside the main chat | Dynamic ad-hoc persistent peer sessions + append-only `#seq` shared board (`board.jsonl`) + non-blocking `swarm_wait` and bidirectional `@mention` wake engine |

### Reused Repository Primitives

Phase 1 deliberately avoids building a parallel agent executor or daemon framework:

- **Persistent multi-turn worker execution & revival:** Reuse `AgentInteractive` (`packages/core/src/agents/runtime/agent-interactive.ts`, already used by `Agent Team` and `Arena` for multi-turn `AsyncMessageQueue<string>` loops with zero token spend while idle), paired with persisted worker transcripts (`packages/core/src/agents/agent-transcript.ts` + `packages/core/src/agents/background-agent-resume.ts` revival pattern) so workers survive cold restarts with history intact and expose inspectable conversations. Reuse `forkedAgent.ts` for optional `fork` initialization.
- **Root-session (Coordinator) wake delivery:** Reuse Qwen Code's existing `BackgroundNotification` wake queue (`packages/core/src/agents/background-notification-queue.ts`, wired in CLI TUI and ACP `Session.enqueueBackgroundNotification`) so board `@coordinator` mentions automatically wake the root session when idle without blocking user input.
- **Workspace isolation:** Reuse existing git worktree helpers (`packages/core/src/agents/worktree-pin.ts` and `enter-worktree` / `exit-worktree` primitives) for isolated `share` / `branch` worker workspaces.
- **Tool approval routing:** Reuse the interactive leader approval pattern (`packages/core/src/agents/team/leaderPermissionBridge.ts`) in standalone CLI TUI, and per-session permission events (matching `TEAMMATE_APPROVAL_REQUEST`) in headless/ACP daemon sessions.
- **Entrypoint policy:** Reuse bundled skills (`packages/core/src/skills/bundled/`, matching `coordinate` with `disable-model-invocation: true`).
- **Daemon read route & SDK conventions:** Reuse the `live-session-owner` (`withOwnerReadSession`) read-route pattern, ACP `qwen/status/session/*` extension bridge, and persisted on-disk fallback established in #22225 (`packages/serve/src/routes/session-team.ts`).

## 3. Scope Boundaries

### In Scope (Phases 1–3 — #22378 / #22379 / #22380)

- Feature flag `experimental.swarm` (`swarmEnabled`, default `false`) in CLI settings schema and `Config`, independent of `experimental.agentTeam` and `experimental.agentCollaboration`.
- Bundled `/swarm` Coordinator skill (`packages/core/src/skills/bundled/swarm/SKILL.md`), session activation hook, mid-session tool-list refresh, and `/resume` auto-reattachment when an active Swarm exists on disk.
- Core Swarm runtime (`packages/core/src/agents/swarm/`): persistent session-scoped store (`board.jsonl`, `members.json`, `plan.json`), persisted per-worker transcripts with cold-restart revival, `SwarmWakeEngine` (covering both workers and the Coordinator root session, plus a built-in zero-LLM stall watchdog), `SwarmManager`, and `AgentInteractive.switchModel()`.
- Five native Swarm tools: `swarm`, `post_message`, `read_board`, `swarm_wait` (exposed to Coordinator and workers), plus a Coordinator-only `swarm_plan` tool for structured `plan.json` updates — gated so they are exposed only when `experimental.swarm` is enabled and Swarm is active in the session.
- Per-session worker tool-approval forwarding across CLI TUI and ACP/headless modes.
- Read-only snapshot and incremental sync API across ACP (`qwen/status/session/swarm`), Daemon (`GET /session/:id/swarm`), SSE invalidation events, and TypeScript SDK (`DaemonClient.sessionSwarm` / `DaemonSessionClient.swarm`).
- The CLI `/swarm board` three-pane TUI reads the local session and supports worker transcripts and direct messages. The Web Shell panel (`Open Swarm`, `Overview`, `Board`, `Members`, and a separate `Live / Reconnecting` indicator) uses §4.7's snapshot API. Selecting a member opens an available session or filters the board by author. Both surfaces are part of Phase 2 (#22379).
- Web Shell `Graph` tab (`Hive` workstream hex map, `Mentions` directed graph) and `#1..#k` timeline `Replay` — Phase 3 (#22380), derived from `waitingOn` and board-post prefixes.

### Out of Scope

- Cross-host remote heterogeneous workers (Claude/Codex remote agents remain in `experimental.agentCollaboration`).
- Automatic git branch merging or remote pushing by the Swarm runtime.

## 4. Proposed Architecture

```text
User: /swarm <goal>
  │  activates bundled /swarm skill, registers Swarm tools & refreshes live LlmChat tool list
  ▼
Coordinator (root CLI / ACP session) ◀──── protected BackgroundNotification wake ────┐
  ├── swarm(add/status/models/model/kill/title) ──▶ SwarmManager                     │
  │       ├── spawns persistent AgentInteractive worker (transcript + worktree)      │
  │       ├── forwards TOOL_WAITING_APPROVAL to TUI or owning ACP Session            │
  │       └── posts initial @worker brief ──┐                                        │
  ├── swarm_plan / post_message /           │                                        │
  │   read_board / swarm_wait ──────────────▼──────────────────────────────────▶ SwarmStore
  │                                  (board.jsonl, members.json, plan.json,    (per-worker
  │                                   worker transcripts)                       transcripts)
  │                                                   │ board append / stall watchdog
  │                                                   ▼
  │                                             SwarmWakeEngine ─────────────────────┘
  │                                                   │ unseen @mention & seq > lastNudgedSeq
  │                                                   ▼
  │                                  Worker AgentInteractive.enqueueMessage()
  │                                  (revives stopped worker from transcript if needed)
  │
  └── Read-only observation path (never mutates lastReadSeq):
        Web Shell / CLI ──▶ GET /session/:id/swarm?swarmId&sinceSeq&etag
                              ├── live: ACP qwen/status/session/swarm
                              └── fallback: SwarmStore.readSnapshot(sessionId, query)
```

### 4.1 Feature Gate, Dynamic Tool Registration, and Activation

- Add `experimental.swarm` (`boolean`, default `false`) to `packages/cli/src/config/settingsSchema.ts` and `swarmEnabled` to `packages/core/src/config/config.ts`. Neither `agentTeamEnabled` nor `agentCollaborationEnabled` implies `swarmEnabled`.
- Add `packages/core/src/skills/bundled/swarm/SKILL.md` with `disable-model-invocation: true` and `argument-hint: '<goal>'`.
- **Mid-session tool registration and refresh:** Bundled skill activation alone only injects instructions and does not update `ToolRegistry` or the active `LlmChat` declarations (`refreshSkills` does not call `setTools()`). Therefore, `/swarm` ships with a dedicated slash-command handler (`swarmCommand` in CLI and ACP slash dispatch) paired with the bundled `swarm` skill. Invoking `/swarm <goal>` (or resuming a session via `/resume` that already has a non-archived Swarm under `~/.qwen/swarms/<sessionId>/`) calls `SwarmActivation.activate(config, sessionId)` before the model turn starts, which:
  1. Registers `swarm`, `swarm_plan`, `post_message`, `read_board`, and `swarm_wait` on the Coordinator's `ToolRegistry`;
  2. Immediately invokes `GeminiClient.setTools()` (and notifies the ACP session layer if running under `qwen serve`) so the newly registered tools are visible in the current/next model call without restarting the session.
- Workers receive only the four core tools (`swarm`, `post_message`, `read_board`, `swarm_wait`); `swarm_plan` is registered exclusively on the Coordinator session.
- Ordinary sessions with `experimental.swarm: false` or without an active Swarm incur zero tool-schema overhead and cannot accidentally spawn a swarm.
- The Coordinator skill enforces three guardrails:
  1. Keep briefs concrete (owned files/modules, off-limits boundaries, and verifiable done criteria).
  2. Treat worker self-reports as submissions (`submitted` / `in_review`), never as verified completion (`verified` / `done`) unless an independent verification pass confirms them.
  3. Update `swarm_plan` at clear milestones (initial plan, verification handoff, completion) rather than burning a tool call on every minor post; land or explicitly discard worker worktrees before `kill`.

### 4.2 Session-Scoped Persistence Schema

All state lives under `~/.qwen/swarms/<sessionId>/<swarmId>/` (`0o700` dirs, `0o600` files, atomic write-via-temp-rename for JSON files, per-swarm in-process mutex + cross-process lock for mutations):

1. **`board.jsonl` (append-only ordered message ledger):**
   Each line is a JSON object with a strictly monotonic 1-based `seq`:

   ```ts
   export interface SwarmBoardMessage {
     seq: number;
     agent: string; // canonical member name or "coordinator"
     text: string;
     mentions: string[]; // validated canonical target names parsed from @name
     all: boolean; // true when @all is used
     refs: number[]; // validated #seq references parsed from text
     kind?: 'brief' | 'post' | 'system';
     requestId?: string; // idempotency key for retry-safe posts
     ts: number; // epoch ms
   }
   ```
   - Posting checks `requestId` first to make retries idempotent without emitting duplicate `seq` entries.
   - `board.jsonl` is never compacted while the swarm exists, ensuring deterministic `#seq` numbering for Phase 2 `Board <head>` and Phase 3 `#1..#k` `Replay`.

2. **`members.json` (roster, persisted worker handles, and dual cursors):**

   ```ts
   export type SwarmMemberState = 'working' | 'waiting' | 'stopped' | 'killed';
   export type SwarmWorkspaceMode = 'inherit' | 'share' | 'branch';

   export interface SwarmMemberRecord {
     name: string; // lowercase [a-z0-9][a-z0-9-_]{0,23}; reserved: all, coordinator, coordinator-*
     role: 'coordinator' | 'worker' | 'verifier' | 'monitor';
     addedBy: string;
     agentId: string; // stable runtime & transcript identity for revival / inspection
     conversationId?: string; // navigable session/transcript handle (CLI & Web Shell)
     transcriptPath?: string; // persisted JSONL transcript under swarm/transcripts/<name>.jsonl
     model?: string;
     workspaceMode: SwarmWorkspaceMode;
     workspacePath: string;
     worktreeBranch?: string;
     state: SwarmMemberState;
     activity?: string; // live tool/step label; ephemeral or refreshed on snapshot
     awaitingApproval?: boolean; // true while a tool approval is pending; pauses stall watchdog
     waitingOn?: string[]; // optional peer names this member is currently waiting on (for Hive)
     postsCount: number;
     lastPostSeq: number;
     lastReadSeq: number; // advanced by read_board and by swarm_wait consuming posts
     lastNudgedSeq: number; // advanced ONLY by SwarmWakeEngine when delivering a wake
     waitSince?: number; // set by swarm_wait
     waitMentionsOnly?: boolean; // defaults to true
     createdAt: number;
     killedAt?: number;
   }

   export interface SwarmRosterFile {
     schemaVersion: 1;
     swarmId: string;
     sessionId: string;
     title: string;
     createdAt: number;
     updatedAt: number;
     head: number;
     members: Record<string, SwarmMemberRecord>;
   }
   ```

3. **`transcripts/<memberName>.jsonl` (persisted worker conversation logs):**
   - Each spawned worker persists its conversation turns using the `agent-transcript.ts` record format so Phase 2 UIs can inspect full worker conversations and cold restarts can revive `stopped` workers with prior memory intact via the `background-agent-resume.ts` revival pattern.

4. **`plan.json` (UI/Overview workstream projection — NOT a blocking scheduler):**

   ```ts
   export type SwarmSubmissionState =
     | 'not_submitted'
     | 'submitted'
     | 'rejected';
   export type SwarmVerificationState =
     | 'unverified'
     | 'pending'
     | 'in_progress'
     | 'passed'
     | 'failed';

   export interface SwarmWorkItem {
     id: string;
     title: string;
     description?: string;
     owners: string[];
     status: 'queued' | 'running' | 'blocked' | 'done' | 'stopped';
     submissionState?: SwarmSubmissionState;
     verificationState?: SwarmVerificationState;
     blockedReason?: string;
     updatedAt: number;
   }

   export interface SwarmThreadGroup {
     id: string;
     title: string;
     description?: string;
     workItemIds: string[];
   }

   export interface SwarmPlanFile {
     schemaVersion: 1;
     goal: string;
     goalSummary?: string;
     threads: SwarmThreadGroup[];
     workItems: Record<string, SwarmWorkItem>;
     updatedAt: number;
   }
   ```
   - Work items are deduplicated by `id`; items not referenced by any `thread` render under `Other` in Phase 2 `Overview`.
   - `submissionState` and `verificationState` are stored independently so a worker submitting code never automatically marks a work item verified.
   - If the Coordinator has not yet called `swarm_plan`, read-only snapshots still return valid `members` and `posts` (with `plan: null`) so Phase 2 UIs gracefully degrade from roster + brief posts rather than appearing blank.

### 4.3 Native Swarm Tool Contracts

1. **`swarm`** (member lifecycle tool — Coordinator owns full surface; workers may call `status`, `models`, `add` for their own helpers, `model` on self/helpers, and `kill` only on helpers they added):
   - `action: 'add'`: `{ name, brief, n?, tasks?, model?, fork?, workspace?: 'inherit' | 'share' | 'branch' }`
     - Single worker (`name + brief`), `n` homogeneous copies (`<name>-1..n`), or sharded `tasks` slices (`<name>-1..k`, each combining `brief` + its slice).
     - Validates name syntax, reserved names, live worker cap (default `8`, excluding Coordinator), and workspace prerequisites before creating sessions.
     - Appends the public `@<worker>` brief post to `board.jsonl`, records the member (including `agentId` and `transcriptPath`) in `members.json`, and launches its `AgentInteractive` loop with the briefing.
   - `action: 'status'`: returns concise roster state (`working`/`waiting`/`stopped`/`killed`), `awaitingApproval`, models, unread counts, and current `head`.
   - `action: 'models'`: lists selectable models (`all?: boolean`).
   - `action: 'model'`: `{ name?: string, model: string }` — switches a `waiting` or `stopped` worker (or `<base>-*` group, or `all` managed workers) to another model via `AgentInteractive.switchModel(model)` (extracting current `LlmChat` history and recreating the chat session on the new model), persists the new `model` in `members.json`, notifies the worker of the switch, and resumes any pending work.
   - `action: 'kill'`: `{ name: string }` — permanently terminates the worker (`state = 'killed'`), aborts its `AgentInteractive`, and cleans up its isolated `share`/`branch` worktree if any. Refuses killing `coordinator`.
   - `action: 'title'`: `{ title: string }` (Coordinator only) — updates the Swarm title.

2. **`swarm_plan`** (Coordinator only — keeps `swarm` focused on member lifecycle while giving `plan.json` a strongly typed, atomic update surface with zero worker schema overhead):
   - Input: `{ goal?: string, goalSummary?: string, threads?: SwarmThreadGroup[], upsertWorkItems?: SwarmWorkItem[], removeWorkItemIds?: string[] }`
   - Performs validated partial upserts against `plan.json` via atomic write-and-rename, enforces independent `submissionState` and `verificationState` fields, bumps the Swarm `revision`, and emits `swarm_updated`.
   - Returns `{ updatedAt, totalWorkItems, doneWorkItems, threadsCount }`.

3. **`post_message`**:
   - Input: `{ text: string, request_id?: string }`
   - Validates `@mentions` against active roster names (emitting explicit warnings for unknown or killed targets) and validates `#seq` references against `1..head`.
   - Appends to `board.jsonl`, increments `head` and sender's `postsCount`/`lastPostSeq`, updates `waitingOn` hints when directed handoffs occur, emits a board event, and triggers `SwarmWakeEngine.flush()`.
   - Returns `{ seq, head, mentions, warnings? }`.

4. **`read_board`**:
   - Input: `{ since?: number, seqs?: number[], limit?: number }`
   - Reads matching posts from `board.jsonl` and advances ONLY the calling member's `lastReadSeq` monotonically across contiguous seen sequences (`MarkSeen`).
   - Returns `{ head, lastReadSeq, unread, messages }`.

5. **`swarm_wait`**:
   - Input: `{ since?: number, mentions_only?: boolean, waiting_on?: string[] }`
   - **Strictly non-blocking:** Never `await`s inside the tool execution body (so the Coordinator yields cleanly back to the user prompt without blocking user input or hitting tool timeouts).
   - Records wait intent (`waitSince`, `waitMentionsOnly`, optional `waitingOn`) and checks immediately whether a qualifying post already exists with `seq > effectiveSince`; if so, returns those unseen posts immediately so the agent continues in the current turn. Returning them advances `lastReadSeq` to the latest returned `seq`, which is what keeps the wake engine's `max(lastReadSeq, lastNudgedSeq)` floor from re-nudging a post the member already consumed. Unlike `read_board`, that advance also covers posts excluded by `mentions_only`: the member asked not to be woken for them, and they remain readable through an explicit `seqs` request.
   - Otherwise returns a deferred-park acknowledgment so the agent can conclude its turn cleanly.

### 4.4 Bidirectional Wake Engine, Safe Parking, and Stall Watchdog

`SwarmWakeEngine` decouples message persistence from both worker and Coordinator turn scheduling:

1. **Safe turn parking (`Park` / `DeferPark` / `CheckStop`) and natural idle:**
   - Calling `swarm_wait` registers pending park intent for the current turn rather than freezing mid-step. At turn end, if a sibling tool in the same step failed or a qualifying unseen post arrived before turn completion, parking is cancelled (`DeferPark`) so the agent handles the error or new post immediately.
   - If a non-killed worker finishes a turn normally without explicitly calling `swarm_wait`, it still settles to `state = 'waiting'` (zero token spend) with default `waitMentionsOnly: true` so it can never become unreachable simply for omitting `swarm_wait`.
   - When the Coordinator finishes its turn, control returns to the user prompt as usual — the user can type follow-up guidance at any time while the Swarm keeps running in the background.
2. **Bidirectional event-driven wake:** On every `board.jsonl` append event:
   - **Worker target:** For each non-killed worker (excluding the sender), check whether the post qualifies (`@member`, `@all`, or any post when `waitMentionsOnly === false`). Only wake when `seq > member.lastNudgedSeq` AND `seq > member.lastReadSeq` AND `state` is `waiting` or `stopped`. Revive the worker from its persisted transcript if `stopped`, transition to `working`, and enqueue a compact internal wake trigger onto its `AgentInteractive` queue (never copying the board post back into `board.jsonl`); advance `lastNudgedSeq = seq` only after that delivery succeeds, so a rejected wake leaves the mention retryable instead of stranded.
   - **Coordinator (root session) target:** When a worker mentions `@coordinator` (or `@all`, or the Coordinator has `waitMentionsOnly === false`), advance Coordinator's `lastNudgedSeq = seq` and deliver a **protected, coalesced `BackgroundNotification`** (`kind: 'peer'`, `persisted: true`, protected against eviction under `MAX_BACKGROUND_NOTIFICATION_QUEUE = 20`) to the owning CLI TUI or ACP `Session.enqueueBackgroundNotification()`. Multiple board posts arriving while the Coordinator is busy coalesce into a single wake trigger carrying the latest `head` so the Coordinator wakes automatically once its current turn settles.
3. **Built-in zero-LLM stall watchdog:** Instead of requiring an always-on LLM `monitor` worker that burns tokens on timers, `SwarmWakeEngine` runs a lightweight in-process timer while a Swarm is active. When all active non-coordinator workers stay idle with no pending `awaitingApproval` requests and no board activity past a configurable threshold (e.g. 90 s) while unfinished work remains, the watchdog posts a single system notice or wakes the Coordinator once per stall episode (never spamming repeatedly while idle). An explicit `monitor` worker remains optional for custom stall policies.

### 4.5 Workspace Isolation, Model Switching, and Persistence

- **Workspace modes:**
  - `inherit` (default): shares the parent session's working directory; suitable for read-only research, reviewers, and verifiers.
  - `share`: creates a dedicated git worktree sharing the parent repo's object store so concurrent writers do not clobber each other's edits.
  - `branch`: creates an isolated worktree on a dedicated branch.
  - Non-git repositories reject `share`/`branch` cleanly with an actionable error instead of silently falling back to `inherit`.
  - `kill` permanently stops the worker and removes its isolated worktree; the runtime never force-pushes or auto-merges into the user's working tree without explicit Coordinator/user integration.
- **In-place model switching (`AgentInteractive.switchModel()`):** Add `switchModel(newModel: string)` to `AgentInteractive` / `AgentCore`. Allowed only while the worker is `waiting` or `stopped` (rejecting mid-turn switches with a clear error). It snapshots the current `LlmChat` history, constructs a fresh `LlmChat` bound to `newModel` with that history preserved, updates `members.json`, and enqueues a brief model-switch notice if work is pending.
- **Cold-restart revival:** On process restart or `/resume`, previously non-killed workers load from `members.json` as `stopped`. When a subsequent `@mention` wakes a `stopped` worker, `SwarmManager` revives its `AgentInteractive` instance from `transcripts/<name>.jsonl` (following `background-agent-resume.ts` validation), preserving prior conversation context; if the transcript file is missing or unreadable, it falls back explicitly with a visible board/system warning rather than silently pretending prior context was loaded.

### 4.6 Worker Tool Approval Routing

Workers executing file edits or shell commands must never silently hang or bypass user permissions:

- **Standalone CLI TUI:** Forward worker `TOOL_WAITING_APPROVAL` events into the leader's confirmation queue (compatible with `leaderPermissionBridge.ts`), tagged with the worker's canonical name and color.
- **Headless / ACP (`qwen serve`):** Never rely on a process-global singleton across concurrent daemon sessions. Emit a session-scoped `SWARM_APPROVAL_REQUEST` event directly into the owning ACP `Session`'s permission channel so approvals render inside the owning session's UI and resolve back to the exact worker invocation.
- While any worker has `awaitingApproval: true`, the stall watchdog pauses and `swarm(action: 'status')` surfaces the pending approval state clearly.

### 4.7 Read-Only Snapshot and Incremental Sync API

Designed to power both the Web Shell panel and CLI `/swarm board` from one contract:

- **ACP extension method:** `qwen/status/session/swarm` (`SERVE_STATUS_EXT_METHODS.sessionSwarm`) reads the active in-memory `SwarmManager` + `SwarmStore` for the owning ACP session (including live `activity`, `awaitingApproval`, and `state` without writing disk on every tool step).
- **Daemon route:** `GET /session/:id/swarm?swarmId=<id>&sinceSeq=<n>&etag=<tag>`
  - **Route ownership classification:** `live-session-owner` (`withOwnerReadSession`). Unknown, untrusted, draining, or cross-workspace sessions fail closed and never fall back to the primary runtime.
  - Queries `runtime.bridge.getSessionSwarmStatus(sessionId, query)` first; if the ACP child is unavailable or does not implement the extension, falls back to persisted `SwarmStore.readSnapshot(sessionId, query)` on disk.
  - **Strict read-only invariant:** Neither the ACP query nor the disk fallback ever modifies `lastReadSeq`, `lastNudgedSeq`, or `waitSince`.
  - Supports incremental updates: returns `{ unchanged: true, etag, head }` when `etag` matches, or `{ unchanged: false, etag, revision, swarm, members, plan, head, posts, incremental: boolean }` (returning only posts with `seq > sinceSeq` when `sinceSeq` is valid and `rosterKey` matches, or full snapshot on mismatch/first load).
- **SSE notification:** Emit a lightweight `swarm_updated` session event carrying `{ swarmId, head, revision }` on board appends, member state/approval changes, or plan updates so Web Shell refreshes reactively without dedicated WebSockets.
- **SDK:** Add `DaemonClient.sessionSwarm(sessionId, query, clientId)` and `DaemonSessionClient.swarm(query)` with typed response definitions in `packages/sdk-typescript`.

## 5. Key Design Decisions and Rationale

1. **Core-native multi-agent mode under `experimental.swarm`, separate from `agentTeam` and `agentCollaboration`:** Keeps standalone CLI and Web Shell parity while preserving `agentCollaboration`'s inline multi-CLI chat model and `agentTeam`'s task-board model without conflating their invariants.
2. **Bidirectional waking via `AgentInteractive` + root `BackgroundNotification`:** Workers wake via their `AsyncMessageQueue`, while the Coordinator wakes via the existing CLI/ACP background notification queue without blocking the user prompt.
3. **Persisted worker transcripts from Day 1:** Avoids the in-memory trap where workers lose context on restart or cannot be opened as real conversations in the Web Shell panel / CLI `/swarm board`.
4. **Separate `lastReadSeq` and `lastNudgedSeq` cursors:** Appending a post, sending a wake nudge, and the worker actually reading the post are three distinct states. Separating them prevents duplicate wake storms while guaranteeing an unread mention is not lost if a wake is delayed.
5. **Never infer verified completion from prose or submission:** `plan.json` separates `submissionState` and `verificationState`, matching the lessons from multi-agent verification research and #22225.
6. **Separate Coordinator-only `swarm_plan` from `swarm`:** Keeps `swarm` focused strictly on member lifecycle (`add`, `status`, `models`, `model`, `kill`, `title`) with a lean parameter schema, avoids adding plan-schema tokens to worker prompts, and provides strongly typed partial upserts for `plan.json` instead of error-prone direct file edits.
7. **Built-in zero-LLM stall watchdog + non-blocking `swarm_wait`:** Prevents tool timeouts and frozen user prompts while detecting stalled swarms without paying continuous LLM token cost for a timer worker.
8. **Read-only snapshot API separate from `read_board`:** Prevents UI polling or CLI board inspection from advancing an agent's read cursor or silently consuming unread mentions.

## 6. Constraints, Failure Modes, and Risks

- **Same-turn tool failure + `swarm_wait` race:** Mitigated by `DeferPark` / `CheckStop` at turn end so a failed sibling tool keeps the worker active to recover.
- **Background notification queue overflow:** Swarm wakes for the Coordinator are coalesced per swarm (`latestSeq`) and marked protected so noisy monitor/shell notifications cannot evict a pending `@coordinator` wake under `MAX_BACKGROUND_NOTIFICATION_QUEUE = 20`.
- **Non-atomic board append vs. roster cursor write:** `board.jsonl` append and `members.json` cursor save are separate file writes. On startup/reload, `SwarmStore` reconciles `roster.head` against the actual last valid JSON line in `board.jsonl` and repairs truncated trailing lines cleanly.
- **Cold process restart during active work:** Persisted `board.jsonl`, `members.json`, `plan.json`, and `transcripts/<name>.jsonl` survive restarts. Workers reload as `stopped` and revive with prior history on the next qualifying `@mention` or Coordinator action rather than blindly auto-spawning every historical worker on boot.
- **Concurrent daemon sessions and approval routing:** Daemon/ACP sessions must never share the process-global `leaderPermissionBridge` singleton; each ACP session routes `SWARM_APPROVAL_REQUEST` strictly to its own permission stream.
- **Runaway mention loops:** Bounded by a per-swarm post rate limit, live worker cap (`8`), and existing session abort/stop controls (`kill` / session cancel).
- **Shared working directory conflicts:** Workers using `inherit` share the workspace; the Coordinator skill instructs `share` / `branch` worktrees whenever multiple writers edit concurrently.

## 7. Validation Plan and Acceptance Criteria

### Automated Verification (Phase 1)

- **Store, transcript & cursor unit tests (`packages/core/src/agents/swarm/`):** Monotonic `seq` allocation, `request_id` idempotency, malformed trailing line recovery, `lastReadSeq` vs. `lastNudgedSeq` monotonicity, read-only snapshot never mutating cursors, `etag` / `sinceSeq` incremental vs. full snapshot selection, and worker transcript persistence + cold-restart revival (including missing-transcript fallback warning).
- **Wake Engine, parking & stall watchdog tests:** Worker `@mention` / `@all` wake delivery, Coordinator root-session `BackgroundNotification` wake delivery and coalescing under queue pressure, no duplicate wake for already-nudged `seq`, non-blocking immediate return from `swarm_wait`, natural-idle worker wakeability, `DeferPark` abort when a sibling tool fails in the same step, and stall watchdog pausing while `awaitingApproval` is true.
- **Manager, model switch, approvals & tool tests:** `add` (`name+brief`, `n`, `tasks`, `fork`, `share`/`branch` worktree creation and non-git rejection), `AgentInteractive.switchModel()` preserving conversation history and rejecting busy workers, `kill` permission checks (refusing `coordinator`, worker only killing its own helpers) and worktree cleanup, `swarm_plan` partial upserts and Coordinator-only visibility, mid-session tool registration + `setTools()` refresh on `/swarm` and `/resume`, and isolated per-session approval forwarding.
- **Daemon & SDK tests (`packages/serve`, `packages/sdk-typescript`):** `GET /session/:id/swarm` live ACP pass-through, persisted disk fallback, `live-session-owner` isolation (rejecting unknown/cross-workspace sessions), query parameter validation, and SDK URL/type serialization.

### Prompt / Skill Eval & Live Smoke Acceptance

Because Swarm quality depends heavily on Coordinator/Verifier prompting as well as runtime mechanics, Phase 1 acceptance includes live smoke runs covering:

1. Parallel codebase investigation (`2–3` read-only workers reporting findings to `@coordinator`, Coordinator automatically woken to synthesize);
2. Multi-writer code edit with `share` worktrees + independent `@verifier` handoff (implementer submits → `@verifier` catches a defect and `@implementer` fixes → `@verifier` passes → Coordinator automatically woken to integrate);
3. Mid-run `kill` and cold-restart revival verifying persisted history and zero stale worktree leaks.

### Acceptance Criteria

1. With `experimental.swarm: false` (default), no Swarm tools or routes alter existing session behavior.
2. With `experimental.swarm: true`, running `/swarm <goal>` dynamically exposes Swarm tools in-session without restart, spawns named/sharded workers, publishes briefs to `board.jsonl`, routes peer-to-peer `@mention` handoffs, and automatically wakes the Coordinator root session when workers report back.
3. Idle workers (via `swarm_wait` or natural turn completion) sit in `waiting` state with zero LLM calls until woken; a sibling tool failure in the same turn never causes false idling; worker write/shell approvals surface cleanly in CLI and Web Shell without deadlocking.
4. `swarm(action: 'model')` switches idle/stopped workers in place while keeping conversation history, and cold-restarted `stopped` workers revive from persisted transcripts when mentioned.
5. `GET /session/:id/swarm` returns accurate live and persisted snapshots (plus incremental `sinceSeq` / `etag` responses), enforces `live-session-owner` session isolation, and never advances any member's `lastReadSeq`.

## 8. Resolved Decisions and Follow-ups

- **Default live worker cap (resolved):** `8` live workers (excluding Coordinator), matching existing `subagent` concurrency limits.
- **Plan update surface (resolved):** Dedicated Coordinator-only `swarm_plan` tool supporting atomic partial upserts to `plan.json`, leaving workers with only the four core tools (`swarm`, `post_message`, `read_board`, `swarm_wait`).
- **Multi-agent runtime architecture (resolved):** Peer multi-agent orchestration backed by persistent `AgentInteractive` workers + `agent-transcript` revival + root-session `BackgroundNotification` wake delivery (not one-shot `AgentHeadless` subagents).
- **Delivery order (resolved):** The first PR defines the runtime, persisted state, and wake engine. The second adds the tools, Coordinator skill, and CLI board, which reads the local session directly. The third connects ACP sessions and exposes the read-only snapshot and update contract in §4.7 through the daemon and SDK. The fourth (#22438) uses that contract for the Web Shell panel, including `Overview`, `Board`, `Members` (#22379), and `Graph` with `Hive`, `Mentions`, and timeline `Replay` (#22380).
