# Qwen4 Max response style

[English](qwen4-max-plain-responses.md) | [简体中文](qwen4-max-plain-responses.zh-CN.md)

## Problem

Qwen4 Max sometimes uses figurative language in technical answers and progress updates. Describing what happened in concrete terms makes those responses easier to read.

## Design

Add a line under **Tone and Style** in the built-in main-session system prompt in `packages/core/src/core/prompts.ts`. Apply it only when the effective request model is exactly `qwen4-max`, case-insensitively. Ask the model to describe the actual behavior, cause, or result in plain technical language. Allow figurative language when the user requests it or the requested genre calls for it.

Use the existing request-time model resolution so the line follows the model across switches and fallbacks. When a fork reuses the main session's prompt with another model, remove the style line and retain the shared conversation context. Complete system prompt overrides continue to replace the built-in prompt. The experiment targets the standard `qwen` CLI.

## Verification

Check prompt assembly for `qwen4-max`, other model IDs, complete overrides, and forks using another route. Compare live answers with the same CLI revision, model route, and questions on both sides. Look for fewer unsolicited figures of speech, accurate technical details, and a valid analogy when the user asks for one.
