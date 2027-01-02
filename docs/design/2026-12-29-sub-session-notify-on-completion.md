# Telling the caller when a background sub-session ends

[English](2026-12-29-sub-session-notify-on-completion.md) | [简体中文](2026-12-29-sub-session-notify-on-completion.zh-CN.md)

## Problem

A session can start work in the background with `create_sub_session` and `completion: "sent"`. If the new sub-session runs in another workspace or on another daemon, or if the call follows up an existing session, the caller gets an automatic turn with the result when the work ends. A new sub-session in the caller's own workspace is the one case that reports nothing.

A caller that hands out several pieces of work in its own repository therefore has to block on `first-turn`, keep calling `wait_sub_sessions`, or wait for a person to say that the work is done.

The 0.x CLI's existing delivery path queues notices behind user turns, retries them, and restores a closed caller. The launcher can use this path for same-workspace launches too.

## Goals and non-goals

Goals:

- A caller using the 0.x CLI can ask to be told when a new background sub-session in its own workspace ends, whether it completes, fails or is cancelled.
- Calls that do not ask behave exactly as they do today.

Non-goals:

- Changing the default of `sent`.
- Waking the caller when a sub-session waits for an approval or an answer. The caller cannot give either, so this stays a signal for the person in Web Shell.
- Combining several notices into one turn.
- Reporting later turns of the sub-session, such as those a person starts in it.
- Telling the caller about a sub-session that was still running when the daemon restarted. See [Limits](#limits).

## Design

### The option

The 0.x CLI's `create_sub_session` tool gets an optional boolean, `notifyOnCompletion`. Leaving it out and setting it to `false` mean the same. The table describes 0.x CLI sessions.

| Call                                                                    | Today                        | With `notifyOnCompletion: true` |
| ----------------------------------------------------------------------- | ---------------------------- | ------------------------------- |
| `sent`, new session in the caller's workspace, with or without worktree | Reports nothing              | Reports back                    |
| `sent` with `sessionId`, another `workspace`, or `daemon`               | Reports back                 | The same, still one notice      |
| `first-turn`, also when `completion` is left out                        | The tool returns the result  | Refused, with the reason        |
| Launch from an approved plan, scheduled run                             | Reports nothing to the model | Cannot set it                   |

The tool description says which launches always report back and which need the option. It also tells the model to end its turn instead of waiting or polling. When the option is set, the tool's result repeats this.

### From the tool to the daemon

The 0.x CLI checks the combination with `completion` and sends the field only when it is `true`. It is part of the input that the Auto mode classifier sees.

The daemon checks it again, because the child is a separate process. It accepts only `true`, only with `sent`, and never on a scheduled run. `bridgeClient.ts` has more than 5,000 lines and must not grow, so the new check goes into a small module, together with the existing checks of `baseSessionId`, `baseRef` and `dependsOnSessionIds`, which move there unchanged.

### In the launcher

`create-sub-session.ts` changes in two conditions:

- The option becomes one more reason to report back. The existing path then does the rest, including the row above the caller's composer and the stored notice.
- The existing check that the caller records its chat also applies, before any session is created. Without recording the caller cannot take the notice, so the launch is refused with the existing message.

### What the caller sees

- **Busy caller:** the notice waits until the running turn ends. If a message from the user is waiting too, it goes first.
- **Several sub-sessions:** each one starts its own turn.
- **Closed caller:** the daemon restores it and then delivers. It does not restore a caller that was archived or deleted.
- **Permissions:** the turn runs in the caller's current approval mode. A notice is not an approval by a person.

These are the rules that launches into other workspaces follow today. This change does not touch them.

## Alternatives considered

- **Always report back for `sent`.** This is more uniform, but every existing fire-and-forget call would gain a turn and its cost. It can be reconsidered once the option has been used in practice.
- **A third `completion` value.** `completion` says when the call returns, and that does not change here. A new value would also have to be handled wherever the code tests for `sent`.
- **Ask the sub-session to report with `send_message`.** This depends on the sub-session remembering to do it. Nothing arrives if it fails or is cancelled.
- **A daemon setting.** Whether a result is needed depends on the task, not on the installation.

## Limits

- **Daemon restart.** The daemon retries a completed result if its saved delivery is still awaiting acknowledgement. If the 0.x CLI already recorded the notice and its turn was still pending, restoring the caller adds it to the context for the next turn. A sub-session still running at restart is listed as `interrupted`.
- **No progress:** after 30 minutes without progress the task is marked as stalled, and after another 30 it is reported as failed, although the sub-session may still be running. Time spent waiting for a person does not count.
- **Waiting as well:** a caller that sets the option and also calls `wait_sub_sessions` can receive the result twice. The tool description advises against it.
- **Repeated turns:** a caller can start new work from a notice, which leads to another notice. The concurrency and depth limits bound the work at any one time, but not the number of turns. The same is possible today with launches into other workspaces.
- **Outgoing limit:** launches that report back count towards the existing limit of 20 active ones per caller, and a launch past it is refused. With the default of 16 concurrent sub-sessions per caller, launches in the caller's own workspace do not reach it by themselves.

## Verification

- **Launcher:** with the option, a new sub-session in the same workspace leads to exactly one notice when it completes, fails or is cancelled, also from a worktree. Without the option there is none. A caller without chat recording is refused before a session exists. A closed caller is restored. With `sessionId` or another `workspace` there is still one notice.
- **Daemon boundary:** `true` is passed on. Any other value, `first-turn`, and a scheduled run are refused. The tests of the moved checks pass without changes.
- **0.x CLI.** The field is sent only when it is `true`, `first-turn` is refused, and the result text mentions the notice only when the option is set.
- **Harness-based CLI.** The tool rejects the option.
- **End to end.** On a real daemon using the 0.x CLI, one session starts two sub-sessions with the option and ends its turn. The user then sends a message whose turn is still running when both end. The user's message is answered first, and each result follows in its own turn.

## Acceptance

- A 0.x CLI session can hand out work in its own workspace, end its turn, and continue on its own when each piece ends.
- Existing calls produce the same requests, notices and turns as before.
- Neither `bridgeClient.ts` nor any other production file over 5,000 lines grows.
- The user guide describes the option, and the open question in the [cross-workspace design](2026-11-16-cross-workspace-sub-sessions.md) points here.
