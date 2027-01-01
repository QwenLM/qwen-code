# Managed Agent request identity contract

[English](2026-12-26-managed-identity-contract.md) | [简体中文](2026-12-26-managed-identity-contract.zh-CN.md)

## S2.1 scope

Creating a tenant context is not the same as authorizing a user. This slice documents existing behavior and extends `TenantContextFilterTest` only. It changes no authentication settings, public protocol, Workspace grants, global roles or Harness behavior.

## Responsibilities

- **Tenant:** On requests handled by `TenantContextFilter`, the trusted upstream supplies `X-Qwen-Tenant-Id`. The filter checks its format first (400 `invalid_tenant`). The header selects scope; it does not authenticate the sender. A tenant operation that permits an anonymous actor can proceed without a user.
- **User:** A trusted adapter supplies an `AuthenticatedTenantActor`. Its `tenantId()` must match the header exactly and `actorId()` must pass `WorkspaceActor` validation. A missing ID on this principal is an invalid claim, not an anonymous request. Neither `Principal.getName()` nor a raw actor header supplies the ID at this layer. User operations call `TenantContext.requireActorId()` and still need applicable resource grants.
- **Service:** Internal callers use the authentication required by their service boundary. For example, production session storage requires mTLS or equivalent service authentication; tenant and writer headers express scope and fencing, not service identity. A service credential alone confers no user grant. See the [deployment guide](../../packages/managed-agent-server/README.md).

## Acceptance

Run `TenantContextFilterTest` with synthetic servlet requests. Make the principal name differ from the actor ID so the matching case proves which field reaches the chain. With no principal, forward the tenant context with a null actor; only requiring the actor raises 401 `actor_required`. For mismatched tenants or invalid actors, including a null ID, expect 403 `actor_scope_mismatch`, no context installed on the fresh request and no chain invocation. These assertions do not establish downstream storage or scheduling behavior.

## S3 handoff

Further S2 work must classify individual operations by required identity. Before changing Harness, confirm where creation records the tenant and applicable Workspace and where attach and recovery check that ownership against authenticated scope. Check writer generation separately: replacement must preserve ownership. S3 should demonstrate valid recovery and unchanged session state on ownership mismatch or stale generation. The source of ownership evidence for each connection path remains to be confirmed; a cached connector is not authorization.
