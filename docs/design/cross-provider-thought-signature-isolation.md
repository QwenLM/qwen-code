# Cross-Provider `thoughtSignature` Origin Isolation

[English](cross-provider-thought-signature-isolation.md) | [简体中文](cross-provider-thought-signature-isolation.zh-CN.md)

## Problem

Shared conversation history stores provider-specific opaque reasoning tokens in
the same `Part.thoughtSignature` field across Gemini, Anthropic, OpenAI Chat
Completions, and OpenAI Responses. Previously, outbound converters only filtered
OpenAI Responses JSON payloads (`isResponsesReasoningSignature`), leaving opaque
Anthropic, Gemini, and OpenAI Chat signatures indistinguishable.

When a session switches providers mid-conversation — for example from Anthropic
(`{ text: '', thought: true, thoughtSignature: '<31KB Anthropic signature>' }`)
to Gemini — the foreign signature (and empty thinking block) leaks onto the
target wire. In production, this caused Gemini to emit zero thought tokens across
dozens of consecutive turns, and also inflated cross-provider token estimates in
`isThoughtSignatureSentOnWire`.

## Decision

Record the producing wire family in existing client-side `Part.partMetadata`
under `qwen-code:thought-signature-origin`, with values `'gemini' | 'anthropic'
| 'openai' | 'openai-responses'`, and enforce same-wire compatibility at every
outbound serialization boundary without mutating shared history.

| Wire family (`targetWire`) | Tagged origin forwarded | Foreign signed empty `thought` | Foreign signed visible `thought` | Legacy untagged opaque signature |
| -------------------------- | ----------------------- | ------------------------------ | -------------------------------- | -------------------------------- |
| `gemini`                   | `'gemini'` only         | Drop part (omit turn if empty) | Strip signature, keep text       | Forward (compat)                 |
| `anthropic`                | `'anthropic'` only      | Drop block                     | Strip signature, hand to passes  | Forward (compat)                 |
| `openai`                   | `'openai'` on `fnCall`  | Already omitted (empty text)   | Keep `reasoning_content`, no sig | Forward on `fnCall` (compat)     |
| `openai-responses`         | `'openai-responses'`    | Drop item                      | Degrade to assistant text        | Reject (Responses JSON only)     |

### Lifecycle and consistency

1. **Ingress tagging**: Each content generator/converter attaches
   `qwen-code:thought-signature-origin` when emitting a part with a non-empty
   `thoughtSignature` (`LlmContentGenerator`, `AnthropicContentConverter` /
   `AnthropicContentGenerator`, `OpenAIContentConverter`, and
   `responses-converter`).
2. **History preservation**: `consolidateModelResponseParts`,
   `redactStructuredOutputArgsForRecording`, `preparePortableSession`, and
   restricted read-only tool call reconstruction preserve the origin metadata so
   live history, persisted JSONL transcripts, and portable snapshots retain it.
3. **Outbound wire stripping**: Every outbound converter strips `partMetadata`
   (already guaranteed on all four wires), forwards `thoughtSignature` only when
   `isThoughtSignatureCompatibleWithWire(part, targetWire)` holds, and drops
   empty-text `thought: true` parts whose foreign signature was removed. Shared
   history stays untouched so switching back to the original provider replays
   its signatures cleanly.
4. **Budget alignment**: `isThoughtSignatureSentOnWire` and
   `resolveResponsesReasoningReplay` use the same compatibility check so
   recovery budgeting (`llm-chat-window-budget`) and cold compaction slimming
   (`compactionInputSlimming`) never bill unsent foreign signatures.
5. **Gemini `buildThinkingConfig` alignment**: `LlmContentGenerator` resolves
   `resolveReasoningForModel(this.cliConfig, generation, model)` unconditionally
   whenever `generation` is present (matching the other three content
   generators), so built-in Gemini 4 reasoning defaults apply even without a
   `cliConfig` instance.

### Switching during tool use

Native Anthropic omits known foreign thinking before checking active tool
steps for missing native signatures. Adaptive proxies can still demote a
visible summary to text. Tool calls and results keep their original pairing.

On Gemini 3+ GenerateContent and Gemini 3+ via Chat Completions, a tool result
continues the active turn. Preserve the first call's compatible signature in
each step. If it is unavailable, use Google's
[history transfer marker](https://docs.cloud.google.com/gemini/platform/models/capabilities/thinking/thought-signatures)
(`skip_thought_signature_validator`) on that call in the outgoing request only.
It cannot restore the original reasoning context. Never add it to parallel
siblings or previous turns. If removing a thought-only model turn brings two
user turns together, combine their parts in order. Preserve deliberate media
and reattachment boundaries.

Advisor omits part metadata before quoting the transcript. Token estimates
exclude this metadata. Supervisor ignores the origin alone on a signed
assistant part when determining whether the visible reply was clipped.

## Constraints

- **Backward compatibility**: Pre-upgrade transcripts contain `thoughtSignature`
  without `partMetadata`. Untagged Responses JSON payloads are still identified
  by shape and isolated; untagged opaque signatures remain compatible on
  `gemini`, `anthropic`, and `openai` (for `functionCall`) so single-provider
  sessions continue replaying without migration.
- **No wire leakage**: `partMetadata` never leaves the process on any provider
  wire.
- **No history mutation**: Outbound converters always operate on copies; the
  underlying history retains original signatures and origin markers for future
  switches back to the original provider.
- **No new settings or transcript migration**: Uses existing `Part.partMetadata`
  bookkeeping only.
- **Scope**: The 0.x client uses these converters. The new child depends on
  upstream Harness for signature storage and replay. Its
  [follow-up](https://github.com/QwenLM/qwen-code/pull/23840#discussion_r5122368156)
  requires carrying the originating transport through Harness transcripts and
  checking it in the Gemini and Messages request factories.

## Validation and acceptance

- Unit tests cover `thoughtUtils` origin helpers, full 4×4 wire compatibility
  matrix, mistagged Responses JSON defense-in-depth, and legacy untagged
  backward compatibility.
- Converter tests verify ingress tagging and outbound isolation across
  Anthropic→Gemini, Gemini→Anthropic, OpenAI Chat↔Gemini/Anthropic, and
  Responses↔Gemini/Anthropic, including empty-text signature blocks, lone
  empty-thought turns, visible thought text preservation, and history
  immutability.
- `LlmChat` end-to-end test verifies streaming signature consolidation,
  `recordAssistantTurn` persistence, Anthropic→Gemini→Anthropic round-trip
  replay, `isThoughtSignatureSentOnWire` / recovery budgeting / cold slimming
  alignment, and portable session preservation.
- Config switch and `LlmContentGenerator` tests verify `anthropic` →
  `gemini-4-neon-xhigh` reasoning handoff and `buildThinkingConfig` behavior.
- Exercise active and completed tool steps, including parallel calls, native
  validation, cancellation between prompts, Advisor input, Supervisor
  follow-up eligibility, and restricted read-only tool replay.
