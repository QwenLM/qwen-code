# Background shell execution and recovery

[English](background-task-reliability.md) | [简体中文](background-task-reliability.zh-CN.md)

## Problem and scope

A shell can finish while its owner is busy, or be interrupted while the daemon closes its process tree. The launch receipt invites polling, failures lose structured outcomes, and an interrupted command can disappear from the conversation. An unrelated external wait must not be blocked merely because a shell is running.

## Decisions

1. **Launch and stop.** For direct and promoted shells, tell notification-capable callers when to yield. Keep Goal waiting and normal sleep validation. Only an explicit reference to an actual running task ID can tighten the intentional sleep rule. Declare `task_stop` directly and preserve historical Web Shell receipt parsing.
2. **Outcomes.** Carry observed exit codes and signals through the shell registry, sidecars, ACP, SDK and task details. Record shell completion time; annotate shell and agent task notifications delayed in the ACP queue by at least 60 seconds on delivery, not on disk. Do not infer cancellation from a signal.
3. **Interruption.** During orderly POSIX daemon shutdown, let an initialized private ACP child mark interrupted shells before its process tree receives signals. Wait at most 500 ms for the acknowledgement within the existing termination deadline. An older or unresponsive child must not block cleanup. Ordinary channel retirement does not send the shutdown request. Preserve user cancellations and distinguish session close from daemon shutdown. When the child already exited but output is still flushing, commit the observed outcome without a notification instead of marking it interrupted.
4. **Recovery.** On reload, restore only interruptions whose launch remains in the active transcript chain, display each missing outcome once without a model turn, and mark the notice display-only so it is not shown awaiting processing. Match launch receipts by the task id at the fixed receipt tail rather than command text, prefer that receipt over reused call ids, and allow call-id fallback only when that call has no recorded result; arbitrary output mentioning a task id is not a launch. Only shell tool calls and results participate, receipt call ids must agree with the sidecar `toolUseId` when both exist, and the persisted shell `resultDisplay` is used when the model-visible output is truncated or replaced by a hook. Never regain control of persisted PIDs or relabel an ordinary failure. Forced shutdown or an unresponsive child cannot guarantee a reason.

## Constraints and acceptance

Do not follow inferred redirection paths, delete history, change retention, expand cold REST access or restart jobs. Verify direct and promoted launches, unrelated waits, terminal outcomes, both delayed delivery paths, shutdown order and fallback. With an isolated daemon and loopback provider, interrupt a live shell, reload twice and verify one record and no model wakeup. Check that old and new receipts retain real output. No open product decisions for this scope.
