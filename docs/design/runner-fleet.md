# Local Managed Runner Fleet

[English](runner-fleet.md) | [简体中文](runner-fleet.zh-CN.md)

## Problem and scope

Personal Workers bind workspaces to nodes. CI needs replaceable capacity, not remote Shell approval changes. GitHub schedules jobs. No Native Job scheduler or migration of existing checks.

## Design

- R1–R2: a paired host opts in via a separate manager process. The Gateway accepts device-authenticated reports. `resources` describes host CPU count, memory bytes, free disk bytes and slot limit independently of `runner` (pool, labels, state). Reports are ephemeral; enablement is persistent, scoped to tenant, actor and node and defaults off. Labels are selectors, not authorization.
- R3–R4: the Gateway grants renewable permission to run the local `scripts/ci/ephemeral-runner` manager. Only local operators set repository, unique pool ID, labels, image, slots and credentials. The manager owns JIT registration and cleanup. Drain, revocation or lost contact stops replenishment and initiates bounded shutdown, not instantaneous cancellation. Never run two managers for the same pool. Use dedicated isolated hosts; keep manager credentials outside worker roots and jobs.
- R5: reuse Web Shell compute nodes and the serve management proxy. Distinguish desired and reported state; do not change workspace admission.
- R6: a manually dispatched Linux smoke job uses a dedicated label. No PR checkout or secrets. Real registration requires operator approval and a restricted runner group.

## Operational constraints

The first enable permanently binds a node to a repository and pool ID across all tenants in the Gateway database. Managers use the pool ID to identify GitHub registrations during cleanup. A disconnected manager can still be cleaning up after drain or revocation, so neither operation releases the binding. To replace a host or change repositories or pools, pair a new node and choose a fresh `poolId`. Never clone a device configuration.

Reports expire after 30 seconds. Enabling requires the current revision. Token rotation and changes to labels, repository, pool or slots invalidate approval. A manager reporting `running` is not proof of an idle GitHub runner.

Recovery checks all existing slots in the pool, including those above a reduced limit. Only provisioning uses the new limit. Hosts can report up to 100 labels.

For the smoke job configure `self-hosted`, `Linux`, `qwen-managed` labels on dedicated hosts with Node.js 22 or newer in the runner image. See [operator instructions](../../scripts/ci/ephemeral-runner/README.md#optional-managed-fleet-local-execution-host). Open Local service status in managed-only mode. Manual refresh also discovers hosts after an empty or failed first load.

## Acceptance

Verify independent nodes, denied cross-owner updates, restart persistence, stale reports, drain and resume, manager cleanup and a manual GitHub run. Check existing workers without reports remain unchanged. Resource reports are advisory, not reservations.
