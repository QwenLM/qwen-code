# Inbox M6: triage response metadata

[English](inbox-m6-triage-usage.md) | [简体中文](inbox-m6-triage-usage.zh-CN.md)

## Scope

`conversation-model.ts` extracts sanitized triage usage metadata via `completeInboxDecisionWithUsage`, returning `{ text, metadata }` from one validated response (preserving Anthropic thinking text extraction and explicit HTTP model route boundaries). `completeInboxDecision` remains a pure text wrapper. `sanitizeInboxDecisionUsage` and `inboxDecisionUsageSchema` let observe-mode planning in `case-plan.ts` optionally carry sanitized usage into M7 observations without changing non-observe planning, execution, episodes, replay, configuration, SDK, UI or requests.

## Evidence and limits

Keep `configuredModel` separate from `responseModel` (`model`, or Gemini `modelVersion`). Accept only bounded model identifiers, never `inbox-http:` route IDs, route keys, credentials, endpoints, messages, thinking content, `reason` or raw responses in metadata. Provider labels are not verified identities. Do not infer effort, price or missing counts.

`inputTokens` includes cache. `cacheReadTokens` and `cacheCreationTokens` are breakdowns, not additions, are retained only when `inputTokens` is present, and `cacheReadTokens + cacheCreationTokens` must not exceed `inputTokens`. OpenAI uses prompt/completion and nested cached tokens; Gemini uses prompt/candidates, cached content and separate thoughts. When Gemini reports a positive `totalTokenCount` and `promptTokenCount`, `totalTokenCount - promptTokenCount` is used when neither candidate nor thought counts are reported, and otherwise decides only when it lies between `candidatesTokenCount` and `candidatesTokenCount + thoughtsTokenCount`; when candidate or thought counts are reported and the difference is out of band, output tokens are `candidatesTokenCount + thoughtsTokenCount`, so reasoning is counted once and malformed totals cannot invent output. Anthropic uses Core normalization: sum ordinary input, reads and writes once; without a creation field, a read fitting inside input is treated as already included for compatible proxies. OpenAI completion tokens and Anthropic output tokens already include reasoning, so `outputTokens` includes reasoning once across protocols. Optional provider counters and nested cache details accept either absent or `null` as absent.

## Acceptance

Mock fetch in `conversation-model.test.ts` and `conversation-model.usage.test.ts` for all three protocols, including completed Anthropic thinking replies, Gemini separate thoughts with and without totals, nullable optional counters, and explicit HTTP routes. Check model separation, zero versus absent, cache arithmetic, redaction and the text wrapper. Drop malformed usage as a group without losing valid text; reject invalid stops as before. Non-observe attribution and ledger billing remain separate.
