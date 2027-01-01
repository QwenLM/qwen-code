# DW1: Delegating Tasks from Daemon Sessions to Same-Instance Managed Agent Workspaces

[English](daemon-to-managed-delegation.md) | [简体中文](daemon-to-managed-delegation.zh-CN.md)

Status: Slice 1 Implemented (Slices 2–3 Proposed; Date: 2027-01-01).
Verified codebase baseline: `main` @ `4d84132a57c`.
Related designs:
[Cross-Workspace Sub-Sessions](2026-11-16-cross-workspace-sub-sessions.md),
[Cross-Instance Sub-Sessions](2026-12-02-cross-instance-sub-sessions.md),
[Managed Agent Cross-Workspace Delegation](2026-12-29-managed-cross-workspace-delegation.md).

## 1. Problem Background, Current Boundaries & Reuse Points

### 1.1 Scenario and Current Failure

When a Local Managed Agent is started in mixed mode via `qwen serve --managed`
(without `--managed-only`), a single Web Shell front-door hosts two workspace
families side by side:

1. **Ordinary Daemon Workspaces** bound to local directories on the host
   machine (for example, a macOS repository) and executed by local
   `qwen --acp` child processes.
2. **Managed Agent Workspaces** owned by the co-located Java control plane
   (`packages/managed-agent-server`), including External Workspaces attached
   through a Personal Worker (for example, `orangepi5plus` or `orangepi6plus`
   with Workspace IDs of the form `pw_<16 hex>`).

Today, when an ordinary Daemon Session invokes `create_sub_session`, the
launcher resolves the `workspace` argument exclusively against the daemon's
local `WorkspaceRegistry` (`createSubSessionWorkspaceIndex` in
`packages/serve/src/create-sub-session.ts`). Any attempt to target a
same-instance Managed Workspace fails immediately with
`No registered workspace matches ...`. Conversely, specifying `daemon` routes
only to paired remote instances in `DaemonLinkStore`
(`packages/serve/src/daemon-link-client.ts`). There is no path for an ordinary
Daemon Session to delegate work to a same-instance Managed Workspace without
registering a remote path as a local directory (which is impossible and unsafe)
or manually switching sessions.

### 1.2 Verified Runtime and Trust Boundaries (`c0e750e1303`)

| Layer                                                               | Verified Implementation (`c0e750e1303`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Runtime & Identity Model                                                                                                                                                                                                                                                                                                                                                                                                                      | Trust & Secret Boundary                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ordinary Daemon Session & Sub-Session Path                          | `packages/core/src/tools/create-sub-session.ts`, `packages/core/src/tools/sub-session-query.ts`, `packages/qwen/src/acp/daemon-sub-sessions.ts`, `packages/acp-protocol/src/child/families/sub-sessions.ts`, `packages/acp-bridge/src/bridgeClient.ts`, `packages/serve/src/create-sub-session.ts`, `packages/serve/src/sub-session-task-registry.ts`, `packages/serve/src/sub-session-results.ts`, `packages/serve/src/routes/session.ts`                                                                          | Local `qwen --acp` child per local `WorkspaceRuntime`, identified by `daemonWorkspaceHash` (`core.hashDaemonWorkspace`). Concurrency capped at `MAX_CONCURRENT_SUB_SESSIONS_PER_CALLER` (16) and `MAX_CONCURRENT_SUB_SESSIONS_TOTAL` (24).                                                                                                                                                                                                    | Runs untrusted or trusted local workspace code; checked by `isTrusted(bridge)`. Holds no Managed signing keys or operator tokens.                                                                                                                                                                                                                                                                                                        |
| `qwen serve --managed` Mixed Front-Door & Loopback Control Plane    | `packages/serve/src/managed-local-serve.ts` (`runManagedLocalServe`), `packages/serve/src/managed-local-frontdoor-options.ts`, `packages/serve/src/managed-local-web.ts` (`ManagedLocalWebOptions`, `mountManagedLocalWeb`, `parseManagedLocalJavaUrl`), `packages/serve/src/managed-local-signed-headers.ts` (`signedManagedHeaders`), `packages/serve/src/managed-local-fork.ts`, `packages/serve/src/managed-local-worker-management.ts`, `packages/serve/src/run-qwen-serve.ts`, `packages/serve/src/server.ts` | `runManagedLocalServe` starts the loopback Java control plane (`javaUrl = http://127.0.0.1:<javaPort>`), Hosted Harness, and optional Worker Gateway / Personal Worker, then passes `managedLocalWeb` in memory into `runQwenServe`. `managed-local-frontdoor-options.ts` enforces that `--team` requires `--managed-only`, so mixed mode is always single-user local (`schemaVersion === 1`, fixed `tenantId` and `actorId = 'local-user'`). | `signingKey` (`QWEN_MANAGED_AGENT_AUTH_SIGNING_KEY`), `workerManagement.managementToken`, and `localOps.operatorToken` live strictly in `packages/serve` process memory. Requests to Java are HMAC-SHA256 signed via `qwen-broker-auth-v1` (`X-Qwen-Tenant-Id`, `X-Qwen-Actor-Id`, `X-Qwen-Signature-Timestamp`, `X-Qwen-Signature`) and verified by `SignatureAuthFilter`. Never exposed to ACP children, models, or Web Shell clients. |
| Existing Managed↔Managed Delegation (`#23367`, `#23436`, `#23476`) | `packages/serve/src/hosted-session-delegation.ts`, `packages/serve/src/hosted-workspace-tool-turn.ts`, `packages/managed-agent-server/.../api/SessionDelegationController.java`, `.../session/SessionDelegationService.java`, `.../session/SessionDelegationRelay.java`, `.../session/DelegatedApprovalMode.java`, `.../persistence/JdbcSessionDelegationStore.java`, `.../harness/QwenHostedHarnessConnector.java`                                                                                                 | Hosted Harness calls `POST /internal/managed-session-store/v1/sessions/{sessionId}/delegations:dispatch` authenticated by the session's `writerToken`. Gated by `qwen.managed-agent.harness.cross-workspace-delegation-enabled` (`QWEN_MANAGED_AGENT_CROSS_WORKSPACE_DELEGATION_ENABLED`, default `false` in `application.yml`).                                                                                                              | Requires the caller to be a persisted `ma_session` row with an active writer lease and non-foreground profile. `SessionDelegationRelay` injects results back into the caller's Managed `ma_session`. External Workspace callers are restricted to `completion: "sent"` because they hold an external lease.                                                                                                                              |

### 1.3 Why `#23367` Cannot Be Reused Directly — and What We Reuse

An ordinary Daemon Session **must not** call
`POST /internal/managed-session-store/v1/sessions/{sessionId}/delegations:dispatch`
directly or fabricate a row in `ma_session`:

1. **Wrong caller identity & ownership model.** `SessionDelegationService`
   authenticates via a Managed session `writerToken`, locks the caller's
   `ma_session` / `ma_turn` rows (`delegations.source(tenantId, sourceSessionId)`),
   and relies on `SessionDelegationRelay` to inject completion messages into a
   Managed parent session. An ordinary Daemon Session does not live in the Java
   database, and masquerading it as a Managed Session would corrupt session
   lineage, billing/history tables, and recovery state.
2. **Independent feature toggle and lease rules.** Local `qwen serve --managed`
   leaves `qwen.managed-agent.harness.cross-workspace-delegation-enabled` at its
   default `false`. Moreover, ordinary Daemon Sessions do not hold a Managed
   External Workspace lease, so they can safely support both `first-turn` and
   `sent` delegation toward an External Workspace.

Instead, DW1 reuses **three proven building blocks** already landed on `main`:

1. **Existing signed WebShell Control-Plane APIs on Java loopback** (the exact
   same integration seam already used in-process by
   `packages/serve/src/managed-local-fork.ts`):
   - `POST /api/agent/web-shell/v1/workspaces/get` and `.../workspaces/query`
     (`WorkspaceDiscoveryController`)
   - `POST /api/agent/web-shell/v1/session-options/query`
     (`WebShellAgentController`)
   - `POST /api/agent/web-shell/v1/sessions/create` (`WebShellAgentController`)
   - `POST /api/agent/web-shell/v1/sessions/get` (`WebShellAgentController`)
   - `POST /api/agent/web-shell/v1/turns/submit` (`WebShellAgentController`)
   - `POST /api/agent/web-shell/v1/turns/cancel` (`WebShellAgentController`)
   - `POST /api/agent/web-shell/v1/events/stream` (`WebShellAgentController` SSE
     via `ManagedEventStreamService`)
   - `POST /api/agent/web-shell/v1/transcript/query` (`WebShellAgentController`)
   - `POST /api/agent/web-shell/v1/session-approval/query`
     (`WebShellAgentController`)
   - `POST /api/agent/web-shell/v1/actions/query` (`ManagedActionController`)
2. **Existing Daemon sub-session orchestration & dual-child tooling**:
   `create_sub_session`, `list_sub_sessions`, `wait_sub_sessions`,
   `SubSessionTaskRegistry`, `sub-session-results.ts`, `deliverSentCompletion`,
   concurrency caps, and depth gating across both the 0.x child
   (`packages/core` + `packages/cli`) and the new child (`packages/qwen`).
3. **Existing Managed cross-workspace safety invariants from `#23367` / `#23436`**:
   explicit Workspace-ID addressing, fail-closed authorization via
   `resolveForCreation` and `ExternalWorkspaceEligibility`, monotonic
   non-escalating approval intersection modeled on `DelegatedApprovalMode`, and
   authoritative final assistant output extraction matching
   `JdbcChildResultRelayStore.terminalResultText`.

## 2. Goals, Non-Goals & Design Invariants

### Goals

- Allow an ordinary Daemon Session in `qwen serve --managed` to delegate work to
  a same-instance Managed Workspace (including Personal Worker External
  Workspaces such as `orangepi5plus` / `orangepi6plus`) using
  `create_sub_session`, supporting both new Managed Sessions and follow-up turns
  on an existing Managed Session (`sessionId`).
- Support full lifecycle closure: `first-turn` and `sent` (+
  `notifyOnCompletion`), `list_sub_sessions`, `wait_sub_sessions` (including
  mixed local + Managed waits), idempotent retries, pending-action awareness,
  and clean cancellation/stop behavior.
- Enforce strict trust, authorization, approval non-escalation, and fail-closed
  semantics with zero silent fallback to local Daemon Workspaces.
- Keep both `qwen --acp` children (`packages/core` + `packages/cli` and
  `packages/qwen`) in lockstep.

### Non-Goals

- Do **not** register remote or Managed directories into the Mac host's local
  Daemon `WorkspaceRegistry`.
- Do **not** fabricate `ma_session` rows or pretend an ordinary Daemon Session
  is a Managed Session.
- Do **not** expose `signingKey`, `managementToken`, `operatorToken`, or Java
  loopback credentials to models, tool arguments, child environments, logs, or
  persisted task files.
- Do **not** support `isolation: "worktree"` or stacked `base` branches on
  Managed targets in Slice 1.
- Do **not** support multi-tenant `--team` mixed mode (currently disallowed by
  `managed-local-frontdoor-options.ts`, which requires `--managed-only` with
  `--team`).

## 3. Architecture Comparison & Selected Minimal Design

### 3.1 Option A (Recommended): In-Process Managed-Local Sub-Session Bridge in `packages/serve`

Add a self-contained sibling bridge in `packages/serve`
(`managed-local-sub-session.ts`) wired into `createSubSessionLauncher` whenever
`deps.managedLocalWeb` is present in `runQwenServe`. The bridge calls the
co-located Java control plane over loopback using `parseManagedLocalJavaUrl`
and `signedManagedHeaders` (the exact pattern established by
`packages/serve/src/managed-local-fork.ts`), and optionally probes Personal
Worker node liveliness via `managedLocalWeb.workerManagement` before creating a
session.

- **Boundary cleanliness:** Ordinary Daemon Sessions remain local daemon
  sessions; Managed Workspaces remain Managed Workspaces; secrets never leave
  `packages/serve` memory.
- **Zero Java/OpenAPI churn in Slice 1:** Reuses existing
  `/api/agent/web-shell/v1/*` routes and Java transactional enforcement
  (`resolveForCreation`, `ExternalWorkspaceEligibility`,
  `ExternalWorkspaceSessionPolicies`, `Idempotency-Key` replay).
- **Minimal code & ratchet-safe:** Core logic lives in dedicated new files;
  `create-sub-session.ts` (4,967 lines) and `run-qwen-serve.ts` (12,463 lines)
  each need only thin wiring (`<= 25` net lines).

### 3.2 Option B: Virtual `daemon-link` Wrapper (`POST /daemon-link/sub-sessions`)

Expose the same-instance Managed backend behind a synthetic reserved
`daemon-link` entry (for example `daemon: "managed"`), routing through
`daemon-link-client.ts` and an HTTP adapter implementing
`POST /daemon-link/sub-sessions/resolve` and `POST /daemon-link/sub-sessions`.

- **Why rejected:**
  1. **Concept & grant pollution:** `daemon-link`
     (`docs/design/2026-12-02-cross-instance-sub-sessions.md`) models remote
     paired `qwen serve` daemons with Bearer tokens, `DaemonLinkStore`,
     `daemon-link-grants.ts`, and `qwen-remote-session://` links pointing to
     external URLs. A synthetic loopback link would require fake Bearer grants,
     risk colliding with user-named links, and break Web Shell same-instance
     Managed Session navigation.
  2. **Mismatched approval & runtime model:** `daemon-link` assumes the target
     is another `packages/serve` daemon with local `ApprovalMode` and
     `workspaceGeneration` semantics; it has no concept of Managed
     `availableApprovalModes` (`WorkspaceToolProfiles`), Personal Worker node
     availability, or Managed `Action` queues.
  3. **Unnecessary double hop & complexity:** Adds an extra loopback HTTP +
     NDJSON serialize/parse layer for zero benefit, violating _Simplicity
     First_.

### 3.3 Option C: Extending Java `SessionDelegationController` as Slice 1

Introduce a new Java endpoint (or relax `SessionDelegationController` /
`ma_session_delegation` foreign keys) so ordinary Daemon Sessions register
server-side delegation rows in Java from day one.

- **Why deferred to optional Slice 3 (not Slice 1):**
  1. **Still requires the full `packages/serve` bridge:** Even with a new Java
     endpoint, `SessionDelegationRelay` cannot push completion notifications
     into an ordinary local Daemon Session (it does not exist in `ma_session`),
     so SSE monitoring, transcript extraction, `SubSessionTaskRegistry`
     tracking, and `deliverSentCompletion` must still live in `packages/serve`.
  2. **High cross-language blast radius for Slice 1:** Requires Java
     persistence/Flyway migration, OpenAPI contract version bump (keeping
     `managed-agent-public-api.openapi.json` under 1 MiB), regenerated TS types,
     and full Maven + MySQL IT verification before delivering basic
     functionality.
  3. **Exact gap is narrow and cleanly staged:** The only capabilities Java
     control-plane changes uniquely add are (a) marking a Daemon-delegated
     Managed Session as depth-1 so `QwenHostedHarnessConnector.mayDelegate()`
     returns `false` if `cross-workspace-delegation-enabled` is later turned on
     (it is `false` by default in local `--managed`), and (b) atomic server-side
     `callerApprovalMode` enforcement on `turns/submit` to close the narrow
     check-then-submit TOCTOU window on follow-ups. Both fit cleanly into an
     optional, surgical Slice 3.

### 3.4 Architecture Comparison Matrix

| Criterion                                | Option A: In-Process `managed-local` Bridge (Recommended) | Option B: Virtual `daemon-link` Wrapper         | Option C: Java `SessionDelegationController` First |
| ---------------------------------------- | --------------------------------------------------------- | ----------------------------------------------- | -------------------------------------------------- |
| No fake `ma_session` for Daemon callers  | Yes                                                       | Yes                                             | Risk of polluting `ma_session_delegation`          |
| No remote dir in Mac `WorkspaceRegistry` | Yes                                                       | Yes                                             | Yes                                                |
| Zero token/key exposure to child/model   | Yes (`packages/serve` memory only)                        | Requires synthetic Bearer secret                | Yes                                                |
| Reuses existing Java auth & eligibility  | Yes (`/api/agent/web-shell/v1/*`)                         | Indirectly via extra HTTP hop                   | Requires new Java API + OpenAPI + migration        |
| Native Managed approval & Action support | Direct (`session-options/query`, SSE)                     | Lossy translation via NDJSON                    | Direct                                             |
| Native same-instance Web Shell opening   | Clean (`managedWorkspaceId` metadata)                     | Conflicts with `qwen-remote-session://`         | Clean                                              |
| Slice 1 complexity & review risk         | Minimal (TS-only, isolated modules)                       | Medium-high (extra protocol & grant edge cases) | High (cross-language Java + TS + DB)               |

### 3.5 End-to-End Call Flow (Option A)

```text
Ordinary Daemon Session (0.x child or packages/qwen child)
  │ create_sub_session(workspace: "managed:<workspaceId>", prompt, ...)
  ▼
ACP Bridge (packages/acp-bridge/src/bridgeClient.ts)
  │ 1) resolveSubSessionWorkspace("managed:<workspaceId>")
  │    ──► create-sub-session.ts ──► managed-local-sub-session.ts
  │          ├─ verify caller workspace is trusted & single-user managedLocalWeb exists
  │          ├─ POST /api/agent/web-shell/v1/workspaces/get  (HMAC signed)
  │          ├─ POST /api/agent/web-shell/v1/session-options/query (HMAC signed)
  │          └─ if pw_*: probe workerManagement node online status
  │    ◄── SubSessionWorkspaceBinding { managedWorkspaceId, managedWorkspaceDisplayName,
  │                                     sameWorkspace: false, ... }
  │ 2) Child permission gate (default/auto-edit prompt, auto classifier, yolo, plan)
  │ 3) createSubSession(...)
  ▼
packages/serve/src/create-sub-session.ts (concurrency slot + depth gate + registry)
  │ delegates managed:* target to managed-local-sub-session.ts
  ▼
packages/serve/src/managed-local-sub-session.ts (loopback HMAC signed)
  ├─ New session: POST /api/agent/web-shell/v1/sessions/create (Idempotency-Key)
  ├─ Follow-up:   POST /api/agent/web-shell/v1/sessions/get
  │             + POST /api/agent/web-shell/v1/session-approval/query
  │             + POST /api/agent/web-shell/v1/turns/submit (Idempotency-Key)
  ├─ Live track:  POST /api/agent/web-shell/v1/events/stream (SSE)
  └─ Final text:  POST /api/agent/web-shell/v1/transcript/query (turnId assistant output)
  │
  ├─► SubSessionTaskRegistry + sub-session-results.ts (powers list_sub_sessions / wait_sub_sessions)
  └─► deliverSentCompletion (when completion === 'sent' && notifyOnCompletion !== false)
```

## 4. Protocol & Security Contract

### 4.1 Target Resolution, Explicit Addressing & Fail-Closed Rules

#### Explicit Addressing Syntax

- **Recommended primary syntax:** Reserve the explicit prefix
  `managed:<workspaceId>` in `create_sub_session`'s `workspace` parameter (for
  example `workspace: "managed:pw_0123456789abcdef"`).
  - **Why:** Keeps the tool schema minimal; has zero collision with local
    paths (POSIX starts with `/`, Windows drives use a single letter `C:\`);
    works natively with existing permission rules such as
    `create_sub_session(workspace:managed:pw_0123456789abcdef)` in
    `buildPermissionCheckContext`; and allows `createSubSessionWorkspaceIndex`
    and `resolveDestination` to intercept the prefix deterministically before
    local matching ever runs.
  - **Strict ID validation:** Strip the literal `managed:` prefix and validate
    the remainder against `SAFE_WORKSPACE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/`
    (matching `packages/serve/src/managed-local-fork.ts`), forbidding leading or
    trailing whitespace, control characters, path separators, or empty IDs.
- **Evaluated alternative (recorded for sign-off in §7):** Adding a dedicated
  top-level parameter (such as `targetKind?: 'daemon' | 'managed'` or
  `managedWorkspace?: string`). That avoids string-prefix parsing at the cost of
  expanding schemas and permission matchers across `packages/core`,
  `packages/qwen`, `packages/acp-protocol`, `packages/acp-bridge`, and
  `POST /session/:id/sub-sessions`.

#### Mutually Exclusive Parameter Guards

| Combination                                                                         | Behavior                                                                                                                                       |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `daemon` provided AND `workspace` starts with `managed:`                            | Fail closed (`400` / tool error): `managed:` targets the same-instance Managed Agent and cannot be combined with `daemon`.                     |
| `workspace` starts with `managed:` AND (`isolation: "worktree"` or `base` provided) | Fail closed: worktree isolation and stacked `base` branches are not supported for Managed Workspace delegation in Slice 1.                     |
| `workspace` starts with `managed:` AND `sessionId` provided AND `name` provided     | Fail closed: continuing an existing Managed Session keeps its existing title (aligned with `packages/serve/src/hosted-session-delegation.ts`). |

#### Optional Discovery

- **Slice 1 (no prompt bloat):** Users copy a Managed Workspace ID from Web
  Shell or supply `managed:<workspaceId>` explicitly in prompts/instructions.
- **Slice 2 (read-only discovery):**
  - Human `/send` flow (`POST /session/:id/sub-sessions`): Web Shell already
    queries `/api/agent/web-shell/v1/workspaces/query` and can surface
    `state === 'active' && canCreateSession` Managed Workspaces directly in the
    target picker, submitting `workspace: "managed:<workspaceId>"`.
  - Model discovery (optional in Slice 2): A bounded, read-only list of
    authorized `canCreateSession === true` Managed Workspaces (`workspaceId`,
    `displayName`, `kind`, and Personal Worker online hint) without leaking
    unauthorized workspaces or host secrets.

#### Fail-Closed Resolution & Personal Worker Liveliness Check

Resolution runs in order and **never falls back to local Daemon Workspaces**:

1. **Managed availability check:** If `deps.managedLocalWeb` is absent (started
   without `--managed`), immediately reject with an explicit message stating
   Managed Agent is not enabled on this instance.
2. **Caller trust & depth check:** Reject if the caller's local workspace is
   untrusted (`!isTrusted(bridge)`) or if the caller is itself a depth-1
   sub-session (`assertMayDelegate`).
3. **Java authoritative workspace lookup:** Call
   `POST /api/agent/web-shell/v1/workspaces/get` with `{ workspaceId }`.
   - `404` / `403` → fail closed as unknown/inaccessible Managed Workspace (do
     not distinguish unauthorized from missing).
   - `state !== 'active'` or `canCreateSession !== true` → fail closed
     (`Managed Workspace "<workspaceId>" is not available for new sessions`).
4. **Personal Worker live-online preflight (crucial verified detail):**
   `ExternalWorkspaceEligibility.externalEligibility` in Java checks persisted
   storage registration (`state.current()`, `ACTIVE`, profile eligibility), not
   whether a Personal Worker WebSocket connection is currently online. For
   Personal Worker workspaces (`/^pw_[a-f0-9]{16}$/`) when
   `managedLocalWeb.workerManagement` is configured, the bridge queries the
   local Worker Gateway management endpoint (using `workerManagement.publicUrl`
   and `managementToken` strictly inside `packages/serve`) to confirm the backing
   node is currently connected/online. If the node is confirmed offline, fail
   closed **before** calling `sessions/create`, avoiding orphaned Managed
   Sessions that would immediately fail with `workspace_unavailable`.
5. **Runtime outage after admission:** If the Personal Worker disconnects
   mid-turn or Java rejects execution (`409 workspace_unavailable`,
   `503 workspace_runtime_unavailable`, `503 managed_runtime_unavailable`), the
   turn terminates as `failed` and surfaces the exact refusal code to the
   caller — never retried locally.

### 4.2 Identity Mapping, Authorization & Secret Isolation

1. **Single-user mixed-mode invariant:** `managed-local-frontdoor-options.ts`
   forbids `--team` unless `--managed-only` is set. Therefore, mixed-mode
   `qwen serve --managed` always runs with a single local owner
   (`managedLocalWeb.tenantId`, `managedLocalWeb.actorId`). As defense in depth,
   the bridge refuses initialization if `managedLocalWeb.tenantId`,
   `managedLocalWeb.actorId`, or `managedLocalWeb.signingKey` is missing, or if
   a multi-user team context is ever introduced without explicit per-caller
   identity propagation.
2. **Caller trust boundary:** An untrusted local Daemon Workspace cannot
   delegate to any Managed Workspace. This mirrors local cross-workspace and
   `daemon-link` trust enforcement and blocks untrusted repositories from using
   the local user's signed actor identity to execute commands on Personal
   Workers such as `orangepi5plus`.
3. **Target authorization at both resolve and commit:**
   - Resolve checks `POST /api/agent/web-shell/v1/workspaces/get`.
   - New session creation executes Java's transactional
     `workspaces.resolveForCreation(tenantId, actorId, selection)` inside
     `AgentSessionAdmissions`, verifying `OPERATOR`/`OWNER` access, `ACTIVE`
     state, and `ExternalWorkspaceEligibility` under row lock.
   - Follow-up (`sessionId` supplied) verifies via
     `POST /api/agent/web-shell/v1/sessions/get` that the target Session exists,
     belongs to the requested `workspaceId`, and is `ACTIVE` (not archived,
     closed, or deleted), and Java re-verifies ownership/access atomically in
     `POST /api/agent/web-shell/v1/turns/submit`.
4. **Zero secret leakage:** `signingKey`, `workerManagement.managementToken`,
   and `localOps.operatorToken` stay solely inside `packages/serve` memory.
   They are never passed into ACP child `env`, tool arguments,
   `SubSessionWorkspaceBinding`, `CreateSubSessionResult`,
   `SubSessionTaskRegistry` JSON files, or error strings returned to models.

### 4.3 Approval Policy & Full Runtime Isolation

#### Caller-Side Tool Approval (Inside the Daemon Session)

A Managed target always sets `sameWorkspace: false` on
`SubSessionWorkspaceBinding`, reusing the existing cross-workspace gate in both
`packages/core/src/tools/create-sub-session.ts` and
`packages/qwen/src/acp/daemon-sub-sessions.ts`:

| Caller Daemon Mode | Caller Tool Gate (`create_sub_session`)                                                              | Confirmation Prompt Content                                                                                                                                                       |
| ------------------ | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `default`          | Requires one-time human confirmation (`hideAlwaysAllow: true`)                                       | Displays `Managed Workspace: <displayName> (<workspaceId>)`, optional `Session: <sessionId>`, effective target approval mode, and full `prompt`. Never renders a fake local path. |
| `auto-edit`        | Requires one-time human confirmation (`hideAlwaysAllow: true`)                                       | Same as above.                                                                                                                                                                    |
| `auto`             | Routed through L5 auto-classifier unless a matching `permissions.ask` rule forces human confirmation | Same as above when prompted.                                                                                                                                                      |
| `yolo`             | Auto-approved unless a matching `permissions.ask` or `permissions.deny` rule applies                 | Same as above if forced to ask.                                                                                                                                                   |
| `plan`             | Always requires one-time human confirmation (`requiresUserInteraction() === true`)                   | Explicitly warns that the prompt will dispatch to a Managed Workspace and that target execution will not escalate past `default`.                                                 |

#### Target-Side Approval Intersection & Complete Isolation

The target Managed Session **strictly executes inside the target Managed
Workspace's own environment**: its own Runtime (Personal Worker or Hosted
Runtime), its own tool profile (`external-shell/1`, `external-files/1`,
`hosted-workspace-shell/1`, etc.), its own working directory, its own project
instructions (`QWEN.md`, Managed Skills, Managed Extensions), and its own
approval policy / Action queue (`ManagedActionController`). No local Mac
directory, local MCP server, local `.qwen/settings.json`, or local permission
rule is copied or applied to the target.

To prevent privilege escalation while respecting the target Workspace's own
policy, the bridge queries
`POST /api/agent/web-shell/v1/session-options/query` (`{ agentId, workspaceId }`)
to obtain `targetDefault` (`approvalMode`) and `targetAllowed`
(`availableApprovalModes`), then applies the monotonic lattice from
`DelegatedApprovalMode.java`:

`default (0) < auto-edit (1) < auto (2) < yolo (3)` (with caller `plan` mapped
to `default (0)`).

- **New Managed Session effective approval mode:**
  1. Compute `capRank = min(rank(callerEffectiveMode), rank(targetDefault))`.
  2. Choose the highest mode in `targetAllowed` whose rank is `<= capRank`.
  3. If no mode in `targetAllowed` satisfies `rank <= capRank` (for example, an
     AgentDefinition pinned strictly above the caller's mode), **fail closed**
     with an explicit approval-incompatibility error.
  4. Never pass `planMode: true` for External Workspaces (verified in
     `ExternalWorkspaceSessionPolicies.java:94`, which rejects
     `requestedPlanMode: true` on external profiles with
     `409 workspace_unavailable`). Mapping caller `plan` to `default` guarantees
     that any mutating tool or shell command on the target Managed Workspace
     pauses for target-side approval.
- **Concrete matrix examples:**
  - Caller `default` + Target default `yolo` (allows `default, auto-edit, yolo`)
    → `default` (no privilege escalation).
  - Caller `yolo` + Target default `default` (allows `default, auto-edit, yolo`)
    → `default` (strictly respects the target Workspace's own configured
    approval policy).
  - Caller `yolo` + Target default `auto-edit` (allows `default, auto-edit`) →
    `auto-edit`.
  - Caller `auto` + Target default `auto-edit` (allows `default, auto-edit`) →
    `auto-edit`.
  - Caller `plan` + Target default `auto-edit` (allows `default, auto-edit`) →
    `default`.
- **Follow-up on existing Managed Session (`sessionId` provided):**
  - Query `POST /api/agent/web-shell/v1/session-approval/query` for the existing
    Session's `approvalMode` (`existingMode`).
  - If `rank(existingMode) > rank(callerEffectiveMode)`, **fail closed**
    (aligned with `#23436` Slice 2: a lower-privilege caller must never inject a
    prompt into a higher-privilege existing Session).
  - Otherwise submit the turn without mutating the target Session's approval
    mode (`POST /api/agent/web-shell/v1/turns/submit`).
- **Pending target approvals:** If the target Managed Session enters an approval
  or user-question Action (`actions/query` / SSE Action event), the Daemon
  bridge marks the task `waitingForInput: true`, pauses the idle/no-progress
  budget timer (matching local `permission_request` handling in
  `create-sub-session.ts`), and lets the user resolve the Action natively in Web
  Shell on that Managed Session.

### 4.4 Lifecycle Closure

#### 1. Idempotency Keys (Retry Safety)

Every state-mutating Java control-plane call carries a deterministic
`Idempotency-Key` (validated against `SAFE_IDEMPOTENCY_KEY_RE`, `<= 128` ASCII
printable chars):

- **Create session:** `dw1:c:<sha256_hex_32(daemonWorkspaceHash + '\0' + callerSessionId + '\0' + callKey)>`
- **Submit follow-up turn:** `dw1:t:<sha256_hex_32(daemonWorkspaceHash + '\0' + callerSessionId + '\0' + callKey)>`
- **Cancel turn:** `dw1:x:<sha256_hex_32(managedSessionId + '\0' + managedTurnId)>`

Here `callKey` is the ACP `toolUseId` (for tool calls) or a request-scoped key
(or caller-supplied `idempotencyKey` on `POST /session/:id/sub-sessions`). If a
loopback timeout or transient network error triggers a retry with the same key,
Java's `AgentSessionAdmissions` replays the original `sessionId` and `turnId`
(`replayed: true`) instead of creating a duplicate session or turn; mismatched
payloads return `409 idempotency_conflict`, which fails closed.

#### 2. Creation, SSE Tracking, Result Extraction & Completion Modes

1. **Admission & immediate registration:**
   - New session: `POST /api/agent/web-shell/v1/sessions/create` with
     `{ idempotencyKey, agentId: managedLocalWeb.agentId, title, input: [{ type: 'input_text', text: prompt }], workspace: { workspaceId }, approvalMode, ...(modelId ? { modelId } : {}), ...(reasoningEffort ? { reasoningEffort } : {}) }`.
   - Follow-up: `POST /api/agent/web-shell/v1/turns/submit` with
     `{ idempotencyKey, sessionId, input: [{ type: 'input_text', text: prompt }] }`.
   - On `202` (`WebShellAdmission` with `sessionId` and `turnId`), immediately
     record the task in `SubSessionTaskRegistry` (persisting
     `managedWorkspaceId` and `managedTurnId`) and emit `outgoingChanged`.
2. **SSE tracking with terminal reconciliation:**
   - Open `POST /api/agent/web-shell/v1/events/stream` (`{ sessionId, afterSequence: 0 }`)
     and filter `WebShellEvent` frames for `event.turnId === managedTurnId`:
     - Output/progress deltas (`item.output_text.delta`, tool events) reset the
       idle budget (`SENT_MODE_DRAIN_TIMEOUT_MS = 30 min`).
     - Pending Action events (verified via `POST /api/agent/web-shell/v1/actions/query`
       on stream connect/reconnect) toggle `waitingForInput: true/false` and
       pause/resume the idle timer.
     - Terminal events (`turn.completed`, `turn.failed`, `turn.cancelled`) close
       the stream and trigger authoritative result extraction.
   - **Reconnect & reconcile:** If the SSE stream drops before a terminal event,
     reconnect from the last seen `sequence` with bounded backoff; if
     `WebShellResyncRequired` arrives or reconnect budget is exhausted, reconcile
     via `POST /api/agent/web-shell/v1/sessions/get` and
     `POST /api/agent/web-shell/v1/transcript/query` so a missed terminal event
     never strands the caller.
3. **Authoritative result extraction:**
   - Query `POST /api/agent/web-shell/v1/transcript/query` for `sessionId` and
     collect the final `assistant` item's `output_text` parts belonging to
     `managedTurnId` (matching `JdbcChildResultRelayStore.terminalResultText`
     semantics). Fall back to streamed `item.output_text.delta` accumulation
     only if transcript read fails transiently.
   - Truncate with existing daemon budgets: `MAX_RESULT_CHARS = 32_000` for
     `first-turn` return values and `MAX_QUERY_RESULT_CHARS = 8_000` for
     `wait_sub_sessions` result storage (`sub-session-results.ts`).
   - Status mapping:
     - `turn.completed` → task `status: 'completed'`, `stopReason: 'end_turn'`
     - `turn.cancelled` → task `status: 'cancelled'`, `stopReason: 'cancelled'`
     - `turn.failed` → task `status: 'failed'`, `stopReason: 'error'` (preserving
       the Java error code such as `workspace_unavailable` in the summary)
4. **`first-turn` vs `sent` + `notifyOnCompletion`:**
   - `first-turn` (default): awaits terminal turn completion up to
     `FIRST_TURN_TIMEOUT_MS` (5 min). On timeout, returns
     `{ sessionId, workspaceCwd, managedWorkspaceId, managedWorkspaceDisplayName, managedTurnId, result: partialText, stopReason: 'timeout' }`
     while leaving the Managed Turn running and continuing background tracking
     until settled.
   - `sent`: returns immediately after Java `202` admission with
     `stopReason: 'sent'`. When the background SSE drain reaches a terminal
     state, it persists the result, updates `SubSessionTaskRegistry`, and — when
     `notifyOnCompletion !== false` — calls the existing `deliverSentCompletion`
     pipeline (including its durable pending-notification retry queue) to wake
     and notify the calling Daemon Session.

#### 3. `list_sub_sessions` and `wait_sub_sessions` Integration

- Extend `SubSessionTaskTarget` and `OutgoingSubSessionTask` in
  `packages/acp-protocol/src/child/families/sub-sessions.ts` and
  `packages/serve/src/sub-session-task-registry.ts` with optional fields:
  `managedWorkspaceId?: string`, `managedWorkspaceDisplayName?: string`, and
  `managedTurnId?: string`.
- Because Managed tasks live in the exact same `SubSessionTaskRegistry` and
  `sub-session-results.ts` store and fire the same `outgoingChanged` signal,
  `launcher.queryOutgoing` (`list_sub_sessions` and `wait_sub_sessions`) works
  uniformly across:
  - Pure Managed tasks,
  - Pure local/linked Daemon tasks, and
  - Mixed fan-out batches (`wait_sub_sessions(taskIds: [localId, managedId], mode: 'all' | 'any')`).
- Backward compatibility on `GET /session/:id/tasks?includeSubSessions=true`
  (`packages/serve/src/routes/session.ts`): mirroring the existing
  `includeRemoteSubSessions=true` guard (`routes/session.ts:5641`), filter out
  rows where `task.managedWorkspaceId !== undefined` unless the client passes
  `includeManagedSubSessions=true`. Legacy Web Shell clients therefore never
  accidentally try to open a Managed Session ID via local daemon routes.

#### 4. Cancellation and Stop Semantics

- **Caller tool-wait abort (`abortSignal`):** Aborts the caller's wait for
  `first-turn` without killing the running Managed Turn (matching existing
  `create_sub_session` tool semantics). The user can inspect or stop the Managed
  Session directly in Web Shell.
- **Explicit turn cancel:** `managed-local-sub-session.ts` exposes
  `cancelTask(taskId)` calling `POST /api/agent/web-shell/v1/turns/cancel` with
  idempotency key `dw1:x:...` (never closing or deleting the target Managed
  Session, matching `2026-12-29-managed-cross-workspace-delegation.md`).
  Exposed to Web Shell UI controls in Slice 2.
- **Daemon graceful shutdown (`launcher.stop()`):** Aborts local SSE listeners
  and flushes registry state without cancelling active Managed Turns on the
  control plane; the Java control plane and Personal Worker remain durable
  independently.

#### 5. Session Links and Web Shell Navigation Safety

- Existing `packages/core/src/tools/create-sub-session.ts` and
  `packages/qwen/src/acp/daemon-sub-sessions.ts` format local results with
  `qwen-session://<sessionId>?workspace=...`, which
  `packages/web-shell/client/App.tsx` handles by calling local daemon session
  endpoints (which would 404 for a Managed Session).
- **Slice 1:** When `result.managedWorkspaceId` is present, both children omit
  `qwen-session://` and render plain structured identifiers
  (`Managed Session <sessionId> in Managed Workspace <displayName> (<managedWorkspaceId>)`).
- **Slice 2:** Introduce `qwen-managed-session://<sessionId>?workspaceId=<managedWorkspaceId>`
  in `packages/web-shell/client/components/messages/session-link.ts` and wire it
  to `App.tsx`'s existing `handleOpenManagedSessionFromOverview` handler.

### 4.5 Degradation Semantics & Dual-Child Parity

| Condition                                                                                                          | Exact Degradation Behavior                                                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Started without `--managed` (`deps.managedLocalWeb === undefined`)                                                 | Local `create_sub_session`, `list_sub_sessions`, `wait_sub_sessions`, and `daemon-link` behave identically to today with zero overhead. Any `workspace: "managed:..."` call fails closed with a clear message and never falls back to local workspace lookup. |
| Java control plane unreachable / timed out / 5xx                                                                   | Fails closed with `managed_service_unavailable` or `managed_service_timeout` for that call only; never impacts local workspaces or falls back locally.                                                                                                        |
| Older Managed server missing required endpoints (`404`/`405`/`501` on `workspaces/get` or `session-options/query`) | Fails closed with an explicit version-mismatch refusal; never skips approval-option validation or guesses approval modes.                                                                                                                                     |
| Personal Worker offline (`pw_*`)                                                                                   | Preflight fails closed before session creation; mid-turn disconnects map cleanly to `status: 'failed'` with Java's `workspace_unavailable` code.                                                                                                              |
| Both `qwen --acp` children (`packages/core`+`packages/cli` and `packages/qwen`)                                    | Both share `@qwen-code/acp-protocol/child/families/sub-sessions.js` and are updated in Slice 1 in the same PR so confirmation prompts, mutual-exclusion checks, and non-`qwen-session://` display formatting are identical on both children.                  |

## 5. Incremental Slice Breakdown & Governance Constraints

### 5.1 Repository Triage & File-Size Ratchet Constraints

Per `AGENTS.md` and `scripts/ts-file-size-ratchet.mjs`:

1. **Core Infrastructure Triage (Tier 2):** Touching `packages/core/src/tools/`
   and cross-package contracts (`packages/acp-protocol`, `packages/acp-bridge`,
   `packages/serve`, `packages/qwen`) triggers maintainer review with a 100%
   confidence bar (non-`refactor` `feat` PRs are not hard-blocked at 500
   lines, with an advisory at 1,000+ production logic lines). Keeping each slice
   small, additive, and cleanly scoped ensures fast, high-confidence review.
2. **TS File-Size Ratchet (`scripts/ts-file-size-ratchet.mjs`):**
   - `packages/serve/src/create-sub-session.ts` is currently **4,967 lines**
     (33 lines below the 5,000-line hard ceiling).
   - `packages/serve/src/run-qwen-serve.ts` is currently **12,463 lines**
     (above the 5,000-line hard ceiling; `HARD_MAX_NET_GROWTH = 30`).
   - `packages/serve/src/routes/session.ts` is currently **11,255 lines**
     (above the 5,000-line hard ceiling; `HARD_MAX_NET_GROWTH = 30`).
   - Therefore, all Managed delegation logic **must** live in a dedicated new
     sibling module (`managed-local-sub-session.ts`), keeping net additions in
     every oversized existing file strictly `<= 25` lines.
3. **Test file size limits:** Place new test suites in new sibling files under
   1,000 lines each (`create-sub-session.managed.test.ts`,
   `managed-local-sub-session.test.ts`,
   `managed-local-sub-session-client.test.ts`).

### 5.2 Three Independent PR Slices

| Slice                      | Scope                                                                                                                                                                                                                                                                                                 | Touches Java Control Plane?                                                          | Estimated Production Logic Size                                                      | Main Deliverables & Review Boundary                                                                                                                                                     |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Slice 1 (P0)**           | End-to-end Daemon → Managed delegation core (`create_sub_session`, `list_sub_sessions`, `wait_sub_sessions`, both ACP children, Personal Worker online preflight, approval intersection, idempotency, SSE drain, `notifyOnCompletion`)                                                                | **No** (0 Java / 0 OpenAPI / 0 Flyway changes)                                       | ~450–650 TS lines across new modules + `<= 25` net lines in each existing large file | Unblocks real `qwen serve --managed` delegation to `orangepi5plus` / `orangepi6plus` and Managed Local Workspaces immediately.                                                          |
| **Slice 2 (P1)**           | Web Shell UX integration (`qwen-managed-session://` click-to-open, `includeManagedSubSessions=true` task panel + stop action, `/send` Managed Workspace picker), post-restart reconciliation for persisted running Managed tasks, and optional read-only Managed Workspace discovery                  | **No** (0 Java / 0 OpenAPI changes)                                                  | ~350–550 TS/TSX lines                                                                | Follows `packages/web-shell/AGENTS.md` with Before/After real runtime screenshots; improves discoverability and restart durability.                                                     |
| **Slice 3 (P2, Optional)** | Java control-plane hardening: optional signed `delegationOrigin` metadata on `sessions/create` and `turns/submit` to mark Daemon-delegated Managed Sessions as depth-1 (`QwenHostedHarnessConnector.mayDelegate() === false`) and enforce `callerApprovalMode` atomically on follow-up `turns/submit` | **Yes** (`packages/managed-agent-server` + OpenAPI `< 1 MiB` + regenerated TS types) | ~200–350 Java lines + ~80 TS lines                                                   | Only required when co-existing with `cross-workspace-delegation-enabled=true` to block `Daemon → Managed → Managed` chaining and eliminate the narrow follow-up approval TOCTOU window. |

## 6. Slice 1 Detailed Implementation Specification

### 6.1 Exact File Inventory

| File                                                                                                                                                                                                                                                         | Action                       | Ratchet / Scope Notes                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/acp-protocol/src/child/sub-session-limits.ts`                                                                                                                                                                                                      | Modify (~16 lines)           | Export `MANAGED_SUB_SESSION_WORKSPACE_PREFIX` (`'managed:'`) and `parseManagedSubSessionWorkspace` as the single cross-package selector parser.                                                                                                                                                                                                                   |
| `packages/acp-protocol/src/child/families/sub-sessions.ts` & `packages/core/src/config/sub-session-spawner.ts`                                                                                                                                               | Modify (~18 / ~12 lines)     | Add optional `managedWorkspaceId`, `managedWorkspaceDisplayName`, `managedApprovalMode` (binding), and `managedTurnId` (result & outgoing task) with full `protocol-core-parity` alignment.                                                                                                                                                                       |
| `packages/sdk-typescript/src/daemon/types.ts`                                                                                                                                                                                                                | Modify (+3 lines)            | Add optional `managedWorkspaceId`, `managedWorkspaceDisplayName`, and `managedTurnId` to `DaemonSubSessionSendResult`.                                                                                                                                                                                                                                            |
| `packages/acp-bridge/src/sub-session-launch-params.ts` & `packages/acp-bridge/src/bridgeClient.ts`                                                                                                                                                           | Modify (+18 / +14 lines)     | Validate `managed:<workspaceId>` and reject `managed:` combined with `daemon`; forward the optional Managed fields on `resolveSubSessionWorkspace` and `createSubSession`.                                                                                                                                                                                        |
| `packages/core/src/tools/create-sub-session.ts`                                                                                                                                                                                                              | Modify (~32 net lines)       | 0.x child: format confirmation prompt for `managedWorkspaceId` and `managedApprovalMode`, forbid invalid `managed:` IDs and `managed:` + `daemon`, omit local `qwen-session://` link on Managed results.                                                                                                                                                          |
| `packages/qwen/src/acp/daemon-sub-sessions.ts`                                                                                                                                                                                                               | Modify (~42 net lines)       | New child parity matching `packages/core/src/tools/create-sub-session.ts` in validation, permission checker wording, RPC parsing, and result display.                                                                                                                                                                                                             |
| `packages/serve/src/managed-local-sub-session.ts`                                                                                                                                                                                                            | **Create (`<= 650` lines)**  | Unified loopback HMAC HTTP + SSE client and delegation coordinator (`createManagedLocalSubSessionClient`, `createManagedLocalSubSessionCoordinatorFromWebOptions`, `createManagedSubSessionDelegate`): `dw1:{c,t,x}:*` idempotency keys, `pw_*` online/draining preflight, secret redaction, approval lattice, follow-up guard, SSE resync/waiting, `cancelTask`. |
| `packages/serve/src/sub-session-task-registry.ts` & `sub-session-completion-notification.ts`                                                                                                                                                                 | Modify                       | Persist and parse optional `managedWorkspaceId`, `managedWorkspaceDisplayName`, and `managedTurnId` via `pickManagedTaskFields`; extend `buildSentCompletionPair` / `buildSentCompletionNotification` with optional `ManagedCompletionMeta` to avoid duplicating notification builders.                                                                           |
| `packages/serve/src/create-sub-session.ts`                                                                                                                                                                                                                   | Modify (**`+8` net lines**)  | Add optional `managedLocal?: ManagedLocalSubSessionBridge` to `CreateSubSessionLauncherOptions`; export `OutgoingReport`; intercept `managed:` targets in `resolveDestination`, `launchAs`, and `launchForPerson` (fail closed if `managedLocal` is absent).                                                                                                      |
| `packages/serve/src/run-qwen-serve.ts`                                                                                                                                                                                                                       | Modify (**`+9` net lines**)  | Dynamic-import and construct shared `managedLocalSubSessions` when `deps.managedLocalWeb` is defined (single-user only; disabled in `--managed-only`/`--team`) and pass it to all 3 `createSubSessionLauncher` sites.                                                                                                                                             |
| `packages/serve/src/routes/session.ts`                                                                                                                                                                                                                       | Modify (**`+20` net lines**) | Gate Managed task rows in `GET /session/:id/tasks?includeSubSessions=true` behind opt-in `includeManagedSubSessions=true`; include `managedWorkspaceId`, `managedWorkspaceDisplayName`, and `managedTurnId` in `POST /session/:id/sub-sessions` `202` JSON.                                                                                                       |
| `packages/serve/src/managed-local-sub-session-client.test.ts`, `managed-local-sub-session.test.ts`, `create-sub-session.managed.test.ts`                                                                                                                     | **Create**                   | Focused unit and launcher integration suites covering signing, retry idempotency, `pw_*` preflight, secret redaction, SSE resync, approval lattice, follow-up guard, timeout, cancellation, mixed wait, `--managed`-off degradation, and untrusted callers.                                                                                                       |
| `packages/acp-bridge/src/bridgeClient.managed-sub-session.test.ts`, `packages/core/src/tools/create-sub-session.managed.test.ts`, `packages/qwen/src/acp/daemon-sub-sessions.managed.test.ts`, `packages/serve/src/server.session-metadata-topology.test.ts` | **Create / Modify**          | Bridge forwarding & validation, 0.x child & `packages/qwen` child parity, and `routes/session.ts` `includeManagedSubSessions` / `202` response tests.                                                                                                                                                                                                             |

### 6.2 Core Interfaces & Signatures (Slice 1)

```ts
// packages/acp-protocol/src/child/sub-session-limits.ts

export const MANAGED_SUB_SESSION_WORKSPACE_PREFIX = 'managed:';

export function parseManagedSubSessionWorkspace(
  workspace: string,
): string | null | undefined;

// packages/serve/src/managed-local-sub-session.ts

export function resolveManagedDelegatedApprovalMode(
  caller?: string,
  target?: string,
  available?: readonly string[],
):
  | { ok: true; approvalMode: 'default' | 'auto-edit' | 'auto' | 'yolo' }
  | { ok: false; reason: string };

export function isManagedFollowUpApprovalAllowed(
  caller?: string,
  existing?: string,
): boolean;

export type ManagedLocalSubSessionBridge =
  | ManagedLocalSubSessionClient
  | { readonly available: false; readonly reason: string };

export function createManagedLocalSubSessionClient(
  opts: ManagedLocalSubSessionClientOptions,
): ManagedLocalSubSessionClient;

export function createManagedLocalSubSessionCoordinatorFromWebOptions(
  web?: ManagedLocalWebOptions,
): ManagedLocalSubSessionBridge | undefined;

export function createManagedSubSessionDelegate<B = unknown, C = unknown>(
  host: ManagedSubSessionDelegateHost<B, C>,
): {
  resolve(
    callerId: string,
    ws: string,
    daemon?: string,
  ): Promise<SubSessionWorkspaceBinding>;
  run(
    info: CreateSubSessionInfo,
    byPerson: boolean,
    report: Omit<OutgoingReport, 'signal' | 'registerSource' | 'dispatched'>,
  ): Promise<CreateSubSessionResult>;
};
```

### 6.3 Verification & Real-Environment Acceptance Plan (Slice 1)

#### Automated Static & Unit Checks

1. `npm run build && npm run typecheck`
2. `node scripts/ts-file-size-ratchet.mjs` (verify green on all touched files,
   with net growth `<= 25` lines in `create-sub-session.ts`,
   `run-qwen-serve.ts`, and `routes/session.ts`)
3. Focused Vitest suites in `packages/serve`, `packages/core`, `packages/qwen`,
   and `packages/acp-bridge`:
   - `managed-local-sub-session-client.test.ts`
   - `managed-local-sub-session.test.ts`
   - `create-sub-session.managed.test.ts`
   - `packages/acp-bridge/src/bridgeClient.managed-sub-session.test.ts`
   - `packages/core/src/tools/create-sub-session.managed.test.ts`
   - `packages/qwen/src/acp/daemon-sub-sessions.managed.test.ts`

#### Real-Environment Acceptance (Isolated `qwen serve --managed` Instance)

Run an isolated `qwen serve --managed` instance (dedicated ports & data
directory, never touching any resident host instance) with both an ordinary
local Daemon Workspace and at least one Managed Workspace (a Managed Local
Workspace and, where available, a Personal Worker External Workspace):

**Positive Cases**

1. **`first-turn` new session:** From a trusted local Daemon Session, call
   `create_sub_session(workspace: "managed:<workspaceId>", prompt: "...")`.
   Verify a real Managed Session is created in the target Workspace, executes
   using the target's own directory/runtime/tools, and returns the final
   assistant text with `managedWorkspaceId` and `managedTurnId` (no local
   `qwen-session://` link).
2. **`sent` + `notifyOnCompletion` + `list_sub_sessions` / `wait_sub_sessions`:**
   Launch one local Daemon sub-session and one Managed sub-session in `sent`
   mode; verify both appear in `list_sub_sessions`, `wait_sub_sessions(mode: "all")`
   resolves with both results, and the calling Daemon Session receives the
   completion notification when the Managed Turn finishes.
3. **Follow-up (`sessionId`):** Call `create_sub_session` again with the
   returned `sessionId` and same `workspace: "managed:<workspaceId>"`; verify
   Java runs Turn 2 on the existing Managed Session without creating a second
   session.
4. **Idempotent retry:** Replay an identical admission after simulating a
   loopback response drop; verify Java replays (`replayed: true`) and only one
   Managed Session / Turn is created.
5. **Approval waiting state:** Trigger a tool call on the target Managed
   Workspace that pauses on a Managed Action (`default` mode); verify the Daemon
   task reports `waitingForInput: true`, does not prematurely expire the idle
   timer, and completes cleanly once the Action is approved.
6. **Dual-child parity:** Repeat cases 1 and 2 under both the 0.x child and the
   `packages/qwen` child.

**Negative & Security Cases**

1. **No fallback on unknown Managed ID:** `workspace: "managed:does-not-exist"`
   fails closed with a Managed refusal — never matches any local Daemon
   Workspace, even if a local directory shares that name.
2. **Untrusted caller blocked:** From an untrusted local Daemon Workspace,
   `workspace: "managed:<validId>"` is refused before contacting Java for
   creation.
3. **Offline Personal Worker preflight:** Stop or disconnect the Personal Worker
   for `pw_<id>`; verify resolution/launch fails closed before creating a
   zombie Managed Session.
4. **Approval non-escalation:**
   - Caller `default` targeting a Managed Workspace whose default is `yolo`
     creates the Managed Session in `default`, not `yolo`.
   - Caller `yolo` targeting a Managed Workspace whose default is `default`
     creates the Managed Session in `default` (strictly respecting target
     policy).
   - Caller `default` attempting a follow-up (`sessionId`) onto an existing
     `yolo` Managed Session fails closed.
5. **Invalid parameter combinations:** `managed:<id>` with `daemon`, with
   `isolation: "worktree"`, with `sessionId` + `name`, or with malformed IDs
   (`managed:../etc`, `managed: `, `managed:`) all fail closed.
6. **Degradation without `--managed`:** On plain `qwen serve` (no `--managed`),
   local `create_sub_session` continues unchanged, while
   `workspace: "managed:<id>"` fails closed with an explicit message.
7. **Zero secret leakage:** Inspect child process `env`, tool outputs, error
   messages, and persisted `SubSessionTaskRegistry` JSON files to assert none
   contain `signingKey`, `managementToken`, or `operatorToken`.
8. **Legacy task API safety:** `GET /session/:id/tasks?includeSubSessions=true`
   without `includeManagedSubSessions=true` excludes Managed rows; with
   `includeManagedSubSessions=true` it includes them with `managedWorkspaceId`.

## 7. Ratified Decisions (Slice 1)

Both key protocol/policy decisions are ratified and implemented in Slice 1:

- **Target addressing syntax:** Reserved prefix `workspace: "managed:<workspaceId>"`
  (zero new top-level tool schema fields, native `permissions.ask/deny`
  compatibility, zero collision with local paths).
- **Monotonic non-escalating approval policy:** `min(callerMode, targetDefault)`
  bounded by `availableApprovalModes` (never escalates above caller mode or
  target Workspace default; fails closed if no safe mode exists or if a
  follow-up targets a Managed Session whose approval mode exceeds caller mode).
