# Managed User Message Receipt Lookup

[English](2026-12-22-managed-user-message-receipt-lookup.md) | [简体中文](2026-12-22-managed-user-message-receipt-lookup.zh-CN.md)

## Problem Statement

When a client enqueues a follow-up user message via `POST /v1/agents/sessions/{sessionId}/user-messages`, saves the returned message ID, and disconnects before the Turn consumes it, reconnecting and calling `GET /v1/agents/sessions/{sessionId}/user-messages` only returns active queue entries (`queued`, `claimed`, `recovery_blocked`). Both `consumed` messages (committed into the durable Session journal) and `withdrawn` messages (cancelled while queued, discarded from `recovery_blocked`, or retired on Session close) disappear from the queue snapshot.

A reconnecting client relying solely on the active queue snapshot cannot distinguish a message that already executed from one that was withdrawn before execution, creating a risk of resubmitting an instruction that already ran.

## Current State

- `ma_user_message` already persists `message_id`, `sequence_number`, `revision`, `state` (`queued`, `claimed`, `recovery_blocked`, `withdrawn`, `consumed`), `turn_id`, and `consumed_sequence`, indexed by `uk_ma_user_message_business_key (tenant_id, session_id, message_id)`.
- `JdbcManagedUserMessageStore.capture` transitions a claimed, `recovery_blocked`, or discarded-claim `withdrawn` row to `consumed` with `consumed_sequence` only when a matching `message.committed` user journal record (`messageId:revision` with `turn_id IS NOT NULL`) is durably committed.
- `JdbcManagedUserMessageStore.queryMessages` reads only `queued`, `claimed`, and `recovery_blocked` rows, requires `OPERATOR` execution authority on an `ACTIVE` Session, and opens a write transaction to reconcile queue pause / `recovery_blocked` state when needed.

## Goals

- Provide a read-only receipt lookup by Session ID and queued user message ID so reconnecting clients can determine whether a message is `queued`, `claimed`, `recovery_blocked`, `withdrawn`, or `consumed`.
- Return message identity, queue sequence, current persisted revision, effective state, associated Turn ID when known, and committed Session event sequence when consumed, without returning the message body.
- Enforce existing tenant isolation and Session visibility / read authorization, and keep reads strictly side-effect free (no writes, no queue reconciliation mutations, no row locks).
- Keep the existing queue snapshot endpoint, command admission, and journal capture behavior unchanged.

## Non-Goals / Scope Boundaries

- No schema migrations: reuse existing `ma_user_message` and `ma_turn` columns and unique indexes.
- No message body (`input`) in the receipt response.
- No changes to `GET /v1/agents/sessions/{sessionId}/user-messages`, `POST /v1/agents/sessions/{sessionId}/user-messages`, WebShell `/user-messages/{query,command}`, or `JdbcManagedUserMessageStore.capture`.
- No new WebShell adapter route; the lookup is added to the public API surface.

## Proposed Solution

### Public HTTP Route

- `GET /v1/agents/sessions/{sessionId}/user-messages/{messageId}` (`operationId: getUserMessage`)
- Returns `200 OK` with `Cache-Control: no-store` and a `UserMessageReceipt` JSON body:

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

### Response Contract (`ManagedUserMessageStore.Receipt` / `UserMessageReceipt`)

| Field              | Type                                | Meaning                                                                                                                                                              |
| ------------------ | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`               | `string`                            | Stable queued user message identifier (`ma_user_message.message_id`).                                                                                                |
| `sequence`         | `integer` (`int64`, `>= 1`)         | FIFO position assigned when the message entered the Session queue.                                                                                                   |
| `revision`         | `integer` (`int64`, `>= 1`)         | Latest persisted revision of the queued message record.                                                                                                              |
| `state`            | `enum`                              | One of `queued`, `claimed`, `recovery_blocked`, `withdrawn`, `consumed`.                                                                                             |
| `turnId`           | `string \| null`                    | Associated Turn ID once claimed (preserved across `claimed`, claim-originated `recovery_blocked`, discarded-claim `withdrawn`, and `consumed`); `null` before claim. |
| `consumedSequence` | `integer \| null` (`int64`, `>= 1`) | Committed Session event sequence of the user `message.committed` record when `state` is `consumed`; `null` otherwise.                                                |

No `input` / message body field is included, and `additionalProperties` is `false`.

### State Derivation and Side-Effect-Free Read

`JdbcManagedUserMessageStore.findMessageReceipt` is non-transactional and executes a single plain `SELECT` joining `ma_user_message` with `ma_turn` on their unique business keys:

```sql
SELECT m.message_id, m.sequence_number, m.revision,
       CASE
           WHEN m.state = 'claimed' AND t.status IN ('COMPLETED', 'FAILED', 'CANCELLED')
               THEN 'recovery_blocked'
           ELSE m.state
       END,
       m.turn_id, m.consumed_sequence
FROM ma_user_message m
LEFT JOIN ma_turn t
       ON t.tenant_id = m.tenant_id
      AND t.session_id = m.session_id
      AND t.turn_id = m.turn_id
WHERE m.tenant_id = ? AND m.session_id = ? AND m.message_id = ?
```

- **Side-effect free**: No `FOR UPDATE`, no `INSERT INTO ma_user_message_queue`, no `UPDATE` on `ma_user_message` or `ma_user_message_queue`, and no transaction open.
- **Consistent recovery visibility**: If a Turn reached `COMPLETED`, `FAILED`, or `CANCELLED` without committing a claimed message and `reconcile()` has not yet persisted `recovery_blocked`, the receipt already reflects `recovery_blocked` without mutating the database.
- **Consumption authority**: Only rows transitioned by `JdbcManagedUserMessageStore.capture` report `state = "consumed"` and a non-null `consumedSequence`. Claiming alone reports `claimed` with `consumedSequence = null`. Discarding a `recovery_blocked` claim reports `withdrawn` with its preserved revision and `turnId` until a late commit for that matching revision settles it to `consumed`.

### Authorization and Error Semantics

Registered in `SurfaceRegistry` as `PUBLIC_USER_MESSAGE_GET` with `RuleClass.READER_ACTOR` and `Capability.USER_MESSAGE_GET`:

- `400 invalid_tenant`: Missing or invalid `X-Qwen-Tenant-Id` header (`TenantContextFilter`).
- `401 actor_required`: Missing authenticated actor (`authorizeUserMessageReceiptRead`).
- `403 actor_scope_mismatch`: Cross-tenant authenticated principal (`TenantContextFilter`).
- `404 session_not_found`: Missing Session, Session in another tenant, `DELETED` Session, `ownerOnly` Session accessed by a non-owner, or Workspace-bound Session accessed without a `READER` grant.
- `404 user_message_not_found`: Unknown `messageId`, blank or overlong (`> 64` code points) `messageId`, or a `messageId` belonging to another Session or tenant.

## Design Decisions and Rationale

1. **`READER_ACTOR` rather than `OPERATOR` + `ACTIVE` gate**: Unlike `GET /v1/agents/sessions/{sessionId}/user-messages` (which mutates queue reconciliation state and serves active queue management), receipt lookup is a pure read-only metadata query with no message body. Requiring an authenticated actor plus Session read visibility (`requireVisibleSession`, `requireSessionVisibility`, and Workspace `READER` grant when bound) allows callers to inspect receipts even after a Session closes or archives, or while the Harness is offline, while enforcing tenant isolation, owner-only privacy, and Workspace read grants.
2. **Read-time `LEFT JOIN ma_turn` instead of mutating `reconcile()`**: Reconciling on read would violate the side-effect-free requirement and acquire `FOR UPDATE` locks on `ma_session`. Joining `ma_turn` by its unique key `(tenant_id, session_id, turn_id)` matches `reconcile()`'s exact terminal-Turn predicate (`COMPLETED`, `FAILED`, `CANCELLED`) in a single non-locking lookup.
3. **CamelCase fields matching the `/user-messages` resource family**: `UserMessage`, `UserMessageSnapshot`, and `UserMessageCommand` already use `id`, `sequence`, `revision`, `state`, and `turnId`. Extending that vocabulary with `consumedSequence` avoids mixed naming within the same resource path.
4. **Public route only**: Adding a speculative WebShell route was avoided to keep surface area minimal and aligned with the requested public lookup.

## Constraints and Risks

- **MySQL 8.4 index execution**: Both `ma_user_message` and `ma_turn` use `utf8mb4_bin` `VARCHAR` columns with unique indexes on `(tenant_id, session_id, message_id)` and `(tenant_id, session_id, turn_id)`. The `LEFT JOIN` stays a single-row key lookup with no range scan or gap locks.
- **Contract parity**: Updating `managed-agent-public-api.openapi.json` (version `1.155.0`), `SurfaceRegistry`, `managed-surface.txt`, `packages/cli/src/serve/capability-parity.ts` (`MANAGED_ONLY_REPORTED`), and `ManagedAgentApiContractTest` keeps all contract gates synchronized. Running `npm run generate:managed-agent-api --workspace=packages/web-shell` verifies no WebShell type drift because the new operation is Public-only.

## Validation Plan

- **Store and public API tests (`ManagedUserMessageReceiptTest`, `ManagedUserMessageStoreTest`)**: Cover `queued`, edited + `consumed`, `claimed` (not consumed), `recovery_blocked` (both unreconciled and reconciled, plus context-mismatch `recovery_blocked`), `withdrawn` (while queued, discarded after claim, and retired on Session close), late commit for a matching revision after withdrawal (and ignored non-matching revision), side-effect-free verification (`StoreLockTrace` + no `@Transactional`), `Cache-Control: no-store`, absence of `input`, `400`/`401`/`403`/`404`, unknown/cross-session/cross-tenant IDs, Workspace `READER`/stranger/`ownerOnly` rules, readable closed/archived vs invisible deleted Sessions, Harness offline fallback, and unchanged `GET /user-messages` snapshot semantics.
- **Contract and admission gates (`ManagedAgentApiContractTest`, `SurfaceAdmissionAcceptanceTest`, `SurfaceRegistryGateTest`, `ManagedSurfaceCaptureTest`)**: Cover OpenAPI schema validation for `200` (`consumed` and `withdrawn`), `400`, `401`, `403`, and `404` responses, record-to-schema bijection for `Receipt -> UserMessageReceipt`, route registration, and `managed-surface.txt` parity.
- **MySQL 8.4 integration (`ManagedUserMessageMySqlIT`)**: Verify unique-index `EXPLAIN` plans on both `ma_user_message` and `ma_turn`, side-effect-free `recovery_blocked` projection, late commit after withdrawal, and Session/tenant isolation against real MySQL 8.4 alongside all existing queue concurrency tests.
- **Static & TS checks**: Maven Checkstyle (both executions), SpotBugs, `ModuleArchitectureTest`, `ClassSizeRatchetTest`, root `npm run build`, `npm run typecheck`, `capability-parity.test.ts`, and `generate:managed-agent-api`.

## Acceptance Criteria

- Authorized callers can look up an individual queued user message receipt after reconnecting, including `consumed` and `withdrawn` records that have left the active queue.
- Only committed messages report `consumed` with their actual `turnId` and `consumedSequence`; `claimed`, `recovery_blocked`, edited + consumed, and late-commit-after-withdrawal transitions are covered.
- Reads are strictly side-effect free and enforce tenant, Session visibility, and Workspace read access rules, covering unknown, cross-Session, and cross-tenant IDs.
- OpenAPI (`managed-agent-public-api.openapi.json`), `SurfaceRegistry`, `managed-surface.txt`, and `capability-parity.ts` are updated and verified (with WebShell type generation confirmed clean) while preserving existing queue snapshot semantics.

## Status

Implemented locally and verified against focused local gates:

- **Java H2 & contract tests**: `ManagedUserMessageReceiptTest` (4/4), `ManagedUserMessageStoreTest` (35/35), `ManagedAgentApiContractTest` (27/27), `SurfaceRegistryGateTest` (4/4), `ManagedSurfaceCaptureTest` (1/1), `ModuleArchitectureTest` (1/1), and `ClassSizeRatchetTest` (1/1) passed. In `SurfaceAdmissionAcceptanceTest`, all `PUBLIC_USER_MESSAGE_GET` probes passed (`596/597`; the sole failure is a pre-existing `POST /internal/managed-session-store/v1/sessions/{sessionId}/transactions:commit-batch` probe on `main`).
- **Java static checks**: Checkstyle (both executions) passed across all 16 modules (0 violations) and SpotBugs passed across all 15 production modules (0 issues).
- **MySQL 8.4 integration**: `ManagedUserMessageMySqlIT` passed against MySQL 8.4.11 (39 inherited/existing cases in the first run plus the fixed `receiptLookupUsesUniqueIndexesWithoutMutatingAndReflectsAllStates` case verifying unique-key `EXPLAIN` plans, side-effect-free `recovery_blocked` projection, late commit after withdrawal, and Session/tenant isolation).
- **TypeScript & OpenAPI consumers**: `npm run build`, `npm run typecheck`, `packages/cli/src/serve/capability-parity.test.ts` (274/274), and `npm run generate:managed-agent-api --workspace=packages/web-shell` (no WebShell diff) all passed.
- **Pending CI**: Full PR CI gates (including the complete MySQL integration and Hosted profiles) remain pending.
