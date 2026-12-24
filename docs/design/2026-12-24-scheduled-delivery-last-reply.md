# Delivering the last reply of a scheduled run

[English](2026-12-24-scheduled-delivery-last-reply.md) | [简体中文](2026-12-24-scheduled-delivery-last-reply.zh-CN.md)

## Problem

A persistent scheduled task can deliver its result to a Channel. The daemon session submits the final reply of the turn the schedule started, as soon as that turn ends.

A turn can end while work it started is still running. A run that starts a batch job launches a background command that exits when the job is done, says that it is waiting, and ends its turn. The exit wakes the session, and a later turn checks the output and writes the report. The Channel receives "Waiting for the batch to complete" and never receives the report. Two of two probe runs with a real model did this (issue #22212). The clearer the launch receipt is about ending the turn, the more often it happens.

## Goals and scope

- The Channel receives the last reply of the run once the work the run started has settled.
- Runs that finish within their first turn behave as before: one message, same id.
- Nothing said about other work in the same session reaches the Channel.

Out of scope: how a model waits, `per_run` tasks (they cannot deliver), prompts submitted with their own delivery target, durable retries, and stopping a run that is waiting.

## Design

### Two messages

If work is still pending when the first turn ends, its reply is delivered at once as the interim message. When the work has settled, the last reply written since then is delivered as the final message. A run sends at most these two. If no later turn wrote a reply, nothing more is sent.

The alternative is to hold the first reply and send one message. It needs a time limit, because a run may start a server that never exits, and a daemon restart while waiting would lose the only message. With two messages the first one is never worse than today, so no limit is needed.

### Which work belongs to a run

Background shells, agents, monitors, workflows and loop wakeups already carry the work chain id of the turn that started them, and turns they wake continue that chain. Each scheduled fire starts a chain of its own, and a user's prompt never joins it. The run is pending while any of these exist for its chain:

- a running background shell, agent, monitor or workflow, or a queued notification from one, by the same check that `per_task` Channel output uses;
- a pending or queued loop wakeup.

A turn's reply counts under the rules the first turn already follows: the turn must end normally, and only its final block without tool calls is used. A turn that failed, was cancelled, or was stopped by loop protection does not count.

The check runs when the session's activity changes and never holds a queue: notifications are not processed while a cron turn is, so waiting inside that turn would block the very turn it waits for.

### Authorization

The daemon accepts one delivery per fire. A scheduled delivery request now may carry `stage`:

| `stage`   | `deliveryId`               | Accepted                                 |
| --------- | -------------------------- | ---------------------------------------- |
| absent    | `<taskId>:<firedAt>`       | once per fire, as before                 |
| `interim` | `<taskId>:<firedAt>`       | once per fire; allows one `final` for it |
| `final`   | `<taskId>:<firedAt>:final` | once, only after `interim` for that fire |

A final message is accepted after a later fire of the same task was delivered, and after a one-shot task is gone. Its targets must equal the task's current targets. Turning delivery off, deleting the task, or changing its targets while the run is waiting stops the final message.

## Limits

- A run that leaves something running for good, such as a server, never settles, so only its first message is delivered, as today.
- Pending state lives in memory. If the session or daemon stops while the run waits, the final message is lost. The work it waits for ends with the session as well.
- A user prompt that interrupts the turn writing the report also stops its delivery.

## Validation and acceptance

- One message, without a stage, when no work outlives the first turn.
- Interim at once, then the last reply once after all work of the run has settled, for a background shell and for a loop wakeup.
- Replies to other work in the session are not delivered; a failed later turn adds nothing.
- The daemon refuses a final message without an interim one, a repeated one, and one with another id, target, session or workspace.
- End to end: a real daemon, a cron fire, a real model and a webhook Channel; the receiver gets both messages.
