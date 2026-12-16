# Managed Agent session handover

[English](2026-12-11-managed-agent-session-handover.md) | [简体中文](2026-12-11-managed-agent-session-handover.zh-CN.md)

Status: draft. Issue [#13617](https://github.com/QwenLM/qwen-code/issues/13617). Source baseline `4aba9aa91956de8bbda9a9996f70081e7a68b5c5`.

## Problem and current behavior

A user needs to hand an existing Workspace-bound Session to another actor in the same tenant. `ma_session` already stores `owner_actor_key` separately from `creator_actor_key`. Lifecycle checks can resolve the recorded owner. New Turn admission and local execution still check the root creator's Workspace grants. External execution already prefers the recorded owner on its actor lookup. An owner update alone can therefore leave an eligible recipient with a Session whose Turns no longer run after the original creator loses `OPERATOR`.

## First release scope

Start with an idle, active, shared public root Session on a local Workspace. The recipient must already have `OPERATOR` or `OWNER` on that Workspace. The current owner authorizes the transfer, using the recorded creator only as the legacy fallback. A Session with neither identity is ineligible. A transfer preserves the Session ID, Workspace binding, and creator provenance. It does not grant Workspace roles.

Exclude child Sessions and roots with existing descendants, `owner-only` Sessions, Sessions with personal memory, live schedules, unresolved schedule firings, MCP servers, or pinned personal instructions, foreground-Shell tool profiles, and external and SSH Workspaces from this first release. Before transfer, check queued input, preparing or running side queries, open approvals or operations, and any retained runtime. Where existing storage cannot establish a safe boundary, narrow the supported Session shape before shipping. The initial entry point is the public Managed Agent HTTP API. WebShell UI and ACP entry points can follow independently.

A ready Session worktree follows the Session owner in the same transaction. Handover refuses a retained worktree in any other state. Cleanup still requires the new owner's current Workspace write permission, a terminal Session, and the existing Git safety checks.

## Command and transaction

- Propose `POST /v1/agents/sessions/{sessionId}/handover` with `recipient_actor_id` and the existing `Idempotency-Key` header. An empty `204` response can be replayed without reading the Session's newer state. Follow existing `404` rules for invisible Sessions, deny visible callers without authority, and return a conflict for ineligible state or key reuse with different inputs.
- Authenticate from the request context and require current Session visibility. Resolve a completed replay for the same tenant, Session, initiating actor, key, and request digest before checking the current owner. The old owner can replay the original result while they retain visibility. Other actors and different payloads cannot replay it. A replay performs no ownership update and creates no new audit record. The request digest covers the Session and recipient.
- Reuse the existing actor-scoped lifecycle idempotency pattern and the durable operation or command receipt store. Use the Session row lock shared by Turn admission. Under that lock, re-read the owner and eligible Session state, check the recipient's live Workspace grant using the established locking order, and verify the busy-state barriers. Persist the owner update, completed receipt, and audit record in the same transaction. If a new Turn wins the Session lock first, handover must observe it and refuse. If handover wins, Turn admission must recheck the relevant authority under the lock before committing.
- The completed internal `HANDOVER_SESSION` receipt records the initiating actor, Session ID, and timestamp. When ownership changes, its result holds the `session.ownership.changed` audit event with the previous and new owner. A same-owner request records only its idempotent outcome.

## Execution authority

New Turns on an eligible transferred root use the new owner's live Workspace grant for execution. The maintainer's reply welcomed the PR and left execution semantics open. Preserve the requester's own `OPERATOR` gate. A still-authorized former owner can retain whatever ordinary Workspace operator rights they already have. They can no longer authorize a new handover as the Session owner. Persist the delegated authority as `execution_actor_key`. Preserve the creator field and the historical create receipt. Sessions with no execution override retain creator-based authorization.

Apply the same root execution actor rule to `AgentSessionQueries` admission and capability reads, locked command admission, and `WorkspaceAttachmentAuthorizer` at execution. Keep the existing Workspace binding and generation checks. Submit and rename require the caller's Workspace operator grant and the current execution actor's grant. Settlement of an existing CWD operation also rechecks the execution actor and the operation's initiator. Cancel continues using the caller's operator grant so an admitted Turn can be stopped after execution authority is revoked. Lifecycle and automation ownership checks use the current owner. Shared Workspace instructions are retained and the recipient’s user instructions are resolved on the next Harness create. Action responses retain their existing Workspace operator rules. If the new owner's grant is revoked, a new Turn must fail at admission and execution. Confirm that an idle reusable Hosted runtime cannot retain the former actor's credentials. The first release refuses handover while the runtime attachment is retained. A future version can support handover with a retained runtime by proving it is safe to reuse or by fencing and replacing it. Review existing callers of the shared execution facts before selecting the smallest change that preserves unrelated behavior.

For submit, cancel and rename receipts, callers must still pass the Workspace visibility and role checks. The actor who recorded the command or the current Session owner may replay it, whether the command predates or follows handover. A former owner can therefore retry their own requests. Creation and handover receipts keep their separate replay rules.

New tenant-default pins carry a distinct resource ID prefix. Older user pins with unknown provenance block transfer. An expired automation claim retains its idempotency binding. A delayed schedule projection checks the claiming actor against the transferred execution identity under the Session lock.

## Files and verification

- API and service: `PublicAgentController`, `ManagedAgentService`, public OpenAPI and `SurfaceRegistry`. Follow the repository contract and generated WebShell types workflow.
- Persistence and execution: the Session command or lifecycle path, `ManagedReceipts` or the existing lifecycle operation ledger, session journal, `AgentSessionQueries`, and `WorkspaceAttachmentAuthorizer`. Reuse existing storage if the receipt and audit contracts fit.
- Prove A can hand over to B and that B can submit and execute on the same Session after A loses `OPERATOR`. Cover old-owner retry, actor/key mismatch, cross-tenant and read-only recipients, a missing legacy owner, grant revocation, active work, rollback of a failed audit write, and racing handovers and Turn admissions. Use focused API and H2 tests, a disposable MySQL integration case for locking and audit atomicity, and a Hosted execution case for the actual authority used.

## Open questions

1. Does the proposed new-owner execution rule match the product contract, including when a different Workspace operator submits the Turn?
2. Can a local idle Hosted binding be reused safely after owner transfer, and which actor-bound Session shapes must be rejected explicitly in the first release?
