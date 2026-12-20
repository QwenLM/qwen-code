# ACP Form Elicitation for `ask_user_question`

[English](acp-ask-user-elicitation.md) | [简体中文](acp-ask-user-elicitation.zh-CN.md)

## Scope

Add standard ACP form elicitation (`elicitation/create` with `mode: 'form'`)
for `ask_user_question` in `packages/cli/src/acp-integration/`, covering the
primary `Session` tool path, shared-loop `acp-tool-batch`, and nested
`SubAgentTracker` approvals. Leave the degraded `session/request_permission`
fallback (#11361) and Qwen rich clients unchanged.

## Capability Hierarchy & Fallback

1. **Qwen rich clients** advertising
   `clientCapabilities._meta['qwen.structuredQuestions'] === true` (and
   existing Qwen clients that do not advertise `clientCapabilities.elicitation`)
   stay on the existing `session/request_permission` (`_meta.qwenQuestions` +
   `answers`) flow.
2. **Standard ACP clients** advertising form elicitation
   (`clientCapabilities.elicitation.form`, or `clientCapabilities.elicitation`
   with neither `form: null` nor `url`) receive a single `elicitation/create`
   form request via `unstable_createElicitation`:
   - Single-select questions map to `type: 'string'` with `oneOf`.
   - `multiSelect: true` questions map to `type: 'array'` with `items.anyOf`.
   - Multi-question prompts map to `q0`, `q1`, ... properties in one
     `requestedSchema` object.
   - Elicitations serialize through `SessionPermissionQueue` so interactive
     prompts do not overlap and idle hibernation sees pending user waits.
   - `action: 'decline'` and `action: 'cancel'` cancel the tool call without
     falling back. Aborts propagate without falling back.
   - Non-abort runtime failures (or missing `unstable_createElicitation` on a
     client) fall back cleanly to `session/request_permission`.
3. **Clients without either capability** continue directly to
   `session/request_permission`.

## Answer Mapping & Trusted Answers

Accepted form values under `q0`, `q1`, ... are mapped to index-keyed strings
(`"0"`, `"1"`, ...) matching `parseAnswerQuestionIndex` in
`packages/core/src/permissions/trusted-user-answers.ts` (joining multi-select
arrays with `', '`). Both `confirmationDetails.onConfirm` and
`recordTrustedUserAnswers` receive the same resolved answers map.

## Acceptance

- Build and typecheck `packages/cli` and unit-test:
  - capability hierarchy (`qwen.structuredQuestions`, `elicitation.form`,
    `elicitation: {}`, `elicitation: { url: {} }`, `elicitation: { form: null }`,
    and absent capabilities);
  - single-select, multi-select, multi-question, and `recommended` schema
    generation and index-keyed answer decoding;
  - `accept`, `decline`, `cancel`, abort, and non-abort runtime fallback to
    `session/request_permission`;
  - end-to-end wiring across `acpAgent` → `Session` (including
    `recordTrustedUserAnswers`), `acp-tool-batch`, and `SubAgentTracker`.
