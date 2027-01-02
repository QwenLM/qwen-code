# Qwen Managed Runtime Broker Core

The `contracts` module owns `com.alibaba.qwen.code.runtimebroker` values, SPIs,
and pure protocol rules. The `runtime-broker` module owns the framework-neutral
`runtimebroker.service.RuntimeBrokerService` and backend-neutral routing. JDBC
repositories and schema management live in `persistence` (in-memory Runtime
repositories are retired); shared HTTP transport and host process/state
primitives live in `runtime-http` and `runtime-host`; pluggable backend
providers live in `runtime-local`, `runtime-external`, `runtime-ssh`, and
`runtime-static` (discovered via `RuntimeProviderFactory`); Harness SDK, OSS,
MQ, Git, and filesystem adapters live in `adapters`. The `server` module
composes these implementations through contracts, hosts HTTP endpoints, and owns
resource lifecycles.

Orchestration, persistence, and backend providers do not depend on sibling
implementations. Capability checks do not replace transactional admission,
same-DataSource identity, or generation fencing.

The service acquires operation and dispatch leases, renews them while external
work is in flight, converges idempotent Tool execution, records cancellation
intent, and fails ambiguous dispatch outcomes as `UNKNOWN`.
`reconcileExecution` asks the original Runtime about an `UNKNOWN` execution
and settles it only on that Runtime's terminal answer; it never replays the
call. A persisted `READY` binding is never reused by a new process without
proof: a binding whose request carries a durable provisioner kind is adopted
only after the provisioner observes the physical resource and the Broker
re-attests the Runtime identity through the transport, while a legacy binding
still fails closed with `runtime_reconciliation_required`; see
[Runtime binding reconciliation](../../../docs/design/2026-09-24-runtime-binding-reconciliation.md).

The `runtime-local` module provides `LocalProcessRuntimeProvisioner`, which
starts the merged Managed Runtime worker and adopts it only after attestation;
see
[Managed Runtime process adoption](../../../docs/design/2026-09-23-managed-runtime-process-adoption.md).
The embedding service still owns the worker command wiring, recovery-capable
provisioners, and deployment configuration. The Broker core stays independent of
Spring and public Agent resources; the enclosing Managed Agent Server wires its
HTTP and application adapters.

Broker sources, classpath resources, and tests build as part of
`packages/managed-agent-server`, which requires JDK 21+ and Maven 3.8.9+ (the
SpotBugs plugin floor). The Broker builds as an ordinary reactor JAR; its tests
live in `verification`, without a test-JAR dependency. Install the sibling Java
SDK first, and follow [AGENTS.md](../AGENTS.md) for focused local verification
and the shared 10-minute budget:

```bash
mvn -pl verification -am -Dtest=ChangedBrokerTest -Dsurefire.failIfNoSpecifiedTests=false test
mvn checkstyle:check checkstyle:check@runtime-broker-checkstyle
```

CI runs full `mvn verify` (Maven 3.8.9+), including the SpotBugs
high-confidence gate: a new warning fails the build, and a false positive goes
into `spotbugs-excludes.xml` with a justification in the PR. For a focused
static SpotBugs check without running the full suite (which includes
environment-sensitive timing tests arbitrated by CI), run
`mvn compile spotbugs:check` (or `mvn verify -DskipTests` to also exercise
packaging).

## JDBC persistence

`ManagedSchema.initialize(DataSource)` initializes or validates the
[shared V1 fresh-database baseline](../persistence/src/main/resources/db/managed-schema/V1__managed_schema.sql)
used by Broker and Managed Server. It rejects legacy, foreign, partial and system catalogs before mutation; it does not upgrade or copy existing data. The JDBC implementations use `javax.sql.DataSource` for
database access and fastjson2 (2.0.65) as the `reference_json`/`result_json`
codec; the embedding service owns the connection pool and schema lifecycle.
`JdbcRuntimeBindingRepository` additionally requires a `SecretProtector`
(`AesGcmSecretProtector` is included): the provision seed of a durable binding
and the lease token of a legacy binding are stored encrypted, so the key
material must come from the embedding service's own durable secret store and
stay stable across restarts and instances.
Tool execution rows preserve idempotency identity, dispatch ownership and
lease, cancellation intent, `UNKNOWN` recovery state, and the final result.

New dispatch authorization uses `RuntimeBindingRepository.authorizeDispatch`:
the binding must be READY without a drain request and the original Session
must be READY, under the same parent lock and transaction as the execution's
DISPATCHING-to-EXECUTING CAS. Taking a coordinator claim grants no execution
permission. Original authorized calls may still settle after draining.

`ToolExecutionRepository.findByBinding` provides bounded inventory for the exact
binding/generation across Sessions, including every execution state. Its hash
cursor does not skip records when they settle; custom repositories default to
refusal. Inventory is not a snapshot, a normal-stop receipt or permission to
release storage. Custom binding repositories must implement this atomic
operation; the default refuses dispatch rather than falling back to a separate
readiness read.
Tool execution identifiers are globally unique repository keys. The embedding
service must derive them from authenticated tenant, workspace, and session
context because this repository interface does not carry separate scope
arguments.
The Broker core is wired by the enclosing application, which owns Spring configuration and Tool dispatch admission.

`JdbcRuntimeRetention` provides an explicit off-request-path JDBC sweep for
retired generations. The embedding owns scheduling and supplies same-connection
reference checks for its own tables. Each sweep bounds binding checks, child
checks and total deletions; retain its returned cursor between ticks. It preserves
operator-recovery records, active children, physical-stop evidence requirements,
slots and admission fences. In the managed server, publication references
retain their execution and its parent session and binding, including
COLLECTED publications; unreferenced siblings may be removed.
See [JDBC retention](../../../docs/design/runtime-broker-jdbc-retention.md)
for eligibility and the managed-server configuration (active automatically
whenever `qwen.managed-agent.runtime-broker.enabled` is `true`, with defaults of
30-day age, 100-row batches and one-minute delay). Standalone embeddings must
also serialize new external references with the original binding lock.

Retention allows eligible, unreferenced historical records to be deleted
once they age past `max-age`; it does not guarantee deletion by that age.
Publication references in the managed server retain executions and their parent
sessions and bindings regardless of age, including COLLECTED publications.
After records are removed, callers must not reuse expired
Runtime Session identifiers or idempotency keys. A missing execution is not
permission to replay it. No permanent execution-key tombstone is retained.
To stop cleanup in the managed server, start with
`qwen.managed-agent.runtime-broker.enabled=false` (which also stops Runtime
admission) or raise `qwen.managed-agent.runtime-broker.retention.max-age`;
deleted records cannot be restored.

The Broker and Managed Server share the canonical V1 baseline. Initialize
a fresh database; old catalogs are refused rather than upgraded. Keep the old
environment for historical reads and settle its work before cutover. Repeated
initialization validates structure without repairing it or changing receipts.
For the canonical environment, stop new admission before investigating seeded
failures:

```sql
SELECT tenant_id, COUNT(*) AS failed_bindings
FROM ma_runtime_binding
WHERE binding_state = 'FAILED' AND provision_seed_ciphertext IS NOT NULL
GROUP BY tenant_id;
```

The new placement guard blocks affected tenants, including when a later
generation is `READY`. Do not resume their traffic until the original writer
domain is physically stopped and an evidence-preserving operator migration is
available. This module does not ship that migration; deleting old rows or
fabricating stop evidence would lose the safety fence. A nonempty result is a
rollout blocker for this database.

Run focused real-MySQL cases without rerunning the default Surefire H2 suite
(omit `-Dit.test=...` only when running the full profile):

```bash
mvn -Pmysql-integration -Dqwen.ci.mysql-integration-only=true -Dit.test=ChangedMySqlIT \
  -Dmysql.url='jdbc:mysql://127.0.0.1:3306/runtime_broker_test?createDatabaseIfNotExist=true&allowPublicKeyRetrieval=true&useSSL=false' \
  -Dmysql.user=root \
  -Dmysql.password= \
  verify
```

Durable rows alone do not make a stopped local Runtime process recoverable.
For a binding without durable identity the embedding service must reconcile a
persisted lease before reuse and own the process adoption or reprovisioning
policy; a durable binding is reconciled and adopted by the Broker itself.

## External scratch Runtime (opt-in)

`ExternalRuntimeProvisioner` (kind `external-scratch`) delegates Session-exclusive
scratch worker placement to an operator-run HTTP service, so a deployment can use
an existing sandbox or container platform without Kubernetes, SSH or a vendor SDK
inside this repository. It implements the scratch slice of
[the external provider design](../../../docs/design/2026-10-23-external-runtime-provider.md);
managed-context (registered Workspace) requests are refused.

Select it with `QWEN_MANAGED_AGENT_RUNTIME_PROVISIONER=external-scratch` plus
`QWEN_MANAGED_AGENT_EXTERNAL_RUNTIME_PROVIDER_URL`, `..._PROVIDER_TOKEN`,
`..._PROVIDER_ID` and optional `..._REQUEST_TIMEOUT` / `..._STARTUP_TIMEOUT`. The
selection does not imply the Broker itself: also set
`QWEN_MANAGED_AGENT_RUNTIME_BROKER_ENABLED=true`, a non-empty
`QWEN_MANAGED_AGENT_RUNTIME_BROKER_TOKEN`, the
`QWEN_MANAGED_AGENT_RUNTIME_CREDENTIAL_KEY_ID` /
`QWEN_MANAGED_AGENT_RUNTIME_CREDENTIAL_KEY` pair (the external path persists
provision seeds encrypted through it) and
`QWEN_MANAGED_AGENT_RUNTIME_TRUSTED_LOCAL_REBOOT_RECOVERY=false`. An explicit
`QWEN_MANAGED_AGENT_WORKSPACE_ID` is required: the worker-side cwd cannot be
hashed on the Broker host, so the local-process derivation does not
apply. The README's [Broker deployment](../README.md#broker-deployment) recipe
lists the full export block. The provider URL must be HTTP(S) without
credentials, query or fragment; use HTTPS for anything outside a trusted control
plane. Workspace files and Shell must stay disabled, and the configured
`workspace-cwd` is the worker-side path, so the Broker host does not need that
directory. Preflight validates configuration only; reachability and worker
identity are checked on first use.

The provider implements two authenticated POST routes, `provision` and `observe`.
`provision` is idempotent on `provisionRequestId`: the Broker persists a
deterministic logical handle before its first call, sends it on every retry, and
rejects a response carrying another handle. The provider must bind that handle to
one immutable physical resource and keep the binding across its own restarts;
neither a lost response nor a lost worker authorizes replacement under the same
identity. `observe` is read-only and reports `RUNNING`, `STARTING` or `UNKNOWN`; `GONE`
fails closed unless it carries a valid termination record, and unknown states
always fail closed. A provider `RUNNING` never establishes
identity on its own: the Broker attests the returned origin with the existing
bearer/lease protocol and keeps every lease, epoch and execution decision.

A shared Workspace on durable external storage can get another Worker after its
container is gone for good. The provider confirms this by adding `termination`
to `GONE` (without a `storage` member), with exactly these three members
(`terminationId` must be non-blank and at most 128 characters):

```json
{
  "protocolVersion": 1,
  "state": "GONE",
  "termination": {
    "provisionRequestId": "<from the provision request>",
    "runtimeIncarnation": "<boot.runtimeIncarnation of that request>",
    "terminationId": "<the provider's own ID, at most 128 characters>"
  }
}
```

Send it only after the platform has confirmed that the container and all its
processes are gone, that the container cannot be resumed, and that nothing will
start again under this identity. Keep giving the same answer as long as the
Broker asks. A wrong record lets two Workers write to the same files. Calls
without a result become `ABANDONED` and never run again, and the next acquire
starts a new container. The Broker refuses other requests to the terminated
generation with `503 runtime_broker_runtime_lost` and `details.terminated: true`.
Without that mark, the same code is a loss that nobody confirmed. See the
[design](../../../docs/design/2026-12-27-managed-external-worker-termination.md).

Transient provider failures stay retryable against the same request and lease, so
a temporary outage does not invalidate a healthy binding; endpoint or identity
mismatch does. The provider ID, Workspace ID, Workspace generation, Workspace
cwd and Harness capability digest are all digested into the handle identity
described in the design; the lease token is deliberately excluded so rotation
does not replace identity. Changing any of the frozen inputs after Sessions
have been placed invalidates every existing binding, with no unblock path —
set them once before the first Session. There is deliberately no `release` route. Release can run after an
operation loses its CAS or fails attestation, so it cannot authorize stopping a
worker another Broker may own. Closing a Session therefore does not stop its
scratch worker: budget the provider's own TTL and inspect retained resources.

`ExternalRuntimeProvisioner` (kind `external-scratch`) is the scratch-only
slice: it allocates, attests, and recovers Session-exclusive workers without a
registered Workspace binding (so scratch Sessions expose no Workspace-bound
file/Shell tool profile). For Workspace-backed remote tool execution against
registered `EXTERNAL` storage, select `external-workspace`
(`ExternalWorkspaceProvisioner` in `runtime-external`); see the
[application README](../README.md#embedded-runtime-broker).

Placement state is bounded at 1024 active retained seeds per Broker process.
A provider-conflict outcome, a confirmed drained stop (`stopDrained`), or a
binding reaching a terminal state (`RELEASED` or `FAILED`) frees its local slot;
when another replica or out-of-band SQL retirement retires bindings in the
shared catalog, reaching capacity reclaims those terminal slots before refusing
new seeds with the retryable `runtime_external_capacity`. Active bindings whose
Sessions remain unretired still hold a slot until released or retired, and
provider-side resource retention must still be budgeted separately.

## External Workspace storage registration

Operators can reserve an immutable `EXTERNAL` storage ownership record through
`POST /internal/managed-workspaces/v1/storage:register-external`. This route
performs metadata registration only: it creates no Workspace, Session, worker,
remote call, or local filesystem access on its own, and local-process recovery
paths continue to refuse `EXTERNAL` aliases (they are consumed by the
`external-workspace` runtime backend). See the
[registration design](../../../docs/design/2026-10-25-external-storage-registration.md).

The listener must be explicitly bound to loopback (`server.address` for a shared
listener, or `qwen.managed-agent.internal-server.address` for a dedicated internal
listener). Use literal `127.0.0.1` or `::1`. Both local and peer addresses must be
loopback; forwarded headers do not grant access. A dedicated internal listener
also requires its configured port. Send `Authorization: Bearer <runtime-broker.token>`
and `X-Qwen-Tenant-Id`. An empty Broker token or a non-loopback listener is refused,
even if ordinary API authentication is open. The operator credential authorizes
the named tenant; ordinary Workspace grants do not authorize registration.

```json
{
  "identity": {
    "providerId": "provider-a",
    "physicalKey": "persistent-volume-42",
    "registrationRevision": 1
  },
  "alias": {
    "tenantWorkspaceId": "workspace-42",
    "aliasPath": "/external/workspace-42",
    "mountRoot": "/workspace"
  },
  "idempotencyKey": "register-workspace-42",
  "requestId": "operator-request-42"
}
```

`providerId`, `physicalKey` and `tenantWorkspaceId` use `[A-Za-z0-9._-]{1,128}`;
`registrationRevision` is positive. The provider must supply durable storage
identity, never a sandbox ID. `tenantWorkspaceId` reserves the tenant's storage ID
for a future Workspace; an existing alias, Workspace or Runtime binding is never
adopted. Paths are absolute, non-root, at most 2048 characters and use nonempty
`[A-Za-z0-9._-]+` components other than `.` and `..`. Backslashes, duplicate or
trailing separators are rejected. Registration does not attest permissions or
existence on the worker; its physical owner remains `UNVERIFIED`.

A provider/physicalKey pair has one immutable tenant and alias, independent of
revision. Alias paths are exclusive across external registrations, including
across tenants. Attempts to change ownership return `409 alias_conflict` with a
sanitized message. The tenant-scoped `idempotencyKey` uses
`[A-Za-z0-9._:-]{1,128}`; the same key with different registration data returns
`409 idempotency_conflict`. A committed retry returns the original `registrationId`,
`storageKind`, `registration` and `registeredAt` (epoch milliseconds), including
after restart. Optional `requestId` is visible ASCII of 1–128 characters and only
sets HTTP correlation; changing it does not change the durable request digest.
All responses are `Cache-Control: no-store`. Success is HTTP 200; invalid input is
400, operator admission failure 403, and payloads over 16 KiB 413.

Registration, owner and idempotency receipt commit atomically. The fresh V1 schema
includes the `EXTERNAL_STORAGE` receipt namespace; existing development catalogs must
be recreated under the existing fresh-schema policy. This registration endpoint
itself does not mutate existing aliases or perform mount/execution I/O.

### Release of an idle external Workspace

`POST /internal/managed-workspaces/v1/workspace:release-external` takes back the
Worker of a shared external Workspace that no Session uses, for example to free a
slot of a [shared Worker](../../../docs/design/2026-12-31-managed-external-shared-worker.md).
It needs the operator credential and `X-Qwen-Tenant-Id`. The body is
`{"workspaceId","provisionRequestId","requestId"?}`, with the `provisionRequestId`
that the provider received for this generation.

| Answer                          | Meaning                                                                               |
| ------------------------------- | ------------------------------------------------------------------------------------- |
| `200 {"released":true}`         | The Worker proved its drain. Also for a repeated request. The slot can be deleted     |
| `409 workspace_busy`            | A Session has a Turn, call, background run, message or staged output. Nothing changed |
| `404 runtime_binding_not_found` | The tenant has no shared external binding with these IDs                              |
| `503`, retryable                | Not finished. Repeat the request; the next request of a Session finishes it too       |

The next Turn of a Session starts the next generation. The changes of earlier Turns
can no longer be undone then, so do not release after a short idle time.

## Trusted local recovery

Durable local provisioning and trusted reboot recovery are separate opt-ins;
see the [adoption design](../../../docs/design/2026-09-27-local-runtime-adoption.md)
and [reboot cleanup design](../../../docs/design/2026-09-28-local-reboot-recovery.md).
`recoverBinding(bindingId, expectedGeneration)` observes and cleans only the
saved generation. It does not resolve current product authorization or create
replacement workers. Managed Workspace embeddings must implement
`RuntimeProvisioner.recoverResources` to clear their original physical holder;
the default refuses managed cleanup. Only then may `finishLostRecovery` retire
the saved binding. Custom binding repository implementations must implement the
new bounded candidate query and cleanup finalization contract. There is no new
public HTTP recovery endpoint or database migration in this slice.

## Fault gates

The Stage F fault gates run the service in real Broker JVMs against the real
bundled worker, with a fault-injecting HTTP proxy between them and a
file-backed H2 database behind a relay that can be cut. They drop, reset,
delay or hold Runtime answers, kill workers and Broker JVMs, freeze a Broker
past its lease, and take the database away, then check that no tool call
runs twice or settles without the Runtime's evidence. The FG5 gates do the
same around W0c context installation on managed-context/1: no tool runs
before the context is installed and activated, and none runs outside the
Session's directory; see
[Runtime Broker Fault Gates](../../../docs/design/2026-09-26-runtime-broker-fault-gates.md).
They need the bundle, Node.js and POSIX signals, and fail when any is
missing. The default `mvn test` excludes them. From the repository root, run
`npm run build && npm run bundle`, followed by:

```bash
mvn -f packages/managed-agent-server/pom.xml -Pfault-gates test
```

`-Dqwen.cli.entry=/path/to/dist/cli.js` points them at another bundle.

## Workspace binding

The `com.alibaba.qwen.code.runtimebroker.managedworkspace` package holds the
W0a Workspace binding contract; see
[Managed Workspace Binding Contract](../../../docs/design/2026-09-25-managed-workspace-binding-contract.md).
It defines the Workspace Registry record and an immutable snapshot built from
deployment configuration, actor-scoped access with an explicit-grant policy,
a catalog that lists Workspaces and resolves a Session's Workspace selection
to one resolved Workspace or one typed error, the lexical rule for a
Session's working directory, and `ContextBinding` with its `contextDigest`.
The TypeScript implementation in
`packages/serve/src/managed-workspace-binding.ts` produces the same
normalized directories and digests; both run the shared fixtures in
`packages/serve/src/contracts/managed-workspace-binding-v1.fixtures.json`.
The fixtures of the `managed-context/1` envelope,
`packages/serve/src/contracts/managed-context-v1.fixtures.json`, carry
context digests computed with the same encoding, and
`ManagedContextEnvelopeConformanceTest` recomputes them; see
[Managed Context Envelope](../../../docs/design/2026-09-25-managed-context-envelope.md).
Both fixture files carry unpaired surrogates as `\uXXXX` escapes on purpose,
so read them with a parser that keeps such escapes, as Jackson does.
The package uses only the JDK and no other Broker class; control-plane
admission and Broker managed-context execution consume its resolved bindings and
digests.

## Tool result contract

`ManagedToolResultConformanceTest` consumes the `managed-tool-result/1`
contract in
`packages/core/src/managed-runtime/contracts/managed-tool-result-v1.fixtures.json`:
the result manifest, segment pages, segment publication and the Tool v3
routes that carry the versioned result envelope. It pins the constants,
routes, closed key sets and error table, and recomputes every segment, seal
and prefix digest; see
[Managed Tool Result Contract](../../../docs/design/2026-09-26-managed-tool-result-contract.md).
The fixtures carry unpaired surrogates as `\uXXXX` escapes on purpose too.
`HttpRuntimeTransport` (in `runtime-http`) speaks Tool v3/v4 routes, refuses a
Tool v2 answer on a v3 route, and never retries a refused v3 call through v2.
