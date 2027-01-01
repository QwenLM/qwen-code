# Inbox M5: quota and rate-limit recovery

[English](inbox-m5-quota.md) | [简体中文](inbox-m5-quota.zh-CN.md)

## Decision

Preserve the resolver algorithm while adding disabled-member skip and quota/rate-limit regression coverage. Like Autofix, Inbox distinguishes quota exhaustion (`quota`) from temporary throttling (`rate-limit`). Both permit ordered fallback only when authorized.

Disabled members are skipped before evaluation and are not listed in `skipped`; only enabled candidates that fail authorization, compatibility or availability are reported there. Inbox exposes the health key (auth type, model and endpoint) as `registryRouteKey`. The resolver instead expects `modelStates` keyed by the full authorized Inbox service ID (the `id` of each route returned by `inboxRoutes()`), not a bare model name or a model-effort pair. A caller must map health to the current routes before selection. M5 adds no mapping service, clock, network calls, executor or M1 schema changes.

For an enabled member, an explicit `config-invalid` stops selection even when its model or reasoning effort is also incompatible. Incompatibility alone still permits authorized fallback.

## Acceptance

Run `npx vitest run src/inbox/model-pool.test.ts` in `packages/serve`.

- For either failure, even `healthy` cannot clear an explicit failure. Skip both efforts on that service, preserving the reason, and select the authorized same-model route at another endpoint.
- Clearing the failure while still `unhealthy` does not restore the route. Once available, the first configured effort wins again. The caller determines when cooldown ends by supplying a new snapshot.
- If fallback is disabled, exhausted or unauthorized, pause with `no-available-candidate`. Never search another pool.
