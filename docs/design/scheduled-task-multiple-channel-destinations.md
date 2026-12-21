# Multiple Channel destinations for scheduled tasks

[English](scheduled-task-multiple-channel-destinations.md) | [简体中文](scheduled-task-multiple-channel-destinations.zh-CN.md)

## Problem and scope

Web Shell lets a persistent scheduled task send its final reply to one Channel destination. Sending the same report to a Feishu group and a DingTalk webhook currently requires two tasks and two agent runs. Let one scheduled run send the same final reply to multiple Channel instances in its workspace. [Issue #18842](https://github.com/QwenLM/qwen-code/issues/18842) · [Original design](2026-11-07-scheduled-task-channel-delivery.md)

This design covers persistent scheduled tasks fired by cron. **Run now** in Web Shell submits an ordinary prompt. Direct Channel notifications and prompt delivery use their existing single-destination contracts. The feature adds no delivery retries. [Channel delivery contract](channel-delivery-v1.md)

## Web Shell

Users add and remove destinations in the task form, with one destination per Channel instance. Each row uses the instance's configured destination or the existing contact picker and manual ID fields. Bot and webhook instances can appear on the same task. Editing unrelated fields and temporary discovery failures preserve saved rows. Switching workspaces while creating a task clears the draft destinations. Removing every row turns delivery off and makes it possible to switch to a new session per run.

The daemon advertises `scheduled_task_multi_delivery`. Web Shell requires this and `channel_delivery` to edit multiple destinations. With single-destination support, it uses the existing single-destination request. If a task already has multiple destinations and a client cannot edit them, the task remains visible and unrelated edits can proceed.

## API and storage

Scheduled-task POST and PATCH accept `deliveries`, an array of zero to 16 existing Channel delivery objects. Each object specifies a Channel instance, destination type and destination ID. The server rejects repeated instance names, including when the destination IDs differ, and rejects requests containing both `delivery` and `deliveries`. On PATCH, omission preserves delivery and `deliveries: []` clears it. The legacy single-object `delivery` and PATCH `delivery: null` still work for single-destination tasks. A legacy delivery update against a multi-destination task must fail before changing the saved task.

Every task view returned by the newer daemon includes `deliveries`. An empty array means delivery is off. Exactly one destination also appears under the legacy `delivery` field. Store a single destination as the existing `delivery` object. Store multiple destinations under the separate `deliveries` field so an older daemon can still read the schedule file. A downgraded daemon will run such a task without Channel delivery. To edit or resume multi-destination delivery, upgrade the daemon again before changing the task's delivery settings. New clients check the capability before sending `deliveries` because older daemons ignore unknown request fields.

If the older daemon saves a valid single destination on a task, the newer daemon reads that single destination and discards the stale plural field. If the older daemon switches a task to `per_run`, the newer daemon drops the unsupported delivery configuration. Clearing delivery through the older daemon only clears the legacy field, so it can leave the stored list intact.

## Execution and results

The session captures a single final reply at successful turn completion. The daemon validates the exact set of scheduled destinations against the task's current authorization in the bound workspace and consumes authorization once per run before sending. A changed or cleared destination set invalidates a stale callback. A replay cannot produce another round of sends.

Within a batch, the daemon sends one request at a time to the workspace’s shared Channel worker. It starts the next destination after the previous request succeeds, fails, or reaches its 30-second IPC timeout. This lets a batch use a single available worker slot. Other concurrent traffic can still fill the worker.

The bridge publishes the results after the last attempt finishes. Slow destinations can delay these events by up to 30 seconds each, or about eight minutes if all 16 requests time out. The worker may already have sent a message when the IPC request times out, so the daemon records the timeout and continues with the next destination. A failed delivery does not change the agent turn result. Per-destination results share the task and fire time and have distinct delivery IDs and a Channel instance name, without exposing destination IDs. Empty replies and historical missed one-shot notices send nothing. The worker routes each send through the task's own workspace.

## Verification

- Cover creating and editing a task with a bot and a webhook, restoring both destinations, preserving them on unrelated edits, and clearing delivery.
- Verify legacy single-target reads and writes, duplicate and oversize rejection, mixed-field rejection, legacy edits against multi-target tasks, workspace isolation, and the persistent-session requirement.
- Verify one execution and one attempt per destination, independent results with one failure, replay rejection, and no sends for stale authorizations, empty replies or historical missed one-shot notices.
- Check an older daemon capability response gives a single-destination form and that a multi-target schedule file stays readable after downgrade.
