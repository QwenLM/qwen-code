# Inbox M6: triage response metadata

[English](inbox-m6-triage-usage.md) | [简体中文](inbox-m6-triage-usage.zh-CN.md)

## Scope

`conversation-model.ts` extracts sanitized triage usage metadata via `completeInboxDecisionWithUsage`, returning `{ text, metadata }` from one validated response (preserving Anthropic thinking text extraction and explicit HTTP model route boundaries). `completeInboxDecision` remains a pure text wrapper. `sanitizeInboxDecisionUsage` and `inboxDecisionUsageSchema` let observe-mode planning in `case-plan.ts` optionally carry sanitized usage into M7 observations without changing non-observe planning, execution, episodes, replay, configuration, SDK, UI or requests.

## Evidence and limits

Keep `configuredModel` separate from `responseModel` (`model`, or Gemini `modelVersion`). Accept only bounded model identifiers, never `inbox-http:` route IDs, route keys, credentials, endpoints, messages, thinking content, `reason` or raw responses in metadata. Provider labels are not verified identities. Do not infer effort, price or missing counts.

`inputTokens` includes cache. `cacheReadTokens` and `cacheCreationTokens` are breakdowns, not additions, and `cacheReadTokens + cacheCreationTokens` must not exceed `inputTokens`. OpenAI uses prompt/completion and nested cached tokens; Gemini uses prompt/candidates and cached content. Anthropic uses Core normalization: sum ordinary input, reads and writes once; without a creation field, a read fitting inside input is treated as already included for compatible proxies. `outputTokens` does not add separate reasoning counts.

## Acceptance

Mock fetch in `conversation-model.test.ts` for all three protocols, including completed Anthropic thinking replies and explicit HTTP routes. Check model separation, zero versus absent, cache arithmetic, redaction and the text wrapper. Drop malformed usage as a group without losing valid text; reject invalid stops as before. Non-observe attribution and ledger billing remain separate.
