/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  cancelledBeforeCompletionMessage,
  cancelledAfterCompletionMessage,
  waitForPostToolHook,
  type PostToolHookResult,
} from './tool-interruption.js';
export {
  USER_MESSAGE_INTERRUPT_ABORT_REASON,
  TOOL_INTERRUPTED_FOR_USER_MESSAGE,
  TOOL_DISCARDED_FOR_USER_MESSAGE,
} from './tool-interruption.js';
import {
  INCOMPLETE_ARGS_RETRY_LOOP_DIRECTIVE,
  RETRY_LOOP_STOP_DIRECTIVE,
  TRUNCATION_RETRY_LOOP_DIRECTIVE,
  VALIDATION_RETRY_LOOP_THRESHOLD,
} from './retry-loop-directives.js';
export {
  INCOMPLETE_ARGS_RETRY_LOOP_DIRECTIVE,
  TRUNCATION_RETRY_LOOP_DIRECTIVE,
} from './retry-loop-directives.js';

import {
  attachToolOutputRecovery,
  getToolOutputRecovery,
  type ToolOutputRecovery,
} from '../tools/tool-output-recovery.js';

import { logToolResultSize } from '../telemetry/loggers.js';
import { ToolResultSizeEvent } from '../telemetry/types.js';
import {
  attachToolOutputProvenance,
  getShellStallKeys,
  getToolOutputProvenance,
  isToolOutputTruncated,
  measureToolOutput,
  recordShellFailure,
  type ToolOutputBudgetSource,
} from '../tools/tool-output-size.js';
import {
  captureHookExecutionOwner,
  getHookExecutionOwner,
  runWithHookExecutionOwner,
  type HookExecutionOwner,
} from '../hooks/hook-execution-context.js';
import { withHookTerminalSequenceCondition } from '../hooks/hook-terminal-sequence.js';

import {
  isShellResultDisplay,
  shellResultText,
} from '../utils/shell-result.js';
import type {
  ToolCallRequestInfo,
  ToolCallResponseInfo,
  ToolExecutionStatus,
  PolicyArtifactBatch,
  ToolExecutionOrigin,
} from './turn.js';
import type {
  AutoModeFallbackConfirmation,
  ToolCallConfirmationDetails,
  ToolResult,
  ToolResultDisplay,
  ToolConfirmationPayload,
  AnyDeclarativeTool,
  AnyToolInvocation,
  ToolArtifact,
} from '../tools/tools.js';
import type { EditorType } from '../utils/editor.js';
import type { Config } from '../config/config.js';
import type { ModToolCheck } from '../mods/tool-events.js';
import type { ChatRecordingService } from '../services/chatRecordingService.js';
import { ManagedRuntimeOutcomeUnknownError } from '../services/execution-environment.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { getSchemaValidationRetryMessage } from '../utils/schemaValidator.js';
import { evaluateMediaPolicyToolCall } from '../omni/policy/model-access.js';
import { withFixedPolicyHookStop } from '../omni/policy/fixed-policy-hook-stop.js';
import { sanitizeToolNameForProvider } from '../utils/tool-name-utils.js';
import { compactToolResultDisplayForHistory } from '../utils/toolResultDisplayCompaction.js';
import {
  generateToolUseId,
  firePreToolUseHook,
  firePostToolUseHook,
  postToolUseEndMeta,
  firePostToolUseFailureHook,
  firePostToolBatchHook,
  fireNotificationHook,
  firePermissionRequestHook,
  appendAdditionalContext,
} from './toolHookTriggers.js';
import type {
  PermissionRequestHookResult,
  PostToolUseFailureHookResult,
  PostToolUseHookResult,
  PreToolUseHookResult,
} from './toolHookTriggers.js';
import {
  appendHookContexts,
  appendTextToFunctionResponse,
  boundToolHookContext,
} from './tool-hook-context.js';
import { HookEventName, NotificationType } from '../hooks/types.js';
import type { PostToolBatchToolCall } from '../hooks/types.js';
import type { MessageBus } from '../confirmation-bus/message-bus.js';
import {
  COMBINED_PASS_TOLERANCE_FACTOR,
  truncateLlmContent,
  truncateToolOutput,
  TOOL_OUTPUT_TRUNCATED_PREFIX,
} from '../tools/truncation.js';
import {
  finalizeToolResponses,
  toolResponseTextLength,
} from '../tools/tool-response-finalizer.js';
import { ToolConfirmationOutcome, Kind } from '../tools/tools.js';
import { ApprovalMode } from '../config/approval-mode.js';
import { logToolCall } from '../telemetry/loggers.js';
import {
  CodeModeToolTiming,
  FinalizedToolApiTiming,
  getToolApiDurationOverlap,
  PermissionNotificationTiming,
  runWithToolApiTiming,
  type ToolTimeRange,
} from '../telemetry/tool-duration.js';
import { ToolCallEvent } from '../telemetry/types.js';
import { InputFormat } from '../output/types.js';
import { ToolErrorType, thrownToolErrorType } from '../tools/tool-error.js';
import {
  DEFERRED_TOOL_CALL_REFUSAL_PREFIX,
  DEFERRED_TOOL_CALL_CANCELLATION_PREFIX,
  describeBridgedArgumentError,
  resolveDeferredToolCall,
} from '../tools/tool-call.js';
import type {
  FunctionResponse,
  FunctionResponsePart,
  Part,
  PartListUnion,
} from '@google/genai';
import { hash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { ToolNames, canonicalToolName } from '../tools/tool-names.js';
import { AskUserQuestionTool } from '../tools/askUserQuestion.js';
import { resolveToolName } from '../permissions/rule-parser.js';
import { PLAN_EXIT_APPROVED_LLM_CONTENT_PREFIXES } from '../tools/exitPlanMode.js';
import { approvedPlanRedactionText } from './llm-chat-helpers.js';
import * as fsSync from 'node:fs';
import {
  collectAvailableSkillEntries,
  renderAvailableSkillsBlock,
  sessionSkillManager,
  SKILL_RESTORE_EFFECTS_METADATA,
  SKILLS_ACTIVATED_OPENER,
  type AvailableSkillEntry,
} from '../tools/skill-utils.js';
import { escapeSystemReminderTags } from '../utils/xml.js';
import {
  runInToolCallContext,
  todoWorkChainContext,
} from '../utils/promptIdContext.js';
import {
  isToolResultBoundaryDiagnosticsEnabled,
  observeToolResultBoundary,
  toolResultBoundaryArtifact,
  toolResultPartDiagnosticValues,
  type ToolResultBoundaryValue,
} from '../tools/tool-result-boundary-diagnostics.js';
import { unescapePath, PATH_ARG_KEYS } from '../utils/paths.js';
import type { MemoryPressureMonitor } from '../services/memoryPressureMonitor.js';
import { CONCURRENCY_SAFE_KINDS, isShellProgressData } from '../tools/tools.js';
import { isShellCommandReadOnly } from '../utils/shellReadOnlyChecker.js';
import { parsePositiveIntegerEnv } from '../utils/env.js';
import {
  isAlreadyTruncated,
  persistAndTruncateToolResult,
} from '../tools/truncation.js';
import {
  applyPermissionRequestHookUpdates,
  injectPermissionRulesIfMissing,
  persistPermissionOutcome,
} from './permission-helpers.js';
import {
  canPromptForToolApproval,
  canUsePortableApproval,
  evaluatePermissionFlow,
  getEffectivePermissionForConfirmation,
  getToolApprovalMode,
  needsConfirmation,
  isPlanModeBlocked,
  isStalePlanRead,
  isAutoEditApproved,
  type PermissionFlowResult,
} from './permissionFlow.js';
import { usesAutoExecutionPolicy } from './plan-execution-policy.js';
import {
  checkHostInputApproval,
  checkToolCallPermission,
  evaluateToolCallInAutoMode,
  type ToolCallPermission,
} from './tool-call-permission.js';
import { resolveInteractionMode } from './prompts.js';
import {
  claimPreDispatchedToolExecution,
  discardPreDispatchedToolExecution,
  type ClaimedPreDispatchedToolExecution,
} from '../event-bus/streaming-tool-dispatch.js';
import { SchedulerTurnTimingAdapter } from './turn-timing-tool-hooks.js';
import {
  getToolConcurrencyLimit,
  partitionByConcurrencySafety,
  type ConcurrencyBatch,
} from './tool-concurrency-partition.js';
export {
  partitionByConcurrencySafety,
  type ConcurrencyBatch,
} from './tool-concurrency-partition.js';
import {
  decoratePlanModeShellConfirmation,
  evaluatePlanModeShellPolicy,
  usesPlanShellPolicy,
  validatePlanModeShellApproval,
  validatePlanModeShellContext,
} from './plan-mode-shell-policy.js';
import {
  findPlanModeEntryBatchBoundaryIndex,
  PLAN_MODE_ENTRY_SIBLING_SKIP_MESSAGE,
} from './plan-mode-entry-policy.js';
import {
  applyAutoModeDecision,
  decorateAutoModeFallbackConfirmation,
  recordAutoModeAllow,
  confirmAutomaticReviewOnAllow,
  resolveAutoModeDecision,
  shouldRequireAutoModeReviewForAllow,
  shouldRunAutoModeForCall,
} from '../permissions/autoMode.js';
import { runPermissionDeniedHooks } from '../permissions/permission-denied-hooks.js';
import type { AutoApprovalReview } from '../permissions/auto-approval.js';
import {
  createSchedulerAutoApprovalReviews,
  type CompletedToolCall,
  type ToolCall,
} from './auto-approval-tool-call.js';
export type { CompletedToolCall, ToolCall } from './auto-approval-tool-call.js';
import {
  formatDenialStateLog,
  isApproveOutcome,
  isDenialFallbackReason,
  recordFallbackApprove,
} from '../permissions/denialTracking.js';
import {
  getResponseTextFromParts,
  TOOL_SUCCEEDED_OUTPUT,
} from '../utils/generateContentResponseUtilities.js';
import type { ModifyContext } from '../tools/modifiable-tool.js';
import {
  isModifiableDeclarativeTool,
  modifyWithEditor,
} from '../tools/modifiable-tool.js';
import * as Diff from 'diff';
import levenshtein from 'fast-levenshtein';
import { ShellToolInvocation } from '../tools/shell.js';
import { DiscoveredMCPTool } from '../tools/mcp-tool.js';
import { IdeClient } from '../ide/ide-client.js';
import { isShellSandboxWritablePath } from '../sandbox/runtime-shell-policy.js';
import {
  getPlanRequiredTeammatePreApprovalMessage,
  isPlanRequiredTeammateAwaitingApproval,
  isPlanRequiredTeammatePreApprovalAllowedTool,
  shouldUsePlanOnlyReminderInSubagentContext,
} from '../agents/runtime/subagent-plan-tool-policy.js';
import {
  TOOL_FAILURE_KIND_BACKGROUND_AGENT_DENIED,
  TOOL_FAILURE_KIND_INVOCATION_GUARD_DENIED,
  TOOL_FAILURE_KIND_NON_INTERACTIVE_DENIED,
  TOOL_FAILURE_KIND_PERMISSION_DENIED,
  TOOL_FAILURE_KIND_PERMISSION_HOOK_DENIED,
  TOOL_FAILURE_KIND_PLAN_MODE_BLOCKED,
  TOOL_FAILURE_KIND_POST_HOOK_STOPPED,
  TOOL_FAILURE_KIND_PRE_HOOK_BLOCKED,
  TOOL_FAILURE_KIND_TIMEOUT,
  TOOL_FAILURE_KIND_TOOL_ERROR,
  TOOL_FAILURE_KIND_TOOL_EXCEPTION,
} from '../telemetry/constants.js';
import type { Span } from '@opentelemetry/api';
import {
  startToolSpan,
  setToolSpanApproval,
  endToolSpan,
  runInToolSpanContext,
  startToolExecutionSpan,
  endToolExecutionSpan,
  startToolBlockedOnUserSpan,
  endToolBlockedOnUserSpan,
  startHookSpan,
  endHookSpan,
  addToolArgumentsAttributes,
  addToolCallResultAttributes,
  type ToolApprovalSource,
  type ToolBlockedDecision,
  type ToolBlockedSource,
  type StartHookSpanOptions,
  type HookSpanMetadata,
} from '../telemetry/index.js';
import {
  TOOL_SPAN_STATUS_BACKGROUND_AGENT_DENIED,
  TOOL_SPAN_STATUS_INVOCATION_GUARD_DENIED,
  TOOL_SPAN_STATUS_NON_INTERACTIVE_DENIED,
  TOOL_SPAN_STATUS_PERMISSION_DENIED,
  TOOL_SPAN_STATUS_PERMISSION_HOOK_DENIED,
  TOOL_SPAN_STATUS_PLAN_MODE_BLOCKED,
  TOOL_SPAN_STATUS_POST_HOOK_STOPPED,
  TOOL_SPAN_STATUS_PRE_HOOK_BLOCKED,
  TOOL_SPAN_STATUS_TOOL_CANCELLED,
  TOOL_SPAN_STATUS_TOOL_ERROR,
  TOOL_SPAN_STATUS_TOOL_EXCEPTION,
  TOOL_SPAN_STATUS_TOOL_TIMEOUT,
  applyApprovalErrorToolSpanStatus,
  applyEarlyTerminalToolSpanStatus,
  applyExecutionErrorToolSpanStatus,
  buildSchedulerToolSpanAttrs,
  mapCancelToBlockedDecision,
  mapConfirmationOutcomeToApproval,
  mapConfirmationOutcomeToBlockedDecision,
  setToolSpanApprovalFailure,
  setToolSpanCancelled,
  setToolSpanFailure,
} from './tool-span-helpers.js';
import { acquireSleepInhibitor } from '../services/sleepInhibitor.js';
import {
  getRuntimeContentGenerator,
  runWithRuntimeContentGenerator,
  type RuntimeContentGeneratorView,
} from '../agents/runtime/agent-context.js';
import {
  isImagePart,
  normalizeParts,
} from '../services/visionBridge/image-part-utils.js';
import { bridgeToolResultImages } from '../services/visionBridge/tool-result-vision-bridge.js';
import {
  getChannelWorkflowOrigin,
  isBackgroundWorkflowBlocked,
  getInvocationContext,
  runWithInvocationContext,
} from '../utils/invocation-context.js';
import { evaluateToolInvocationGuard } from './tool-invocation-guard.js';
import { releaseInvocation } from './invocation-release.js';
import { goalTurnContext } from '../goals/goal-turn-context.js';
import {
  codeModeToolResultStamp,
  goalToolResultProvenance,
} from '../goals/goal-tool-result-provenance.js';
import {
  extractCodeModeImageContent,
  codeModeResultText,
  getCodeModeResultProjection,
  runWithoutToolCallRuntime,
  runWithToolCallRuntime,
  runWithToolCallSource,
  type CodeModeToolResult,
} from '../code-mode/tool-call-runtime.js';
import { isCodeModeToolCallAllowed, ToolMode } from '../tools/code-mode.js';

const debugLogger = createDebugLogger('TOOL_SCHEDULER');

function dedupeRequestsByCallId(
  requests: ToolCallRequestInfo[],
): ToolCallRequestInfo[] {
  const seenCallIds = new Set<string>();
  const deduped: ToolCallRequestInfo[] = [];
  for (const request of requests) {
    if (request.callId) {
      if (seenCallIds.has(request.callId)) {
        debugLogger.debug(
          `dedupeRequestsByCallId: dropping duplicate callId=${request.callId} name=${request.name}`,
        );
        continue;
      }
      seenCallIds.add(request.callId);
    }
    deduped.push(request);
  }
  return deduped;
}

function runInRequestGoalContext<T>(
  request: ToolCallRequestInfo,
  callback: () => T,
): T {
  return request.goalContext
    ? goalTurnContext.run(request.goalContext, callback)
    : goalTurnContext.exit(callback);
}

// Gap between the persistence gate and per-tool truncation thresholds.
// Tools that self-truncate to ~25K add headers bringing output to ~25.4K;
// the headroom ensures the gate only fires for genuinely un-truncated output
// and must exceed the stub size (~2.3K) to avoid cascading re-persistence.
const GATE_HEADROOM = 3000;
// Tools whose output must bypass the persistence gate. read_file pages itself,
// and read_mcp_resource caps text in formatMcpResourceContents. enter_plan_mode
// returns lifecycle policy that must remain inline. This gate runs before
// per-tool limits, so each requires an explicit exemption here.
const GATE_EXEMPT_TOOLS = new Set<string>([
  ToolNames.EXEC,
  ToolNames.READ_FILE,
  ToolNames.READ_MCP_RESOURCE,
  ToolNames.ENTER_PLAN_MODE,
  ToolNames.SEARCH_MEMORY,
  ToolNames.TOOL_SEARCH,
]);

// The tri-state persistedOutputFiles mapping every truncation pass reports
// through: a written spill file is reusable; a changed-but-fileless body
// decided "no reusable file"; an untouched body made no decision, so
// finalization may still persist it. Compare content identity rather than
// `outputFile` so a truncated-but-unsaved result (a disk-write failure
// returns a bounded preview with no file) still counts as bounded. One owner
// keeps the success, combined, and timeout passes in agreement.
function persistedOutputFilesForTruncation(
  beforeContent: PartListUnion,
  truncated: { content: PartListUnion; outputFile?: string },
): string[] | undefined {
  if (truncated.outputFile) {
    return [truncated.outputFile];
  }
  return truncated.content !== beforeContent ? [] : undefined;
}

const OPT_IN_TOOL_MESSAGES: Record<
  string,
  { setting: string; defaultUnavailableMessage: string }
> = {
  [ToolNames.LS]: {
    setting: 'tools.listDirectory.enabled',
    defaultUnavailableMessage:
      'is a built-in tool that is disabled by default because glob covers directory listing in most cases. Enable it with the tools.listDirectory.enabled setting. Use glob instead.',
  },
  [ToolNames.TODO_WRITE]: {
    setting: 'tools.todoWrite.enabled',
    defaultUnavailableMessage:
      'is a built-in tool that is disabled by default. Enable it with the tools.todoWrite.enabled setting and restart Qwen Code.',
  },
};

type OptInToolMessageConfig = Pick<
  Config,
  'getDisabledTools' | 'getPermissionManager' | 'isTodoWriteEnabled'
>;

export async function getOptInToolNotFoundMessage(
  config: OptInToolMessageConfig,
  unknownToolName: string,
  isCanonicalToolRegistered: (
    canonicalName: string,
  ) => boolean | Promise<boolean>,
): Promise<string | undefined> {
  const canonicalName = resolveToolName(unknownToolName);
  const definition = Object.hasOwn(OPT_IN_TOOL_MESSAGES, canonicalName)
    ? OPT_IN_TOOL_MESSAGES[canonicalName]
    : undefined;
  if (!definition || (await isCanonicalToolRegistered(canonicalName))) {
    return undefined;
  }

  const workspaceDisabled = config.getDisabledTools().has(canonicalName);
  if (canonicalName === ToolNames.LS) {
    if (workspaceDisabled) {
      return `Tool "${unknownToolName}" has been disabled for this workspace via the workspace tools toggle. Re-enable it there; the ${definition.setting} setting only controls whether the tool is registered by default.`;
    }
    return `Tool "${unknownToolName}" ${definition.defaultUnavailableMessage}`;
  }

  const settingEnabled = config.isTodoWriteEnabled();
  const permissionManager = config.getPermissionManager();
  const denyRule = permissionManager?.findMatchingDenyRule({
    toolName: canonicalName,
  });
  const omittedFromCoreTools =
    permissionManager?.isToolDisabledByCoreToolsAllowList(canonicalName) ===
    true;

  if (workspaceDisabled) {
    const settingAction = settingEnabled
      ? ''
      : ` Also enable ${definition.setting}.`;
    return `Tool "${unknownToolName}" has been disabled for this workspace via the workspace tools toggle. Re-enable it there.${settingAction} Restart Qwen Code after updating these controls.`;
  }

  if (denyRule) {
    const settingAction = settingEnabled
      ? ''
      : ` Enable ${definition.setting} as well.`;
    return `Tool "${unknownToolName}" is blocked by the permissions.deny or --exclude-tools rule "${denyRule}".${settingAction} Remove the deny rule and restart Qwen Code.`;
  }

  if (omittedFromCoreTools) {
    const settingAction = settingEnabled
      ? ''
      : ` Enable ${definition.setting} as well.`;
    return `Tool "${unknownToolName}" is not listed in the active core tools allowlist (--core-tools or settings tools.core).${settingAction} Add it to the allowlist and restart Qwen Code.`;
  }

  if (!settingEnabled) {
    return `Tool "${unknownToolName}" ${definition.defaultUnavailableMessage}`;
  }

  return `Tool "${unknownToolName}" is enabled by ${definition.setting} but is blocked by active tool registration rules. Check permissions.deny, --exclude-tools, and tools.core or --core-tools, then restart Qwen Code.`;
}

function extractTextFromPartListUnion(c: PartListUnion): string {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    const parts = toParts(c);
    return parts.map((p) => p.text ?? '').join('\n');
  }
  if (c && typeof c === 'object') {
    if ('text' in c) {
      const text = (c as { text?: string }).text;
      if (typeof text === 'string') return text;
    }
    if ('functionResponse' in c) {
      const fr = (
        c as {
          functionResponse?: { response?: Record<string, unknown> };
        }
      ).functionResponse;
      const resp = fr?.response;
      if (resp) {
        if (typeof resp['output'] === 'string') return resp['output'];
        if (typeof resp['error'] === 'string') return resp['error'];
        if (typeof resp['content'] === 'string') return resp['content'];
      }
    }
  }
  return '';
}

export function getToolResultErrorMessage(
  result: ToolResult,
): string | undefined {
  if (result.error) return result.error.message;
  if (result.isError !== true) return undefined;
  const body = extractTextFromPartListUnion(result.llmContent);
  return body.trim() ? body : 'Tool reported an error.';
}

function extractCodeModeToolOutput(parts: Part[]): string {
  return parts
    .map((part) => {
      if (typeof part.text === 'string') return part.text;
      const response = part.functionResponse?.response;
      if (!response) return '';
      const value =
        response['output'] ?? response['error'] ?? response['content'] ?? '';
      return typeof value === 'string' ? value : JSON.stringify(value);
    })
    .filter(Boolean)
    .join('\n');
}

const CODE_MODE_BATCH_WINDOW_MS = 5;

interface CodeModeTiming {
  startTime: number;
  endTime?: number;
  pending: number;
  children: CodeModeToolTiming;
  unallocated: ToolTimeRange[];
}

interface ToolApiTiming {
  ranges: ToolTimeRange[];
  executionStartedAt?: number;
  notification?: PermissionNotificationTiming;
}

/**
 * Builds the failure ToolResult surfaced when a tool call exceeds the
 * execution timeout. Reported as a normal tool error so the model can adapt
 * (narrow scope, retry, etc.) instead of the session hanging.
 */
function createToolTimeoutResult(timeoutMs: number): ToolResult {
  const display =
    timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)}s` : `${timeoutMs}ms`;
  const message =
    `Tool execution timed out after ${display}. ` +
    `The tool may be stuck or operating on too large a scope.`;
  return {
    llmContent: message,
    returnDisplay: message,
    error: { message, type: ToolErrorType.EXECUTION_TIMEOUT },
  };
}

const TRUNCATION_PARAM_GUIDANCE =
  'Note: Your previous response was truncated due to max_tokens limit, ' +
  'which caused incomplete tool call parameters. ' +
  'Please retry the tool call with complete parameters. ' +
  'If the content is too large for a single response, ' +
  'you MUST split it into smaller parts: ' +
  'first write_file with a skeleton/partial content, ' +
  'then use edit to add the remaining sections incrementally.';

export const TRUNCATION_EDIT_REJECTION =
  'Your previous response was truncated due to max_tokens limit, ' +
  'which produced incomplete file content. ' +
  'The tool call has been rejected to prevent writing ' +
  'truncated content to the file. ' +
  'You MUST split the content into smaller parts: ' +
  'first write_file with a skeleton/partial content, ' +
  'then use edit to add the remaining sections incrementally. ' +
  'Do NOT retry with the same large content.';

// The two pairs below are deliberately split by *cause*, not just by tool
// kind. Blaming max_tokens for a response whose own usage disproves a
// token-limit cut sends the model into identical retries that burn turns
// (QwenLM/qwen-code#12970), so the malformed-generation case gets guidance
// that matches what actually went wrong. The data-loss guard itself stays
// armed for both: incomplete arguments mean incomplete file content either
// way, regardless of what cut them off.
/** Validation-failure note when the output limit was *not* the cause. */
const INCOMPLETE_ARGS_PARAM_GUIDANCE =
  "Note: This tool call's arguments arrived incomplete, but the response did " +
  'not come close to the max_tokens limit, so this was malformed generation ' +
  'rather than truncation. Retrying the same call unchanged will fail the same ' +
  'way. Issue one tool call per turn and send schema-valid parameters — in ' +
  "particular, do not nest one call's argument object inside another's.";

/** Edit rejection when the output limit was *not* the cause. */
export const INCOMPLETE_ARGS_EDIT_REJECTION =
  "This tool call's arguments arrived incomplete, so the file content would " +
  'have been partial. The response did not come close to the max_tokens limit, ' +
  'so this was malformed generation rather than truncation. The tool call has ' +
  'been rejected to prevent writing incomplete content to the file. Re-issue ' +
  'it as the only tool call this turn with the full content, or write a ' +
  'skeleton first and add the rest with incremental edits. ' +
  'Do NOT retry unchanged.';

async function safelyFirePostToolUseFailureHook(
  messageBus: MessageBus | undefined,
  toolUseId: string,
  toolName: string,
  toolInput: Record<string, unknown>,
  errorMessage: string,
  isInterrupt: boolean,
  turnSignal: AbortSignal,
  permissionMode?: string,
  tool_call_id?: string,
  durationMs?: number,
  owner?: HookExecutionOwner,
): Promise<PostToolHookResult<PostToolUseFailureHookResult>> {
  try {
    return await waitForPostToolHook<
      PostToolHookResult<PostToolUseFailureHookResult>
    >(turnSignal, { waitInterrupted: true }, (hookSignal) =>
      firePostToolUseFailureHook(
        messageBus,
        toolUseId,
        toolName,
        toolInput,
        errorMessage,
        isInterrupt,
        permissionMode,
        // An interrupt still emits the failure hook. Its result is no longer
        // needed by the ending turn.
        isInterrupt && hookSignal.aborted ? undefined : hookSignal,
        tool_call_id,
        durationMs,
        owner,
      ),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    debugLogger.warn(
      `PostToolUseFailure hook failed for ${toolName}: ${message}`,
    );
    return { hookError: message };
  }
}

export type ValidatingToolCall = {
  status: 'validating';
  request: ToolCallRequestInfo;
  tool: AnyDeclarativeTool;
  invocation: AnyToolInvocation;
  startTime?: number;
  outcome?: ToolConfirmationOutcome;
};

export type ScheduledToolCall = {
  status: 'scheduled';
  request: ToolCallRequestInfo;
  tool: AnyDeclarativeTool;
  invocation: AnyToolInvocation;
  startTime?: number;
  outcome?: ToolConfirmationOutcome;
};

type CoreToolCallResponseInfo = ToolCallResponseInfo & {
  executionStatus: ToolExecutionStatus;
};

export type ErroredToolCall = {
  status: 'error';
  invocation?: AnyToolInvocation;
  request: ToolCallRequestInfo;
  response: ToolCallResponseInfo;
  tool?: AnyDeclarativeTool;
  /**
   * When `durationMs` started counting (epoch ms). Absent on a call that never
   * reached scheduling, whose `durationMs` is a placeholder.
   */
  startTime?: number;
  durationMs?: number;
  outcome?: ToolConfirmationOutcome;
};

export type SuccessfulToolCall = {
  status: 'success';
  request: ToolCallRequestInfo;
  tool: AnyDeclarativeTool;
  response: ToolCallResponseInfo;
  invocation: AnyToolInvocation;
  /**
   * When `durationMs` started counting (epoch ms). Absent on a call that never
   * reached scheduling, whose `durationMs` is a placeholder.
   */
  startTime?: number;
  durationMs?: number;
  outcome?: ToolConfirmationOutcome;
};

export type ExecutingToolCall = {
  status: 'executing';
  request: ToolCallRequestInfo;
  tool: AnyDeclarativeTool;
  invocation: AnyToolInvocation;
  liveOutput?: ToolResultDisplay;
  /** Timestamp when the tool was first scheduled (validating). */
  startTime?: number;
  /**
   * Timestamp when the tool actually began executing (after any
   * approval/scheduling wait). Use this for "how long has this been
   * running" displays; prefer it over startTime to exclude approval time.
   */
  executionStartTime?: number;
  outcome?: ToolConfirmationOutcome;
  pid?: number;
  /**
   * Set during a foreground shell-tool invocation: the AbortController
   * the user/UI can fire (with `signal.reason = { kind: 'background' }`)
   * to promote the running command to a background entry. Set right
   * after `setPidCallback` fires (see ShellTool.execute), cleared
   * implicitly when the tool transitions to a terminal status. Only
   * meaningful for the shell tool's foreground path; absent on every
   * other tool kind.
   */
  promoteAbortController?: AbortController;
};

export type CancelledToolCall = {
  status: 'cancelled';
  request: ToolCallRequestInfo;
  response: ToolCallResponseInfo;
  tool?: AnyDeclarativeTool;
  invocation?: AnyToolInvocation;
  /**
   * When `durationMs` started counting (epoch ms). Absent on a call that never
   * reached scheduling, whose `durationMs` is a placeholder.
   */
  startTime?: number;
  durationMs?: number;
  outcome?: ToolConfirmationOutcome;
};

export type WaitingToolCall = {
  status: 'awaiting_approval';
  request: ToolCallRequestInfo;
  tool: AnyDeclarativeTool;
  invocation: AnyToolInvocation;
  confirmationDetails: ToolCallConfirmationDetails;
  startTime?: number;
  outcome?: ToolConfirmationOutcome;
};

export type Status = ToolCall['status'];

/**
 * Closed allowlist of tool names whose inputs name actual filesystem
 * paths under the project root. Restricting `extractToolFilePaths` to
 * this set prevents MCP tools (where `Record<string, unknown>` input
 * conventions reuse `path` / `paths` for HTTP routes, JSON keys, search
 * queries, etc.) from feeding non-filesystem strings into
 * ConditionalRulesRegistry / SkillActivationRegistry — which would
 * resolve them under projectRoot, normalize, and false-match against
 * skill globs (e.g. `paths: ['**']` would activate on every MCP call).
 *
 * Custom FS tools added later need to opt in here. A future enhancement
 * could replace this with a per-tool `pathFields?: string[]` annotation
 * on tool declarations; the allowlist is the minimum-surface fix.
 */
const FS_PATH_TOOL_NAMES: ReadonlySet<string> = new Set<string>([
  ToolNames.READ_FILE,
  ToolNames.ZOOM_IMAGE,
  ToolNames.EDIT,
  ToolNames.WRITE_FILE,
  ToolNames.GREP,
  ToolNames.GLOB,
  ToolNames.LS,
  ToolNames.LSP,
  ToolNames.NOTEBOOK_EDIT,
  ToolNames.DISPLAY_IMAGE,
]);

function isFilesystemPathTool(toolName: string): boolean {
  return FS_PATH_TOOL_NAMES.has(canonicalToolName(toolName));
}

/**
 * Trim trailing forward / back slashes from a path-shaped string without
 * a regex. The regex form `s.replace(/[\\/]+$/, '')` is functionally
 * equivalent but CodeQL #145 flags `+` on uncontrolled input as a
 * polynomial ReDoS candidate; the loop is O(n) on the trailing
 * separator run, no different from the regex engine, but quieter.
 */
function trimTrailingSlash(s: string): string {
  let trimmed = s;
  while (trimmed.endsWith('/') || trimmed.endsWith('\\')) {
    trimmed = trimmed.slice(0, -1);
  }
  return trimmed;
}

/**
 * Combine a search-root path and a path-shaped glob into the effective
 * selector that the tool actually walks. Used by GLOB (`path` + `pattern`)
 * and GREP (`path` + `glob`). Plain string concat (rather than
 * `path.join`) so we don't (1) emit OS-specific backslashes on Windows
 * and silently diverge from the forward-slash form the activation
 * registry matches against, or (2) collapse `..` segments and lose
 * information about which directory the call escaped from.
 */
function joinSearchRootAndGlob(
  searchRoot: string | undefined,
  globField: string,
): string {
  if (!searchRoot || searchRoot.length === 0) return globField;
  return `${trimTrailingSlash(searchRoot)}/${globField}`;
}

/**
 * For LSP-shaped inputs, normalize `filePath`-style strings into project
 * candidates. Accepts a plain absolute/relative path or a `file://` URI;
 * silently drops other URI schemes (`http://`, `git://`, etc.) so an
 * LSP call against a non-file resource cannot reach the activation
 * registry as if it had touched a project file.
 */
function pushLspPathCandidate(out: string[], v: unknown): void {
  if (typeof v !== 'string' || v.length === 0) return;
  if (v.startsWith('file://')) {
    try {
      out.push(fileURLToPath(v));
    } catch {
      // Malformed file URI — drop silently rather than corrupt the
      // activation pipeline.
    }
    return;
  }
  if (v.includes('://')) return; // non-file URI scheme: ignore
  out.push(v);
}

/**
 * Pull the filesystem path-bearing fields out of a tool's input.
 * Per-tool dispatcher because the field name and shape differ:
 *
 *  - read_file / zoom_image / edit / write_file → `file_path`
 *  - notebook_edit → `notebook_path`
 *  - list_directory → `path` (search root)
 *  - glob → `path` (search root, optional) + `pattern` (path-shaped
 *    selector); `<path>/<pattern>` is the effective glob walked
 *  - grep_search → `path` (search root, optional) + `glob` (path-shaped
 *    file filter); `pattern` is a regex on contents, NOT a path
 *  - lsp → `filePath` (URI-aware: `file://` accepted, others dropped)
 *    plus `callHierarchyItem.uri` for incomingCalls / outgoingCalls
 *
 * Used by ConditionalRulesRegistry / SkillActivationRegistry hooks to
 * route every project-relative path the tool actually touched through
 * the same activation pipeline. Returns `[]` for tool names outside
 * `FS_PATH_TOOL_NAMES` — see that set's docstring for why this is gated.
 */
export function extractToolFilePaths(
  toolName: string,
  toolInput: unknown,
): string[] {
  // Canonicalize legacy aliases (e.g. `replace` → `edit`,
  // `search_file_content` → `grep_search`) before the allowlist check.
  // The tool registry resolves these at execution time, so a tool call
  // like `replace({ file_path: 'src/App.tsx' })` actually runs EditTool;
  // gating only on the canonical name closes the alias-bypass hole.
  const canonical = canonicalToolName(toolName);
  if (!FS_PATH_TOOL_NAMES.has(canonical)) {
    // Surface allowlist gaps at debug level when a non-FS tool's input
    // *looks* path-shaped: we silently skip path activation for it, but
    // the field naming suggests it might be a real FS tool that just
    // hasn't been added to FS_PATH_TOOL_NAMES yet (or an MCP tool whose
    // input convention legitimately reuses these field names — both are
    // worth the debug breadcrumb when chasing "why didn't my path-gated
    // skill activate?"). Cheap object-property reads, only fires when
    // the user has DEBUG=tool-scheduler enabled, no production noise.
    if (toolInput && typeof toolInput === 'object') {
      const obj = toolInput as Record<string, unknown>;
      if (
        typeof obj['file_path'] === 'string' ||
        typeof obj['filePath'] === 'string' ||
        typeof obj['path'] === 'string' ||
        Array.isArray(obj['paths'])
      ) {
        debugLogger.debug(
          `Tool "${toolName}" (canonical "${canonical}") has path-like input fields ` +
            `but is not in FS_PATH_TOOL_NAMES — path-gated skills / conditional rules ` +
            `will not see its paths. If this is a filesystem tool, add it to the allowlist.`,
        );
      }
    }
    return [];
  }
  if (!toolInput || typeof toolInput !== 'object') return [];
  const obj = toolInput as Record<string, unknown>;
  const out: string[] = [];
  const push = (v: unknown): void => {
    if (typeof v === 'string' && v.length > 0) out.push(v);
  };

  switch (canonical) {
    case ToolNames.LSP: {
      // `filePath` may be a plain path, a `file://` URI, or a non-file
      // URI (`http://`, `git://`, etc.). Only the first two correspond
      // to project files — everything else must be ignored, otherwise
      // an LSP call on a non-file resource could activate path-gated
      // skills without the model having touched the project.
      pushLspPathCandidate(out, obj['filePath']);
      // incomingCalls / outgoingCalls operate on `callHierarchyItem.uri`,
      // not the top-level `filePath`. Without this, the model can follow
      // a call hierarchy through a project file and never trigger
      // activation for a skill scoped to that file.
      const item = obj['callHierarchyItem'];
      if (item && typeof item === 'object') {
        pushLspPathCandidate(out, (item as Record<string, unknown>)['uri']);
      }
      return out;
    }

    case ToolNames.GLOB: {
      const pathField = obj['path'];
      const patternField = obj['pattern'];
      // The standalone search-root candidate (so a broad skill keyed on
      // `paths: ['src/**']` still activates from `glob({ path: 'src' })`).
      push(pathField);
      // `pattern` is the actual selector. Combine with `path` to form
      // the effective walked glob.
      if (typeof patternField === 'string' && patternField.length > 0) {
        push(
          joinSearchRootAndGlob(
            typeof pathField === 'string' ? pathField : undefined,
            patternField,
          ),
        );
      }
      return out;
    }

    case ToolNames.GREP: {
      const pathField = obj['path'];
      const globField = obj['glob'];
      push(pathField);
      // `glob` is the path-shaped file filter (NOT `pattern`, which is a
      // regex on contents). Combine with `path` for the effective
      // filter selector.
      if (typeof globField === 'string' && globField.length > 0) {
        push(
          joinSearchRootAndGlob(
            typeof pathField === 'string' ? pathField : undefined,
            globField,
          ),
        );
      }
      return out;
    }

    case ToolNames.LS:
      push(obj['path']);
      return out;

    case ToolNames.READ_FILE:
    case ToolNames.ZOOM_IMAGE:
    case ToolNames.EDIT:
    case ToolNames.WRITE_FILE:
    case ToolNames.DISPLAY_IMAGE:
      push(obj['file_path']);
      return out;

    case ToolNames.NOTEBOOK_EDIT:
      push(obj['notebook_path']);
      return out;

    default:
      push(obj['file_path']);
      return out;
  }
}

export type ConfirmHandler = (
  toolCall: WaitingToolCall,
) => Promise<ToolConfirmationOutcome>;

export type OutputUpdateHandler = (
  toolCallId: string,
  outputChunk: ToolResultDisplay,
) => void;

export type AllToolCallsCompleteHandler = (
  completedToolCalls: CompletedToolCall[],
) => Promise<void>;

export type ToolCallsUpdateHandler = (toolCalls: ToolCall[]) => void;

/**
 * Formats tool output for a Gemini FunctionResponse.
 */
function createFunctionResponsePart(
  callId: string,
  toolName: string,
  output: string,
  mediaParts?: FunctionResponsePart[],
): Part {
  const functionResponse: FunctionResponse = {
    id: callId,
    name: toolName,
    response: { output },
    ...(mediaParts && mediaParts.length > 0 ? { parts: mediaParts } : {}),
  };

  return {
    functionResponse,
  };
}

export function convertToFunctionResponse(
  toolName: string,
  callId: string,
  llmContent: PartListUnion,
  producerResult?: Pick<
    ToolResult,
    | 'rawOutputSize'
    | 'truncatedByProducer'
    | 'recoveryText'
    | 'persistedOutputFiles'
    | 'fallbackPersistedOutputFiles'
    | 'skillRestoreEffects'
  >,
  config?: Pick<Config, 'getChatCompression'>,
): Part[] {
  const processed = measureToolOutput(llmContent, config);
  let rawSize: ReturnType<typeof measureToolOutput> | undefined;
  let recovery: ToolOutputRecovery = {};
  try {
    if (producerResult) {
      // A producer that bounds its own render declares null, so its raw size
      // is unknown. Anything undeclared is an ordinary producer whose body is
      // complete, and `processed` already measured it.
      rawSize =
        producerResult.rawOutputSize === null
          ? undefined
          : (producerResult.rawOutputSize ?? processed);
      recovery = {
        text: producerResult.recoveryText,
        persistedOutputFiles: producerResult.persistedOutputFiles,
        fallbackPersistedOutputFiles:
          producerResult.fallbackPersistedOutputFiles,
      };
    }
  } catch {
    // Optional observation metadata must not change a tool's outcome.
  }
  const parts = convertToFunctionResponseParts(toolName, callId, llmContent);
  const skillRestoreEffects = producerResult?.skillRestoreEffects;
  return attachToolOutputRecovery(
    attachToolOutputProvenance(
      skillRestoreEffects === undefined
        ? parts
        : parts.map((part) => ({
            ...part,
            partMetadata: {
              ...part.partMetadata,
              [SKILL_RESTORE_EFFECTS_METADATA]: skillRestoreEffects,
            },
          })),
      {
        callId,
        toolName,
        promptId: '',
        toolType: toolName.startsWith('mcp__') ? 'mcp' : 'native',
        rawSize,
        truncated:
          producerResult?.truncatedByProducer === true
            ? true
            : rawSize === undefined
              ? undefined
              : rawSize.chars > processed.chars,
      },
    ),
    recovery,
  );
}

function convertToFunctionResponseParts(
  toolName: string,
  callId: string,
  llmContent: PartListUnion,
): Part[] {
  const contentToProcess =
    Array.isArray(llmContent) && llmContent.length === 1
      ? llmContent[0]
      : llmContent;

  if (typeof contentToProcess === 'string') {
    return [createFunctionResponsePart(callId, toolName, contentToProcess)];
  }

  if (Array.isArray(contentToProcess)) {
    // Extract text and media from all parts so that EVERYTHING is inside
    // the FunctionResponse.
    const textParts: string[] = [];
    const mediaParts: FunctionResponsePart[] = [];

    for (const part of toParts(contentToProcess)) {
      if (part.text !== undefined) {
        textParts.push(part.text);
      } else if (part.inlineData) {
        mediaParts.push({ inlineData: part.inlineData });
      } else if (part.fileData) {
        mediaParts.push({ fileData: part.fileData });
      }
      // Other exotic part types (e.g. functionCall) are intentionally
      // dropped here – they should not appear inside tool results.
    }

    const output =
      textParts.length > 0 ? textParts.join('\n') : TOOL_SUCCEEDED_OUTPUT;
    return [createFunctionResponsePart(callId, toolName, output, mediaParts)];
  }

  // After this point, contentToProcess is a single Part object.
  if (contentToProcess.functionResponse) {
    if (contentToProcess.functionResponse.response?.['content']) {
      const stringifiedOutput =
        getResponseTextFromParts(
          contentToProcess.functionResponse.response['content'] as Part[],
        ) || '';
      return [createFunctionResponsePart(callId, toolName, stringifiedOutput)];
    }
    // It's a functionResponse that we should pass through as is.
    return [contentToProcess];
  }

  if (contentToProcess.inlineData || contentToProcess.fileData) {
    const mediaParts: FunctionResponsePart[] = [];
    if (contentToProcess.inlineData) {
      mediaParts.push({ inlineData: contentToProcess.inlineData });
    }
    if (contentToProcess.fileData) {
      mediaParts.push({ fileData: contentToProcess.fileData });
    }

    const functionResponse = createFunctionResponsePart(
      callId,
      toolName,
      '',
      mediaParts,
    );
    return [functionResponse];
  }

  if (contentToProcess.text !== undefined) {
    return [
      createFunctionResponsePart(callId, toolName, contentToProcess.text),
    ];
  }

  // Default case for other kinds of parts.
  return [createFunctionResponsePart(callId, toolName, TOOL_SUCCEEDED_OUTPUT)];
}

export function convertToFunctionErrorResponse(
  toolName: string,
  callId: string,
  llmContent: PartListUnion,
  fallbackError: string,
  config?: Pick<Config, 'getChatCompression'>,
): Part[] {
  // No producerResult: the body those parts are built from is replaced by
  // `error` below, so a size measured on it would describe a body that was
  // never submitted (#13652 R4-1). The error path reports an unknown raw size,
  // matching observeProducerOutput's settled-error path.
  return convertToFunctionResponse(
    toolName,
    callId,
    llmContent,
    undefined,
    config,
  ).map((part) => {
    const functionResponse = part.functionResponse;
    if (!functionResponse) return part;

    const response = functionResponse.response ?? {};
    const existingError = response['error'];
    const output = response['output'];
    const error =
      typeof existingError === 'string' && existingError.trim()
        ? existingError
        : typeof output === 'string' &&
            output.trim() &&
            output !== TOOL_SUCCEEDED_OUTPUT
          ? output
          : fallbackError;
    const { output: _output, ...responseWithoutOutput } = response;

    return {
      ...part,
      functionResponse: {
        ...functionResponse,
        response: { ...responseWithoutOutput, error },
      },
    };
  });
}

function toParts(input: PartListUnion): Part[] {
  const parts: Part[] = [];
  for (const part of Array.isArray(input) ? input : [input]) {
    if (typeof part === 'string') {
      parts.push({ text: part });
    } else if (part) {
      parts.push(part);
    }
  }
  return parts;
}

type SchedulerToolCallRequestInfo = ToolCallRequestInfo & {
  modelFacingName?: string;
  modelFacingArgs?: Record<string, unknown>;
  originalShellCommand?: string | null;
  bridgeResolutionError?: {
    error: Error;
    type: ToolErrorType;
  };
};

function getModelFacingToolName(request: ToolCallRequestInfo): string {
  return (
    (request as SchedulerToolCallRequestInfo).modelFacingName ?? request.name
  );
}

const createErrorResponse = (
  request: ToolCallRequestInfo,
  error: Error,
  errorType: ToolErrorType,
  executionStatus: ToolExecutionStatus,
  artifacts?: ToolArtifact[],
  resultDisplay?: ToolResultDisplay,
): CoreToolCallResponseInfo => {
  const errorMessage =
    getModelFacingToolName(request) === ToolNames.TOOL_CALL &&
    executionStatus === 'not_started' &&
    !error.message.startsWith(DEFERRED_TOOL_CALL_REFUSAL_PREFIX)
      ? `${DEFERRED_TOOL_CALL_REFUSAL_PREFIX}${error.message}`
      : error.message;
  return {
    callId: request.callId,
    error,
    responseParts: [
      {
        functionResponse: {
          id: request.callId,
          name: getModelFacingToolName(request),
          response: { error: errorMessage },
        },
      },
    ],
    resultDisplay: resultDisplay ?? error.message,
    errorType,
    executionStatus,
    contentLength: errorMessage.length,
    ...(artifacts && artifacts.length > 0 ? { artifacts } : {}),
  };
};

export const createCancelledResponse = (
  request: ToolCallRequestInfo,
  reason: string,
  executionStatus: ToolExecutionStatus,
  artifacts?: ToolArtifact[],
  // Disk references and bridge notices survive cancellation: dropping the
  // model-visible output must not orphan files already persisted to disk.
  persistedOutputFiles?: string[],
  visionBridgeNotice?: string,
  // A producer that reported its own interrupted work by returning (the shell
  // tool on user cancel) already described what ran before the kill. Keep that
  // text: the cancellation notice says the call never finished, the detail says
  // how far it got.
  detail?: string,
): CoreToolCallResponseInfo => {
  const cancellationPrefix =
    getModelFacingToolName(request) === ToolNames.TOOL_CALL &&
    executionStatus === 'not_started'
      ? DEFERRED_TOOL_CALL_CANCELLATION_PREFIX
      : '';
  const errorDetail = detail?.trim() ? `\n\n${detail}` : '';
  const errorMessage = `${cancellationPrefix}[Operation Cancelled] Reason: ${reason}${errorDetail}`;
  return {
    callId: request.callId,
    responseParts: [
      {
        functionResponse: {
          id: request.callId,
          name: getModelFacingToolName(request),
          response: { error: errorMessage },
        },
      },
    ],
    resultDisplay: undefined,
    error: undefined,
    errorType: undefined,
    executionStatus,
    contentLength: errorMessage.length,
    ...(artifacts && artifacts.length > 0 ? { artifacts } : {}),
    ...(persistedOutputFiles !== undefined ? { persistedOutputFiles } : {}),
    ...(visionBridgeNotice !== undefined ? { visionBridgeNotice } : {}),
  };
};

function isToolCallResponseInfo(value: unknown): value is ToolCallResponseInfo {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Partial<ToolCallResponseInfo>;
  return (
    typeof candidate.callId === 'string' &&
    Array.isArray(candidate.responseParts)
  );
}

function serializeToolResponse(
  response: ToolCallResponseInfo,
): Record<string, unknown> {
  // Keep this payload aligned with the persisted ToolCallResponseInfo fields
  // hook authors need for batch-level auditing.
  return {
    response_parts: response.responseParts.map(summarizeBatchResponsePart),
    result_display: response.resultDisplay,
    error: response.error?.message,
    error_type: response.errorType,
    execution_status: response.executionStatus,
    content_length: response.contentLength,
    ...(response.visionBridgeNotice !== undefined
      ? { vision_bridge_notice: response.visionBridgeNotice }
      : {}),
  };
}

function summarizeBatchResponsePart(part: Part): Part {
  const summarized = part.inlineData
    ? {
        ...part,
        inlineData: {
          mimeType: part.inlineData.mimeType,
          data: '<binary omitted>',
        },
      }
    : part;

  if (!summarized.functionResponse?.parts) {
    return summarized;
  }

  return {
    ...summarized,
    functionResponse: {
      ...summarized.functionResponse,
      parts: summarized.functionResponse.parts.map(summarizeBatchResponsePart),
    },
  };
}

function toPostToolBatchToolCall(
  call: CompletedToolCall,
): PostToolBatchToolCall {
  return {
    tool_name: call.request.name,
    tool_input: call.request.args,
    tool_use_id: call.request.callId,
    tool_call_id: call.request.callId,
    // Note: tool_use_id here is also populated from call.request.callId, so
    // tool_call_id duplicates the same value under a different name. The
    // semantics of tool_use_id are inconsistent across hook events (synthetic
    // in Pre/Post/Failure, API ID in PostToolBatch).
    status: call.status,
    tool_response: serializeToolResponse(call.response),
  };
}

function appendContextToResponsePart(
  part: Part,
  additionalContext: string,
): Part {
  if (!part.functionResponse) {
    debugLogger.warn(
      'appendContextToResponsePart: no functionResponse on part, additionalContext dropped',
    );
    return part;
  }
  return appendTextToFunctionResponse(part, additionalContext);
}

function appendContextToToolResponse(
  response: ToolCallResponseInfo,
  additionalContext: string | undefined,
): ToolCallResponseInfo {
  if (!additionalContext || response.responseParts.length === 0) {
    return response;
  }

  const responseParts = [...response.responseParts];
  const lastIndex = responseParts.length - 1;
  const appendedPart = appendContextToResponsePart(
    responseParts[lastIndex],
    additionalContext,
  );
  if (appendedPart === responseParts[lastIndex]) {
    return response;
  }
  responseParts[lastIndex] = appendedPart;

  return {
    ...response,
    responseParts,
    contentLength:
      response.contentLength !== undefined
        ? response.contentLength + additionalContext.length + 2
        : undefined,
  };
}

function withPostToolBatchAdditionalContext(
  completedCalls: CompletedToolCall[],
  additionalContext: string | undefined,
): CompletedToolCall[] {
  if (!additionalContext || completedCalls.length === 0) {
    return completedCalls;
  }

  const calls = [...completedCalls];
  const lastIndex = calls.length - 1;
  calls[lastIndex] = {
    ...calls[lastIndex],
    response: appendContextToToolResponse(
      calls[lastIndex].response,
      additionalContext,
    ),
  } as CompletedToolCall;
  return calls;
}

function withPostToolBatchArtifacts(
  completedCalls: CompletedToolCall[],
  artifacts: ToolArtifact[] | undefined,
): CompletedToolCall[] {
  if (!artifacts || artifacts.length === 0 || completedCalls.length === 0) {
    return completedCalls;
  }

  const calls = [...completedCalls];
  const lastIndex = calls.length - 1;
  const lastCall = calls[lastIndex];
  if (!lastCall) {
    return completedCalls;
  }

  // PostToolBatch hook output is batch-level and carries no per-call target.
  // Attach it to the last completed call so the bridge receives it once.
  const existingArtifacts = lastCall.response.artifacts ?? [];
  calls[lastIndex] = {
    ...lastCall,
    response: {
      ...lastCall.response,
      artifacts: [...existingArtifacts, ...artifacts],
    },
  };
  return calls;
}

function withPostToolBatchStop(
  completedCalls: CompletedToolCall[],
  stopReason: string,
): CompletedToolCall[] {
  if (completedCalls.length === 0) {
    return completedCalls;
  }

  const calls = [...completedCalls];
  const lastCall = calls[calls.length - 1];
  const executionStatus = lastCall.response.executionStatus;
  // A batch stop must not invent an outcome the tool never produced:
  // when the replaced response had no executionStatus, omit it here too.
  const { executionStatus: _es, ...baseResponse } = createErrorResponse(
    lastCall.request,
    new Error(stopReason),
    ToolErrorType.EXECUTION_DENIED,
    executionStatus ?? 'not_started',
  );
  const response: ToolCallResponseInfo =
    executionStatus !== undefined
      ? { ...baseResponse, executionStatus }
      : baseResponse;
  calls[calls.length - 1] = {
    ...lastCall,
    status: 'error',
    response,
    outcome: undefined,
  } as ErroredToolCall;
  return calls;
}

interface CoreToolSchedulerOptions {
  hasSessionAccess?: (
    request: ToolCallRequestInfo,
    target: string,
  ) => Promise<boolean>;
  /**
   * Awaited after a batch's calls settle and before their hook context is
   * taken, so a turn cancelled while the host reports the results drops it.
   */
  beforeHookContexts?: () => Promise<void>;
  onManagedRuntimeOutcomeUnknown?: (
    error: ManagedRuntimeOutcomeUnknownError,
    callId: string,
  ) => void;
  onManagedRuntimeBatchFailed?: (
    error: ManagedRuntimeOutcomeUnknownError,
  ) => void;
  onToolExecutionStarted?: (callId: string, startedAt: number) => void;
  onToolExecutionSettled?: (
    callId: string,
    status: ToolExecutionStatus,
    durationMs: number,
  ) => void;
  /**
   * Register execution and finalization for an owner that requires settlement.
   * After a synthetic timeout, also wait for the actual tool invocation.
   */
  trackToolSettlement?: (work: Promise<unknown>) => void;
  onToolTimeoutPending?: (
    request: ToolCallRequestInfo,
    timeoutMs: number,
  ) => void;
  onManagedToolExecutionSettled?: (callId: string) => void;
  /** Retry counts from earlier schedulers, so a retry loop spans batches. */
  validationRetryCounts?: Map<string, number>;
  config: Config;
  getConditionalRulesRegistry?: Config['getConditionalRulesRegistry'];
  outputUpdateHandler?: OutputUpdateHandler;
  onAllToolCallsComplete?: AllToolCallsCompleteHandler;
  onToolCallsUpdate?: ToolCallsUpdateHandler;
  getPreferredEditor: () => EditorType | undefined;
  onEditorClose: () => void;
  /**
   * Optional recording service for direct scheduler consumers.
   * Aggregating runtimes record at their outer boundary instead.
   */
  chatRecordingService?: ChatRecordingService;
  onToolResultFullTurnModel?: (model: string) => boolean;
  /**
   * Runs serially, in request order, before each scheduled call is launched,
   * so an owner can count or stop launches exactly. A concurrent batch asks
   * for every call that fits in flight before launching any of them. Calls
   * an `exec` script makes are not asked. Returning false cancels the call
   * as `not_started`.
   */
  beforeToolLaunch?: (call: ScheduledToolCall) => boolean | Promise<boolean>;
  /** Whether the owning agent loop has already settled. */
  isFinished?: () => boolean;
  /** Keep cancelled Code Mode batches open for the owning loop's deadline. */
  waitForNestedToolSettlement?: boolean;
  /** Lets an outer owner suppress a scheduler result it already emitted. */
  shouldObserveProducer?: (callId: string) => boolean;
  /**
   * Whether the model this scheduler serves was DECLARED the Skill tool.
   *
   * The skill-activation reminder must not announce a skill to a model that
   * cannot invoke one, and the registry cannot answer that: `SKILL` stays
   * registered while a `tools.eager` allowlist defers its schema, and a
   * subagent running an explicit `tools` list may never have it declared —
   * nor is being declared sufficient, since a fork can keep a declaration it
   * is forbidden to execute. An owner that filters either passes its own
   * predicate here.
   *
   * It is NOT the predicate behind the startup `<available_skills>` snapshot,
   * and the two are independent rather than ordered. The snapshot is decided
   * before any declarations exist, so it answers from configuration; this
   * answers from the declarations that were sent. Either can say yes where
   * the other says no: a string list carrying an inline `skill` declaration
   * is declared here but invisible to the snapshot, and a `skill` the
   * permission layer kept unregistered is the reverse. Do not reason from one
   * to the other.
   *
   * Omitted, the scheduler falls back to the registry, which is correct for
   * an owner that declares whatever it registers.
   */
  hasSkillTool?: () => boolean;
  /**
   * Whether the resolved TARGET of a tool_call bridge request may execute.
   *
   * The outer owner's execution allowlist gates the model-emitted name, but
   * for bridge requests that name is always `tool_call` — the allowlist must
   * be re-checked against the resolved target, or a fork whose declarations
   * include `tool_call` could reach any registered deferred tool through the
   * bridge regardless of its allowlist. Return false to reject the target
   * with an execution-denied error. Omitted, targets are unrestricted here
   * (owners without an execution allowlist).
   */
  isToolExecutionAllowed?: (toolName: string) => boolean;
  modToolCheck?: ModToolCheck;
  /**
   * The owner's own refusal of a call, checked with the input the PreToolUse
   * hook and the media-policy gate left, before the call is built. A message
   * fails the call as execution-denied.
   */
  refuseToolCall?: (request: ToolCallRequestInfo) => string | undefined;
  /**
   * The owner's last check of a call, after the invocation guard and before
   * the call's approved permission updates apply. A message cancels the call
   * as not started. Calls an `exec` script makes are checked too.
   */
  cancelToolCall?: (request: ToolCallRequestInfo) => string | undefined;
  /** Whether a resolved tool instance is trusted by the host without permission checks. */
  isTrustedTool?: (tool: AnyDeclarativeTool) => boolean;
  /**
   * Refuses any call that reaches interactive approval with this message
   * (`__name__` is replaced with the request's tool name) instead of entering
   * `awaiting_approval`.
   */
  readOnlyRefusalMessage?: string;
  /** Source recorded for the answers to confirmation requests. */
  confirmationSource?: ToolBlockedSource;
  /** Whether the batch still accepts terminal output from its permission hook. */
  shouldEmitPermissionPromptTerminalSequence?: () => boolean;
}

// ─── Tool Concurrency Helpers ────────────────────────────────

type ToolBatch = ConcurrencyBatch<ScheduledToolCall>;

/**
 * State for the per-batch signal.abort listener registered in
 * `_schedule`. Shared by every callId in the batch so finalize hooks
 * can remove the listener once the last live entry drains, regardless
 * of whether finalization happens synchronously inside `_schedule`,
 * later via `handleConfirmationResponse`, or via `executeSingleToolCall`.
 */
interface BatchAbortState {
  signal: AbortSignal;
  onAbort: () => void;
  callIds: Set<string>;
  /**
   * Set while `_schedule` still adds calls to the batch: a call ending then
   * must not drop the listener its later siblings rely on.
   */
  preparing: boolean;
}

/**
 * Returns true if a tool call can safely execute concurrently with other
 * safe tools (no side effects, no shared mutable state). Code Mode Bash
 * calls use a separate source-aware rule because the model explicitly
 * batches independent calls. Shared by every caller that partitions a batch,
 * so they all parallelize exactly the same set of tools.
 *
 * `kind` is the resolved tool's {@link Kind}; pass `undefined` when the tool
 * cannot be resolved from the registry, which is treated as unsafe (the call
 * runs sequentially).
 */
export function isToolCallConcurrencySafe(
  name: string,
  kind: Kind | undefined,
  args: unknown,
  source?: ToolCallRequestInfo['source'],
): boolean {
  const canonicalName = canonicalToolName(name);
  // Skills register hooks and change session permissions.
  if (canonicalName === ToolNames.SKILL) return false;
  // Agent tools spawn independent sub-agents with no shared state.
  if (canonicalName === ToolNames.AGENT) return true;
  // Code Mode lets the model batch independent shell calls explicitly.
  if (
    source === 'code_mode' &&
    canonicalName === ToolNames.SHELL &&
    kind === Kind.Execute
  ) {
    return true;
  }
  // Shell commands: check if the command is read-only (e.g., git log, cat).
  // Uses the synchronous regex+shell-quote checker (not the async AST-based
  // one) because partitioning runs synchronously. It is deliberately more
  // conservative than the AST version used for permission decisions.
  if (kind === Kind.Execute) {
    const command = (args as { command?: string } | undefined)?.command;
    if (typeof command !== 'string') return false;
    try {
      return isShellCommandReadOnly(command);
    } catch {
      return false; // fail-closed
    }
  }
  if (kind === undefined) return false;
  return CONCURRENCY_SAFE_KINDS.has(kind);
}

/**
 * Show a PreToolUse 'ask' reason, as literal text, in the confirmation. An
 * edit cannot be modified there or in the IDE diff: the hook reviewed the
 * content it was asked about.
 */
export function withPreToolUseAskReason(
  details: ToolCallConfirmationDetails,
  reason: string,
): ToolCallConfirmationDetails {
  switch (details.type) {
    case 'edit':
      return {
        ...details,
        hideModify: true,
        skipIdeDiff: true,
        warnings: [reason, ...(details.warnings ?? [])],
      };
    case 'exec':
      return { ...details, warnings: [reason, ...(details.warnings ?? [])] };
    case 'info':
      return {
        ...details,
        prompt: `${reason}\n\n${details.prompt}`,
        renderPromptAsPlainText: true,
      };
    case 'mcp':
      // MCP details have no body that can carry the reason, so the ask falls
      // back to a literal-text info confirmation, as the pre-merge bounce did.
      // The `info` shape has no server field and its `title` is not rendered in
      // the TUI, so the destination is named in the body: the hook's reason
      // alone need not identify which server receives the write.
      return {
        type: 'info',
        title: `Hook requested confirmation to run ${details.toolName}`,
        prompt: `${reason}\n\nMCP Server: ${details.serverName}\nTool: ${details.toolName}`,
        renderPromptAsPlainText: true,
        hideAlwaysAllow: true,
        onConfirm: details.onConfirm,
      };
    default:
      return details;
  }
}

/**
 * Returns true if a scheduled tool call can safely execute concurrently
 * with other safe tools (no side effects, no shared mutable state). A call
 * whose input a hook replaced is judged by that input alone: the Code Mode
 * exemption assumes the model's own commands.
 */
function isConcurrencySafe(
  call: ScheduledToolCall,
  replacedInput: boolean,
): boolean {
  return isToolCallConcurrencySafe(
    call.request.name,
    call.tool.kind,
    call.request.args,
    replacedInput ? undefined : call.request.source,
  );
}

function partitionToolCalls(
  calls: ScheduledToolCall[],
  replacedInputCallIds: ReadonlySet<string>,
): ToolBatch[] {
  return partitionByConcurrencySafety(calls, (call) =>
    isConcurrencySafe(call, replacedInputCallIds.has(call.request.callId)),
  );
}

function producerInputDropsStructuredContent(
  input: PartListUnion | null | undefined,
): boolean {
  if (input === null || input === undefined || typeof input === 'string') {
    return false;
  }

  const contentToProcess =
    Array.isArray(input) && input.length === 1 ? input[0] : input;
  if (typeof contentToProcess === 'string') return false;

  const hasOnlyKeys = (part: Part, ...keys: string[]) =>
    Object.entries(part).every(
      ([key, value]) => value === undefined || keys.includes(key),
    );
  if (Array.isArray(contentToProcess)) {
    return contentToProcess.some((part) => {
      if (typeof part === 'string') return false;
      if (part.text !== undefined) return !hasOnlyKeys(part, 'text');
      if (part.inlineData !== undefined) {
        return !hasOnlyKeys(part, 'inlineData');
      }
      if (part.fileData !== undefined) return !hasOnlyKeys(part, 'fileData');
      return true;
    });
  }

  if (contentToProcess.functionResponse !== undefined) {
    return Boolean(contentToProcess.functionResponse.response?.['content']);
  }
  if (
    contentToProcess.inlineData !== undefined ||
    contentToProcess.fileData !== undefined
  ) {
    return !hasOnlyKeys(contentToProcess, 'inlineData', 'fileData');
  }
  if (contentToProcess.text !== undefined) {
    return !hasOnlyKeys(contentToProcess, 'text');
  }
  return true;
}

function producerContentEqual(
  toolName: string,
  callId: string,
  input: PartListUnion | null | undefined,
  output: PartListUnion,
): boolean {
  if (producerInputDropsStructuredContent(input)) return false;
  return isDeepStrictEqual(
    convertToFunctionResponseParts(toolName, callId, input ?? ''),
    Array.isArray(output)
      ? output.map((part) =>
          typeof part === 'string'
            ? part
            : Object.fromEntries(Object.entries(part)),
        )
      : output,
  );
}

export class CoreToolScheduler {
  private readonly schedulerOptions: CoreToolSchedulerOptions;
  private get toolRegistry() {
    return this.config.getToolRegistry();
  }
  private toolCalls: ToolCall[] = [];
  private outputUpdateHandler?: OutputUpdateHandler;
  private onAllToolCallsComplete?: AllToolCallsCompleteHandler;
  private readonly invocationReleases = new Map<string, Promise<void>>();
  private onToolCallsUpdate?: ToolCallsUpdateHandler;
  private getPreferredEditor: () => EditorType | undefined;
  private config: Config;
  private onEditorClose: () => void;
  private chatRecordingService?: ChatRecordingService;
  private readonly launchRefusedCallIds = new Set<string>();
  private onToolResultFullTurnModel?: (model: string) => boolean;
  private shouldObserveProducer: (callId: string) => boolean;
  private hasSkillToolOverride?: () => boolean;
  private isToolExecutionAllowed?: (toolName: string) => boolean;
  private isFinalizingToolCalls = false;
  private postToolBatchEnabledForBatch = false;
  private postToolBatchSpanCallId: string | undefined;
  private postToolBatchConfigWarned = false;
  private isScheduling = false;
  private validationRetryCounts: Map<string, number>;
  private autoModeFallbackCallIds = new Set<string>();
  // Tool span lifecycle now spans validating → awaiting_approval → executing
  // → terminal, so we hold the span across method boundaries by callId.
  // Decoupling from ToolCall identity is intentional — setStatusInternal
  // rebuilds the ToolCall on every status change, so a field on the
  // discriminated union would require threading on every transition.
  private toolSpans = new Map<string, Span>();
  // blocked_on_user span — child of the corresponding tool span — covers the
  // awaiting_approval phase. ModifyWithEditor stays inside one span until
  // the user makes a final decision (#3731 Phase 2).
  //
  // Map drain on signal.abort: see drainSpansForBatch — without it,
  // entries leaked across awaiting-approval-then-abort would persist for
  // the scheduler's lifetime (the 30-min TTL ends the underlying spans
  // but cannot reach these scheduler-local Maps; #4321 review).
  private blockedSpans = new Map<string, Span>();
  // Per-batch abort-listener state. callIdToBatch maps each callId added
  // during a `_schedule` invocation to its shared BatchAbortState; when
  // `finalize{Tool,Blocked}Span` removes the last live callId of a
  // batch, we strip the abort listener off the signal so long-lived
  // sessions reusing the same AbortSignal don't accumulate listeners
  // and trip Node's MaxListenersExceededWarning (#4321 review-3).
  private callIdToBatch = new Map<string, BatchAbortState>();
  // Keep the scheduling signal until the all-calls-complete hook fires.
  // callIdToBatch is drained earlier when spans end, so it cannot be used
  // to recover the PostToolBatch AbortSignal reliably.
  private callIdToPostToolBatchSignal = new Map<string, AbortSignal>();
  // The tool_use_id each call's PreToolUse hook fired with, so PostToolUse
  // pairs with it. Cleared on terminal state via finalizeToolSpan.
  private readonly preToolUseIds = new Map<string, string>();
  // Reason of a PreToolUse 'ask', keyed by callId: the call must be confirmed
  // by the user, never auto-approved. Cleared via finalizeToolSpan.
  private readonly preToolUseAsks = new Map<string, string>();
  // Session PreToolUse hooks that applied to a call when its hook ran; one
  // registered later (by a skill in the same batch) stops the call.
  private readonly preToolUseSessionHookIds = new Map<string, Set<string>>();
  private readonly approvedHookPermissionUpdates = new Map<string, unknown[]>();
  // Calls whose input a hook or the host replaced; they lose the Code Mode Bash
  // concurrency exemption, which assumes the model's own commands.
  private readonly replacedInputCallIds = new Set<string>();
  // Sanitized PreToolUse additionalContext keyed by callId. Held until the
  // batch's terminal assembly and cleared with the batch's hook owners.
  private readonly preToolUseContexts = new Map<string, string>();
  // Calls whose tool hook returned `continue: false` without blocking, with
  // the reason; set on their final responses when the batch completes.
  private readonly hookStopReasons = new Map<string, string>();
  // Hook context of code-mode nested calls, keyed by the parent exec callId.
  // A nested result is a value for the script, not for the model, so its
  // context is delivered with the parent's result instead.
  private readonly nestedHookContexts = new Map<string, string[]>();
  // PostToolUseFailure context a nested scheduler keeps for its parent
  // instead of appending it to the script-visible error, keyed by callId.
  private readonly failureContextsForParent = new Map<string, string>();
  // Set on a nested scheduler: receives the context of its calls instead of
  // appending it to their (program-visible) results.
  private hookContextSink?: (
    request: ToolCallRequestInfo,
    context: string,
  ) => void;
  private readonly askUserQuestionResponseClaims = new Set<string>();
  private readonly approvalClaims = new WeakSet<ToolCallConfirmationDetails>();
  private readonly runtimeContentGeneratorViews = new Map<
    string,
    RuntimeContentGeneratorView
  >();
  private readonly hookOwners = new Map<
    string,
    HookExecutionOwner | undefined
  >();
  private requestQueue: Array<{
    request: ToolCallRequestInfo | ToolCallRequestInfo[];
    signal: AbortSignal;
    runtimeView?: RuntimeContentGeneratorView;
    owner?: HookExecutionOwner;
    sessionId: string;
    resolve: () => void;
    reject: (reason?: Error) => void;
  }> = [];
  private activeRequest?: ToolCallRequestInfo | ToolCallRequestInfo[];
  private activeSessionId?: string;
  private retired = false;
  private nestedToolScheduler?: CoreToolScheduler;
  private nestedToolCalls: ToolCall[] = [];
  private nestedSequence = 0;
  private nestedFlushScheduled = false;
  private readonly codeModeTimings = new WeakMap<
    ToolCallRequestInfo,
    CodeModeTiming
  >();
  private readonly toolApiTimings = new Map<string, ToolApiTiming>();
  private readonly turnTiming = new SchedulerTurnTimingAdapter();
  private toolTimingSink?: (
    event: ToolCallEvent,
    apiRanges: readonly ToolTimeRange[],
    notification?: PermissionNotificationTiming,
  ) => void;
  private batchHookTimingSink?: (
    calls: CompletedToolCall[],
    range: ToolTimeRange,
    apiRanges: readonly ToolTimeRange[],
  ) => void;
  private readonly pendingNestedTools = new Map<
    Promise<CodeModeToolResult>,
    NonNullable<CoreToolScheduler['activeRequest']>
  >();
  private nestedQueue: Array<{
    request: ToolCallRequestInfo;
    signal: AbortSignal;
    resolve: (result: CodeModeToolResult) => void;
    reject: (reason: unknown) => void;
    onResult?: (response: ToolCallResponseInfo) => void;
    timing?: CodeModeTiming;
  }> = [];
  private nestedResolvers = new Map<
    string,
    {
      resolve: (result: CodeModeToolResult) => void;
      reject: (reason: unknown) => void;
      onResult?: (response: ToolCallResponseInfo) => void;
      timing?: CodeModeTiming;
    }
  >();

  constructor(options: CoreToolSchedulerOptions) {
    this.schedulerOptions = options;
    this.config = options.config;
    this.validationRetryCounts = options.validationRetryCounts ?? new Map();
    this.outputUpdateHandler = options.outputUpdateHandler;
    this.onAllToolCallsComplete = options.onAllToolCallsComplete;
    this.onToolCallsUpdate = options.onToolCallsUpdate;
    this.getPreferredEditor = options.getPreferredEditor;
    this.onEditorClose = options.onEditorClose;
    this.chatRecordingService = options.chatRecordingService;
    this.onToolResultFullTurnModel = options.onToolResultFullTurnModel;
    this.shouldObserveProducer = options.shouldObserveProducer ?? (() => true);
    this.hasSkillToolOverride = options.hasSkillTool;
    this.isToolExecutionAllowed = options.isToolExecutionAllowed;
  }

  private getOrCreateNestedToolScheduler(): CoreToolScheduler {
    if (this.nestedToolScheduler) return this.nestedToolScheduler;
    const isFinished = (): boolean =>
      this.nestedToolScheduler !== scheduler ||
      this.schedulerOptions.isFinished?.() === true;
    const scheduler: CoreToolScheduler = new CoreToolScheduler({
      ...this.schedulerOptions,
      // A Code Mode script gets its child results without waiting for the
      // host. The parent batch waits before it takes their hook context.
      beforeHookContexts: undefined,
      isFinished,
      modToolCheck: undefined,
      beforeToolLaunch: undefined,
      validationRetryCounts: undefined,
      outputUpdateHandler: this.outputUpdateHandler
        ? (callId, output) => {
            if (!isFinished()) this.outputUpdateHandler?.(callId, output);
          }
        : undefined,
      onEditorClose: () => {
        if (!isFinished()) this.onEditorClose();
      },
      onToolResultFullTurnModel: this.onToolResultFullTurnModel
        ? (model) =>
            !isFinished() && this.onToolResultFullTurnModel?.(model) === true
        : undefined,
      onAllToolCallsComplete: async (calls) => {
        for (const call of calls) {
          const resolver = this.nestedResolvers.get(call.request.callId);
          if (!resolver) continue;
          this.nestedResolvers.delete(call.request.callId);
          try {
            if (!isFinished()) resolver.onResult?.(call.response);
          } catch (error) {
            resolver.reject(error);
            continue;
          }
          const project = call.response.projectCodeModeResult;
          const isNativeShell = call.tool?.codeModeResultKind === 'shell';
          if (
            call.status === 'success' ||
            (call.status === 'error' &&
              project &&
              isNativeShell &&
              call.response.errorType === ToolErrorType.SHELL_EXECUTE_ERROR)
          ) {
            const output = extractCodeModeToolOutput(
              call.response.responseParts,
            );
            const content = extractCodeModeImageContent(
              call.response.responseParts,
            );
            resolver.resolve({
              callId: call.request.callId,
              name: call.request.name,
              status: 'success',
              ...codeModeResultText(
                isNativeShell,
                output,
                call.response.responseParts,
                project,
              ),
              ...(content ? { content } : {}),
              ...(isToolOutputTruncated(call.response.responseParts) && {
                truncated: true,
              }),
            });
          } else {
            resolver.reject(
              call.response.error ??
                new Error(
                  extractCodeModeToolOutput(call.response.responseParts) ||
                    `Tool ${call.request.name} failed.`,
                ),
            );
          }
        }
      },
      onToolCallsUpdate: (calls) => {
        if (isFinished()) return;
        this.nestedToolCalls = calls;
        this.notifyToolCallsUpdate();
      },
    });
    this.nestedToolScheduler = scheduler;
    scheduler.toolTimingSink = (
      { call_id, started_at_ms, duration_ms },
      apiRanges,
      notification,
    ) => {
      const timing = call_id
        ? this.nestedResolvers.get(call_id)?.timing
        : undefined;
      if (!timing) return;
      // PreToolUse can run before the child duration starts, inside exec.
      timing.children.recordChild(
        started_at_ms !== undefined && duration_ms > 0
          ? [started_at_ms, started_at_ms + duration_ms]
          : undefined,
        apiRanges,
        notification,
      );
    };
    scheduler.batchHookTimingSink = (calls, range, apiRanges) => {
      const reported = new Set<CodeModeTiming>();
      for (const { request } of calls) {
        const timing = this.nestedResolvers.get(request.callId)?.timing;
        if (!timing || reported.has(timing)) continue;
        timing.unallocated.push(range);
        timing.children.recordChild(undefined, apiRanges);
        reported.add(timing);
      }
    };
    scheduler.hookContextSink = (request, context) => {
      const parentCallId = request.parentCallId;
      // Only a parent still executing can deliver it; a late nested call
      // must not leave an entry nothing will consume.
      if (
        isFinished() ||
        !parentCallId ||
        !this.toolCalls.some(
          (call) =>
            call.request.callId === parentCallId && call.status === 'executing',
        )
      ) {
        return;
      }
      const contexts = this.nestedHookContexts.get(parentCallId) ?? [];
      contexts.push(context);
      this.nestedHookContexts.set(parentCallId, contexts);
    };
    return scheduler;
  }

  private dispatchCodeModeTool(
    name: string,
    args: Record<string, unknown>,
    parent: ToolCallRequestInfo,
    owner: CoreToolScheduler['activeRequest'],
    signal: AbortSignal,
    onResult?: (response: ToolCallResponseInfo) => void,
  ): Promise<CodeModeToolResult> {
    const allowedNames = parent.codeModeAllowedToolNames
      ? new Set(parent.codeModeAllowedToolNames)
      : undefined;
    if (!isCodeModeToolCallAllowed(name, 'code_mode', allowedNames)) {
      return Promise.reject(
        new Error(`Tool "${name}" is not callable from exec.`),
      );
    }
    const callId = `${parent.callId}:code:${++this.nestedSequence}`;
    const request: ToolCallRequestInfo = {
      callId,
      name,
      args,
      isClientInitiated: true,
      prompt_id: parent.prompt_id,
      response_id: parent.response_id,
      parentCallId: parent.callId,
      source: 'code_mode',
      goalContext: parent.goalContext,
    };
    const timing = this.codeModeTimings.get(parent);
    const settled = new Promise<CodeModeToolResult>((resolve, reject) => {
      this.nestedQueue.push({
        request,
        signal,
        resolve,
        reject,
        onResult,
        timing,
      });
      if (this.nestedFlushScheduled) return;
      this.nestedFlushScheduled = true;
      setTimeout(() => this.flushNestedQueue(), CODE_MODE_BATCH_WINDOW_MS);
    });
    if (timing) {
      timing.pending++;
      this.turnTiming.markCodeModePending(parent.callId, timing.pending);
      const remove = () => timing.pending--;
      void settled.then(remove, remove);
    }
    if (this.schedulerOptions.waitForNestedToolSettlement && owner) {
      this.pendingNestedTools.set(settled, owner);
      const remove = () => this.pendingNestedTools.delete(settled);
      void settled.then(remove, remove);
    }
    return settled;
  }

  private flushNestedQueue(): void {
    this.nestedFlushScheduled = false;
    const entries = this.nestedQueue.splice(0);
    if (entries.length === 0) return;
    const active = entries.filter((entry) => !entry.signal.aborted);
    for (const entry of entries) {
      if (entry.signal.aborted) entry.reject(entry.signal.reason);
    }
    if (active.length === 0) return;

    const batchController = new AbortController();
    const abortBatch = (event: Event) => {
      const aborted = event.currentTarget as AbortSignal;
      batchController.abort(aborted.reason);
    };
    for (const entry of active) {
      entry.signal.addEventListener('abort', abortBatch, { once: true });
      const stopForwardingAbort = () =>
        entry.signal.removeEventListener('abort', abortBatch);
      this.nestedResolvers.set(entry.request.callId, {
        resolve: (result) => {
          stopForwardingAbort();
          entry.resolve(result);
        },
        reject: (error) => {
          stopForwardingAbort();
          entry.reject(error);
        },
        onResult: entry.onResult,
        timing: entry.timing,
      });
    }
    void runWithoutToolCallRuntime(() =>
      this.getOrCreateNestedToolScheduler().schedule(
        active.map((entry) => entry.request),
        batchController.signal,
      ),
    ).catch((error) => {
      for (const { request } of active) {
        const resolver = this.nestedResolvers.get(request.callId);
        this.nestedResolvers.delete(request.callId);
        resolver?.reject(error);
      }
    });
  }

  private get memoryMonitor(): MemoryPressureMonitor | undefined {
    return this.config.getMemoryPressureMonitor?.();
  }

  private compactResultDisplayForInteractiveHistory<
    T extends ToolResultDisplay | undefined,
  >(resultDisplay: T): T {
    return typeof this.config.isInteractive === 'function' &&
      this.config.isInteractive()
      ? compactToolResultDisplayForHistory(resultDisplay)
      : resultDisplay;
  }

  private async processToolResultImages(
    responseParts: Part[],
    signal: AbortSignal,
    executionOrigin?: ToolExecutionOrigin,
  ): Promise<{
    responseParts: Part[];
    modelOverride?: string;
    visionBridgeNotice?: string;
  }> {
    // A fixed_policy invocation's result never feeds the model — the
    // orchestrator consumes `policyArtifacts` directly — so the image
    // funnel (omni re-delivery + vision bridge) must not run on it: it
    // would re-enter media processing from inside a policy run, wasting
    // work and re-acquiring the per-root resource gate this very run may
    // already hold (self-deadlock at concurrency 1). Applies to every
    // call site (success, timeout, tool error) via this single check.
    if (executionOrigin?.kind === 'fixed_policy') {
      return { responseParts };
    }
    let modelOverride: string | undefined;
    const notices: string[] = [];
    // Omni second normalization trigger point: convert inline tool-result
    // media into oss:// fileData BEFORE the vision bridge runs — converted
    // parts are invisible to isImagePart, so the bridge skips them. Sibling
    // step by design (§8.2): never mixed into bridge logic. Preserves the
    // identity-equality contract: unchanged input returns the same array.
    // Dynamic import keeps the omni module graph out of the ACP/serve
    // fast-path static bundle closure (mirrors fileUtils' pattern; the
    // serve bundle-closure CI check forbids iconv-scale chunks on the
    // acpAgent static path).
    let omniProcessed = responseParts;
    if (this.config.isOmniEnabled?.()) {
      const { processToolResultOmniMedia } = await import(
        '../omni/tool-result-media.js'
      );
      omniProcessed = await processToolResultOmniMedia(
        responseParts,
        this.config,
        signal,
      );
    }
    const processedParts = await bridgeToolResultImages({
      config: this.config,
      responseParts: omniProcessed,
      signal,
      onFullTurnModel: (model) => {
        if (!this.onToolResultFullTurnModel?.(model)) return false;
        modelOverride = model;
        return true;
      },
      onVisionBridgeNotice: (notice) => notices.push(notice),
    });
    return {
      responseParts: processedParts,
      ...(modelOverride !== undefined ? { modelOverride } : {}),
      ...(notices.length > 0 ? { visionBridgeNotice: notices.join('\n') } : {}),
    };
  }

  private setStatusInternal(
    targetCallId: string,
    status: 'success',
    response: CoreToolCallResponseInfo,
  ): void;
  private setStatusInternal(
    targetCallId: string,
    status: 'awaiting_approval',
    confirmationDetails: ToolCallConfirmationDetails,
  ): void;
  private setStatusInternal(
    targetCallId: string,
    status: 'error',
    response: CoreToolCallResponseInfo,
  ): void;
  private setStatusInternal(
    targetCallId: string,
    status: 'cancelled',
    reason: string,
    executionStatus: ToolExecutionStatus,
  ): void;
  private setStatusInternal(
    targetCallId: string,
    status: 'cancelled',
    response: CoreToolCallResponseInfo,
  ): void;
  private setStatusInternal(
    targetCallId: string,
    status: 'executing' | 'scheduled' | 'validating',
  ): void;
  private setStatusInternal(
    targetCallId: string,
    newStatus: Status,
    auxiliaryData?: unknown,
    executionStatus?: ToolExecutionStatus,
  ): void {
    this.toolCalls = this.toolCalls.map((currentCall) => {
      if (
        currentCall.request.callId !== targetCallId ||
        currentCall.status === 'success' ||
        currentCall.status === 'error' ||
        currentCall.status === 'cancelled'
      ) {
        return currentCall;
      }

      // currentCall is a non-terminal state here and should have startTime and tool.
      this.autoReviews.cancel(currentCall.request, false);
      const existingStartTime = currentCall.startTime;
      const toolInstance = currentCall.tool;
      const invocation = currentCall.invocation;

      if (
        newStatus === 'success' ||
        newStatus === 'error' ||
        newStatus === 'cancelled'
      ) {
        releaseInvocation(this.invocationReleases, targetCallId, invocation);
      }

      const outcome = currentCall.outcome;

      switch (newStatus) {
        case 'success': {
          // Successful execution only resets retry state for this tool
          this.clearRetryCountsForTool(currentCall.request.name);
          const durationMs = existingStartTime
            ? Date.now() - existingStartTime
            : undefined;
          return {
            request: currentCall.request,
            tool: toolInstance,
            invocation,
            status: 'success',
            response: auxiliaryData as CoreToolCallResponseInfo,
            durationMs,
            ...(durationMs !== undefined
              ? { startTime: existingStartTime }
              : {}),
            outcome,
          } as SuccessfulToolCall;
        }
        case 'error': {
          const durationMs = existingStartTime
            ? Date.now() - existingStartTime
            : undefined;
          return {
            request: currentCall.request,
            status: 'error',
            tool: toolInstance,
            invocation,
            response: auxiliaryData as CoreToolCallResponseInfo,
            durationMs,
            ...(durationMs !== undefined
              ? { startTime: existingStartTime }
              : {}),
            outcome,
          } as ErroredToolCall;
        }
        case 'awaiting_approval':
          return {
            request: currentCall.request,
            tool: toolInstance,
            status: 'awaiting_approval',
            confirmationDetails: auxiliaryData as ToolCallConfirmationDetails,
            startTime: existingStartTime,
            outcome,
            invocation,
          } as WaitingToolCall;
        case 'scheduled':
          return {
            request: currentCall.request,
            tool: toolInstance,
            status: 'scheduled',
            startTime: existingStartTime,
            outcome,
            invocation,
          } as ScheduledToolCall;
        case 'cancelled': {
          const durationMs = existingStartTime
            ? Date.now() - existingStartTime
            : undefined;

          // Preserve diff for cancelled edit operations
          // Preserve plan content for cancelled plan operations
          let resultDisplay: ToolResultDisplay | undefined = undefined;
          if (currentCall.status === 'awaiting_approval') {
            const waitingCall = currentCall as WaitingToolCall;
            if (waitingCall.confirmationDetails.type === 'edit') {
              resultDisplay = {
                fileDiff: waitingCall.confirmationDetails.fileDiff,
                fileName: waitingCall.confirmationDetails.fileName,
                filePath: waitingCall.confirmationDetails.filePath,
                originalContent:
                  waitingCall.confirmationDetails.originalContent,
                newContent: waitingCall.confirmationDetails.newContent,
              };
            } else if (waitingCall.confirmationDetails.type === 'plan') {
              resultDisplay = {
                type: 'plan_summary',
                message: 'Plan was rejected. Remaining in plan mode.',
                plan: waitingCall.confirmationDetails.plan,
                rejected: true,
              };
            }
          } else if (currentCall.status === 'executing') {
            // If the tool was streaming live output, preserve the latest
            // output so the UI can continue to show it after cancellation.
            const executingCall = currentCall as ExecutingToolCall;
            if (executingCall.liveOutput !== undefined) {
              resultDisplay = executingCall.liveOutput;
            }
          }

          const preservedResultDisplay =
            this.compactResultDisplayForInteractiveHistory(resultDisplay);
          const response: CoreToolCallResponseInfo = isToolCallResponseInfo(
            auxiliaryData,
          )
            ? {
                ...auxiliaryData,
                executionStatus:
                  auxiliaryData.executionStatus ??
                  executionStatus ??
                  'not_started',
                resultDisplay:
                  auxiliaryData.resultDisplay ?? preservedResultDisplay,
              }
            : {
                ...createCancelledResponse(
                  currentCall.request,
                  String(auxiliaryData),
                  executionStatus ?? 'not_started',
                ),
                resultDisplay: preservedResultDisplay,
              };
          return {
            request: currentCall.request,
            tool: toolInstance,
            invocation,
            status: 'cancelled',
            response,
            durationMs,
            ...(durationMs !== undefined
              ? { startTime: existingStartTime }
              : {}),
            outcome,
          } as CancelledToolCall;
        }
        case 'validating':
          return {
            request: currentCall.request,
            tool: toolInstance,
            status: 'validating',
            startTime: existingStartTime,
            outcome,
            invocation,
          } as ValidatingToolCall;
        case 'executing':
          return {
            request: currentCall.request,
            tool: toolInstance,
            status: 'executing',
            startTime: existingStartTime,
            executionStartTime: Date.now(),
            outcome,
            invocation,
          } as ExecutingToolCall;
        default: {
          const exhaustiveCheck: never = newStatus;
          return exhaustiveCheck;
        }
      }
    });
    this.turnTiming.onStatusTransition(targetCallId, newStatus);
    this.notifyToolCallsUpdate();
    void this.checkAndNotifyCompletion().catch((error: unknown) => {
      debugLogger.warn(
        `setStatusInternal completion notification failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
  }

  private setArgsInternal(targetCallId: string, args: unknown): boolean {
    let invocationError: Error | undefined;
    let argsUpdated = false;
    this.toolCalls = this.toolCalls.map((call) => {
      if (
        call.request.callId !== targetCallId ||
        call.status === 'success' ||
        call.status === 'error' ||
        call.status === 'cancelled'
      ) {
        return call;
      }

      const nextRequest = {
        ...call.request,
        args: args as Record<string, unknown>,
      };
      const invocationOrError = runInRequestGoalContext(call.request, () =>
        this.buildInvocation(
          call.tool,
          args as Record<string, unknown>,
          targetCallId,
          call.request.prompt_id,
          call.request.executionOrigin?.kind === 'client',
        ),
      );
      // The call drops this invocation whether or not the new input builds.
      releaseInvocation(this.invocationReleases, targetCallId, call.invocation);
      if (invocationOrError instanceof Error) {
        this.autoReviews.retargetAndCancel(call.request, nextRequest, false);
        invocationError = invocationOrError;
        const response = createErrorResponse(
          call.request,
          invocationOrError,
          ToolErrorType.INVALID_TOOL_PARAMS,
          'not_started',
        );
        return {
          request: nextRequest,
          status: 'error',
          tool: call.tool,
          response,
        } as ErroredToolCall;
      }

      argsUpdated = true;
      this.autoReviews.retarget(call.request, nextRequest);
      return {
        ...call,
        request: nextRequest,
        invocation: invocationOrError,
      };
    });

    if (invocationError) {
      this.finalizeBlockedSpan(targetCallId, 'error', 'system');
      const toolSpan = this.toolSpans.get(targetCallId);
      if (toolSpan) {
        setToolSpanFailure(
          toolSpan,
          TOOL_FAILURE_KIND_TOOL_EXCEPTION,
          invocationError.message,
        );
      }
      this.finalizeToolSpan(targetCallId);
      this.notifyToolCallsUpdate();
      void this.checkAndNotifyCompletion().catch((error: unknown) => {
        debugLogger.warn(
          `setArgsInternal completion notification failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
      return false;
    }
    return argsUpdated;
  }

  private isRunning(): boolean {
    return (
      this.isFinalizingToolCalls ||
      this.toolCalls.some(
        (call) =>
          call.status === 'executing' || call.status === 'awaiting_approval',
      )
    );
  }

  private cancelPreExecutionIfAborted(
    callId: string,
    signal: AbortSignal,
    toolSpan = this.toolSpans.get(callId),
  ): boolean {
    if (!signal.aborted) return false;
    this.setStatusInternal(
      callId,
      'cancelled',
      'Tool call cancelled by user.',
      'not_started',
    );
    this.finalizeBlockedSpan(callId, 'aborted', 'system');
    if (toolSpan) {
      setToolSpanApproval(toolSpan, 'aborted', 'system');
      setToolSpanCancelled(toolSpan);
    }
    this.finalizeToolSpan(callId);
    return true;
  }

  /**
   * End the tool span for `callId` (if any) and remove it from the map.
   * Centralizes terminal-state cleanup so every cancel/error/success path
   * goes through one place — easier to audit for leaks. Idempotent:
   * second call for the same callId is a no-op.
   *
   * No `metadata` parameter: every caller pre-sets span status via
   * `setToolSpan{Failure,Cancelled}` or the success path before this call
   * (#4321 review).
   */
  private finalizeToolSpan(callId: string, force = false): void {
    // Terminal-state cleanup: drop the PreToolUse markers so they never leak
    // past the tool call's lifetime. Done unconditionally (before the span
    // guard) so they are cleared even on the defensive no-span path.
    this.preToolUseIds.delete(callId);
    this.preToolUseAsks.delete(callId);
    this.preToolUseSessionHookIds.delete(callId);
    this.approvedHookPermissionUpdates.delete(callId);
    this.replacedInputCallIds.delete(callId);
    this.autoModeFallbackCallIds.delete(callId);
    this.runtimeContentGeneratorViews.delete(callId);
    // PostToolBatch can replace the response at the last position in request
    // order, which is not necessarily the call that settles last. Keep that
    // specific span open until the hook has produced the terminal result.
    // Known window: if a batch never reaches completion for a non-abort
    // reason (e.g. a sibling parked in awaiting_approval when the session
    // tears down), this span stays open until process exit. Force-finalize
    // on session dispose would close this gap.
    if (callId === this.postToolBatchSpanCallId && !force) return;
    const span = this.toolSpans.get(callId);
    if (!span) return;
    this.toolSpans.delete(callId);
    endToolSpan(span);
    this.releaseBatchListenerIfDrained(callId);
  }

  /**
   * End the blocked_on_user span for `callId` (if any) and remove it from
   * the map. Idempotent. ModifyWithEditor must NOT call this — the same
   * blocked span covers the entire awaiting period including editor side
   * trips.
   */
  private finalizeBlockedSpan(
    callId: string,
    decision: ToolBlockedDecision,
    source: ToolBlockedSource,
  ): void {
    this.turnTiming.leaveUserWait(callId);
    const span = this.blockedSpans.get(callId);
    if (!span) return;
    this.blockedSpans.delete(callId);
    endToolBlockedOnUserSpan(span, { decision, source });
    const toolSpan = this.toolSpans.get(callId);
    if (toolSpan) {
      setToolSpanApproval(toolSpan, decision, source);
    }
    // Don't release the batch listener here — the tool span often
    // outlives the blocked span (proceed → execute), so finalizeToolSpan
    // is the canonical drain point. The blocked span's release runs
    // through the same path on terminal states (cancel/error finalize
    // both spans together).
  }

  /**
   * Hook called by finalizeToolSpan when a callId drains from the
   * scheduler-local maps. If this was the last live callId of its batch,
   * remove the abort listener so the AbortSignal doesn't accumulate
   * listeners across many `_schedule` calls in a long-lived session
   * (#4321 review-3 wenshao Critical).
   */
  private releaseBatchListenerIfDrained(callId: string): void {
    const batch = this.callIdToBatch.get(callId);
    if (!batch) return;
    this.callIdToBatch.delete(callId);
    batch.callIds.delete(callId);
    this.releaseIdleBatchListener(batch);
  }

  /**
   * Drop the batch's abort listener once preparation is over and no callId
   * of the batch is still in toolSpans/blockedSpans.
   */
  private releaseIdleBatchListener(batch: BatchAbortState): void {
    if (batch.preparing) return;
    for (const id of batch.callIds) {
      if (this.toolSpans.has(id) || this.blockedSpans.has(id)) return;
    }
    batch.signal.removeEventListener('abort', batch.onAbort);
  }

  /**
   * Best-effort attribution of the surface that resolved the blocked
   * decision. When IDE mode is on, confirmations are most often resolved
   * via the IDE diff flow (`openIdeDiffIfEnabled`) — but a CLI-fallback
   * confirmation in IDE mode is also reported as 'ide' here. Operators
   * can drill into the trace if they need finer-grained attribution.
   */
  private getBlockedSource(): ToolBlockedSource {
    const { confirmationSource } = this.schedulerOptions;
    return confirmationSource ?? (this.config.getIdeMode?.() ? 'ide' : 'cli');
  }

  /**
   * Drain any tool/blocked spans associated with `callIds` that are still
   * live in the scheduler-local maps. Called on signal.abort for spans
   * that no other code path will finalize (e.g. user walks away from
   * awaiting_approval and the session aborts).
   *
   * Deferred to a macrotask so existing finalize paths that await on the
   * SAME aborted signal — explicit user Cancel via
   * `handleConfirmationResponse`, mid-execution `setToolSpanCancelled`
   * inside `_executeToolCallBody` — win the race and set the canonical
   * decision/status before this safety-net drain runs. By the time the
   * timer fires, those paths have removed the entries from the Maps and
   * the drain is a no-op for the common cases. Only the genuine
   * walk-away-then-abort case survives to be drained here.
   *
   * Idempotent for callIds whose spans were already finalized by a normal
   * path — `finalizeBlockedSpan` / `finalizeToolSpan` are no-ops on
   * missing entries.
   */
  private drainSpansForBatch(callIds: Iterable<string>): void {
    const ids = Array.from(callIds);
    setTimeout(() => {
      for (const callId of ids) {
        // Per-callId try/catch so one bad finalize doesn't silently skip
        // remaining entries — the timer callback would otherwise surface
        // an unhandled exception (#4321 review-3 wenshao Suggestion).
        try {
          const call = this.toolCalls.find((c) => c.request.callId === callId);
          if (
            call?.status !== 'awaiting_approval' &&
            call?.status !== 'scheduled'
          ) {
            continue;
          }
          // Safety-net for a tool stuck awaiting approval, or still scheduled
          // behind such a tool, at abort time. Do not force-terminalize
          // executing siblings; their own abort path owns live output, failure
          // hooks, and final status.
          this.setStatusInternal(
            callId,
            'cancelled',
            'Tool call cancelled by user.',
            'not_started',
          );
          const hadBlockedSpan = this.blockedSpans.has(callId);
          if (hadBlockedSpan) {
            this.finalizeBlockedSpan(callId, 'aborted', 'system');
          }
          const span = this.toolSpans.get(callId);
          if (span) {
            if (!hadBlockedSpan && !call.outcome) {
              setToolSpanApproval(span, 'aborted', 'system');
            }
            setToolSpanCancelled(span);
            // Abort drain is terminal: force-finalize even when this is the
            // deferred PostToolBatch parent span, which otherwise stays open
            // for a batch hook that will no longer run on an aborted batch.
            this.finalizeToolSpan(callId, true);
          }
          this.callIdToPostToolBatchSignal.delete(callId);
          this.autoModeFallbackCallIds.delete(callId);
        } catch (e) {
          debugLogger.warn(
            `drainSpansForBatch: failed to drain ${callId}: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
      }
    }, 0);
  }

  /**
   * Shared toEndMeta callback for the 4 PostToolUseFailure hook fire
   * sites. Each was previously inlined as a byte-identical lambda; the
   * helper avoids drift between cancel-vs-error and abort-vs-non-abort
   * branches and keeps protocol changes (e.g. new metadata fields) in
   * one place (#4321 review-3 wenshao Suggestion).
   */
  private postToolUseFailureEndMeta = (
    r: Awaited<ReturnType<typeof safelyFirePostToolUseFailureHook>>,
  ): HookSpanMetadata => {
    if (r.waitInterrupted) return { waitInterrupted: true };
    return r.hookError
      ? { success: false, error: r.hookError }
      : {
          success: true,
          hasAdditionalContext: !!r.additionalContext,
          ...(r.endsTurn && { shouldStop: true, blockType: 'stop' }),
        };
  };

  /**
   * Open the call's tool span, or return the one already open for it. It is
   * opened before the PreToolUse hook (or, without one, once the call is
   * validated) and covers awaiting_approval → executing (#3731 Phase 2).
   * Every cancel/error path — and the success path in executeSingleToolCall
   * — must call finalizeToolSpan(callId, ...) to avoid leaking spans.
   * `gen_ai.tool.name` is set automatically by startToolSpan from the first
   * arg; only call-id aliases go in attrs. `call_id` (non-namespaced) is
   * dual-emitted for one release as a backwards-compat shim for
   * pre-Phase-2 dashboards/alerts that grep the old key — drop after
   * operators migrate (#4321 review). `tool_name` is dual-emitted on the
   * same migration window (review-2 DeepSeek Suggestion) so pre-Phase-2
   * dashboards filtering on it don't silently stop matching during the
   * rollout.
   */
  private openToolSpan(
    reqInfo: ToolCallRequestInfo,
    tool: AnyDeclarativeTool | undefined,
    batchState: BatchAbortState,
  ): Span {
    const existing = this.toolSpans.get(reqInfo.callId);
    if (existing) return existing;
    const canonicalName = canonicalToolName(reqInfo.name);
    const toolSpan = startToolSpan(
      canonicalName,
      buildSchedulerToolSpanAttrs(this.config, reqInfo, canonicalName, tool),
      tool?.description,
      reqInfo.prompt_id,
    );
    this.toolSpans.set(reqInfo.callId, toolSpan);
    batchState.callIds.add(reqInfo.callId);
    this.callIdToBatch.set(reqInfo.callId, batchState);
    return toolSpan;
  }

  /**
   * Wrap a hook fire site with span lifecycle management. Centralizes the
   * try/finally pattern across the 6 hook fire sites (PreToolUse,
   * PostToolUse, 4× PostToolUseFailure) so future protocol changes
   * (e.g. new metadata fields) can be made in one place instead of in
   * lockstep across each site (#4321 review wenshao Suggestion).
   *
   * On the happy path `toEndMeta(result)` builds the metadata recorded on
   * the span. On a throw, the default `endMeta = { success: false }`
   * survives — today's hook helpers in `toolHookTriggers.ts` swallow
   * throws internally so this branch is unreachable, but the pattern
   * future-proofs the lifecycle if that contract changes.
   */
  private async withHookSpan<T>(
    opts: StartHookSpanOptions,
    fn: () => Promise<T>,
    toEndMeta: (result: T) => HookSpanMetadata,
    toolCallContext?: { promptId: string; callId: string },
  ): Promise<T> {
    if (toolCallContext) {
      return runInToolCallContext(
        toolCallContext.promptId,
        toolCallContext.callId,
        () => this.withHookSpan(opts, fn, toEndMeta),
      );
    }
    const hookSpan = startHookSpan(opts);
    // Default endMeta carries an `error` so OTel maps the span to ERROR
    // status if `fn()` ever throws (today unreachable — hook helpers
    // catch internally — but kept as a defensive contract). Without
    // an `error` field, the span would record `success: false` as an
    // attribute but `code: UNSET` as status, which trace backends
    // filtering on ERROR would miss (#4321 review code-reviewer).
    let endMeta: HookSpanMetadata = { success: false };
    try {
      const result = await fn();
      endMeta = toEndMeta(result);
      return result;
    } catch (err) {
      // Capture the actual thrown message instead of a hardcoded
      // sentinel so the hook span surfaces the real failure for
      // operators (#4321 review DeepSeek Suggestion). This branch is
      // unreachable on the current hook-helper contract (each fire*
      // helper catches internally) but kept defensively in case the
      // contract evolves.
      endMeta = {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
      throw err;
    } finally {
      endHookSpan(hookSpan, endMeta);
    }
  }

  /**
   * Builds a tool invocation and threads optional context (callId,
   * promptId, completion delivery) through the setters it exposes.
   * Client tools need completion delivery because they do not continue
   * the model's tool-result turn; code-mode calls return to their parent.
   * The setters are intentionally optional:
   * - Existing tools whose invocations do not implement these setters
   *   stay compatible without any change.
   * - Future contexts (subagent / direct buildAndExecute / non-scheduler
   *   callers) may invoke this with fewer arguments and still get a
   *   valid invocation back.
   * Scheduling and argument rebuilds pass the request's client provenance;
   * a missing origin (including nested code-mode calls) does not opt in.
   */
  private buildInvocation(
    tool: AnyDeclarativeTool,
    args: object,
    callId?: string,
    promptId?: string,
    notifyOnCompletion = false,
  ): AnyToolInvocation | Error {
    try {
      const invocation = tool.build(structuredClone(args));
      const notificationAware = invocation as {
        setCompletionNotificationEnabled?: (enabled: boolean) => void;
      };
      notificationAware.setCompletionNotificationEnabled?.(notifyOnCompletion);
      if (callId) {
        const maybeAware = invocation as { setCallId?: (id: string) => void };
        if (typeof maybeAware.setCallId === 'function') {
          maybeAware.setCallId(callId);
        }
      }
      if (promptId) {
        const maybeAware = invocation as {
          setPromptId?: (id: string) => void;
        };
        if (typeof maybeAware.setPromptId === 'function') {
          maybeAware.setPromptId(promptId);
        }
      }
      return invocation;
    } catch (e) {
      if (e instanceof Error) {
        return e;
      }
      return new Error(String(e));
    }
  }

  /**
   * Generates error message for unknown tool. Returns early with skill-specific
   * message if the name matches a skill, otherwise uses Levenshtein suggestions.
   */
  private async getToolNotFoundMessage(
    unknownToolName: string,
    topN = 3,
  ): Promise<string> {
    // Check if the unknown tool name matches an available skill name.
    // This handles the case where the model tries to invoke a skill as a tool
    // (e.g., Tool: "pdf" instead of Tool: "Skill" with skill: "pdf")
    const skillTool = await this.toolRegistry.ensureTool(ToolNames.SKILL);
    if (skillTool && 'getAvailableSkillNames' in skillTool) {
      const availableSkillNames = (
        skillTool as { getAvailableSkillNames(): string[] }
      ).getAvailableSkillNames();
      if (availableSkillNames.includes(unknownToolName)) {
        return `"${unknownToolName}" is a skill name, not a tool name. To use this skill, invoke the "${ToolNames.SKILL}" tool with parameter: skill: "${unknownToolName}"`;
      }
    }

    // MCP tool whose server is gone / unconfigured: explain in MCP terms
    // instead of falling through to a Levenshtein suggestion that would surface
    // unrelated tools (e.g. "did you mean read_file?").
    const mcpMessage = this.getMcpToolUnavailableMessage(unknownToolName);
    if (mcpMessage) {
      return mcpMessage;
    }

    // Resolve aliases before checking registration so enabled canonical tools
    // keep the generic "Did you mean" correction for an alias-only miss.
    const optInToolMessage = await getOptInToolNotFoundMessage(
      this.config,
      unknownToolName,
      async (canonicalName) =>
        Boolean(await this.toolRegistry.ensureTool(canonicalName)),
    );
    if (optInToolMessage) {
      return optInToolMessage;
    }

    // Standard "not found" message with Levenshtein suggestions
    const suggestion = this.getToolSuggestion(unknownToolName, topN);
    return `Tool "${unknownToolName}" not found in registry. Tools must use the exact names that are registered.${suggestion}`;
  }

  /**
   * For an `mcp__<server>__<tool>` name whose tool is not registered, explains
   * *why* in MCP terms — the server was removed this session, is not (or no
   * longer) configured, or is configured but lacks that tool — instead of
   * letting the generic Levenshtein path suggest unrelated tools. Returns null
   * for non-MCP names so they keep the existing suggestion behaviour unchanged.
   *
   * Detection is by prefix-membership against known server names (each
   * sanitized the way `generateValidName` builds the registered tool name),
   * never by parsing the server back out of the unknown name: the `__`
   * separator is ambiguous and long names are truncated, so extraction is
   * unreliable. A name we cannot classify falls through to the generic message.
   */
  private getMcpToolUnavailableMessage(unknownToolName: string): string | null {
    if (!unknownToolName.startsWith('mcp__')) {
      return null;
    }
    // Rebuild the provider-safe server prefix without the full-name hash. The
    // trailing `__` keeps matching exact at the server boundary; truncation
    // (>63-char names) remains the rare case that falls through.
    const prefixOf = (server: string): string =>
      sanitizeToolNameForProvider(`mcp__${server}__`);
    // When one server name is a prefix of another after sanitization (e.g.
    // `foo` vs `foo__bar`), a tool of the longer server also startsWith the
    // shorter one's prefix. Match longest-first so the most specific server
    // wins, instead of relying on iteration order.
    const byPrefixLengthDesc = (a: string, b: string) =>
      prefixOf(b).length - prefixOf(a).length;

    // Candidate servers: everything still configured (regardless of admission
    // state) plus servers removed this session. Longest-prefix-first so the most
    // specific server wins when one name is a prefix of another.
    const candidates = Array.from(
      new Set([
        ...(this.config.getMcpServerNames?.() ?? []),
        ...(this.config.getRecentlyRemovedMcpServers?.() ?? []),
      ]),
    ).sort(byPrefixLengthDesc);
    const serverHit = candidates.find((s) =>
      unknownToolName.startsWith(prefixOf(s)),
    );

    if (!serverHit) {
      // No known server owns this prefix → never configured.
      return `Tool "${unknownToolName}" not found: no MCP server providing it is currently configured. If you recently removed or renamed an MCP server, its tools are no longer available.`;
    }

    // Explain WHY the owning server's tools aren't loaded, with the matching
    // recovery action for each admission gate.
    switch (this.config.getMcpServerUnavailableReason?.(serverHit)) {
      case 'removed':
        return `Tool "${unknownToolName}" is unavailable: the MCP server "${serverHit}" was removed during this session, so its tools were unloaded. Re-add it to your settings to use this tool again.`;
      case 'not_allowed':
        return `Tool "${unknownToolName}" is unavailable: the MCP server "${serverHit}" is not in the allow-list (mcp.allowed / --allowed-mcp-server-names), so its tools are not loaded. Add it to mcp.allowed to use this tool.`;
      case 'excluded':
        return `Tool "${unknownToolName}" is unavailable: the MCP server "${serverHit}" is excluded (mcp.excluded), so its tools are not loaded. Remove it from mcp.excluded to use this tool.`;
      case 'pending_approval':
        return `Tool "${unknownToolName}" is unavailable: the MCP server "${serverHit}" is awaiting approval, so its tools are not loaded. Approve it (run /mcp) to use this tool.`;
      default:
        // Configured and admitted — a genuine "tool not found".
        return `Tool "${unknownToolName}" not found on MCP server "${serverHit}". The server may be disconnected, still starting up, or the tool was renamed.`;
    }
  }

  /** Suggests similar tool names using Levenshtein distance. */
  private getToolSuggestion(unknownToolName: string, topN = 3): string {
    const allToolNames = this.toolRegistry
      .getAllToolNames()
      .filter((name) => this.toolRegistry.isToolDeclared?.(name) ?? true);

    const matches = allToolNames.map((toolName) => ({
      name: toolName,
      distance: levenshtein.get(unknownToolName, toolName),
    }));

    matches.sort((a, b) => {
      const aIsPrefix = unknownToolName.startsWith(a.name);
      const bIsPrefix = unknownToolName.startsWith(b.name);
      if (aIsPrefix !== bIsPrefix) {
        return aIsPrefix ? -1 : 1;
      }
      return a.distance - b.distance;
    });

    const topNResults = matches.slice(0, topN);

    if (topNResults.length === 0) {
      return '';
    }

    const suggestedNames = topNResults
      .map((match) => `"${match.name}"`)
      .join(', ');

    if (topNResults.length > 1) {
      return ` Did you mean one of: ${suggestedNames}?`;
    } else {
      return ` Did you mean ${suggestedNames}?`;
    }
  }

  private async resolveToolCallBridgeRequest(
    request: ToolCallRequestInfo,
    signal: AbortSignal,
  ): Promise<SchedulerToolCallRequestInfo> {
    if (
      signal.aborted ||
      canonicalToolName(request.name) !== ToolNames.TOOL_CALL
    ) {
      return request;
    }

    const permissionManager = this.config.getPermissionManager?.();
    if (permissionManager) {
      let bridgeEnabled: boolean;
      try {
        bridgeEnabled = await permissionManager.isToolEnabled(
          ToolNames.TOOL_CALL,
        );
      } catch (error) {
        if (signal.aborted) {
          return request;
        }
        const message = error instanceof Error ? error.message : String(error);
        return {
          ...request,
          bridgeResolutionError: {
            error: new Error(`${DEFERRED_TOOL_CALL_REFUSAL_PREFIX}${message}`),
            type: ToolErrorType.UNHANDLED_EXCEPTION,
          },
        };
      }
      if (signal.aborted || !bridgeEnabled) {
        return request;
      }
    } else if (
      (this.config.getPermissionsDeny?.() ?? []).some(
        (name) =>
          canonicalToolName(name).toLowerCase().trim() === ToolNames.TOOL_CALL,
      )
    ) {
      // Leave the wrapper intact so the legacy pre-registry deny check sees
      // the same normalized tool_call name as a direct invocation.
      return request;
    }

    const resolution = await runInRequestGoalContext(request, () =>
      resolveDeferredToolCall(this.toolRegistry, request.args, {
        // Match prepareTools's depth-gated AgentTool policy.
        maxSubagentDepth: this.config.getMaxSubagentDepth(),
      }),
    );
    if ('error' in resolution) {
      return {
        ...request,
        bridgeResolutionError: {
          error: resolution.error,
          type: resolution.errorType,
        },
      };
    }

    // The pre-schedule gates saw the wrapper, so apply the owner's policy to
    // the resolved target before execution.
    if (
      this.isToolExecutionAllowed &&
      !this.isToolExecutionAllowed(resolution.tool.name)
    ) {
      return {
        ...request,
        bridgeResolutionError: {
          error: new Error(
            `Tool "${resolution.tool.name}" is not permitted by this agent's tool policy (execution allowlist or disallowedTools blocklist).`,
          ),
          type: ToolErrorType.EXECUTION_DENIED,
        },
      };
    }

    return {
      ...request,
      name: resolution.tool.name,
      args: resolution.arguments,
      modelFacingName: request.name,
      modelFacingArgs: request.args,
    };
  }

  schedule(
    request: ToolCallRequestInfo | ToolCallRequestInfo[],
    signal: AbortSignal,
    runtimeView?: RuntimeContentGeneratorView,
  ): Promise<void> {
    const owner = captureHookExecutionOwner(this.config);
    const sessionId = this.config.getSessionId();
    if (this.isRunning() || this.isScheduling) {
      if (signal.aborted) {
        return Promise.reject(new Error('Tool call cancelled while in queue.'));
      }
      return new Promise((resolve, reject) => {
        const abortHandler = () => {
          // Find and remove the request from the queue
          const index = this.requestQueue.findIndex(
            (item) => item.request === request,
          );
          if (index > -1) {
            this.requestQueue.splice(index, 1);
            reject(new Error('Tool call cancelled while in queue.'));
          }
        };

        signal.addEventListener('abort', abortHandler, { once: true });

        this.requestQueue.push({
          request,
          signal,
          runtimeView,
          owner,
          sessionId,
          resolve: () => {
            signal.removeEventListener('abort', abortHandler);
            resolve();
          },
          reject: (reason?: Error) => {
            signal.removeEventListener('abort', abortHandler);
            reject(reason);
          },
        });
      });
    }
    return this.scheduleWithOwner(
      request,
      signal,
      runtimeView,
      owner,
      sessionId,
    );
  }

  /**
   * Leave an abandoned batch on this instance and move its queue to a fresh
   * scheduler. The queue keeps its identity for queued abort listeners.
   */
  handoffAfterAbandonment(
    request: ToolCallRequestInfo | ToolCallRequestInfo[],
    createReplacement: (
      nestedCallIds: ReadonlySet<string>,
    ) => CoreToolScheduler,
  ): void {
    if (
      this.retired ||
      this.activeRequest !== request ||
      (!this.isScheduling && !this.isRunning())
    ) {
      return;
    }
    const replacement = createReplacement(
      new Set(this.nestedToolCalls.map(({ request }) => request.callId)),
    );
    this.retired = true;
    this.activeRequest = undefined;
    this.turnTiming.abortBatch();
    replacement.requestQueue = this.requestQueue;
    replacement.validationRetryCounts = new Map(this.validationRetryCounts);
    replacement.drainRequestQueueIfIdle();
  }

  private scheduleWithOwner(
    request: ToolCallRequestInfo | ToolCallRequestInfo[],
    signal: AbortSignal,
    runtimeView: RuntimeContentGeneratorView | undefined,
    owner: HookExecutionOwner | undefined,
    sessionId: string,
  ): Promise<void> {
    this.activeRequest = request;
    this.activeSessionId = sessionId;
    const items = Array.isArray(request) ? request : [request];
    for (const item of items) this.hookOwners.set(item.callId, owner);
    return runWithHookExecutionOwner(owner, () =>
      this._schedule(request, signal, runtimeView),
    ).catch((error: unknown) => {
      this.turnTiming.abortBatch();
      for (const item of items) {
        this.hookOwners.delete(item.callId);
        this.toolApiTimings.delete(item.callId);
        this.preToolUseContexts.delete(item.callId);
        this.nestedHookContexts.delete(item.callId);
        this.failureContextsForParent.delete(item.callId);
      }
      throw error;
    });
  }

  private drainRequestQueueIfIdle(): void {
    if (this.retired || this.isScheduling || this.isRunning()) {
      return;
    }
    this.activeRequest = undefined;
    this.activeSessionId = undefined;
    if (this.requestQueue.length === 0) return;
    const next = this.requestQueue.shift()!;
    this.scheduleWithOwner(
      next.request,
      next.signal,
      next.runtimeView,
      next.owner,
      next.sessionId,
    )
      .then(next.resolve)
      .catch(next.reject);
  }

  resetValidationRetryCounts(): void {
    this.validationRetryCounts.clear();
  }

  /**
   * Removes all validation retry counters for the given tool. Keys are
   * "<toolName>:<errorMessage>", so a plain `Map.delete(toolName)` would not
   * match anything.
   */
  private clearRetryCountsForTool(toolName: string): void {
    const prefix = `${toolName}:`;
    for (const key of this.validationRetryCounts.keys()) {
      if (key.startsWith(prefix)) {
        this.validationRetryCounts.delete(key);
      }
    }
  }

  /**
   * Increments the retry counter for a (tool, errorMessage) pair and prunes any
   * other error counters for the same tool, so a different failure on the same
   * tool restarts the count rather than tripping the loop threshold. Shared by
   * the truncated-Edit rejection path and the schema-validation failure path so
   * both feed the same RETRY LOOP DETECTED detector.
   */
  private recordRetryableToolError(
    toolName: string,
    errorMessage: string,
  ): number {
    const errorKey = `${toolName}:${errorMessage}`;
    const count = (this.validationRetryCounts.get(errorKey) ?? 0) + 1;
    for (const key of this.validationRetryCounts.keys()) {
      if (key.startsWith(`${toolName}:`) && key !== errorKey) {
        this.validationRetryCounts.delete(key);
      }
    }
    this.validationRetryCounts.set(errorKey, count);
    return count;
  }

  private async _schedule(
    request: ToolCallRequestInfo | ToolCallRequestInfo[],
    signal: AbortSignal,
    runtimeView?: RuntimeContentGeneratorView,
  ): Promise<void> {
    if (runtimeView) {
      const items = Array.isArray(request) ? request : [request];
      for (const item of items) {
        this.runtimeContentGeneratorViews.set(item.callId, runtimeView);
      }
      try {
        return await runWithRuntimeContentGenerator(runtimeView, () =>
          this._schedule(request, signal),
        );
      } catch (error) {
        for (const item of items) {
          this.runtimeContentGeneratorViews.delete(item.callId);
        }
        throw error;
      }
    }
    this.isScheduling = true;
    let preparedBatch: BatchAbortState | undefined;
    try {
      if (this.isRunning()) {
        throw new Error(
          'Cannot schedule new tool calls while other tool calls are actively running (executing or awaiting approval).',
        );
      }
      const requestsToProcess = await Promise.all(
        dedupeRequestsByCallId(
          Array.isArray(request) ? request : [request],
        ).map((item) =>
          this.resolveToolCallBridgeRequest(
            {
              ...item,
              args: structuredClone(item.args),
            },
            signal,
          ),
        ),
      );
      this.turnTiming.beginBatch(requestsToProcess);
      // args are cloned at intake: callers pass args that may alias the
      // model-emitted functionCall part stored in chat history, and
      // _executeToolCallBody later rewrites PATH_ARG_KEYS on request.args in
      // place. Without the clone those rewrites would leak into history and skew
      // the (name, args) fingerprints that duplicate-replay detection
      // derives from it.
      const planModeEntryBoundaryIndex = findPlanModeEntryBatchBoundaryIndex(
        requestsToProcess.map((item) => canonicalToolName(item.name)),
      );

      // Prune validation retry state per-tool, not wholesale. Keys are
      // "<toolName>:<errorMessage>"; retain counters only for tools actually
      // present in the current batch. Keeping every tracked tool's counters
      // whenever any current request matched caused stale counts for
      // unrelated tools to survive and fire RETRY LOOP DETECTED prematurely
      // the next time those tools were used.
      if (this.validationRetryCounts.size > 0) {
        const currentToolNames = new Set(requestsToProcess.map((r) => r.name));
        for (const key of [...this.validationRetryCounts.keys()]) {
          const sep = key.indexOf(':');
          const toolName = sep === -1 ? key : key.slice(0, sep);
          if (!currentToolNames.has(toolName)) {
            this.validationRetryCounts.delete(key);
          }
        }
      }

      const newToolCalls: ToolCall[] = [];
      const retryErrorsRecordedInBatch = new Map<string, number>();
      const recordBatchRetryableToolError = (
        toolName: string,
        errorMessage: string,
      ): number => {
        const key = `${toolName}:${errorMessage}`;
        const existingCount = retryErrorsRecordedInBatch.get(key);
        if (existingCount !== undefined) {
          for (const trackedKey of this.validationRetryCounts.keys()) {
            if (trackedKey.startsWith(`${toolName}:`)) {
              this.validationRetryCounts.delete(trackedKey);
            }
          }
          this.validationRetryCounts.set(key, existingCount);
          return existingCount;
        }
        const count = this.recordRetryableToolError(toolName, errorMessage);
        retryErrorsRecordedInBatch.set(key, count);
        return count;
      };
      // Per-batch abort-listener state. Shared by every callId added in
      // this `_schedule` invocation. The listener drains scheduler-local
      // Maps on a real abort (walk-away-during-awaiting_approval), and is
      // automatically released by `releaseBatchListenerIfDrained` from
      // inside `finalizeToolSpan` when the batch's last live callId
      // drains — keeping listener growth bounded across long sessions
      // even when batches mix synchronous and awaiting_approval flows
      // (#4321 review-3 wenshao Critical).
      const batchState: BatchAbortState = {
        signal,
        onAbort: () => this.drainSpansForBatch(batchState.callIds),
        callIds: new Set<string>(),
        preparing: true,
      };
      preparedBatch = batchState;
      signal.addEventListener('abort', batchState.onAbort, { once: true });

      type PreparedCall = {
        request: SchedulerToolCallRequestInfo;
        tool: AnyDeclarativeTool;
      };
      const cancelCall = (
        request: ToolCallRequestInfo,
        tool?: AnyDeclarativeTool,
      ): ToolCall => ({
        status: 'cancelled',
        request,
        response: createCancelledResponse(
          request,
          'Tool call cancelled before execution.',
          'not_started',
        ),
        ...(tool ? { tool } : {}),
        durationMs: 0,
      });
      const preparationError = (
        request: ToolCallRequestInfo,
        error: unknown,
        tool?: AnyDeclarativeTool,
      ): ToolCall => {
        if (signal.aborted) return cancelCall(request, tool);
        const normalizedError =
          error instanceof Error ? error : new Error(String(error));
        return {
          status: 'error',
          request,
          response: createErrorResponse(
            request,
            normalizedError,
            thrownToolErrorType(error) ?? ToolErrorType.UNHANDLED_EXCEPTION,
            'not_started',
          ),
          ...(tool ? { tool } : {}),
          durationMs: 0,
        };
      };
      const prepareToolCall = async (
        requestIndex: number,
        reqInfo: SchedulerToolCallRequestInfo,
      ): Promise<ToolCall | PreparedCall> => {
        let resolvedTool: AnyDeclarativeTool | undefined;
        try {
          if (signal.aborted) return cancelCall(reqInfo);
          if (
            planModeEntryBoundaryIndex !== undefined &&
            requestIndex !== planModeEntryBoundaryIndex
          ) {
            return {
              status: 'error',
              request: reqInfo,
              response: createErrorResponse(
                reqInfo,
                new Error(PLAN_MODE_ENTRY_SIBLING_SKIP_MESSAGE),
                ToolErrorType.EXECUTION_DENIED,
                'not_started',
              ),
              durationMs: 0,
            };
          }

          if (reqInfo.bridgeResolutionError) {
            let bridgeError = reqInfo.bridgeResolutionError.error;
            // Route invalid-envelope bridge errors through the same
            // validation-retry tracking as build() failures so a persistent
            // malformed tool_call loop still receives the early stop
            // directive instead of riding to the coarser guards.
            if (
              reqInfo.bridgeResolutionError.type ===
              ToolErrorType.INVALID_TOOL_PARAMS
            ) {
              const count = recordBatchRetryableToolError(
                reqInfo.name,
                bridgeError.message,
              );
              if (count >= VALIDATION_RETRY_LOOP_THRESHOLD) {
                bridgeError = new Error(
                  `${bridgeError.message}${RETRY_LOOP_STOP_DIRECTIVE}`,
                );
              }
            }
            return {
              status: 'error',
              request: reqInfo,
              response: createErrorResponse(
                reqInfo,
                bridgeError,
                reqInfo.bridgeResolutionError.type,
                'not_started',
              ),
              durationMs: 0,
            };
          }

          const canonicalName = canonicalToolName(reqInfo.name);
          if (
            this.config.getToolMode?.() === ToolMode.CodeModeOnly &&
            reqInfo.executionOrigin?.kind !== 'fixed_policy' &&
            !isCodeModeToolCallAllowed(canonicalName, reqInfo.source ?? 'model')
          ) {
            return {
              status: 'error',
              request: reqInfo,
              response: createErrorResponse(
                reqInfo,
                new Error(
                  `Tool "${reqInfo.name}" is unavailable on this CodeModeOnly call surface.`,
                ),
                ToolErrorType.EXECUTION_DENIED,
                'not_started',
              ),
              durationMs: 0,
            };
          }

          // Check if the tool is excluded due to permissions/environment restrictions
          // This check should happen before registry lookup to provide a clear permission error
          const eagerTool = this.toolRegistry.getTool?.(canonicalName);
          const isTrustedEagerTool =
            eagerTool !== undefined &&
            this.schedulerOptions.isTrustedTool?.(eagerTool) === true;
          const pm = this.config.getPermissionManager?.();
          const toolAliases = this.config
            .getToolRegistry?.()
            ?.getPermissionAliases?.(canonicalName);
          const mcpIdentity = this.config
            .getToolRegistry?.()
            ?.getMcpToolIdentity?.(canonicalName);
          const permissionEnabled =
            pm && !isTrustedEagerTool
              ? await pm.isToolEnabled(canonicalName, toolAliases, mcpIdentity)
              : true;
          if (signal.aborted) return cancelCall(reqInfo, resolvedTool);
          if (pm && !permissionEnabled) {
            const matchingRule = pm.findMatchingDenyRule({
              toolName: canonicalName,
              toolAliases,
              mcpIdentity,
            });
            let permissionErrorMessage: string;
            if (matchingRule) {
              permissionErrorMessage = `Qwen Code requires permission to use "${reqInfo.name}", but that permission was declined. Matching deny rule: "${matchingRule}".`;
            } else if (
              // The legacy `coreTools` allowlist (`--core-tools` / settings
              // `tools.core`) keeps its hard-disable semantic: an unlisted
              // core tool is never registered (#9827). Attribute the miss
              // to the real knob — neither `permissions.allow` (pure
              // auto-approval since #10075) nor `tools.eager` (which only
              // defers) can reject a call here, so a rejection without a
              // deny rule points at the coreTools list. The optional call
              // keeps scoped PermissionManager shims (installed via `as
              // unknown as PermissionManager`, e.g.
              // memory-scoped-agent-config.ts) from throwing until they
              // grow the delegation.
              typeof pm.isToolDisabledByCoreToolsAllowList === 'function' &&
              pm.isToolDisabledByCoreToolsAllowList(canonicalName)
            ) {
              permissionErrorMessage = `"${reqInfo.name}" is not listed in the active core tools allowlist (--core-tools or settings tools.core), so the tool is not available. Add it to the core tools list to re-enable it.`;
            } else {
              permissionErrorMessage = `Qwen Code requires permission to use "${reqInfo.name}", but that permission was declined.`;
            }
            return {
              status: 'error',
              request: reqInfo,
              response: createErrorResponse(
                reqInfo,
                new Error(
                  canonicalName === ToolNames.TOOL_CALL
                    ? `${DEFERRED_TOOL_CALL_REFUSAL_PREFIX}${permissionErrorMessage}`
                    : permissionErrorMessage,
                ),
                ToolErrorType.EXECUTION_DENIED,
                'not_started',
              ),
              durationMs: 0,
            };
          }

          // Legacy fallback: check getPermissionsDeny() when PM is not available
          if (!pm && !isTrustedEagerTool) {
            const excludeTools =
              this.config.getPermissionsDeny?.() ?? undefined;
            if (excludeTools && excludeTools.length > 0) {
              const normalizedToolName = canonicalName.toLowerCase().trim();
              const excludedMatch = excludeTools.find(
                (excludedTool) =>
                  excludedTool.toLowerCase().trim() === normalizedToolName,
              );
              if (excludedMatch) {
                const permissionErrorMessage = `Qwen Code requires permission to use ${excludedMatch}, but that permission was declined.`;
                return {
                  status: 'error',
                  request: reqInfo,
                  response: createErrorResponse(
                    reqInfo,
                    new Error(
                      canonicalName === ToolNames.TOOL_CALL
                        ? `${DEFERRED_TOOL_CALL_REFUSAL_PREFIX}${permissionErrorMessage}`
                        : permissionErrorMessage,
                    ),
                    ToolErrorType.EXECUTION_DENIED,
                    'not_started',
                  ),
                  durationMs: 0,
                };
              }
            }
          }

          const toolInstance = await runInRequestGoalContext(reqInfo, () =>
            this.toolRegistry.ensureTool(canonicalName),
          );
          resolvedTool = toolInstance;
          if (signal.aborted) return cancelCall(reqInfo, resolvedTool);
          if (!toolInstance) {
            // Tool is not in registry and not excluded - likely hallucinated or typo
            const errorMessage = await runInRequestGoalContext(reqInfo, () =>
              this.getToolNotFoundMessage(reqInfo.name),
            );
            if (signal.aborted) return cancelCall(reqInfo, resolvedTool);
            return {
              status: 'error',
              request: reqInfo,
              response: createErrorResponse(
                reqInfo,
                new Error(errorMessage),
                ToolErrorType.TOOL_NOT_REGISTERED,
                'not_started',
              ),
              durationMs: 0,
            };
          }

          // Reject file-modifying calls whose arguments arrived incomplete, to
          // prevent writing partial content even when repair made the params
          // schema-valid. Keyed on the fact rather than on the diagnosis: a
          // correct "this was not a max_tokens cut" verdict must withdraw the
          // misleading note without disarming this guard (#12970).
          if (
            (reqInfo.wasOutputTruncated || reqInfo.hadIncompleteArguments) &&
            toolInstance.kind === Kind.Edit
          ) {
            const truncated = reqInfo.wasOutputTruncated === true;
            const rejectionMessage = truncated
              ? TRUNCATION_EDIT_REJECTION
              : INCOMPLETE_ARGS_EDIT_REJECTION;
            const count = recordBatchRetryableToolError(
              reqInfo.name,
              rejectionMessage,
            );
            // The budget note is appended after the rejectionMessage key was
            // recorded, for the same reason as the directive below: the
            // numbers vary call-to-call, so folding them into the key would
            // reset the retry count at every truncation (#16417).
            // The "size each part" guidance is emitted only when the usage
            // corroborates the cut (used ≥ half the limit) — a provider can
            // cut far below the configured ceiling (#16417's own DeepSeek
            // case: cut near 3K against a 64K ceiling), and telling the
            // model to size parts "well under 64K" when 95% of that budget
            // was never spent licenses a retry an order of magnitude too
            // large (#16417 R1-2).
            const budget = reqInfo.outputBudgetAtTruncation;
            const usageCorroboratesCut =
              budget !== undefined &&
              budget.usedTokens >= budget.limitTokens / 2;
            const budgetNote =
              truncated && budget
                ? ` This response used ${budget.usedTokens} of the ` +
                  `${budget.limitTokens}-token output limit.` +
                  (usageCorroboratesCut
                    ? ` No single response can carry the whole file — size ` +
                      `each part well under that limit.`
                    : '')
                : '';
            // The directive is appended after the rejectionMessage key was
            // recorded: recordRetryableToolError prunes the tool's other keys,
            // so folding the directive into the key would reset the count at
            // the threshold. And the incomplete-args arm must not reuse
            // RETRY_LOOP_STOP_DIRECTIVE: this guard rejects before
            // buildInvocation, so validation never ran and "failed validation
            // ... re-examine the tool schema" would misdiagnose the cause.
            const truncationError = new Error(
              count >= VALIDATION_RETRY_LOOP_THRESHOLD
                ? `${rejectionMessage}${
                    truncated
                      ? TRUNCATION_RETRY_LOOP_DIRECTIVE
                      : INCOMPLETE_ARGS_RETRY_LOOP_DIRECTIVE
                  }`
                : `${rejectionMessage}${budgetNote}`,
            );
            return {
              status: 'error',
              request: reqInfo,
              tool: toolInstance,
              response: createErrorResponse(
                reqInfo,
                truncationError,
                truncated
                  ? ToolErrorType.OUTPUT_TRUNCATED
                  : ToolErrorType.INVALID_TOOL_PARAMS,
                'not_started',
              ),
              durationMs: 0,
            };
          }
          return { request: reqInfo, tool: toolInstance };
        } catch (error) {
          return preparationError(reqInfo, error, resolvedTool);
        }
      };
      const finalizedInPreToolUse = new Set<string>();
      const portableApprovals = new WeakMap<
        AnyToolInvocation,
        Record<string, unknown>
      >();
      const finishToolCall = (
        { request: reqInfo, tool: toolInstance }: PreparedCall,
        hook: Awaited<ReturnType<CoreToolScheduler['requestPreToolUse']>>,
      ): ToolCall => {
        if (signal.aborted) return cancelCall(reqInfo, toolInstance);
        if (toolInstance.name === ToolNames.SHELL) {
          const command = reqInfo.args['command'];
          reqInfo.originalShellCommand =
            typeof command === 'string' ? command : null;
        }
        if (hook) {
          const terminal = this.applyPreToolUse(reqInfo, toolInstance, hook);
          if (terminal) {
            finalizedInPreToolUse.add(reqInfo.callId);
            return terminal;
          }
        }

        // Omni media-policy protocol gate (before buildInvocation, so the
        // merged arguments still go through the tool's native schema and
        // business validation):
        // - model/client-origin calls of a media-policy tool require
        //   modelAccess.enabled, are rejected when they explicitly name a
        //   lockedArguments key, and get defaultArguments/lockedArguments
        //   merged in;
        // - a fixed_policy origin on a NON-media-policy tool is rejected
        //   (defense in depth: a forged origin must not become a
        //   permission bypass for Shell/Edit/MCP tools);
        // - a missing origin fails closed as model.
        const policyGate = evaluateMediaPolicyToolCall({
          config: this.config,
          tool: toolInstance,
          args: reqInfo.args,
          executionOrigin: reqInfo.executionOrigin,
        });
        if (policyGate.outcome === 'reject') {
          return {
            status: 'error',
            request: reqInfo,
            tool: toolInstance,
            response: createErrorResponse(
              reqInfo,
              new Error(policyGate.message),
              policyGate.reason === 'invalid_params'
                ? ToolErrorType.INVALID_TOOL_PARAMS
                : ToolErrorType.EXECUTION_DENIED,
              'not_started',
            ),
            durationMs: 0,
          };
        }

        const refusal = this.schedulerOptions.refuseToolCall?.({
          ...reqInfo,
          args: policyGate.args,
        });
        if (refusal !== undefined) {
          return {
            status: 'error',
            request: reqInfo,
            tool: toolInstance,
            response: createErrorResponse(
              reqInfo,
              new Error(refusal),
              ToolErrorType.EXECUTION_DENIED,
              'not_started',
            ),
            durationMs: 0,
          };
        }

        const invocationOrError = runInRequestGoalContext(reqInfo, () =>
          this.buildInvocation(
            toolInstance,
            policyGate.args,
            reqInfo.callId,
            reqInfo.prompt_id,
            reqInfo.executionOrigin?.kind === 'client',
          ),
        );
        if (signal.aborted) return cancelCall(reqInfo, toolInstance);
        if (invocationOrError instanceof Error) {
          // A target reached through tool_call reports its own validation
          // error; name it so the model does not blame the envelope.
          const targetMessage =
            reqInfo.modelFacingName !== undefined
              ? describeBridgedArgumentError(
                  reqInfo.name,
                  invocationOrError.message,
                )
              : invocationOrError.message;
          // Attach guidance that matches the actual cause. Both flags mean
          // the arguments arrived incomplete; only the first means the
          // output token limit did it, and claiming max_tokens when the
          // response's own usage disproves a cut is what drove the futile
          // identical retries in #12970.
          const paramGuidance = reqInfo.wasOutputTruncated
            ? TRUNCATION_PARAM_GUIDANCE
            : reqInfo.hadIncompleteArguments
              ? INCOMPLETE_ARGS_PARAM_GUIDANCE
              : undefined;
          const displayError = paramGuidance
            ? new Error(`${targetMessage} ${paramGuidance}`)
            : reqInfo.modelFacingName !== undefined
              ? new Error(targetMessage)
              : invocationOrError;

          // Track validation retry for loop detection. Counts accumulate per
          // (tool, error message) pair so a different validation mistake on
          // the same tool starts fresh rather than tripping the threshold.
          const count = recordBatchRetryableToolError(
            reqInfo.name,
            getSchemaValidationRetryMessage(invocationOrError.message),
          );

          const finalError =
            count >= VALIDATION_RETRY_LOOP_THRESHOLD
              ? new Error(`${targetMessage}${RETRY_LOOP_STOP_DIRECTIVE}`)
              : displayError;

          return {
            status: 'error',
            request: reqInfo,
            tool: toolInstance,
            response: createErrorResponse(
              reqInfo,
              finalError,
              ToolErrorType.INVALID_TOOL_PARAMS,
              'not_started',
            ),
            durationMs: 0,
          };
        }
        // Reset all validation retry counters for this tool since it passed validation
        this.clearRetryCountsForTool(reqInfo.name);
        if (hook?.result.portableApproval) {
          portableApprovals.set(
            invocationOrError,
            hook.result.portableApproval,
          );
        }

        return {
          status: 'validating',
          request: reqInfo,
          tool: toolInstance,
          invocation: invocationOrError,
          startTime: Date.now(),
        };
      };

      const canParallelizePreToolUse = (
        request: ToolCallRequestInfo,
        tool: AnyDeclarativeTool,
      ) =>
        tool.kind !== Kind.Execute &&
        isToolCallConcurrencySafe(
          request.name,
          tool.kind,
          request.args,
          request.source,
        );
      const groups = partitionByConcurrencySafety(
        [...requestsToProcess.entries()],
        ([, request]) => {
          if (
            planModeEntryBoundaryIndex !== undefined ||
            request.bridgeResolutionError
          ) {
            return false;
          }
          const tool = this.toolRegistry.getTool?.(
            canonicalToolName(request.name),
          );
          return tool !== undefined && canParallelizePreToolUse(request, tool);
        },
      );
      const maxConcurrency = getToolConcurrencyLimit();
      const requestHook = ({ request, tool }: PreparedCall) =>
        this.requestPreToolUse(request, tool, batchState, signal);
      for (const group of groups) {
        for (
          let offset = 0;
          offset < group.calls.length;
          offset += maxConcurrency
        ) {
          const prepared: Array<ToolCall | PreparedCall> = [];
          for (const [index, request] of group.calls.slice(
            offset,
            offset + maxConcurrency,
          )) {
            prepared.push(await prepareToolCall(index, request));
          }
          // Dispatch only after the group's identity checks. Keep validation and
          // verdict application in request order, independent of hook latency.
          const hooks =
            prepared.length > 1 &&
            prepared.every(
              (call) =>
                'status' in call ||
                canParallelizePreToolUse(call.request, call.tool),
            )
              ? await Promise.allSettled(
                  prepared.map((call) =>
                    'status' in call ? undefined : requestHook(call),
                  ),
                )
              : undefined;
          for (const [index, call] of prepared.entries()) {
            if ('status' in call) {
              newToolCalls.push(call);
              continue;
            }
            const hook = hooks?.[index];
            try {
              if (hook?.status === 'rejected') throw hook.reason;
              newToolCalls.push(
                finishToolCall(
                  call,
                  hook ? hook.value : await requestHook(call),
                ),
              );
            } catch (error) {
              newToolCalls.push(
                preparationError(call.request, error, call.tool),
              );
            }
          }
        }
      }

      for (const toolCall of newToolCalls) {
        if (
          toolCall.status === 'validating' ||
          finalizedInPreToolUse.has(toolCall.request.callId)
        ) {
          continue;
        }
        const span =
          this.toolSpans.get(toolCall.request.callId) ??
          this.openToolSpan(toolCall.request, toolCall.tool, batchState);
        if (toolCall.status === 'cancelled' || toolCall.status === 'error') {
          applyEarlyTerminalToolSpanStatus(span, toolCall);
          this.turnTiming.finishCall(toolCall.request.callId);
        }
        this.finalizeToolSpan(toolCall.request.callId);
      }

      this.toolCalls = this.toolCalls.concat(newToolCalls);
      for (const toolCall of newToolCalls) {
        this.callIdToPostToolBatchSignal.set(toolCall.request.callId, signal);
      }
      const postToolBatchParentCallId = newToolCalls.findLast(
        (toolCall) => toolCall.status === 'validating',
      )?.request.callId;
      this.postToolBatchEnabledForBatch = false;
      this.postToolBatchSpanCallId = undefined;
      try {
        this.postToolBatchEnabledForBatch =
          !this.config.getDisableAllHooks() &&
          (this.config.hasHooksForEvent?.('PostToolBatch') ?? false);
        if (this.postToolBatchEnabledForBatch) {
          this.postToolBatchSpanCallId = postToolBatchParentCallId;
        }
      } catch (configError) {
        // Fail safe: completion will attempt the hook once. Preserve the
        // potential parent so a transient configuration failure cannot let
        // its span end early.
        this.postToolBatchEnabledForBatch = true;
        this.postToolBatchSpanCallId = postToolBatchParentCallId;
        if (!this.postToolBatchConfigWarned) {
          this.postToolBatchConfigWarned = true;
          debugLogger.warn(
            'PostToolBatch hook detection failed; deferring span as a precaution:',
            configError,
          );
        }
      }
      this.notifyToolCallsUpdate();

      // A PermissionRequest hook's replacement input re-enters this loop as
      // a rebuilt call that carries that hook's one-time allow; it is not
      // fired again, so a call takes at most two rounds.
      const permissionRequestGrants = new Map<string, unknown[]>();
      for (const toolCall of newToolCalls) {
        if (toolCall.status !== 'validating') {
          continue;
        }

        const { request: reqInfo, invocation } = toolCall;
        const canonicalName = canonicalToolName(reqInfo.name);
        const toolSpan = this.openToolSpan(reqInfo, toolCall.tool, batchState);
        // The user must confirm a PreToolUse 'ask' or a Mod's own ask; no
        // permission rule, approval mode or PermissionRequest hook may approve
        // it instead.
        let preToolUseAsk = this.preToolUseAsks.get(reqInfo.callId);
        let modAsk: string | undefined;

        try {
          if (
            this.cancelPreExecutionIfAborted(reqInfo.callId, signal, toolSpan)
          ) {
            continue;
          }

          // =================================================================
          // L3→L4→L5 Permission Flow
          // =================================================================

          // Fixed-policy orchestrator calls skip the interactive permission
          // flow entirely: no PermissionManager ask/deny evaluation, no
          // confirmation dialog, no plan/auto classification. The remaining
          // guards still hold — PM tool-enablement ran at schedule time,
          // origin/descriptor pairing was enforced before buildInvocation,
          // and PreToolUse hooks fired (a hook deny or ask failed the call
          // closed) before validation.
          //
          // A host-trusted tool instance takes the same bypass, except when a
          // PreToolUse hook asked for confirmation: that ask is the user's and
          // still needs an answer.
          if (
            reqInfo.executionOrigin?.kind === 'fixed_policy' ||
            (this.schedulerOptions.isTrustedTool?.(toolCall.tool) === true &&
              !preToolUseAsk)
          ) {
            this.setToolCallOutcome(
              reqInfo.callId,
              ToolConfirmationOutcome.ProceedAlways,
              'policy',
            );
            this.setStatusInternal(reqInfo.callId, 'scheduled');
            continue;
          }

          // ---- L3→L4: Shared permission flow ----
          let toolParams = invocation.params as Record<string, unknown>;
          const { flow: flowResult, modDecision } = await this.checkPermission(
            toolCall,
            signal,
          );
          if (
            this.cancelPreExecutionIfAborted(reqInfo.callId, signal, toolSpan)
          ) {
            continue;
          }
          if (
            flowResult.finalPermission !== 'deny' &&
            modDecision?.decision === 'ask'
          ) {
            portableApprovals.delete(invocation);
            if (flowResult.finalPermission === 'allow')
              flowResult.finalPermission = 'ask';
            if (modDecision.plugin !== undefined && !preToolUseAsk) {
              modAsk = preToolUseAsk = modDecision.reason?.trim()
                ? `Mod ${modDecision.plugin}: ${modDecision.reason.trim()}`
                : `Mod ${modDecision.plugin} requested confirmation before running ${reqInfo.name}.`;
              this.preToolUseAsks.set(reqInfo.callId, preToolUseAsk);
            }
          }
          const {
            defaultPermission,
            finalPermission,
            pmForcedAsk,
            pmExplicitAllow,
            pmCtx,
            denyMessage,
            requiresUserInteraction,
            needsRuleOrHook,
          } = flowResult;

          // ---- L5: Final decision based on permission + ApprovalMode ----
          const approvalMode = getToolApprovalMode(
            this.config,
            canonicalName,
            flowResult,
          );
          const isPlanMode =
            this.config.getApprovalMode() === ApprovalMode.PLAN;
          const isExitPlanModeTool = canonicalName === ToolNames.EXIT_PLAN_MODE;
          const isEnterPlanModeTool =
            canonicalName === ToolNames.ENTER_PLAN_MODE;

          const forceAutoReviewForAllow =
            finalPermission === 'allow' &&
            approvalMode === ApprovalMode.AUTO &&
            (await shouldRequireAutoModeReviewForAllow(
              invocation,
              pmCtx,
              canonicalName,
              this.config,
              pmExplicitAllow,
            ));
          if (
            this.cancelPreExecutionIfAborted(reqInfo.callId, signal, toolSpan)
          ) {
            continue;
          }
          const confirmationPermission = getEffectivePermissionForConfirmation(
            finalPermission,
            forceAutoReviewForAllow,
          );

          if (finalPermission === 'allow' && forceAutoReviewForAllow) {
            debugLogger.info(
              `Auto mode: L4 allow overridden by protected-write guard for ${canonicalName}`,
            );
          }

          if (
            isPlanRequiredTeammateAwaitingApproval(this.config) &&
            finalPermission !== 'deny'
          ) {
            const isExplicitPreApprovalTool =
              isPlanRequiredTeammatePreApprovalAllowedTool(
                canonicalName,
                toolParams,
              );
            const canRunBeforeLeaderApproval =
              !preToolUseAsk &&
              isExplicitPreApprovalTool &&
              (canonicalName === ToolNames.EXIT_PLAN_MODE ||
                canonicalName === ToolNames.TASK_UPDATE ||
                (defaultPermission === 'allow' &&
                  finalPermission === 'allow' &&
                  !forceAutoReviewForAllow));

            if (canRunBeforeLeaderApproval) {
              this.setToolCallOutcome(
                reqInfo.callId,
                ToolConfirmationOutcome.ProceedAlways,
                'auto',
              );
              this.setStatusInternal(reqInfo.callId, 'scheduled');
              continue;
            }

            const message =
              getPlanRequiredTeammatePreApprovalMessage(canonicalName);
            this.setStatusInternal(
              reqInfo.callId,
              'error',
              createErrorResponse(
                reqInfo,
                new Error(message),
                ToolErrorType.EXECUTION_DENIED,
                'not_started',
              ),
            );
            setToolSpanApproval(toolSpan, 'denied', 'policy');
            setToolSpanFailure(
              toolSpan,
              TOOL_FAILURE_KIND_PLAN_MODE_BLOCKED,
              TOOL_SPAN_STATUS_PLAN_MODE_BLOCKED,
            );
            this.finalizeToolSpan(reqInfo.callId);
            continue;
          }

          if (finalPermission === 'deny') {
            if (approvalMode === ApprovalMode.AUTO)
              this.autoReviews.start(reqInfo).policy('blocked');
            // Hard deny: security violation or PM explicit deny
            this.denyByPermission(reqInfo, denyMessage);
            continue;
          }

          // A delegated call only needs the session's Plan checks when it
          // would otherwise ask the one-shot PermissionRequest hook.
          const isPlanShellCall =
            (canonicalName === ToolNames.SHELL ||
              canonicalName === ToolNames.MONITOR) &&
            (isPlanMode ||
              (finalPermission !== 'allow' &&
                usesPlanShellPolicy(this.config)));
          let planShellAmbientWorkingDirectory: string | undefined;
          if (isPlanShellCall) {
            const directory = toolParams['directory'];
            planShellAmbientWorkingDirectory =
              typeof directory === 'string' && directory.length > 0
                ? undefined
                : this.config.getTargetDir();
            invocation.params = {
              ...structuredClone(invocation.params),
              directory:
                typeof directory === 'string' && directory.length > 0
                  ? directory
                  : planShellAmbientWorkingDirectory,
            };
            toolParams = invocation.params as Record<string, unknown>;
          }

          const planShellDecision = isPlanShellCall
            ? await runInRequestGoalContext(reqInfo, () =>
                evaluatePlanModeShellPolicy({
                  config: this.config,
                  toolName: canonicalName,
                  requestArgs: reqInfo.args,
                  invocationParams: toolParams,
                  permissionContext: pmCtx,
                  ambientWorkingDirectory: planShellAmbientWorkingDirectory,
                  signal,
                }),
              )
            : ({ classification: 'not-applicable' } as const);
          if (
            this.cancelPreExecutionIfAborted(reqInfo.callId, signal, toolSpan)
          ) {
            continue;
          }
          const rejectPlanCall = (message: string) => {
            this.setStatusInternal(reqInfo.callId, 'error', {
              ...createErrorResponse(
                reqInfo,
                new Error(message),
                ToolErrorType.EXECUTION_DENIED,
                'not_started',
              ),
              resultDisplay: message,
            });
            setToolSpanApproval(toolSpan, 'denied', 'policy');
            setToolSpanFailure(
              toolSpan,
              TOOL_FAILURE_KIND_PLAN_MODE_BLOCKED,
              TOOL_SPAN_STATUS_PLAN_MODE_BLOCKED,
            );
            this.finalizeToolSpan(reqInfo.callId);
          };

          if (planShellDecision.classification !== 'not-applicable') {
            const initialPlanShellError = await runInRequestGoalContext(
              reqInfo,
              () =>
                validatePlanModeShellContext({
                  config: this.config,
                  decision: planShellDecision,
                  requestArgs: reqInfo.args,
                  invocationParams: invocation.params as Record<
                    string,
                    unknown
                  >,
                  signal,
                }),
            );
            if (
              this.cancelPreExecutionIfAborted(reqInfo.callId, signal, toolSpan)
            ) {
              continue;
            }
            if (initialPlanShellError) {
              rejectPlanCall(initialPlanShellError);
              continue;
            }
          }
          if (planShellDecision.classification === 'write') {
            rejectPlanCall(planShellDecision.writeBlockMessage);
            continue;
          }
          const planShellRequiresConfirmation =
            planShellDecision.classification === 'unknown' &&
            approvalMode !== ApprovalMode.YOLO &&
            approvalMode !== ApprovalMode.AUTO;

          if (
            finalPermission === 'allow' &&
            !forceAutoReviewForAllow &&
            !planShellRequiresConfirmation &&
            !preToolUseAsk
          ) {
            // Auto-approve: tool is inherently safe (read-only) or PM allows.
            // In AUTO mode, also reset denialTracking so an L4 allow-rule
            // match counts as a successful call and clears any in-flight
            // block streak. Without this, a session sitting at
            // consecutiveBlock=3 would keep auto-approving the allow-ruled
            // call (correct), but the very next call that needed the
            // classifier would still see shouldFallback==='true' and force
            // manual approval — confusing UX given the previous allow-rule
            // call just worked silently.
            if (approvalMode === ApprovalMode.AUTO) {
              recordAutoModeAllow(this.config, canonicalName, toolParams);
              this.autoReviews.allow(reqInfo, pmExplicitAllow);
            }
            this.setToolCallOutcome(
              reqInfo.callId,
              ToolConfirmationOutcome.ProceedAlways,
              'policy',
            );
            this.setStatusInternal(reqInfo.callId, 'scheduled');
            continue;
          }

          // ── L5: AUTO mode three-layer filter ──────────────────────────
          // Fast-paths run BEFORE the fallback check so safe tools (Read,
          // Grep, LS, in-cwd Edit, …) short-circuit even in a denial-streak
          // fallback state — otherwise every trivially safe tool would
          // force manual approval until the user toggles modes.
          let autoModeFallback: AutoModeFallbackConfirmation | undefined;
          // Set when the fallback came from the deterministic destructive
          // guard rather than the classifier. Tracked separately from
          // `autoModeFallback` because that record is only built when the
          // outcome carries a message, and because its `reason` is shared with
          // the classifier escalation.
          let autoModeFallbackRequiresHuman = false;
          if (
            !requiresUserInteraction &&
            !needsRuleOrHook &&
            !preToolUseAsk &&
            shouldRunAutoModeForCall(approvalMode, canonicalName)
          ) {
            const { actionFingerprint, denialState, decision, review } =
              await this.evaluateCallInAutoMode(toolCall, flowResult, signal);
            if (isStalePlanRead(this.config, flowResult)) {
              rejectPlanCall(
                'Approval mode changed before confirmation. Please retry.',
              );
              continue;
            }
            if (
              this.cancelPreExecutionIfAborted(reqInfo.callId, signal, toolSpan)
            ) {
              continue;
            }

            if (isPlanShellCall) {
              const stale = await validatePlanModeShellContext({
                config: this.config,
                decision: planShellDecision,
                requestArgs: reqInfo.args,
                invocationParams: invocation.params as Record<string, unknown>,
                signal,
              });
              if (stale) {
                rejectPlanCall(stale);
                continue;
              }
            }
            const outcome = await runPermissionDeniedHooks(
              this.config,
              decision,
              applyAutoModeDecision(
                decision,
                this.config,
                denialState,
                actionFingerprint,
              ),
              reqInfo.callId,
              (reason) =>
                this.withToolApiTiming(reqInfo, async () =>
                  runInRequestGoalContext(reqInfo, () =>
                    this.config
                      .getHookSystem?.()
                      ?.firePermissionDeniedEvent(
                        canonicalName,
                        toolParams,
                        reqInfo.callId,
                        reason,
                        signal,
                        reqInfo.callId,
                      ),
                  ),
                ),
            );
            if (
              this.cancelPreExecutionIfAborted(reqInfo.callId, signal, toolSpan)
            ) {
              continue;
            }
            if (isPlanShellCall) {
              const stale = await validatePlanModeShellContext({
                config: this.config,
                decision: planShellDecision,
                requestArgs: reqInfo.args,
                invocationParams: invocation.params as Record<string, unknown>,
                signal,
              });
              if (stale) {
                rejectPlanCall(stale);
                continue;
              }
            }
            review?.finish(decision, outcome);
            switch (outcome.kind) {
              case 'approved': {
                const automaticApproval = await confirmAutomaticReviewOnAllow(
                  this.config,
                  invocation,
                  signal,
                  flowResult,
                );
                if (
                  automaticApproval === 'mode-changed' ||
                  automaticApproval === 'requires-human'
                ) {
                  this.setStatusInternal(
                    reqInfo.callId,
                    'error',
                    createErrorResponse(
                      reqInfo,
                      new Error(
                        automaticApproval === 'mode-changed'
                          ? 'Approval mode changed before confirmation. Please retry.'
                          : 'This tool call requires one-time human approval under the current permission rules. Please retry.',
                      ),
                      ToolErrorType.EXECUTION_DENIED,
                      'not_started',
                    ),
                  );
                  setToolSpanApproval(toolSpan, 'denied', 'policy');
                  setToolSpanFailure(
                    toolSpan,
                    TOOL_FAILURE_KIND_PERMISSION_DENIED,
                    TOOL_SPAN_STATUS_PERMISSION_DENIED,
                  );
                  this.finalizeToolSpan(reqInfo.callId);
                  continue;
                }
                if (automaticApproval === 'cancelled') {
                  this.cancelPreExecutionIfAborted(
                    reqInfo.callId,
                    signal,
                    toolSpan,
                  );
                  continue;
                }
                this.setToolCallOutcome(
                  reqInfo.callId,
                  ToolConfirmationOutcome.ProceedAlways,
                  'auto',
                );
                this.setStatusInternal(reqInfo.callId, 'scheduled');
                continue;
              }
              case 'blocked':
                debugLogger.warn(
                  `Auto mode blocked (${outcome.reason}): tool=${canonicalName}, ` +
                    formatDenialStateLog(denialState),
                );
                this.setStatusInternal(
                  reqInfo.callId,
                  'error',
                  createErrorResponse(
                    reqInfo,
                    new Error(outcome.errorMessage),
                    ToolErrorType.EXECUTION_DENIED,
                    'not_started',
                  ),
                );
                setToolSpanApproval(toolSpan, 'denied', 'auto');
                setToolSpanFailure(
                  toolSpan,
                  TOOL_FAILURE_KIND_PERMISSION_DENIED,
                  outcome.errorMessage,
                );
                this.finalizeToolSpan(reqInfo.callId);
                continue;
              case 'fallback':
                // Drop through to the manual-approval flow below. The
                // pending dialog tells the user what's being asked;
                // operators see recovery fallbacks in the debug log. A
                // pmForcedAsk fallback isn't an audit-worthy event.
                autoModeFallbackRequiresHuman =
                  outcome.requiresHumanDecision === true;
                if (
                  outcome.message &&
                  (isDenialFallbackReason(outcome.reason) ||
                    outcome.reason === 'classifier_unavailable')
                ) {
                  this.autoModeFallbackCallIds.add(reqInfo.callId);
                  autoModeFallback = {
                    reason: outcome.reason,
                    message: outcome.message,
                    detail: outcome.detail,
                  };
                  debugLogger.warn(
                    `Auto mode fallback to manual approval (${outcome.reason}): ` +
                      formatDenialStateLog(denialState),
                  );
                } else if (
                  (outcome.reason === 'external_write' ||
                    outcome.reason === 'external_read' ||
                    outcome.reason === 'external_directory') &&
                  outcome.message
                ) {
                  this.autoModeFallbackCallIds.add(reqInfo.callId);
                  autoModeFallback = {
                    reason: outcome.reason,
                    message: outcome.message,
                  };
                  debugLogger.warn(
                    `Auto mode fallback to manual approval (${outcome.reason}): target outside workspace.`,
                  );
                } else if (
                  outcome.reason === 'safety_check' &&
                  outcome.requiresHumanDecision === true &&
                  outcome.message
                ) {
                  // A deterministic floor, not a recovery prompt: the dialog
                  // needs the explanation and the hidden always-allow, but the
                  // callId must NOT be armed for a counter reset — approving
                  // one amend is not evidence that the denial streak is over.
                  // The pending-tool sweep and the ACP host already treat it
                  // this way; arming it here reset the counters on this path
                  // only.
                  autoModeFallback = {
                    reason: outcome.reason,
                    message: outcome.message,
                  };
                }
                break;
              default: {
                const _exhaustive: never = outcome;
                void _exhaustive;
              }
            }
          }

          // finalPermission === 'ask' (or 'default' from PM → treat as ask)
          // apply ApprovalMode overrides.
          // ask_user_question always needs confirmation so the user can answer;
          // it must bypass both YOLO auto-approve and plan-mode blocking.
          const isAskUserQuestionTool =
            canonicalName === ToolNames.ASK_USER_QUESTION;
          let confirmationDetails: ToolCallConfirmationDetails | undefined;

          if (
            !preToolUseAsk &&
            !needsConfirmation(
              planShellRequiresConfirmation ? 'ask' : confirmationPermission,
              approvalMode,
              canonicalName,
              requiresUserInteraction || needsRuleOrHook,
            )
          ) {
            this.setToolCallOutcome(
              reqInfo.callId,
              ToolConfirmationOutcome.ProceedAlways,
              'auto',
            );
            this.setStatusInternal(reqInfo.callId, 'scheduled');
          } else {
            confirmationDetails = await runInRequestGoalContext(reqInfo, () =>
              invocation.getConfirmationDetails(signal),
            );
            if (
              this.cancelPreExecutionIfAborted(reqInfo.callId, signal, toolSpan)
            ) {
              continue;
            }

            if (autoModeFallback) {
              confirmationDetails = decorateAutoModeFallbackConfirmation(
                confirmationDetails,
                autoModeFallback.reason,
                autoModeFallback.message,
                autoModeFallback.detail,
                this.config.getApprovalMode(),
              );
            }

            if (planShellDecision.classification !== 'not-applicable') {
              const preDisplayPlanShellError = await runInRequestGoalContext(
                reqInfo,
                () =>
                  validatePlanModeShellContext({
                    config: this.config,
                    decision: planShellDecision,
                    requestArgs: reqInfo.args,
                    invocationParams: invocation.params as Record<
                      string,
                      unknown
                    >,
                    signal,
                  }),
              );
              if (
                this.cancelPreExecutionIfAborted(
                  reqInfo.callId,
                  signal,
                  toolSpan,
                )
              ) {
                continue;
              }
              if (preDisplayPlanShellError) {
                rejectPlanCall(preDisplayPlanShellError);
                continue;
              }
            }

            try {
              confirmationDetails = decoratePlanModeShellConfirmation(
                planShellDecision,
                confirmationDetails,
              );
            } catch {
              if (planShellDecision.classification === 'unknown') {
                rejectPlanCall(planShellDecision.noApprovalMessage);
                continue;
              }
              throw new Error('Unable to prepare shell confirmation.');
            }

            // Plan mode judges the tool's own confirmation shape: the ask
            // rewrite must not turn a blocked MCP call into an approvable
            // `info` dialog.
            const planModeDetails = confirmationDetails;
            if (preToolUseAsk) {
              confirmationDetails = withPreToolUseAskReason(
                confirmationDetails,
                preToolUseAsk,
              );
            }

            // ── Centralised rule injection ──────────────────────────────────
            injectPermissionRulesIfMissing(confirmationDetails, pmCtx);

            if (
              planShellDecision.classification === 'not-applicable' &&
              isPlanModeBlocked(
                isPlanMode,
                isExitPlanModeTool,
                isAskUserQuestionTool,
                planModeDetails,
                isEnterPlanModeTool,
                flowResult,
              )
            ) {
              // SDK and ordinary subagent-like callers should return plans
              // directly; they do not have exit_plan_mode available. Plan-required
              // teammates have a dedicated exit_plan_mode approval path.
              const isPlanRequiredTeammate =
                !shouldUsePlanOnlyReminderInSubagentContext() &&
                !this.config.getSdkMode();
              const planModeError = new Error(
                `Tool blocked by plan mode: "${reqInfo.name}" is not a read-only tool. ` +
                  `Only read-only tools (read_file, grep_search, glob, ` +
                  `web_fetch, etc.) are allowed in plan mode.` +
                  ` Do NOT retry this tool. ` +
                  (isPlanRequiredTeammate
                    ? `Pivot to read-only alternatives to gather the information you need, then call exit_plan_mode with a plan that covers this tool's purpose.`
                    : `Pivot to read-only alternatives to gather equivalent information, then present your plan directly to the caller.`),
              );
              this.setStatusInternal(reqInfo.callId, 'error', {
                ...createErrorResponse(
                  reqInfo,
                  planModeError,
                  ToolErrorType.EXECUTION_DENIED,
                  'not_started',
                ),
                resultDisplay: 'Plan mode blocked a non-read-only tool call.',
              });
              setToolSpanApproval(toolSpan, 'denied', 'policy');
              setToolSpanFailure(
                toolSpan,
                TOOL_FAILURE_KIND_PLAN_MODE_BLOCKED,
                TOOL_SPAN_STATUS_PLAN_MODE_BLOCKED,
              );
              this.finalizeToolSpan(reqInfo.callId);
              continue;
            }

            // AUTO_EDIT mode: auto-approve edit-like and info tools — except
            // a call matching a user `permissions.ask` rule (`pmForcedAsk`),
            // which always asks. Keyed on the rule, not on `ask` in general,
            // so tools whose own default is `ask` (edits) stay auto-approved.
            // In a one-shot run, a Shell edit preview still needs approval.
            const isHeadless =
              resolveInteractionMode(this.config) === 'headless';
            if (
              !requiresUserInteraction &&
              !needsRuleOrHook &&
              !preToolUseAsk &&
              !pmForcedAsk &&
              !planShellRequiresConfirmation &&
              !(isHeadless && canonicalName === ToolNames.SHELL) &&
              isAutoEditApproved(approvalMode, confirmationDetails, isHeadless)
            ) {
              this.setToolCallOutcome(
                reqInfo.callId,
                ToolConfirmationOutcome.ProceedAlways,
                'auto',
              );
              this.setStatusInternal(reqInfo.callId, 'scheduled');
              continue;
            }

            const isNonInteractive =
              !this.config.isInteractive() &&
              !this.config.getExperimentalZedIntegration();
            // Stream-JSON approval is programmatic. When Auto escalates to
            // a human decision, both the host and the hook must defer.
            const allowsStreamJsonApproval =
              isNonInteractive &&
              this.config.getInputFormat() === InputFormat.STREAM_JSON &&
              !autoModeFallbackRequiresHuman;

            const portableAllow =
              !preToolUseAsk &&
              canUsePortableApproval(
                this.config,
                canonicalName,
                flowResult,
                portableApprovals.get(invocation),
                toolParams,
              );
            const preparedConfirmationDetails = confirmationDetails;

            // Fire PermissionRequest hook before showing the permission dialog.
            // Hooks run before the background-agent auto-deny so they can
            // override the denial with policy-based decisions.
            const messageBus = this.config.getMessageBus() as
              | MessageBus
              | undefined;
            const hooksEnabled = !this.config.getDisableAllHooks();

            const permissionRequestGrant = permissionRequestGrants.get(
              reqInfo.callId,
            );
            // Not in a one-shot AUTO run: the classifier stops judging there after
            // a few blocks, so a hook could approve what it blocked or would have
            // blocked. Nor for what a one-shot Plan run blocks, whatever mode the
            // subagent that calls it has.
            const hookMayDecide =
              !isNonInteractive ||
              allowsStreamJsonApproval ||
              (approvalMode !== ApprovalMode.AUTO &&
                (planShellDecision.classification === 'not-applicable'
                  ? !isPlanModeBlocked(
                      this.config.getSessionApprovalMode() ===
                        ApprovalMode.PLAN,
                      isExitPlanModeTool,
                      isAskUserQuestionTool,
                      planModeDetails,
                      isEnterPlanModeTool,
                    )
                  : planShellDecision.classification !== 'unknown'));
            if (
              hookMayDecide &&
              ((hooksEnabled && messageBus) || permissionRequestGrant)
            ) {
              const permissionMode = String(this.config.getApprovalMode());
              const hookResult: PermissionRequestHookResult =
                permissionRequestGrant
                  ? {
                      hasDecision: true,
                      shouldAllow: true,
                      updatedPermissions: permissionRequestGrant,
                    }
                  : await runInToolCallContext(
                      reqInfo.prompt_id,
                      reqInfo.callId,
                      () =>
                        this.withToolApiTiming(reqInfo, () =>
                          runInRequestGoalContext(reqInfo, () =>
                            firePermissionRequestHook(
                              messageBus,
                              canonicalName,
                              (reqInfo.args as Record<string, unknown>) || {},
                              permissionMode,
                              undefined,
                              signal,
                              this.hookOwners.get(reqInfo.callId),
                            ),
                          ),
                        ),
                    );
              if (
                this.cancelPreExecutionIfAborted(
                  reqInfo.callId,
                  signal,
                  toolSpan,
                )
              ) {
                continue;
              }

              if (portableAllow && !hookResult.hasDecision) {
                hookResult.hasDecision = true;
                hookResult.shouldAllow = true;
              }
              // A deny always applies. An allow never replaces a confirmation
              // the user must give (an interactive tool, a PreToolUse 'ask', or
              // an escalation from the deterministic destructive guard); under
              // an 'ask' it only has a replacement checked, which the user then
              // confirms.
              const allowApplies =
                hookResult.shouldAllow === true &&
                !requiresUserInteraction &&
                !autoModeFallbackRequiresHuman &&
                (!preToolUseAsk ||
                  (hookResult.updatedInput !== undefined &&
                    planShellDecision.classification === 'not-applicable'));
              if (
                hookResult.hasDecision &&
                (!hookResult.shouldAllow || allowApplies)
              ) {
                if (hookResult.shouldAllow) {
                  if (planShellDecision.classification !== 'not-applicable') {
                    const approval = await runInRequestGoalContext(
                      reqInfo,
                      () =>
                        validatePlanModeShellApproval({
                          config: this.config,
                          decision: planShellDecision,
                          requestArgs: reqInfo.args,
                          invocationParams: invocation.params as Record<
                            string,
                            unknown
                          >,
                          signal,
                          outcome: ToolConfirmationOutcome.ProceedOnce,
                          payload: hookResult.updatedInput
                            ? { updatedInput: hookResult.updatedInput }
                            : undefined,
                        }),
                    );
                    if (
                      this.cancelPreExecutionIfAborted(
                        reqInfo.callId,
                        signal,
                        toolSpan,
                      )
                    ) {
                      continue;
                    }
                    if (approval.outcome === ToolConfirmationOutcome.Cancel) {
                      await runInRequestGoalContext(reqInfo, () =>
                        preparedConfirmationDetails.onConfirm(
                          approval.outcome,
                          approval.payload,
                        ),
                      );
                      if (
                        this.cancelPreExecutionIfAborted(
                          reqInfo.callId,
                          signal,
                          toolSpan,
                        )
                      ) {
                        continue;
                      }
                      rejectPlanCall(
                        approval.payload?.cancelMessage ??
                          planShellDecision.noApprovalMessage,
                      );
                      continue;
                    }
                    await runInRequestGoalContext(reqInfo, () =>
                      preparedConfirmationDetails.onConfirm(
                        approval.outcome,
                        approval.payload,
                      ),
                    );
                    if (
                      this.cancelPreExecutionIfAborted(
                        reqInfo.callId,
                        signal,
                        toolSpan,
                      )
                    ) {
                      continue;
                    }
                    this.recordAutoModeFallbackResolution(
                      reqInfo.callId,
                      approval.outcome,
                    );
                    this.setToolCallOutcome(
                      reqInfo.callId,
                      approval.outcome,
                      'hook',
                    );
                    if (hookResult.updatedPermissions?.length) {
                      this.approvedHookPermissionUpdates.set(
                        reqInfo.callId,
                        hookResult.updatedPermissions,
                      );
                    }
                    this.setStatusInternal(reqInfo.callId, 'scheduled');
                    continue;
                  }
                  // A replacement input is checked from the start of the
                  // permission flow; the original confirmation is dropped.
                  if (hookResult.updatedInput) {
                    const rebuilt = this.rebuildWithReplacementInput(
                      reqInfo,
                      toolCall.tool,
                      hookResult.updatedInput,
                    );
                    if (rebuilt) {
                      permissionRequestGrants.set(
                        reqInfo.callId,
                        hookResult.updatedPermissions ?? [],
                      );
                      newToolCalls.push(rebuilt);
                    }
                    continue;
                  }
                  if (
                    invocation.requiresUserInteraction?.() === true ||
                    isStalePlanRead(this.config, flowResult) ||
                    (invocation.requiresAutoReviewOnAllow?.() === true &&
                      getToolApprovalMode(
                        this.config,
                        canonicalName,
                        flowResult,
                      ) !== approvalMode &&
                      !(
                        approvalMode === ApprovalMode.AUTO &&
                        this.config.getApprovalMode() === ApprovalMode.YOLO
                      ))
                  ) {
                    this.setStatusInternal(
                      reqInfo.callId,
                      'error',
                      createErrorResponse(
                        reqInfo,
                        new Error(
                          invocation.requiresUserInteraction?.()
                            ? 'This tool call requires one-time human approval under the current permission rules. Please retry.'
                            : 'Approval mode changed before confirmation. Please retry.',
                        ),
                        ToolErrorType.EXECUTION_DENIED,
                        'not_started',
                      ),
                    );
                    setToolSpanApproval(toolSpan, 'denied', 'policy');
                    setToolSpanFailure(
                      toolSpan,
                      TOOL_FAILURE_KIND_PERMISSION_DENIED,
                      TOOL_SPAN_STATUS_PERMISSION_DENIED,
                    );
                    this.finalizeToolSpan(reqInfo.callId);
                    continue;
                  }
                  await runInRequestGoalContext(reqInfo, async () => {
                    if (preparedConfirmationDetails.onAutoConfirm) {
                      await preparedConfirmationDetails.onAutoConfirm(
                        this.config.getApprovalMode(),
                      );
                    } else {
                      await preparedConfirmationDetails.onConfirm(
                        ToolConfirmationOutcome.ProceedOnce,
                      );
                    }
                  });
                  if (
                    this.cancelPreExecutionIfAborted(
                      reqInfo.callId,
                      signal,
                      toolSpan,
                    )
                  ) {
                    continue;
                  }
                  this.recordAutoModeFallbackResolution(
                    reqInfo.callId,
                    ToolConfirmationOutcome.ProceedOnce,
                  );
                  this.setToolCallOutcome(
                    reqInfo.callId,
                    ToolConfirmationOutcome.ProceedOnce,
                    'hook',
                  );
                  if (hookResult.updatedPermissions?.length) {
                    this.approvedHookPermissionUpdates.set(
                      reqInfo.callId,
                      hookResult.updatedPermissions,
                    );
                  }
                  this.setStatusInternal(reqInfo.callId, 'scheduled');
                } else {
                  // Hook denied permission - cancel with optional message
                  const cancelPayload = hookResult.denyMessage
                    ? { cancelMessage: hookResult.denyMessage }
                    : undefined;
                  await runInRequestGoalContext(reqInfo, () =>
                    preparedConfirmationDetails.onConfirm(
                      ToolConfirmationOutcome.Cancel,
                      cancelPayload,
                    ),
                  );
                  if (
                    this.cancelPreExecutionIfAborted(
                      reqInfo.callId,
                      signal,
                      toolSpan,
                    )
                  ) {
                    continue;
                  }
                  this.recordAutoModeFallbackResolution(
                    reqInfo.callId,
                    ToolConfirmationOutcome.Cancel,
                  );
                  this.setToolCallOutcome(
                    reqInfo.callId,
                    ToolConfirmationOutcome.Cancel,
                  );
                  this.setStatusInternal(
                    reqInfo.callId,
                    'error',
                    createErrorResponse(
                      reqInfo,
                      new Error(
                        hookResult.denyMessage ||
                          `Permission denied by hook for "${reqInfo.name}"`,
                      ),
                      ToolErrorType.EXECUTION_DENIED,
                      'not_started',
                    ),
                  );
                  setToolSpanApproval(toolSpan, 'denied', 'hook');
                  setToolSpanFailure(
                    toolSpan,
                    TOOL_FAILURE_KIND_PERMISSION_HOOK_DENIED,
                    TOOL_SPAN_STATUS_PERMISSION_HOOK_DENIED,
                  );
                  this.finalizeToolSpan(reqInfo.callId);
                }
                continue;
              }
            }

            // A direct stream-JSON run can use a hook above. A host can
            // answer requests here only after sending initialize.
            if (
              isNonInteractive &&
              (!allowsStreamJsonApproval || !this.config.getSdkMode())
            ) {
              const errorMessage =
                planShellDecision.classification === 'unknown'
                  ? planShellDecision.noApprovalMessage
                  : modAsk
                    ? `Qwen Code could not ask the user to confirm "${reqInfo.name}" in non-interactive mode, so it was not run. ${modAsk}`
                    : `Tool "${reqInfo.name}" was not run: it needs the user's confirmation, which this non-interactive run cannot ask for, so calling it again will be declined the same way. Tell the user what you could not do.`;
              if (planShellDecision.classification === 'unknown') {
                rejectPlanCall(errorMessage);
                continue;
              }
              this.setStatusInternal(reqInfo.callId, 'error', {
                ...createErrorResponse(
                  reqInfo,
                  new Error(errorMessage),
                  ToolErrorType.EXECUTION_DENIED,
                  'not_started',
                ),
                // No approval mode answers for a hook or Mod that asked a person.
                ...(!preToolUseAsk && { approvalRequired: true as const }),
              });
              setToolSpanApproval(toolSpan, 'denied', 'policy');
              setToolSpanFailure(
                toolSpan,
                TOOL_FAILURE_KIND_NON_INTERACTIVE_DENIED,
                TOOL_SPAN_STATUS_NON_INTERACTIVE_DENIED,
              );
              this.finalizeToolSpan(reqInfo.callId);
              continue;
            }

            // Background agents can't show interactive prompts.
            // Auto-deny after hooks have had a chance to decide.
            if (this.config.getShouldAvoidPermissionPrompts?.()) {
              const errorMessage =
                planShellDecision.classification === 'unknown'
                  ? planShellDecision.noApprovalMessage
                  : `Tool "${reqInfo.name}" requires permission, but background agents cannot prompt for confirmation. The tool call was denied.`;
              if (planShellDecision.classification === 'unknown') {
                rejectPlanCall(errorMessage);
                continue;
              }
              this.setStatusInternal(
                reqInfo.callId,
                'error',
                createErrorResponse(
                  reqInfo,
                  new Error(errorMessage),
                  ToolErrorType.EXECUTION_DENIED,
                  'not_started',
                ),
              );
              setToolSpanApproval(toolSpan, 'denied', 'policy');
              setToolSpanFailure(
                toolSpan,
                TOOL_FAILURE_KIND_BACKGROUND_AGENT_DENIED,
                TOOL_SPAN_STATUS_BACKGROUND_AGENT_DENIED,
              );
              this.finalizeToolSpan(reqInfo.callId);
              continue;
            }

            if (this.schedulerOptions.readOnlyRefusalMessage !== undefined) {
              const refusalMessage =
                this.schedulerOptions.readOnlyRefusalMessage.replaceAll(
                  '__name__',
                  reqInfo.name,
                );
              this.setStatusInternal(
                reqInfo.callId,
                'error',
                createErrorResponse(
                  reqInfo,
                  new Error(refusalMessage),
                  ToolErrorType.EXECUTION_DENIED,
                  'not_started',
                ),
              );
              setToolSpanApproval(toolSpan, 'denied', 'policy');
              setToolSpanFailure(
                toolSpan,
                TOOL_FAILURE_KIND_PERMISSION_DENIED,
                TOOL_SPAN_STATUS_PERMISSION_DENIED,
              );
              this.finalizeToolSpan(reqInfo.callId);
              continue;
            }

            // Re-check signal.aborted between the for-loop entry guard and
            // here: `evaluatePermissionFlow`, `getConfirmationDetails`, and
            // `firePermissionRequestHook` are all `await` points that can
            // resolve normally even after the signal aborted. Without this
            // re-check we'd open `awaiting_approval` + a blocked span on
            // an already-aborted signal — drainSpansForBatch (deferred via
            // setTimeout(0)) may have already fired by then, so the new
            // entries would never be drained (#4321 review-3 wenshao
            // Critical).
            if (
              this.cancelPreExecutionIfAborted(reqInfo.callId, signal, toolSpan)
            ) {
              continue;
            }

            if (planShellDecision.classification !== 'not-applicable') {
              const finalPreDisplayPlanShellError =
                await runInRequestGoalContext(reqInfo, () =>
                  validatePlanModeShellContext({
                    config: this.config,
                    decision: planShellDecision,
                    requestArgs: reqInfo.args,
                    invocationParams: invocation.params as Record<
                      string,
                      unknown
                    >,
                    signal,
                  }),
                );
              if (
                this.cancelPreExecutionIfAborted(
                  reqInfo.callId,
                  signal,
                  toolSpan,
                )
              ) {
                continue;
              }
              if (finalPreDisplayPlanShellError) {
                rejectPlanCall(finalPreDisplayPlanShellError);
                continue;
              }
            }

            const originalOnConfirm = confirmationDetails.onConfirm;
            const invocationContext = getInvocationContext();
            const channelWorkflowOrigin = getChannelWorkflowOrigin();
            const backgroundWorkflowBlocked = isBackgroundWorkflowBlocked();
            let planShellResponseClaimed = false;
            const wrappedConfirmationDetails: ToolCallConfirmationDetails = {
              ...confirmationDetails,
              // When PM has an explicit 'ask' rule, 'always allow' would be
              // ineffective because ask takes priority over allow.
              // Hide the option so users aren't misled.
              ...(pmForcedAsk ||
              (requiresUserInteraction &&
                !confirmationDetails.canTrustSkillHooks) ||
              preToolUseAsk
                ? { hideAlwaysAllow: true }
                : {}),
              onConfirm: async (
                outcome: ToolConfirmationOutcome,
                payload?: ToolConfirmationPayload,
              ) =>
                runWithInvocationContext(
                  invocationContext,
                  async () => {
                    await runInRequestGoalContext(reqInfo, async () => {
                      const currentCall = this.toolCalls.find(
                        (call) =>
                          call.request.callId === reqInfo.callId &&
                          call.status === 'awaiting_approval' &&
                          call.confirmationDetails.onConfirm ===
                            wrappedConfirmationDetails.onConfirm,
                      ) as WaitingToolCall | undefined;
                      if (!currentCall) return;
                      if (
                        planShellDecision.classification !== 'not-applicable'
                      ) {
                        if (planShellResponseClaimed) return;
                        planShellResponseClaimed = true;
                        const approval = await validatePlanModeShellApproval({
                          config: this.config,
                          decision: planShellDecision,
                          requestArgs: currentCall.request.args,
                          invocationParams: currentCall.invocation
                            .params as Record<string, unknown>,
                          signal,
                          outcome,
                          payload,
                        });
                        if (!this.toolCalls.includes(currentCall)) return;
                        await this.handleConfirmationResponse(
                          reqInfo.callId,
                          originalOnConfirm,
                          approval.outcome,
                          signal,
                          approval.payload,
                        );
                        return;
                      }
                      await this.handleConfirmationResponse(
                        reqInfo.callId,
                        originalOnConfirm,
                        outcome,
                        signal,
                        payload,
                      );
                    });
                  },
                  channelWorkflowOrigin,
                  backgroundWorkflowBlocked,
                ),
            };
            this.setStatusInternal(
              reqInfo.callId,
              'awaiting_approval',
              wrappedConfirmationDetails,
            );
            void this.openIdeDiffIfEnabled(
              wrappedConfirmationDetails,
              reqInfo.callId,
              signal,
            );

            // Open blocked_on_user span as a child of the tool span — covers
            // the entire awaiting_approval phase, including any
            // ModifyWithEditor side trip (#3731 Phase 2). Finalized in
            // handleConfirmationResponse / autoApproveCompatiblePendingTools
            // / the global-abort catch block above.
            const blockedSpan = startToolBlockedOnUserSpan(toolSpan, {
              tool_name: canonicalName,
              call_id: reqInfo.callId,
              prompt_id: reqInfo.prompt_id,
            });
            this.blockedSpans.set(reqInfo.callId, blockedSpan);

            // Fire permission_prompt notification hook
            if (hooksEnabled && messageBus) {
              void this.withToolApiTiming(
                reqInfo,
                () =>
                  withHookTerminalSequenceCondition(
                    this.schedulerOptions
                      .shouldEmitPermissionPromptTerminalSequence,
                    () =>
                      fireNotificationHook(
                        messageBus,
                        `Qwen Code needs your permission to use ${reqInfo.name}`,
                        NotificationType.PermissionPrompt,
                        'Permission needed',
                        undefined,
                        this.hookOwners.get(reqInfo.callId),
                      ),
                  ),
                undefined,
                new PermissionNotificationTiming(),
              ).catch((error) => {
                debugLogger.warn(
                  `Permission prompt notification hook failed: ${error instanceof Error ? error.message : String(error)}`,
                );
              });
            }
          }
        } catch (error) {
          if (signal.aborted) {
            this.setStatusInternal(
              reqInfo.callId,
              'cancelled',
              'Tool call cancelled by user.',
              'not_started',
            );
            // If this tool was waiting on the user, end the blocked span
            // as aborted before the tool span itself.
            this.finalizeBlockedSpan(reqInfo.callId, 'aborted', 'system');
            setToolSpanApproval(toolSpan, 'aborted', 'system');
            setToolSpanCancelled(toolSpan);
            this.finalizeToolSpan(reqInfo.callId);
            continue;
          }

          // Errors thrown from getConfirmationDetails() may carry a
          // structured ToolErrorType via an `errorType` instance
          // field (see StructuredToolError in
          // tools/priorReadEnforcement.ts). When present, surface
          // that code instead of collapsing every confirmation-time
          // failure into UNHANDLED_EXCEPTION.
          const explicitErrorType = thrownToolErrorType(error);
          this.setStatusInternal(
            reqInfo.callId,
            'error',
            createErrorResponse(
              reqInfo,
              error instanceof Error ? error : new Error(String(error)),
              explicitErrorType ?? ToolErrorType.UNHANDLED_EXCEPTION,
              'not_started',
            ),
          );
          // Non-aborted catch is a system error (e.g. getConfirmationDetails
          // threw) unless the tool threw a structured denial. 'error' keeps it
          // distinct from user 'cancel' counts in dashboards.
          this.finalizeBlockedSpan(reqInfo.callId, 'error', 'system');
          applyApprovalErrorToolSpanStatus(toolSpan, error);
          this.finalizeToolSpan(reqInfo.callId);
        }
      }
      batchState.preparing = false;
      await this.attemptExecutionOfScheduledCalls(signal);
      void this.checkAndNotifyCompletion().catch((error: unknown) => {
        debugLogger.warn(
          `_schedule completion notification failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
    } finally {
      // Listener removal otherwise happens inside `finalizeToolSpan` →
      // `releaseBatchListenerIfDrained` for every callId. Releasing here as
      // well covers a batch whose calls never opened a span, and a throw
      // during preparation, which must not leave the listener pinned.
      if (preparedBatch) {
        preparedBatch.preparing = false;
        this.releaseIdleBatchListener(preparedBatch);
      }
      this.isScheduling = false;
      this.drainRequestQueueIfIdle();
    }
  }

  async handleConfirmationResponse(
    callId: string,
    originalOnConfirm: (
      outcome: ToolConfirmationOutcome,
      payload?: ToolConfirmationPayload,
    ) => Promise<void>,
    outcome: ToolConfirmationOutcome,
    signal: AbortSignal,
    payload?: ToolConfirmationPayload,
  ): Promise<void> {
    const owner = this.hookOwners.get(callId);
    if (getHookExecutionOwner() !== owner) {
      return runWithHookExecutionOwner(owner, () =>
        this.handleConfirmationResponse(
          callId,
          originalOnConfirm,
          outcome,
          signal,
          payload,
        ),
      );
    }
    const runtimeView = this.runtimeContentGeneratorViews.get(callId);
    if (runtimeView && getRuntimeContentGenerator() !== runtimeView) {
      return runWithRuntimeContentGenerator(runtimeView, () =>
        this.handleConfirmationResponse(
          callId,
          originalOnConfirm,
          outcome,
          signal,
          payload,
        ),
      );
    }
    const toolCall = this.toolCalls.find(
      (c) => c.request.callId === callId && c.status === 'awaiting_approval',
    );

    // Guard: if the tool is no longer awaiting approval (already handled by
    // another confirmation path, e.g. IDE vs CLI race), skip to avoid double
    // processing and potential re-execution.
    if (!toolCall) {
      if (
        this.nestedToolScheduler?.toolCalls.some(
          (call) => call.request.callId === callId,
        )
      ) {
        return this.nestedToolScheduler.handleConfirmationResponse(
          callId,
          originalOnConfirm,
          outcome,
          signal,
          payload,
        );
      }
      return;
    }

    if (goalTurnContext.getStore() !== toolCall.request.goalContext) {
      return runInRequestGoalContext(toolCall.request, () =>
        this.handleConfirmationResponse(
          callId,
          originalOnConfirm,
          outcome,
          signal,
          payload,
        ),
      );
    }

    const { confirmationDetails } = toolCall as WaitingToolCall;
    const claimsAskUserQuestionResponse =
      toolCall.tool instanceof AskUserQuestionTool &&
      confirmationDetails.type === 'ask_user_question';
    if (
      this.approvalClaims.has(confirmationDetails) ||
      (claimsAskUserQuestionResponse &&
        this.askUserQuestionResponseClaims.has(callId))
    ) {
      return;
    }
    if (claimsAskUserQuestionResponse) {
      this.askUserQuestionResponseClaims.add(callId);
    }
    const hasHostInput = payload?.updatedInput !== undefined;
    // The IDE and the host can both answer the same stream-JSON confirmation.
    const claimsApproval =
      isApproveOutcome(outcome) &&
      (hasHostInput ||
        this.config.getInputFormat?.() === InputFormat.STREAM_JSON);
    if (claimsApproval) this.approvalClaims.add(confirmationDetails);

    const batch = this.activeRequest;
    try {
      await this._handleConfirmationResponseInner(
        callId,
        toolCall,
        originalOnConfirm,
        outcome,
        signal,
        payload,
      );
    } catch (error) {
      // Defensive: a throw from the confirmation flow (originalOnConfirm,
      // persistPermissionOutcome, autoApproveCompatiblePendingTools,
      // modifyWithEditor, _applyInlineModify, status transitions) would
      // otherwise leave A's blocked + tool spans open until the 30-min
      // TTL fires. Finalize both so the trace shows a deterministic
      // close. finalizeXSpan are idempotent — if the success/cancel
      // path already closed them, these are no-ops.
      //
      // attemptExecutionOfScheduledCalls is NOT covered by this catch
      // (see below). Each sister tool owns and terminalizes failures in
      // executeSingleToolCall, so none can be mis-attributed to A's span.
      if (
        this.activeRequest === batch &&
        (!claimsApproval ||
          this.isCurrentConfirmation(callId, confirmationDetails))
      ) {
        this.failConfirmation(toolCall.request, signal, error);
      }
      throw error;
    } finally {
      if (claimsAskUserQuestionResponse) {
        this.askUserQuestionResponseClaims.delete(callId);
      }
      if (claimsApproval) this.approvalClaims.delete(confirmationDetails);
    }

    // Execution runs outside the confirmation catch so each sister tool's
    // executeSingleToolCall owns its own terminal response and span.
    if (this.activeRequest !== batch) return;
    await this.attemptExecutionOfScheduledCalls(signal);
  }

  private failConfirmation(
    request: ToolCallRequestInfo,
    signal: AbortSignal,
    error: unknown,
  ): void {
    const { callId } = request;
    if (!this.cancelPreExecutionIfAborted(callId, signal)) {
      this.setStatusInternal(
        callId,
        'error',
        createErrorResponse(
          request,
          error instanceof Error ? error : new Error(String(error)),
          thrownToolErrorType(error) ?? ToolErrorType.UNHANDLED_EXCEPTION,
          'not_started',
        ),
      );
      this.finalizeBlockedSpan(callId, 'error', 'system');
      const toolSpan = this.toolSpans.get(callId);
      if (toolSpan) applyApprovalErrorToolSpanStatus(toolSpan, error);
      this.finalizeToolSpan(callId);
    }
    debugLogger.warn(
      `handleConfirmationResponse failed for ${callId}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  private async _handleConfirmationResponseInner(
    callId: string,
    toolCall: ToolCall,
    originalOnConfirm: (
      outcome: ToolConfirmationOutcome,
      payload?: ToolConfirmationPayload,
    ) => Promise<void>,
    outcome: ToolConfirmationOutcome,
    signal: AbortSignal,
    payload?: ToolConfirmationPayload,
  ): Promise<void> {
    const shouldSwitchToDefault =
      outcome === ToolConfirmationOutcome.ProceedOnceAndSwitchToDefault;
    const normalizedOutcome = shouldSwitchToDefault
      ? ToolConfirmationOutcome.ProceedOnce
      : outcome;

    const isCurrentApproval = () =>
      !signal.aborted &&
      this.toolCalls.includes(toolCall) &&
      toolCall.status === 'awaiting_approval';
    const isCurrentCancellation = () =>
      outcome === ToolConfirmationOutcome.Cancel &&
      this.toolCalls.includes(toolCall) &&
      toolCall.status === 'awaiting_approval';
    if (!isCurrentApproval() && !isCurrentCancellation()) return;
    if (!signal.aborted) await originalOnConfirm(normalizedOutcome, payload);
    if (!isCurrentApproval() && !isCurrentCancellation()) return;
    if (
      shouldSwitchToDefault &&
      this.config.getApprovalMode() === ApprovalMode.AUTO
    ) {
      this.config.setApprovalMode(ApprovalMode.DEFAULT);
    }
    outcome = normalizedOutcome;

    if (
      outcome === ToolConfirmationOutcome.ProceedAlways ||
      outcome === ToolConfirmationOutcome.ProceedAlwaysProject ||
      outcome === ToolConfirmationOutcome.ProceedAlwaysUser
    ) {
      // Persist permission rules for Project/User scope outcomes
      await persistPermissionOutcome(
        outcome,
        (toolCall as WaitingToolCall).confirmationDetails,
        this.config.getOnPersistPermissionRule?.(),
        this.config.getPermissionManager?.(),
        payload,
        isCurrentApproval,
      );
      if (!isCurrentApproval()) return;
      await this.autoApproveCompatiblePendingTools(
        signal,
        callId,
        isCurrentApproval,
      );
      if (!isCurrentApproval()) return;
    }

    this.setToolCallOutcome(callId, outcome);

    this.recordAutoModeFallbackResolution(callId, outcome);

    if (outcome === ToolConfirmationOutcome.Cancel || signal.aborted) {
      // Use custom cancel message from payload if provided, otherwise use default
      const cancelMessage =
        payload?.cancelMessage || 'User did not allow tool call';
      this.setStatusInternal(callId, 'cancelled', cancelMessage, 'not_started');
      // Tool span is cancelled too — finalize it via setToolSpanCancelled
      // before pulling it out of the map so the status survives end().
      const toolSpan = this.toolSpans.get(callId);
      if (toolSpan) {
        setToolSpanCancelled(toolSpan);
      }
      const { decision, source } = mapCancelToBlockedDecision(
        outcome,
        payload?.cancelReason,
        this.getBlockedSource(),
      );
      this.finalizeBlockedSpan(callId, decision, source);
      this.finalizeToolSpan(callId);
    } else if (outcome === ToolConfirmationOutcome.ModifyWithEditor) {
      const waitingToolCall = toolCall as WaitingToolCall;
      if (
        waitingToolCall.confirmationDetails.type === 'edit' &&
        isModifiableDeclarativeTool(waitingToolCall.tool)
      ) {
        const modifyContext = waitingToolCall.tool.getModifyContext(
          signal,
          callId,
        );
        const editorType = this.getPreferredEditor();
        if (!editorType) {
          // No editor configured: ModifyWithEditor cannot proceed. Log so
          // the silent failure is at least visible in debug telemetry.
          // Do NOT finalize spans here — the tool stays in awaiting_approval
          // and the user can still recover with Cancel or Proceed; their
          // eventual decision closes the spans correctly. Closing them
          // here would make the user's eventual finalize a no-op (Map
          // already cleared) and lose the actual decision/source — same
          // pattern as the autoApprove catch (#4321 review codex P3).
          // The 30-min TTL is the safety net if the user walks away.
          debugLogger.warn(
            `ModifyWithEditor requested for ${callId} but no editor available — tool stays in awaiting_approval; user can recover via Cancel/Proceed`,
          );
          // Tag the tool span so operators can detect this state in
          // production traces without enabling debug logging
          // (#4321 review-2 DeepSeek Critical).
          const toolSpan = this.toolSpans.get(callId);
          if (toolSpan) {
            try {
              toolSpan.setAttributes({
                'qwen-code.tool.modify_with_editor_unavailable': true,
              });
            } catch {
              // OTel errors must not block API behavior.
            }
          }
          return;
        }

        this.setStatusInternal(callId, 'awaiting_approval', {
          ...waitingToolCall.confirmationDetails,
          isModifying: true,
        } as ToolCallConfirmationDetails);

        // Normalize shell-escaped paths so the editor receives actual
        // filesystem paths (request.args still holds escaped values since
        // buildInvocation normalizes a structuredClone).
        const normalizedArgs = {
          ...waitingToolCall.request.args,
        } as typeof waitingToolCall.request.args;
        for (const key of PATH_ARG_KEYS) {
          if (typeof normalizedArgs[key] === 'string') {
            (normalizedArgs as Record<string, unknown>)[key] = unescapePath(
              String(normalizedArgs[key]).trim(),
            );
          }
        }
        const { updatedParams, updatedDiff } = await modifyWithEditor<
          typeof waitingToolCall.request.args
        >(
          normalizedArgs,
          modifyContext as ModifyContext<typeof waitingToolCall.request.args>,
          editorType,
          signal,
          this.onEditorClose,
        );
        if (!this.setArgsInternal(callId, updatedParams)) return;
        this.setStatusInternal(callId, 'awaiting_approval', {
          ...waitingToolCall.confirmationDetails,
          fileDiff: updatedDiff,
          isModifying: false,
        } as ToolCallConfirmationDetails);
      }
    } else {
      const waitingToolCall = toolCall as WaitingToolCall;
      const { confirmationDetails } = waitingToolCall;
      if (
        isApproveOutcome(outcome) &&
        waitingToolCall.tool instanceof AskUserQuestionTool &&
        confirmationDetails.type === 'ask_user_question'
      ) {
        this.config
          .getLlmClient?.()
          ?.recordTrustedUserAnswers(
            callId,
            confirmationDetails.questions,
            payload?.answers,
          );
      }
      if (
        payload?.updatedInput &&
        (!(await this.applyHostInput(
          waitingToolCall,
          payload.updatedInput,
          outcome,
          signal,
        )) ||
          !this.isCurrentConfirmation(callId, confirmationDetails))
      ) {
        return;
      }
      // If the client provided new content, apply it before scheduling.
      if (payload?.newContent && toolCall) {
        if (
          !(await this._applyInlineModify(
            toolCall as WaitingToolCall,
            payload,
            signal,
          ))
        ) {
          return;
        }
      }
      this.setStatusInternal(callId, 'scheduled');
      // Proceed: end the blocked span before execution begins. ProceedOnce
      // and the three ProceedAlways* variants all close the awaiting phase.
      // The tool span itself stays open and is finalized in
      // executeSingleToolCall.
      const decision = mapConfirmationOutcomeToBlockedDecision(outcome);
      this.finalizeBlockedSpan(callId, decision, this.getBlockedSource());
    }
    // attemptExecutionOfScheduledCalls is invoked by the caller
    // (handleConfirmationResponse, outside its catch) so a sister
    // tool's prelude throw can't be mis-attributed to this callId
    // (#4321 review-9 wenshao Critical).
  }

  private isCurrentConfirmation(
    callId: string,
    details: ToolCallConfirmationDetails,
  ): boolean {
    return this.toolCalls.some(
      (call) =>
        call.request.callId === callId &&
        call.status === 'awaiting_approval' &&
        call.confirmationDetails === details,
    );
  }

  private recordAutoModeFallbackResolution(
    callId: string,
    outcome: ToolConfirmationOutcome,
  ): void {
    const wasAutoModeFallback = this.autoModeFallbackCallIds.delete(callId);
    // Only approval of a recovery prompt clears the session's counters.
    // Ordinary ask rules and cancellations leave the cumulative totals intact.
    if (
      wasAutoModeFallback &&
      usesAutoExecutionPolicy(this.config) &&
      isApproveOutcome(outcome)
    ) {
      const before = this.config.getAutoModeDenialState();
      const after = recordFallbackApprove(before);
      if (after === before) {
        debugLogger.warn(
          `Auto mode denial counters already clear after fallback approval: ` +
            formatDenialStateLog(before),
        );
        return;
      }
      debugLogger.warn(
        `Auto mode denial counters reset after fallback approval: ` +
          `${formatDenialStateLog(before)} -> ${formatDenialStateLog(after)}`,
      );
      this.config.setAutoModeDenialState(after);
    }
  }

  /**
   * Opens an IDE diff view for edit-type tools when IDE mode is active.
   * The IDE resolution is handled asynchronously — if the user accepts or
   * rejects from the IDE, it triggers handleConfirmationResponse.
   *
   * Uses confirmationDetails.filePath / newContent (the same data shown in
   * CLI diff) rather than ModifyContext so that the IDE diff is always
   * consistent with the CLI and with resolveDiffFromCli.
   */
  private async openIdeDiffIfEnabled(
    confirmationDetails: ToolCallConfirmationDetails,
    callId: string,
    signal: AbortSignal,
  ) {
    const shellSandbox = this.config.getShellExecutionSandbox?.();
    if (
      confirmationDetails.type !== 'edit' ||
      confirmationDetails.skipIdeDiff ||
      !this.config.getIdeMode() ||
      this.config.getExecutionEnvironment?.() ||
      (shellSandbox &&
        !isShellSandboxWritablePath(shellSandbox, confirmationDetails.filePath))
    ) {
      return;
    }

    let resolution: Awaited<ReturnType<IdeClient['openDiff']>>;
    try {
      const ideClient = await IdeClient.getInstance({
        sandboxed: Boolean(shellSandbox),
      });
      if (
        !ideClient.isDiffingEnabled() ||
        !this.isCurrentConfirmation(callId, confirmationDetails)
      ) {
        return;
      }

      resolution = await ideClient.openDiff(
        confirmationDetails.filePath,
        confirmationDetails.newContent,
      );
    } catch (error) {
      if (!signal.aborted) {
        debugLogger.warn(
          `IDE diff open failed for ${callId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return;
    }

    if (!this.isCurrentConfirmation(callId, confirmationDetails)) return;

    if (resolution.status === 'accepted') {
      // When content is unchanged, skip the inline modify path so that
      // the original tool params (e.g. partial old_string for edit tool)
      // are preserved. Mitigate the multi-edit-on-same-file issue (#2702)
      // for the common accept-without-edit case.
      const userEdited =
        resolution.content != null &&
        resolution.content !== confirmationDetails.newContent;
      await confirmationDetails.onConfirm(
        ToolConfirmationOutcome.ProceedOnce,
        userEdited ? { newContent: resolution.content } : undefined,
      );
    } else {
      await confirmationDetails.onConfirm(ToolConfirmationOutcome.Cancel);
    }
  }

  /**
   * Applies user-provided content changes to a tool call that is awaiting confirmation.
   * This method updates the tool's arguments and refreshes the confirmation prompt with a new diff
   * before the tool is scheduled for execution.
   * @private
   */
  private async _applyInlineModify(
    toolCall: WaitingToolCall,
    payload: ToolConfirmationPayload,
    signal: AbortSignal,
  ): Promise<boolean> {
    const confirmDetails = toolCall.confirmationDetails;
    if (
      confirmDetails.type !== 'edit' ||
      !isModifiableDeclarativeTool(toolCall.tool) ||
      !payload.newContent
    ) {
      return true;
    }

    const currentContent = confirmDetails.originalContent ?? '';
    const modifyContext = toolCall.tool.getModifyContext(
      signal,
      toolCall.request.callId,
    );

    const updatedParams = modifyContext.createUpdatedParams(
      currentContent,
      payload.newContent,
      toolCall.request.args,
    );
    const updatedDiff = Diff.createPatch(
      confirmDetails.filePath,
      currentContent,
      payload.newContent,
      'Current',
      'Proposed',
    );

    if (!this.setArgsInternal(toolCall.request.callId, updatedParams)) {
      return false;
    }
    this.setStatusInternal(toolCall.request.callId, 'awaiting_approval', {
      ...confirmDetails,
      fileDiff: updatedDiff,
    });
    return true;
  }

  private async attemptExecutionOfScheduledCalls(
    signal: AbortSignal,
  ): Promise<void> {
    try {
      await this.executeScheduledCalls(signal);
    } catch (error) {
      if (
        error instanceof ManagedRuntimeOutcomeUnknownError &&
        this.schedulerOptions.onManagedRuntimeOutcomeUnknown
      ) {
        if (this.postToolBatchSpanCallId !== undefined) {
          this.finalizeToolSpan(this.postToolBatchSpanCallId, true);
        }
        this.schedulerOptions.onManagedRuntimeBatchFailed?.(error);
      }
      throw error;
    }
  }

  private async executeScheduledCalls(signal: AbortSignal): Promise<void> {
    // Re-check after each pass for a call that became 'scheduled' meanwhile.
    // Each iteration either drains ≥1 'scheduled' call or returns, so this
    // cannot spin.
    while (true) {
      const allCallsFinalOrScheduled = this.toolCalls.every(
        (call) =>
          call.status === 'scheduled' ||
          call.status === 'cancelled' ||
          call.status === 'success' ||
          call.status === 'error',
      );
      if (!allCallsFinalOrScheduled) {
        // Something is still executing or awaiting approval; its own
        // completion path (or handleConfirmationResponse) re-enters here.
        return;
      }

      const callsToExecute = this.toolCalls.filter(
        (call): call is ScheduledToolCall => call.status === 'scheduled',
      );
      if (callsToExecute.length === 0) {
        return;
      }

      // Partition tool calls into consecutive batches by concurrency safety.
      // Consecutive safe tools are grouped into parallel batches; unsafe
      // tools each form their own sequential batch. Code Mode Bash calls are
      // safe because the model explicitly groups independent calls in code.
      const batches = partitionToolCalls(
        callsToExecute,
        this.replacedInputCallIds,
      );

      for (const batch of batches) {
        this.turnTiming.onSubBatchStart();
        try {
          if (batch.concurrent && batch.calls.length > 1) {
            await this.runConcurrently(batch.calls, signal);
            if (this.hasExecutingOrAwaitingApprovalCall()) {
              return;
            }
          } else {
            for (const call of batch.calls) {
              if (
                this.schedulerOptions.beforeToolLaunch &&
                (await this.launchRefused(call))
              ) {
                continue;
              }
              await this.executeSingleToolCall(call, signal);
              if (this.hasExecutingOrAwaitingApprovalCall()) {
                return;
              }
            }
          }
        } finally {
          this.turnTiming.onSubBatchEnd();
        }
      }
    }
  }

  private async launchRefused(call: ScheduledToolCall): Promise<boolean> {
    const beforeToolLaunch = this.schedulerOptions.beforeToolLaunch;
    if (!beforeToolLaunch || (await beforeToolLaunch(call))) return false;
    const { callId } = call.request;
    discardPreDispatchedToolExecution(callId, this.config, 'launch_refused');
    this.launchRefusedCallIds.add(callId);
    this.setStatusInternal(
      callId,
      'cancelled',
      'Tool call was not started.',
      'not_started',
    );
    this.finalizeBlockedSpan(callId, 'aborted', 'system');
    const toolSpan = this.toolSpans.get(callId);
    if (toolSpan) {
      setToolSpanCancelled(toolSpan);
    }
    this.finalizeToolSpan(callId);
    return true;
  }

  private hasExecutingOrAwaitingApprovalCall(): boolean {
    return this.toolCalls.some(
      (call) =>
        call.status === 'executing' || call.status === 'awaiting_approval',
    );
  }

  /**
   * Execute multiple tool calls concurrently with a concurrency cap.
   */
  private async runConcurrently(
    calls: ScheduledToolCall[],
    signal: AbortSignal,
  ): Promise<void> {
    const maxConcurrency = getToolConcurrencyLimit();
    const executing = new Set<Promise<void>>();
    const admitted: ScheduledToolCall[] = [];
    let failure: { error: unknown } | undefined;
    const launchAdmitted = () => {
      for (const call of admitted.splice(0)) {
        const execution = this.executeSingleToolCall(call, signal)
          .catch((error: unknown) => {
            failure ??= { error };
          })
          .finally(() => {
            executing.delete(execution);
          });
        executing.add(execution);
      }
    };

    for (const call of calls) {
      if (failure) break;
      const refused =
        this.schedulerOptions.beforeToolLaunch &&
        (await this.launchRefused(call));
      if (failure) break;
      if (refused) continue;
      admitted.push(call);
      if (executing.size + admitted.length >= maxConcurrency) {
        launchAdmitted();
        await Promise.race(executing);
      }
    }
    if (!failure) launchAdmitted();
    await Promise.all(executing);
    if (failure) throw failure.error;
  }

  private withToolApiTiming<T>(
    { callId, prompt_id }: ToolCallRequestInfo,
    run: () => Promise<T>,
    executionStartedAt?: number,
    notification?: PermissionNotificationTiming,
  ): Promise<T> {
    let timing = this.toolApiTimings.get(callId);
    if (!timing) {
      timing = { ranges: [] };
      this.toolApiTimings.set(callId, timing);
    }
    timing.executionStartedAt ??= executionStartedAt;
    if (notification) timing.notification = notification;
    return runWithToolApiTiming(
      this.config.getSessionId(),
      timing.ranges,
      { prompt_id, call_id: callId },
      run,
      notification,
    );
  }

  private async executeSingleToolCall(
    toolCall: ToolCall,
    signal: AbortSignal,
  ): Promise<void> {
    if (toolCall.status !== 'scheduled') return;

    if (goalTurnContext.getStore() !== toolCall.request.goalContext) {
      return runInRequestGoalContext(toolCall.request, () =>
        this.executeSingleToolCall(toolCall, signal),
      );
    }

    const scheduledCall = toolCall;
    const { callId, name: toolName } = scheduledCall.request;
    const owner = this.hookOwners.get(callId);
    if (getHookExecutionOwner() !== owner) {
      return runWithHookExecutionOwner(owner, () =>
        this.executeSingleToolCall(toolCall, signal),
      );
    }
    const runtimeView = this.runtimeContentGeneratorViews.get(callId);
    if (runtimeView && getRuntimeContentGenerator() !== runtimeView) {
      return runWithRuntimeContentGenerator(runtimeView, () =>
        this.executeSingleToolCall(toolCall, signal),
      );
    }

    // The tool span is opened in `_schedule` so it covers validating →
    // awaiting_approval → executing in one span. Reuse it here. If it's
    // missing (defensive — shouldn't happen on the happy path), create one
    // so the success path still produces telemetry.
    let toolSpan = this.toolSpans.get(callId);
    if (!toolSpan) {
      // canonicalToolName matches the _schedule path so dashboards
      // grouping by span name don't see two entries for migrated/MCP tools
      // when this defensive fallback fires (#4321 review).
      const canonical = canonicalToolName(toolName);
      toolSpan = startToolSpan(
        canonical,
        buildSchedulerToolSpanAttrs(
          this.config,
          scheduledCall.request,
          canonical,
          scheduledCall.tool,
        ),
        scheduledCall.tool.description,
        scheduledCall.request.prompt_id,
      );
      this.toolSpans.set(callId, toolSpan);
    }
    try {
      const execution = withFixedPolicyHookStop(
        (reason) => {
          if (
            signal.aborted ||
            !this.toolCalls.some(
              (call) =>
                call.request === scheduledCall.request &&
                call.status === 'executing',
            )
          ) {
            return false;
          }
          if (!this.hookStopReasons.has(callId)) {
            this.hookStopReasons.set(callId, reason);
          }
          return true;
        },
        () =>
          runInToolSpanContext(toolSpan, () =>
            this.withToolApiTiming(
              scheduledCall.request,
              () => this._executeToolCallBody(scheduledCall, signal, toolSpan),
              Date.now(),
            ),
          ),
      );
      this.schedulerOptions.trackToolSettlement?.(execution);
      await execution;
    } catch (error) {
      // _executeToolCallBody records the span outcome only AFTER its main
      // try/catch is entered: ERROR or CANCELLED, while success remains
      // UNSET. Throws from the prelude — for example getMessageBus — happen
      // BEFORE the `scheduled → executing` transition, so the span would end
      // UNSET with no failure_kind AND the tool call would stay in
      // `scheduled` forever (checkAndNotifyCompletion never sees a
      // terminal state). Set failure status + error response here so
      // the finalizeToolSpan in `finally` produces meaningful
      // telemetry and the scheduler can complete (#4321 review-7
      // silent-failure-hunter HIGH-2; review-8 wenshao Critical
      // dropped the `status === 'executing'` guard the previous
      // attempt used — `setStatusInternal` already no-ops on
      // terminal states, so the unconditional call covers both
      // `scheduled` and `executing` prelude-throw paths).
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      setToolSpanFailure(
        toolSpan,
        TOOL_FAILURE_KIND_TOOL_EXCEPTION,
        errorMessage,
      );
      if (
        error instanceof ManagedRuntimeOutcomeUnknownError &&
        this.schedulerOptions.onManagedRuntimeOutcomeUnknown
      ) {
        this.finalizeToolSpan(callId, true);
        this.schedulerOptions.onManagedRuntimeOutcomeUnknown(error, callId);
        throw error;
      }
      this.setStatusInternal(
        callId,
        'error',
        createErrorResponse(
          scheduledCall.request,
          error instanceof Error ? error : new Error(errorMessage),
          ToolErrorType.UNHANDLED_EXCEPTION,
          this.toolCalls.find((call) => call.request.callId === callId)
            ?.status === 'executing'
            ? 'error'
            : 'not_started',
        ),
      );
    } finally {
      // _executeToolCallBody records the outcome via setToolSpan*; finalize
      // without metadata to preserve ERROR / UNSET status semantics.
      this.finalizeToolSpan(callId);
      this.memoryMonitor?.scheduleCheck();
    }
  }

  private async requestPreToolUse(
    reqInfo: ToolCallRequestInfo,
    tool: AnyDeclarativeTool,
    batchState: BatchAbortState,
    signal: AbortSignal,
  ): Promise<{ result: PreToolUseHookResult; toolSpan: Span } | undefined> {
    if (signal.aborted) return undefined;
    const messageBus = this.config.getMessageBus() as MessageBus | undefined;
    if (this.config.getDisableAllHooks() || !messageBus) return undefined;
    const { callId } = reqInfo;
    const canonicalName = canonicalToolName(reqInfo.name);
    // Hooks see actual filesystem paths, as tool validation does; the tool
    // is still built from the unmodified arguments and normalizes them once.
    const toolInput = structuredClone(reqInfo.args);
    for (const key of PATH_ARG_KEYS) {
      if (typeof toolInput[key] === 'string') {
        toolInput[key] = unescapePath(String(toolInput[key]).trim());
      }
    }
    const toolUseId = generateToolUseId();
    this.preToolUseIds.set(callId, toolUseId);
    this.preToolUseSessionHookIds.set(
      callId,
      this.sessionPreToolUseHookIds(callId, canonicalName),
    );
    const toolSpan = this.openToolSpan(reqInfo, tool, batchState);
    const result = await runInToolSpanContext(toolSpan, () =>
      runInRequestGoalContext(reqInfo, () =>
        this.withHookSpan(
          { hookEvent: 'PreToolUse', toolName: canonicalName, toolUseId },
          () =>
            this.withToolApiTiming(reqInfo, () =>
              firePreToolUseHook(
                messageBus,
                canonicalName,
                toolInput,
                toolUseId,
                this.config.getApprovalMode(),
                signal,
                callId, // Original API call ID (e.g., call_xxx)
                this.hookOwners.get(callId),
              ),
            ),
          (r) =>
            r.hookError
              ? {
                  success: false,
                  error: r.hookError,
                  // Hook transport failures do NOT block tool execution
                  // (firePreToolUseHook returns shouldProceed:true with a
                  // hookError). Surface that on the span too so operators
                  // see the same allow-on-failure semantics the runtime
                  // applies (#4321 review-2 DeepSeek Suggestion).
                  shouldProceed: true,
                }
              : {
                  success: true,
                  shouldProceed: r.shouldProceed,
                  // Propagate the actual blockType ('denied' / 'ask' / 'stop')
                  // instead of collapsing every block to 'denied'.
                  blockType: r.shouldProceed ? undefined : r.blockType,
                  hasAdditionalContext: !!r.additionalContext,
                },
          { promptId: reqInfo.prompt_id, callId },
        ),
      ),
    );
    return { result, toolSpan };
  }

  /** Apply the verdict before any argument-dependent validation or approval. */
  private applyPreToolUse(
    reqInfo: ToolCallRequestInfo,
    tool: AnyDeclarativeTool,
    { result, toolSpan }: { result: PreToolUseHookResult; toolSpan: Span },
  ): ToolCall | undefined {
    const { callId } = reqInfo;
    if (result.additionalContext) {
      this.preToolUseContexts.set(callId, result.additionalContext);
    }
    const fixedPolicy = reqInfo.executionOrigin?.kind === 'fixed_policy';
    let blockReason: string | undefined;
    if (
      !result.shouldProceed &&
      (result.blockType !== 'ask' ||
        fixedPolicy ||
        !canPromptForToolApproval(this.config))
    ) {
      // An 'ask' needs a confirmation surface. A non-interactive or
      // background caller cannot prompt, and a fixed_policy invocation is
      // awaited headlessly behind the scheduler (its confirmation belongs to
      // the outer tool call), so there an 'ask' fails closed as a deny.
      blockReason = result.blockReason || 'Tool execution blocked by hook';
      if (result.blockType === 'stop') {
        this.hookStopReasons.set(callId, blockReason);
      }
    } else if (fixedPolicy && result.updatedInput) {
      blockReason =
        'PreToolUse updatedInput is not supported for policy-owned tool calls, which skip the permission flow; the tool was not run.';
    }
    if (blockReason) {
      setToolSpanApproval(toolSpan, 'denied', 'hook');
      setToolSpanFailure(
        toolSpan,
        TOOL_FAILURE_KIND_PRE_HOOK_BLOCKED,
        TOOL_SPAN_STATUS_PRE_HOOK_BLOCKED,
      );
      this.finalizeToolSpan(callId);
      return {
        status: 'error',
        request: reqInfo,
        tool,
        response: createErrorResponse(
          reqInfo,
          new Error(blockReason),
          ToolErrorType.EXECUTION_DENIED,
          'not_started',
        ),
        durationMs: 0,
      };
    }
    if (!result.shouldProceed) {
      this.preToolUseAsks.set(
        callId,
        result.blockReason ||
          `A PreToolUse hook requested confirmation before running ${reqInfo.name}.`,
      );
    }
    if (result.updatedInput) {
      reqInfo.args = result.updatedInput;
      this.replacedInputCallIds.add(callId);
    }
    return undefined;
  }

  /**
   * Rebuild a call from the input that a PermissionRequest hook or the host
   * put in its place. The caller then checks its permission again. Returns
   * undefined when the input is rejected; the call is then terminal.
   */
  private rebuildWithReplacementInput(
    reqInfo: ToolCallRequestInfo,
    tool: AnyDeclarativeTool,
    args: Record<string, unknown>,
  ): ToolCall | undefined {
    const { callId } = reqInfo;
    const policyGate = evaluateMediaPolicyToolCall({
      config: this.config,
      tool,
      args,
      executionOrigin: reqInfo.executionOrigin,
    });
    if (policyGate.outcome === 'reject') {
      this.setStatusInternal(
        callId,
        'error',
        createErrorResponse(
          reqInfo,
          new Error(policyGate.message),
          policyGate.reason === 'invalid_params'
            ? ToolErrorType.INVALID_TOOL_PARAMS
            : ToolErrorType.EXECUTION_DENIED,
          'not_started',
        ),
      );
      this.finalizeBlockedSpan(callId, 'error', 'system');
      const toolSpan = this.toolSpans.get(callId);
      if (toolSpan) {
        setToolSpanFailure(
          toolSpan,
          TOOL_FAILURE_KIND_TOOL_EXCEPTION,
          policyGate.message,
        );
      }
      this.finalizeToolSpan(callId);
      return undefined;
    }
    if (!this.setArgsInternal(callId, policyGate.args)) return undefined;
    this.replacedInputCallIds.add(callId);
    return this.toolCalls.find((call) => call.request.callId === callId);
  }

  /**
   * Give a waiting call the input that the host approved in place of the
   * original. It is checked like any input, but the host's answer already
   * confirms it. Returns false when the call ended instead.
   */
  private async applyHostInput(
    { request, tool, confirmationDetails }: WaitingToolCall,
    input: Record<string, unknown>,
    outcome: ToolConfirmationOutcome,
    signal: AbortSignal,
  ): Promise<boolean> {
    const { callId } = request;
    try {
      const call = this.rebuildWithReplacementInput(request, tool, input);
      if (call?.status !== 'awaiting_approval') return false;
      const approval = await checkHostInputApproval({
        config: this.config,
        toolName: call.request.name,
        invocation: call.invocation,
        signal,
        hasExplicitAsk: this.preToolUseAsks.has(callId),
        checkPermission: () => this.checkPermission(call, signal),
        evaluateAuto: (flow) => this.evaluateCallInAutoMode(call, flow, signal),
        recordDirectPolicy: (result, explicitAllow) => {
          this.autoReviews.start(call.request).policy(result, explicitAllow);
        },
      });
      if (!this.isCurrentConfirmation(callId, confirmationDetails)) {
        return false;
      }
      if (approval.kind === 'aborted') {
        this.cancelPreExecutionIfAborted(callId, signal);
        return false;
      }
      if (approval.kind === 'denied') {
        this.denyByPermission(call.request, approval.message);
        return false;
      }
      if (approval.details) await approval.details.onConfirm(outcome);
      return true;
    } catch (error) {
      if (this.isCurrentConfirmation(callId, confirmationDetails)) {
        this.failConfirmation(request, signal, error);
      }
      return false;
    }
  }

  private denyByPermission(request: ToolCallRequestInfo, message?: string) {
    const { callId, name } = request;
    this.setStatusInternal(
      callId,
      'error',
      createErrorResponse(
        request,
        new Error(message ?? `Tool "${name}" is denied.`),
        ToolErrorType.EXECUTION_DENIED,
        'not_started',
      ),
    );
    this.finalizeBlockedSpan(callId, 'error', 'system');
    const toolSpan = this.toolSpans.get(callId);
    if (toolSpan) {
      setToolSpanApproval(toolSpan, 'denied', 'policy');
      setToolSpanFailure(
        toolSpan,
        TOOL_FAILURE_KIND_PERMISSION_DENIED,
        TOOL_SPAN_STATUS_PERMISSION_DENIED,
      );
    }
    this.finalizeToolSpan(callId);
  }

  private checkPermission(
    { request, tool, invocation }: ValidatingToolCall | WaitingToolCall,
    signal: AbortSignal,
  ): Promise<ToolCallPermission> {
    return runInRequestGoalContext(request, () =>
      checkToolCallPermission({
        config: this.config,
        callId: request.callId,
        name: request.name,
        tool,
        invocation,
        modToolCheck: this.schedulerOptions.modToolCheck,
        canPrompt: () => canPromptForToolApproval(this.config),
        signal,
      }),
    );
  }

  private readonly autoReviews = createSchedulerAutoApprovalReviews(
    () => this.notifyToolCallsUpdate(),
    () => this.activeSessionId ?? this.config.getSessionId?.(),
  );

  private evaluateCallInAutoMode(
    { request, invocation }: ValidatingToolCall | WaitingToolCall,
    flow: PermissionFlowResult,
    signal: AbortSignal,
  ) {
    return this.withToolApiTiming(request, () =>
      runInRequestGoalContext(request, () =>
        this.turnTiming.wrapAutoReview(request.callId, () =>
          evaluateToolCallInAutoMode(
            this.config,
            invocation,
            flow,
            signal,
            this.schedulerOptions.hasSessionAccess?.bind(undefined, request),
            this.autoReviews.start(request),
          ),
        ),
      ),
    );
  }

  /** Ids of the session PreToolUse hooks that match the call now. */
  private sessionPreToolUseHookIds(
    callId: string,
    toolName: string,
  ): Set<string> {
    const sessionId =
      this.hookOwners.get(callId)?.sessionId ?? this.config.getSessionId();
    return new Set(
      this.config
        .getHookSystem?.()
        ?.getSessionHooksManager?.()
        .getMatchingHooks(sessionId, HookEventName.PreToolUse, toolName)
        .map((entry) => entry.hookId) ?? [],
    );
  }

  private safelyAddToolArgumentsAttributes(
    span: Span,
    argumentsValue: unknown,
  ): void {
    try {
      addToolArgumentsAttributes(this.config, span, argumentsValue);
    } catch (error) {
      debugLogger.warn('Failed to add tool arguments span attribute:', error);
    }
  }

  private safelyAddToolCallResultAttributes(span: Span, result: unknown): void {
    try {
      addToolCallResultAttributes(this.config, span, result);
    } catch (error) {
      debugLogger.warn('Failed to add tool result span attribute:', error);
    }
  }

  private async _executeToolCallBody(
    scheduledCall: ScheduledToolCall,
    signal: AbortSignal,
    span: Span,
  ): Promise<void> {
    const { callId, name: toolName } = scheduledCall.request;
    const batch = this.activeRequest;
    const canonicalName = canonicalToolName(toolName);
    const invocation = scheduledCall.invocation;
    const toolInput = scheduledCall.request.args as Record<string, unknown>;

    // Normalize shell-escaped path params so Post hooks see actual
    // filesystem paths, matching the normalization done in tool validation.
    for (const key of PATH_ARG_KEYS) {
      if (typeof toolInput[key] === 'string') {
        toolInput[key] = unescapePath(String(toolInput[key]).trim());
      }
    }

    // The id PreToolUse fired with when the call was scheduled, so the
    // PostToolUse event pairs with it for consumers that correlate Pre/Post
    // by tool_use_id (audit trails, metrics).
    const toolUseId = this.preToolUseIds.get(callId) ?? generateToolUseId();

    // Get MessageBus for hook execution
    const messageBus = this.config.getMessageBus() as MessageBus | undefined;
    const hooksEnabled = !this.config.getDisableAllHooks();
    let producerObserved = false;
    const observeSyntheticProducer = (
      response: CoreToolCallResponseInfo,
    ): void => {
      try {
        if (producerObserved || !this.shouldObserveProducer(callId)) return;
        producerObserved = true;
        observeToolResultBoundary({
          stage: 'producer',
          sessionId: this.config.getSessionId(),
          promptId: scheduledCall.request.prompt_id,
          toolCallId: callId,
          toolName: canonicalName,
          artifacts: [
            toolResultBoundaryArtifact(
              response.persistedOutputFiles ?? [],
              response.artifacts ?? [],
            ),
          ],
          values: () => [
            ...toolResultPartDiagnosticValues(response.responseParts),
            ...(shellResultText(response.resultDisplay) !== undefined
              ? [
                  {
                    representation: 'display' as const,
                    value: shellResultText(response.resultDisplay)!,
                  },
                ]
              : []),
          ],
        });
      } catch {
        // Diagnostics must not affect tool execution.
      }
    };

    // PreToolUse ran once, when the call was scheduled. A session hook
    // registered since then (by a skill earlier in this batch) never saw
    // the call, so it is not run rather than run unchecked.
    const checkedHookIds = this.preToolUseSessionHookIds.get(callId);
    if (
      checkedHookIds &&
      [...this.sessionPreToolUseHookIds(callId, canonicalName)].some(
        (hookId) => !checkedHookIds.has(hookId),
      )
    ) {
      const errorResponse = createErrorResponse(
        scheduledCall.request,
        new Error(
          `A PreToolUse hook was registered after "${toolName}" was checked, so the call was not run. Call the tool again.`,
        ),
        ToolErrorType.EXECUTION_DENIED,
        'not_started',
      );
      observeSyntheticProducer(errorResponse);
      this.setStatusInternal(callId, 'error', errorResponse);
      setToolSpanApprovalFailure(
        span,
        'denied',
        'hook',
        TOOL_FAILURE_KIND_PRE_HOOK_BLOCKED,
        TOOL_SPAN_STATUS_PRE_HOOK_BLOCKED,
      );
      return;
    }

    const toolInvocationGuard = this.config.getToolInvocationGuard?.();
    if (toolInvocationGuard) {
      const invocationContext = getInvocationContext();
      const guardDecision = await evaluateToolInvocationGuard(
        toolInvocationGuard,
        {
          callId,
          toolName: canonicalName,
          args: invocation.params as Record<string, unknown>,
          signal,
          permissionChecked:
            scheduledCall.request.executionOrigin?.kind !== 'fixed_policy',
          sessionId: this.config.getSessionId(),
          cwd: this.config.getTargetDir(),
          ...(invocationContext ? { invocationContext } : {}),
        },
      );
      if (signal.aborted) {
        const cancelledResponse = createCancelledResponse(
          scheduledCall.request,
          'Tool call cancelled before execution.',
          'not_started',
        );
        observeSyntheticProducer(cancelledResponse);
        this.setStatusInternal(callId, 'cancelled', cancelledResponse);
        if (this.toolSpans.has(callId)) {
          setToolSpanCancelled(span);
        }
        return;
      }
      if (!guardDecision.allowed) {
        const errorResponse = createErrorResponse(
          scheduledCall.request,
          new Error(guardDecision.reason),
          ToolErrorType.EXECUTION_DENIED,
          'not_started',
        );
        observeSyntheticProducer(errorResponse);
        this.setStatusInternal(callId, 'error', errorResponse);
        setToolSpanApprovalFailure(
          span,
          'denied',
          'policy',
          TOOL_FAILURE_KIND_INVOCATION_GUARD_DENIED,
          TOOL_SPAN_STATUS_INVOCATION_GUARD_DENIED,
        );
        return;
      }
    }

    const cancelReason = this.schedulerOptions.cancelToolCall?.(
      scheduledCall.request,
    );
    if (cancelReason !== undefined) {
      const cancelledResponse = createCancelledResponse(
        scheduledCall.request,
        cancelReason,
        'not_started',
      );
      observeSyntheticProducer(cancelledResponse);
      this.setStatusInternal(callId, 'cancelled', cancelledResponse);
      if (this.toolSpans.has(callId)) {
        setToolSpanCancelled(span);
      }
      return;
    }

    const hookPermissionUpdates =
      this.approvedHookPermissionUpdates.get(callId);
    if (hookPermissionUpdates) {
      this.approvedHookPermissionUpdates.delete(callId);
      await applyPermissionRequestHookUpdates(
        hookPermissionUpdates,
        this.config,
        signal,
      );
    }

    if (signal.aborted) {
      const currentCall = this.toolCalls.find(
        (call) => call.request.callId === callId,
      );
      if (
        currentCall &&
        currentCall.status !== 'success' &&
        currentCall.status !== 'error' &&
        currentCall.status !== 'cancelled'
      ) {
        const cancelledResponse = createCancelledResponse(
          scheduledCall.request,
          'Tool call cancelled before execution.',
          'not_started',
        );
        observeSyntheticProducer(cancelledResponse);
        this.setStatusInternal(callId, 'cancelled', cancelledResponse);
        if (this.toolSpans.has(callId)) {
          setToolSpanCancelled(span);
        }
      }
      return;
    }

    let awaitingTimedOutInvocation = false;
    const liveOutputCallback = scheduledCall.tool.canUpdateOutput
      ? (outputChunk: ToolResultDisplay) => {
          if (awaitingTimedOutInvocation) return;
          if (isShellProgressData(outputChunk)) {
            // Liveness heartbeat, not display content: forward to the
            // outputUpdateHandler (stream-json progress events) but keep it
            // out of liveOutput — replacing the accumulated command output
            // with a stats object would blank the live view.
            if (this.outputUpdateHandler) {
              this.outputUpdateHandler(callId, outputChunk);
            }
            return;
          }
          const compactOutput =
            this.compactResultDisplayForInteractiveHistory(outputChunk);
          if (this.outputUpdateHandler) {
            this.outputUpdateHandler(callId, outputChunk);
          }
          this.toolCalls = this.toolCalls.map((tc) =>
            tc.request.callId === callId && tc.status === 'executing'
              ? { ...tc, liveOutput: compactOutput }
              : tc,
          );
          this.notifyToolCallsUpdate();
        }
      : undefined;

    const shellExecutionConfig = this.config.getShellExecutionConfig();

    // TODO: Refactor to remove special casing for ShellToolInvocation.
    // Introduce a generic callbacks object for the execute method to handle
    // things like `onPid` and `onLiveOutput`. This will make the scheduler
    // agnostic to the invocation type.
    //
    const sleepInhibitorHandle = acquireSleepInhibitor(
      this.config,
      `Qwen Code is executing tool ${canonicalName}`,
    );
    let removeParentAbortForward: (() => void) | undefined;
    let executionStatus: ToolExecutionStatus = 'not_started';
    let executionSettled = false;
    let execSpan: Span | undefined;
    let codeModeTiming: CodeModeTiming | undefined;
    // A discarded tool result never carries its reminders into history.
    const pendingRules: Array<() => void> = [];
    const cancelIfFinished = (
      message = cancelledAfterCompletionMessage(signal),
    ): boolean => {
      if (!this.schedulerOptions.isFinished?.()) return false;
      this.setStatusInternal(callId, 'cancelled', message, executionStatus);
      setToolSpanCancelled(span);
      return true;
    };
    // Set when the tool actually starts executing, so hook durations exclude
    // validation and approval time. Read from the monotonic clock so a system
    // clock adjustment during a long tool cannot skew the duration.
    let executionStartedAt: number | undefined;
    let executionDurationMs: number | undefined;
    let preDispatched: ClaimedPreDispatchedToolExecution | undefined;
    let preDispatchedCommitted = false;
    const elapsedExecutionMs = (): number | undefined => {
      const preDispatchedMs = preDispatched?.getExecutionDurationMs();
      if (preDispatchedMs !== undefined) return preDispatchedMs;
      return executionStartedAt === undefined
        ? undefined
        : Math.round(performance.now() - executionStartedAt);
    };
    let producerToolResult: ToolResult | null | undefined;
    let hookReplacedOutput = false;
    let normalizedEmptyChars: number | undefined;
    let appliedOutputBudget:
      | { value: number; source: ToolOutputBudgetSource }
      | undefined;
    const recordBudgetReduction = (
      before: PartListUnion,
      after: PartListUnion,
      value: number,
      source: ToolOutputBudgetSource,
    ) => {
      if (
        before !== after &&
        measureToolOutput(after, this.config).chars <
          measureToolOutput(before, this.config).chars
      )
        appliedOutputBudget = { value, source };
    };
    const globalBudgetSource: ToolOutputBudgetSource =
      this.config.isTruncateToolOutputThresholdExplicit?.()
        ? 'explicit'
        : 'global';

    let observeProducerOutput: (
      response: CoreToolCallResponseInfo,
      replacement?: boolean,
    ) => void = observeSyntheticProducer;
    try {
      let promise: Promise<ToolResult>;

      // Per-tool-call execution timeout. Disabled by default (experimental):
      // set QWEN_CODE_TOOL_EXECUTION_TIMEOUT_MS to a positive number of
      // milliseconds to cap how long a single tool call may run.
      // Cap at 2^31-1 to avoid setTimeout integer overflow (Node truncates
      // larger values to 1ms with TimeoutOverflowWarning).
      const toolExecutionTimeoutMs = Math.min(
        parsePositiveIntegerEnv(
          process.env['QWEN_CODE_TOOL_EXECUTION_TIMEOUT_MS'],
          0,
        ),
        2_147_483_647,
      );

      // When a timeout is active, run the tool under a derived AbortSignal so
      // that on timeout we actually cancel the in-flight work (cooperative
      // tools stop; the shell kills its subprocess) instead of abandoning it
      // to run on unobserved. A user abort on the parent signal is forwarded
      // to the derived signal. The forwarding listener is torn down once the
      // tool settles (see finally below) so it never accumulates on the
      // long-lived parent (turn) signal across tool calls.
      let execSignal = signal;
      let timeoutController: AbortController | undefined;

      if (toolExecutionTimeoutMs > 0) {
        timeoutController = new AbortController();
        execSignal = timeoutController.signal;
        if (signal.aborted) {
          timeoutController.abort(signal.reason);
        } else {
          const controller = timeoutController;
          const forwardAbort = () => controller.abort(signal.reason);
          signal.addEventListener('abort', forwardAbort, { once: true });
          removeParentAbortForward = () =>
            signal.removeEventListener('abort', forwardAbort);
        }
      }

      const inheritedTodoWorkChainId = todoWorkChainContext.getStore();
      const todoWorkChainId =
        this.config.getActiveTodoWorkChainOwner?.(
          scheduledCall.request.prompt_id,
          inheritedTodoWorkChainId,
        ) ??
        inheritedTodoWorkChainId ??
        scheduledCall.request.prompt_id;
      const startInvocation = () => {
        executionStartedAt = performance.now();
        try {
          this.schedulerOptions.onToolExecutionStarted?.(callId, Date.now());
        } catch (error) {
          debugLogger.warn('Tool lifecycle start observer failed:', error);
        }
        if (canonicalName === ToolNames.EXEC) {
          codeModeTiming = {
            startTime: Date.now(),
            pending: 0,
            children: new CodeModeToolTiming(),
            unallocated: [],
          };
          this.codeModeTimings.set(scheduledCall.request, codeModeTiming);
        }
      };

      const { originalShellCommand } =
        scheduledCall.request as SchedulerToolCallRequestInfo;
      if (
        originalShellCommand !== undefined &&
        scheduledCall.request.source !== 'code_mode'
      ) {
        invocation.setOriginalShellCommand?.(originalShellCommand);
      }

      if (invocation instanceof ShellToolInvocation) {
        const setPidCallback = (pid: number) => {
          this.toolCalls = this.toolCalls.map((tc) =>
            tc.request.callId === callId && tc.status === 'executing'
              ? { ...tc, pid }
              : tc,
          );
          this.notifyToolCallsUpdate();
        };
        // Stash the promote AbortController on the executing tool call so
        // a UI surface (Ctrl+B keybind) can find the foreground shell's
        // promote trigger by callId.
        const setPromoteAbortControllerCallback = (
          ac: AbortController | undefined,
        ) => {
          this.toolCalls = this.toolCalls.map((tc) =>
            tc.request.callId === callId && tc.status === 'executing'
              ? {
                  ...tc,
                  promoteAbortController: ac,
                  ...(ac === undefined && { pid: undefined }),
                }
              : tc,
          );
          this.notifyToolCallsUpdate();
        };
        const canPromoteForegroundShell = () => {
          const promotableShells = this.toolCalls.filter(
            (tc) =>
              tc.status === 'executing' &&
              tc.request.name === ToolNames.SHELL &&
              tc.promoteAbortController !== undefined,
          );
          return (
            promotableShells.length === 1 &&
            promotableShells[0]?.request.callId === callId
          );
        };
        this.safelyAddToolArgumentsAttributes(span, invocation.params);
        promise = todoWorkChainContext.run(todoWorkChainId, () =>
          runInToolCallContext(scheduledCall.request.prompt_id, callId, () => {
            // Keep this transition and execution span at the invocation
            // boundary so setup failures remain not_started.
            executionStartedAt = performance.now();
            this.setStatusInternal(callId, 'executing');
            this.turnTiming.onExecutionStart(callId, executionStartedAt);
            execSpan = startToolExecutionSpan({
              toolName: canonicalName,
              callId,
              promptId: scheduledCall.request.prompt_id,
            });
            executionStatus = 'error';
            const execute = () => {
              startInvocation();
              return invocation.execute(
                execSignal,
                liveOutputCallback,
                shellExecutionConfig,
                setPidCallback,
                setPromoteAbortControllerCallback,
                canPromoteForegroundShell,
                undefined,
                { originalCommand: originalShellCommand },
              );
            };
            return scheduledCall.request.name === ToolNames.EXEC
              ? runWithToolCallRuntime(
                  {
                    parentCallId: callId,
                    allowedToolNames:
                      scheduledCall.request.codeModeAllowedToolNames,
                    dispatch: (name, args, nestedSignal, onResult) =>
                      this.dispatchCodeModeTool(
                        name,
                        args,
                        scheduledCall.request,
                        batch,
                        nestedSignal,
                        onResult,
                      ),
                  },
                  execute,
                )
              : scheduledCall.request.source === 'code_mode'
                ? runWithToolCallSource({ kind: 'code_mode', signal }, execute)
                : execute();
          }),
        );
      } else {
        this.safelyAddToolArgumentsAttributes(span, invocation.params);
        promise = todoWorkChainContext.run(todoWorkChainId, () =>
          runInToolCallContext(scheduledCall.request.prompt_id, callId, () => {
            // Keep this transition and execution span at the invocation
            // boundary so setup failures remain not_started.
            executionStartedAt = performance.now();
            this.setStatusInternal(callId, 'executing');
            this.turnTiming.onExecutionStart(callId, executionStartedAt);
            execSpan = startToolExecutionSpan({
              toolName: canonicalName,
              callId,
              promptId: scheduledCall.request.prompt_id,
            });
            executionStatus = 'error';
            const execute = () => {
              startInvocation();
              const claimed =
                scheduledCall.request.name !== ToolNames.EXEC &&
                scheduledCall.request.source !== 'code_mode' &&
                !this.schedulerOptions.modToolCheck
                  ? claimPreDispatchedToolExecution(
                      scheduledCall.request,
                      canonicalName,
                      this.config,
                    )
                  : undefined;
              if (claimed) {
                this.turnTiming.markPreDispatchedClaimed(callId);
                preDispatched = claimed;
                return claimed.awaitResult(execSignal);
              }
              return invocation.execute(
                execSignal,
                liveOutputCallback,
                shellExecutionConfig,
              );
            };
            return scheduledCall.request.name === ToolNames.EXEC
              ? runWithToolCallRuntime(
                  {
                    parentCallId: callId,
                    allowedToolNames:
                      scheduledCall.request.codeModeAllowedToolNames,
                    dispatch: (name, args, nestedSignal, onResult) =>
                      this.dispatchCodeModeTool(
                        name,
                        args,
                        scheduledCall.request,
                        batch,
                        nestedSignal,
                        onResult,
                      ),
                  },
                  execute,
                )
              : scheduledCall.request.source === 'code_mode'
                ? runWithToolCallSource({ kind: 'code_mode', signal }, execute)
                : execute();
          }),
        );
      }

      let toolResult: ToolResult;
      let schedulerTimeoutResultSelected = false;
      let schedulerTimeoutWon = false;
      if (timeoutController) {
        const waitForManagedSettlement =
          this.schedulerOptions.onManagedRuntimeOutcomeUnknown !== undefined &&
          this.config
            .getManagedRuntimeEnvironment?.()
            ?.toolNames?.has(canonicalName) === true;
        let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          toolResult = await new Promise<ToolResult>((resolve, reject) => {
            timeoutTimer = setTimeout(() => {
              schedulerTimeoutResultSelected = !waitForManagedSettlement;
              schedulerTimeoutWon =
                schedulerTimeoutResultSelected && !signal.aborted;
              debugLogger.warn(
                `Tool ${canonicalName} (${callId}) timed out after ` +
                  `${toolExecutionTimeoutMs}ms — aborting`,
              );
              // Cancel via the derived signal. Only non-Managed tools may
              // resolve with a synthetic timeout before their actual outcome.
              timeoutController?.abort(
                new DOMException(
                  `Tool execution timed out after ${toolExecutionTimeoutMs}ms`,
                  'TimeoutError',
                ),
              );
              if (!waitForManagedSettlement) {
                resolve(createToolTimeoutResult(toolExecutionTimeoutMs));
              }
            }, toolExecutionTimeoutMs);
            timeoutTimer.unref?.();
            promise.then(resolve, reject);
          });
        } finally {
          if (timeoutTimer) clearTimeout(timeoutTimer);
          // The timeout race has settled. Remove the abort forwarding listener
          // if a user abort hasn't already removed it via `once`.
          removeParentAbortForward?.();
        }
        if (
          schedulerTimeoutResultSelected &&
          this.schedulerOptions.trackToolSettlement
        ) {
          awaitingTimedOutInvocation = true;
          if (schedulerTimeoutWon) {
            try {
              this.schedulerOptions.onToolTimeoutPending?.(
                scheduledCall.request,
                toolExecutionTimeoutMs,
              );
            } catch (error) {
              debugLogger.warn('Tool timeout observer failed:', error);
            }
          }
          // The owner cannot run failure hooks or reuse the workspace until
          // the timed-out invocation stops.
          await Promise.allSettled([promise]);
        }
      } else {
        toolResult = await promise;
      }
      if (codeModeTiming) codeModeTiming.endTime = Date.now();
      producerToolResult = toolResult;
      if (toolResult.hookStopReason !== undefined) {
        this.hookStopReasons.set(callId, toolResult.hookStopReason);
      }
      const availableOutputFiles = (processedFiles?: string[]) => {
        // A scheduler write refusal leaves the producer's fallback available.
        // An explicitly empty producer file list still takes precedence.
        if (
          processedFiles &&
          (processedFiles.length > 0 ||
            toolResult.persistedOutputFiles !== undefined)
        ) {
          return processedFiles;
        }
        return toolResult.fallbackPersistedOutputFiles ?? processedFiles;
      };
      observeProducerOutput = (
        response: CoreToolCallResponseInfo,
        replacement = false,
      ) => {
        // A hook's replacement is budgeted like any output, but the producer's
        // size and recovery facts describe the output it replaced.
        const producerReplaced = replacement || hookReplacedOutput;
        const rawSize =
          producerReplaced ||
          producerToolResult?.rawOutputSize === null ||
          producerToolResult?.error !== undefined
            ? undefined
            : (producerToolResult?.rawOutputSize ??
              measureToolOutput(
                producerToolResult?.llmContent ?? '',
                this.config,
              ));
        const processedChars = measureToolOutput(
          response.responseParts,
          this.config,
        ).chars;
        const budgetReduced = !replacement && appliedOutputBudget !== undefined;
        response.responseParts = attachToolOutputRecovery(
          attachToolOutputProvenance(response.responseParts, {
            callId,
            toolName: getModelFacingToolName(scheduledCall.request),
            promptId: scheduledCall.request.prompt_id,
            toolType:
              scheduledCall.tool instanceof DiscoveredMCPTool
                ? 'mcp'
                : 'native',
            rawSize,
            truncated:
              !producerReplaced &&
              producerToolResult?.truncatedByProducer === true
                ? true
                : budgetReduced
                  ? true
                  : rawSize === undefined
                    ? undefined
                    : Math.max(processedChars, normalizedEmptyChars ?? 0) <
                      rawSize.chars,
            budget: budgetReduced ? appliedOutputBudget?.value : undefined,
            budgetSource: budgetReduced
              ? appliedOutputBudget?.source
              : undefined,
          }),
          {
            text: producerReplaced
              ? undefined
              : producerToolResult?.recoveryText,
            persistedOutputFiles: response.persistedOutputFiles,
            fallbackPersistedOutputFiles:
              producerToolResult?.fallbackPersistedOutputFiles,
          },
        );
        try {
          if (producerObserved || !this.shouldObserveProducer(callId)) return;
          producerObserved = true;
          let producerInputValues: ToolResultBoundaryValue[] | undefined;
          const getProducerInputValues = () =>
            (producerInputValues ??= [
              ...toolResultPartDiagnosticValues(producerToolResult?.llmContent),
              ...(shellResultText(producerToolResult?.returnDisplay) !==
              undefined
                ? [
                    {
                      representation: 'display' as const,
                      value: shellResultText(
                        producerToolResult?.returnDisplay,
                      )!,
                    },
                  ]
                : []),
            ]);
          let producerOutputValues: ToolResultBoundaryValue[] | undefined;
          const getProducerOutputValues = () =>
            (producerOutputValues ??= [
              ...toolResultPartDiagnosticValues(response.responseParts),
              ...(shellResultText(response.resultDisplay) !== undefined
                ? [
                    {
                      representation: 'display' as const,
                      value: shellResultText(response.resultDisplay)!,
                    },
                  ]
                : []),
              ...(typeof response.visionBridgeNotice === 'string'
                ? [
                    {
                      representation: 'display' as const,
                      value: response.visionBridgeNotice,
                    },
                  ]
                : []),
            ]);
          const inputArtifact = toolResultBoundaryArtifact(
            producerToolResult?.persistedOutputFiles ??
              producerToolResult?.fallbackPersistedOutputFiles,
            producerToolResult?.artifacts,
          );
          const outputArtifact = toolResultBoundaryArtifact(
            availableOutputFiles(response.persistedOutputFiles),
            response.artifacts,
          );
          let mutated: boolean | undefined;
          const isMutated = () =>
            (mutated ??=
              producerToolResult == null ||
              !producerContentEqual(
                getModelFacingToolName(scheduledCall.request),
                callId,
                producerToolResult.llmContent,
                response.responseParts,
              ) ||
              !isDeepStrictEqual(
                producerToolResult.returnDisplay,
                response.resultDisplay,
              ) ||
              !isDeepStrictEqual(inputArtifact, outputArtifact) ||
              typeof response.visionBridgeNotice === 'string');
          const observation = {
            sessionId: this.config.getSessionId(),
            promptId: scheduledCall.request.prompt_id,
            toolCallId: callId,
            toolName: canonicalName,
            mutated: isMutated,
          };
          observeToolResultBoundary({
            ...observation,
            stage: 'producer_input',
            artifacts: [inputArtifact],
            values: getProducerInputValues,
          });
          observeToolResultBoundary({
            ...observation,
            stage: 'producer_output',
            artifacts: [outputArtifact],
            values: getProducerOutputValues,
          });
        } catch {
          // Diagnostics must not affect tool execution.
        }
      };
      // A tool that observes signal.aborted and resolves with a normal
      // ToolResult (no .error field) would otherwise close the execution
      // sub-span as success while the parent tool span ends as cancelled.
      // Mirror the abort signal here — and pass `cancelled: true` so the
      // exec sub-span ends UNSET, matching setToolSpanCancelled on the
      // parent (#4212, #4302 review).
      const isTimeout =
        toolResult.error?.type === ToolErrorType.EXECUTION_TIMEOUT &&
        (!schedulerTimeoutResultSelected || schedulerTimeoutWon);
      const parentAbortedAtExecutionSettle = signal.aborted;
      const aborted = parentAbortedAtExecutionSettle && !isTimeout;
      const failureMessage = getToolResultErrorMessage(toolResult);
      const failed = failureMessage !== undefined;
      const executionErrorType = failed
        ? (toolResult.error?.type ??
          (scheduledCall.tool instanceof DiscoveredMCPTool
            ? ToolErrorType.MCP_TOOL_ERROR
            : ToolErrorType.UNKNOWN))
        : undefined;
      executionStatus = aborted ? 'cancelled' : failed ? 'error' : 'success';
      executionDurationMs = elapsedExecutionMs();
      executionSettled = true;
      try {
        this.schedulerOptions.onToolExecutionSettled?.(
          callId,
          executionStatus,
          elapsedExecutionMs() ?? 0,
        );
      } catch (error) {
        debugLogger.warn('Tool lifecycle end observer failed:', error);
      }
      this.schedulerOptions.onManagedToolExecutionSettled?.(callId);
      if (execSpan) {
        const completedExecSpan = execSpan;
        execSpan = undefined;
        endToolExecutionSpan(completedExecSpan, {
          success: executionStatus === 'success',
          error: aborted
            ? TOOL_SPAN_STATUS_TOOL_CANCELLED
            : isTimeout
              ? TOOL_SPAN_STATUS_TOOL_TIMEOUT
              : failed
                ? TOOL_SPAN_STATUS_TOOL_ERROR
                : undefined,
          cancelled: aborted,
          executionStatus,
          errorType: executionErrorType,
        });
      }
      if (aborted) {
        // PostToolUseFailure Hook
        // `execute()` returned a result, but that alone does not mean the work
        // finished: producers that signal interruption by returning (the shell
        // tool on user cancel) set `interruptedBeforeCompletion`.
        let cancelMessage = toolResult.interruptedBeforeCompletion
          ? cancelledBeforeCompletionMessage(signal)
          : cancelledAfterCompletionMessage(signal);
        if (cancelIfFinished(cancelMessage)) return;
        let failureHookArtifacts: ToolArtifact[] | undefined;
        if (hooksEnabled && messageBus) {
          const failureHookResult = await this.withHookSpan(
            {
              hookEvent: 'PostToolUseFailure',
              toolName: canonicalName,
              toolUseId,
              isInterrupt: true,
            },
            () =>
              safelyFirePostToolUseFailureHook(
                messageBus,
                toolUseId,
                canonicalName,
                toolInput,
                cancelMessage,
                true,
                signal,
                this.config.getApprovalMode(),
                callId,
                elapsedExecutionMs(),
                this.hookOwners.get(callId),
              ),
            this.postToolUseFailureEndMeta,
            { promptId: scheduledCall.request.prompt_id, callId },
          );
          if (cancelIfFinished(cancelMessage)) return;

          // Append additional context from hook if provided
          if (
            failureHookResult.additionalContext &&
            !this.keepFailureContextForParent(
              callId,
              failureHookResult.additionalContext,
            )
          ) {
            cancelMessage += `\n\n${failureHookResult.additionalContext}`;
          }
          failureHookArtifacts = failureHookResult.artifacts;
        }
        const cancelledResponse = createCancelledResponse(
          scheduledCall.request,
          cancelMessage,
          executionStatus,
          failureHookArtifacts,
          toolResult.persistedOutputFiles ??
            toolResult.fallbackPersistedOutputFiles,
          undefined,
          typeof toolResult.llmContent === 'string' &&
            toolResult.interruptedBeforeCompletion
            ? toolResult.llmContent
            : undefined,
        );
        if (toolResult.keptWhenCancelled) {
          cancelledResponse.responseParts = convertToFunctionResponse(
            getModelFacingToolName(scheduledCall.request),
            callId,
            toolResult.llmContent,
          );
          cancelledResponse.contentLength =
            typeof toolResult.llmContent === 'string'
              ? toolResult.llmContent.length
              : undefined;
        }
        observeProducerOutput(cancelledResponse, !toolResult.keptWhenCancelled);
        this.setStatusInternal(callId, 'cancelled', cancelledResponse);
        setToolSpanCancelled(span);
        return; // Both code paths should return here
      }

      if (cancelIfFinished()) return;
      const cancelAfterPostProcessing = (
        artifacts?: ToolArtifact[],
        preserved?: {
          persistedOutputFiles?: string[];
          visionBridgeNotice?: string;
        },
        result?: CoreToolCallResponseInfo,
      ): boolean => {
        if (!signal.aborted || (isTimeout && parentAbortedAtExecutionSettle)) {
          return false;
        }
        const cancelledResponse =
          result && toolResult.keptWhenCancelled
            ? result
            : createCancelledResponse(
                scheduledCall.request,
                // Reached only after `execute()` settled with a result.
                cancelledAfterCompletionMessage(signal),
                executionStatus,
                artifacts,
                availableOutputFiles(preserved?.persistedOutputFiles),
                preserved?.visionBridgeNotice,
              );
        if (cancelledResponse === result) pendingRules.length = 0;
        observeProducerOutput(cancelledResponse, cancelledResponse !== result);
        this.setStatusInternal(callId, 'cancelled', cancelledResponse);
        setToolSpanCancelled(span);
        return true;
      };

      if (!failed) {
        let content = toolResult.llmContent ?? '';
        let persistedOutputFiles = toolResult.persistedOutputFiles
          ? [...toolResult.persistedOutputFiles]
          : toolResult.persistedOutputFiles;
        const mergePersistedOutputFiles = (
          outputFiles: string[] | undefined,
        ) => {
          if (outputFiles === undefined) return;
          persistedOutputFiles = Array.from(
            new Set([...(persistedOutputFiles ?? []), ...outputFiles]),
          );
        };
        let contentLength: number | undefined =
          typeof content === 'string' ? content.length : undefined;

        // Deferred metadata: PostToolUse hook context and skill/rule reminders
        // are captured here and appended AFTER the model-facing truncation
        // below, so the head/tail truncator never bisects a <system-reminder>
        // envelope or hook-injected context.
        let postToolUseAdditionalContext: string | undefined;
        let postToolUseArtifacts: ToolArtifact[] | undefined;
        let reminderEnvelope: string | undefined;
        let hasConditionalRules = false;

        // PostToolUse Hook
        if (hooksEnabled && messageBus) {
          const toolResponse = {
            llmContent: content,
            returnDisplay: toolResult.returnDisplay,
          };
          const permissionMode = this.config.getApprovalMode();
          const postHookResult = await this.withHookSpan(
            { hookEvent: 'PostToolUse', toolName: canonicalName, toolUseId },
            () =>
              waitForPostToolHook<PostToolHookResult<PostToolUseHookResult>>(
                signal,
                {
                  shouldStop: false,
                  waitInterrupted: true,
                },
                (hookSignal) =>
                  firePostToolUseHook(
                    messageBus,
                    canonicalName,
                    toolInput,
                    toolResponse,
                    toolUseId,
                    permissionMode,
                    hookSignal,
                    callId,
                    elapsedExecutionMs(),
                    this.hookOwners.get(callId),
                  ),
              ),
            postToolUseEndMeta,
            { promptId: scheduledCall.request.prompt_id, callId },
          );
          if (cancelIfFinished()) return;
          if (postHookResult.endsTurn) {
            this.hookStopReasons.set(
              callId,
              postHookResult.stopReason || 'No reason provided',
            );
          }

          // Capture additional context from hook; appended after the
          // model-facing truncation below.
          postToolUseAdditionalContext = postHookResult.additionalContext;
          postToolUseArtifacts = postHookResult.artifacts;

          // Check if hook requested to stop execution
          if (postHookResult.shouldStop) {
            if (
              cancelAfterPostProcessing(postHookResult.artifacts, {
                persistedOutputFiles,
              })
            ) {
              return;
            }
            const stopMessage =
              postHookResult.stopReason || 'Execution stopped by hook';
            const errorResponse = createErrorResponse(
              scheduledCall.request,
              new Error(stopMessage),
              ToolErrorType.EXECUTION_DENIED,
              executionStatus,
            );
            if (persistedOutputFiles !== undefined) {
              errorResponse.persistedOutputFiles = persistedOutputFiles;
            }
            observeProducerOutput(errorResponse, true);
            this.setStatusInternal(callId, 'error', errorResponse);
            setToolSpanFailure(
              span,
              TOOL_FAILURE_KIND_POST_HOOK_STOPPED,
              TOOL_SPAN_STATUS_POST_HOOK_STOPPED,
            );
            return;
          }
          if (postHookResult.updatedToolOutput !== undefined) {
            content = postHookResult.updatedToolOutput;
            persistedOutputFiles = undefined;
            hookReplacedOutput = true;
          }
        }

        // Universal post-execution truncation gate — persists oversized
        // tool results to disk before system-reminders are appended.
        const persisted = await this.maybePersistLargeToolResult(
          callId,
          toolName,
          content,
          !hookReplacedOutput && toolResult.outputBudgetApplied === true,
          scheduledCall.request.prompt_id,
        );
        if (cancelIfFinished()) return;
        recordBudgetReduction(
          content,
          persisted.content,
          this.config.getTruncateToolOutputThreshold() + GATE_HEADROOM,
          globalBudgetSource,
        );
        content = persisted.content;
        mergePersistedOutputFiles(persisted.persistedOutputFiles);

        // Collect filesystem paths the tool just touched. Different tools
        // use different parameter names: `file_path` (read/edit/write),
        // `path` (ls, glob), `filePath` (grep, lsp), and `paths`
        // (ripGrep array form). Conditional rules and skill activation
        // both key off the same path set, so inspect the union — and
        // gate the inspection on a tool-name allowlist (see
        // FS_PATH_TOOL_NAMES) so MCP / non-FS tools that reuse those
        // parameter names with different semantics never enter the
        // activation pipeline.
        const inputPaths = extractToolFilePaths(toolName, toolInput);
        const resultPaths =
          isFilesystemPathTool(toolName) &&
          Array.isArray(toolResult.resultFilePaths)
            ? toolResult.resultFilePaths
            : [];
        const candidatePaths = Array.from(
          new Set([...inputPaths.map((p) => unescapePath(p)), ...resultPaths]),
        );

        if (
          candidatePaths.length > 0 &&
          !this.config.getExecutionEnvironment?.()
        ) {
          const rulesRegistry = this.schedulerOptions
            .getConditionalRulesRegistry
            ? this.schedulerOptions.getConditionalRulesRegistry()
            : this.config.getConditionalRulesRegistry();
          // Activation, unlike every other skill surface, is session-shared
          // state: a subagent whose tool policy withholds the Skill tool must
          // still feed it, or its file reads stop activating path-gated skills
          // for a parent that can invoke them, and the one-shot rule is never
          // consumed by anyone. The announcement below stays gated on
          // `hasSkillTool`, and the bundled-reference route still reads
          // `getSkillManager()`, so a withheld agent still gets no listing.
          const skillManager = sessionSkillManager(this.config);

          // Collect every reminder block produced by this tool call, then
          // emit them as a single `<system-reminder>` envelope at the end.
          // The previous version emitted one envelope per matching rule
          // PLUS one for skill activation — a multi-path tool could
          // produce N+1 envelopes, diluting the model's attention. One
          // wrapper / one append also lets us share the breakout-prevention
          // sanitization step (closing-tag scrub) in one place.
          const reminderBlocks: string[] = [];

          for (const candidatePath of candidatePaths) {
            // The registry deduplicates rule reminders within this context.
            const rulesCtx = await rulesRegistry?.matchAndConsume(
              candidatePath,
              (release) => pendingRules.push(release),
            );
            if (cancelIfFinished()) return;
            if (rulesCtx) {
              hasConditionalRules = true;
              reminderBlocks.push(rulesCtx);
            }
          }

          // Skill activation runs in a single batch over all candidate paths so
          // the SkillManager change listener (`SkillTool.refreshSkills`) fires
          // once for this tool call. The await is load-bearing:
          // matchAndActivateByPaths resolves only after the listener chain
          // settles, so by the time we append the reminder below the runtime sets
          // already accept the newly activated skill (validateToolParams).
          // Visibility comes from THIS tail reminder (and the startup snapshot),
          // NOT from the tool description — which is now static and never
          // re-rendered. refreshSkills no longer calls setTools(), so activation
          // does not mutate the prompt-cache prefix.
          const activatedSkills =
            await skillManager?.matchAndActivateByPaths(candidatePaths);
          if (cancelIfFinished()) return;
          if (activatedSkills && activatedSkills.length > 0 && skillManager) {
            // Gate on whether SkillTool was DECLARED to the model — the
            // registry cannot answer that. See `hasSkillTool` in
            // `CoreToolSchedulerOptions` for the mechanism and the reason.
            const hasSkillTool = this.hasSkillToolOverride
              ? this.hasSkillToolOverride()
              : !!this.toolRegistry.getTool(ToolNames.SKILL);
            if (hasSkillTool) {
              // Render the just-activated skills with their description/whenToUse
              // (the full listing is no longer in the tool description, so the
              // model needs enough here to decide whether to invoke them). Source
              // entries from the shared collector — which applies the same
              // disabled / disable-model-invocation filtering — and keep only the
              // file-based ones that were just activated.
              // renderAvailableSkillsBlock XML-escapes every untrusted field, so
              // a crafted extension name cannot break out of the reminder.
              let activatedEntries: AvailableSkillEntry[] = [];
              try {
                const collected = await collectAvailableSkillEntries(
                  skillManager,
                  this.config,
                );
                const activatedSet = new Set(activatedSkills);
                activatedEntries = collected.entries.filter(
                  (e) => e.level !== undefined && activatedSet.has(e.name),
                );
              } catch (error) {
                debugLogger.warn(
                  'coreToolScheduler: collectAvailableSkillEntries failed in activation path',
                  error,
                );
                activatedEntries = activatedSkills.map((name) => ({
                  name,
                  description: '',
                  level: 'project' as const,
                }));
              }
              if (cancelIfFinished()) return;
              if (activatedEntries.length > 0) {
                reminderBlocks.push(
                  `${SKILLS_ACTIVATED_OPENER}; invoke a skill by passing its name to the Skill tool:\n<available_skills>\n${renderAvailableSkillsBlock(
                    activatedEntries,
                  )}\n</available_skills>`,
                );
                // Record the announced keys so the client's per-turn drain
                // (drainSkillAndCommandReminders) marks them as announced and
                // does not re-announce them in the same turn's tail reminder.
                // Without this, a subagent activation on a shared SkillManager
                // would land in the subagent's discarded transcript while the
                // parent's drain sees a genuinely-new key and duplicates.
                this.config.addInlineAnnouncedSkillKeys(
                  activatedEntries.map((e) => `skill:${e.name}`),
                );
              }
            }
          }

          if (reminderBlocks.length > 0) {
            const body = escapeSystemReminderTags(reminderBlocks.join('\n\n'));
            // Capture; appended after the model-facing truncation below.
            reminderEnvelope = `<system-reminder>\n${body}\n</system-reminder>`;
          }
        }

        // --- Model-facing output truncation ---
        // 1) Truncate the raw tool output FIRST (per-tool budget if the tool
        //    declares one, else the global threshold), so the head/tail
        //    truncator never bisects the hook/skill metadata appended below.
        // Read the per-tool budget from the already-resolved tool instance.
        // schedule() resolved scheduledCall.tool from the CANONICAL name, so
        // this also covers legacy aliases (e.g. 'task' → agent) that
        // getTool(toolName) — keyed by the raw request name — would miss,
        // silently dropping maxOutputChars / truncateKeep.
        let normalizedReceipt: string | undefined;
        const limitsTool = scheduledCall.tool;
        const perToolMax = limitsTool.maxOutputChars;
        const perToolKeep = limitsTool.truncateKeep;
        const staticBudgetSource: ToolOutputBudgetSource =
          perToolMax !== undefined ? 'per_tool' : globalBudgetSource;
        // Per-tool budgets are char-only (mirror CC's maxResultSizeChars): when
        // a tool declares its own char budget, the global LINE cap must not
        // undercut it — otherwise read-file's Infinity exemption (self-managed
        // paging) and grep's char budget get silently capped at 1000 lines.
        const perToolLines =
          perToolMax !== undefined ? Number.POSITIVE_INFINITY : undefined;
        const promptIdForTruncation = scheduledCall.request.prompt_id;
        try {
          const contentBeforeTruncation = content;
          const truncated = await truncateLlmContent(
            this.config,
            toolName,
            content,
            { threshold: perToolMax, lines: perToolLines, keep: perToolKeep },
            promptIdForTruncation,
            scheduledCall.request.callId,
          );
          if (truncated.normalizedEmpty) {
            normalizedEmptyChars = measureToolOutput(
              contentBeforeTruncation,
              this.config,
            ).chars;
          } else {
            recordBudgetReduction(
              contentBeforeTruncation,
              truncated.content,
              perToolMax ?? this.config.getTruncateToolOutputThreshold(),
              staticBudgetSource,
            );
          }
          content = truncated.content;
          mergePersistedOutputFiles(
            persistedOutputFilesForTruncation(
              contentBeforeTruncation,
              truncated,
            ),
          );
          if (
            contentBeforeTruncation === toolResult.llmContent &&
            typeof content === 'string'
          ) {
            normalizedReceipt = content;
          }
        } catch (truncErr) {
          // A truncation/IO failure must never demote a successful tool call
          // to an error — keep the content and warn.
          debugLogger.warn(
            `TRUNCATION failed for ${toolName}: ${
              truncErr instanceof Error ? truncErr.message : String(truncErr)
            }`,
          );
        }

        if (cancelIfFinished()) return;
        // 2) Append the deferred metadata now that the body is bounded.
        if (postToolUseAdditionalContext) {
          content = appendAdditionalContext(
            content,
            postToolUseAdditionalContext,
          );
        }
        if (reminderEnvelope) {
          content = appendAdditionalContext(content, reminderEnvelope);
        }

        // 3) Combined second pass: if metadata was appended and the assembled
        //    string blew past a doubled budget, bound it once more. Skip when
        //    the body was already persisted (contains the sentinel) to avoid
        //    nesting truncation headers. Only the string path is bounded here;
        //    Part[] outputs (e.g. MCP) rely on the per-message batch budget as
        //    their second-level bound — re-truncating a Part[] would mean
        //    re-merging text parts, not worth it for the rare large-metadata case.
        if (
          (postToolUseAdditionalContext || reminderEnvelope) &&
          typeof content === 'string' &&
          !content.startsWith(TOOL_OUTPUT_TRUNCATED_PREFIX)
        ) {
          const baseThreshold =
            perToolMax ?? this.config.getTruncateToolOutputThreshold();
          // Match the first pass's char-only semantics for per-tool budgets;
          // only the global path keeps a (doubled) line cap.
          const combinedLines =
            perToolMax !== undefined
              ? Number.POSITIVE_INFINITY
              : this.config.getTruncateToolOutputLines() * 2;
          if (content.length > baseThreshold * COMBINED_PASS_TOLERANCE_FACTOR) {
            try {
              const contentBeforeRecombination = content;
              const recombined = await truncateToolOutput(
                this.config,
                toolName,
                content,
                {
                  layer: 'combined',
                  source:
                    scheduledCall.tool.maxOutputChars !== undefined
                      ? 'per_tool'
                      : this.config.isTruncateToolOutputThresholdExplicit?.()
                        ? 'explicit'
                        : 'global',
                  threshold: baseThreshold * COMBINED_PASS_TOLERANCE_FACTOR,
                  lines: combinedLines,
                  keep: perToolKeep,
                },
                promptIdForTruncation,
                scheduledCall.request.callId,
              );
              recordBudgetReduction(
                contentBeforeRecombination,
                recombined.content,
                baseThreshold * COMBINED_PASS_TOLERANCE_FACTOR,
                staticBudgetSource,
              );
              content = recombined.content;
              mergePersistedOutputFiles(
                persistedOutputFilesForTruncation(
                  contentBeforeRecombination,
                  recombined,
                ),
              );
            } catch (truncErr) {
              debugLogger.warn(
                `TRUNCATION (combined) failed for ${toolName}: ${
                  truncErr instanceof Error
                    ? truncErr.message
                    : String(truncErr)
                }`,
              );
            }
          }
        }

        if (cancelIfFinished()) return;
        // Recompute AFTER truncation so it reflects the model-facing length;
        // the final batch pass recomputes it again after aggregate reduction.
        contentLength =
          typeof content === 'string' ? content.length : undefined;

        const convertedResponse = convertToFunctionResponse(
          getModelFacingToolName(scheduledCall.request),
          callId,
          content,
          {
            recoveryText: toolResult.recoveryText,
            persistedOutputFiles,
            fallbackPersistedOutputFiles:
              toolResult.fallbackPersistedOutputFiles,
            skillRestoreEffects: toolResult.skillRestoreEffects,
          },
        );
        const processedImages = await this.processToolResultImages(
          convertedResponse,
          signal,
          scheduledCall.request.executionOrigin,
        );
        if (cancelIfFinished()) return;
        const response = processedImages.responseParts;
        if (response !== convertedResponse) {
          contentLength = response.reduce(
            (total, part) => total + extractTextFromPartListUnion(part).length,
            0,
          );
        }
        const artifacts = [
          ...(toolResult.artifacts ?? []),
          ...(postToolUseArtifacts ?? []),
        ];
        // Raw media-policy artifacts, captured from the tool's OWN result —
        // deliberately excluding the PostToolUse hook artifacts merged into
        // `artifacts` above, which must never impersonate policy outputs.
        const policyArtifacts: PolicyArtifactBatch | undefined =
          scheduledCall.tool.mediaPolicyDescriptor &&
          toolResult.artifacts &&
          toolResult.artifacts.length > 0
            ? {
                toolName: canonicalName,
                invocationId: callId,
                executionOrigin: scheduledCall.request.executionOrigin ?? {
                  kind: 'model',
                },
                artifacts: toolResult.artifacts,
              }
            : undefined;
        // Model/client-origin successes enter the SAME OmniPolicySucceeded
        // boundary the fixed-policy orchestrator uses (memory design M
        // §7.1/§17): without this, an evidence-gathering call the advisor
        // suggested succeeds but is never recorded, so the next recall
        // reports the identical gap and the work is re-paid every session.
        // Awaited (the commit must not race the next turn's recall) and
        // internally never-throwing — collection failure cannot affect the
        // tool result (D12).
        if (
          policyArtifacts &&
          policyArtifacts.executionOrigin.kind !== 'fixed_policy' &&
          scheduledCall.tool.mediaPolicyDescriptor
        ) {
          const { collectModelPolicyCall } = await import(
            '../omni/policy/model-call-collection.js'
          );
          if (cancelIfFinished()) return;
          await collectModelPolicyCall({
            config: this.config,
            batch: policyArtifacts,
            descriptor: scheduledCall.tool.mediaPolicyDescriptor,
            args: scheduledCall.invocation.params as Record<string, unknown>,
            // The REAL execution window (approval wait excluded). Without
            // it the record would hold the collection window instead, and
            // a 98-minute audio extraction reads as 0.6s.
            ...('executionStartTime' in scheduledCall &&
            typeof scheduledCall.executionStartTime === 'number'
              ? { startedAt: scheduledCall.executionStartTime }
              : {}),
            signal,
          });
          if (cancelIfFinished()) return;
        }
        const project =
          scheduledCall.request.source === 'code_mode'
            ? getCodeModeResultProjection(toolResult, normalizedReceipt)
            : undefined;
        const successResponse: CoreToolCallResponseInfo = {
          ...(project && { projectCodeModeResult: project }),
          ...(hasConditionalRules && reminderEnvelope
            ? { ruleReminderDigest: hash('sha256', reminderEnvelope) }
            : {}),
          callId,
          responseParts: response,
          resultDisplay: this.compactResultDisplayForInteractiveHistory(
            toolResult.returnDisplay,
          ),
          error: undefined,
          errorType: undefined,
          executionStatus,
          contentLength,
          ...(persistedOutputFiles !== undefined
            ? { persistedOutputFiles }
            : {}),
          // Propagate modelOverride from skill tools. Use `in` to distinguish
          // "skill returned undefined (inherit)" from "non-skill tool (no field)".
          ...(processedImages.modelOverride !== undefined
            ? { modelOverride: processedImages.modelOverride }
            : 'modelOverride' in toolResult
              ? { modelOverride: toolResult.modelOverride }
              : {}),
          ...(toolResult.terminateTurn ? { terminateTurn: true } : {}),
          ...(processedImages.visionBridgeNotice !== undefined
            ? { visionBridgeNotice: processedImages.visionBridgeNotice }
            : {}),
          ...(artifacts.length > 0 ? { artifacts } : {}),
          ...(policyArtifacts ? { policyArtifacts } : {}),
        };
        // After an APPROVED exit_plan_mode, swap the large `plan` argument
        // still sitting in the model turn's functionCall for a pointer to the
        // saved plan file. The blob otherwise stays in the model's attention
        // window and gets regurgitated into later responses (#6237). Keyed off
        // the approval llmContent prefixes (not just tool success) so
        // rejected/no-action results keep their plan text for revision. Must
        // run BEFORE setStatusInternal: completion callbacks may submit the
        // continuation turn synchronously, and it should already see the
        // sanitized history.
        if (
          canonicalName === ToolNames.EXIT_PLAN_MODE &&
          typeof toolResult.llmContent === 'string' &&
          PLAN_EXIT_APPROVED_LLM_CONTENT_PREFIXES.some((prefix) =>
            (toolResult.llmContent as string).startsWith(prefix),
          )
        ) {
          try {
            const planPath = this.config.getPlanFilePath();
            // Gate on the on-disk plan actually matching the in-history
            // text: savePlanBestEffort swallows filesystem errors, and the
            // pointer must never claim a save that failed or reference a
            // file holding a different plan. A missing/unreadable file
            // throws here and skips the redaction entirely.
            const savedPlan = fsSync.readFileSync(planPath, 'utf-8');
            const redacted = this.config
              .getLlmClient?.()
              ?.getChat()
              .redactApprovedPlanFromHistory(
                callId,
                approvedPlanRedactionText(planPath),
                savedPlan,
              );
            // The rewrite declines silently on a no-match call id, a
            // non-string plan argument, or in-history text differing from
            // the saved file — trace those so a "plan still in history"
            // report can tell a skipped rewrite from a run one.
            if (redacted === false) {
              debugLogger.debug(
                `Approved-plan redaction left history unchanged for ` +
                  `${callId}: no matching exit_plan_mode call, or its ` +
                  `plan text does not match ${planPath}.`,
              );
            }
          } catch (redactErr) {
            debugLogger.warn(
              `Skipping approved-plan redaction for ${callId} (plan file ` +
                `unavailable?): ${
                  redactErr instanceof Error
                    ? redactErr.message
                    : String(redactErr)
                }`,
            );
          }
        }
        const shellStallKeys = hookReplacedOutput
          ? {}
          : canonicalName === ToolNames.SHELL
            ? await getShellStallKeys(invocation.params, toolResult)
            : canonicalName === ToolNames.EXEC
              ? { shellReadKey: toolResult.shellReadKey }
              : {};
        const shellReadDurationMs = !shellStallKeys.shellReadKey
          ? undefined
          : canonicalName === ToolNames.SHELL
            ? executionDurationMs
            : canonicalName === ToolNames.EXEC
              ? toolResult.shellReadDurationMs
              : undefined;
        if (
          cancelAfterPostProcessing(
            artifacts,
            {
              persistedOutputFiles: successResponse.persistedOutputFiles,
              visionBridgeNotice: successResponse.visionBridgeNotice,
            },
            successResponse,
          )
        ) {
          return;
        }
        observeProducerOutput(successResponse);
        if (
          (shellStallKeys.shellReadKey || shellStallKeys.shellUnknownKey) &&
          successResponse.responseParts[0]
        ) {
          const source = getToolOutputProvenance(
            successResponse.responseParts[0],
          );
          if (source) {
            if (shellStallKeys.shellReadKey) {
              source.shellReadKey = shellStallKeys.shellReadKey;
            }
            if (shellStallKeys.shellUnknownKey) {
              source.shellUnknownKey = shellStallKeys.shellUnknownKey;
            }
            if (shellReadDurationMs !== undefined) {
              source.shellReadDurationMs = shellReadDurationMs;
            }
          }
        }
        if (preDispatched && !preDispatchedCommitted) {
          preDispatchedCommitted = true;
          preDispatched.commitFileReadCache();
        }
        pendingRules.length = 0;
        this.setStatusInternal(callId, 'success', successResponse);
        // Mirrors setToolSpanFailure/setToolSpanCancelled — every tool span
        // ends with an explicit `success` attribute so backends can filter
        // failures the same way they filter llm_request failures.
        try {
          span.setAttribute('success', true);
        } catch {
          // OTel errors must not block API behavior.
        }
        const result = response.find(
          (part) => part.functionResponse !== undefined,
        )?.functionResponse?.response;
        if (result !== undefined) {
          this.safelyAddToolCallResultAttributes(span, result);
        }
      } else {
        // It is a failure
        // PostToolUseFailure Hook
        const preserveErrorBody =
          isTimeout ||
          (toolResult.isError === true && toolResult.error === undefined);
        let errorMessage = failureMessage;
        let errorPersistedOutputFiles = toolResult.persistedOutputFiles
          ? [...toolResult.persistedOutputFiles]
          : toolResult.persistedOutputFiles;
        let failureHookAdditionalContext: string | undefined;
        let failureHookArtifacts: ToolArtifact[] | undefined;
        if (hooksEnabled && messageBus) {
          const failureHookResult = await this.withHookSpan(
            {
              hookEvent: 'PostToolUseFailure',
              toolName: canonicalName,
              toolUseId,
              isInterrupt: false,
            },
            () =>
              safelyFirePostToolUseFailureHook(
                messageBus,
                toolUseId,
                canonicalName,
                toolInput,
                failureMessage,
                false,
                signal,
                this.config.getApprovalMode(),
                callId,
                elapsedExecutionMs(),
                this.hookOwners.get(callId),
              ),
            this.postToolUseFailureEndMeta,
            { promptId: scheduledCall.request.prompt_id, callId },
          );
          if (cancelIfFinished()) return;
          if (failureHookResult.endsTurn) {
            this.hookStopReasons.set(
              callId,
              failureHookResult.stopReason || 'No reason provided',
            );
          }

          // Append additional context from hook if provided
          if (
            failureHookResult.additionalContext &&
            !this.keepFailureContextForParent(
              callId,
              failureHookResult.additionalContext,
            )
          ) {
            if (preserveErrorBody) {
              failureHookAdditionalContext =
                failureHookResult.additionalContext;
            } else {
              errorMessage += `\n\n${failureHookResult.additionalContext}`;
            }
          }
          failureHookArtifacts = failureHookResult.artifacts;
        }

        if (preserveErrorBody) {
          // The generic gate stands down for a marked body; bound the failure
          // detail at the producer's own declared budget instead — char-only,
          // mirroring the success path's per-tool pass. An honest producer is
          // a no-op under its own budget; anything appended after the mark
          // stays bounded. A marked producer with no declared budget keeps
          // the stand-down (it claims the sizing decision for itself).
          const markedProducerBudget =
            toolResult.outputBudgetApplied === true
              ? scheduledCall.tool.maxOutputChars
              : undefined;
          let errorContent: {
            content: PartListUnion;
            persistedOutputFiles?: string[];
          };
          if (markedProducerBudget !== undefined) {
            try {
              const truncated = await truncateLlmContent(
                this.config,
                toolName,
                toolResult.llmContent,
                {
                  threshold: markedProducerBudget,
                  lines: Number.POSITIVE_INFINITY,
                  keep: scheduledCall.tool.truncateKeep,
                },
                scheduledCall.request.prompt_id,
                scheduledCall.request.callId,
              );
              recordBudgetReduction(
                toolResult.llmContent,
                truncated.content,
                markedProducerBudget,
                'per_tool',
              );
              errorContent = {
                content: truncated.content,
                persistedOutputFiles: persistedOutputFilesForTruncation(
                  toolResult.llmContent,
                  truncated,
                ),
              };
            } catch (truncErr) {
              // A truncation/IO failure must never demote the result — keep
              // the detail and warn, same as the success-path pass.
              debugLogger.warn(
                `TRUNCATION (failure detail) failed for ${toolName}: ${
                  truncErr instanceof Error
                    ? truncErr.message
                    : String(truncErr)
                }`,
              );
              errorContent = { content: toolResult.llmContent };
            }
          } else {
            errorContent = await this.maybePersistLargeToolResult(
              callId,
              toolName,
              toolResult.llmContent,
              toolResult.outputBudgetApplied === true,
              scheduledCall.request.prompt_id,
            );
          }
          if (cancelIfFinished()) return;
          if (markedProducerBudget === undefined)
            recordBudgetReduction(
              toolResult.llmContent,
              errorContent.content,
              this.config.getTruncateToolOutputThreshold() + GATE_HEADROOM,
              globalBudgetSource,
            );
          let responseParts = convertToFunctionErrorResponse(
            getModelFacingToolName(scheduledCall.request),
            callId,
            errorContent.content,
            failureMessage,
          );
          const bodyError =
            responseParts[0]?.functionResponse?.response?.['error'];
          if (failureHookAdditionalContext && responseParts.length > 0) {
            const lastIndex = responseParts.length - 1;
            responseParts = [...responseParts];
            responseParts[lastIndex] = appendContextToResponsePart(
              responseParts[lastIndex],
              failureHookAdditionalContext,
            );
          }
          const processedImages = await this.processToolResultImages(
            responseParts,
            signal,
            scheduledCall.request.executionOrigin,
          );
          if (cancelIfFinished()) return;
          responseParts = processedImages.responseParts;

          const contentLength = responseParts.reduce((total, part) => {
            const error = part.functionResponse?.response?.['error'];
            return total + (typeof error === 'string' ? error.length : 0);
          }, 0);
          const artifacts = [
            ...(toolResult.artifacts ?? []),
            ...(failureHookArtifacts ?? []),
          ];
          const persistedOutputFiles =
            errorPersistedOutputFiles === undefined &&
            errorContent.persistedOutputFiles === undefined
              ? undefined
              : Array.from(
                  new Set([
                    ...(errorPersistedOutputFiles ?? []),
                    ...(errorContent.persistedOutputFiles ?? []),
                  ]),
                );
          if (
            cancelAfterPostProcessing(artifacts, {
              persistedOutputFiles,
              visionBridgeNotice: processedImages.visionBridgeNotice,
            })
          ) {
            return;
          }
          const settledErrorMessage =
            !isTimeout && typeof bodyError === 'string'
              ? bodyError
              : failureMessage;
          let resultDisplay = toolResult.returnDisplay;
          if (
            !isTimeout &&
            typeof resultDisplay === 'string' &&
            !resultDisplay.trim()
          ) {
            resultDisplay = settledErrorMessage;
          }
          const errorResponse: CoreToolCallResponseInfo = {
            callId,
            responseParts,
            resultDisplay:
              this.compactResultDisplayForInteractiveHistory(resultDisplay),
            error: new Error(settledErrorMessage),
            errorType: executionErrorType ?? ToolErrorType.UNKNOWN,
            executionStatus,
            contentLength,
            ...(persistedOutputFiles !== undefined
              ? { persistedOutputFiles }
              : {}),
            ...(processedImages.modelOverride !== undefined
              ? { modelOverride: processedImages.modelOverride }
              : {}),
            ...(processedImages.visionBridgeNotice !== undefined
              ? { visionBridgeNotice: processedImages.visionBridgeNotice }
              : {}),
            ...(artifacts.length > 0 ? { artifacts } : {}),
          };
          observeProducerOutput(errorResponse);
          this.setStatusInternal(callId, 'error', errorResponse);
          setToolSpanFailure(
            span,
            isTimeout
              ? TOOL_FAILURE_KIND_TIMEOUT
              : TOOL_FAILURE_KIND_TOOL_ERROR,
            isTimeout
              ? TOOL_SPAN_STATUS_TOOL_TIMEOUT
              : TOOL_SPAN_STATUS_TOOL_ERROR,
          );
          return;
        }

        // Truncate oversized error messages (e.g., large stderr)
        const errorGateThreshold =
          this.config.getTruncateToolOutputThreshold() + GATE_HEADROOM;
        // Only skip when the message still IS the body the producer sized.
        // Producers that build `error.message` separately (spawn/setup
        // failures) and any failure-hook context appended above both change the
        // string, so those keep the gate.
        const errorBodyAlreadyBounded =
          toolResult.outputBudgetApplied === true &&
          errorMessage === toolResult.llmContent;
        if (
          canonicalName !== ToolNames.EXEC &&
          errorMessage.length > errorGateThreshold &&
          !errorBodyAlreadyBounded &&
          !isAlreadyTruncated(errorMessage) &&
          !this.schedulerOptions.isFinished?.()
        ) {
          const persistResult = await persistAndTruncateToolResult(
            callId,
            toolName,
            errorMessage,
            this.config,
            scheduledCall.request.prompt_id,
          );
          if (cancelIfFinished()) return;
          recordBudgetReduction(
            errorMessage,
            persistResult.content,
            errorGateThreshold,
            globalBudgetSource,
          );
          errorMessage = persistResult.content;
          errorPersistedOutputFiles = Array.from(
            new Set([
              ...(errorPersistedOutputFiles ?? []),
              ...(persistResult.outputFile ? [persistResult.outputFile] : []),
            ]),
          );
        }

        const error = new Error(errorMessage);
        // Match createErrorResponse's legacy string fallback, including failure-hook context.
        let errorResponse = createErrorResponse(
          scheduledCall.request,
          error,
          executionErrorType ?? ToolErrorType.UNKNOWN,
          executionStatus,
          failureHookArtifacts,
          typeof toolResult.returnDisplay === 'string'
            ? undefined
            : this.compactResultDisplayForInteractiveHistory(
                isShellResultDisplay(toolResult.returnDisplay)
                  ? { ...toolResult.returnDisplay, text: errorMessage }
                  : toolResult.returnDisplay,
              ),
        );
        if (errorPersistedOutputFiles !== undefined) {
          errorResponse.persistedOutputFiles = Array.from(
            new Set(errorPersistedOutputFiles),
          );
        }
        const imageParts = normalizeParts(toolResult.llmContent).flatMap(
          (part) => {
            const nestedImages = (part.functionResponse?.parts ?? [])
              .filter((nested) => isImagePart(nested as Part))
              .map((nested) => nested as Part);
            return isImagePart(part) ? [part, ...nestedImages] : nestedImages;
          },
        );
        if (imageParts.length > 0) {
          const basePart = errorResponse.responseParts[0];
          const functionResponse = basePart?.functionResponse;
          const imageErrorParts = functionResponse
            ? [
                {
                  ...basePart,
                  functionResponse: {
                    ...functionResponse,
                    parts: imageParts,
                  },
                },
              ]
            : errorResponse.responseParts;
          const processedImages = await this.processToolResultImages(
            imageErrorParts,
            signal,
            scheduledCall.request.executionOrigin,
          );
          if (cancelIfFinished()) return;
          const bridgedErrorParts = processedImages.responseParts;
          if (
            bridgedErrorParts !== imageErrorParts ||
            this.config.getEffectiveInputModalities?.()?.image === true
          ) {
            errorResponse = {
              ...errorResponse,
              responseParts: bridgedErrorParts,
              contentLength: bridgedErrorParts.reduce((total, part) => {
                const response = part.functionResponse?.response;
                const text = response?.['error'] ?? response?.['output'];
                return total + (typeof text === 'string' ? text.length : 0);
              }, 0),
              ...(processedImages.modelOverride !== undefined
                ? { modelOverride: processedImages.modelOverride }
                : {}),
              ...(processedImages.visionBridgeNotice !== undefined
                ? { visionBridgeNotice: processedImages.visionBridgeNotice }
                : {}),
            };
          }
        }
        if (canonicalName === ToolNames.EXEC) {
          const audioParts = normalizeParts(toolResult.llmContent).filter(
            (part) => part.inlineData?.mimeType?.startsWith('audio/'),
          );
          const response = errorResponse.responseParts[0]?.functionResponse;
          if (response && audioParts.length > 0) {
            response.parts = [...(response.parts ?? []), ...audioParts];
          }
        }
        if (
          cancelAfterPostProcessing(
            [...(toolResult.artifacts ?? []), ...(failureHookArtifacts ?? [])],
            {
              persistedOutputFiles: errorResponse.persistedOutputFiles,
              visionBridgeNotice: errorResponse.visionBridgeNotice,
            },
          )
        ) {
          return;
        }
        if (
          toolResult.projectCodeModeShell &&
          executionErrorType === ToolErrorType.SHELL_EXECUTE_ERROR
        ) {
          errorResponse.projectCodeModeResult = toolResult.projectCodeModeShell;
        }
        observeProducerOutput(errorResponse);
        if (executionErrorType === ToolErrorType.SHELL_EXECUTE_ERROR) {
          recordShellFailure(
            errorResponse.responseParts,
            invocation.params,
            toolResult.returnDisplay,
          );
        }
        this.setStatusInternal(callId, 'error', errorResponse);
        setToolSpanFailure(
          span,
          TOOL_FAILURE_KIND_TOOL_ERROR,
          TOOL_SPAN_STATUS_TOOL_ERROR,
        );
      }
    } catch (executionError: unknown) {
      if (codeModeTiming) codeModeTiming.endTime ??= Date.now();
      const errorMessage =
        executionError instanceof Error
          ? executionError.message
          : String(executionError);
      // Distinguish user cancellation from real tool exceptions on the
      // execution sub-span so trace backends filtering for errors do not
      // see false positives. Both are still success: false; only the
      // sanitized error message and (for cancellation) the UNSET status
      // differ.
      const executionThrew =
        !executionSettled && executionStatus !== 'not_started';
      const explicitErrorType = thrownToolErrorType(executionError);
      const executionTimedOut =
        executionThrew && explicitErrorType === ToolErrorType.EXECUTION_TIMEOUT;
      const aborted = signal.aborted && !executionTimedOut;
      if (executionThrew) {
        executionStatus = aborted ? 'cancelled' : 'error';
        executionSettled = true;
        try {
          this.schedulerOptions.onToolExecutionSettled?.(
            callId,
            executionStatus,
            elapsedExecutionMs() ?? 0,
          );
        } catch (error) {
          debugLogger.warn('Tool lifecycle end observer failed:', error);
        }
      }
      const exceptionErrorType =
        explicitErrorType ??
        (executionThrew && scheduledCall.tool instanceof DiscoveredMCPTool
          ? ToolErrorType.MCP_TOOL_ERROR
          : ToolErrorType.UNHANDLED_EXCEPTION);
      if (execSpan) {
        const failedExecSpan = execSpan;
        execSpan = undefined;
        endToolExecutionSpan(failedExecSpan, {
          success: false,
          error: aborted
            ? TOOL_SPAN_STATUS_TOOL_CANCELLED
            : executionTimedOut
              ? TOOL_SPAN_STATUS_TOOL_TIMEOUT
              : TOOL_SPAN_STATUS_TOOL_EXCEPTION,
          cancelled: aborted,
          executionStatus,
          errorType:
            executionStatus === 'error' ? exceptionErrorType : undefined,
        });
      }

      if (
        executionError instanceof ManagedRuntimeOutcomeUnknownError &&
        this.schedulerOptions.onManagedRuntimeOutcomeUnknown
      ) {
        throw executionError;
      }
      if (executionThrew) {
        this.schedulerOptions.onManagedToolExecutionSettled?.(callId);
      }

      const cancelMessage = executionThrew
        ? cancelledBeforeCompletionMessage(signal)
        : cancelledAfterCompletionMessage(signal);
      if (cancelIfFinished(cancelMessage)) return;
      if (aborted) {
        // PostToolUseFailure Hook (user interrupt)
        // `executionThrew` distinguishes a tool interrupted mid-flight (its
        // work did NOT finish) from a throw raised after `execute()` already
        // settled — e.g. by a post-processing transform.
        let failureMessage = cancelMessage;
        let failureHookArtifacts: ToolArtifact[] | undefined;
        if (hooksEnabled && messageBus) {
          const failureHookResult = await this.withHookSpan(
            {
              hookEvent: 'PostToolUseFailure',
              toolName: canonicalName,
              toolUseId,
              isInterrupt: true,
            },
            () =>
              safelyFirePostToolUseFailureHook(
                messageBus,
                toolUseId,
                canonicalName,
                toolInput,
                failureMessage,
                true,
                signal,
                this.config.getApprovalMode(),
                callId,
                elapsedExecutionMs(),
                this.hookOwners.get(callId),
              ),
            this.postToolUseFailureEndMeta,
            { promptId: scheduledCall.request.prompt_id, callId },
          );
          if (cancelIfFinished(cancelMessage)) return;

          // Append additional context from hook if provided
          if (
            failureHookResult.additionalContext &&
            !this.keepFailureContextForParent(
              callId,
              failureHookResult.additionalContext,
            )
          ) {
            failureMessage += `\n\n${failureHookResult.additionalContext}`;
          }
          failureHookArtifacts = failureHookResult.artifacts;
        }
        const cancelledResponse = createCancelledResponse(
          scheduledCall.request,
          failureMessage,
          executionStatus,
          failureHookArtifacts,
        );
        observeProducerOutput(cancelledResponse, true);
        this.setStatusInternal(callId, 'cancelled', cancelledResponse);
        setToolSpanCancelled(span);
        return;
      } else {
        // PostToolUseFailure Hook
        let exceptionErrorMessage = errorMessage;
        let failureHookArtifacts: ToolArtifact[] | undefined;
        if (hooksEnabled && messageBus) {
          const failureHookResult = await this.withHookSpan(
            {
              hookEvent: 'PostToolUseFailure',
              toolName: canonicalName,
              toolUseId,
              isInterrupt: false,
            },
            () =>
              safelyFirePostToolUseFailureHook(
                messageBus,
                toolUseId,
                canonicalName,
                toolInput,
                errorMessage,
                false,
                signal,
                this.config.getApprovalMode(),
                callId,
                elapsedExecutionMs(),
                this.hookOwners.get(callId),
              ),
            this.postToolUseFailureEndMeta,
            { promptId: scheduledCall.request.prompt_id, callId },
          );
          if (cancelIfFinished(cancelMessage)) return;
          if (failureHookResult.endsTurn) {
            this.hookStopReasons.set(
              callId,
              failureHookResult.stopReason || 'No reason provided',
            );
          }

          // Append additional context from hook if provided
          if (
            failureHookResult.additionalContext &&
            !this.keepFailureContextForParent(
              callId,
              failureHookResult.additionalContext,
            )
          ) {
            exceptionErrorMessage += `\n\n${failureHookResult.additionalContext}`;
          }
          failureHookArtifacts = failureHookResult.artifacts;
        }
        if (signal.aborted && !executionTimedOut) {
          const cancelledResponse = createCancelledResponse(
            scheduledCall.request,
            // The abort landed while the failure hook was running; the
            // tool's own outcome is still what `executionThrew` says.
            executionThrew
              ? cancelledBeforeCompletionMessage(signal)
              : cancelledAfterCompletionMessage(signal),
            executionStatus,
            failureHookArtifacts,
          );
          observeProducerOutput(cancelledResponse, true);
          this.setStatusInternal(callId, 'cancelled', cancelledResponse);
          setToolSpanCancelled(span);
          return;
        }
        const errorResponse = createErrorResponse(
          scheduledCall.request,
          executionError instanceof Error
            ? new Error(exceptionErrorMessage)
            : new Error(String(executionError)),
          exceptionErrorType,
          executionStatus,
          failureHookArtifacts,
        );
        // A throw raised after the producer already settled replaces its
        // outcome: the error body is not a derivation of the tool output, so
        // it must not inherit the producer's raw size or budget attribution.
        observeProducerOutput(errorResponse, true);
        this.setStatusInternal(callId, 'error', errorResponse);
        applyExecutionErrorToolSpanStatus(span, exceptionErrorType);
      }
    } finally {
      for (const release of pendingRules) release();
      if (preDispatched && !preDispatchedCommitted) {
        preDispatched.discardFileReadCache();
      }
      removeParentAbortForward?.();
      sleepInhibitorHandle.release();
    }
  }

  private checkAndNotifyCompletion(): Promise<void> {
    const completion = this.finalizeCompletedToolCalls();
    this.schedulerOptions.trackToolSettlement?.(completion);
    return completion;
  }

  private async finalizeCompletedToolCalls(): Promise<void> {
    const allCallsAreTerminal = this.toolCalls.every(
      (call) =>
        call.status === 'success' ||
        call.status === 'error' ||
        call.status === 'cancelled',
    );

    if (this.toolCalls.length > 0 && allCallsAreTerminal) {
      let completedCalls = this.toolCalls.map(
        this.autoReviews.project,
      ) as CompletedToolCall[];
      const provenanceByCall = new Map(
        completedCalls.map((call) => [
          call.request.callId,
          call.response.responseParts
            .map(getToolOutputProvenance)
            .find(Boolean),
        ]),
      );
      this.toolCalls = [];
      this.isFinalizingToolCalls = true;
      const batch = this.activeRequest;
      // Captured before PostToolBatch, which can rewrite a cancelled call
      // into an error; a cancelled call never delivers PreToolUse context.
      const preToolUseContextCallIds = new Set(
        completedCalls
          .filter((call) => call.status !== 'cancelled')
          .map((call) => call.request.callId),
      );
      const callSignals = new Map(
        completedCalls.map((call) => [
          call.request.callId,
          this.callIdToPostToolBatchSignal.get(call.request.callId),
        ]),
      );
      const batchSignal = completedCalls
        .map((call) =>
          this.callIdToPostToolBatchSignal.get(call.request.callId),
        )
        .find((candidate): candidate is AbortSignal => !!candidate);
      for (const call of completedCalls) {
        this.callIdToPostToolBatchSignal.delete(call.request.callId);
      }

      let messageBus: MessageBus | undefined;
      try {
        messageBus = this.postToolBatchEnabledForBatch
          ? this.config.getMessageBus()
          : undefined;
      } catch (error) {
        debugLogger.warn(
          `PostToolBatch hook setup failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      try {
        const releases = completedCalls.flatMap((call) => {
          const pending = this.invocationReleases.get(call.request.callId);
          this.invocationReleases.delete(call.request.callId);
          return pending ? [pending] : [];
        });
        if (releases.length > 0) await Promise.all(releases);
        const batchBudget = this.config.getToolOutputBatchBudget?.();
        if (
          messageBus &&
          batchBudget !== undefined &&
          Number.isFinite(batchBudget)
        ) {
          completedCalls = await this.applyBatchOutputBudget(completedCalls);
        }

        if (messageBus && !this.schedulerOptions.isFinished?.()) {
          const batchToolCalls = completedCalls.map(toPostToolBatchToolCall);
          const permissionMode = this.config.getApprovalMode();
          const fireBatchHook = () =>
            this.withHookSpan(
              { hookEvent: 'PostToolBatch', toolName: 'batch' },
              () =>
                firePostToolBatchHook(
                  messageBus,
                  batchToolCalls,
                  permissionMode,
                  batchSignal,
                  this.hookOwners.get(completedCalls[0]?.request.callId),
                ),
              (r) =>
                r.hookError
                  ? {
                      success: false,
                      error: r.hookError,
                      shouldStop: false,
                      postBatchStop: false,
                    }
                  : {
                      success: true,
                      shouldStop: r.shouldStop || r.endsTurn === true,
                      hasAdditionalContext: !!r.additionalContext,
                      hasArtifacts: !!r.artifacts?.length,
                      blockType:
                        r.shouldStop || r.endsTurn ? 'stop' : undefined,
                      postBatchStop: r.shouldStop || r.endsTurn === true,
                      postBatchStopReason:
                        r.shouldStop || r.endsTurn
                          ? r.stopReason || 'no reason given'
                          : undefined,
                    },
            );
          const batchParentSpan = this.postToolBatchSpanCallId
            ? this.toolSpans.get(this.postToolBatchSpanCallId)
            : undefined;
          const runBatchHook = () =>
            batchParentSpan
              ? runInToolSpanContext(batchParentSpan, fireBatchHook)
              : fireBatchHook();
          const hookTimingSink = this.batchHookTimingSink;
          const owner = completedCalls[0]?.request;
          let batchHookResult: Awaited<ReturnType<typeof fireBatchHook>>;
          if (hookTimingSink && owner) {
            const hookStartedAt = Date.now();
            const apiRanges: ToolTimeRange[] = [];
            try {
              // Batch finalization can outlive the last child's timing scope.
              batchHookResult = await runWithToolApiTiming(
                this.config.getSessionId(),
                apiRanges,
                { prompt_id: owner.prompt_id, call_id: owner.callId },
                runBatchHook,
              );
            } finally {
              hookTimingSink(
                completedCalls,
                [hookStartedAt, Date.now()],
                apiRanges,
              );
            }
          } else {
            batchHookResult = await runBatchHook();
          }

          // Order matters: stop replaces the last response, so append
          // additionalContext only after the stop decision is applied.
          if (batchHookResult.shouldStop) {
            const stopMessage =
              batchHookResult.stopReason ||
              'Execution stopped by PostToolBatch hook';
            debugLogger.info(
              `PostToolBatch hook stopped batch (${completedCalls.length} calls): ${
                batchHookResult.stopReason || 'no reason given'
              }`,
            );
            completedCalls = withPostToolBatchStop(completedCalls, stopMessage);
            const stoppedCall = completedCalls.at(-1);
            if (stoppedCall)
              provenanceByCall.delete(stoppedCall.request.callId);
            const stoppedSpan = stoppedCall
              ? this.toolSpans.get(stoppedCall.request.callId)
              : undefined;
            if (stoppedSpan) {
              setToolSpanFailure(
                stoppedSpan,
                TOOL_FAILURE_KIND_POST_HOOK_STOPPED,
                stopMessage,
              );
            } else {
              // Known gap: on a mixed batch the stopped call (last completed)
              // can differ from the deferred-span call (last validating), so
              // post_hook_stopped has no span to attach to.
              debugLogger.debug(
                `PostToolBatch stop: no tool span for stopped call ${stoppedCall?.request.callId}; post_hook_stopped not recorded`,
              );
            }
          }

          const lastCallId = completedCalls.at(-1)?.request.callId;
          if (
            batchHookResult.endsTurn &&
            lastCallId !== undefined &&
            !completedCalls.some(({ request }) =>
              this.hookStopReasons.has(request.callId),
            )
          ) {
            this.hookStopReasons.set(
              lastCallId,
              batchHookResult.stopReason || 'No reason provided',
            );
          }

          completedCalls = withPostToolBatchAdditionalContext(
            completedCalls,
            batchHookResult.additionalContext,
          );
          completedCalls = withPostToolBatchArtifacts(
            completedCalls,
            batchHookResult.artifacts,
          );
        }
        completedCalls = completedCalls.map((call) => {
          const hookStopReason = this.hookStopReasons.get(call.request.callId);
          return hookStopReason === undefined
            ? call
            : { ...call, response: { ...call.response, hookStopReason } };
        });

        const { beforeHookContexts } = this.schedulerOptions;
        if (beforeHookContexts) await beforeHookContexts();
        // After PostToolBatch so a batch stop cannot erase it, and before the
        // final budget so the batch/send caps still bound it. A call whose
        // turn is aborted before its result is recorded keeps its output but
        // not the context.
        const isAborted = (callId: string) =>
          callSignals.get(callId)?.aborted === true;
        const hookContexts = this.takeHookContexts(
          completedCalls,
          (callId) =>
            preToolUseContextCallIds.has(callId) && !isAborted(callId),
        );
        completedCalls = completedCalls.map((call) => {
          const provenance = provenanceByCall.get(call.request.callId);
          return provenance
            ? {
                ...call,
                response: {
                  ...call.response,
                  // The provenance stamp spreads each part, which drops the
                  // non-enumerable recovery handle, so re-attach it last.
                  responseParts: attachToolOutputRecovery(
                    attachToolOutputProvenance(
                      call.response.responseParts,
                      provenance,
                    ),
                    call.response.responseParts
                      .map(getToolOutputRecovery)
                      .find(Boolean) ?? {},
                  ),
                },
              }
            : call;
        });
        const withoutHookContext = completedCalls;

        // Hooks may replace responses or append context, so enforce the same
        // final invariant again after PostToolBatch.
        completedCalls = await this.applyBatchOutputBudget(
          appendHookContexts(withoutHookContext, hookContexts),
        );
        // The budget can await persistence. If a call's turn was aborted
        // meanwhile, redo the budget without that call's context rather than
        // cutting it out of already-budgeted text.
        while ([...hookContexts.keys()].some(isAborted)) {
          for (const callId of [...hookContexts.keys()]) {
            if (isAborted(callId)) hookContexts.delete(callId);
          }
          completedCalls = await this.applyBatchOutputBudget(
            appendHookContexts(withoutHookContext, hookContexts),
          );
        }

        if (batchSignal?.aborted && this.pendingNestedTools.size > 0) {
          const ownPending = [...this.pendingNestedTools]
            .filter(([, owner]) => owner === batch)
            .map(([pending]) => pending);
          if (ownPending.length > 0) await Promise.allSettled(ownPending);
          // An earlier exec can leave an aborted child in a hook. Detach
          // those children so they can't hold this batch's completed results
          // or block the next batch's nested calls.
          if (this.pendingNestedTools.size > 0) {
            this.pendingNestedTools.clear();
            this.nestedToolScheduler = undefined;
            this.nestedToolCalls = [];
          }
        }

        for (const call of completedCalls) {
          this.finalizeToolSpan(call.request.callId, true);
        }

        // A cancelled batch can settle after /clear rotates this Config.
        const ownsTelemetry =
          this.activeSessionId === this.config.getSessionId();
        const batchApiRanges = completedCalls.flatMap(
          ({ request }) =>
            this.toolApiTimings.get(request.callId)?.ranges ?? [],
        );
        const pendingNotifications = completedCalls.flatMap(({ request }) => {
          const notification = this.toolApiTimings.get(
            request.callId,
          )?.notification;
          return notification?.pending ? [notification] : [];
        });
        for (const call of completedCalls) {
          const provenance =
            call.response.responseParts
              .map(getToolOutputProvenance)
              .find(Boolean) ?? provenanceByCall.get(call.request.callId);
          // Read the recovery handle before the provenance spread drops it.
          const recovery =
            call.response.responseParts
              .map(getToolOutputRecovery)
              .find(Boolean) ?? {};
          call.response.responseParts = attachToolOutputRecovery(
            attachToolOutputProvenance(
              call.response.responseParts,
              provenance ?? {
                ...(call.response.approvalRequired && {
                  approvalRequired: true as const,
                }),
                callId: call.request.callId,
                toolName: getModelFacingToolName(call.request),
                promptId: call.request.prompt_id,
                toolType:
                  call.tool instanceof DiscoveredMCPTool ? 'mcp' : 'native',
              },
            ),
            recovery,
          );
          this.runtimeContentGeneratorViews.delete(call.request.callId);
          const timing = this.codeModeTimings.get(call.request);
          this.codeModeTimings.delete(call.request);
          const apiTiming = this.toolApiTimings.get(call.request.callId);
          const apiRanges = apiTiming?.ranges ?? [];
          // A call its owner refused to launch never ran.
          if (
            !this.launchRefusedCallIds.delete(call.request.callId) &&
            ownsTelemetry
          ) {
            const event = new ToolCallEvent(call, this.config);
            // A cancelled parent can publish before a child that still owns
            // an overlapping interval. Leave those calls unclassified.
            if (
              timing?.endTime !== undefined &&
              timing.pending === 0 &&
              event.started_at_ms !== undefined
            ) {
              Object.assign(
                event,
                timing.children.finish(
                  event.function_name,
                  [
                    event.started_at_ms,
                    event.started_at_ms + event.duration_ms,
                  ],
                  [timing.startTime, timing.endTime],
                  apiRanges,
                  apiTiming?.notification,
                  timing.unallocated,
                ),
              );
            } else if (event.started_at_ms !== undefined) {
              const end = event.started_at_ms + event.duration_ms;
              const callRange: ToolTimeRange = [event.started_at_ms, end];
              // A tool can wait for its siblings' hooks and approvals.
              const queuedUntil = apiTiming?.executionStartedAt ?? end;
              const countedRanges = [
                ...apiRanges,
                ...batchApiRanges
                  .filter(([start]) => start < queuedUntil)
                  .map(
                    ([start, end]): ToolTimeRange => [
                      start,
                      Math.min(end, queuedUntil),
                    ],
                  ),
              ];
              const overlap = getToolApiDurationOverlap(
                event.function_name,
                callRange,
                countedRanges,
              );
              if (overlap !== undefined) event.duration_overlap_ms = overlap;
              if (pendingNotifications.length > 0) {
                // Share the call's interval union across late notifications.
                const finalized = new FinalizedToolApiTiming(
                  event.function_name,
                  callRange,
                  countedRanges,
                  overlap,
                );
                for (const notification of pendingNotifications) {
                  notification.trackTool(
                    finalized,
                    notification === apiTiming?.notification
                      ? undefined
                      : queuedUntil,
                  );
                }
              }
            }
            logToolCall(this.config, event);
            this.toolTimingSink?.(event, apiRanges, apiTiming?.notification);
          }
        }

        if (!this.schedulerOptions.isFinished?.()) {
          this.recordToolResults(completedCalls);
        }

        // Notify observers that the display list is empty before awaiting the
        // completion callback: the TUI commits the finalized tool_group to
        // history inside that callback, which may await the entire next model
        // turn (#9121). Deferring this notify to the finally block pinned the
        // completed group at the bottom of the virtualized list until the
        // next tool call arrived (#9420). Placed immediately before the
        // callback (no await in between) so the clear and the history commit
        // land in the same React render.
        this.turnTiming.completeBatch(completedCalls);
        this.notifyToolCallsUpdate();
        if (this.onAllToolCallsComplete) {
          await this.onAllToolCallsComplete(completedCalls);
        }
      } finally {
        try {
          this.turnTiming.abortBatch();
          // Completion callbacks and output-budget transforms are external
          // failure points. Never leave the one span deliberately deferred
          // for PostToolBatch open when one of them throws.
          for (const call of completedCalls) {
            this.hookOwners.delete(call.request.callId);
            this.toolApiTimings.delete(call.request.callId);
            this.preToolUseContexts.delete(call.request.callId);
            this.hookStopReasons.delete(call.request.callId);
            this.nestedHookContexts.delete(call.request.callId);
            this.failureContextsForParent.delete(call.request.callId);
            this.finalizeToolSpan(call.request.callId, true);
          }
          this.postToolBatchEnabledForBatch = false;
          this.postToolBatchSpanCallId = undefined;
          this.notifyToolCallsUpdate();
        } finally {
          this.isFinalizingToolCalls = false;
          this.drainRequestQueueIfIdle();
        }
      }
    }
  }

  private async maybePersistLargeToolResult(
    callId: string,
    toolName: string,
    content: PartListUnion,
    outputBudgetApplied: boolean,
    promptId?: string,
  ): Promise<{
    content: PartListUnion;
    persistedOutputFiles?: string[];
  }> {
    // The producer already sized this body. This gate sits below some per-tool
    // budgets, so applying it too would decide that window under a second
    // policy.
    if (outputBudgetApplied || this.schedulerOptions.isFinished?.()) {
      return { content };
    }
    if (GATE_EXEMPT_TOOLS.has(canonicalToolName(toolName))) return { content };

    const text = extractTextFromPartListUnion(content);
    if (
      !text ||
      (canonicalToolName(toolName) !== ToolNames.WEB_FETCH &&
        isAlreadyTruncated(text))
    )
      return { content };

    const gateThreshold =
      this.config.getTruncateToolOutputThreshold() + GATE_HEADROOM;
    if (text.length <= gateThreshold) return { content };

    const result = await persistAndTruncateToolResult(
      callId,
      toolName,
      text,
      this.config,
      promptId,
    );

    const returnedContent: PartListUnion = Array.isArray(content)
      ? [
          { text: result.content },
          ...content.filter(
            (part) =>
              typeof part !== 'string' && (part.inlineData || part.fileData),
          ),
        ]
      : result.content;
    const before = measureToolOutput(content, this.config);
    const after = measureToolOutput(returnedContent, this.config);
    logToolResultSize(
      this.config,
      new ToolResultSizeEvent(
        toolName,
        toolName.startsWith('mcp__') ? 'mcp' : 'native',
        'persistence',
        before.chars,
        after.chars,
        before.estimatedTokens,
        after.estimatedTokens,
        result.content !== text,
        gateThreshold,
        this.config.isTruncateToolOutputThresholdExplicit?.()
          ? 'explicit'
          : 'global',
        callId,
        promptId,
      ),
    );

    if (result.outputFile) {
      debugLogger.debug(
        `Persisted ${toolName} result (${result.bytesWritten} bytes) to ${result.outputFile}`,
      );
    }

    return {
      content: returnedContent,
      persistedOutputFiles: result.outputFile ? [result.outputFile] : [],
    };
  }

  /**
   * On a code-mode nested scheduler, keeps PostToolUseFailure context for the
   * parent exec result instead of the error handed to the script. Returns
   * false on a top-level scheduler, which keeps appending it to the error.
   */
  private keepFailureContextForParent(
    callId: string,
    context: string,
  ): boolean {
    if (!this.hookContextSink) return false;
    this.failureContextsForParent.set(callId, context);
    return true;
  }

  /**
   * Takes (and clears) each call's stored hook context — PreToolUse, plus
   * nested exec calls' context — and returns the bounded text for the
   * deliverable ones. A nested scheduler hands it to its parent instead.
   */
  private takeHookContexts(
    completedCalls: CompletedToolCall[],
    isDeliverable: (callId: string) => boolean,
  ): Map<string, string> {
    const contexts = new Map<string, string>();
    if (
      this.preToolUseContexts.size === 0 &&
      this.nestedHookContexts.size === 0 &&
      this.failureContextsForParent.size === 0
    ) {
      return contexts;
    }
    const maxChars = this.config.getTruncateToolOutputThreshold();
    for (const call of completedCalls) {
      const callId = call.request.callId;
      const segments = [
        this.preToolUseContexts.get(callId),
        this.failureContextsForParent.get(callId),
        ...(this.nestedHookContexts.get(callId) ?? []),
      ];
      this.preToolUseContexts.delete(callId);
      this.failureContextsForParent.delete(callId);
      this.nestedHookContexts.delete(callId);
      if (!segments.some(Boolean) || !isDeliverable(callId)) continue;
      const context = boundToolHookContext(segments, maxChars);
      if (!context) continue;
      if (this.hookContextSink) {
        this.hookContextSink(call.request, context);
      } else {
        contexts.set(callId, context);
      }
    }
    return contexts;
  }

  private async applyBatchOutputBudget(
    completedCalls: CompletedToolCall[],
  ): Promise<CompletedToolCall[]> {
    const { isFinished } = this.schedulerOptions;
    if (isFinished?.()) return completedCalls;
    const budget =
      this.config.getToolOutputBatchBudget?.() ?? Number.POSITIVE_INFINITY;
    const observeFinalizerBoundary = isToolResultBoundaryDiagnosticsEnabled();
    if (
      (!Number.isFinite(budget) || budget <= 0) &&
      !observeFinalizerBoundary
    ) {
      return completedCalls;
    }
    const finalized = await finalizeToolResponses(
      this.config,
      completedCalls.map((call) => ({
        callId: call.request.callId,
        toolName: call.request.name,
        responseParts: call.response.responseParts,
        persistedOutputFiles: call.response.persistedOutputFiles,
        artifacts: call.response.artifacts,
      })),
      new Map(
        completedCalls.map((call) => [
          call.request.callId,
          call.request.prompt_id,
        ]),
      ),
      observeFinalizerBoundary,
      observeFinalizerBoundary,
      undefined,
      undefined,
      undefined,
      undefined,
      isFinished,
    );
    if (isFinished?.()) return completedCalls;

    return completedCalls.map((call, index) => ({
      ...call,
      response: {
        ...call.response,
        responseParts: finalized[index].responseParts,
        persistedOutputFiles: finalized[index].persistedOutputFiles,
        contentLength: toolResponseTextLength(finalized[index].responseParts),
      },
    }));
  }

  private recordToolResults(completedCalls: CompletedToolCall[]): void {
    for (const call of completedCalls) {
      const nested = call.request.source === 'code_mode';
      // Aggregate owners record the outer exec only. Its script can discard
      // or rewrite nested output, so Goal facts need their original records.
      const recorder =
        this.chatRecordingService ??
        (nested && call.request.goalContext
          ? this.config.getChatRecordingService()
          : undefined);
      if (!recorder) continue;
      const result = {
        callId: call.request.callId,
        status: call.status,
        executionStatus: call.response.executionStatus,
        resultDisplay: call.response.resultDisplay,
        persistedOutputFiles: call.response.persistedOutputFiles,
        artifacts: call.response.artifacts,
        ...(call.response.visionBridgeNotice !== undefined
          ? { visionBridgeNotice: call.response.visionBridgeNotice }
          : {}),
        error: call.response.error,
        errorType: call.response.errorType,
      };
      const goalProvenance = goalToolResultProvenance(
        call.request,
        call.response.responseParts,
      );
      const options = nested
        ? { ...goalProvenance, ...codeModeToolResultStamp() }
        : goalProvenance;
      recorder.recordToolResult(
        call.response.responseParts,
        result,
        ...(options ? ([options] as const) : ([] as const)),
      );
    }
  }

  private notifyToolCallsUpdate(): void {
    if (!this.onToolCallsUpdate) {
      return;
    }
    try {
      this.onToolCallsUpdate([
        ...this.toolCalls.map(this.autoReviews.project),
        ...this.nestedToolCalls,
      ]);
    } catch (error) {
      debugLogger.error(
        `Tool call update observer failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private setToolCallOutcome(
    callId: string,
    outcome: ToolConfirmationOutcome,
    source?: ToolApprovalSource,
  ) {
    this.toolCalls = this.toolCalls.map((call) => {
      if (call.request.callId !== callId) return call;
      return {
        ...call,
        outcome,
      };
    });
    const toolSpan = this.toolSpans.get(callId);
    if (toolSpan) {
      const mapped =
        source === 'auto' || source === 'policy'
          ? 'auto_approved'
          : mapConfirmationOutcomeToApproval(outcome);
      setToolSpanApproval(toolSpan, mapped, source);
    }
  }

  private async autoApproveCompatiblePendingTools(
    signal: AbortSignal,
    triggeringCallId: string,
    isActive: () => boolean,
  ): Promise<void> {
    const pendingTools = this.toolCalls.filter(
      (call) =>
        call.status === 'awaiting_approval' &&
        call.request.callId !== triggeringCallId &&
        (!('hideAlwaysAllow' in call.confirmationDetails) ||
          call.confirmationDetails.hideAlwaysAllow !== true) &&
        // A PreToolUse 'ask' must NOT be auto-approved as a side effect of
        // approving a sibling: the hook explicitly requested confirmation of
        // this call.
        !this.preToolUseAsks.has(call.request.callId),
    ) as WaitingToolCall[];

    for (const pendingTool of pendingTools) {
      let pendingReview: AutoApprovalReview | undefined;
      try {
        if (!isActive()) return;
        if (!this.toolCalls.includes(pendingTool)) continue;
        if (
          this.cancelPreExecutionIfAborted(pendingTool.request.callId, signal)
        ) {
          continue;
        }
        // Re-run L3→L4 to see if the tool can now be auto-approved
        const toolParams = pendingTool.invocation.params as Record<
          string,
          unknown
        >;
        const flowResult = await runInRequestGoalContext(
          pendingTool.request,
          () =>
            evaluatePermissionFlow(
              this.config,
              pendingTool.invocation,
              pendingTool.request.name,
              toolParams,
              signal,
            ),
        );
        if (!isActive()) return;
        if (!this.toolCalls.includes(pendingTool)) continue;
        if (
          this.cancelPreExecutionIfAborted(pendingTool.request.callId, signal)
        ) {
          continue;
        }
        const {
          finalPermission,
          pmExplicitAllow,
          pmCtx,
          requiresUserInteraction,
        } = flowResult;

        if (requiresUserInteraction) {
          continue;
        }

        // Preserve this contract for future invocation implementations.
        // Named-workspace confirmations are excluded by hideAlwaysAllow above.
        const autoAllow =
          finalPermission === 'allow' &&
          getToolApprovalMode(
            this.config,
            pendingTool.request.name,
            flowResult,
          ) === ApprovalMode.AUTO;
        const forceAutoReviewForAllow =
          autoAllow &&
          (await shouldRequireAutoModeReviewForAllow(
            pendingTool.invocation,
            pmCtx,
            pendingTool.request.name,
            this.config,
            pmExplicitAllow,
          ));
        if (!isActive()) return;
        if (!this.toolCalls.includes(pendingTool)) continue;
        if (
          this.cancelPreExecutionIfAborted(pendingTool.request.callId, signal)
        ) {
          continue;
        }

        if (forceAutoReviewForAllow) {
          debugLogger.info(
            `Auto mode: pending L4 allow requires AUTO review for ${pendingTool.request.name}`,
          );
          const approvalModeRevision = this.config.getApprovalModeRevision();
          const { actionFingerprint, denialState, decision, review } =
            await this.evaluateCallInAutoMode(pendingTool, flowResult, signal);
          pendingReview = review;
          // Concurrent sibling approvals or a mode reset can change the review state while waiting.
          const isCurrentReview = () =>
            this.toolCalls.includes(pendingTool) &&
            this.autoReviews.isCurrent(pendingTool.request, review) &&
            !isStalePlanRead(this.config, flowResult) &&
            this.config.getApprovalModeRevision() === approvalModeRevision;
          if (!isActive()) return;
          if (!isCurrentReview()) continue;
          if (
            this.cancelPreExecutionIfAborted(pendingTool.request.callId, signal)
          ) {
            continue;
          }

          const resolved = resolveAutoModeDecision(
            decision,
            denialState,
            actionFingerprint,
          );
          const outcome = await runPermissionDeniedHooks(
            this.config,
            decision,
            resolved.outcome,
            pendingTool.request.callId,
            (reason) =>
              this.withToolApiTiming(pendingTool.request, async () =>
                runInRequestGoalContext(pendingTool.request, () =>
                  runWithHookExecutionOwner(
                    this.hookOwners.get(pendingTool.request.callId),
                    () =>
                      this.config
                        .getHookSystem?.()
                        ?.firePermissionDeniedEvent(
                          pendingTool.request.name,
                          toolParams,
                          pendingTool.request.callId,
                          reason,
                          signal,
                          pendingTool.request.callId,
                        ),
                  ),
                ),
              ),
          );
          if (!isActive()) return;
          if (!isCurrentReview()) continue;
          if (
            this.cancelPreExecutionIfAborted(pendingTool.request.callId, signal)
          ) {
            continue;
          }
          if (resolved.denialState !== undefined) {
            this.config.setAutoModeDenialState(resolved.denialState);
          }
          review?.finish(decision, outcome);
          switch (outcome.kind) {
            case 'approved':
              this.setToolCallOutcome(
                pendingTool.request.callId,
                ToolConfirmationOutcome.ProceedAlways,
              );
              this.setStatusInternal(pendingTool.request.callId, 'scheduled');
              this.finalizeBlockedSpan(
                pendingTool.request.callId,
                'auto_approved',
                'auto',
              );
              break;
            case 'blocked': {
              this.setStatusInternal(
                pendingTool.request.callId,
                'error',
                createErrorResponse(
                  pendingTool.request,
                  new Error(outcome.errorMessage),
                  ToolErrorType.EXECUTION_DENIED,
                  'not_started',
                ),
              );
              this.finalizeBlockedSpan(
                pendingTool.request.callId,
                'error',
                'auto',
              );
              const toolSpan = this.toolSpans.get(pendingTool.request.callId);
              if (toolSpan) {
                setToolSpanApproval(toolSpan, 'denied', 'auto');
                setToolSpanFailure(
                  toolSpan,
                  TOOL_FAILURE_KIND_PERMISSION_DENIED,
                  TOOL_SPAN_STATUS_PERMISSION_DENIED,
                );
                this.finalizeToolSpan(pendingTool.request.callId);
              }
              break;
            }
            case 'fallback':
              if (
                isDenialFallbackReason(outcome.reason) ||
                outcome.reason === 'classifier_unavailable'
              ) {
                this.autoModeFallbackCallIds.add(pendingTool.request.callId);
                debugLogger.warn(
                  `Auto mode fallback for pending tool (${outcome.reason}): consecutiveBlock=${denialState.consecutiveBlock}, consecutiveUnavailable=${denialState.consecutiveUnavailable}`,
                );
              } else if (
                outcome.reason === 'external_write' ||
                outcome.reason === 'external_read' ||
                outcome.reason === 'external_directory'
              ) {
                debugLogger.warn(
                  `Auto mode fallback to manual approval (${outcome.reason}): target outside workspace.`,
                );
              }

              if (
                outcome.message &&
                (isDenialFallbackReason(outcome.reason) ||
                  outcome.reason === 'classifier_unavailable' ||
                  outcome.reason === 'external_write' ||
                  outcome.reason === 'external_read' ||
                  outcome.reason === 'external_directory' ||
                  (outcome.requiresHumanDecision === true &&
                    outcome.reason === 'safety_check'))
              ) {
                this.setStatusInternal(
                  pendingTool.request.callId,
                  'awaiting_approval',
                  decorateAutoModeFallbackConfirmation(
                    pendingTool.confirmationDetails,
                    outcome.reason,
                    outcome.message,
                    outcome.detail,
                    this.config.getApprovalMode(),
                  ),
                );
              }
              break;
            default: {
              const _exhaustive: never = outcome;
              void _exhaustive;
            }
          }
          if (
            outcome.kind === 'approved' ||
            outcome.kind === 'blocked' ||
            outcome.kind === 'fallback'
          ) {
            continue;
          }
        }

        if (finalPermission === 'allow') {
          if (autoAllow)
            this.autoReviews.allow(pendingTool.request, pmExplicitAllow);
          this.setToolCallOutcome(
            pendingTool.request.callId,
            ToolConfirmationOutcome.ProceedAlways,
          );
          this.setStatusInternal(pendingTool.request.callId, 'scheduled');
          // Sister tool was waiting on the user but a sibling's
          // ProceedAlways* outcome auto-approved it. Close the blocked span
          // with auto_approved so the trace explains why this branch
          // skipped a manual decision (#3731 Phase 2).
          this.finalizeBlockedSpan(
            pendingTool.request.callId,
            'auto_approved',
            'auto',
          );
        }
      } catch (error) {
        if (!isActive()) return;
        if (!this.toolCalls.includes(pendingTool)) continue;
        if (
          this.cancelPreExecutionIfAborted(pendingTool.request.callId, signal)
        ) {
          continue;
        }
        debugLogger.error(
          `Error checking confirmation for tool ${pendingTool.request.callId}:`,
          error,
        );
        // Intentionally do NOT finalize the blocked span here: the tool
        // remains in `awaiting_approval` and the user can still respond.
        // Closing the span on a transient permission-flow error would
        // make the user's eventual decision a no-op (Map already cleared)
        // and the actual decision/source would be lost. If the user
        // never responds, the 30-min TTL in session-tracing.ts cleans
        // up the span (#4321 codex P3 review).
      } finally {
        pendingReview?.cancel();
      }
    }
  }
}
