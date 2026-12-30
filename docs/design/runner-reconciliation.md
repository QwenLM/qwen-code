# R10.2 Deferred runner deregistration

[English](runner-reconciliation.md) | [简体中文](runner-reconciliation.zh-CN.md)

## Problem and scope

GitHub can report an offline runner as busy for minutes after exit. `scripts/ci/ephemeral-runner/manager.mjs` treats DELETE 404 as success and retries 422 like a provisioning failure. Keep R8's two scripts, the manager lock and one outstanding registration per slot. Release local compute and networking independently of settlement, not the slot grant. No job cancellation, cross-host sweep or new service.

## Decisions

- Bind new atomic slot records to repo, pool and slot before JIT. Validate the exact name and ID against a complete repository list. Legacy records rely on the original dedicated state directory; never infer a new deferred deletion from a prefix alone. Keep uncertain requests blocking when absent.
- With R10.0, the pool is the paired node’s derived identity, not its display label. Keep the predecessor marker until its deferred slots settle in their original repository. A rejected JIT attempt does not own a colliding registration. Existing label-only recovery still needs its network anchor and cannot create a deferred record.
- For recorded slots, verify local removal before remote cleanup. Persist a retry deadline and attempt count for confirmed busy refusals only. Back off from 10 to 60 seconds, escalate after 10 minutes without forgetting ownership. Recheck after restart. A hidden 404 is not absence; require a successful fresh list or accepted deletion. Ordinary failures remain errors. Share R7.3 cooldown and cleanup reserve.
- `fleet.mjs` stays draining until reconciliation succeeds. Forward only a bounded count and allowlisted diagnosis through the fleet report to Web Shell, never response bodies or identities. No new operator controls.

## Validation and limits

Use isolated command doubles and simulated time to verify delayed release, restart, conflicting ownership, denied access, cooldown, failed removal, drain and UI redaction. Check existing runner tests, builds and package size. A lost state directory cannot prove historical ownership; resolve ambiguous cases manually. Open question: actual settlement time varies; no production timing claim.
