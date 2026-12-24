# Inbox Agent phase 2: pattern induction, policy proposal lifecycle, and CAS rollback (S10)

[English](inbox-agent-phase2-s10.md) | [简体中文](inbox-agent-phase2-s10.zh-CN.md)

2026-12-23 · Implements slice S10 of [Phase 2](inbox-agent-phase2.md) using the S8 episode ledger, S9 experience store, S11 deterministic replay, and Phase 2 SDK/UI contracts. Provides the private `0600` atomic proposal store, deterministic pattern mining with hard non-escalation invariants, atomic CAS adoption, one-click rollback, and standalone HTTP proposal routes. Daemon wiring in `server.ts` / `daemon-agent.ts` is intentionally deferred to V2-P2.

## Scope and boundaries

- **Added modules**:
  - `packages/serve/src/inbox/policy-proposals.ts` + `policy-proposal-scope.ts` + `policy-proposals.test.ts` + `policy-proposals.lifecycle.test.ts`
  - `packages/serve/src/routes/inbox-agent-learning-proposals.ts` + `inbox-agent-learning-proposals.test.ts`
  - `docs/design/inbox-agent-phase2-s10.md` + `docs/design/inbox-agent-phase2-s10.zh-CN.md`
- **Untouched modules**: `server.ts`, `daemon-agent.ts`, `case-store.ts`, and `packages/settings/` remain unmodified. `policy.ts` only changes zero-match matching to return `mode: 'off'` with `allows() === false`; `packages/sdk-typescript/src/daemon/inbox-learning.ts` only adds `expectedReplayId` to the accept request type; `packages/web-shell/client/components/event-inbox/InboxLearningPanel.tsx` only re-verifies candidate replay, clears cached replays after backfill or clear, and requires a second confirmation on new false-positive risk.
- **SDK parity**: proposal and response shapes follow `learningValidators()` in `packages/sdk-typescript/src/daemon/inbox-learning.ts` (`DaemonInboxPolicyProposal`, `DaemonInboxProposalList`, `DaemonInboxMineProposalsResult`, `DaemonInboxProposalDecideResult`, `DaemonInboxProposalRollbackResult`), with zero extra fields.

## Private atomic storage and lifecycle reconciliation

`resolveInboxProposalsFilePath(auditFilePath)` derives the sibling `.proposals.json` path in the daemon's private inbox directory outside project roots (replacing `.audit.json` with `.proposals.json`, or appending `.proposals.json`).

- **Fail-closed file security**: reads use `openSyncNoFollow(..., { nonBlocking: true })` and verify regular file, `nlink === 1`, bounded size (`<= 16 MiB`), non-empty strict schema (`{ version: 1, proposals }`), unique IDs, and on POSIX owner `uid === process.getuid()` plus `mode & 0o077 === 0`. Writes verify the target path with `lstatSync` before creating the `0700` parent directory and writing atomically via `atomicWriteFileSync(..., { mode: 0o600, forceMode: true, noFollow: true })`. Any unsafe or corrupt store fails closed with `503` without mutating in-memory state.
- **Snooze auto-wake**: proposals in `snoozed` with `snoozeUntil <= now` automatically transition back to `pending` (clearing `snoozeUntil`) on reconciliation before reads, mining, or decisions. Unexpired `snoozed` proposals cannot be decided (`409`).
- **Scope superseding**: `pending` and `snoozed` proposals automatically transition to `superseded` whenever their workspace loses visibility or leaves `settings.workspaceIds`, their `targetPolicyId` is removed/disabled/widened to multiple workspaces, a pending `update_policy`/`tighten_policy` proposal's stored `previousPolicy` target snapshot no longer matches the live target content, a `create_policy` ID collides with an existing policy, or global settings changes (`mode`, `allowCreate`, `useWorktree`, or loss of prior `automatic` grant) invalidate their non-escalation invariants.
- **Immediate visibility isolation**: whenever `isWorkspaceVisible(workspaceId)` becomes `false`, `list()` omits proposals from that workspace, `list({ workspaceId })` returns `403`, and `get`/`decide`/`rollback` return `404`.

## Deterministic pattern mining and S11 replay evaluation

`mine({ workspaceIds? }) -> { created, skippedExisting }`:

1. **Fail-closed pre-checks**: rejects `learning.enabled === false` with `403` and rejects any entry in `workspaceIds` not authorized in both live daemon visibility and `settings.workspaceIds` with `403`, before mutating store state.
2. **Deterministic grouping**: paginates visible S8 episodes per scoped workspace and groups by `(workspaceId, eventKind, sorted prSignals, sessionOwnership)` in code-unit order, sorting each group by `(recordedAt asc, id asc)`.
3. **Correction-driven priority**: when a group has `>= 2` episodes with `humanAction` in `{'reject', 'redirect', 'undo'}`:
   - For each enabled policy referenced by `>= 2` corrections in the group, single-workspace policies try ordered `tighten_policy` levers: (a) narrow multi-signal `prSignals`, (b) remove rejected actions/playbooks when another supported action remains, or (c) downgrade `mode` (`undo`/`redirect`: `automatic -> assist`, `reject`: `automatic -> observe`, `assist -> observe`). Each candidate is validated first with `assertDraftPolicyNoEscalation`; unsafe levers are skipped in order, and if none is safe a workspace-scoped `experience_candidate` is emitted. The same validation is repeated before persisting. Policies already at `observe`/`off` with nothing narrower to tighten, shared multi-workspace policies, and unmatched correction groups emit workspace-scoped `experience_candidate` drafts instead.
   - Emitting a correction proposal suppresses positive policy mining for the same group.
4. **Positive pattern mining**: when no correction proposal was emitted, counts votes for production-supported `(action, playbook)` pairs from positive episodes (`accept`, `manual_archive`, `defer`, and `redirect` with `selectedTargetKind === 'new_session'`). When `supportCount >= learning.minPatternSupport`, `agreementRate >= learning.minAgreementRate`, and no equivalent enabled policy already covers the pattern:
   - Only when a single-workspace policy matches `(eventKind, prSignals)` exactly, or when `pr_attention` already matches `mode`, actions and playbooks and only `prSignals` extends, does mining emit `update_policy` (preventing cross-signal privilege bleed);
   - Otherwise emits `create_policy` with deterministic policy ID (`learned-<sha256-prefix>`).
5. **Real S11 replay**: every candidate invokes `replayInboxPolicies` over the frozen workspace episode corpus (zero model calls, zero side effects) and embeds the full `InboxReplayReport` as `replaySummary`. S11 and the SDK require `modeShiftCounts.toOff` to be a non-negative safe integer counting transitions to `off`. A measured `0` is valid. S10 has no released legacy format: a snapshot missing this count fails to load with `503` rather than inventing a zero or returning an invalid SDK response. Invalid counts and unknown fields also fail closed.
6. **Optional tool-free rationale polisher**: `polishRationale` receives deep-cloned read-only input, returns text only, is sanitized (control chars stripped, secrets redacted, truncated to `<= 512` Unicode code points), and falls back to the deterministic rationale on error or empty output. It can never alter policy structure or permissions.
7. **Pre-commit re-verification and deduplication**: after awaiting optional polishing, re-verifies live settings, `learning.enabled`, and non-escalation invariants, then deduplicates against active (`pending` / `snoozed`) proposals by canonical semantic fingerprint, counting duplicates in `skippedExisting`.

## Hard non-escalation invariants

`assertDraftPolicyNoEscalation` is enforced both before persisting mined proposals and before accepting `draftPolicy` or `editedPolicy`, throwing `403` on any violation:

1. **Workspace binding**: `draftPolicy` must pass `inboxAgentSettingsSchema` policy constraints, `draftPolicy.workspaceIds` must strictly equal `[proposal.workspaceId]`, and `proposal.workspaceId` must be both visible and in `currentSettings.workspaceIds`.
2. **Mode ceiling**: `draftPolicy.mode` cannot exceed `currentSettings.mode`. Prior grants are checked separately for every event and `pr_attention` signal in the same workspace. Each scope needs coverage and every matching enabled rule must grant `automatic` and all proposed actions and playbooks; otherwise `draftPolicy.mode` is capped at `'assist'`. Signal-specific rules cannot authorize an unrestricted draft. For `tighten_policy`, `draftPolicy` can never raise `mode` or widen `allowedActions`, `allowedPlaybooks`, `eventKinds`, or `prSignals`. Replacing or disabling a target also cannot drop its coverage where removing that rule would unlock a higher effective mode or additional actions or playbooks through the intersection with other enabled policies, or resolve an instruction conflict that previously prevented execution; this comparison follows the matcher over every target scope and every combination of `pr_attention` signals.
3. **Zero-match semantics**: when no enabled policy matches, `matchInboxPolicies` returns `mode: 'off'` and `allows() === false`, so preview, S11 replay, planner and proposal checks agree without an `assist` fallback or vacuous action allowance.
4. **Production capability intersection**: `allowedActions` is restricted to `defer`, `escalate_human`, `dismiss_event`, and `archive_session`. Only if `session.allowCreate === true && session.useWorktree === false` may it also include `create_session`. `allowedPlaybooks` intersects Settings’ `INBOX_AGENT_PLAYBOOK_IDS` with S11’s simulated `diagnose_pr_readonly` identifier. The intersection is currently empty: all `dispatch_playbook` proposals are rejected, including those with empty playbook lists. Future dispatch requires explicit registration and selection of that read-only playbook. `resume_session`, `complete_case`, and all mutating/unsupported playbooks (`maintain_pr`, `investigate_pr_ci`, `address_pr_review`, `resolve_pr_conflict`, `post_merge_worktree_cleanup`, `retry_transient_error`, `summarize_sub_session`) are rejected.

## Atomic CAS adoption and one-click rollback

- **`decide(id, { settingsRevision, choice, editedPolicy?, expectedReplayId?, snoozeDays? })`**:
  - Accept requests require `expectedReplayId`. `experience_candidate` acceptance checks it against the proposal's stored `replaySummary` identifier.
  - Validates proposal visibility (`404` if missing/invisible) and `pending` status after reconciliation (already decided, `superseded`, or unexpired `snoozed` proposals return `409`).
  - `choice: 'accept'` on policy proposals validates `editedPolicy` (schema `400`, non-escalation `403`, target ID integrity `400`/`409`), commits via `settingsService.update({ revision: settingsRevision, settings: nextSettings })` (`409` on revision conflict, keeping the proposal `pending`), records `previousPolicy` (`null` for `create_policy`, prior policy snapshot for `update_policy`/`tighten_policy`; mined pending targets store this snapshot so later target edits mark them `superseded` without affecting unrelated settings edits), persists `status: 'accepted'`, and returns `{ proposal, settingsView }`. Every policy acceptance request carries `expectedReplayId`: direct acceptance uses the proposal's displayed `replaySummary` identifier, while `editedPolicy` acceptance uses the candidate replay report identifier. The server always recomputes S11 replay against current settings and workspace episodes for the actual candidate and compares its deterministic identifier with `expectedReplayId`; any mismatch keeps the proposal `pending` and returns `409`. For direct acceptance, the pending proposal stores the fresh `replaySummary` and current `settingsRevision` so another stale page must refresh before confirming; edited acceptance does not overwrite the stored proposal report. Successful acceptance persists the freshly computed report in `replaySummary`. Web Shell clears cached replays after backfill or clear, re-fetches and verifies the current candidate replay when confirming an edit, sends its identifier as `expectedReplayId`, and shows false-positive warnings before allowing a second confirmation. If proposal persistence fails after settings commit, performs best-effort compensating revert of settings before returning `503`.
  - `choice: 'accept'` on `experience_candidate` rejects `editedPolicy` (`400`), checks workspace authorization (`403`) and `settingsRevision` (`409`), writes via `experienceStore.upsert(...)`, persists `status: 'accepted'`, and returns `{ proposal }`. If the proposal write fails, the full S9 store supports best-effort removal of the just-created entry via `delete`. The two files do not share a transaction.
  - `choice: 'dismiss'` checks `settingsRevision` (`409`) and persists `status: 'dismissed'`.
  - `choice: 'snooze'` checks `settingsRevision` (`409`), validates `snoozeDays` in `1..30` (default `7`), and sets `status: 'snoozed'` with `snoozeUntil`.
- **`rollback(id, { settingsRevision })`**:
  - Permitted only for `accepted` policy proposals (`400` for `experience_candidate`, `409` for non-`accepted`, `404` for unknown/invisible).
  - The live target must exactly match the accepted `draftPolicy`, including operator edits. A deleted, edited, or repurposed rule returns `409` even at the latest revision, without modifying settings or the proposal.
  - Builds `restoredSettings` from the latest `settingsService.current()` view, removing only `targetPolicyId` (when `previousPolicy === null`) or restoring only `previousPolicy` while preserving all concurrent edits to unrelated policies and global settings.
  - Commits via `settingsService.update({ revision: settingsRevision, settings: restoredSettings })` (`409` on stale revision without changing `accepted` status), persists `status: 'rolled_back'`, and returns `{ proposal, settingsView }`.

## HTTP route contract and V2-P2 wiring interface

`registerInboxAgentLearningProposalRoutes(app, deps)` registers four process-global control-plane endpoints (each enforcing `Cache-Control: no-store` before `strictGate`, followed by `createPrimaryRuntimeCredentialGate(deps.runtimeToken)`):

- `GET /daemon/inbox/agent/learning/proposals` (`?workspaceId=&status=`)
- `POST /daemon/inbox/agent/learning/proposals/mine`
- `POST /daemon/inbox/agent/learning/proposals/:id/decide`
- `POST /daemon/inbox/agent/learning/proposals/:id/rollback`

Error semantics: `400` invalid input/unknown keys/invalid rollback target, `401` `strictGate` denial, `403` non-primary credential/learning disabled/unauthorized workspace/non-escalation violation, `404` unknown or invisible proposal, `409` stale `settingsRevision` or invalid lifecycle transition, and `503` sanitized dependency/storage unavailability (`{ error: 'Inbox learning proposals unavailable' }`).

### Wiring entry points for S12 and V2-P2

- `packages/serve/src/inbox/policy-proposals.ts`: `createInboxPolicyProposalService`, `resolveInboxProposalsFilePath`, `assertDraftPolicyNoEscalation`, `sanitizeProposalText`, `InboxProposalError`, and exported schemas/types (`InboxPolicyProposal`, `InboxPolicyProposalService`, `InboxPolicyProposalServiceDeps`, `InboxProposalRationalePolisher`).
- `packages/serve/src/routes/inbox-agent-learning-proposals.ts`: `INBOX_AGENT_LEARNING_PROPOSALS_ROUTE_BASE`, `registerInboxAgentLearningProposalRoutes`, `InboxAgentLearningProposalRouteDeps`.

## Verification

Unit and HTTP tests verify `0600`/`O_NOFOLLOW`/hardlink/corrupt-file fail-closed storage, correction-driven `tighten_policy` and `experience_candidate` mining, positive `create_policy`/`update_policy` thresholds and capability filtering, real S11 `replaySummary` determinism, polisher sanitization and isolation, all non-escalation `403` invariants, snooze expiry, transitions to `superseded`, workspace revocation isolation, CAS `409` conflict preservation, concurrent-edit-preserving rollback, and end-to-end HTTP schema conformance through real `@qwen-code/sdk/daemon` `DaemonClient` + `createInboxLearningClient`. Live daemon mounting remains deferred to V2-P2.
