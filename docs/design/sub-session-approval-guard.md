# Queued sub-session approval guards

[English](sub-session-approval-guard.md) | [简体中文](sub-session-approval-guard.zh-CN.md)

## Problem and scope

A caller can leave memory before a busy child dispatches its next prompt. Object identity alone then rejects valid work. Only local and cross-workspace caller checks opt into eviction tolerance. Targets and linked-daemon admission still require the original live entry and unchanged publication and channel generations.

## Lifecycle contract

- Validate the caller's context read against the original live entry and publication generation. Use the approval and plan execution modes from that read as the queue baseline. A completed settings reload can change both without publishing a session event.
- Capture requires a live caller. On dispatch, check the bridge and any current owner. Idle detach and ordinary unload preserve authorization; restoring the same approval and plan execution modes (even when explicitly reapplied) must not invalidate it, whereas a restore whose explicit `approvalMode` differs from the persisted mode invalidates prior guards immediately after seeding (before asynchronous replay steps) so queued prompts cannot slip through under the pre-restore mode.
- Seed and publication compare both modes. A resume response omitting `modes` leaves the tracked modes unchanged (real agents always report `modes`), but a non-null unrecognized `currentModeId` aborts prior guards. Mode changes (including A → B → A), timed-out or transport-lost mode switches, and uncertain roundtrips (including `-32602`/`-32603` failures that may follow partial or completed writes) advance `changeGeneration`; only atomic pre-write refusals (`trust_gate`, method-not-found `-32601`, auth `-32000`) leave `changeGeneration` unchanged. Answered failures do not trigger background status reads. After a public timeout (`BridgeTimeoutError`) the switch may still land in the child; all guards on that session reject dispatch until the timed-out request settles. When it settles, a direct status read confirms the child's mode (applying drift or invalidating the context cache) before releasing the block; failed reads retry without releasing it until confirmed or the session exits; a 30 s watchdog bounds an RPC that never settles (re-syncing again if the request settles afterwards). Reject during a switch. Workspace and channel reloads count until ACP settlement, not public timeout; a failed or timed-out online settings reload still invalidates prior callers. Settings reload invalidates prior callers even offline; generated UI and model preference refreshes do not.
- Fence deletion, retirement and kill before waiting for the owner. Reopen on refusal only when it is definitive and releases any durable retirement fence (e.g. `session_retire_unavailable` or refused non-retirement delete/close); outcomes with a retained durable fence or unknown close outcome stay fenced. Successful destruction, deletion of an unloaded caller and unexpected channel loss advance `terminationGeneration`. Killing an absent caller is a no-op. Removing an incomplete restore must not certify an unchanged posture.
- Keep history per bridge, not on disk. Above 4096 records prune oldest inactive callers first; live entries are protected. Missing or replaced history invalidates old guards. Shutdown stops dispatch. No change to queue ordering or persistence.

## Acceptance

Hold a child's first turn, queue a follow-up, detach the caller and optionally resume it unchanged. Verify delivery and completion locally and across workspaces. Repeat with mode drift, reload, deletion, retirement, kill and channel exit; blocked prompts must not reach the agent. Check pending, refused and completed transitions separately.

Reload idle sessions from `default` to `yolo` before queueing. Reapplying `yolo` must allow delivery. Returning to `default` must prevent it.
