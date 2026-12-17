# Headless terminal reasons

[English](2026-12-12-headless-terminal-reason.md) | [简体中文](2026-12-12-headless-terminal-reason.zh-CN.md)

## Contract

For #20160 (C32 in #17284), the headless CLI adds an optional string `terminal_reason` to JSON and stream-json turn results. Existing `subtype`, `is_error`, output text, exit codes and assistant-message `stop_reason` keep their meanings. TypeScript, Python and Java callers must allow missing and unfamiliar values. No result is synthesized for commands or exit paths that do not emit one.

## Classification

Use the terminal decision of the round that delivered the result text, including `hook_stopped`, `tool_ended_turn`, `session_token_limit` and `user_prompt_blocked`. For a completed round, SAFETY, RECITATION, BLOCKLIST, PROHIBITED_CONTENT, SPII, IMAGE_SAFETY, IMAGE_RECITATION, IMAGE_PROHIBITED_CONTENT and IMAGE_OTHER report `model_refusal` even when the provider returned partial text. MAX_TOKENS reports `max_tokens`. Other finishes report `completed`. Discard intermediate attempts on retry or fallback. A structured submission completes the task. Loop detection and duplicate provider calls both report `loop_detected`.

Classify terminal provider errors (whether delivered as stream error events or thrown directly) before formatting. Context overflow reports `prompt_too_long`, other provider API errors report `api_error`, and a failure with no provider reason reports `execution_error`. Budget exhaustion reports `budget_exceeded` and cancellation reports `cancelled`; both take priority. A missing structured submission reports `structured_output_missing`. These reasons explain the outcome without changing recovery or retry policy.

## Verification

Compare normal completion, a stopped tool batch, a safety finish, a context rejection and a rate limit. Each run must preserve the existing result count, error flag and text while allowing an SDK reader to identify the cause.
