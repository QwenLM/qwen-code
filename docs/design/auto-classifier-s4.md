# Auto Mode classifier recovery

[English](auto-classifier-s4.md) | [简体中文](auto-classifier-s4.zh-CN.md)

## Problem and scope

`recordFallbackApprove` clears consecutive denial counters. Allowing one action does not prove that the service recovered, yet each subsequent review can incur another full timeout. Keep denial limits, manual retries, hard rules and non-interactive refusal intact. No UI, protocol, metrics, settings or background traffic changes. Scope is the `evaluateAutoMode` path used by the CLI and ACP scheduler; hosted `qwen serve` AUTO classifier call sites call `classifyAction` directly (with a per-fire Config for loop wakeup) and are not paced here.

## Design

- `config/config.ts` owns one transient `permissions/classifier-health.ts` state per active session, approval revision and model configuration (main and fast routing). Rebuilding with an unchanged route preserves state; changing any scoped input replaces it, and old completions cannot update the new scope.
- `permissions/classifier.ts` distinguishes final service failures (including deadlines and invalid replies) from cancellation, prompt construction and context overflow. Count one failed review, not attempts. A valid allow or block proves availability; human decisions and local shortcuts do not.
- In `permissions/autoMode.ts`, after existing gates, two successive service failures open a 30 s cooldown. Return the existing `classifier_unavailable` manual fallback without recording another failed request. Existing denial gates still take priority, even after cooldown.
- Admit one ordinary pending review after expiry. On failure double the delay up to 300 s; on cancellation or local failure release the slot without extending the delay. Stop all outstanding reviews from updating health state when the pause opens. Otherwise compare overlapping successes and failures by dispatch order: ignore failures that predate a newer success, and do not let a success that predates a newer failure clear it. Never infer approval from health.

## Acceptance and open questions

Check request counts with repeated Allow once, concurrent and stale completions, scope changes, cancellation, recovery and non-interactive refusal. Cover the transitions with core tests and document them in `docs/users/features/auto-mode.md`. No open configuration decisions.
