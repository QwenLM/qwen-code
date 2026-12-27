# Session ownership in the shared Managed Harness pool

[English](2026-12-26-managed-harness-session-ownership.md) | [简体中文](2026-12-26-managed-harness-session-ownership.zh-CN.md)

**S3 · 2026-12-27 · Partial implementation.** The broader acceptance criteria below remain targets, not results.

## Implemented slice: resident attachment

[Hosted Session open](../../packages/serve/src/hosted-harness-session/session-open.ts) uses the route ID to locate a resident, not as proof of its identity. Before reuse or eviction for a newer placement, compare the header’s `sessionId` with the route ID and its `tenantId` and `workspaceId` with both the parsed Store descriptor and the descriptor saved at initialization. Apply the same check to passive and driven loads, MCP management, cancellation, cleanup and lifecycle attachment. Preserve branch-specific `409` errors, Store address checks and the stricter lifecycle descriptor comparison. A compatible passive reattachment returns the existing client ID without replacing the writer.

This checks local consistency only. The session ID and initialization-scope comparisons are defensive: normal creation builds these values from the same request, so a mismatch means local resident state no longer agrees with the journal header or the descriptor saved at initialization; it does not establish a live failure class. `workspaceId` is a Store namespace, not evidence of registration. No new Store read, connector cache check, cold recovery check, authorization, lease, protocol, schema or deployment change. Historical records and mixed versions remain open.

## Decision and scope

A Session can outlive its writer. Keep its tenant and applicable Workspace fixed across attachment, recovery and writer replacement. Decide separately whether the current writer may commit. Neither decision grants a user permission to act.

Following the [S0 multi-tenant security baseline](2026-12-26-managed-multi-tenant-security.md), keep the shared pull-based Harness pool. Registration reserves no Harness worker. No dedicated tenant Harness pools, per-Session Harness processes, Harness capacity sampling or additional resident Harness resources. This contract neither provides Runtime isolation nor replaces [Runtime Broker](../../packages/managed-agent-server/docs/runtime-broker.md) binding checks. Slice labels S0–S5 belong to this security proposal series, separate from the [2026-12-19 status slices](2026-12-19-managed-multi-tenant-status.md).

## Current contracts at `a44af87b62482`

- The [schema baseline](../../packages/managed-agent-server/persistence/src/main/resources/db/managed-schema/V1__managed_schema.sql) keys `ma_session` by `(tenant_id, session_id)` and records `workspace_id`, `workspace_generation` and `workspace_storage_id` for bound Sessions. `ma_session_head` has tenant, Workspace and Session fields plus `writer_id`, `writer_generation` and `writer_lease_until`. These are distinct records, not proof of a comparison on every path.
- [HarnessPoolConnector](../../packages/managed-agent-server/adapters/src/main/java/com/alibaba/qwen/code/managedagent/harness/HarnessPoolConnector.java) uses the placement Workspace or, when absent, the configured Store Workspace for credential issuance. A Store namespace alone does not establish a registered Workspace binding.
- The [deployment guide](../../packages/managed-agent-server/README.md) distinguishes strict create (existing authority: `409`) from load (missing authority: `404`, never initializes). A new binding can load after conflict or an uncertain create; a known binding only loads. Cold load reconstructs state from the scoped Store. The [cross-instance design](2026-11-26-managed-control-plane-attachments.md) describes passive load of a compatible resident Session without admitting a Turn.
- The Java connector caches an attachment per `(tenantId, sessionId, placementEpoch)`; the resident Harness keys its in-memory Session by `sessionId`. On an ordinary resident load, the server compares the resident session header's tenant and Workspace with the caller's Store descriptor (`409 hosted_session_already_attached`) and compares the Store base URL (`409 hosted_session_store_mismatch`); other resident branches may return different codes. These checks compare caller-supplied descriptors with the resident header; they do not by themselves prove persisted Session ownership. The deployment guide's attach summary still describes only the writer-generation check; the resident comparisons above are current code behavior. The server also checks a supplied `writerId` against the process boot ID, and the [Hosted contract](../../packages/serve/src/hosted-harness-contract.ts) separately checks `X-Qwen-Harness-Boot-Id` (`409 hosted_harness_generation_mismatch` on a changed boot). These generation checks do not prove Session ownership or a current journal lease. The guide describes `managed_session_store_conflict` as a target, not a shipped guarantee.

## Proposed responsibilities

S2 supplies the authenticated scope required for the operation. The control plane resolves the tenant, requires an actor and current Workspace grant where applicable, and authenticates internal services separately. A tenant header selects scope; service identity does not confer user rights. S2 request context alone does not settle operation-specific authorization.

1. **Create.** The control plane records the authorized tenant, Session and applicable Workspace binding before dispatch. Initialize the private Store under the corresponding scope. Distinguish explicitly unbound Sessions from incomplete bindings. Never infer a registered Workspace from a directory or Store default. A retry that loads must follow the same checks as any other load.
2. **Attach.** The connector conveys the authorized scope and current placement. Before returning a reference, compare that scope with durable ownership and, for resident reuse, with the ownership established on the Harness at initialization. Apply the same decision on a cache hit, a second replica and passive load. A cache locates a reference; it cannot authorize it. Passive attachment does not transfer the writer.
3. **Recover.** Reconstruct the expected scope from the persisted Session, not local state. Match the scoped Store authority before restoring committed history. Check current placement and boot, and require a valid writer generation and lease before continuing writes. If a new writer is needed, use replacement below. Missing authority is not permission to create. Preserve existing recovery eligibility and Turn admission rules.
4. **Replace the writer.** Under the existing takeover rules, the Store conditionally advances the writer generation against the expected prior state and grants the new lease. Placement and boot may change independently. Keep ownership, pinned Workspace identity and committed history intact. The Store checks the current writer, generation and lease at commit; an earlier attach cannot authorize a late write. A Workspace generation identifies a binding, not a writer.

If required ownership evidence is missing or inconsistent, or the operation relies on a stale generation, refuse that operation without returning Session data, changing Session state or dispatching work. Do not retry under a different scope. A separately authorized takeover is not a retry by the old writer.

## Acceptance criteria for a later implementation

Use two synthetic tenants, two Workspaces in one tenant, an explicitly unbound Session and two connectors sharing a pool and Store. Compare durable ownership, writer state, journal revision and dispatch counts before and after each operation, not just response codes.

- **Create:** bound and unbound Sessions retain the intended scope. A create retry resolves to the original authority without a second initialization. Loading missing state creates nothing.
- **Attach:** authorized warm and passive attachments reach the same Session. Passive load admits no Turn and does not change the writer. Tenant or applicable Workspace disagreement is refused on both warm and cold paths.
- **Recover:** a supported cold recovery restores prior committed context and completes the next authorized Turn once. Incomplete binding evidence does not become an unbound Session.
- **Replace:** the new writer can commit under the same ownership. A stale writer cannot advance the journal. For every refusal above, verify no Session data is returned, no Session state changes and no new dispatch occurs, measured from immediately before that request.

## Open decisions before implementation

- Complete S2's operation classification. For each attachment path, identify the authenticated source of expected scope and the independent evidence available to the connector, resident Harness and Store.
- Agree how to represent an explicitly unbound Session versus a Store namespace, and how to reconcile older records and mixed versions. Until evidence is defined, do not claim compatibility or enable stricter admission for those paths; plan to drain affected Sessions before switching.
