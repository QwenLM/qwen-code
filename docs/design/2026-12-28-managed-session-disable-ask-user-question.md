# Managed Agent: Per-Session `ask_user_question` Opt-Out

[English](2026-12-28-managed-session-disable-ask-user-question.md) | [简体中文](2026-12-28-managed-session-disable-ask-user-question.zh-CN.md)

Status: Implemented (Date: 2026-12-28). Issue: [#22784](https://github.com/QwenLM/qwen-code/issues/22784).

## Problem and Current State

Managed Agent exposes `ask_user_question` on eligible root Sessions (and depth-1
built-in public children on local Workspaces) so the model can pause a Turn on a
pending `question` Action until a human answers. A host running unattended
reports and interactive analysis side by side in the same Workspace has no way
to opt an individual Session out of `ask_user_question`:

- `CreateSessionRequest` and `WebShellCreateRequest` carry no per-Session
  question control.
- Hiding the question UI leaves the Turn blocked on a pending Action.
- Changing approval modes or Workspace configuration would either affect sibling
  Sessions or alter unrelated approvals for commands, file changes, and
  `exit_plan_mode`.

The Hosted Harness already gates `ask_user_question` advertisement and call
validation through `questionsAdmitted()`, and persists immutable Session
properties in `managed-definition`.

## Goals and Scope

### In Scope

- Accept an optional boolean at Session creation:
  - Public API (`POST /v1/agents/sessions`): `ask_user_question_enabled`
  - Web Shell API (`POST /api/agent/web-shell/v1/sessions/create`) and Web Shell
    provider client methods: `askUserQuestionEnabled`
- Preserve current behavior and existing creation idempotency digests when the
  field is omitted.
- When set to `false`, suppress `ask_user_question` from the first Turn
  (including input submitted at creation), across idle suspension, cold reload,
  takeover, and Harness reattachment, and for child Sessions spawned from that
  Session.
- Return a clear `tool_result` refusal without creating a pending Action,
  fabricating an answer, running tool Hooks, or leaving the Turn waiting if a
  model attempts `ask_user_question` anyway.
- Keep all other approvals (commands, file edits, `exit_plan_mode`) unchanged,
  and ensure setting `true` cannot enable `ask_user_question` on an ineligible
  profile.

### Out of Scope

- Changing `ask_user_question` eligibility mid-Session after creation.
- Suppressing plain-text questions in ordinary assistant responses.
- Adding interactive Web Shell creation UI controls (programmatic client and
  API surfaces only).

## Design by Layer

| Layer                   | Change                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OpenAPI & Contracts     | Add optional boolean `ask_user_question_enabled` to `CreateSessionRequest` and `askUserQuestionEnabled` to `WebShellCreateRequest`. Include the value in creation idempotency digests only when explicitly provided.                                                                                                                                                                                                            |
| SQL Persistence (`V14`) | Add `is_ask_user_question_enabled TINYINT UNSIGNED NOT NULL DEFAULT 1` with `CHECK (is_ask_user_question_enabled >= 0 AND is_ask_user_question_enabled <= 1)` to `ma_session` via unmarked `V14__session_ask_user_question_enabled.sql`. Propagate the column in `ChildSessionAdmissions` so children inherit their parent's opt-out.                                                                                           |
| Capability Negotiation  | Advertise `ask-user-question-control/1` in Hosted Harness capabilities (`hosted-harness-contract.ts`). Gate creation with `409 unsupported_feature` when `askUserQuestionEnabled == false` and the Harness lacks the feature; check the same capability in `QwenHostedHarnessConnector.serves(...)`, `requireAttachable(...)`, and `HostedHarnessClient.requireSessionConfigurationCapabilities(...)`.                          |
| Harness Wire Protocol   | Carry `askUserQuestionEnabled: false` on `CreateHarnessSession` and `LoadHarnessSession` only when disabled (omitted when enabled for full backward compatibility). Persist `askUserQuestionEnabled: false` in `managed-definition`, reject mismatched create/load flags with `409 hosted_tool_profile_conflict`, and restore the flag from `managed-definition` on cold load and idle-suspension reattachment.                 |
| Hosted Turn Execution   | Pass `askUserQuestionEnabled` into `HostedWorkspaceToolTurn` on both live Turn and takeover paths. Gate `questionsAdmitted()` and `questionWaitDefinitionAdmitted()` on it. Update Plan mode instructions so `ask_user_question` is omitted when disabled. Permit an undeclared `ask_user_question` call when disabled to reach validation so `refuseBatch` returns a clear refusal `tool_result` instead of aborting the Turn. |
| Web Shell               | Regenerate `managed-agent-api.ts` from OpenAPI and forward optional `askUserQuestionEnabled` through `ManagedAgentProvider` and `createJavaManagedAgentProvider`.                                                                                                                                                                                                                                                               |

## Design Decisions and Rationale

1. **Unmarked migration `V14__session_ask_user_question_enabled.sql`.** Under the
   compatible-migration rules, a migration may carry the `compat_` prefix only
   when older builds can safely ignore what newer builds write. An older Java
   build opening an admitted Session with `is_ask_user_question_enabled = 0`
   would omit `askUserQuestionEnabled: false` when creating the Harness
   `managed-definition`, silently losing the opt-out. Therefore `V14` stays
   unmarked.
2. **Omit on wire when `true`.** Sending `askUserQuestionEnabled: false` only
   when disabled leaves every default Session's `CreateHarnessSession`,
   `LoadHarnessSession`, and `managed-definition` payload byte-for-byte
   unchanged and ensures `true` can never override profile ineligibility.
3. **Clear tool refusal instead of Turn abort.** Normally `HostedWorkspaceToolTurn`
   throws on undeclared tool calls, which aborts the Turn. Because a model may
   still hallucinate `ask_user_question` after it is omitted from tool
   declarations, `prepareRequests` routes `ask_user_question` calls when
   `!this.askUserQuestionEnabled` to the validation arm, where `refuseBatch`
   commits a `denied` error `tool_result` (`ask_user_question is disabled for
this Session. Continue without asking structured user questions.`) without
   acquiring the Runtime, running Hooks, or creating an Action. Confinement
   (`CONFINED_SHELL`) and extension `allowedToolNames` restrictions keep their
   strict fail-closed checks ahead of this arm.
4. **Child Session inheritance.** `ChildSessionAdmissions` copies
   `is_ask_user_question_enabled` from the parent `ma_session` row so an
   unattended Session cannot spawn a depth-1 public child that pauses waiting
   for user input.

## Constraints and Risks

- Because `V14__session_ask_user_question_enabled.sql` is deliberately unmarked
  (no `compat_` prefix), once it is applied any server build released prior to
  this change refuses the V14 catalog at startup; rolling back across this
  release requires restoring a pre-upgrade catalog backup and must be noted in
  release notes.
- Older Harnesses lacking `ask-user-question-control/1` cannot serve disabled
  Sessions; pool placement and SDK capability checks fail closed before
  attachment.
- Existing schema version tests in `packages/managed-agent-server` assert the
  latest version (`13` -> `14`) and must be updated together.
- `AgentSessionAdmissions` and `ManagedAgentStore` are pinned in
  `class-size-ratchet.properties` and must not exceed their line ceilings.

## Validation Plan

- **Serve unit/integration tests**:
  - Two eligible Sessions in the same Workspace (A disabled, B omitted): verify
    first model request tool declarations omit `ask_user_question` only in A.
  - Scripted model attempts a valid `ask_user_question` in A despite omission:
    verify clear tool refusal `tool_result`, no pending Action, no fabricated
    answer, no Hook execution, Turn completes; B completes normal Q&A flow.
  - Idle suspension and cold/resident Harness reattachment: verify setting
    persists in A, rejects conflicting load flags, and does not affect B or
    Workspace defaults.
  - Approvals and Plan mode: verify tools requiring approval and
    `exit_plan_mode` still request user consent when `ask_user_question` is
    disabled, and Plan mode prompt text does not advertise `ask_user_question`.
  - Ineligible profiles (e.g. `foregroundOnly`, external profiles, Hook catalog
    without MCP): verify `askUserQuestionEnabled: true` cannot enable questions.
- **Java SDK tests**: serialization, copy preservation across `LoadHarnessSession`
  helpers, and `ask-user-question-control/1` capability enforcement.
- **Managed Agent Server tests**: public and Web Shell create endpoints,
  idempotency digest preservation on omission vs explicit values, capability
  gating, child Session inheritance, `QwenHostedHarnessConnector` create/load
  and `serves(...)`, OpenAPI contract (`ManagedAgentApiContractTest`),
  `SurfaceRegistryGateTest`, `ModuleArchitectureTest`, `ClassSizeRatchetTest`,
  schema V14 migration tests, and Checkstyle.
- **Web Shell tests**: generated API types and `java-managed-agent-provider`
  forwarding/omission tests.

## Acceptance Criteria

1. In one Workspace with two otherwise identical eligible Sessions (A disabled,
   B omitted), only B advertises `ask_user_question` in the first model request.
2. When a scripted model attempts a valid `ask_user_question` in A, the Harness
   returns a clear tool refusal without creating a pending question, fabricating
   an answer, or leaving the Turn waiting; B executes the normal question and
   answer flow.
3. After idle suspension and Harness reattachment, A keeps the setting without
   affecting B or Workspace defaults.
4. Tools requiring approval and `exit_plan_mode` still request user consent;
   setting `ask_user_question_enabled: true` / `askUserQuestionEnabled: true`
   cannot enable questions on an ineligible profile.
