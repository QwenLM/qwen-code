# AskUser lifecycle interruption recovery

[English](ask-user-interrupt-recovery.md) | [简体中文](ask-user-interrupt-recovery.zh-CN.md)

## Problem and ownership

Issue [#19105](https://github.com/QwenLM/qwen-code/issues/19105) concerns an
unanswered `ask_user_question` being persisted as user cancellation when a host
calls SDK `interrupt()` for lifecycle cleanup. ACP already distinguishes that
intent from user Stop through `cancel()`, and opt-in question restoration already
exists on session load/resume. Persisting the synthetic decline removes the
unanswered tail that restoration needs. This is an ACP persistence problem, not
a request for Web Shell auto-continuation or a new host transport.

## Persistence rule

With `restoreAskUserQuestion` enabled, lifecycle prompt interruption or session
disposal leaves an eligible pure question batch with cancelled results unanswered
on disk. Reuse the existing restoration eligibility check. Answers to sibling
questions in the same batch also remain unrecorded: a trailing user result would
make that whole batch unrestorable. Explicit Stop takes precedence, including a
Stop following interruption on the same prompt's admission signal. Other tools,
mixed batches and the disabled option keep their existing behavior.

A deliberate question rejection takes precedence over subsequent lifecycle
interruption. Each executor captures that decision before awaiting confirmation
or notification delivery; a rejected sibling makes the complete batch durable.
Unattended permission timeout and session closure are not deliberate rejections.
Orderly daemon shutdown can resolve a question with `session_closed` before the
native prompt signal is aborted. Capture that closure before asynchronous work
and apply the same pure-batch preservation policy without requiring the abort
first. This does not extend fresh-question restoration to ordinary timeouts.
The markers are internal batch state and are not added to transcript metadata.

Explicit client `close()` remains terminal, just like user Stop. Before native
close begins, the bridge cancels ordinary turn permissions as `agent_cancelled`
when the effective close intent is `user`, then forgets the session's remaining
permissions. Detached workflow approvals retain their existing `session_closed`
cleanup. A workspace-runtime stop keeps lifecycle intent even if a caller also
supplies `user`. Idle-only close must not cancel pending work. No transport or
public API is added; existing permission reasons carry the distinction to ACP.

Both legacy and shared ACP executors enforce the same policy. The shared loop
uses existing deferred recording callbacks only when restoration is enabled, and
ACP commits them after cancellation settles. The cancellation-deadline fallback
uses the same eligibility and rejection checks. Keep current cancellation waiting
and restored-question timeout behavior. No SDK signature, daemon route, storage
schema or default option changes are needed.

## Verification and scope

Focused regressions cover initial and restored questions, lifecycle interruption
and disposal, closure before abort, explicit client close, user Stop, rejection
racing confirmation or notification, escalation from interruption to Stop,
restored-question timeout followed by Stop, sibling questions, mixed batches,
disabled restoration and shared-loop deadline recording. Cover legacy, unified
and event-bus paths and the bridge's close-intent propagation.

A deterministic model fixture with real Serve, ACP workers, official storage and
SDK calls must verify cold process restart and identified-client load, no task or
model advancement before answering, repeated restart, and answer delivery to the
original tool call followed by the original task's continuation without a second
user submission. Explicit Stop and rejection must remain terminal after restart.
Also shut down Serve normally while a question is pending, without first calling
`interrupt()`, and verify cold restoration and original-task continuation. Client
`close()` must stay terminal, including if its permission response arrives before
the native close gate.
Source and local fixture checks do not establish real-model, UI, installer or
Windows/Linux acceptance. Client display and execution adoption remain the
client's responsibility.
