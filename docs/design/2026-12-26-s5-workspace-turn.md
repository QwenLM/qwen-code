# S5: Workspace turn admission across tenants

[English](2026-12-26-s5-workspace-turn.md) | [简体中文](2026-12-26-s5-workspace-turn.zh-CN.md)

## Scope

`ManagedWorkspaceAdmissionTest` already covers operator submission and reader replay. This regression checks fresh `submitTurn` calls with different grants for the same actor name in two synthetic tenants. It reuses the H2 bound sessions and no-op coordinator. No filter, protocol, production or CI changes are needed.

## Acceptance

Both tenants have `ws-a`. `actor-b` is an OPERATOR in A and a READER in B. Submitting to B’s session under A returns `session_not_found`; submitting as B’s reader returns `session_operation_forbidden`. Neither tenant has a persisted turn or dispatch target after the refusals.

A’s `actor-b` and B’s `actor-a` then submit to their own sessions. Each admission must be fresh, with exactly one persisted turn per tenant and a matching tenant, session and turn in `findDispatchable`. Run `ManagedWorkspaceAdmissionTest` through Surefire and check selection by the full unit/H2 shards, not the fast tier. This verifies scheduling eligibility, not actual Provider execution or isolation.
