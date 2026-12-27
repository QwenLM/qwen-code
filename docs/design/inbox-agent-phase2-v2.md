# Inbox Agent Phase 2 V2-P2: Production Daemon Wiring, Live Capture & End-to-End Verification

[English](inbox-agent-phase2-v2.md) | [简体中文](inbox-agent-phase2-v2.zh-CN.md)

2026-12-23 · Delta over [Phase 2 S0–S12 Contract](inbox-agent-phase2.md). This document records the V2-P2 production daemon wiring decisions, live-capture and experience-injection boundaries, and verification contracts without modifying frozen large files (`server.ts`, `DaemonClient.ts`, `acpAgent.ts`, `Session.ts`, `session-control-plane.ts`).

## Architecture & Module Ownership

To keep existing daemon entrypoints minimal and preserve strict file-size ratchets, all Phase 2 runtime assembly lives in a dedicated module [`packages/serve/src/inbox/daemon-agent-learning.ts`](../../packages/serve/src/inbox/daemon-agent-learning.ts) invoked from `startDaemonInboxAgent(...)` in `daemon-agent.ts`.

### Process-Global Control Plane with Live Workspace Scoping

All 5 route groups (13 endpoints) under `/daemon/inbox/agent/learning/*` and `/daemon/inbox/agent/manage*` are mounted on the process-global Inbox Agent router with:

- `strictGate` (`401` for unauthorized requests),
- primary daemon credential check (`createPrimaryRuntimeCredentialGate`, `403` otherwise),
- `Cache-Control: no-store` on every response (including fail-closed `503` handlers when any learning store fails integrity checks at boot).

Workspace-scoped reads, writes, backfill, replay, mining and management re-evaluate live workspace visibility. The S8 global clear without a workspace ID is a deliberate process-wide deletion requiring the primary credential. For workspace-scoped operations both conditions must hold:

1. `registry.getByWorkspaceId(id)` exists, matches `workspaceId === id`, is `trusted === true`, is not an internal workspace (`!isInternalWorkspaceRuntime(rt)`), is not an SSH workspace (`!rt.routeFileSystemFactory?.sshWorkspace`), and has an open generation guard (`!rt.generationGuard?.closed`);
2. `readUserInboxAgentSettings().workspaceIds.includes(id)`.

S8 uses `listAllEntries()` for directory ownership checks, not authorization. Hidden entries participate in collision detection. When directory ownership is ambiguous or the registry is incomplete, backfill skips sidecars without `.cwd.json`. Replay and stored proposal reports require `modeShiftCounts.toOff` even when zero.

### Private Storage Layout (`0600` Outside Project Trees)

All Phase 2 durable files derive sibling paths from the daemon-private `auditFilePath` (never inside any repository workspace) with `0700` parent directory and `0600` atomic writes:

- S8 Episodes: `resolveInboxEpisodesFilePath(auditFilePath)` (`*.episodes.json`)
- S9 Experience: `resolveInboxExperienceFilePath(auditFilePath)` (`*.experience.json`)
- S10 Proposals: `resolveInboxProposalsFilePath(auditFilePath)` (`*.proposals.json`)

If any learning store fails startup validation (e.g. corrupt JSON or unsafe permissions), `createDaemonInboxLearning` mounts authenticated `no-store` fallback handlers returning `503` for `/daemon/inbox/agent/learning` and `/daemon/inbox/agent/manage` and returns no-op hooks so Phase 1 Inbox Agent scheduling and manual Copilot/Autopilot remain unaffected.

## Live Capture & Experience Injection Wiring

Learning defaults to off. The new routes do not start background scans or change manual planning and legacy Autopilot permissions. Management uses the configured Inbox model first. With no explicit selection it honors the existing `fastModel` endpoint binding; a stale or ambiguous binding fails closed. Only when neither is configured does it use the first available Inbox route. The following callbacks connect Phase 1 execution to the learning stores:

1. **Human Case Decisions (`routes/inbox-agent-cases.ts`)**: `POST /daemon/inbox/agent/cases/:id/decision` snapshots the case and PR signals before `store.decide(...)` and invokes `captureDecision` only on success. This preserves the decision, policy IDs and evidence across `redirect`. Event lookup matches workspace, ID and version, not just ID. `retry` and cancellations without a decision are not training samples. The original `onDecision` still wakes the runner even when capture fails.
2. **Confirmed Archive Undo (`inbox/executor.ts`)**. `InboxAgentExecutor` fires `onUndo` listeners only after `commitConfirmedUndo` persists the undo. Listener errors cannot roll it back. To attribute the undo, capture filters by workspace and decision ID before checking case visibility and matching the archive receipt. Unrelated cases require no settings reads.
3. **Case Execution Outcomes & Gated Experience Retrieval (`inbox/case-execution.ts` & `inbox/case-plan.ts`)**:
   - When `execute` (`complete_case`) or `reconcile` (`archive_session`, `readonly_diagnosis_ready`, or verified `completed`) reaches a settled outcome, `onCaseOutcome` records a live S8 outcome episode (caught on error).
   - During `decide`, `active` workspace experience entries are read only when `resolveInboxAgentLearningSettings(settings).enabled === true` and the workspace is authorized.
   - In `planInboxCase`, when `learningEnabled === true` and `experienceEntries` is non-empty, `loadStructuredInboxKnowledge` enforces the shared 8-slot per-project cap (at most 4 experience slots, never displacing static project knowledge) and marks every experience item `untrusted: true, grantsAuthority: false`. When `learningEnabled !== true` or no active experience exists, the existing `loadInboxKnowledge` path runs unchanged.
4. **Scope & Revocation Reconciliation (`inbox/daemon-agent.ts`)**: `PATCH /daemon/inbox/agent/settings`, proposal `decide`/`rollback`, `/manage/apply`, and runner settings/authorization transitions invoke `reconcileScope()`, marking `pending` or `snoozed` proposals `superseded` when their workspace is revoked or invalidated while avoiding re-entrancy inside `commitSettingsAndProposal`.

### Replay and backfill

Each replay reads persisted settings once and intersects their workspace IDs with the currently trusted local runtimes. Revoking one workspace leaves the others available for replay. Mining and management read all retained episodes for each authorized workspace in one pass per synchronous stage. Mining rechecks the scope and evidence after asynchronous work. The HTTP page limit stays at 100.

For case decisions, the workspace, correlation key, case ID, decision ID and human action identify a choice across live capture and backfill. The live record takes precedence, including when reopening older ledgers. Execution milestones are distinct by outcome and remain available for inspection. When a matching human choice exists, mining, replay and the corpus digest count only the choice. Backfill uses the mode saved on each execution intent. For older intents it uses the case mode only if the decision still owns the case context.

Within authorized workspaces, replay links outcomes to human choices before applying `sinceDays` to the choice timestamp. The private ledger remembers this link on each outcome so eviction of the choice cannot turn the outcome into a negative sample. Unlinked outcomes still count. The HTTP episode format is unchanged.

When rebuilding feedback for a dispatched playbook, backfill uses the policy IDs saved with the intent. A matching session creation receipt in the same case establishes private ownership. The episode stores the ownership category without copying the session ID.

## Acceptance Criteria Mapping

The backend checks for the [Phase 2 contract](inbox-agent-phase2.md) combine `daemon-agent-learning.test.ts` with `phase2-learning.process.test.ts`. From `packages/serve`, the latter runs the built `dist/cli.js` with an isolated home, a loopback model and a fake `gh`. It exercises all 13 endpoints through `DaemonClient` and `createInboxLearningClient`. Desktop and mobile browser checks are separate.

1. With `learning.enabled === false`, no episodes are written and `backfill`/`mine` return `403`. Once enabled, `episodes.json` has mode `0600` and contains no credentials, raw PR comments or transcripts.
2. Two trusted workspaces sharing PR `#42` stay isolated. Requests naming an untrusted workspace return `403`; revocation hides its records and marks affected pending proposals `superseded`.
3. Repeated `reject` corrections yield `tighten_policy`. Using `editedPolicy` to add workspaces, raise `mode`, enable `maintain_pr`, `resume_session` or `archive_session`, or proposing `create_session` when creation is disabled returns `403`. A stale revision returns `409`. Rollback restores the original policy.
4. Frozen S11 replay produces identical `corpusDigest` and metrics on repeated calls with zero model invocations and `falsePositiveCount > 0` for previously rejected samples.
5. S12 `/manage` returns a read-only `answer` with verified `citations`. A single workspace cannot change the global mode on behalf of multiple workspaces. A global `proposal` includes a replay report and takes effect only after `/manage/apply` with a matching `settingsRevision` (`409` for a stale or repeated confirmation). Episodes, experience and proposals survive a same-port daemon restart.
