/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { logToolCall } from '@qwen-code/qwen-code-core/telemetry/loggers.js';
import type {
  endToolSpan,
  startToolSpan,
  ToolApprovalOutcome,
  ToolApprovalSource,
} from '@qwen-code/qwen-code-core/telemetry/session-tracing.js';
import {
  TOOL_FAILURE_KIND_INVOCATION_GUARD_DENIED,
  TOOL_FAILURE_KIND_PERMISSION_DENIED,
  TOOL_FAILURE_KIND_PERMISSION_HOOK_DENIED,
  TOOL_FAILURE_KIND_PLAN_MODE_BLOCKED,
  TOOL_FAILURE_KIND_POST_HOOK_STOPPED,
  TOOL_FAILURE_KIND_PRE_HOOK_BLOCKED,
  TOOL_FAILURE_KIND_TIMEOUT,
  TOOL_FAILURE_KIND_TOOL_ERROR,
  TOOL_FAILURE_KIND_TOOL_EXCEPTION,
  type ToolFailureKind,
} from '@qwen-code/qwen-code-core/telemetry/constants.js';
import type { ToolExecutionStatus } from '@qwen-code/qwen-code-core/core/turn.js';
import { ToolErrorType } from '@qwen-code/qwen-code-core/tools/tool-error.js';
import { ToolConfirmationOutcome } from '@qwen-code/qwen-code-core/tools/tools.js';

type ActiveConfirmationOutcome = Exclude<
  ToolConfirmationOutcome,
  | ToolConfirmationOutcome.Cancel
  | ToolConfirmationOutcome.ProceedOnceAndSwitchToDefault
>;

export interface SessionToolSpanDeps {
  config: Config;
  callId: string;
  providerCallId: string;
  promptId: string;
  codeModeContext?: { parentCallId: string; source: 'code_mode' };
  startSpan: typeof startToolSpan;
  endSpan: typeof endToolSpan;
  recordToolCall: typeof logToolCall;
  canonicalToolName: (toolName: string) => string;
  isUnattendedRestorePermissionCancel: (reason: unknown) => boolean;
  debugLog: (message: string, error?: unknown) => void;
}

export interface SessionToolCallEventParams {
  toolName: string;
  args: Record<string, unknown>;
  getDurationFields: () => {
    duration_ms: number;
    started_at_ms: number;
    duration_overlap_ms?: number;
    duration_attributed_ms?: number;
  };
  status: 'success' | 'error' | 'cancelled';
  executionStatus: ToolExecutionStatus;
  success: boolean;
  error?: string;
  errorType?: ToolErrorType;
  toolType: 'native' | 'mcp';
  mcpServerName?: string;
}

export class SessionToolSpanState {
  private span: ReturnType<typeof startToolSpan> | undefined;
  private approvalOutcome: ToolApprovalOutcome | undefined;
  private approvalSource: ToolApprovalSource | undefined;
  private failureKind: ToolFailureKind | undefined;

  constructor(private readonly deps: SessionToolSpanDeps) {}

  start(params: {
    policyToolName: string;
    toolType: 'native' | 'mcp';
    description: string;
    mcpIdentity?: { serverName: string; serverToolName: string };
  }): ReturnType<typeof startToolSpan> {
    const span = this.deps.startSpan(
      params.policyToolName,
      {
        'tool.call_id': this.deps.callId,
        'gen_ai.tool.call.id': this.deps.providerCallId,
        // Dual-emit the legacy call_id/tool_name aliases like CoreToolScheduler
        // (coreToolScheduler.ts) so pre-Phase-2 dashboards keyed off call_id keep
        // matching daemon/ACP tool spans during the migration window.
        call_id: this.deps.callId,
        tool_name: params.policyToolName,
        'tool.type': params.toolType,
        ...(params.mcpIdentity
          ? {
              'mcp.server.name': params.mcpIdentity.serverName,
              'mcp.tool.name': params.mcpIdentity.serverToolName,
            }
          : {}),
        ...(this.deps.codeModeContext
          ? {
              'tool.parent_call_id': this.deps.codeModeContext.parentCallId,
              'tool.source': this.deps.codeModeContext.source,
            }
          : {}),
      },
      params.description,
      this.deps.promptId,
    );
    this.span = span;
    return span;
  }

  markPreHookBlocked(): void {
    this.approvalOutcome = 'denied';
    this.approvalSource = 'hook';
    this.failureKind = TOOL_FAILURE_KIND_PRE_HOOK_BLOCKED;
  }

  markAutoApproved(): void {
    this.approvalOutcome = 'auto_approved';
    this.approvalSource = 'auto';
  }

  markAutoBlocked(): void {
    this.approvalOutcome = 'denied';
    this.approvalSource = 'auto';
    this.failureKind = TOOL_FAILURE_KIND_PERMISSION_DENIED;
  }

  markPlanModeBlocked(): void {
    this.approvalOutcome = 'denied';
    this.approvalSource = 'policy';
    this.failureKind = TOOL_FAILURE_KIND_PLAN_MODE_BLOCKED;
  }

  markHookApproved(): void {
    this.approvalOutcome = 'proceed_once';
    this.approvalSource = 'hook';
  }

  markPermissionHookDenied(): void {
    this.approvalOutcome = 'denied';
    this.approvalSource = 'hook';
    this.failureKind = TOOL_FAILURE_KIND_PERMISSION_HOOK_DENIED;
  }

  markHostRefused(): void {
    this.approvalOutcome = 'denied';
    this.approvalSource = 'policy';
    this.failureKind = TOOL_FAILURE_KIND_PERMISSION_DENIED;
  }

  markUserCancelled(): void {
    this.approvalOutcome = 'cancel';
    this.approvalSource = 'user';
  }

  markInvocationGuardDenied(): void {
    this.approvalOutcome = 'denied';
    this.approvalSource = 'policy';
    this.failureKind = TOOL_FAILURE_KIND_INVOCATION_GUARD_DENIED;
  }

  markPostHookStopped(): void {
    this.failureKind = TOOL_FAILURE_KIND_POST_HOOK_STOPPED;
  }

  ensureApproval(source: 'policy' | 'auto'): void {
    if (!this.approvalOutcome) {
      this.approvalOutcome = 'auto_approved';
      this.approvalSource = source;
    }
  }

  recordCancelOutcome(cancelReason: unknown, aborted: boolean): void {
    if (cancelReason === 'timeout') {
      this.approvalOutcome = 'expired';
      this.approvalSource = 'system';
    } else if (
      this.deps.isUnattendedRestorePermissionCancel(cancelReason) ||
      aborted
    ) {
      this.approvalOutcome = 'aborted';
      this.approvalSource = 'system';
    } else {
      this.approvalOutcome = 'cancel';
      this.approvalSource = 'user';
    }
  }

  recordConfirmationOutcome(outcome: ActiveConfirmationOutcome): void {
    switch (outcome) {
      case ToolConfirmationOutcome.ProceedOnce:
      case ToolConfirmationOutcome.RestorePrevious:
        this.approvalOutcome = 'proceed_once';
        this.approvalSource = 'user';
        break;
      case ToolConfirmationOutcome.ProceedAlways:
      case ToolConfirmationOutcome.ProceedAlwaysProject:
      case ToolConfirmationOutcome.ProceedAlwaysUser:
      case ToolConfirmationOutcome.ProceedAlwaysServer:
      case ToolConfirmationOutcome.ProceedAlwaysTool:
        this.approvalOutcome = 'proceed_always';
        this.approvalSource = 'user';
        break;
      case ToolConfirmationOutcome.ModifyWithEditor:
        this.approvalOutcome = 'modify';
        this.approvalSource = 'user';
        break;
      default: {
        const resultOutcome: never = outcome;
        throw new Error(`Unexpected: ${resultOutcome}`);
      }
    }
  }

  recordExecutionError(isTimeout: boolean): void {
    this.failureKind ??= isTimeout
      ? TOOL_FAILURE_KIND_TIMEOUT
      : TOOL_FAILURE_KIND_TOOL_ERROR;
  }

  recordEarlyError(params: {
    error: Error;
    toolName: string;
    status: 'error' | 'cancelled';
    errorType: ToolErrorType | undefined;
    toolType: 'native' | 'mcp';
    mcpServerName?: string;
  }): void {
    if (params.status === 'cancelled' && !this.approvalOutcome) {
      this.approvalOutcome = 'aborted';
      this.approvalSource = 'system';
    } else if (
      params.status === 'error' &&
      params.errorType === ToolErrorType.EXECUTION_DENIED
    ) {
      this.approvalOutcome ??= 'denied';
      this.approvalSource ??= 'policy';
      this.failureKind ??= TOOL_FAILURE_KIND_PERMISSION_DENIED;
    } else if (
      params.status === 'error' &&
      params.errorType === ToolErrorType.EXECUTION_TIMEOUT
    ) {
      this.failureKind ??= TOOL_FAILURE_KIND_TIMEOUT;
    } else if (
      params.status === 'error' &&
      params.errorType === ToolErrorType.UNHANDLED_EXCEPTION
    ) {
      this.failureKind ??= TOOL_FAILURE_KIND_TOOL_EXCEPTION;
    } else if (params.status === 'error') {
      this.failureKind ??= TOOL_FAILURE_KIND_TOOL_ERROR;
    }

    if (this.span) return;

    const canonical = this.deps.canonicalToolName(params.toolName);
    const mcpIdentity = this.deps.config
      .getToolRegistry?.()
      ?.getMcpToolIdentity?.(canonical);
    const earlySpan = this.deps.startSpan(
      canonical,
      {
        'tool.call_id': this.deps.callId,
        'gen_ai.tool.call.id': this.deps.providerCallId,
        call_id: this.deps.callId,
        tool_name: canonical,
        'tool.type': mcpIdentity ? 'mcp' : params.toolType,
        ...(mcpIdentity
          ? {
              'mcp.server.name': mcpIdentity.serverName,
              'mcp.tool.name': mcpIdentity.serverToolName,
            }
          : params.mcpServerName
            ? { 'mcp.server.name': params.mcpServerName }
            : {}),
        ...(this.deps.codeModeContext
          ? {
              'tool.parent_call_id': this.deps.codeModeContext.parentCallId,
              'tool.source': this.deps.codeModeContext.source,
            }
          : {}),
      },
      undefined,
      this.deps.promptId,
    );
    this.deps.endSpan(earlySpan, {
      success: false,
      cancelled: params.status === 'cancelled',
      ...(params.status === 'error' ? { error: params.error.message } : {}),
      ...(this.failureKind ? { failureKind: this.failureKind } : {}),
      ...(this.approvalOutcome
        ? { approvalOutcome: this.approvalOutcome }
        : {}),
      ...(this.approvalSource ? { approvalSource: this.approvalSource } : {}),
    });
    this.span = earlySpan;
  }

  recordToolCallEvent(params: SessionToolCallEventParams): void {
    try {
      this.deps.recordToolCall(this.deps.config, {
        'event.name': 'tool_call',
        'event.timestamp': new Date().toISOString(),
        call_id: this.deps.callId,
        ...(this.deps.codeModeContext
          ? {
              parent_call_id: this.deps.codeModeContext.parentCallId,
              source: this.deps.codeModeContext.source,
            }
          : {}),
        prompt_id: this.deps.promptId,
        function_name: params.toolName,
        function_args: params.args,
        ...params.getDurationFields(),
        status: params.status,
        execution_status: params.executionStatus,
        success: params.success,
        ...(params.status === 'error'
          ? {
              error: params.error,
              error_type: params.errorType,
            }
          : {}),
        tool_type: params.toolType,
        mcp_server_name: params.mcpServerName,
      });
    } catch (telemetryError) {
      this.deps.debugLog(
        '[Session.runTool] Failed to record terminal tool telemetry',
        telemetryError,
      );
    }
  }

  end(
    span: ReturnType<typeof startToolSpan>,
    terminalStatus: 'success' | 'error' | 'cancelled' | undefined,
    spanError: string | undefined,
  ): void {
    if (terminalStatus === 'cancelled') {
      this.deps.endSpan(span, {
        success: false,
        cancelled: true,
        ...(this.approvalOutcome
          ? { approvalOutcome: this.approvalOutcome }
          : {}),
        ...(this.approvalSource ? { approvalSource: this.approvalSource } : {}),
      });
      return;
    }
    this.deps.endSpan(span, {
      success: terminalStatus === 'success',
      error: spanError,
      ...(terminalStatus !== 'success' && this.failureKind
        ? { failureKind: this.failureKind }
        : {}),
      ...(this.approvalOutcome
        ? { approvalOutcome: this.approvalOutcome }
        : {}),
      ...(this.approvalSource ? { approvalSource: this.approvalSource } : {}),
    });
  }
}
