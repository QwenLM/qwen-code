# Session Overview model switching

[English](overview-model-switch.md) | [简体中文](overview-model-switch.zh-CN.md)

## Problem and scope

The overview groups and selects sessions but cannot compare their model routes. Opening each chat can wake a sleeping runtime. A selector alone may identify different endpoints in different workspaces. This design targets live daemon chats, not Managed fleet rows (no guarded operation), standalone or voice sessions. It never submits a prompt or changes the default.

## Design

`SessionOverviewPanel` composes model and channel filters with workspace, status and search. Read live context snapshots with three workers, without attach or a new polling loop. Show unknown for missing data. Use the existing filtered grouping for whole-group selection. Freeze selected identities for a scrollable preview and results, independent of subsequent filtering and side-panel navigation.

Resolve each target in its own advertised catalog by base model, auth, public endpoint and credential reference. Never send a display label. Reject ambiguous routes, runtime snapshots and subscription targets (shared provider persistence). Subscription sessions still show their current route and can switch to a non-subscription target; runtime-snapshot sessions remain read-only. Pass `persistDefault: false` through `DaemonClient.setSessionModel` with a guard from context. The bridge binds the guard to the workspace, live entry and catalog including current selection; recheck on the model queue and serialize with prompts. Old servers without a guard cannot be written. The guard applies to overview batch switches; the existing single-session picker keeps its legacy session-only request shape. Busy sessions are skipped because there is no next-turn queue. Only verified readback counts as applied. Retry explicit failures only; never replay work. Timeouts remain unconfirmed, not retryable failures.

## Validation and limits

Exercise nine mixed rows, owner replacement, same-name routes, concurrency, pending readback, failure-only retry, desktop and phone. Verify isolated daemon settings are unchanged. Snapshots can age; stale guards refuse rather than retarget. ACP writes cannot be cancelled: a timed-out switch holds its session queues and idle protection until the call settles or the channel closes. No durable batch or automatic recovery is planned. No open decisions.
