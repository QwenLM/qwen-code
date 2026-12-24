# Inbox Agent Phase 2: Natural-language policy and learning management (S12)

[English](inbox-agent-phase2-s12.md) | [简体中文](inbox-agent-phase2-s12.zh-CN.md)

2026-12-23 · P2-PR 6 implements the management service and standalone routes from the [Phase 2 contract](inbox-agent-phase2.md). **The daemon does not mount them in this slice.**

## Problem and scope

The existing `POST /daemon/inbox/agent` is for read-only triage. Operators also need to explain past decisions and review proposed changes without giving a model tools or direct write access. Management uses a separate confirmation step and the existing [SDK and Web Shell contract](inbox-agent-phase2-ui-sdk.md). It adds no execution capability, settings, model registration, playbook registration or UI.

- `packages/serve/src/inbox/manage-agent.ts`: `createInboxManageAgent` coordinates the case store, [episodes](inbox-agent-phase2-s8.md), [experience](inbox-agent-phase2-s9.md), [proposals](inbox-agent-phase2-s10.md), [replay](inbox-agent-phase2-s11.md) and settings service.
- `packages/serve/src/routes/inbox-agent-manage.ts`: `registerInboxAgentManageRoutes` exposes two process-global control-plane handlers when explicitly registered. Both require `strictGate` and the primary runtime credential and set `Cache-Control: no-store`. Disconnects and a 60 s timeout propagate an `AbortSignal` to the planner.
- Tests: `manage-agent.test.ts`, `manage-agent.apply.test.ts` and `inbox-agent-manage.test.ts` beside the corresponding modules. The response shapes must pass the real validators in `packages/sdk-typescript/src/daemon/inbox-learning.ts`.

## Read-only planning

`POST /daemon/inbox/agent/manage` accepts only `{ message, conversationId?, workspaceId? }`. The server intersects configured workspace IDs, the live settings scope and current visibility, then narrows to the requested workspace. It filters cases, policy references, recent episodes, experience titles and active proposals before constructing the prompt. Proposal `list` and `get` require the S10 `preview` read mode: it projects lifecycle changes such as snooze expiry without persisting them or replacing in-memory rows.

`completeInboxDecision` uses the registered model route without tools. Only `operatorMessage` carries intent; summaries, instructions, titles and rationales are untrusted data. History is bounded by workspace scope, conversation ID, four turns, 15 minutes and 32 conversations by default. The planner accepts one JSON object up to 32 KiB, rechecks authorization and revision after the await, and returns either:

- `answer`: sanitized text up to 16 KiB and deduplicated `caseIds`, `episodeIds`, `policyIds` visible both before and after model completion.
- `proposal`: a server-generated ID, `settingsRevision`, operation, sanitized summary, server-computed `diffPreview`, `expiresAt` and, for policy or mode changes, an S11 `replayReport` over frozen episodes of the affected workspaces. The model never supplies the commit token or invokes a write.

## Seven operations and their limits

- `patch_mode` changes only global mode. All affected workspaces must be in scope, even for `off`. Enabling requires a configured registered model and at least one authorized workspace; switching to `off` also succeeds with an empty workspace list.
- `upsert_policy` creates a single-workspace policy or edits without moving scope, widening grants or re-enabling a disabled rule. New policy IDs must be normalized without surrounding whitespace; legacy IDs are matched exactly for edits and disables. `disable_policy` disables a visible enabled policy without broadening effective access for executable event scopes that can overlap in the same case in any workspace, including combined `pr_attention` signal scopes. A scoped request cannot modify a shared rule outside that scope.
- `apply_proposal` accepts a pending S10 policy or experience candidate. An `editedPolicy` may narrow, not redirect or broaden, the learned rule. `dismiss_proposal` only dismisses a pending proposal.
- `rollback_policy` reverses an accepted policy only if the live target still matches the accepted draft. Removing a newly created policy is evaluated as disabling it for effective access; restoring a previous policy must pass current authorization, mode, automatic-grant and capability checks, including restoring a policy that was tightened below its prior grant or disabled by the accepted draft.
- `update_experience` creates or edits without moving workspaces. Omitting `prSignals` preserves an existing signal filter; an explicit `null` clears it. Every referenced episode must still be visible in the target workspace at preview and confirmation, including inherited references. An intervening edit invalidates the preview.

Policy validation reuses S10 `assertDraftPolicyNoEscalation` per workspace, including the global mode ceiling and prior matching grants for `automatic`. `resume_session` and write playbooks are forbidden. `create_session` requires existing `allowCreate` and no `useWorktree`. `dispatch_playbook` requires a playbook in `SUPPORTED_PROPOSAL_PLAYBOOKS`, the intersection of the registered vocabulary and S11's read-only simulation ID. An empty intersection permits no dispatch; a simulation ID alone grants nothing.

## Confirmation and failure handling

`POST /daemon/inbox/agent/manage/apply` accepts only `{ proposalId, settingsRevision }`. The private pending table holds 128 records by default, with a maximum TTL of 15 minutes. Expired previews remain until capacity requires eviction so confirmation consistently returns `409`; they are never applied. A restart or eviction loses the ID. Confirmation checks the bound and live revisions, affected workspaces, target state, evidence and capability constraints before dispatching to existing synchronous settings CAS, experience upsert, proposal decision or rollback APIs. For previews carrying a replay report, the pending record binds its identifier; confirmation recomputes replay for the actual candidate policy before evidence checks and returns `409` without writing settings when the result changed, keeping that preview ID rejected until a new preview is confirmed. Policy diff previews list affected workspaces for edits and disables as well as creations. Missing targets and unknown preview IDs on registered handlers return `409`, leaving `404` to signal an unregistered route. Each synchronous preview or confirmation reuses its authorized episode snapshot for evidence and replay, while previews and confirmations still read independently. These stores do not share a transaction. The record moves from `pending` to `applying`, then `applied` on success; failure restores `pending` without bypassing revalidation on retry. Success returns `{ applied: true, settingsView?, proposal? }`.

Errors: `400` malformed request, no-op or invalid evidence; `401` strict gate; `403` non-primary credential, scope or capability violation; `409` stale revision, changed or missing target, expired, consumed or unknown preview record; `503` unavailable dependency, timeout or invalid model response. Dependency failures must not expose private paths or credentials.

## Acceptance, risks and follow-up

Run the service and loopback HTTP tests using real stores and `DaemonClient`. Verify all seven operations, no writes before confirmation, scoped citations, revocation during planning and before apply, rejected unsafe edits and rollback, CAS conflicts, expiry, replay rejection, recovery after write failure, authentication, cancellation and error redaction. Exercise both vocabulary states without enabling a playbook. Provider output may be malformed; fail closed. Pending IDs are not durable. PR 7 owns production wiring and daemon/Web Shell acceptance; there are no further integration decisions in this slice.
