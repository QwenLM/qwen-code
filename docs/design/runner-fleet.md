# Local Managed Runner Fleet

[English](runner-fleet.md) | [简体中文](runner-fleet.zh-CN.md)

## Problem and scope

Personal Workers bind workspaces to nodes. CI needs replaceable capacity, not remote Shell approval changes. GitHub schedules jobs. No Native Job scheduler or migration of existing checks.

## Design

- R1–R2: a paired host opts in via a separate manager process. The Gateway accepts device-authenticated reports. `resources` describes host CPU count, memory bytes, free disk bytes and slot limit independently of `runner` (pool, labels, state). Reports are ephemeral; enablement is persistent, scoped to tenant, actor and node and defaults off. Pool reservation is tenant-scoped, so different tenants do not block each other's repo/pool pairs. Labels are selectors, not authorization.
- R3–R4: the Gateway grants renewable permission to run the local `scripts/ci/ephemeral-runner` manager. Only local operators set repository, unique pool ID, labels, image, slots and credentials. The manager owns JIT registration and cleanup. Drain, revocation or lost contact stops replenishment and initiates bounded shutdown, not instantaneous cancellation. Never run two managers for the same pool. Use dedicated isolated hosts; keep manager credentials outside worker roots and jobs.
- R5: reuse Web Shell compute nodes and the serve management proxy. Distinguish desired and reported state; do not change workspace admission.
- R6: a manually dispatched Linux smoke job uses a dedicated label. No PR checkout or secrets. Real registration requires operator approval and a restricted runner group.

## R9.1–R9.3: observing capacity

Static limits cannot explain utilization. `fleet.mjs` adds optional host CPU busy percent between samples (unknown initially), memory used and available (Linux MemAvailable), and total bytes on the state filesystem to `resources`. `manager.mjs` observes local process names only: Runner.Worker means busy, Runner.Listener alone means locally idle, not schedulable. No GitHub queue or assignment claim. Provisioning, unreadable probes and cleanup are unknown; retry backoff is failed. After verified stop all slots are idle. `slotUsage` partitions configured slots into busy, idle, failed and unknown; draining overlaps these counts during shutdown. No job data, quota UI, additional GitHub calls or distribution files.

`runner-fleet.ts` validates optional measurements without changing owner checks or policy, and clamps returned remaining TTL to the 30-second window. The compute nodes card and managed-only view refresh node lists every 10 seconds while visible, respecting the parent Pause refresh control; when managed ops status is unavailable, the inline fleet card keeps polling because its Pause control is hidden. A transient background failure keeps the last view with an alert; per-node expiry follows each list or node-action response. Use remaining Gateway TTL (30 seconds for old servers) to expire reports even on refresh failure. Sum current non-revoked reports only; weight CPU by count and mark incomplete measurements unknown. Verify mixed generations, stable revisions, delayed responses, drain access after expiry and narrow layouts with isolated fixtures. Coordinate manager retry-loop edits with R7.3.

## R9.4–R9.5: busy runners and GitHub budget

Counts alone do not explain activity or stalled replenishment. In the same two-file distribution, `manager.mjs` pairs fresh local busy samples with the validated JIT runner ID and slot. `fleet.mjs` sends optional `resources.busyRunners` and `resources.budget`. Both Worker views show these per host alongside the configured repository. Runner registration does not authorize reading jobs. Only local `observeJobs: true` opts in to use existing GitHub.com Actions read access and share matched metadata with the paired owner. No token discovery, permission changes, workflow files, log bodies or new distribution files.

While busy, one background scan per repository manager per 30 seconds lists up to five in-progress runs and up to 100 jobs per current attempt (six GETs maximum, no pagination). Require a complete snapshot, exact repository, run, attempt and a unique in-progress `runner_id` match. Granularity is per report for busy-runner identities: one invalid busy-runner entry discards the whole busy-runner list rather than showing a partially trusted list; an invalid job field only omits that job detail. Incomplete, denied, ambiguous, expired or failed observations show unknown; back off on denial. Reuse the R7.3 optional request gate, keep cleanup headroom and never await metadata on heartbeat or job paths. Cache only projected matches in memory for at most 30 seconds from scan start. Keep heartbeats within 8192 bytes by omitting excess job details before runner identities. Gateway validates bounded names, branch, single PR number, elapsed time and positive IDs; Web Shell builds GitHub.com links from identifiers, not supplied URLs. Verify zero default traffic, budgets, matching, isolation, expiry and both views with synthetic data.

Budget display reuses [R7.3](runner-quota.md) without probes or retry changes. Show conservative remaining calls per manager, never summed across potentially shared credentials. Distinguish actual reset from fallback window expiry, global cooldown and the two-calls-per-slot cleanup reserve. Countdown to eligibility is not proof of recovery. Only fixed failure categories leave the host. Gateway allowlists diagnostics outside policy and revision. Use `sampledAt` to deduct upload delay at the Gateway (clock skew may shorten validity, never extend the supplied duration). Subtract report age and list latency from relative lifetimes in Web Shell; hide expired details even on refresh failure. Verify isolated process/header fixtures, HTTP owner isolation and stable revisions, old clients, both browser layouts and expiry. No production jobs or quota exhaustion.

Local probes run every five seconds. Keep the previous sample while a probe is pending, with its original 12-second expiry. A failed probe replaces it with unknown. To keep a ten-second browser poll from always landing after expiry, advance the next heartbeat to one second before the earliest busy sample expires, allowing at least five seconds between routine reports. A due job scan can advance the heartbeat further. A fresh match wakes the reporting loop after any in-flight request completes. The lease, scan rate and expiry limits stay unchanged. Verify staggered probes, late browser polls, slow scans, slot exit and consecutive successful rescans.

## Operational constraints

Within each tenant, enabling a node reserves its repository and pool ID. Before switching pools or replacing a node, disable it and wait for the original node to report `stopped` for that repository and pool after cleanup. Draining, expiry and revocation alone keep the reservation. If the original node cannot confirm cleanup, pair a new node with a new pool ID. Never clone a device configuration. Reports expire after 30 seconds; enabling requires the current revision. Token rotation, changes to labels, repository, pool or slots invalidate approval. A manager reporting `running` is not proof of an idle GitHub runner.

Recovery checks all existing slots in the pool, including those above a reduced limit. Only provisioning uses the new limit. Hosts can report up to 100 labels.

For the smoke job configure `self-hosted`, `Linux`, `qwen-managed` labels on dedicated hosts with Node.js 22 or newer in the runner image. See [operator instructions](../../scripts/ci/ephemeral-runner/README.md#optional-managed-fleet-local-execution-host). Open Local service status in managed-only mode. Manual refresh also discovers hosts after an empty or failed first load.

## Acceptance

Verify independent nodes, denied cross-owner updates, restart persistence, stale reports, drain and resume, manager cleanup and a manual GitHub run. Check existing workers without reports remain unchanged. Resource reports are advisory, not reservations.
