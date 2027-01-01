# Hosted Worker information

[English](hosted-worker-info.md) | [简体中文](hosted-worker-info.zh-CN.md)

Ordinary Hosted Workspace turns declare `get_worker_info` even without Shell. Accept only `{}`. Read the validated Broker snapshot at execution and derive `shellAvailable` from the filtered `run_shell_command` declaration, not a shell label. Missing facts yield `workerEnvironment: null`. The call never probes the host, mounts, dispatches or changes permissions. Restricted profiles stay unchanged.

## Warmup and MCP

After the prompt's bounded warmup, a standalone read, its saved continuation and fully committed local history need no further speculative wait. Preserve required waits for mixed Runtime work, capabilities, Hooks, MCP readiness and child dispatch. After MCP refresh, request the authorized warm response through a separate Broker using the same Session and commit barrier. Bound this by the existing Worker facts timeout. Copy only validated labels matching the still-current binding ID, generation, Workspace generation, capability and provider. Never warm or remount the shared owner to get labels. Failure, timeout or mismatch leaves facts unknown.

## Persistence and rollout

Pre-approve the read in default, auto and auto-edit like `read_file`: it only repeats labels the turn already injected. Explicit rules and a required human decision still apply. Keep normal assistant/result records. Without a binding the existing `no_runtime` path cannot save a native plan; `runtime: null` remains memory-only. A completed result stays in history, but an incomplete unbound batch has no native replay guarantee. Never invent an owner. For bound reads keep the original plan identity across approval, reuse committed results and withhold new facts on mismatch.

The v1 format is unchanged. New readers accept old plans. Old Serve readers reject a pending batch containing this new name, including mixed batches, even if the info member already finished. Upgrade all recovery readers before enabling writers, or pin such sessions to upgraded instances until settled. Drain before rollback. No automatic downgrade or retry outside approval.

Verify rejected and hanging warmup, MCP identity, Shell declarations, argument rejection, mixed dispatch, approval and partial recovery with the Hosted turn fixture.
