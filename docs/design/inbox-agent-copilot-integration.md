# AI Native Event Inbox Copilot — Integration & Production Wiring

[English](inbox-agent-copilot-integration.md) | [简体中文](inbox-agent-copilot-integration.zh-CN.md)

Status: Implemented (Slice 0 + Slice 1 integrated on `feat/inbox-copilot-integrated`; Slice 2 Autopilot deferred)

## Related Slice Designs

- Slice C1 (Multi-Protocol Transport & `fastModel` Resolution): [inbox-agent-copilot-protocols.md](inbox-agent-copilot-protocols.md)
- Slice C2 (L0 Deterministic Clustering & Typed Action Planner): [inbox-agent-copilot-planner.md](inbox-agent-copilot-planner.md)
- Slice C3 (Guarded Action Executor & Audit/Undo Ledger): [inbox-agent-copilot-executor.md](inbox-agent-copilot-executor.md)
- Slice C4 (SDK Wire Contract & Web Shell Copilot UI): [inbox-agent-copilot-ui.md](inbox-agent-copilot-ui.md)

## Problem Statement

Prior to this integration, the four slices (C1–C4) existed independently while the HTTP daemon route (`packages/cli/src/serve/routes/inbox-agent.ts`) still ran read-only `triageInbox` with three production gaps:

1. **Whole-inbox 409 starvation**: `POST /daemon/inbox/agent` hashed the entire event array into the conversation context key and rejected the full analysis with `409` whenever any unrelated session event changed while the LLM call was in flight.
2. **Missing runtime PR evidence and execution wiring**: The route inspector returned only `{ workspaceId, sessionId, state }` without PR evidence (`InboxPrEvidence`), `worktree` status, or active PR watch signals, and did not expose `POST /daemon/inbox/agent/execute` or `POST /daemon/inbox/agent/undo`.
3. **Missing anchored `fastModel` resolution**: `settings.fastModel` can carry a `\0<baseUrl>` endpoint anchor that must never silently redirect to a different provider if the anchored endpoint is removed.

## Goals and Scope Boundaries

### Goals

- Integrate C1–C4 cleanly on top of `main` and wire them into the live daemon HTTP layer with minimal diff in `packages/cli/src/serve/server.ts` (well below the `+30` line TS file-size ratchet cap).
- Provide a dedicated `packages/cli/src/serve/inbox/runtime-adapter.ts` module owning runtime inspection, PR evidence derivation (live bridge + PR sidecar merge), anchored `fastModel` resolution, and strictly workspace-isolated execution adapters.
- Replace whole-inbox `409` starvation during event churn with per-event `(eventId, eventVersion)` optimistic locking at execution time while keeping credential/route rotation failing closed with `409`.
- Verify end-to-end behavior against a freshly bundled `dist/cli.js` daemon, a multi-protocol OpenAI + Anthropic stub, and headless Chromium across desktop and mobile viewports.

### Out of Scope (Slice 2 — Autopilot)

- Autonomous background execution without explicit human approval (`confirmed: true`).
- Arbitrary shell command generation or direct GitHub write actions (auto-merge, force-push, permission approval).

## End-to-End Architecture

```text
Web Shell (InboxAgent.tsx)
  │  SDK DaemonClient (getInboxAgent / analyzeInbox / executeInboxActions / undoInboxAction)
  ▼
Daemon HTTP Routes (packages/cli/src/serve/routes/inbox-agent.ts)  [process-global]
  ├─ GET  /daemon/inbox/agent         → models, messages, defaultModelId (fastModel), audit[]
  ├─ POST /daemon/inbox/agent         → planInboxActions (C2) + candidate registration (C3)
  ├─ POST /daemon/inbox/agent/execute → executor.execute({ actionIds, confirmed: true })
  └─ POST /daemon/inbox/agent/undo    → executor.undo(executionId)
         │
         ▼
Runtime Adapter (packages/cli/src/serve/inbox/runtime-adapter.ts)
  ├─ resolveInboxFastModelId          → anchored selector\0baseUrl filtering + C1 resolver
  ├─ createInboxRuntimeInspector      → cached per-workspace sessions + watches + live/sidecar PR evidence
  └─ createInboxRuntimeExecutorDeps   → strict trusted workspace lookup, requireIdle archive/unarchive,
                                        shared-lock + generation-guarded + tail-primed admitSessionPrompt
```

## Route Ownership Classification

All four HTTP routes registered by `registerInboxAgentRoutes` are classified as **process-global**:

| Route                              | Ownership Class  | Gate                                                | Cache Header              |
| ---------------------------------- | ---------------- | --------------------------------------------------- | ------------------------- |
| `GET /daemon/inbox/agent`          | `process-global` | `strictGate` + `createPrimaryRuntimeCredentialGate` | `Cache-Control: no-store` |
| `POST /daemon/inbox/agent`         | `process-global` | `strictGate` + `createPrimaryRuntimeCredentialGate` | `Cache-Control: no-store` |
| `POST /daemon/inbox/agent/execute` | `process-global` | `strictGate` + `createPrimaryRuntimeCredentialGate` | `Cache-Control: no-store` |
| `POST /daemon/inbox/agent/undo`    | `process-global` | `strictGate` + `createPrimaryRuntimeCredentialGate` | `Cache-Control: no-store` |

Inside runtime inspection and execution, every session operation resolves strictly through `registry.getByWorkspaceId(workspaceId)` requiring `runtime.trusted && runtime.workspaceId === workspaceId` — **never** falling back to the primary runtime. `dispatchPrompt` additionally rejects internal/standalone runtimes (`isInternalWorkspaceRuntime`), verifies `resolveLiveSessionOwner(sessionId)` matches the exact runtime both before and inside `archiveCoordinator.runSharedMany([sessionId], ...)`, checks runtime generation currency (`captureRuntimeGenerationAssertion` + `runtime.generationGuard?.assertOpen()`), re-verifies idle state synchronously, primes the transcript tail UUID (`prefetchBridgeTranscriptTailUuid` + `withPrimedTranscriptTailUuid`), and calls `admitSessionPrompt` with a deterministic `inbox:<sha256>` idempotency key.

## Design Decisions and Rationale

### 1. Per-Event Optimistic Locking vs. Whole-Inbox 409

- **Decision**: Bind `createInboxConversation`'s `getContextKey` to the SHA-256 hash of live configured routes (including endpoints and API keys), rather than hashing the full event array. Keep the full `[events, routes]` hash strictly for follow-up conversation history invalidation.
- **Behavior**:
  - Mid-flight credential or provider route rotation fails closed with `409` and drops the in-flight response without registering candidates.
  - Mid-flight unrelated event churn returns `200` with the freshly planned result and clears stale follow-up history (`messages` reset on the next turn).
  - Each executable candidate carries its planned `(eventId, eventVersion)`. At execution time, `executor.execute` checks `isEventVersionCurrent(eventId, eventVersion)` per action: unchanged actions execute while mutated events return `skipped_stale` in the same batch.

### 2. Live Bridge + PR Sidecar Evidence Merge

- **Decision**: In `createInboxRuntimeInspector`, read live sessions from `runtime.bridge.listWorkspaceSessions(runtime.workspaceCwd)` (cached once per workspace per request) and merge active PR sidecar entries (`<sessionId>.pr.json`, verified by `sessionPrSidecarBelongsToCurrentProject`) over `row.prs` by URL.
- **Rationale**: `session-pr-refresh.ts` persists refreshed PR `state` and `activity` to sidecar files and calls `inbox.observePrs(...)` while an already-live bridge entry may retain the original binding. Merging sidecar PRs over `row.prs` ensures `InboxPrEvidence` reflects actual `merged` / `conflicting` / `failingCi` / `mergeReady` signals in production while remaining zero-overhead when sidecars are absent.
- **Worktree & Role Mapping**: `row.worktree.worktreeRemoved` is a `{ archiveKey: string }` object on `BridgeSessionSummary`, converted via `Boolean(row.worktree.worktreeRemoved)`. `pr.role === 'verify'` maps to `'verify'` and `pr.role === 'review' || pr.source === 'review'` maps to `'review'`, preserving observer-role suppression in `cluster.ts` and `plan.ts`.

### 3. Anchored `fastModel` Endpoint Resolution

- **Decision**: Implement `resolveInboxFastModelId` in `runtime-adapter.ts` to handle `selector\0baseUrl` persisted by settings. When `\0` is present, validate the anchored URL under the exact protocol/loopback rules as `inboxRoutes`, filter routes strictly by matching constructed wire endpoint, and then delegate to `resolveDefaultInboxModelId`.
- **Rationale**: Disambiguates duplicate opaque route IDs (`qwen-route:v1:...`) across endpoints while ensuring a deleted anchored provider never silently falls back to another provider exposing the same model ID.

### 4. Prompt-Injection Defense & Closed Action Surface

- Untrusted session/PR fields (`summary`, `title`, `tailExcerpt`, `failingChecks`) are truncated and treated strictly as data in `planInboxActions`.
- Hard blockers (`permission_requested`, `question_asked`, `pr_ready_to_merge`, `daemon_issue`, `state: 'human'`, missing evidence) are forced to `escalate_human` (`executable: false`).
- `POST /daemon/inbox/agent` registers only `executable: true` candidates of kind `archive_session` or `dispatch_playbook`. For `dispatch_playbook`, `promptText` is always server-rendered via `renderPlaybookPrompt(action.playbookId, { prNumber } | { prNumbers })` using the validated positive-integer PR number(s) observed during trusted runtime inspection (capped at `MAX_PROMPT_PRS = 8` for merged multi-PR actions) — never copied from model prose or client request payloads.
- `POST /daemon/inbox/agent/execute` enforces `confirmed: z.literal(true)`, one-shot candidate consumption, per-target in-flight locking, live `isSessionIdle` verification, and fail-closed `hasActivePrWatch` (`undefined` -> `skipped_watching`).
- Audit records persist atomically with `0600` permissions (`openSyncNoFollow` on restore) under `<runtimeBaseDir>/serve/inbox/<scope>.audit.json`.

## Constraints and Risks

- **TS file-size ratchet**: `packages/cli/src/serve/server.ts` exceeds 5,000 lines and enforces a `+30` net-line cap. All inspection, `fastModel` anchor logic, and execution plumbing live in `runtime-adapter.ts`, keeping `server.ts` well below the cap.
- **Cold active disk sessions & inbox pruning**: When a session is not resident in `runtime.bridge.listWorkspaceSessions` (and the bridge responded cleanly without throwing), `createInboxRuntimeInspector` and `isSessionIdle` fall back to verifying an active regular (non-symlink, non-empty) transcript via `SessionService` (failing closed on corrupt `.worktree.json` sidecars), and `dispatchPrompt` restores verified cold active sessions on demand via `restoreSessionCore` under the workspace generation guard before entering `archiveCoordinator.runSharedMany` and `admitSessionPrompt`. The inbox collector (`collector.ts` / `events.ts`) evicts archived live rows, expired `turn_completed`/`sub_session_completed` rows, and cold rows whose active transcript is archived, missing, or symlink-hidden.
- **No auto-merge or permission approval**: By design, `pr_ready_to_merge`, `permission_requested`, and `question_asked` remain non-executable human escalations.

## Validation Plan and Acceptance Criteria

1. **Build, Typecheck & Bundle**: `npm run build`, `npm run typecheck`, and `npm run bundle` all exit `0`.
2. **Unit Tests**: All targeted CLI (`inbox/*`, `routes/inbox-agent.test.ts`), SDK (`DaemonClient.inbox-agent.test.ts`, `daemon-public-surface.test.ts`), and Web Shell (`InboxAgent.test.tsx`, `event-inbox-i18n.test.ts`, `EventInboxPanel.test.tsx`) suites pass.
3. **Static & Ratchet Gates**: Prettier, Oxlint, ESLint, and `scripts/ts-file-size-ratchet.mjs` pass on `7347d91a1e1c..HEAD`.
4. **Real Packaged Daemon + Multi-Protocol Stub + Headless Chromium Acceptance**:
   - Isolated `dist/cli.js serve --web` process (all inherited `QWEN_*` variables stripped, temporary `HOME` and `QWEN_RUNTIME_DIR`).
   - Local loopback stub serving both OpenAI and Anthropic protocols with `fastModel: "anthropic:claude-inbox"`.
   - `GET /daemon/inbox/agent` returns both models and `defaultModelId: "claude-inbox(anthropic)"`.
   - `POST /daemon/inbox/agent` calls the Anthropic stub, returns `stats`, L0 `archive_session`, L1 `dispatch_playbook` with server-rendered `promptPreview`, and read-only `escalate_human`.
   - `POST /daemon/inbox/agent/execute` archives the target session on disk while returning `skipped_stale` for a concurrently mutated sibling event in the same batch.
   - `POST /daemon/inbox/agent/undo` unarchives the session on disk and transitions the audit entry to `undone` (`canUndo: false`).
   - Headless Chromium on both desktop (`1360x900`) and mobile (`390x844`) verifies model pre-selection, analysis rendering, plain-text `promptPreview`, approve & run, audit trail, Undo flow, zero `pageerror`, and zero unexpected 4xx/5xx responses.
