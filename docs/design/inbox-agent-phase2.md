# Inbox Agent phase 2: behavior learning and policy suggestions (S8–S12 contracts)

[English](inbox-agent-phase2.md) | [简体中文](inbox-agent-phase2.zh-CN.md)

2026-12-22 · Design baseline `23f7938cbd61` (adapted to `packages/serve/src/` layout on `origin/main` `f870a356ad24`). This contract specifies Phase 2 slices S8–S12 and Phase 2 integration acceptance (V2-P2). It does not enable learning services, add SDK exports, or change default settings.

## Problem and scope

[Phase 1](inbox-agent-phase1.md) established the daemon Inbox Agent coordinator, case persistence, PR evidence gates, restricted private threads, and the read-only diagnosis playbook `diagnose_pr_readonly`. Operators can configure rules manually and correct decisions one by one, and the case store already persists lightweight feedback records (`{caseId, decisionId, feedback, outcome, at}`). However, the agent cannot yet learn from recurring operator actions or corrections, retrieve project-scoped experience, evaluate draft policy changes against frozen historical evidence, or accept natural-language policy management.

Phase 2 turns recorded operator decisions and outcomes into auditable, reversible policy and knowledge proposals: **record episodes -> retrieve bounded experience -> mine patterns -> replay on frozen samples -> operator confirms via CAS -> rollback on regression**.

### Non-goals and hard boundaries

- No model fine-tuning, no vector database, and no external embedding service.
- No silent or automatic mutation of `serve.inboxAgent` settings or policies; every change requires explicit operator confirmation with compare-and-swap (`settingsRevision`). Autonomous low-risk adaptation belongs to Phase 3 (S16).
- **Learning never grants new authority.** Proposals cannot add unauthorized workspaces, raise `mode` above the global cap, enable `allowCreate`, raise rate limits, approve permissions, merge PRs, delete worktrees/sessions, or unlock production-disabled actions/playbooks (`resume_session`, `maintain_pr`, `investigate_pr_ci`, `address_pr_review`, `resolve_pr_conflict`, `post_merge_worktree_cleanup`).
- No default background scan of historical chat transcripts; backfill is strictly operator-triggered and bounded.
- Preserve complete independence of legacy manual [Copilot](inbox-agent-copilot-integration.md), archive-only [Autopilot](inbox-agent-copilot-autopilot.md), and all Phase 1 endpoints.

## Learning settings extension (S8–S12)

Wire notation matches [Phase 1](inbox-agent-phase1.md): `?` means optional, `[]` an array, `id` an opaque string (nonempty, no control characters), timestamps Unix milliseconds, revisions nonnegative integers. Reject unknown fields and invalid values.

Extend `serve.inboxAgent` (operator-only; repository overrides ignored) with an optional `learning` block. Omitting `learning` is valid and equals the following defaults so Phase 1 configurations remain 100% compatible:

```json
{
  "learning": {
    "enabled": false,
    "maxEpisodes": 2000,
    "retentionDays": 90,
    "minPatternSupport": 5,
    "minAgreementRate": 0.8
  }
}
```

- `enabled`: defaults to `false`. Upgrading never activates episode recording, pattern mining, or experience injection automatically.
- `maxEpisodes`: positive integer capped at `10000` (FIFO eviction per daemon).
- `retentionDays`: positive integer capped at `365`.
- `minPatternSupport`: integer `>= 3` (minimum distinct consistent episodes before emitting a positive pattern proposal; negative correction patterns may trigger at `>= 2` repeated corrections of the same error).
- `minAgreementRate`: finite number in `[0.5, 1.0]` required for positive policy proposals.

## S8: Behavior episode ledger and opt-in backfill

Phase 1's `case-store.ts` feedback array captures `{caseId, decisionId, feedback, outcome, at}` without full decision context. S8 introduces a dedicated private single-writer atomic store (`0600` file under daemon private inbox storage, outside project roots) for structured `InboxEpisode` records:

`InboxEpisode` = `{id, source: 'live' | 'backfill', workspaceId, correlationKey, eventKind, prSignals[], sessionOwnership: 'developer' | 'agent_private' | 'none' | 'ambiguous', hadActiveWatch, proposedAction?, proposedPlaybook?, proposedMode?, policyIds[], humanAction: 'accept' | 'reject' | 'redirect' | 'defer' | 'cancel' | 'undo' | 'manual_archive' | 'none', selectedTargetKind?: 'existing_developer' | 'agent_private' | 'new_session' | 'other', outcome: 'completed' | 'readonly_diagnosis_ready' | 'reverted' | 'escalated' | 'cancelled' | 'expired', caseId?, decisionId?, summary, recordedAt}`.

- **Data minimization**: `summary` is sanitized (control characters stripped, single-line, `<= 256` Unicode code points). Never persist API keys, environment variables, raw PR comment bodies, file contents, or full conversation transcripts.
- **Live capture**: hook into `case-store` decision settlement, `executor` undo confirmation, and `case-execution` verification completion when `learning.enabled === true` and `workspaceId` is currently authorized. Failed episode writes never block or break core case execution.
- **Opt-in historical backfill**: triggered only by explicit operator request naming authorized `workspaceIds`, `sinceDays` (`1..90`), and `maxSessions` (`1..200`). Reads only existing PR sidecar metadata (`.pr.json`), inbox audit logs, and case journals in trusted runtimes; never scans arbitrary chat messages or project `.env` files. Idempotent by deterministic `(source, workspaceId, correlationKey, recordedAt)` dedup key.
- **Retention, revocation, and deletion**: evict entries older than `retentionDays` or beyond `maxEpisodes`. Revoking or removing a workspace hides its episodes immediately on read and supports explicit deletion by workspace or globally.

## S9: Structured knowledge and experience retrieval

Extend `packages/serve/src/inbox/knowledge.ts` without introducing a vector store or embedding service. Organize knowledge into four explicit layers:

| Layer         | Source                                          | Scope                           | Trust & Authority                                     |
| ------------- | ----------------------------------------------- | ------------------------------- | ----------------------------------------------------- |
| `global`      | Operator `instructions` / global notes          | Daemon-wide                     | Preference only; cannot bypass hard limits            |
| `project`     | Existing Phase 1 `knowledge[]` (`path`/`text`)  | Single trusted `workspaceId`    | Untrusted evidence; `O_NOFOLLOW` + canonical bounds   |
| `operational` | Metadata of registered allowed playbooks/skills | Registered catalog              | Describes capabilities; never grants new actions      |
| `experience`  | Curated `InboxExperienceEntry` records          | Single authorized `workspaceId` | Untrusted evidence; traceable to `evidenceEpisodeIds` |

`InboxExperienceEntry` = `{id, workspaceId, eventKinds[], prSignals?[], title, guidance, evidenceEpisodeIds[], status: 'active' | 'stale' | 'disabled', createdAt, updatedAt}`.

- **Deterministic retrieval**: filter strictly by `entry.workspaceId === case.workspaceId`, `entry.status === 'active'`, membership of `eventKind`, and non-empty intersection of `prSignals` when specified. Rank deterministically by `(signalOverlapCount desc, evidenceEpisodeIds.length desc, updatedAt desc)`.
- **Shared injection budget**: `project` excerpts and retrieved `experience` entries share the Phase 1 per-workspace cap (at most 8 items total, each `<= 4096` UTF-8 bytes; reserve at most 4 slots for `experience` so static project docs are never starved). Never leak entries across workspaces.
- **Lifecycle controls**: operators can create, edit, mark `stale`, mark `disabled`, or delete entries and inspect linked `evidenceEpisodeIds`. Marking an experience `stale` or `disabled` excludes it from planning immediately.

## S10: Pattern mining and policy proposal lifecycle

S10 turns accumulated `InboxEpisode` records into reviewable `InboxPolicyProposal` objects via deterministic aggregation first, with optional tool-free model wording polish for human-readable rationale only:

`InboxPolicyProposal` = `{id, kind: 'create_policy' | 'tighten_policy' | 'update_policy' | 'experience_candidate', workspaceId, status: 'pending' | 'accepted' | 'dismissed' | 'snoozed' | 'superseded' | 'rolled_back', targetPolicyId?, draftPolicy?, draftExperience?, rationale, evidenceEpisodeIds[], supportCount, agreementRate, contradictionCount, replaySummary, settingsRevision, snoozeUntil?, previousPolicy?, createdAt, updatedAt}`.

- **Positive pattern mining**: group authorized episodes by `(workspaceId, eventKind, sorted prSignals, sessionOwnership)`. Emit a candidate only when `supportCount >= learning.minPatternSupport` and `agreementRate >= learning.minAgreementRate`, and no equivalent enabled policy already covers the exact pattern.
- **Correction-first mining**: when `>= 2` recent episodes in the same group record `reject`, `redirect`, or `undo` against an existing enabled policy, prioritize a `tighten_policy` proposal (lowering `mode`, removing an offending action/playbook, or narrowing `prSignals`) or an `experience_candidate` documenting the operator's correction.
- **Non-escalation invariants (enforced in code before persistence and again before apply)**:
  1. `draftPolicy` must pass `inboxAgentSettingsSchema` policy validation with `workspaceIds` strictly equal to `[proposal.workspaceId]` and authorized in current global `settings.workspaceIds`.
  2. `draftPolicy.mode` cannot exceed current global `settings.mode`. Without an existing enabled policy on the same workspace already granting `automatic` for every proposed action/playbook, `draftPolicy.mode` is capped at `'assist'`. `tighten_policy` proposals can never raise `mode` or expand `allowedActions`/`allowedPlaybooks`.
  3. `allowedActions` and `allowedPlaybooks` are intersected against the production-supported capability set (`defer`, `escalate_human`, `dismiss_event`, `archive_session`, `create_session` only if global `allowCreate` is already `true` and `useWorktree` is `false`, and `dispatch_playbook` only with `diagnose_pr_readonly`). Mutating playbooks and `resume_session` are rejected.
- **Atomic CAS apply and rollback**: accepting a proposal requires the caller's current `settingsRevision` and optional operator edits (revalidated against all invariants), persists the updated settings atomically via `InboxAgentSettingsService.update(...)` (`409` on revision conflict), stores `previousPolicy` (or `null` for newly created policies) in private proposal history, and exposes a one-click rollback action that restores the prior policy via CAS without losing other concurrent settings edits. Mark pending proposals `superseded` whenever global scope changes or the workspace is revoked.

## S11: Frozen-corpus replay and shadow evaluation

Every S10 proposal and S12 policy change must be evaluated by S11 before operator confirmation. S11 provides deterministic, zero-side-effect replay against a frozen snapshot of authorized local episodes:

`InboxReplayReport` = `{id, corpusDigest, workspaceIds[], sampleCount, matchedCount, eligibleCount, agreementRate, exactActionMatchCount, falsePositiveCount, conflictCount, estimatedHumanDelta, estimatedCallsSaved, modeShiftCounts: {toObserve, toAssist, toAutomatic, unchanged}, samples[], computedAt}`.

Each entry in `samples[]` (capped at 50 detailed rows) = `{episodeId, eventKind, prSignals[], baselineMode, candidateMode, baselineAllowed, candidateAllowed, humanAction, verdict: 'agree' | 'disagree' | 'false_positive' | 'conflict' | 'unmatched'}`.

- **Frozen input reproducibility**: sort selected episodes deterministically by `(recordedAt asc, id asc)`, serialize the canonical projection, and compute SHA-256 `corpusDigest`. Comparing baseline settings against candidate settings always runs over the exact same frozen byte sequence so newly arriving events never skew results.
- **Zero side effects**: replay executes purely in memory using `matchInboxPolicies` and deterministic eligibility checks. It makes zero model calls by default, zero GitHub calls, zero case writes, zero session mutations, and consumes zero hourly runner budget.
- **False-positive guardrail**: any episode where the human previously chose `reject`, `cancel`, `undo`, or `none`, yet the candidate policy would now match and admit an execution action, increments `falsePositiveCount` and flags `verdict = 'false_positive'`. Proposals with `falsePositiveCount > 0` must display an explicit warning in the confirmation view.

## S12: Conversational policy and learning management

S12 lets operators manage policies, experience, and explanations in natural language without touching the existing read-only triage conversation contract (`POST /daemon/inbox/agent`).

Add a dedicated two-phase management channel:

1. **Interpret & propose** (`POST /daemon/inbox/agent/manage`): accepts `{message, conversationId?, workspaceId?}`. Uses a tool-free model over sanitized current settings metadata, recent case history summaries, episode aggregates, and experience titles (filtered to authorized workspaces). The server strictly validates the model's structured JSON reply into either:
   - `kind: 'answer'` (read-only explanation backed by cited `caseIds[]` / `episodeIds[]` / `policyIds[]`; must never fabricate uncited causal claims), or
   - `kind: 'proposal'` carrying a server-validated `InboxManagementProposal` (`{id, settingsRevision, operation, summary, diffPreview, replayReport?, expiresAt}`) with `operation` restricted to `patch_mode`, `upsert_policy`, `disable_policy`, `rollback_policy`, `update_experience`, `apply_proposal`, or `dismiss_proposal`.
2. **Confirm & apply** (`POST /daemon/inbox/agent/manage/apply`): accepts `{proposalId, settingsRevision}`. Validates expiry (`<= 15m`), one-time consumption, current workspace authorization, non-escalation invariants, and `settingsRevision` CAS (`409` on conflict) before applying atomically.

- **Prompt injection and non-escalation**: treat event summaries, PR titles, and experience text as untrusted data; only the operator's authenticated management message can request a proposal, and the model can never bypass hard limits, add unregistered workspaces/models/playbooks, or apply changes without the separate `/manage/apply` confirmation call.

## HTTP and TypeScript SDK contracts

Add all Phase 2 routes under `/daemon/inbox/agent/learning` and `/daemon/inbox/agent/manage` in new focused route modules (keeping `packages/serve/src/routes/inbox-agent.ts` and `packages/serve/src/server.ts` within file-size ratchet limits). Every endpoint requires `strictGate`, primary daemon credentials, and `Cache-Control: no-store`. Process-global control plane; recheck live workspace visibility and trust on every read and mutation.

Place new TypeScript SDK helpers in focused sibling modules (`packages/sdk-typescript/src/daemon/inbox-learning.ts` and `inbox-learning-requests.ts`) so `DaemonClient.ts` stays within its net line-growth limit. Every SDK method validates responses strictly and accepts a trailing optional `AbortSignal`.

| HTTP Route                              | SDK Method                                                                        | Request / Response Contract                                                    |
| --------------------------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `GET /learning/episodes`                | `listInboxEpisodes({workspaceId?, eventKind?, cursor?, limit?})`                  | `{items: InboxEpisode[], nextCursor?}`; opaque cursor, default 25, max 100     |
| `POST /learning/backfill`               | `backfillInboxEpisodes({workspaceIds, sinceDays, maxSessions})`                   | `{scannedSessions, addedEpisodes, skippedDuplicates}`                          |
| `DELETE /learning/episodes`             | `clearInboxEpisodes({workspaceId?})`                                              | `{deletedCount}`                                                               |
| `GET /learning/experience`              | `listInboxExperience({workspaceId?, status?})`                                    | `{items: InboxExperienceEntry[]}`                                              |
| `POST /learning/experience`             | `upsertInboxExperience(entry)`                                                    | `InboxExperienceEntry` (create or update; validates authorized `workspaceId`)  |
| `DELETE /learning/experience/:id`       | `deleteInboxExperience(id)`                                                       | `{deleted: true}`                                                              |
| `GET /learning/proposals`               | `listInboxProposals({workspaceId?, status?})`                                     | `{items: InboxPolicyProposal[]}`                                               |
| `POST /learning/proposals/mine`         | `mineInboxProposals({workspaceIds?})`                                             | `{created: InboxPolicyProposal[], skippedExisting}`                            |
| `POST /learning/proposals/:id/decide`   | `decideInboxProposal(id, {settingsRevision, choice, editedPolicy?, snoozeDays?})` | `choice`: `accept` / `dismiss` / `snooze`; returns `{proposal, settingsView?}` |
| `POST /learning/proposals/:id/rollback` | `rollbackInboxProposal(id, {settingsRevision})`                                   | Restores `previousPolicy` via CAS; returns `{proposal, settingsView}`          |
| `POST /learning/replay`                 | `replayInboxPolicy({settings, workspaceIds?, sinceDays?})`                        | `InboxReplayReport` (zero side effects, deterministic frozen corpus)           |
| `POST /manage`                          | `askInboxAgentManager({message, conversationId?, workspaceId?})`                  | `{kind: 'answer', answer, citations}` or `{kind: 'proposal', proposal}`        |
| `POST /manage/apply`                    | `applyInboxAgentProposal({proposalId, settingsRevision})`                         | `{applied: true, settingsView?, proposal?}`                                    |

Error semantics match Phase 1: `400` invalid payload or unknown fields, `403` denied workspace or non-escalation violation, `404` unknown or invisible record, `409` stale `settingsRevision` or already-consumed proposal, `503` unavailable model or storage dependency.

### Web Shell workbench extension

Extend `InboxScheduler.tsx` / `InboxSchedulerSettings.tsx` in place (no new top-level navigation item):

- Add a compact `Learning` tab inside Inbox Agent showing pending policy proposals (with support count, agreement rate, `falsePositiveCount` badge, evidence episodes, replay diff, and `Accept` / `Edit & accept` / `Dismiss` / `Snooze` / `Rollback`), plus curated `Experience` entries (`Active` / `Stale` / `Disable` / `Delete`) and an explicit `Backfill history` trigger with workspace/day bounds.
- Keep the bottom natural-language prompt bar routed to `/manage` when scheduler mode is active, rendering either cited read-only answers or two-step confirmation cards with inline S11 replay impact before calling `/manage/apply`.
- Both desktop (`1360x900`) and mobile (`390x844`) layouts must maintain zero horizontal overflow and preserve graceful `404` degradation against Phase 1 daemons.

## Slice plan and acceptance criteria (V2-P2)

After this S0 contract lands, execute S8–S12 with disjoint write scopes and integrate in V2-P2:

```text
Phase 2 S0 (this contract)
  ├── S8: Episode ledger, live capture hook & opt-in backfill (settings + serve/inbox)
  ├── S9: Structured knowledge & experience retrieval (serve/inbox)
  ├── S11: Frozen-corpus deterministic replay engine (serve/inbox)
  │     └── S10: Pattern mining, proposal lifecycle & CAS rollback (depends on S8 + S11)
  ├── S12: Conversational manager & two-phase apply (depends on S8 + S9 + S10 + S11)
  └── S12-UI / SDK: TypeScript SDK helpers + Web Shell Learning & Manage UI (parallel after S0)
          └── V2-P2: Daemon wiring, isolated real-daemon + Chromium E2E acceptance
```

### V2-P2 acceptance checklist

1. **Default-off and privacy**: with `learning.enabled === false`, zero episodes are recorded and zero backfill runs; with `learning.enabled === true`, verify persisted `episodes.json` has `0600` permissions and contains zero credentials, raw PR comments, or transcript text.
2. **Workspace isolation**: across two trusted projects with equal PR numbers plus one untrusted project, confirm episodes, experience retrieval, pattern mining, replay reports, and management queries never leak across workspaces and hide immediately on trust revocation.
3. **Correction learning and non-escalation**: replay repeated `reject`/`redirect`/`undo` events to confirm a `tighten_policy` proposal is generated; verify proposals attempting to add an unauthorized workspace, enable `allowCreate`, raise `mode` above global cap, or unlock `maintain_pr`/`resume_session` are rejected with `403`.
4. **Frozen replay determinism and false-positive alert**: verify repeated replays on the same corpus produce identical `corpusDigest` and metrics with zero model calls and zero state writes, and confirm a candidate policy that would trigger on previously rejected episodes reports `falsePositiveCount > 0`.
5. **Two-phase conversational apply, conflict CAS, and rollback**: issue a natural-language policy change via `/manage`, confirm settings remain unchanged until `/manage/apply` is called with the matching `settingsRevision`, verify stale revision returns `409` without applying, verify one-click rollback restores the prior policy cleanly, and confirm both desktop and mobile Web Shell views render with zero overflow and clean `404` degradation on Phase 1 daemons.

This S0 design document makes no runtime verification claim.
