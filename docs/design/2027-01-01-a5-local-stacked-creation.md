# A5: LOCAL stacked worktree creation

[English](2027-01-01-a5-local-stacked-creation.md) | [简体中文](2027-01-01-a5-local-stacked-creation.zh-CN.md)

## Boundary

Extend [A2](2027-01-01-a2-local-delegation.md) explicit LOCAL isolated worktree creation (`create_sub_session` with `isolation: "worktree"`) with optional `baseSessionId` and `dependsOnSessionIds`, consuming [A4](2027-01-01-a4-local-delivery.md) confirmed deliveries while preserving existing cross-workspace delegation, plain A2 HEAD-seeded worktree creation, and [A3](2027-01-01-a3-local-delegation.md) continuation and waiting.

No new feature flags, permissions, database migrations, or public REST/WebShell/ACP APIs. `dependsOnSessionIds` is metadata only: no waiting, dispatching, or merging.

## Closed input projection

Only LOCAL isolated worktree creation admits `baseSessionId` and `dependsOnSessionIds`. Cross-workspace creation requires exactly five envelope fields (`schemaVersion` set to 1, `sourcePromptId`, `targetWorkspaceId`, `name`, and `prompt`; `name` may be null). Both same-workspace and cross-workspace continuations require exactly four envelope fields (`schemaVersion` set to 1, `sourcePromptId`, `targetWorkspaceId`, and `followUp`). The `followUp` object accepts exactly `targetSessionId` and `prompt`.

- Every ID must be a 1–256 character string with no leading/trailing whitespace, no ISO control characters, and not equal to the calling parent session or the newly created target session.
- `dependsOnSessionIds`, when present, must be a non-empty array of 1–16 valid IDs.
- Effective dependencies preserve input order, deduplicate, and include `baseSessionId` when given; more than 16 unique IDs are refused.
- `dependsOnSessionIds` without `baseSessionId` keeps A2's default committed HEAD base while still validating every dependency receipt and commit object.
- Both the `managed-input` launch envelope (`worktree` object) and `SessionDelegationService` enforce a closed key set (`isolation`, `prompt`, optional `baseSessionId`, optional `dependsOnSessionIds`). Plain A2 envelopes stay byte-identical; older servers reject stacked envelopes rather than silently falling back to HEAD.

Older Hosted readers advertise the same `same-workspace-worktree-delegation/1` capability but cannot decode stacked envelopes when generating result notifications. Upgrade all Hosted readers before sending stacked requests. Drain outstanding stacked `sent` notifications before rolling back.

## Authoritative intake, freeze, and replay

- For every unique referenced ID, `JdbcLocalDelivery.resolveAll` uses the same `currentReceipt` checks as `current` within the caller's authorized scope, workspace generation, and repository (`commonDirectory` and `commonIdentity`).
- A completed delivery remains eligible when the parent consumes its notification between preflight and admission. If the record resource ID changes, admission verifies both resources under lock and accepts only a valid `accepted` → `consumed` transition of the same settled child run. Missing or corrupt evidence fails admission. The frozen SHA and all authorization and identity checks still apply.
- Because A4 only accepts settled `completion: "sent"` deliveries on the target's latest admitted turn, `first-turn` (`completion: "tool"`), pending/unconfirmed turns, shadowed history, cross-repo or cross-workspace sessions, self references, ambiguous links, and missing proof are all refused as `delegation_base_unavailable`.
- `SessionWorktreeGit.sourceForStack` validates repository identity and checks that every referenced commit OID (and `baseCommit` when `baseSessionId` is set) is an exact local full 40/64-hex `commit` object (`rev-parse --verify <oid>^{object}` equals `<oid>` and `cat-file -t` is `commit`), never falling back to live `HEAD` and rejecting branches, tags, trees, blobs, or missing objects.
- Inside the session creation SQL transaction (`AgentSessionAdmissions` / `JdbcSessionDelegationStore`), all delegated creations lock `ma_session` rows in sorted ID order across `{parent} ∪ dependsOnSessionIds` before checking creation receipts. This serializes competing inserts for the same delegation. Every preflighted receipt is re-verified (`JdbcLocalDelivery.verifyFrozen`) against current turns, locks, grants, physical worktree identity, and `ma_session_record.record_resource_id`, `Plan.source()` stays unchanged with `Plan.baseRef() == null`, and the frozen stack (`baseSessionId`, requested input, `dependsOnSessionIds`, `baseCommit`, and receipts) is persisted atomically in `ma_operation.result_json` (`local.stack`) alongside `ma_session_worktree`. Failures before commit leave no frozen record.
- On replay (`SessionDelegationService.settle`), existing stacked rows never call `JdbcLocalDelivery.current` again: replay re-checks unchanged input, current participant authorization, source repository identity, and local commit object existence for the frozen `baseCommit` and receipts, then returns the original target even if the base session has since produced newer deliveries or dirty files. Input changes, revoked authorization, repository changes, or missing objects are refused as `delegation_base_unavailable` without falling back to `HEAD`. Replay does not consult a live Harness capability read, so a transiently unreachable Harness cannot turn a durable answer into a refusal; the operator's same-workspace worktree switch still refuses replay when disabled.

## Acceptance

- Consuming a notification during admission preserves the original commit and replay target. Corrupting the new record digest prevents creation. A cross-workspace continuation with either stack field in `followUp` starts no turn, and a plain continuation still starts exactly one. A cross-workspace creation carrying an unknown top-level envelope field is refused without creating a target, and a transient false Harness capability read does not change replay of an already-answered stacked delegation.
- TypeScript unit tests in `packages/core` and `packages/serve` cover tool schema, closed argument validation, envelope round-trip/rejection, and Hosted replay consistency.
- Shared H2 and MySQL 8.4 regression tests in `SessionDelegationDispatchTest` (inherited by `SessionDelegationDispatchMySqlIT`) exercise real Git repositories for: stacked creation (`baseSessionId`), metadata-only `dependsOnSessionIds` (including deduplication and HEAD preservation), chained stacking (`A -> B -> C`), replay stability after later `A3` deliveries/dirty files, `first-turn` refusal, self/cross-repo/missing-object/revoked-grant/input-tamper refusals, and preservation of plain A2 and cross-workspace delegation.
