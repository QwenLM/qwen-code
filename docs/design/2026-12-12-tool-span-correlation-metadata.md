# Tool Span Correlation and Structured Metadata

[English](2026-12-12-tool-span-correlation-metadata.md) | [简体中文](2026-12-12-tool-span-correlation-metadata.zh-CN.md)

Status: Implemented (PR 1 of QwenLM/qwen-code#20045), 2026-12-12.

## 1. Problem and current state

In Hosted Managed Agent sessions (and across CLI and ACP), exported tool call spans currently leave gaps that prevent reliable correlation and diagnosis:

1. **Missing owning prompt ID on tool spans**: `qwen-code.interaction` and `qwen-code.llm_request` record `qwen-code.prompt_id`, but `startToolSpan`, `startToolExecutionSpan`, and `startToolBlockedOnUserSpan` in `packages/core/src/telemetry/session-tracing.ts` do not stamp `qwen-code.prompt_id` onto the span attributes. When the parent interaction span cannot be read, consumers had to recover correlation from the downstream `tool_result_injected` event, which does not exist for terminal calls whose result is never injected.
2. **Missing tool spans for early failures, denials, and cancellations**:
   - In Hosted Harness (`packages/cli/src/serve/hosted-workspace-tool-tracing.ts` and `hosted-workspace-tool-turn.ts`), `finishToolSpan` and `finishUnstartedCall` silently no-op when `ensureToolSpan` was never called, and `refuseBatch` emits no tool spans at all.
   - In `CoreToolScheduler` (`packages/core/src/core/coreToolScheduler.ts`), calls rejected before `validating` (L1 permission denials, unknown tools, `CodeModeOnly` denials, validation failures without PreToolUse hooks) never open a `qwen-code.tool` span.
   - In ACP `Session` (`packages/cli/src/acp-integration/session/Session.ts`), calls returning early before tool lookup/resolution (including unknown tools, disabled bridge calls, and pre-resolution aborts) emit no tool span.
3. **Missing structured MCP identity and approval outcome**:
   - Hosted MCP tool names are hashed (`mcp_<32hex>`), and `HostedToolSpanTracker` only attaches `tool.call_id` (missing `gen_ai.tool.call.id`, MCP server identity, remote tool name, and `tool.failure_kind`).
   - `CoreToolScheduler` and ACP `Session` record `tool_type` / `mcp_server_name` on `ToolCallEvent` log records, but omit them from `qwen-code.tool` spans.
   - Approval outcomes exist only on child `qwen-code.tool.blocked_on_user` spans, leaving auto-approved, policy-denied, hook-blocked, and classifier-denied calls without structured approval metadata on `qwen-code.tool`.

## 2. Goals and scope boundaries

### Goals

- Stamp `qwen-code.prompt_id` on every `qwen-code.tool`, `qwen-code.tool.execution`, and `qwen-code.tool.blocked_on_user` span whenever an owning prompt/turn ID is available (explicitly passed or inherited from parent tool, subagent, or interaction context).
- Emit a `qwen-code.tool` span with stable call IDs (`tool.call_id`, `gen_ai.tool.call.id`, plus `tool.parent_call_id` / `tool.source` for nested calls) for every completed, failed, denied, cancelled, and nested tool call across Hosted Harness, `CoreToolScheduler`, and ACP `Session`, including calls without a result-injection event.
- Preserve structured, low-cardinality metadata on `qwen-code.tool` where applicable:
  - MCP identity: `tool.type` (`"native"` | `"mcp"`), `mcp.server.name`, and `mcp.tool.name`.
  - Approval outcome: `tool.approval.outcome` and optional `tool.approval.source`.
- Document the new span attributes in `docs/developers/development/telemetry.md`.

### Non-goals (handled in separate PRs for #20045)

- Extending `getWebShellToolDetails` in `managed-agent-server` / WebShell (PR 3).
- Adding display-safe failure reason codes for model attempts and `LogToSpanProcessor` verification (PR 2).
- Changing default sensitive-attribute redaction (`telemetry.includeSensitiveSpanAttributes` stays `false` by default).

## 3. Proposed design

### 3.1 Core session-tracing contract (`packages/core/src/telemetry/session-tracing.ts`)

1. **Prompt ID resolution**:
   - Resolve `qwen-code.prompt_id` from explicit `promptId`, falling back to parent `SpanContext` attributes (`qwen-code.prompt_id`, then `qwen-code.subagent.invoking_request_id` for subagent-owned calls, then `interactionParentCtx['qwen-code.prompt_id']`).
   - Stamp `qwen-code.prompt_id` on `qwen-code.tool`, `qwen-code.tool.execution` (accepting optional `promptId` in `StartToolExecutionSpanOptions`), and `qwen-code.tool.blocked_on_user` (accepting optional `prompt_id` in attrs).
   - Store `qwen-code.prompt_id` in `SpanContext.attributes` so nested tool spans and child execution/blocked spans inherit it cleanly even if the outer interaction span has ended.

2. **Structured approval and failure metadata**:
   - Add closed-set types:
     - `ToolApprovalOutcome`: `'proceed_once' | 'proceed_always' | 'auto_approved' | 'modify' | 'cancel' | 'denied' | 'expired' | 'parked' | 'aborted' | 'error'`
     - `ToolApprovalSource`: `ToolBlockedSource | 'policy'` (`'cli' | 'ide' | 'user' | 'hook' | 'auto' | 'policy' | 'system'`)
     - `ToolFailureKind`: closed union of the `TOOL_FAILURE_KIND_*` constants in `packages/core/src/telemetry/constants.ts`.
   - Add `setToolSpanApproval(span, outcome, source?)` writing `tool.approval.outcome` and optional `tool.approval.source`.
   - Extend `ToolSpanMetadata` on `endToolSpan` with optional `failureKind` (`ToolFailureKind`), `errorType` (`string`), `approvalOutcome`, and `approvalSource`:
     - When `failureKind` is provided on a non-cancelled failure, set `tool.failure_kind = failureKind` and `error.type = errorType ?? failureKind`.
     - When `approvalOutcome` is provided, stamp `tool.approval.outcome` (and `tool.approval.source` if given).
   - Preserve parked-wait semantics: parking a Hosted approval ends `qwen-code.tool.blocked_on_user` with `decision: 'parked', source: 'system'` and ends `qwen-code.tool` without a terminal success/error outcome (`endToolSpan(span)`).

3. **Structured MCP metadata**:
   - All callers pass `tool.type` (`'native'` or `'mcp'`) on `startToolSpan`, and for MCP calls also pass `mcp.server.name` (Core/ACP `DiscoveredMCPTool.serverName`; Hosted `serverId`) and `mcp.tool.name` (Core/ACP `DiscoveredMCPTool.serverToolName`; Hosted remote tool name).

### 3.2 Hosted Harness (`packages/cli/src/serve/hosted-workspace-tool-tracing.ts`, `hosted-workspace-tool-turn.ts`)

- `HostedToolSpanTracker.ensureToolSpan` attaches `tool.call_id`, `gen_ai.tool.call.id` (`providerCallId ?? callId`), optional `tool.parent_call_id` / `tool.source`, `tool.type`, and MCP identity (`mcp.server.name`, `mcp.tool.name`) for fresh, restored, and plan-mode-refused MCP batches (capturing `spanMeta` from `mcpInput` before plan-mode refusals rewrite `input`).
- Add `recordApproval(callId, outcome, source?, failureKind?)` and semantic helpers (`recordHookBlock`, `recordPermissionDeny`, `recordAskOutcome`) on `HostedToolSpanTracker`: applies immediately if the span is already open, or buffers until `ensureToolSpan` opens it so auto-approved calls do not open premature spans before execution or leak spans if an earlier sibling parks.
- Record approval outcomes across Hosted decision points:
  - Policy deny (`'denied'`, `'policy'`), PreToolUse/PermissionRequest hook block (`'denied'`, `'hook'`), PreToolUse `ask` without an approval policy (`'denied'`, `'policy'`, `'non_interactive_denied'`), auto classifier block (`'denied'`, `'auto'`), unanswered/expired wait including command-stage approval timeout (`'expired'`, `'system'`, `'permission_denied'`), user/auto decision from `runApprovalWait` / `ask` (`'proceed_once'`/`'auto_approved'`/`'cancel'`/`'expired'`/`'aborted'`), and auto-approved paths (`'auto_approved'`, `'policy'`/`'hook'`/`'auto'`).
- Ensure terminal unstarted calls always emit a `qwen-code.tool` span while preserving buffered hook attribution in `refuseBatch`:
  - `refuseBatch`, batch-all-refused, per-call refused, and `finishUnstartedCall` call `finishRefusedBatch` / `finishRefusedRequest` / `finishUnstartedCall` so `ensureToolSpan` opens and immediately closes the span with accurate `failureKind`, `approvalOutcome`, `approvalSource`, and `cancelled` status.

### 3.3 CoreToolScheduler and ACP Session parity

- **`packages/core/src/core/coreToolScheduler.ts` + `tool-span-helpers.ts`**:
  - Allow `openToolSpan` to accept an optional `tool` (for calls rejected before registry lookup) and populate `tool.type`, `mcp.server.name`, and `mcp.tool.name` from `DiscoveredMCPTool` or `toolRegistry.getMcpToolIdentity(canonicalName)`.
  - Emit and finalize spans for calls that fail, are denied, or are cancelled in `prepareToolCall` / `finishToolCall` (while tracking calls already finalized inside `applyPreToolUse` so spans are never duplicated), stamping `enter_plan_mode` sibling skips as `plan_mode_blocked` without a spurious approval denial.
  - Stamp `tool.approval.outcome` / `tool.approval.source` consistently on `toolSpan` and `qwen-code.tool.blocked_on_user` across `setToolCallOutcome`, `finalizeBlockedSpan` (mapping `ProceedOnce`, `ProceedOnceAndSwitchToDefault`, and `RestorePrevious` to `'proceed_once'`), `applyPreToolUse` blocks, and policy/plan/non-interactive/background-agent denials.
- **`packages/cli/src/acp-integration/session/Session.ts` + `session-tool-span.ts`**:
  - Populate `tool.type`, `mcp.server.name`, and `mcp.tool.name` on `startToolSpan`.
  - Emit a terminal `qwen-code.tool` span when `earlyErrorResponse` runs before tool resolution (including `TOOL_NOT_REGISTERED`, `CodeModeOnly` denial, disabled `tool_call` bridge, and early cancellation), mapping `UNHANDLED_EXCEPTION` to `tool_exception`, `EXECUTION_TIMEOUT` to `timeout`, and `PostToolUse` stops to `post_hook_stopped` while preserving the prior approval outcome.
  - Stamp `tool.approval.outcome` / `tool.approval.source` and `failureKind` onto `toolSpan` across auto-approve, policy/hook/plan denial, and user confirmation outcomes.

## 4. Constraints and risks

- **No sensitive payload leakage**: Only low-cardinality IDs, server/tool names, failure kinds, and approval outcome/source enums are added; arguments and raw payloads remain gated behind `telemetry.includeSensitiveSpanAttributes` (default `false`).
- **No duplicate or leaked spans**: `CoreToolScheduler` guards against double-finalizing calls already closed by `applyPreToolUse`; `HostedToolSpanTracker` buffers non-blocking approval outcomes until span creation so parking an earlier sibling never leaves extra open spans.
- **Core import convention**: `packages/cli` imports all runtime helpers from `@qwen-code/qwen-code-core/telemetry/session-tracing.js` and `@qwen-code/qwen-code-core/telemetry/constants.js` rather than the core barrel.

## 5. Validation plan and acceptance criteria

- `npm run build && npm run typecheck` and `node scripts/ts-file-size-ratchet.mjs` pass cleanly.
- Unit tests cover:
  - `session-tracing.tool-metadata.test.ts` (plus existing `session-tracing.test.ts` regression coverage): `qwen-code.prompt_id` on `tool`, `tool.execution`, and `tool.blocked_on_user` (explicit standalone without interaction parent, inherited across nested tool/execution/blocked spans, and inherited from subagent `invoking_request_id`); `setToolSpanApproval`, `endToolSpan` `failureKind` / explicit `errorType` override / `approvalOutcome` / `approvalSource`, and UNSET status on cancelled spans.
  - `hosted-workspace-tool-tracing.test.ts`: tracker-level completed MCP span metadata (`qwen-code.prompt_id`, `tool.call_id`, `gen_ai.tool.call.id`, `tool.parent_call_id`, `tool.source`, `tool.type='mcp'`, `mcp.server.name`, `mcp.tool.name`), `runExecution` throw (`tool_exception`), command-stage approval timeout (`expired` / `system` / `permission_denied`), unstarted denied/cancelled calls, and approved quota refusals (`tool_error`); turn-level `HostedWorkspaceToolTurn` validation refusals, policy denials, hashed MCP plan-mode refusals preserving `mcp.server.name`/`mcp.tool.name`, `refuseBatch` preserving PreToolUse hook attribution alongside invalid-unicode siblings, and PreToolUse `ask` without an approval policy (`policy` / `non_interactive_denied`).
  - `hosted-harness-telemetry.test.ts`: live Hosted turn approval wait (`qwen-code.tool.blocked_on_user`), parked approval behavior, and `qwen-code.prompt_id` / `tool.approval.outcome` on `qwen-code.tool`.
  - `core-tool-scheduler-span-metadata.test.ts` (plus existing `coreToolScheduler.test.ts` regression coverage): completed MCP tool span metadata and nested `parent_call_id` + `prompt_id`, early L1-denied MCP and unknown-tool spans, confirmation outcome table (`ProceedOnce`, `ProceedOnceAndSwitchToDefault`, `RestorePrevious`, `ProceedAlways`, `ProceedAlwaysServer`, `Cancel`) across `cli` / `ide` sources, PreToolUse block and PermissionRequest allow/deny hook sources, and `enter_plan_mode` sibling skips (`plan_mode_blocked`).
  - `session-tool-span-metadata.test.ts` (plus existing `session-tools.test.ts` regression coverage): unknown-tool early spans, MCP identity and approval outcome, L1 disabled-tool denial, throwing tool `tool_exception`, PostToolUse `shouldStop` (`post_hook_stopped` preserving approval outcome), and PreToolUse block / PermissionRequest allow hook sources.
