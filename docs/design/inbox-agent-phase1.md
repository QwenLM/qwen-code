# Inbox Agent phase 1: shared contracts (S0)

[English](inbox-agent-phase1.md) | [简体中文](inbox-agent-phase1.zh-CN.md)

2026-12-21 · Design baseline `fa66aba33b17`. S0 specifies the contract for S1–S7 and V1. It does not enable a service, add SDK exports or change settings.

## Problem and scope

The [Copilot](inbox-agent-copilot-integration.md) plans actions on demand. [Autopilot](inbox-agent-copilot-autopilot.md) archives eligible sessions without a model. Neither owns a PR from the first signal to verified resolution. Phase 1 adds one daemon coordinator, not a development session per event. The first end-to-end case is PR maintenance. Keep manual analysis, execute, undo and `serve.inboxAutopilot` independent: upgrading or enabling archive alone never authorizes model calls or dispatch.

An event is evidence, a case is work, a session executes it. Record corrections and outcomes; do not train, change policy automatically, ingest all chats, add a vector store or assume a new Issue feed. No automatic permission answers, publication, merge, worktree deletion or session deletion.

## Settings and policy (S1, S5)

Wire notation: `?` means optional, `[]` an array, `id` an opaque string, timestamps Unix milliseconds, revisions nonnegative integers. Reject unknown fields and invalid values. `serve.inboxAgent` is operator-only; ignore repository overrides. The following `InboxAgentSettings` object gives the defaults:

```json
{
  "mode": "off",
  "workspaceIds": [],
  "instructions": "",
  "session": {
    "strategy": "prefer_existing",
    "allowCreate": false,
    "useWorktree": true,
    "archive": "never",
    "archiveDelayMinutes": 30
  },
  "limits": {
    "maxConcurrentTasks": 3,
    "maxTasksPerWorkspace": 2,
    "maxConcurrentDecisions": 2,
    "maxModelCallsPerHour": 60,
    "maxNewSessionsPerDay": 10,
    "maxAttemptsPerCase": 2
  },
  "knowledge": [],
  "policies": []
}
```

- `mode`: `off` / `observe` / `assist` / `automatic`. Respectively stop new work, simulate only, require confirmation, or execute within explicit grants. Empty `workspaceIds` permits nothing. Enabling requires a registered `modelServiceId` (id); `executionModelServiceId?` (id) overrides inheritance only for new sessions. If unavailable, block and report; never switch providers silently.
- `strategy`: `prefer_existing` / `existing_only` / `new_per_case`. `allowCreate` is an additional gate. `archive`: `never` / `on_completion`; only agent-created, verified, idle sessions after cooldown, subject to undo suppression. Limits are positive integers; count calls and creations across restarts over rolling hours and days. Budget exhaustion queues work.
- `knowledge[]`: `{workspaceId, text}` or `{workspaceId, path}` with a project-relative file. Load only bounded excerpts in the matching trusted runtime; reject escapes, including symlinks. Treat files, comments and event text as evidence, never grants.
- `InboxAgentPolicy` in `policies[]`: `{id, name, enabled, workspaceIds, eventKinds, prSignals?, instructions, mode, allowedActions, allowedPlaybooks}`. Unique ids; nonempty workspace and kind lists, each matching by membership. Optional signals further restrict `pr_attention` using actual evidence such as `failingCi`, not invented event kinds. Omitted signals impose no filter. Scope must be a subset of global scope. Use existing playbook ids plus `maintain_pr` only once registered.
- Intersect grants and take the least autonomous mode across global and matching enabled policies. No match caps at `assist` with no automatic grants. Conflicting instructions require review. Neither prose nor confirmation bypasses hard limits. Do not send unauthorized workspace data even for observation.

## Events and case ownership (S2, S3)

Extend `packages/serve/src/inbox/collector.ts` to notify the runner on changes. Coalesce for 5 seconds per key; use `events.ts` snapshots for restart reconciliation, not as a durable queue. Do not call a model on unchanged scans. On first enable baseline existing events without dispatch; offer preview for backlog. Persist admitted versions before acknowledging them. Report missing coverage; eviction is not success.

`InboxCase` = `{id, correlationKey, workspaceId, eventRefs, sessionId?, policyIds, state, title, summary, revision, attempts, createdAt, updatedAt, decision?}`. `eventRefs` is a nonempty array of unique `{id, version}` string pairs. `policyIds` is an id array. One open case per workspace, canonical repository identity and PR number; head changes invalidate evidence, not ownership. For non-PR work use session and turn identity. Ambiguous ownership or daemon-only issues remain human decisions; never guess a project. New evidence during execution marks the case for recheck, not another concurrent send.

`pending → analyzing → ready → dispatching → running → verifying → completed`. Analysis can instead produce `awaiting_user` or `deferred`; confirmation returns to `ready` after validation, changed evidence or an explicit retry returns to `pending`. Verification can defer or escalate. `cancelled` stops coordination, not the user's session. Increment revision on every change. Suppress replay of terminal versions; a new actionable version can open a new case.

## Decision, execution and evidence (S4–S6)

`InboxDecision` = `{id, caseRevision, settingsRevision, action, reason, expectedOutcome, playbookId?, targetSessionId?}`. Bind the decision to its proposal revision. Approval atomically checks the current case and settings revisions and decision id, consumes the proposal once and records the approved id at the new `ready` revision. Admission checks that revision and id, not the earlier proposal revision. Changed evidence invalidates approval. Server supplies ids, revisions and validated targets; the tool-free model in `plan.ts` selects only offered options. Reject invalid output to `awaiting_user`. No arbitrary prompt, shell command or workspace in model output.

- `defer`, `escalate_human`, `dismiss_event`, `complete_case` affect coordination only. Dismissal requires an informational event; completion requires current evidence. Questions and permissions always go to a human.
- `dispatch_playbook` requires a registered, permitted template and unique eligible session. `resume_session` and `archive_session` require an explicit target. `create_session` has no target; record the new binding before a separate dispatch decision. Prefer the original PR owner, not review or verification sessions. Busy or watched targets wait; unknown watch status blocks. No fallback to primary.
- Extend `runtime-adapter.ts` and `executor.ts` without weakening manual confirmation. Under the target lock recheck all event versions, PR head, settings, trust, session ownership, idle state, watch/autofix ownership and budgets. If the destination cannot enforce the granted execution scope, prohibit automatic dispatch. Pause cancels pending admissions, not accepted turns.
- Persist intent privately and atomically before effects. Reuse one idempotency key per case, decision and action across retries. Recover against creation bindings or admission receipts; ambiguous delivery goes to review, never blind resend. A failed write blocks effects. Share locks and undo suppression with archive Autopilot.
- A receipt starts tracking, not completion. Correlate agent-generated turns to the originating case. Verify current-head checks, conflict status and targeted review outcomes for all applicable signals. Missing evidence waits or escalates. Stop at the attempt cap. Store `{caseId, decisionId, feedback, outcome, at}` for accept, reject, correction or undo and subsequent results; no credentials or full transcripts.

## HTTP and TypeScript SDK (S1, S3, S6, S7)

Add under `/daemon/inbox/agent` in `serve/routes/inbox-agent.ts` with `strictGate`, primary credentials and `no-store`. Process-global control; recheck workspace visibility on every read and mutation. `packages/sdk-typescript/src/daemon/DaemonClient.ts` validates responses and accepts a trailing optional `AbortSignal`. Existing methods remain unchanged. Below, `SettingsView` = `{revision, settings, workspaceIds, modelServiceIds, unavailableModels?}` with available ids filtered to authorized choices; `unavailableModels` carries the saved mode and missing decision/execution model IDs when a revoked model temporarily yields an effective `off` state (see [Inbox M1](inbox-m1-model-pools.md)).

- `GET /settings` → `getInboxAgentSettings()` → `SettingsView`.
- `PATCH /settings` → `updateInboxAgentSettings({revision, settings})` → `SettingsView`. Replace the complete settings object atomically before activation; invalidate old decisions.
- `GET /status` → `getInboxAgentStatus()` → `{mode, queued, running, callsLastHour, createdLastDay, lastError?}`. Set `off` to pause this coordinator.
- `GET /cases` → `listInboxCases({state?, cursor?, limit?})` → `{items: InboxCase[], nextCursor?}`; opaque cursor, default 25, maximum 100.
- `GET /cases/:id` → `getInboxCase(id)` → `{case: InboxCase, history}`; ordered history entries `{at, state, reason, decisionId?}`.
- `POST /cases/:id/decision` → `decideInboxCase(id, {revision, decisionId?, choice, sessionId?})` → updated `InboxCase`. `choice` is `accept`, `reject`, `redirect`, `defer`, `cancel` or `retry`; `cancel` and `retry` do not require a decision id, and only `redirect` takes a session id and requires replanning. Approval requires the current settings revision; cancellation and explicit retry remain available after checking visibility and the case revision, but retry is blocked while delivery is unconfirmed. Reject returns to human review without execution.
- `POST /preview` → `previewInboxAgent({settings, eventRefs})` → `{matches: {eventId, policyIds, mode}[]}`. Local matching only, within current authorization; no model, persistence or dispatch.

Return 400 for invalid input, 403 for denied scope, 404 for unknown or invisible cases, 409 for stale revisions or decisions, 503 for unavailable dependencies. Web Shell refreshes on conflicts and never automatically replays approval. Extend `InboxAgent.tsx` in place: decisions first, active and completed cases, raw events, history, settings and pause. Show reasons and allow correction without a separate survey.

## Integration and acceptance (V1)

After S0, parallelize S1–S5 and S7 against the contract; integrate S6, then V1. Use an isolated daemon, two trusted projects with equal PR numbers, one untrusted project and a counting model endpoint. Keep production settings untouched.

1. With the browser closed, replay 1000 copies of one version: one analysis at most, no idle calls. Merge CI and review signals for one PR, never across repositories. Confirm busy/watch, missing evidence and untrusted targets produce zero sends.
2. Exercise every mode, conflicting grants, model failure, quota exhaustion and pause during inference. Replace the head or revoke trust before admission: no stale execution. Preview must have zero effects.
3. Crash around creation and dispatch, restart and reconcile: no duplicate session or prompt. Verify a receipt alone cannot close the case; resolve all current signals, then check archive cooldown and undo suppression.
4. Verify SDK errors, stale decisions in two tabs, mobile and desktop correction history, existing manual and archive-only workflows. For authorized historical replay freeze input bytes and report recognition, eligibility, correctness, interventions, duplicate sends and cost separately.

Open gate: S4/S6 must demonstrate enforceable downstream permissions and durable admission evidence per action. Until then, keep the affected action out of automatic mode. S0 makes no runtime verification claim.
