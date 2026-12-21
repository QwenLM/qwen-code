# Answering questions through ACP permissions

[English](2026-12-17-acp-question-choices.md) | [简体中文](2026-12-17-acp-question-choices.zh-CN.md)

## Problem

In [#11361](https://github.com/QwenLM/qwen-code/issues/11361) and
[#21091](https://github.com/QwenLM/qwen-code/issues/21091), Zed received
questions in raw input and Qwen metadata. A permission response can return
a selected option ID or cancel. Selecting Submit alone gives the model no answer.

## Negotiation and compatibility

This design supersedes the permission fallback and rich-client detection
rules in the [native ACP forms design](acp-ask-user-elicitation.md).

The daemon bridge (Web Shell and channels), direct channel bridge and VS Code
connection advertise `clientCapabilities._meta["qwen.structuredQuestions"] = true`.
They retain `_meta.qwenQuestions`, raw input, Submit/Cancel and indexed `answers`,
including custom text. This capability is independent of asynchronous delivery.
Managed Java sessions and non-ACP SDK transports are separate.

For other clients, native ACP forms take precedence over permission buttons.
Clients advertising `elicitation.form`
can answer multiple questions or make multiple selections in one request.
A decline, cancellation or abort ends the interaction. If the client lacks
form support or the RPC fails without an abort, use the permission fallback.

Omit raw question data from these fallback requests so older form handlers
do not intercept them. Keep the interaction marker so approval-only hosts
(Qwen Live and the external subagent host) can decline questions without
picking the first answer. Qwen Live leaves questions in adopted daemon
sessions and turns from other clients for their original UI to answer.

## Interaction

Every question permission request includes the questions, option labels
and descriptions in `toolCall.content`. As in native forms, the text shows
each label once and marks recommended options. A standard client also sees
instructions to cancel and reply in a new chat message. Cancellation submits
no answers.

For one single-select question, offer one `allow_once` option per label
and a `reject_once` option named **Cancel (reply in chat)**. The core tool
defaults an omitted `multiSelect` to false. Match the selected ID against the
options offered for this request. Only a question can turn a matching choice
into a one-time confirmation. Pass the same indexed answer (for example,
`{ "0": "Blue" }`) to tool confirmation and trusted-answer recording.

For multiple questions or a multi-select question, show all choices with only
the chat fallback. Keep one permission request per call. This change keeps
the current ACP SDK and restore behavior.

## Acceptance

Verify that Qwen forms take precedence when both capabilities are present.
Check that native forms deliver all answers once. Simulate a missing RPC
and check the fallback in direct sessions, batches and nested agents.
Check that choosing Blue returns Blue once on the original call, while
stale IDs, ordinary approvals and cancellations supply no answer. Check
the chat fallback for both complex cases, custom text and multiple answers
on rich clients, and refusal on approval-only hosts.
