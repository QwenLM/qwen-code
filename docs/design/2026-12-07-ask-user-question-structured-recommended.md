# Structured `recommended` Option Field & CLI AskUserQuestion i18n (P0)

[English](2026-12-07-ask-user-question-structured-recommended.md) | [简体中文](2026-12-07-ask-user-question-structured-recommended.zh-CN.md)

Status: merged (PR #19426, commit 67b04a5e515)

## Problem and Current State

1. **Hardcoded English `"(Recommended)"` in tool declarations.**
   `packages/core/src/tools/askUserQuestion.ts`,
   `packages/cli/src/serve/hosted-user-question.ts`, and
   `packages/harness/core/src/tools/definitions/tool-prompts/ask-user.ts` all
   instruct the model to append the literal English suffix `"(Recommended)"` to
   the recommended option's `label`. In non-English environments (such as
   Chinese), models copy that literal string into option labels even when the
   rest of the prompt is localized.
2. **Missing CLI shortcut hint translations.**
   Both Ink (`AskUserQuestionDialog.tsx`) and OpenTUI (`dialogs-confirm.tsx`)
   pass four footer shortcut strings through `t(...)`, but three of those four
   keys (`multi-question + multi-select`, `multi-question + single-select`, and
   `single-question + multi-select`) are missing from all ten CLI locale files
   (`en`, `zh`, `zh-TW`, `ja`, `de`, `fr`, `ru`, `ar`, `ca`, `pt`), causing
   non-English users to see raw English hints in 3 out of 4 dialog modes.

## Scope

### In Scope (P0)

- Add an optional boolean `recommended?: boolean` field to question options
  across the tool schema, validators, wire projections, and UI renderers.
- Update tool prompts (`core`, `hosted`, `harness`) to instruct models to set
  `recommended: true` instead of appending `"(Recommended)"` to `label`, and to
  author question/header/option text in the user's language.
- Render localized recommended indicators in CLI (Ink and OpenTUI across all 10
  locales) and Web Shell (across all 5 locales: `en`, `zh-CN`, `zh-TW`, `ru`,
  `ar`), and render each surface's fixed marker in Channels (Feishu `（推荐）`,
  DingTalk `(Recommended)`), SDK markdown renderer, and Harness CLI / ACP
  (full Channel/Harness i18n is deferred to P1/P2).
- Propagate `recommended` end-to-end through `acp-bridge`, `ChannelBase`,
  `sdk-typescript` (including `DaemonPendingUserQuestion`), transcript export
  schema, `hosted-user-question.ts`, `ManagedUserQuestions.java`,
  `ManagedAcpFrames.java`, OpenAPI (`ActionOption`, `WebShellActionOption`,
  bumping `info.version` to `1.138.0`), and generated Web Shell managed API
  types.
- Fill the three missing CLI AskUserQuestion footer shortcut keys and the
  localized recommended suffix across all 10 CLI locales.
- Share the legacy-marker stripper where a real dependency already exists:
  Feishu and DingTalk import `channel-base` (`recommended-label.ts`), and Web
  Shell's `AskUserQuestion.tsx` and `askUserPermission.ts` share an internal
  leaf module (`client/utils/recommendedLabel.ts`). The remaining renderers
  keep local copies because Web Shell's browser bundle deliberately imports
  nothing from `acp-bridge`/core at runtime, and the SDK and Harness packages
  share no dependency that could host one helper without adding a new
  cross-package edge.

### Out of Scope (Deferred to P1/P2)

- Localizing core tool execution descriptions and summary text
  (`Ask user N question(s)`, `User has provided the following answers:`,
  `User declined to answer the questions.`).
- Full i18n wiring for Channel interactive cards (Feishu/DingTalk/ChannelBase)
  and Harness CLI `AskUserDialog`.
- Missing non-Chinese tool display name keys (`ja`/`de`/`fr`/`pt` in CLI,
  `ru`/`ar` in Web Shell).

## Design Decisions and Invariants

### 1. Wire Contract & Canonicalization

- Option schema accepts optional `recommended?: boolean` (`additionalProperties`
  remains `false` where already closed).
- Validators (`AskUserQuestionTool.validateToolParams`,
  `parseAskUserQuestionParams`, `hostedQuestions`, `ManagedUserQuestions`)
  reject non-boolean `recommended` values when present.
- **Canonical normalization for Hosted / Managed Actions (TS & Java parity):**
  Both `hostedQuestions()` and `ManagedUserQuestions.questionsFromInput()`
  accept raw model inputs with `recommended: true`, `recommended: false`, or an
  omitted `recommended` field (matching the core tool schema), reject any
  non-boolean value, and emit `"recommended": true` **only when
  `recommended === true`** (omitting the key when absent or `false`). Because
  persisted/canonicalized question payloads can never contain
  `recommended: false`, the saved-payload validators (`assertHostedQuestions()`
  and `ManagedUserQuestions.validateQuestions()`) intentionally accept only an
  omitted field or `recommended === true`. This keeps existing persisted
  payloads byte-for-byte identical, allows models to pass `recommended: false`
  freely on both core and hosted/managed inputs, and guarantees exact deep
  equality between TS continuation checks and Java journal validation.
- Answer decision digests (`hostedQuestionDecisionBytes`,
  `ManagedUserQuestions.decisionDigest`) encode only `questionId`, `optionIds`,
  and `text`, so existing decision digests remain unchanged.

### 2. Answer-Value Invariant

- User answers submitted back to the model/runtime **must always use the raw
  `option.label` (or `option.id`)**, never the UI-rendered localized suffix or
  badge. Selection matching, multi-select arrays, submitted answer display, and
  Harness telemetry lookup (`describeAskUserSelection`) continue matching exact
  `option.label` values regardless of active UI language.

### 3. Display Deduplication & Backward Compatibility

- When `option.recommended === true`, UI renderers strip any redundant trailing
  recommended parenthetical from the rendered copy of `option.label` (e.g.,
  `(Recommended)`, `(推荐)`, `（推荐）`, `(推薦)`, `（推薦）`) before rendering
  the localized suffix or badge. This prevents duplicate suffixes such as
  `PostgreSQL (Recommended) (推荐)` if a model sets both `recommended: true` and
  a legacy suffix, without mutating the underlying answer value.
- When `option.recommended` is omitted or `false`, `option.label` is rendered
  verbatim so legacy payloads and literal text are never altered unexpectedly.
- In Harness telemetry (`describeAskUserSelection`), a boolean
  `option.recommended` value takes precedence (so explicit `false` suppresses
  label heuristics), with an expanded multi-language regex fallback for legacy
  label-only callers.
- In Web Shell's "Ask details" side-task snapshot (`formatAskUserQuestions`),
  recommended options include the language-neutral `[recommended]` marker
  (matching the existing `[multiSelect]` convention) so the side task retains
  which option the primary turn recommended.

### 4. Surface Budget and Localization Parity

- `AskUserQuestionTool` must remain within its `3,100`-byte declaration budget
  in `packages/core/src/tools/tool-surface-budget.test.ts`.
- All 10 CLI locales receive exact entries for:
  - `'(Recommended)'` (following each locale's established convention from
    existing `"Generate with Qwen Code (Recommended)"` translations)
  - `'↑/↓: Navigate | ←/→: Switch tabs | Space: Toggle | Enter: Confirm | Esc: Cancel'`
  - `'↑/↓: Navigate | ←/→: Switch tabs | Enter: Select | Esc: Cancel'`
  - `'↑/↓: Navigate | Space: Toggle | Enter: Confirm | Esc: Cancel'`
- All 5 Web Shell locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) receive
  `'askUser.recommended'` (ensuring `zh-TW` contains no simplified-only glyphs).

## Acceptance Criteria

1. `ask_user_question`, `HOSTED_USER_QUESTION_TOOL`, and Harness `AskUserQuestion`
   / `AskUserQuestionAsync` declare `recommended?: boolean` and guide models to
   set it instead of appending `"(Recommended)"` to `label`.
2. Non-boolean `recommended` values fail validation in Core, restore parser,
   Hosted TS, and Managed Java; `recommended: true` passes and round-trips
   through Hosted/Managed JSON identically in TS and Java.
3. CLI Ink, OpenTUI, Web Shell (both direct ACP and Managed), Feishu, DingTalk,
   SDK preview/renderer, and Harness dialog render recommended options cleanly
   without polluting submitted answer values or duplicating trailing markers.
4. All 10 CLI locales translate all 4 AskUserQuestion footer shortcut modes and
   the recommended suffix; all 5 Web Shell locales translate
   `askUser.recommended`.
5. `npm run build`, `npm run typecheck`, targeted Vitest suites across touched
   packages, and Managed Agent Java tests (`ManagedUserQuestionsTest`,
   `ManagedAgentApiContractTest`, `SurfaceRegistryGateTest`, checkstyle) pass.
