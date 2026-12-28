# Queued sub-session approval guards

[English](sub-session-approval-guard.md) | [简体中文](sub-session-approval-guard.zh-CN.md)

## Problem and scope

A caller can leave memory before a busy child dispatches its next prompt. Object identity alone then rejects valid work. Only local and cross-workspace caller checks opt into eviction tolerance. Targets and linked-daemon admission still require the original live entry and unchanged publication and channel generations.

## Lifecycle contract

- Validate the caller's context read against the original live entry and publication generation. Use the approval and plan execution modes from that read as the queue baseline. A completed settings reload can change both without publishing a session event.
- Capture requires a live caller. On dispatch, check the bridge and any current owner. Idle detach and ordinary unload preserve authorization; restoring the same approval and plan execution modes, including explicitly reapplying them, must not invalidate it.
- Seed and publication compare both modes. Changes (including A → B → A) and interrupted mode switches advance `changeGeneration`. Reject during a switch. Workspace and channel reloads count until ACP settlement, not public timeout. Settings reload invalidates prior callers even offline; generated UI and model preference refreshes do not.
- Fence deletion, retirement and kill before waiting for the owner. Reopen on definitive refusal, not ambiguous outcome. Successful destruction, deletion of an unloaded caller and unexpected channel loss advance `terminationGeneration`. Killing an absent caller is a no-op. Removing an incomplete restore must not certify an unchanged posture.
- Keep history per bridge, not on disk. Above 4096 records prune oldest inactive callers first; live entries are protected. Missing or replaced history invalidates old guards. Shutdown stops dispatch. No change to queue ordering or persistence.

## Acceptance

Hold a child's first turn, queue a follow-up, detach the caller and optionally resume it unchanged. Verify delivery and completion locally and across workspaces. Repeat with mode drift, reload, deletion, retirement, kill and channel exit; blocked prompts must not reach the agent. Check pending, refused and completed transitions separately.

Reload idle sessions from `default` to `yolo` before queueing. Reapplying `yolo` must allow delivery. Returning to `default` must prevent it.
