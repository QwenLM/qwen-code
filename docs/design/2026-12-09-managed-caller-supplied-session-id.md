# Caller-supplied Managed Session IDs

[English](2026-12-09-managed-caller-supplied-session-id.md) | [简体中文](2026-12-09-managed-caller-supplied-session-id.zh-CN.md)

Status: proposed for [#19726](https://github.com/QwenLM/qwen-code/issues/19726).

## Problem and current behavior

An embedding host can allocate its own business session ID before it creates
a Managed Agent Session. Admission always generates another UUID, so the host
must keep a second mapping to correlate a page or request with Managed Agent
events and OpenTelemetry spans.

Session identity is tenant-scoped. `ma_session` is keyed by
`(tenant_id, session_id)`, and CONTROL rows written through the session store
may use the same ID in several tenants; `ManagedSchemaTest` pins that contract.
The Hosted Harness, however, indexes Sessions by ID alone. Placement therefore
refuses an ID that more than one tenant uses
(`harness_session_scope_ambiguous`).

## Proposed behavior

The Java creation entry `ManagedAgentService.createWorkspaceSession` gains an
overload with a trailing `sessionId`. Null keeps today's generated UUID. A
supplied ID becomes the Session ID, is returned in the creation receipt, and
is the ID every later read and event uses.

| Request                                         | Result                           |
| ----------------------------------------------- | -------------------------------- |
| ID omitted                                      | Generated UUID; digest unchanged |
| New valid ID                                    | Session created with that ID     |
| Same idempotency key and ID                     | Original Session replayed        |
| Same key with a changed, added, or removed ID   | `409 idempotency_conflict`       |
| New key, ID already used by any tenant          | `409 session_id_conflict`        |
| ID not a lowercase RFC 4122 UUID of version 1-5 | `400 invalid_session_id`         |

The conflict response is the same whichever tenant holds the ID, and the
existing Session is unchanged.

## Design decisions

- **Format.** Only lowercase RFC 4122 UUIDs of versions 1-5 are accepted. The
  Managed Session ID is also the Hosted Harness Session ID, and the Harness
  accepts exactly this form. Uppercase input is refused rather than
  normalized, so the host keeps a byte-identical ID.
- **Idempotency.** `sessionId` joins the request digest only when supplied, so
  digests of existing requests and their receipts stay valid. Changing the ID
  under one key is a digest mismatch.
- **Uniqueness.** The existing primary key decides conflicts within a tenant,
  including concurrent claims. Admission also refuses an ID that any tenant
  already uses, because such a Session could never be placed. No schema change
  is made: a global unique key would break the tenant-scoped session store
  contract, and the CONTROL upsert in `ToolPublicationRetentionStore` would
  update another tenant's row on MySQL.
- **Conflict mapping.** A duplicate key during creation already falls back to
  idempotent replay. With a supplied ID, a duplicate without a receipt for the
  key is reported as `session_id_conflict` instead of
  `idempotency_conflict: The creation command is missing.`
- **Scope.** Only workspace-bound creation through the Java API accepts the ID.
  The public HTTP route, WebShell, ACP `session/new`, child Sessions, team-lead
  Sessions, and unbound creation keep server-generated IDs.

## Constraints and risks

- The any-tenant check is not atomic across tenants. Two tenants that create
  the same ID concurrently can both succeed; placement then refuses both,
  as it already does for an ambiguous CONTROL ID. A host must obtain the ID
  before another tenant learns it, which random UUIDs ensure in practice.
- `ma_session` has no index that leads with `session_id`, so the check reads
  the same way as the existing placement check `requireUnambiguous`, which
  runs on every first placement. It runs only when an ID is supplied.

## Validation plan

- `ManagedCallerSessionIdTest` (H2) covers a supplied ID through get and
  events, omission, replay, idempotency conflicts, same-tenant and cross-tenant
  ID conflicts with the existing Session preserved, invalid formats, and four
  concurrent claims in one tenant through different Workspaces. A stubbed store
  pins the duplicate-key mapping: without the key's receipt it is
  `session_id_conflict`; with one it is a replay.
- `ManagedCallerSessionIdMySqlIT` runs the same cases on MySQL 8.4.
- `SessionCreationCommandContractTest` covers the new command component.

## Acceptance criteria

- Every row of the behavior table holds on H2 and MySQL.
- Concurrent claims in one tenant admit exactly one Session; the others fail
  with `session_id_conflict` or a lock failure, never a second admission.
- Requests without an ID behave and digest exactly as before.

## Follow-up

Expose the field on the public HTTP route (`session_id` in
`CreateSessionRequest`, with the OpenAPI contract and `SurfaceRegistry`) if
HTTP callers need it.
