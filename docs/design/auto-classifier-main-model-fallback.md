# Main-model review when Auto gets no valid fast verdict

[English](auto-classifier-main-model-fallback.md) | [简体中文](auto-classifier-main-model-fallback.zh-CN.md)

## Problem and current behavior

A fast model can finish a request without returning the required `shouldBlock` boolean. Auto already asks a distinct session model for a second opinion on a stage-1 timeout. A malformed response currently sends the same pending action straight to manual confirmation, interrupting even routine tool calls.

## Goals and scope

Keep the pending action in the existing permission flow while a distinct session model gets one opportunity to review it when stage 1 times out or returns a response that fails schema validation. Preserve policy blocks, explicit permission rules, transcript filtering, user cancellation, and the existing manual fallback when no review can complete.

Only the stage-1 deadline and a typed response validation error qualify. API errors, context overflow, prompt-construction failures, and stage-2 failures retain their existing behavior. No user configuration, UI, permission transport, or model-selection setting is added or changed.

## Proposed behavior

| Outcome                                                        | Next action                                                                  |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Fast stage 1 allows                                            | Continue with the existing allow result.                                     |
| Fast stage 1 flags risk                                        | Run the existing stage-2 review.                                             |
| Stage 1 timeout or schema failure, different model identifiers | Ask the session model for one complete independent verdict.                  |
| No fast model, or fast and session identifiers match           | Retain unavailable/manual fallback.                                          |
| Session-model review allows                                    | Resume the original pending action through the existing scheduler.           |
| Session-model review blocks                                    | Apply the existing policy-denial handling and sanitized reason.              |
| Session-model review fails or reaches its deadline             | Retain unavailable/manual fallback.                                          |
| User cancels at any point                                      | Respect cancellation without starting a second review or running the action. |

The classifier discards the invalid response, including any partial verdict. The stateless main-model review receives the same projected transcript, trusted user answers, pending action, and policy as the fast classifier. Assistant prose and tool results are not reintroduced. The session model and conversation are not switched or rewritten.

## Model, prompt, and time budgets

Use the existing side-query model override to select the session model. Compare the configured model identifiers. The fallback uses the existing complete-review response schema, including a boolean verdict and a short block reason. Neutral instructions avoid implying a timeout or a risk finding.

Reuse the configured stage-2 timeout for this complete review, defaulting to 30 seconds. Together with the default 10-second stage-1 budget, this permits approximately 40 seconds of classifier request time when fallback is needed. The review also follows the existing stage-2 thinking setting and 4096-token output budget. It runs as one side-query with one classifier-level attempt, including unattended sessions. Provider SDK transport retries can issue multiple HTTP requests within that deadline.

Use the error type from schema validation to distinguish invalid responses from provider failures, even if their messages match. User cancellation takes precedence. The main review receives a fresh deadline combined with the original user signal, never the expired fast-stage signal. Check fast-stage and fallback-review signals before accepting their results so a late response cannot approve a cancelled or expired action.

## Integration and observability

Implement the behavior inside the shared classifier. CLI scheduling, ACP sessions, and hosted tool turns already consume its allow/block/unavailable contract. Reuse the `main` result stage and report the selected model without changing approval protocol payloads.

Diagnostics identify the stage, model, outcome, and duration. They must not log prompts, tool arguments, user or session identifiers, or model reasoning. Do not persist a recovered fast failure as a denial when the main review succeeds.

## Files affected

- `packages/core/src/permissions/classifier.ts` and its tests cover both fallback triggers and the bounded review.
- `packages/core/src/permissions/classifier-prompts/system-prompt.ts` and its tests keep the full-review instructions neutral.
- `packages/core/src/utils/sideQuery.ts` identifies schema validation failures.
- `docs/users/features/auto-mode.md` explains automatic fallback and remaining manual-confirmation cases.

## Risks and tradeoffs

Fallback adds latency and model cost when the fast stage times out or returns invalid output. Models may share an unhealthy provider or quota, so a second review is not guaranteed to recover. Identifier equality does not resolve every possible provider alias. This change does not reassess completed policy blocks or correct overly conservative classifier policy.

## Validation and acceptance criteria

Use synthetic prompts, model identifiers, commands, and local mock endpoints. Do not commit production logs, customer identifiers, credentials, or conversation content.

Focused tests must cover fallback allow and block, the same projected context, an explicit main-model override, neutral instructions, one bounded attempt, fresh/configured deadlines, identical or missing fast models, missing or ill-typed verdicts, unrelated failures, failed main review, user cancellation, and late results. Existing explicit ask/deny, protected-write, and normal two-stage behavior must remain intact.

Run a deterministic CLI baseline against the global binary, then the same controlled scenario against the built local bundle. After a timeout or malformed response, a valid main allow must execute a harmless local operation exactly once without manual confirmation. Main block and unavailable results must prevent automatic execution. Keep existing manual approval where applicable. Build, typecheck, focused tests, and two clean self-audit passes precede submission.

## Open questions

None for this scope. Separate timeout knobs, provider failover policies, parallel hedged requests, and changes to permission policy remain outside this change.
