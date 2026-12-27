# Inbox M3: replaying maintenance model advice (#22553)

[English](inbox-m3-recommend.md) | [简体中文](inbox-m3-recommend.zh-CN.md)

## Boundary

`case-plan.ts` reads confirmed preferences but has no trusted pool grant or live compatibility snapshot. `recommendInboxMaintenanceModel` is a pure observe-only replay, not a planner option. The caller must supply validated PR maintenance scope, current confirmed rows (empty when learning is off or revoked), configured pools and an independent grant for that scope. A stale snapshot can only reproduce historical advice. Wiring awaits a trusted source that refreshes all inputs together.

## Decision

Reuse signal-specific precedence over workspace defaults. Conflicting matches give no advice. Map `flash` and `low_cost` to declared `flash`, and `high_capability` to `high`; never price names. Require one authorized pool with purpose `maintenance`, currently authorized service IDs, and explicit compatible available IDs and efforts (common to those IDs); members with omitted effort are skipped because advice requires an explicit compatible effort. The existing resolver handles health and explicitly allowed fallback within that pool only. Return only pool ID, service ID and effort, or no advice. No channel details enter prompts; actions, routing and budgets stay unchanged.

## Acceptance

From `packages/serve`, run `npx vitest run src/inbox/case-plan src/inbox/model-pool`. Check deterministic replay, missing grants, conflicts, revocation, tier and purpose mismatch, exhausted pools and unchanged planning.
