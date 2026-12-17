# Answering questions through ACP permissions

[English](2026-12-17-acp-question-choices.md) | [简体中文](2026-12-17-acp-question-choices.zh-CN.md)

## Problem

In [#11361](https://github.com/QwenLM/qwen-code/issues/11361) and
[#21091](https://github.com/QwenLM/qwen-code/issues/21091), Zed receives
questions in raw input and Qwen metadata. A standard ACP client can return
a selected option ID or cancel. Selecting Submit alone gives the model no answer.

## Negotiation and compatibility

The daemon bridge (Web Shell and channels), direct channel bridge and VS Code
connection advertise `clientCapabilities._meta["qwen.structuredQuestions"] = true`.
They retain `_meta.qwenQuestions`, raw input, Submit/Cancel and indexed `answers`,
including custom text. This capability is independent of asynchronous delivery.
Managed Java sessions and non-ACP SDK transports are separate.

Missing or false means standard choices, including for older rich clients.
Omit the raw questionnaire from these permission requests so legacy form
handlers do not intercept them. Clients that can only approve or deny, such
as the voice adapter and external subagent host, must decline questions to
avoid treating approval as a vote for the first choice.

## Interaction

Keep one session permission queue slot and one tool call throughout. Show
each question in order with descriptions and one-time options. Resolve fresh
IDs only against that prompt. For multi-select, show the selection and offer
remaining choices plus Done after the first pick. Selecting every choice
finishes automatically. Join labels in original order with `, `.

Cancel and reply in chat discards all selections. A custom reply requires a
new message and does not resume the call. Abort, invalid IDs and transport
errors stop prompting. A restored pending call starts from the first question.
Only a complete response becomes one internal proceed-once decision with an
indexed answer map for tool execution and trusted-answer recording. Ordinary
permission checks and history storage stay unchanged.

## Acceptance

Verify in Zed and with a standard ACP peer that choosing Blue returns Blue to
the model on the original call. Check multiple questions, multi-select, stale
IDs, cancellation, abort, transport failure, queue ordering, restore and rich
custom replies. Check that approval-only hosts never choose an answer.
