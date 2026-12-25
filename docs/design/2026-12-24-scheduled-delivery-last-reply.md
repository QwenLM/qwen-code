# Delivering the later replies of a scheduled run

[English](2026-12-24-scheduled-delivery-last-reply.md) | [简体中文](2026-12-24-scheduled-delivery-last-reply.zh-CN.md)

## Problem

A persistent scheduled task can deliver its result to a Channel. The daemon session submits the final reply of the turn the schedule started, as soon as that turn ends.

A turn can end while work it started is still running. A run that starts a batch job launches a background command that exits when the job is done, says that it is waiting, and ends its turn. The exit wakes the session, and a later turn checks the output and writes the report. The Channel receives "Waiting for the batch to complete" and never receives the report. Two of two probe runs with a real model did this (issue #22212). The clearer the launch receipt is about ending the turn, the more often it happens.

## Goals and scope

- The Channel receives the report a run writes after its first turn, once the work the run started has settled.
- Runs that finish within their first turn behave as before: one message, same id.
- Nothing said about other work in the same session reaches the Channel.

Out of scope: how a model waits, `per_run` tasks (they cannot deliver), prompts submitted with their own delivery target, durable retries, and stopping a run that is waiting.

## Design

### Two messages

If work is still pending when the first turn ends, its reply is delivered at once as the interim message. When the work has settled, the replies written since then are delivered together as the final message, in order. A run sends at most these two. If no later turn wrote a reply, nothing more is sent.

The final message is not only the last reply, because the report is not always last. A run that has reported can still get a notice, for example about a timer it stopped or a wait that ran out, and the turn this starts ends with a short remark. Sending only that remark would lose the report. If the replies exceed the delivery size limit, the oldest text is dropped, so the end of the run is kept.

The checks of a recurring job are the exception. A run can watch its work with a job that fires every few minutes, and each check that finds the work unfinished ends with a line of progress. While the job stays scheduled, the reply of its next check replaces that of the previous one. The check that ends the job replaces nothing, because a run may write its report in one check and stop the job only in the next. The final message therefore carries at most one line of progress for each job before the report.

WeCom and Feishu webhooks also enforce destination-specific byte limits. Before sending, the worker drops whole replies from the start until the remaining replies fit. A Generic Webhook receiver can enforce its own limit. If it explicitly returns HTTP 413 for a combined message, the worker makes one further attempt with the last reply by itself. Other destinations still receive the combined message if they accept it.

The alternative is to hold the first reply and send one message. It needs a time limit, because a run may start a server that never exits, and a daemon restart while waiting would lose the only message. With two messages the first one is never worse than today, so no limit is needed.

### Which work belongs to a run

Background shells, agents, monitors, workflows and loop wakeups already carry the work chain id of the turn that started them, and turns they wake continue that chain. Each scheduled fire starts a chain of its own, and a user's prompt never joins it. The run is pending while any of these exist for its chain:

- a running background shell, agent, monitor or workflow, or a queued notification from one, by the same check that `per_task` Channel output uses;
- a pending or queued loop wakeup;
- a session-only job the run created with `cron_create`, recurring or one-shot, until it is deleted, expires or has fired for the last time. The bundled loop skill uses such a job when it is given a fixed interval.

A check fired by such a job continues the run's chain only while the run still owes its final message. In every other case, such as a loop the user started in the conversation, a check stays a turn of its own, as before. A durable job never belongs to a run: it outlives the run and can fire in another session.

A turn's reply counts under the rules the first turn already follows: the turn must end normally, and only its final block without tool calls is used. A turn that failed, was cancelled, or was stopped by loop protection does not count.

The check runs when the session's activity changes and never holds a queue: notifications are not processed while a cron turn is, so waiting inside that turn would block the very turn it waits for.

### Authorization

The daemon accepts one delivery per fire. A scheduled delivery request now may carry `stage`:

| `stage`   | `deliveryId`               | Accepted                                 |
| --------- | -------------------------- | ---------------------------------------- |
| absent    | `<taskId>:<firedAt>`       | once per fire, as before                 |
| `interim` | `<taskId>:<firedAt>`       | once per fire; allows one `final` for it |
| `final`   | `<taskId>:<firedAt>:final` | once, only after `interim` for that fire |

A final message is accepted after a later fire of the same task was delivered, and after a one-shot task is gone. Turning delivery off, deleting the task, or changing its targets while the run is waiting stops the final message.

The daemon's own registration of the task cannot decide this. Another daemon or a tool may have edited or deleted the task since, and a registration follows only on the next refresh. Every final message is therefore judged by the saved schedule at the moment it arrives:

- The task is there: the message's targets must equal its current targets, in any order.
- The task is gone: the scheduler must have removed it itself, because it was a one-shot that fired or because it expired, with the same targets. The scheduler records each such removal together with a hash of the targets. A task a user deleted leaves no such record, and a deletion recorded after the scheduler's removal overrides it, because the two can race.

The kind of task, the kind it was registered as, and the order of edits and fires do not matter.

## Limits

- A run that leaves something running for good, such as a server, never settles, so only its first message is delivered, as today.
- A recurring job that is never deleted keeps its run open until the job expires, after 7 days by default. A report written meanwhile, for example after a background command finished, waits until then. The run's first message is not affected.
- The daemon keeps the session of a scheduled task alive while the task exists. A one-shot task is gone once it has fired, so its session can be closed after 30 idle minutes, and a recurring job with a longer interval ends with it.
- Pending state lives in memory. If the session or daemon stops while the run waits, the final message is lost. The work it waits for ends with the session as well.
- A user prompt that interrupts the turn writing the report also stops its delivery.

## Validation and acceptance

- One message, without a stage, when no work outlives the first turn.
- Interim at once, then the later replies in one message after all work of the run has settled, for a background shell, a loop wakeup and a recurring job.
- Of the checks of a recurring job, the final message carries the last progress and the report. A report written one check before the job is deleted is kept.
- Checks of a job that no waiting run created are not delivered and start their own chain.
- A report stays in the final message when a later notice of the same run produces another reply.
- Later replies above the size limit lose their oldest text, not their newest.
- When a combined message exceeds a WeCom or Feishu webhook limit, the replies that fit after dropping the earliest replies are delivered together once.
- After a Generic Webhook receiver returns HTTP 413 for a combined message, the last reply is attempted once by itself.
- Replies to other work in the session are not delivered; a failed later turn adds nothing.
- The daemon refuses a final message without an interim one, a repeated one, and one with another id, target, session or workspace.
- After edits by another daemon that this one has not seen, including a change between one-shot and recurring, a final message reaches only the current targets, and is not lost when the scheduler removed the task.
- A deletion that lands just after the scheduler removed the task still stops the final message.
- End to end: a real daemon, a cron fire, a real model and a webhook Channel; the receiver gets both messages, also when the run waits with the loop skill at a fixed interval.
