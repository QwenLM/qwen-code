# Daemon-First Swarm Orchestration (`packages/serve` + First-Party Session MCP)

> Chinese version: [2026-12-26-daemon-swarm-orchestration.zh-CN.md](./2026-12-26-daemon-swarm-orchestration.zh-CN.md)

## 1. Background & Architectural Constraints

Swarm orchestration coordinates a **Coordinator** session and multiple persistent **Worker** sessions collaborating around an ordered public message board (`#1..#head`), structured work plan (`plan.json`), and isolated Git worktrees.

As Qwen Code transitions toward the new `packages/harness` (`qodercli`) runtime and `packages/qwen` product shell, Swarm must satisfy three hard architectural constraints:

1. **Zero changes to `packages/harness` (`qodercli`)** — Swarm must not modify harness internals, default tool registries, or CLI benchmark baselines.
2. **Zero built-in core tools** — Swarm must not register static built-in tools in `packages/core` (`ToolNames`, permission alias tables, Java managed-agent mirrors, tool-surface budgets, or CLI dialog/keypress exhaustiveness tables).
3. **Daemon-first, opt-in via `experimental.swarm` and per-session activation** — Swarm lives as a first-class multi-session orchestration feature of `qwen serve` (`packages/serve`), gated behind the `experimental.swarm` setting (default `false`, `requiresRestart: false`, evaluated per request in the daemon and reactively in Web Shell). Disabling Swarm hides the composer and transcript shortcuts, stops panel and chat refreshes, and keeps `/swarm stop` available for an active Swarm. Daemon Swarm endpoints then fail closed with `403 swarm_disabled` (except stopping an already-active Swarm). Even when enabled, sessions that never activate Swarm incur zero tool tokens, zero background timers, and zero runtime overhead.

## 2. Core Architecture

Instead of re-implementing a mini-daemon inside `packages/core`, Swarm is hosted directly by `packages/serve` and reuses the daemon's existing multi-session, worktree, approval, and first-party session-scoped MCP infrastructure:

```text
Web Shell / SDK Client
  │  GET  /session/:id/swarm
  │  POST /session/:id/swarm/{activate,stop,post,direct}
  │  GET  /session/:id/swarm/events (SSE)
  ▼
packages/serve/src/swarm/
  ├── SwarmStore          (board.jsonl, plan.json, roster.json, @mention parser)
  ├── SwarmOrchestrator   (worker ACP sessions, worktrees, bidirectional wake, stall watchdog)
  └── SwarmMcpServer      (in-process JSON-RPC 2.0 MCP handler, role/member bound)
        │
        │  runtime.clientMcpSenderRegistry.setSession('swarm', sessionId, ..., { firstParty: true })
        │  runtime.bridge.addSessionRuntimeMcpServer(sessionId, 'swarm', { type: 'sdk', __clientMcpOverWs: true }, ..., { firstParty: true })
        ▼
ACP Child Process (0.x CLI OR packages/qwen + packages/harness — identical wire contract)
  ├── Coordinator Session (5 MCP tools: swarm, swarm_plan, post_message, read_board, swarm_wait)
  └── Worker Sessions     (4 MCP tools: swarm, post_message, read_board, swarm_wait)
```

### Why First-Party Session-Scoped In-Process MCP?

`packages/serve` and `packages/acp-bridge` already provide `ClientMcpSenderRegistry.setSession(..., { firstParty: true })` and `bridge.addSessionRuntimeMcpServer(..., { firstParty: true })` (used by `channel_loop`). Leveraging this exact seam gives Swarm:

- **Zero subprocesses & zero extra HTTP ports** — MCP JSON-RPC frames travel directly over the existing ACP control channel (`qwen/control/client_mcp/message`).
- **Daemon-enforced identity & role isolation** — Each session's MCP binding captures `{ swarmId, memberName, role, sessionId }` inside daemon memory. Workers only see 4 tools (never `swarm_plan`), cannot forge another member's identity on `post_message`, and cannot replace or hijack a `firstParty: true` server.
- **Cross-generation compatibility** — Works identically for both 0.x ACP children and future `packages/qwen` (`packages/harness`) ACP children. A thin `packages/qwen` `AppPlugin` proxy over `extMethod` can be layered on later without modifying daemon core or Web Shell.

## 3. Data Model & Persistence

Swarm state is persisted strictly inside the workspace runtime's `sessionRuntimeBaseDir`:

```text
<sessionRuntimeBaseDir>/swarms/<coordinatorSessionId>/
  ├── active.json            # pointer to active swarmId for cold read/resume
  └── <swarmId>/
      ├── meta.json          # swarmId, sessionId, title, createdAt, updatedAt, workspaceCwd
      ├── roster.json        # member records (name, role, state, sessionId, model, worktree*, cursors)
      ├── board.jsonl        # append-only ordered posts (#1..#head), idempotent requestId dedup
      └── plan.json          # revisioned goal, threads, workItems (submissionState vs verificationState)
```

### Invariants

- **Canonical member names**: `/^[a-z0-9][a-z0-9-_]{0,23}$/`; forbids `'all'`, `'coordinator'`, `'coordinator-*'`, and `Object.prototype` keys (`toString`, `constructor`, `__proto__`, etc.).
- **Sub-Session lineage & initial display name**: Every worker session is spawned with `parentSessionId` set to its spawning member's session ID (`coordinatorSessionId` for coordinator-spawned workers, or the calling worker's `sessionId` for worker-spawned helpers, falling back to `coordinatorSessionId`), `sourceType: 'sub_session'`, and `sourceId: swarmId`. After roster registration succeeds, the daemon applies a best-effort initial display name `@<memberName>` (`titleSource: 'auto'`) via `updateSessionMetadata` without failing spawn if metadata persistence is unavailable. Coordinator-spawned workers appear nested one level under the Coordinator session in the Web Shell sidebar; worker-spawned helpers preserve their real `parentSessionId` in the session catalog, details tooltip, and cascade delete, while rendering flat at depth 0 due to the sidebar tree's existing one-level nesting cap.
- **Live worker cap**: Default maximum `8` non-killed workers per Swarm (excluding `coordinator`).
- **Workspace modes**:
  - `inherit` (default): Worker runs in the workspace root (`runtime.workspaceCwd`). Best for read-only investigators and verifiers.
  - `branch`: Older requests and stored records using `share` are treated as `branch`. Workers use an isolated checkout on branch `swarm/<swarmId>/<memberName>` under the workspace's configured worktree root (default `.qwen/worktrees`). This keeps the recorded working directory recognizable to the transcript reader after cleanup. Non-Git workspaces reject this mode with a clear error. The session stays bound to its original workspace and enters the verified worktree through its initial working directory. Failed spawns release the checkout after child teardown. Stopping a Swarm preserves modified checkouts and unmerged commits.
- **Separation of submission and verification**: `plan.json` work items maintain `submissionState` (`not_submitted | submitted | rejected`) independently of `verificationState` (`unverified | pending | in_progress | passed | failed`). Verification evaluates the assigned deliverable. A verified audit can recommend against a release. Record its findings in the task and board, and leave idle peers available for follow-up.

## 4. Zero-Token Park & Bidirectional Wake

- `swarm_wait(since?, mentions_only?, waiting_on?)` is **strictly non-blocking**:
  - If unseen qualifying messages already exist (`seq > waitSince`), it returns them immediately.
  - Otherwise it records deferred park state on the member and returns immediately so the turn finishes with zero idle token consumption.
- When `post_message` appends `#seq` to `board.jsonl`:
  - `SwarmOrchestrator` evaluates every non-killed member except the sender.
  - A post qualifies if `post.all === true`, `post.mentions` includes `member.name`, or `member.mentionsOnly === false`.
  - If the target member is `waiting` or `stopped`, `SwarmOrchestrator` delivers a concise wake prompt containing unseen posts via `runtime.bridge.sendPrompt(member.sessionId, ...)`.
  - If the target member is `working`, `SwarmOrchestrator` defers wake delivery until its active turn finishes (`turn_complete` event on `subscribeEvents`), avoiding duplicate concurrent turns.
- **Stall watchdog**: When no worker is `working`, no member is `awaitingApproval`, and unfinished work items remain in `plan.json`, the watchdog wakes `coordinator` at most once per board head.

## 5. Daemon Route Ownership & Failure Semantics

All HTTP/SSE routes live in `packages/serve/src/routes/session-swarm.ts` (mounted from `server.ts`, zero lines added to `routes/session.ts`) and are classified as **live-session-owner / persisted-workspace scoped**, gated per workspace by `experimental.swarm` (`403 swarm_disabled` when off, except `POST /session/:id/swarm/stop` while a Swarm is actively running):

| Method & Path                      | Scope                                    | Auth & Mutation Gate                                                | Behavior                                                                                                                                                                                                                              |
| ---------------------------------- | ---------------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /session/:id/swarm`           | Live session owner / persisted workspace | Global bearer auth + trusted workspace                              | Returns live or persisted `SwarmSnapshotResponse` (`?sinceSeq`, `?limit`, `?includePlan`). Returns `{ state: 'not_found' }` when no swarm exists; fails closed on untrusted/unknown/removed workspaces (never falls back to primary). |
| `POST /session/:id/swarm/activate` | Live session owner                       | Global bearer auth + `mutate({ strict: true })` + trusted workspace | Creates or resumes Swarm for `:id`, attaches first-party `'swarm'` runtime MCP server, optionally submits initial coordinator goal prompt.                                                                                            |
| `POST /session/:id/swarm/stop`     | Live session owner                       | Global bearer auth + `mutate({ strict: true })` + trusted workspace | Stops all active workers, detaches `'swarm'` MCP bindings, clears timers/subscriptions.                                                                                                                                               |
| `POST /session/:id/swarm/post`     | Live session owner                       | Global bearer auth + `mutate({ strict: true })` + trusted workspace | Appends a public board post as `coordinator` and triggers qualifying wakes.                                                                                                                                                           |
| `POST /session/:id/swarm/direct`   | Live session owner                       | Global bearer auth + `mutate({ strict: true })` + trusted workspace | Sends a private direct prompt to a non-killed worker's daemon session (never writes to `board.jsonl`).                                                                                                                                |
| `GET /session/:id/swarm/events`    | Live session owner                       | Global bearer auth + trusted workspace + SSE admission cap          | Streams live `swarm_updated` snapshots over SSE.                                                                                                                                                                                      |

## 6. SDK & Web Shell Integration

- **`packages/sdk-typescript`**: Exposes typed Swarm snapshot/action contracts and `DaemonClient` methods (`sessionSwarm`, `activateSessionSwarm`, `stopSessionSwarm`, `postSessionSwarmMessage`, `sendSessionSwarmDirectMessage`).
- **Web Shell entry**. Choose Start Swarm from the workspace chat’s + menu or select `/swarm` in command completion. Send a goal to start in a new or existing chat. ACP carries coordinator instructions in the model prompt. The conversation shows the goal with direct links to Overview, Board, Members and Graph, including on replay. The latest goal shows worker states and task completion, using the panel snapshot when open and following the same updates in chat when closed. Blocked items display the reason in Overview. Read-only history suspends polling and can refresh manually or on a new live event.
- **Panel controls**. `/swarm` and `/swarm status` open Overview, `/swarm board` opens Board and `/swarm stop` stops the Swarm. The first post on an empty board displays an unread divider. A private draft retains its recipient if that worker leaves and requires explicit reselection. The daemon advertises private delivery only for workers with a live binding, including those paused after a turn error. Stopped panels are read-only.

## 7. Constraints & Follow-Up Work

- **Out of scope for this PR**:
  - Standalone non-daemon CLI TUI (`SwarmBoardView` / `SwarmStatusLine` / `/swarm` built-in CLI command) — intentionally excluded to keep `packages/core`, `packages/cli`, and `packages/harness` untouched.
  - Optional `packages/qwen` `AppPlugin` thin proxy — can be added once `packages/qwen` replaces 0.x ACP if unprefixed tool names or native slash commands are desired.
- **Acceptance criteria**:
  1. `git diff origin/main` touches zero files in `packages/harness/`, `packages/core/`, `packages/cli/`, and `packages/managed-agent-server/`; `packages/settings/` and `packages/vscode-ide-companion/` change only to declare the `experimental.swarm` gate constraint 3 requires, plus its generated schema.
  2. Unit tests verify `SwarmStore`, `SwarmMcpServer` (role isolation, caller spoofing prevention, non-blocking wait, prototype-key & coordinator-model guards), `SwarmOrchestrator` (activation, worker spawn/sub-session lineage/worktree/kill, bidirectional wake, direct messaging, stop cleanup), HTTP routes (fail-closed workspace/session isolation), and Web Shell `SwarmPanel`.
  3. Verify activation, chat shortcuts, isolated working directories, recipient removal during drafting and stopped history against a running daemon.
