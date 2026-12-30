# Asking questions while a Web Shell turn runs

[English](2026-12-14-async-user-questions.md) | [简体中文](2026-12-14-async-user-questions.zh-CN.md)

## Problem and scope

`ask_user_question` gets its answer through permission confirmation. The next
model request waits even when work such as inspecting a schema can proceed.
Let a foreground Web Shell user clarify a choice while that work runs. Keep
blocking questions, Plan, permission decisions, other clients, agents and
unattended turns on their existing paths.

## Design

- When the daemon advertises `session_async_user_questions`, Web Shell opts
  in per prompt with `_meta["qwen.asyncUserQuestions"]`.
  The daemon bridge and ACP session limit the offer to an attached interactive
  client and a compatible host. Omitted support on either side leaves the old
  behavior. A workspace denial of `ask_user_question` applies to this path too.
- In core, `ask_user_question_async` accepts the existing question shape. Its
  only result is publication. The model can do independent work and must defer
  decisions that depend on the answer. The tool never grants permission.
- Web Shell renders a separate card from a completed main tool call, leaving
  the composer and draft available. Associate each answer with `toolUseId` and
  `questionIndex` in an `<ask_user_reply>` user message. Omit the question
  text and escape `<` in JSON as `\u003c`. The model receives the answer,
  but AUTO permission checks omit it because options can be model-authored.
  A queued answer can be removed to reopen the card. Disable inline
  editing so the answer cannot overwrite the composer draft. Use transcript
  and queue state to recover after reload and avoid duplicate submissions.
- Use normal mid-turn enqueue. The next model step sees tool results and user
  input together. If the turn settles first, the existing queue promotes the
  message. On an idle rejection use normal prompt admission. Do not interrupt a
  running tool just to deliver an answer.
- When only dependent work remains, `wait_for_user_input` can wait up to 30
  seconds for queued input. The bridge observes the owning queue without
  consuming it. Cancellation and timeout never imply an answer. No provider
  changes, persistent question service or second agent are required.

## Validation

Check schema visibility, denial, publication, queue ownership, early and late
input, cancellation, timeout, replay, duplicate clicks and blocking approvals.
With a scripted provider, publish a question, read a shared file before the
answer, then select a different file based on the submitted answer. Verify a
single foreground prompt and exactly one answer in the model history.

## Open questions

None for Web Shell. Other clients can adopt the protocol independently.
