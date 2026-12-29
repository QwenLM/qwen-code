# Local Managed Runner Fleet

[English](runner-fleet.md) | [简体中文](runner-fleet.zh-CN.md)

## Problem and scope

Personal Workers bind workspaces to nodes. CI needs replaceable capacity, not remote Shell approval changes. GitHub schedules jobs. No Native Job scheduler or migration of existing checks.

## Design

- R1–R2: a paired host opts in via a separate manager process. The Gateway accepts device-authenticated reports. `resources` describes host CPU count, memory bytes, free disk bytes and slot limit independently of `runner` (pool, labels, state). Reports are ephemeral; enablement is persistent, scoped to tenant, actor and node and defaults off. Labels are selectors, not authorization.
- R3–R4: the Gateway grants renewable permission to run the local `scripts/ci/ephemeral-runner` manager. Only local operators set repository, unique pool ID, labels, image, slots and credentials. The manager owns JIT registration and cleanup. Drain, revocation or lost contact stops replenishment and initiates bounded shutdown, not instantaneous cancellation. Never run two managers for the same pool. Use dedicated isolated hosts; keep manager credentials outside worker roots and jobs.
- R5: reuse Web Shell compute nodes and the serve management proxy. Distinguish desired and reported state; do not change workspace admission.
- R6: a manually dispatched Linux smoke job uses a dedicated label. No PR checkout or secrets. Real registration requires operator approval and a restricted runner group.

## R9.1–R9.3: observing capacity

Static limits cannot explain utilization. `fleet.mjs` adds optional host CPU busy percent between samples (unknown initially), memory used and available (Linux MemAvailable), and total bytes on the state filesystem to `resources`. `manager.mjs` observes local process names only: Runner.Worker means busy, Runner.Listener alone means locally idle, not schedulable. No GitHub queue or assignment claim. Provisioning, unreadable probes and cleanup are unknown; retry backoff is failed. After verified stop all slots are idle. `slotUsage` partitions configured slots into busy, idle, failed and unknown; draining overlaps these counts during shutdown. No job data, quota UI, additional GitHub calls or distribution files.

`runner-fleet.ts` validates optional measurements without changing owner checks or policy, and clamps returned remaining TTL to the 30-second window. The compute nodes card and managed-only view refresh node lists every 10 seconds while visible, respecting the parent Pause refresh control. A transient background failure keeps the last view with an alert; per-node expiry follows each list or node-action response. Use remaining Gateway TTL (30 seconds for old servers) to expire reports even on refresh failure. Bound list requests and actions to 30 seconds so a stalled request cannot block subsequent polls. Background node refreshes leave pending Shell policy reads intact. Sum only current, non-revoked reports and weight CPU usage by the processor count sampled on each host. Mark incomplete measurements unknown. With one current report, show the measurements once on the host and retain the fleet count and legend. Verify mixed generations, stable revisions, delayed responses, drain access after expiry and narrow layouts with isolated fixtures. Coordinate manager retry-loop edits with R7.3.

## Operational constraints

Within each Gateway tenant the first enable permanently pairs one node with one repository/pool ID. Drain and revocation retain this binding because a disconnected manager may still be cleaning up. Use a new ID and a new pairing for replacements. Never clone a device configuration. Reports expire after 30 seconds. Enabling requires the current revision. Token rotation and changes to labels, repository, pool or slots invalidate approval. Label order and repository or pool ID casing do not affect the revision or approval. A manager reporting `running` does not guarantee an idle GitHub runner.

Different tenants can use the same repository and pool ID. GitHub has no Gateway tenant boundary, so fleet managers derive a stable physical pool name from the paired node ID, repository and pool ID. Docker labels and GitHub registration names use that name to keep orphan recovery local to the pairing. Reports retain the configured pool ID. Under the manager lock, a replacement pairing first cleans up the previous repository and physical pool recorded in the same host-local state directory. Failed cleanup keeps that record for retry.

Recovery checks all existing slots in the pool, including those above a reduced limit. Only provisioning uses the new limit. Hosts can report up to 100 labels.

For the smoke job configure `self-hosted`, `Linux`, `qwen-managed` labels on dedicated hosts with Node.js 22 or newer in the runner image. See [operator instructions](../../scripts/ci/ephemeral-runner/README.md#optional-managed-fleet-local-execution-host). Open Local service status in managed-only mode. The host list refreshes every ten seconds and catches up immediately on resume. Manual refresh also discovers hosts after an empty or failed first load. If the initial or manual request reports an unsupported node endpoint, automatic polling stops until a manual refresh finds it available.

## Acceptance

Verify independent nodes, denied cross-owner updates, restart persistence, stale reports, drain and resume, manager cleanup and a manual GitHub run. Verify that two tenants can enable identically named pools and that recovery preserves the other pairing's offline registrations. Check existing workers without reports remain unchanged. Resource reports are advisory, not reservations.
