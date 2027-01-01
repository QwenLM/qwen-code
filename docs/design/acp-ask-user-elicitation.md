# ACP Form Elicitation for `ask_user_question`

[English](acp-ask-user-elicitation.md) | [简体中文](acp-ask-user-elicitation.zh-CN.md)

## Scope

Add standard ACP form elicitation (`elicitation/create` with `mode: 'form'`)
for `ask_user_question` in `packages/cli/src/acp-integration/`, covering the
primary `Session` tool path, shared-loop `acp-tool-batch`, and nested
`SubAgentTracker` approvals. The [permission choices design](2026-12-17-acp-question-choices.md)
defines rich-client detection and the `session/request_permission` fallback (#11361).

## Capability Hierarchy & Fallback

1. **Qwen rich clients** must advertise
   `clientCapabilities._meta['qwen.structuredQuestions'] === true` to use
   `session/request_permission` with `_meta.qwenQuestions` and `answers`.
   This takes precedence over native forms.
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
3. **Clients without either capability** go directly to the same permission
   fallback as a failed form request. It omits `rawInput` and `_meta.qwenQuestions`.
   One single-select question offers a button per option plus **Cancel (reply in chat)**.
   Multiple questions or a multi-select question offer only the cancel button.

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
