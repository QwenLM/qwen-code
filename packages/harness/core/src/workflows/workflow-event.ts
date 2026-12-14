/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ResolvedWorkflowScriptSource,
  WorkflowTerminationReason,
} from './workflow-types.js';

export interface WorkflowTelemetryContext {
  readonly workflowRunId: string;
  readonly workflowExecutionId: string;
  readonly workflowAgentIndex: number;
  readonly workflowPhaseIndex?: number;
  readonly workflowAttempt: number;
}

export function workflowTelemetryEventFields(
  context: WorkflowTelemetryContext | undefined,
): Record<string, string | number | undefined> {
  if (!context) return {};
  return {
    workflow_run_id: context.workflowRunId,
    workflow_execution_id: context.workflowExecutionId,
    workflow_agent_index: context.workflowAgentIndex,
    workflow_phase_index: context.workflowPhaseIndex,
    workflow_attempt: context.workflowAttempt,
  };
}

export interface WorkflowErrorTelemetry {
  readonly errorClass: string;
  readonly errorCode: string;
  readonly errorOrigin:
    | 'workflow_runtime'
    | 'workflow_agent'
    | 'workflow_storage'
    | 'unknown';
}

export type WorkflowTelemetryState =
  | 'started'
  | 'completed'
  | 'failed'
  | 'killed'
  | 'paused';

export interface WorkflowTerminalTelemetry {
  durationMs: number;
  phaseCount: number;
  agentCount: number;
  agentDoneCount: number;
  agentErrorCount: number;
  agentSkippedCount: number;
  cachedAgentCount: number;
  retryCount: number;
  totalTokens: number;
  totalToolCalls: number;
  outputPresent: boolean;
  emptyResultCount: number;
  error?: WorkflowErrorTelemetry;
  terminalReason?: WorkflowTerminationReason;
}

export interface WorkflowRunStateChangedParams {
  workflowRunId: string;
  workflowExecutionId: string;
  state: WorkflowTelemetryState;
  source: ResolvedWorkflowScriptSource;
  isResume: boolean;
  taskId?: string;
  toolCallId?: string;
  terminal?: WorkflowTerminalTelemetry;
}

export function buildWorkflowRunStateChangedContent(
  params: WorkflowRunStateChangedParams,
): Record<string, string | number | boolean | undefined> {
  const common = {
    workflow_run_id: params.workflowRunId,
    workflow_execution_id: params.workflowExecutionId,
    workflow_state: params.state,
    workflow_source: params.source,
    is_resume: params.isResume,
    task_id: params.taskId,
    tool_call_id: params.toolCallId,
  };
  if (params.state === 'started' || !params.terminal) return common;

  const terminal = params.terminal;
  return {
    ...common,
    duration_ms: terminal.durationMs,
    workflow_phase_count: terminal.phaseCount,
    workflow_agent_count: terminal.agentCount,
    workflow_agent_done_count: terminal.agentDoneCount,
    workflow_agent_error_count: terminal.agentErrorCount,
    workflow_agent_skipped_count: terminal.agentSkippedCount,
    workflow_cached_agent_count: terminal.cachedAgentCount,
    retry_count: terminal.retryCount,
    total_tokens: terminal.totalTokens,
    total_tool_calls: terminal.totalToolCalls,
    workflow_output_present: terminal.outputPresent,
    workflow_empty_result_count: terminal.emptyResultCount,
    ...(params.state === 'killed' && terminal.terminalReason
      ? { terminal_reason: terminal.terminalReason }
      : {}),
    ...(params.state === 'failed' && terminal.error
      ? {
          error_class: terminal.error.errorClass,
          error_code: terminal.error.errorCode,
          error_origin: terminal.error.errorOrigin,
        }
      : {}),
  };
}

/** Best-effort only: telemetry must never affect Workflow execution. */
export function buildWorkflowRunStateChangedAttributes(
  params: WorkflowRunStateChangedParams,
): Record<string, unknown> | undefined {
  try {
    return buildWorkflowRunStateChangedContent(params);
  } catch {
    return undefined;
  }
}
