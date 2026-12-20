# Configurable mid-stream retry budget

[English](stream-retry-budget.md) | [简体中文](stream-retry-budget.zh-CN.md)

## Problem and goal

A request that fails before its stream is established is retried with a seven-attempt exponential ladder (#7898). A stream that is cut while it is being read — a gateway closing a long-lived connection (#7832) — is recovered by a separate loop whose budget is fixed in the code: two replays, three continuations, and a wait of one second times the attempt number. An operator whose gateway cuts long agentic turns more often than that cannot raise the budget, and the linear wait is not the policy the establishment path uses (#21400, requests 1 and 3). The goal is to make that budget and its delays configurable per model, without changing what a session gets when it configures nothing.

## Proposed change

Four optional keys join `retryInitialDelayMs` and `retryMaxDelayMs` in `model.generationConfig` and in a model's `generationConfig` under `modelProviders`: `streamReplayMaxRetries`, `streamContinuationMaxRetries`, `streamRetryInitialDelayMs` and `streamRetryMaxDelayMs`. They are declared on `ContentGeneratorConfig`, listed in `MODEL_GENERATION_CONFIG_FIELDS` — which is what carries a provider entry's value ahead of the session's, attributes its source and clears it when the provider is switched — and honored by the Qwen Subscription branch, which lists the retry keys explicitly. The settings schema and the generated editor schema describe them.

The retry module beside it, `llm-chat-retry.ts`, which already carries the rate-limit retry keys per route, holds the budget a route gets when it sets none of them — today's values, plus a cap of 30,000 ms, the establishment path's — and resolves the budget of the route in use. The two recovery branches in `llm-chat.ts` read that instead of the fixed object: a replay is admitted while the replay count is under `streamReplayMaxRetries`, a continuation while the continuation count is under `streamContinuationMaxRetries`, and each waits `streamRetryDelayMs(attempt)`: exponential from the initial delay, capped, with the ±30% jitter `getRetryDelayMs` already applies for the establishment path. The diagnostics log the resolved budget.

With the defaults the steps are 1 s and 2 s before a replay, the same as before, and 1 s, 2 s and 4 s before a continuation, where the linear steps were 1 s, 2 s and 3 s. Request 2 of the issue — replaying a cut that landed after a function-call chunk — is not part of this change: it needs the consumer to buffer and retract delivered calls, which only the ACP session and the hosted harness do.

## Scope and consumers

The stall-retry budget stays fixed: it is a guard against retrying the same stalled tool call over and over, not a budget to size. The admission rules do not change — what may be replayed, what may be continued and which error classes qualify are decided exactly as before; only the count and the wait are configurable. A value of `0` turns a path off.

The keys are read from the route in use when the cut happens, so a provider entry's values govern that provider's streams, and a route change during a turn takes the next route's values. Outside the two recovery branches nothing reads them: the rate-limit ladder keeps `maxRetries`, `retryInitialDelayMs` and `retryMaxDelayMs`, and the invalid-stream budget for empty or malformed output is untouched.

## Validation and acceptance

A route that configures nothing keeps today's behavior: two replays, three continuations, and waits within a jittered 1 s and 2 s before a replay. A route that sets `streamReplayMaxRetries` to `0`, `1` or `4` gets exactly that many replays before the cut propagates, and one that sets `streamContinuationMaxRetries` to `0` or `1` exactly that many continuations; the "not taken" diagnostic reports the route's budget. With the initial delay at 1,000 ms and the cap at 2,000 ms, the logged waits are 1,150 ms, 2,000 ms and then 2,000 ms for every later step, at a jitter of +15%. The resolver takes what the route sets and leaves the rest at the built-in values, and the model resolver carries the four keys from the session's settings and lets a provider entry win over them.

Focused tests cover each of these: the resolver and the delay schedule in `llm-chat-retry.test.ts`, the recovery branches through `LlmChat` in `llm-chat.retry-backoff.test.ts`, and the field plumbing in `modelConfigResolver.test.ts`. An end-to-end session against a gateway that cuts streams was not run; the branch tests drive the real recovery loop with a socket-cut error.

## Status and open questions

The feature is implemented and covered by the tests above; the review of the PR decides whether the names and the defaults stand. Left open: request 2 of #21400, and whether the stall-retry budget should ever be configurable.
