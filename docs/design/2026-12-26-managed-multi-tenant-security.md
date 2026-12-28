# Managed Agent: multi-tenant security baseline

[English](2026-12-26-managed-multi-tenant-security.md) | [简体中文](2026-12-26-managed-multi-tenant-security.zh-CN.md)

**S0 proposal · 2026-12-26.** The profiles below are not available settings or a certification of any deployment.

## Problem and scope

A workspace grant authorizes an operation. It does not constrain the operating system resources available to the code that operation runs. Treat tenant code, tools and repository content as untrusted in shared deployments. Protect tenant data, credentials and capacity while sharing the control plane. The platform operator and the infrastructure enforcing isolation are trusted.

Keep the existing workspace roles and database layout. No new tenant administrator, mandatory container platform, Legacy Daemon change or extra local dependency. S0 changes no API, schema or runtime behavior.

The S0–S5 labels in this series are separate from the S1–S6 slices of the [2026-12-19 multi-tenant status design](2026-12-19-managed-multi-tenant-status.md). Only S0, S3 and S4 have standalone documents in this set; S1, S2 and S5 are milestones defined here.

Keep the shared Harness pool. Size capacity for active workload, not registered tenants. Registering an idle tenant must not reserve a resident Harness process. S3 checks session ownership within the shared pool; it does not introduce dedicated tenant Harness pools or per-session Harness processes. Sharing the Harness does not relax Runtime isolation requirements.

## Current boundaries

Baseline: `36fd14cfb8535` (S3 and S4 use `a44af87b62482` for their later contract checks). The [server deployment guide](../../packages/managed-agent-server/README.md) describes trusted upstream tenant assertions on loopback, signed requests and the need for production service authentication. `TenantContextFilter` checks tenant agreement when an `AuthenticatedTenantActor` is present; constructing context alone does not require an actor. Operations requiring a user must enforce that separately.

The [Runtime Broker contract](../../packages/managed-agent-server/docs/runtime-broker.md) couples dispatch to session and binding state. A generation fences writers; it is not a sandbox. The documented `external-scratch` provider refuses managed-context requests for registered Workspaces; it does not establish their isolation. Confirm the actual Harness attach contract before changing it; connector caching is not an independent authorization decision.

## Proposed admission policy

The proposed `qwen.managed-agent.security.profile` (`QWEN_MANAGED_AGENT_SECURITY_PROFILE`) selects requirements, not proof of compliance. `enterprise` and `untrusted-saas` are the shared profiles.

- Unset: preserve existing checks and behavior. Do not label the deployment compliant. Reject an explicitly unknown value.
- `trusted-local`: the operator declares one trusted host and trust domain. The Node launcher checks the external listener and passes its decision to Java. Java requires that declaration and independently checks its own listener and authentication settings. A loopback Java listener alone says nothing about the external gateway. Operators remain responsible for external forwarding. This profile does not isolate mutually untrusted users.
- `enterprise`: require authenticated users and services, workspace authorization, isolated processes, files and credentials, enforced network policy and resource limits, verified cleanup and audit. Require a strong sandbox for mutually untrusted workloads.
- `untrusted-saas`: all enterprise requirements plus a strong sandbox for every execution. A separate process or directory is insufficient.

Existing `qwen.managed-agent.runtime-broker.isolation-class` applies to Sessions without a Workspace binding: `session` gives each Session its own worker, and `workspace` shares one across the configured Workspace. `qwen.managed-agent.runtime-broker.bound-session-isolation-class` applies to Workspace-bound Sessions: `session` gives each Session its own worker, and `workspace` shares one within a bound Workspace. These settings control worker sharing, not security-profile qualification. A `session` worker still needs the evidence required by the selected profile; `workspace` sharing is allowed only where that evidence covers the shared scope and does not join mutually untrusted workloads. No profile changes either setting.

Check static prerequisites before accepting traffic. Reject an incomplete requested profile even if a later slice is planned to implement the missing control. At allocation, reuse and recovery, require current evidence for the selected provider and workload. If evidence is missing, stale or inconsistent, block new dispatch and retain safe stop and cleanup operations. Never fall back to a weaker provider. A provider declaration alone is insufficient.

## Responsibilities and lifecycle

1. The gateway derives tenant and actor from authenticated identity. The control plane distinguishes user, tenant service and platform operations. Apply current grants to each resource, including downloads and asynchronous work. Keep `READER`, `OPERATOR` and `OWNER`; a service identity does not imply a user grant.
2. On create, bind the session to its tenant and workspace where applicable. On attach or resume, validate that immutable ownership separately from the current writer generation. A writer replacement changes generation, not ownership.
3. The broker issues short-lived credentials scoped to the binding, generation and allowed actions. Revoke on retirement and rotate on replacement. Keep platform secrets outside tenant execution. Storage enforces resource scope; the deployment enforces mounts, network and capacity limits.
4. Before reassigning a resource to another Session or workload, verify removal of transient state and credentials without deleting persistent workspace data. Quarantine an unverified allocation. Audit the decision and correlation ID, never credentials or file contents.

## Delivery and acceptance

- **S1 — Profile admission:** compare unset behavior against the existing launcher. Unknown and unsupported profiles fail startup with a reason and no secrets. A supported fixture starts only with all required evidence.
- **S2 — Identity:** classify each operation by principal type. Authorized calls retain their result; missing required identity or mismatched scope produces no data or side effects.
- **[S3 — Harness](2026-12-26-managed-harness-session-ownership.md) (after S2):** verify create, attach, resume and writer replacement. Preserve legitimate recovery; refuse inconsistent ownership or stale generation without changing session state.
- **[S4 — Provider admission](2026-12-26-managed-provider-admission.md):** exercise allocation, reuse and recovery. Record which evidence allowed placement. When evidence expires, observe zero new dispatches and successful cleanup, not fallback.
- **S5 — Continuous verification:** use two synthetic tenants and distinct roles within one tenant. Pair allowed and denied outcomes with persisted-state and dispatch assertions. Run contract checks in CI and require real provider evidence before qualifying a deployment; mocks cannot certify infrastructure.

S1, S2, S4 and the S5 fixtures can proceed independently after S0 review. S1 integrates the other checks before enabling a shared profile. S1–S5 alone do not deliver sandboxing, service credentials, network enforcement, quotas or audit infrastructure.

## Rollout and open decisions

Test in an isolated deployment first. A stricter policy may stop placement during upgrades. Drain affected workloads before changing profiles; rollback must not move live sessions to a weaker pool. Do not enable shared profiles until the deployment owner defines who issues and refreshes provider evidence, what qualifies as a strong sandbox, and how long evidence remains valid.
