# Managed user message receipt lookup

[English](2026-12-22-managed-user-message-receipt-lookup.md) | [简体中文](2026-12-22-managed-user-message-receipt-lookup.zh-CN.md)

## Problem

`GET /v1/agents/sessions/{sessionId}/user-messages` returns the active queue snapshot containing only `queued`, `claimed`, and `recovery_blocked` messages. When a client enqueues a follow-up message, saves its `messageId`, disconnects, and later reconnects, both a message consumed by a Turn and a message withdrawn while queued have left that active snapshot. Relying on the queue snapshot alone cannot distinguish the two outcomes, risking duplicate resubmission of an instruction that already ran.

## Current state

The durable `ma_user_message` table already persists the full lifecycle of each queued input under the unique key `(tenant_id, session_id, message_id)`:

- `sequence_number` (FIFO queue sequence), `revision` (monotonic revision, preserved when discarding a `recovery_blocked` claim so late durable receipts can still match),
- `state` (`queued`, `claimed`, `recovery_blocked`, `withdrawn`, `consumed`),
- `turn_id` (populated when claimed by an active Turn or follow-up Turn), and
- `consumed_sequence` (populated atomically by `JdbcManagedUserMessageStore.capture` inside `JournalCommit` when a matching `message.committed` user event for `<messageId>:<revision>` is committed).

No schema migration is required.

## Goals and scope boundaries

Goals:

- Provide a read-only, side-effect-free public lookup by Session ID and queued user message ID so reconnecting clients can determine whether a message was `consumed`, `withdrawn`, or still requires attention (`queued`, `claimed`, `recovery_blocked`).
- Return the latest persisted state, queue sequence, message revision, associated Turn ID when known, and committed event sequence when consumed, without returning the message body (`input_json`).
- Enforce existing tenant isolation and Session read access rules, including after a Session closes or archives, while hiding missing, foreign, unauthorized, or deleted Sessions.
- Document the endpoint and response schema in OpenAPI and register it in `SurfaceRegistry`, `managed-surface.txt`, and the capability parity matrix.

Non-goals:

- Changing `GET /v1/agents/sessions/{sessionId}/user-messages` snapshot contents, `POST /v1/agents/sessions/{sessionId}/user-messages` admission/command behavior, or `capture` consumption semantics.
- Returning message text or attachments in the receipt response.
- Adding a WebShell UI or WebShell adapter route (no WebShell consumer was requested).

## Proposed solution

### Public route and response contract

Add `GET /v1/agents/sessions/{sessionId}/user-messages/{messageId}` on `UserMessageController` (OpenAPI operationId `getUserMessage`, `x-qwen-implementation-status: implemented`, advancing OpenAPI `info.version` to `1.155.0`).

Response: `200 OK` with `Cache-Control: no-store, private` and `UserMessageReceipt` JSON:

```json
{
  "id": "umsg_...",
  "sequence": 1,
  "revision": 2,
  "state": "consumed",
  "turnId": "turn_...",
  "consumedSequence": 8
}
```

Field invariants:

- `id`: stable queued message ID (`1..64` code points).
- `sequence`: FIFO position within the Session (`>= 1`).
- `revision`: latest persisted revision (`>= 1`).
- `state`: one of `queued`, `claimed`, `recovery_blocked`, `consumed`, `withdrawn`.
- `turnId`: associated Turn ID string when known, or `null` when the message was never claimed.
- `consumedSequence`: committed journal event sequence (`>= 1`) when `state == "consumed"`, or `null` otherwise.

No `input` / message body field is selected from SQL or returned on the wire.

### Read-only reconciliation consistency without side effects

In the existing queue store, `AgentTurnExecution` updates `ma_turn.status` to `COMPLETED`, `FAILED`, or `CANCELLED` without updating `ma_user_message`; `JdbcManagedUserMessageStore.reconcile` transitions unconfirmed `claimed` messages to `recovery_blocked` only when the queue snapshot or a command runs.

To keep receipt reads strictly side-effect free (no transaction `BEGIN`, no `FOR UPDATE` lock, no `ma_user_message_queue` row insertion, no `queue_revision` increment, no `UPDATE`) while still reporting accurate status immediately after a Turn ends without committing the message, `JdbcManagedUserMessageStore.getMessageReceipt` executes a single read-only query joining `ma_user_message` to `ma_turn` on their unique business keys:

```sql
SELECT m.message_id, m.sequence_number, m.revision,
       CASE WHEN m.state = 'claimed' AND t.status IN ('COMPLETED', 'FAILED', 'CANCELLED')
            THEN 'recovery_blocked' ELSE m.state END,
       m.turn_id, m.consumed_sequence
FROM ma_user_message m
LEFT JOIN ma_turn t
  ON t.tenant_id = m.tenant_id AND t.session_id = m.session_id AND t.turn_id = m.turn_id
WHERE m.tenant_id = ? AND m.session_id = ? AND m.message_id = ?
```

- Only a committed `message.committed` user event (which persists `state = 'consumed'` and `consumed_sequence`) produces `state = "consumed"`.
- A `claimed` message whose Turn is `ACCEPTED`, `RUNNING`, `CANCELLING`, or `RECOVERY_BLOCKED` reads as `claimed` with `consumedSequence = null`.
- An unconfirmed `claimed` message whose Turn already reached `COMPLETED`, `FAILED`, or `CANCELLED` reads as `recovery_blocked` immediately, matching `reconcile` without mutating the database.
- A late commit for a matching revision after discarding a blocked claim updates `state = 'consumed'` and `consumed_sequence` in `ma_user_message`, so subsequent receipt lookups immediately report `consumed` with the original `turnId` and committed sequence.

### Authorization and error semantics

Register the route as `SurfaceRegistry.PUBLIC_USER_MESSAGE_GET` with `RuleClass.READER_ACTOR` and `Capability.USER_MESSAGE_GET` (recorded under `MANAGED_ONLY_REPORTED` in `packages/cli/src/serve/capability-parity.ts`).

Add `UserMessagePolicy.authorizeUserMessageRead(tenantId, actorId, sessionId)` implemented in `ManagedUserMessagePolicy` and delegated by `ManagedAgentService`:

1. Tenant filter (`TenantContextFilter`) rejects missing/invalid tenant (`400 invalid_tenant`) and cross-tenant principals (`403 actor_scope_mismatch`).
2. Missing or blank actor returns `401 actor_required`.
3. Session lookup checks existence in the caller's tenant, rejects `DELETED` tombstones, enforces `ownerOnly` privacy, and verifies Workspace read grant (`workspaces.canRead`) for bound Sessions — any failure returns `404 session_not_found` so unreadable or foreign Sessions stay invisible.
4. `ACTIVE`, `CLOSING`, `CLOSED`, and `ARCHIVED` Sessions remain readable, and reads do not depend on live Harness `supportsUserMessageQueue()` availability or `workspaceFilesAvailable`, so reconnecting clients can still inspect receipts after Session close/archive or during Harness restarts.
5. `messageId` is validated after Session authorization (blank or `> 64` code points returns `400 invalid_request`).
6. An unknown `messageId`, or one belonging to another Session or tenant, returns `404 user_message_not_found`.

## Design decisions and rationale

- **Why `READER_ACTOR` instead of `OPERATOR` (`authorizeUserMessages`)?** `authorizeUserMessages` gates active queue mutations and requires `ACTIVE` status, `OPERATOR` role, Workspace submitter facts, and live Harness queue support. Receipt lookup returns no uncommitted message body, performs no writes, and must work after a Session closes/archives or when a Workspace drains or Harness restarts — matching other read-only Session sub-resource routes (`GET /artifacts/{artifactId}`, `GET /turn-timeline`, `GET /turn-timings`, `GET /operations/{operationId}`).
- **Why derive `recovery_blocked` via read-only `LEFT JOIN ma_turn`?** Without the join, a reconnecting client calling only `GET /user-messages/{messageId}` after a Turn completes or fails without committing would see stale `claimed` until some other caller triggered `reconcile()`. Running `reconcile()` on read would violate side-effect freedom and take row locks. The `LEFT JOIN` on `uk_ma_turn_business_key` preserves exact agreement with `queryMessages` with zero writes and `const` + `eq_ref` index access.
- **Why a new `USER_MESSAGE_GET` capability?** `SurfaceRegistryGateTest.capabilityTwinsShareOneRuleClass()` requires routes sharing a capability to share one `RuleClass`. `USER_MESSAGE_QUERY` uses `OPERATOR`, while receipt lookup uses `READER_ACTOR` and has no legacy `qwen serve` equivalent.

## Constraints and risks

- **No schema changes**: Reuses `ma_user_message` and `ma_turn` and their existing unique indexes (`uk_ma_user_message_business_key`, `uk_ma_turn_business_key`).
- **Existing queue snapshot unchanged**: `GET /v1/agents/sessions/{sessionId}/user-messages` and `POST /v1/agents/sessions/{sessionId}/user-messages` keep their exact behavior and response shapes.
- **Residual caveat**: `consumedSequence` is the durable Managed journal event sequence recorded by `capture()`, matching the committed event stream rather than an ephemeral delta ID.

## Validation plan and acceptance criteria

- Unit and store tests (`ManagedUserMessageStoreTest`, `ManagedMemorySessionPrivacyTest`):
  - Verify receipts across `queued`, `claimed`, `recovery_blocked` (both un-reconciled terminal Turn and context-mismatch), `edit` -> `consumed`, `withdrawn` (queued and close-retired), and discarded `recovery_blocked` -> late commit (matching vs non-matching revision), plus follow-up Turn via `startNext`.
  - Pin side-effect freedom via `StoreLockTrace` and `AnnotationTransactionAttributeSource` (no transaction, no `FOR UPDATE`, no queue row creation, no state mutation).
  - Verify `400 invalid_request`, `401 actor_required`, `404 session_not_found` (missing, deleted, foreign tenant, stranger, owner-only), `404 user_message_not_found` (unknown, cross-session, cross-tenant), and readable `CLOSED`/`ARCHIVED` Sessions.
- Public API and contract tests (`UserMessageReceiptApiTest`, `ManagedAgentApiContractTest`, `SurfaceRegistryGateTest`, `ManagedSurfaceCaptureTest`, `SurfaceAdmissionAcceptanceTest`, `ModuleArchitectureTest`, `ClassSizeRatchetTest`):
  - Exercise `GET /v1/agents/sessions/{sessionId}/user-messages/{messageId}` end-to-end through MockMvc for both `consumed` and `withdrawn` outcomes while verifying `GET /v1/agents/sessions/{sessionId}/user-messages` preserves active-only snapshot semantics.
  - Validate `Receipt` against OpenAPI `UserMessageReceipt` schema and verify `SurfaceRegistry`, `managed-surface.txt`, and `capability-parity.test.ts` stay synchronized.
- MySQL 8.4 integration (`ManagedUserMessageMySqlIT`):
  - Run inherited store tests against real MySQL 8.4 and assert `EXPLAIN` uses `uk_ma_user_message_business_key` and `uk_ma_turn_business_key` with no table scans.
- Static and TypeScript checks: `mvn checkstyle:check checkstyle:check@runtime-broker-checkstyle`, `mvn compile spotbugs:check`, `npm run build`, `npm run typecheck`, `oxlint`/`eslint`, `prettier --check`, `npm run generate:managed-agent-api --workspace=packages/web-shell`, and `packages/cli/src/serve/capability-parity.test.ts`.

## Status

Implemented and verified locally with focused Java H2 tests, real MySQL 8.4 integration tests (`ManagedUserMessageMySqlIT`), Checkstyle/SpotBugs, root TypeScript build/typecheck, and capability parity tests. Full CI gates remain pending PR execution.
