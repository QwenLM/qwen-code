# Waiting for a background shell in an interactive Goal

[English](goal-background-shell-wait.md) | [简体中文](goal-background-shell-wait.zh-CN.md)

## Problem

The Ink CLI receives shell completion notifications. An active Goal can send a synthetic continuation first, making the model check a running process or accumulate no-progress turns.

## Decision

When only a finite background command remains, the worker can end its turn with `update_goal(status="waiting", task_id=..., reason=...)`. The host checks the task in its own registry. The request belongs to the current permit. The Goal stays active and the CLI reserves the next turn for the shell result or user input. Launching a server or doing independent work does not request a wait.

Keep the shell ID while a user message takes the reserved turn. Set aside one place for its result so a full notification queue cannot discard it. Success, failure and cancellation use the existing notification delivery path. A result that arrived during the tool call must still be delivered. Goal controls invalidate the reservation. After pause or clear, show the result without initiating an ordinary conversation turn. The wait is local to the live session. It creates no new persistent Goal status or timer.

The reservation starts when the runtime accepts the wait and stays visible through the journal write. If the shell has stopped and there is no reserved result, the continuation can run. Enter can take the permit after preprocessing. Deferred input such as Ctrl+Q cannot block the result. A new wait supersedes a deferred completion check. When the Goal releases the session, queued notifications and teammate messages can run even if the previous shell is still running.

## Verification

Compare a 60-second shell with and without a Goal. Check for zero synthetic continuations during the wait and one terminal notification. Exercise user input, unrelated tasks, early completion and invalid task IDs.
