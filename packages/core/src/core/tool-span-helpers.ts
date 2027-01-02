/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { SpanStatusCode, type Span } from '@opentelemetry/api';
import type { Config } from '../config/config.js';
import type { ToolCallRequestInfo } from './turn.js';
import { ToolErrorType, thrownToolErrorType } from '../tools/tool-error.js';
import {
  ToolConfirmationOutcome,
  type AnyDeclarativeTool,
  type ToolConfirmationPayload,
} from '../tools/tools.js';
import { DiscoveredMCPTool } from '../tools/mcp-tool.js';
import { PLAN_MODE_ENTRY_SIBLING_SKIP_MESSAGE } from './plan-mode-entry-policy.js';
import { safeSetStatus } from '../telemetry/tracer.js';
import {
  TOOL_FAILURE_KIND_ATTRIBUTE,
  TOOL_FAILURE_KIND_CANCELLED,
  TOOL_FAILURE_KIND_PERMISSION_DENIED,
  TOOL_FAILURE_KIND_PLAN_MODE_BLOCKED,
  TOOL_FAILURE_KIND_TIMEOUT,
  TOOL_FAILURE_KIND_TOOL_EXCEPTION,
  type ToolFailureKind,
} from '../telemetry/constants.js';
import {
  setToolSpanApproval,
  truncateSpanError,
  type ToolApprovalOutcome,
  type ToolApprovalSource,
  type ToolBlockedDecision,
  type ToolBlockedSource,
} from '../telemetry/session-tracing.js';

export const TOOL_SPAN_STATUS_PRE_HOOK_BLOCKED =
  'Tool execution blocked by hook';
export const TOOL_SPAN_STATUS_INVOCATION_GUARD_DENIED =
  'Tool execution blocked by host policy';
export const TOOL_SPAN_STATUS_POST_HOOK_STOPPED =
  'Tool execution stopped by hook';
export const TOOL_SPAN_STATUS_PERMISSION_DENIED = 'Permission denied for tool';
export const TOOL_SPAN_STATUS_PERMISSION_HOOK_DENIED =
  'Permission denied by permission_request hook';
export const TOOL_SPAN_STATUS_PLAN_MODE_BLOCKED =
  'Plan mode blocked a non-read-only tool call';
export const TOOL_SPAN_STATUS_NON_INTERACTIVE_DENIED =
  'Non-interactive mode declined permission';
export const TOOL_SPAN_STATUS_BACKGROUND_AGENT_DENIED =
  'Background agent cannot prompt for confirmation';
export const TOOL_SPAN_STATUS_TOOL_ERROR = 'Tool execution failed';
export const TOOL_SPAN_STATUS_TOOL_EXCEPTION =
  'Tool execution failed with exception';
export const TOOL_SPAN_STATUS_TOOL_CANCELLED =
  'Tool execution cancelled by user';
export const TOOL_SPAN_STATUS_TOOL_TIMEOUT = 'Tool execution timed out';

export function setToolSpanFailure(
  span: Span,
  failureKind: ToolFailureKind,
  message: string,
): void {
  try {
    span.setAttribute(TOOL_FAILURE_KIND_ATTRIBUTE, failureKind);
    span.setAttribute('error.type', failureKind);
    // Always write `success: false` so trace backends can filter tool
    // failures with the same query they use for llm_request spans —
    // mirrors the unconditional `success` attribute on llm_request.
    span.setAttribute('success', false);
  } catch {
    // OTel errors must not block the failure status update.
  }
  // Bound the status message size at this single ingress point so every
  // setToolSpanFailure caller is protected — multiple call sites pass
  // raw error.message which can be unbounded (#4321 review-5 wenshao
  // Suggestion). Static-constant callers see no change since their
  // messages are well under 1024 chars.
  safeSetStatus(span, {
    code: SpanStatusCode.ERROR,
    message: truncateSpanError(message),
  });
}

export function setToolSpanCancelled(span: Span): void {
  try {
    span.setAttribute(TOOL_FAILURE_KIND_ATTRIBUTE, TOOL_FAILURE_KIND_CANCELLED);
    span.setAttribute('success', false);
  } catch {
    // OTel errors must not block the cancellation status update.
  }
  safeSetStatus(span, {
    code: SpanStatusCode.UNSET,
  });
}

export function setToolSpanApprovalFailure(
  span: Span,
  outcome: ToolApprovalOutcome,
  source: ToolApprovalSource,
  failureKind: ToolFailureKind,
  message: string,
): void {
  setToolSpanApproval(span, outcome, source);
  setToolSpanFailure(span, failureKind, message);
}

export function mapConfirmationOutcomeToApproval(
  outcome: ToolConfirmationOutcome,
): ToolApprovalOutcome {
  switch (outcome) {
    case ToolConfirmationOutcome.ProceedOnce:
    case ToolConfirmationOutcome.ProceedOnceAndSwitchToDefault:
    case ToolConfirmationOutcome.RestorePrevious:
      return 'proceed_once';
    case ToolConfirmationOutcome.ProceedAlways:
    case ToolConfirmationOutcome.ProceedAlwaysServer:
    case ToolConfirmationOutcome.ProceedAlwaysTool:
    case ToolConfirmationOutcome.ProceedAlwaysProject:
    case ToolConfirmationOutcome.ProceedAlwaysUser:
      return 'proceed_always';
    case ToolConfirmationOutcome.ModifyWithEditor:
      return 'modify';
    case ToolConfirmationOutcome.Cancel:
    default:
      return 'cancel';
  }
}

export function mapConfirmationOutcomeToBlockedDecision(
  outcome: ToolConfirmationOutcome,
): ToolBlockedDecision {
  return outcome === ToolConfirmationOutcome.ProceedOnce ||
    outcome === ToolConfirmationOutcome.ProceedOnceAndSwitchToDefault ||
    outcome === ToolConfirmationOutcome.RestorePrevious
    ? 'proceed_once'
    : 'proceed_always';
}

/**
 * The decision and source for a call cancelled while it awaited approval.
 * An explicit Cancel takes precedence over a concurrent global abort, so
 * dashboards counting `decision: 'aborted'` aren't polluted by benign user
 * actions that race with shutdown. A Cancel the user did not choose is
 * recorded by its reason, from the system.
 */
export function mapCancelToBlockedDecision(
  outcome: ToolConfirmationOutcome,
  cancelReason: ToolConfirmationPayload['cancelReason'],
  source: ToolBlockedSource,
): { decision: ToolBlockedDecision; source: ToolBlockedSource } {
  if (outcome !== ToolConfirmationOutcome.Cancel) {
    return { decision: 'aborted', source: 'system' };
  }
  return cancelReason
    ? { decision: cancelReason, source: 'system' }
    : { decision: 'cancel', source };
}

export function buildSchedulerToolSpanAttrs(
  config: Config,
  reqInfo: ToolCallRequestInfo,
  canonicalName: string,
  tool?: AnyDeclarativeTool,
): Record<string, string | number | boolean> {
  const mcpIdentity =
    tool instanceof DiscoveredMCPTool
      ? {
          serverName: tool.serverName,
          serverToolName: tool.serverToolName,
        }
      : config.getToolRegistry?.()?.getMcpToolIdentity?.(canonicalName);
  return {
    'tool.call_id': reqInfo.callId,
    'gen_ai.tool.call.id': reqInfo.providerCallId ?? reqInfo.callId,
    call_id: reqInfo.callId,
    tool_name: canonicalName,
    'tool.type': mcpIdentity ? 'mcp' : 'native',
    ...(mcpIdentity
      ? {
          'mcp.server.name': mcpIdentity.serverName,
          'mcp.tool.name': mcpIdentity.serverToolName,
        }
      : {}),
    ...(reqInfo.parentCallId
      ? { 'tool.parent_call_id': reqInfo.parentCallId }
      : {}),
    ...(reqInfo.source ? { 'tool.source': reqInfo.source } : {}),
  };
}

/**
 * Finalizes status for calls that reached a terminal state before entering
 * permission evaluation (unknown tool, L1 deny, validation error, early cancel)
 * so every terminal call still exports a tool span with its owning prompt ID
 * and call ID.
 */
export function applyEarlyTerminalToolSpanStatus(
  span: Span,
  toolCall:
    | { status: 'cancelled' }
    | {
        status: 'error';
        response: { errorType?: ToolErrorType; error?: Error };
      },
): void {
  if (toolCall.status === 'cancelled') {
    setToolSpanApproval(span, 'aborted', 'system');
    setToolSpanCancelled(span);
    return;
  }
  const errorMessage =
    toolCall.response.error?.message ?? 'Tool call failed validation.';
  if (
    toolCall.response.errorType === ToolErrorType.EXECUTION_DENIED &&
    errorMessage === PLAN_MODE_ENTRY_SIBLING_SKIP_MESSAGE
  ) {
    setToolSpanFailure(span, TOOL_FAILURE_KIND_PLAN_MODE_BLOCKED, errorMessage);
    return;
  }
  if (toolCall.response.errorType === ToolErrorType.EXECUTION_DENIED) {
    setToolSpanApprovalFailure(
      span,
      'denied',
      'policy',
      TOOL_FAILURE_KIND_PERMISSION_DENIED,
      errorMessage,
    );
    return;
  }
  setToolSpanFailure(span, TOOL_FAILURE_KIND_TOOL_EXCEPTION, errorMessage);
}

/**
 * Finalizes status for a call whose permission or confirmation step threw: a
 * structured denial is a permission denial, anything else a system error.
 */
export function applyApprovalErrorToolSpanStatus(
  span: Span,
  error: unknown,
): void {
  const message = error instanceof Error ? error.message : String(error);
  if (thrownToolErrorType(error) === ToolErrorType.EXECUTION_DENIED) {
    setToolSpanApprovalFailure(
      span,
      'denied',
      'policy',
      TOOL_FAILURE_KIND_PERMISSION_DENIED,
      message,
    );
    return;
  }
  setToolSpanApprovalFailure(
    span,
    'error',
    'system',
    TOOL_FAILURE_KIND_TOOL_EXCEPTION,
    message,
  );
}

/**
 * Finalizes status for a call whose execution threw, keeping the approval it
 * already recorded: a structured denial or timeout keeps its own failure kind.
 */
export function applyExecutionErrorToolSpanStatus(
  span: Span,
  errorType: ToolErrorType,
): void {
  if (errorType === ToolErrorType.EXECUTION_DENIED) {
    setToolSpanFailure(
      span,
      TOOL_FAILURE_KIND_PERMISSION_DENIED,
      TOOL_SPAN_STATUS_PERMISSION_DENIED,
    );
  } else if (errorType === ToolErrorType.EXECUTION_TIMEOUT) {
    setToolSpanFailure(
      span,
      TOOL_FAILURE_KIND_TIMEOUT,
      TOOL_SPAN_STATUS_TOOL_TIMEOUT,
    );
  } else {
    setToolSpanFailure(
      span,
      TOOL_FAILURE_KIND_TOOL_EXCEPTION,
      TOOL_SPAN_STATUS_TOOL_EXCEPTION,
    );
  }
}
