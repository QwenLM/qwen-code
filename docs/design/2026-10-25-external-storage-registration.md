# External Workspace storage registration

[English](2026-10-25-external-storage-registration.md) | [简体中文](2026-10-25-external-storage-registration.zh-CN.md)

Status: implemented compatibility increment, acceptance pending CI. Tracks PR-A of
[issue #15512](https://github.com/QwenLM/qwen-code/issues/15512).

## Problem and scope

The control plane needs to reserve provider-owned storage before it can safely
bind a future external Workspace. Local directory identity cannot represent
persistent provider storage: the server cannot inspect the remote filesystem,
and a sandbox ID does not survive sandbox replacement.

This increment registers immutable metadata. It does not create a Workspace,
launch a worker, make remote calls, select a provisioner, or grant execution.
CLI admission, adapters, Kubernetes, retirement and re-registration remain later
increments. Existing LOCAL/UNREGISTERED behavior stays unchanged.

## Contract and decisions

The operator submits `ExternalStorageIdentity` (`providerId`, `physicalKey`,
positive `registrationRevision`) and `StorageAlias` (`tenantWorkspaceId`,
`aliasPath`, `mountRoot`). IDs use `[A-Za-z0-9._-]{1,128}`. Paths are absolute,
non-root, at most 2048 characters, with nonempty `[A-Za-z0-9._-]+` components
excluding `.` and `..`. This is a portable lexical contract, not filesystem
attestation; remote permissions and existence remain unverified.

`tenantWorkspaceId` reserves a tenant storage ID. Existing aliases, Workspaces
and Runtime bindings cannot be adopted. The physical owner key hashes the
provider and physicalKey, excluding revision, so a new revision cannot evade
single-tenant ownership. A physical owner has one immutable alias. External alias
paths are globally exclusive. Conflicts return sanitized HTTP 409 responses.

The registration endpoint is persisted-workspace-scoped operator control:
`POST /internal/managed-workspaces/v1/storage:register-external`. It requires an
explicit loopback listener, loopback local and peer addresses, the existing
Broker bearer credential and a tenant header. The credential is operator-wide;
Workspace grants and forwarded headers grant no access. Input is bounded to
16 KiB and rejects duplicate/unknown JSON fields. Responses are no-store.

The tenant-scoped `idempotencyKey` uses `[A-Za-z0-9._:-]{1,128}`. Its digest covers
only the registration. Optional visible-ASCII `requestId` (1–128 characters)
sets HTTP correlation, not idempotency. Identical retries return the original
registration ID and epoch-millisecond timestamp after restart; changed data with
the same key returns `idempotency_conflict`. New requests cannot change an owner.

### Runtime placement for registered storage

An external storage alias can include the optional `isolationClass` value
`session` or `workspace`. The operator registers it with the alias, and the
registration receipt covers it for idempotency. Omitted values follow the
Broker's configured isolation. It is excluded from physical storage identity
and the worker's boot storage descriptor. Upgrade every registrar and Broker
that reads the shared database before writing the first registration with
`isolationClass`. Registrars scan existing registrations when creating another
alias. After that first write, any rollback version must also read this field.

With an explicit `workspace` placement, discovery marks the Workspace available
for Session creation when the external Files provider and lifecycle are ready.
The owner can still see a registered Workspace when that capability is unavailable.
Both the public and WebShell create routes normalize the selected cwd and
reject parent directory segments before creating a Session. The root selection
`.` and validated subdirectories below the mount are valid; on a `workspace`-isolated
external Worker, missing subdirectories under `mountRoot` are initialized on demand
during `installContext` with strict containment and no-symlink traversal checks
([shared external subdirectories design](2026-12-21-external-workspace-shared-subdirectories.md)).
The Broker keys its binding on the canonical mount
root and the Workspace's generation and capability digest. Sessions selecting
different directories can therefore hold the same Worker. The Worker validates
the directory on the live mount when installing the Session context. Closing
one Session releases its own hold. A shared Worker can remain ready for the
other Sessions. Retiring the registered storage binding uses the original
Worker's attested drained-stop receipt. Outstanding file operations must
settle and be acknowledged before the Worker can confirm its stop.
Foreground Shell retains its Session-only placement contract.
The provider still has to confirm the identity of the original mounted storage
on acquisition.

After a host permanently deletes a registered Workspace's instance, its Session history remains available to the owner. A trusted embedding can pass the original Workspace ID, generation and storage fence operation to `SessionLifecycleService.admitRetiredWorkspaceDelete` when that owner asks to delete an individual Session. Admission checks the Session's creator, the exact fence and the original generation's durable stop evidence. Every other binding on that storage must also have released its writers. The regular DELETE coordinator settles the Session's journal and resources and persists the operation receipt. Public HTTP callers cannot supply the embedding's retirement authority.

## Persistence and compatibility

Use existing `ma_storage`, `ma_storage_owner` and `ma_request_receipt` rows in one
transaction. The only schema extension is the `EXTERNAL_STORAGE` receipt
namespace in the fresh V1 baseline and its shared Java contract. Existing
development catalogs must be recreated; there is no upgrade or repair path.

Acquire the existing tenant placement lock before a shared external-registration
lock. The latter serializes cross-tenant alias checks; the linear metadata scan
is a deliberate tradeoff for this infrequent operator operation. Owner rows keep
`mount_state=UNVERIFIED` and no holder. Local execution/recovery and CSI
registration reject EXTERNAL aliases. No local Files call interprets their paths.

## Validation and follow-up

The focused registration tests exercise SQL-backed success/replay, restart,
identity drift, tenant/alias collision, concurrent registration, legacy alias
compatibility, execution refusal, loopback/bearer admission and sanitized errors.
The same witnesses run against MySQL through the existing integration profile.
Route admission and capability inventories include the operator-only endpoint;
the CLI parity inventory explicitly excludes it from client capabilities.

Local verification is limited to the new tests, compilation and Checkstyle under
the shared ten-minute Java budget. Real MySQL, route contract suites and complete
CI gates remain required before acceptance. Future activation must attest remote
storage and install writer/generation fences before enabling tools; registration
alone is never sufficient evidence.
