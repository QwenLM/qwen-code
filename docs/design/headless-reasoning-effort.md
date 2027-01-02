# Headless reasoning effort

[English](headless-reasoning-effort.md) | [简体中文](headless-reasoning-effort.zh-CN.md)

## Proposal

[Issue #22667](https://github.com/QwenLM/qwen-code/issues/22667) proposes
`qwen --reasoning-effort low -p "Review this change"`. Today, scripts must
rely on saved preferences or change shared settings. Concurrent runs need
independent choices.

Accept one native tier (`low`, `medium`, `high`, `xhigh`, `max`) with a
prompt, positional query or text stdin, with or without `--model`. Leave
`none`, `default`, interactive mode, ACP and stream-json **input** out of scope.
Omitting the flag preserves existing behavior.

## Selection and dispatch

1. Register the option in `top-level-options.ts` and check argument combinations
   in `parse-arguments.ts`. Authentication can rebuild the generator. Validate
   the route at the end of `validateNonInteractiveAuth`, after `refreshAuth`.
2. Keep the selection on the invocation's `Config`. In `llm-chat.ts`, pass it
   only to main session requests. Leave shared generator defaults, settings
   files and auxiliary requests such as compaction unchanged.
3. Screen fallback routes and check the effective model inside each retry.
   Single-attempt recovery suppresses model redirects. Check system policy
   with native preference keys for the configured model, attempt and destination.
   The flag overrides saved effort and thinking-off preferences, including
   `systemDefaults`, but cannot override system locks or provider disables.
4. Use the native strict resolver for declared and built-in capabilities.
   Reject toggle-only and malformed declarations. A retained valid declaration
   still governs after a rejected reload. Pass the canonical tier through on
   undeclared custom routes, using `reasoning_effort` on generic Chat Completions.
5. Preserve raw controls and compatible siblings. For the same budget field,
   `extra_body` takes precedence over `samplingParams`, then generation defaults.
   Preserve independent budgets, including defaults hidden by saved thinking-off.
   Reject conflicts such as OpenRouter's `reasoning.max_tokens` with an effort.
6. After provider shaping in `openaiContentGenerator/pipeline.ts`, check the
   model, exact tier (`reasoning_effort` or `reasoning.effort`) and effective
   positive budgets before the SDK call. Reject any substitution or loss.

This check covers OpenAI-compatible Chat Completions and Qwen OAuth.
Reject explicit selections on other transports until the client can confirm
their representation. The client cannot verify how a backend uses the tier.

For explicit selections, JSON and stream-json `system/init` messages report
the tier validated at startup as `reasoning_effort`. Request checks run later.
Omitting the flag leaves this field absent.

## Acceptance

Capture requests against an isolated provider. Compare omitted calls with the
base build. Verify exact tiers and budgets, saved preferences, concurrent runs
sharing settings, unchanged files, partial output and schema completion. Check
that invalid and conflicting selections send no inference requests, including
no request to an incompatible fallback after a primary failure. Exercise auth
rebuilds, provider normalization and compaction separately.
