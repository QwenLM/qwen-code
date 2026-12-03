# Tool results after user cancellation

[简体中文](2026-11-03-tool-result-admission.zh-CN.md)

## Scope and behavior

In ordinary local Serve/ACP and Ink sessions, a user can cancel a turn
after a tool finishes but before the client dispatches its result to the
model. The completed result remains visible in the conversation record.
Subsequent model requests in the same process or after reopening the session
pair that tool call with a cancellation response. Results from normal
completion and results already dispatched before cancellation stay in model
history.

[#15595](https://github.com/QwenLM/qwen-code/issues/15595) originally reported
a tool result withheld by `UserPromptSubmit`. After
[#18266](https://github.com/QwenLM/qwen-code/pull/18266), the hook runs for
fresh user input and skips tool-result turns. Explicit user cancellation
before dispatch is the remaining case reproduced on main.

## Cancellation and recovery

- Serve/ACP binds the direct Stop notification and the daemon's acknowledged
  cancellation request to the active prompt they target. The tool executor's
  permission cancellation and interruptions from other sources keep their
  existing handling. Ink binds explicit cancellation to its continuation
  controller and excludes quiet Mod aborts.
- For an unsent continuation, the recorder appends a
  `tool_results_withheld` entry keyed by tool-call IDs. The original tool
  completion stays available for display. Live history uses a cancellation
  response for each affected call. The full and selective transcript readers
  apply the same replacement when they rebuild model history. A reused ID in
  a newer call cannot mask an older round's delivered result.
- Ink also observes the existing dispatch callback for a continuation that
  has entered the model sender. Dispatch is the client's handoff to the
  provider transport. The callback gives no assurance of provider receipt or
  acknowledgement. Release of a completed tool batch alone does not establish
  that the result was dispatched.

## Compatibility and limits

Historical records without an applicable cancellation entry keep their
existing interpretation. The cancellation entry uses the regular transcript
writer. If the process stops before the entry reaches disk, or the write
fails, a later restore may still read the original result. This version
does not introduce crash-atomic recording or a new filesystem durability
guarantee.

The verified scope is ordinary local Serve/ACP and Ink. OpenTUI,
Hosted/Managed sessions, and Goal-specific cancellation remain outside this
change.

## Verification

Use a loopback model and a temporary workspace. In one tool batch, read a
file with a fixed marker and hold a second tool until the test releases it.
After the read completes, cancel the turn before the second tool finishes.
The next model request, both in the existing process and after reload,
should contain no copy of the marker. The original read remains visible,
and the affected calls stay paired. Complete the same batch normally, or
cancel only after the endpoint receives the result, and check that the
next request contains the marker once. A separate post-dispatch process
interruption checks retention in the restarted session and isolation from
a new session.
