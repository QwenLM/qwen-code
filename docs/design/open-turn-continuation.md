# Continue an assistant reply after a length cutoff

[English](open-turn-continuation.md) | [简体中文](open-turn-continuation.zh-CN.md)

## Scope

After `MAX_TOKENS`, restarting can discard useful text and a user prompt can
make the model repeat it. For [#23558](https://github.com/QwenLM/qwen-code/issues/23558),
keep visible text on an explicitly enabled private Chat Completions route.
Keep existing limits on recovery attempts and user overrides. Leave tool calls,
thinking-only cutoffs, dropped streams and other routes on their existing paths.

## Design

`ModelCapabilities.openTurnContinuation` requires an exact model and endpoint
match. A server can silently ignore unknown flags, so a private URL alone is
insufficient. `LlmChat` keeps the assistant turn open. The OpenAI pipeline sets
`continue_final_message: true` and `add_generation_prompt: false` only for
that request. Append the returned text literally. Defer the transcript write
until the turn ends so it matches history, including after cancellation.
A process crash before that write can lose the partial answer.

## Verification

Check repeated text and indentation across two cuts, a single recorded reply,
and unchanged ordinary requests. HTTP 400 or 422 before streaming should retry
with the existing user prompt and disable prefill for that endpoint for the
session. Context overflow must leave the capability enabled. Recovery after
a dropped stream remains a separate question.
