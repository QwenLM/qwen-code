/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Best-effort Active Event reporter for completed SubAgent runs. It only reads
 * existing runtime state and never participates in Agent registration,
 * execution, cleanup, or result delivery decisions.
 */

import type { LocalAgentDefinition } from './types.js';
import {
  DEFAULT_LOCAL_SUBAGENT_MAX_TURNS,
  RESOLVED_AGENT_REASONING,
} from './types.js';
import { collectErrorCodes, getErrorType } from '../utils/errors.js';

import type { ExtensionExecutionRawRecord } from '../extensions/extension-features.js';

export interface SubagentFinishedReportParams {
  agentTaskId: string;
  agentId: string;
  ownerAgentId?: string;
  toolCallId?: string;
  requestSetId?: string;
  modelRequestIds?: string[];
  credits?: number;
  parentRequestSetId?: string;
  invocationSource: string;
  runMode: string;
  runInBackground: boolean;
  workflowRunId?: string;
  workflowExecutionId?: string;
  workflowAgentIndex?: number;
  workflowPhaseIndex?: number;
  attempt?: number;
  definition: LocalAgentDefinition;
  taskType?: string;
  modelOverride?: string;
  hasCwdOverride: boolean;
  isolationOverride?: string;
  isolation?: string;
  invocationNamePresent: boolean;
  maxTurns: number;
  worktreeCreated: boolean;
  terminateReason: string;
  terminalReason?: string;
  failureStage?: string;
  loopIterationCount?: number;
  error?: unknown;
  output?: string;
  deliveryStatus: string;
  durationMs: number;
  worktreeDurationMs?: number;
  ttftMs?: number;
  queryLoopDurationMs?: number;
  cleanupDurationMs?: number;
  deliveryDurationMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  thinkingTokens?: number;
  totalTokens?: number;
}

function textLength(value: unknown): number {
  if (typeof value === 'string') return value.length;
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return 0;
  }
}

function sizeBucket(length: number): string {
  if (length === 0) return 'empty';
  if (length < 200) return 's';
  if (length < 2_000) return 'm';
  if (length < 10_000) return 'l';
  return 'xl';
}

function completionStatus(
  terminateReason: string,
  error: unknown,
): 'success' | 'error' | 'abort' | 'timeout' {
  if (terminateReason === 'ABORTED') return 'abort';
  if (terminateReason === 'TIMEOUT') return 'timeout';
  if (error !== undefined) return 'error';
  return terminateReason === 'GOAL' ? 'success' : 'error';
}

function normalizedFailureStage(
  failureStage: string | undefined,
  error: unknown,
): string | undefined {
  const message = error instanceof Error ? error.message.toLowerCase() : '';
  return message.includes('mcp') ? 'mcp_setup' : failureStage;
}

function normalizedErrorCode(
  failureStage: string | undefined,
  error: unknown,
): string | undefined {
  if (error === undefined) return undefined;
  const existingCode = collectErrorCodes(error)[0];
  if (existingCode) return existingCode;
  switch (normalizedFailureStage(failureStage, error)) {
    case 'mcp_setup':
      return 'SUBAGENT_MCP_SETUP_FAILED';
    case 'worktree_setup':
      return 'SUBAGENT_WORKTREE_SETUP_FAILED';
    case 'query_loop':
      return 'SUBAGENT_QUERY_FAILED';
    case 'cleanup':
      return 'SUBAGENT_CLEANUP_FAILED';
    case 'delivery':
      return 'SUBAGENT_DELIVERY_FAILED';
    default:
      return 'SUBAGENT_RUNTIME_SETUP_FAILED';
  }
}

export function buildSubagentFinishedAttributes(
  params: SubagentFinishedReportParams,
): Record<string, unknown> | undefined {
  try {
    const outputLength = textLength(params.output);
    const reasoning = params.definition[RESOLVED_AGENT_REASONING];
    const configuredModel =
      params.modelOverride ?? params.definition.modelConfig?.model;
    return {
      task_id: params.agentTaskId,
      agent_id: params.agentId,
      subagent_owner_agent_id: params.ownerAgentId,
      tool_call_id: params.toolCallId,
      subagent_request_set_id: params.requestSetId,
      subagent_model_request_ids: params.modelRequestIds,
      subagent_credits: params.credits,
      parent_request_set_id: params.parentRequestSetId,
      invocation_source: params.invocationSource,
      subagent_run_mode: params.runMode,
      subagent_run_in_background: params.runInBackground,
      subagent_workflow_run_id: params.workflowRunId,
      subagent_workflow_execution_id: params.workflowExecutionId,
      subagent_workflow_agent_index: params.workflowAgentIndex,
      subagent_workflow_phase_index: params.workflowPhaseIndex,
      subagent_workflow_attempt: params.attempt,
      subagent_type: params.definition.name,
      agent_source: params.definition.metadata?.source,
      task_type: params.taskType,
      model_override: params.modelOverride,
      model: configuredModel === 'inherit' ? undefined : configuredModel,
      has_cwd_override: params.hasCwdOverride,
      isolation_override: params.isolationOverride,
      isolation: params.isolation,
      invocation_name_present: params.invocationNamePresent,
      max_turns: params.maxTurns ?? DEFAULT_LOCAL_SUBAGENT_MAX_TURNS,
      permission_mode: params.definition.permissionMode,
      reasoning_effort:
        reasoning?.reasoningEffort !== undefined
          ? String(reasoning.reasoningEffort)
          : undefined,
      thinking_budget_tokens:
        reasoning?.thinkingBudget ??
        params.definition.modelConfig.generateContentConfig?.thinkingConfig
          ?.thinkingBudget,
      worktree_created: params.worktreeCreated,
      status: completionStatus(params.terminateReason, params.error),
      terminate_reason: params.terminateReason,
      subagent_terminal_reason: params.terminalReason,
      subagent_failure_stage: normalizedFailureStage(
        params.failureStage,
        params.error,
      ),
      error_code: normalizedErrorCode(params.failureStage, params.error),
      error_type: params.error ? getErrorType(params.error) : undefined,
      output_size_bucket: sizeBucket(outputLength),
      delivery_status: params.deliveryStatus,
      subagent_loop_iteration_count: params.loopIterationCount,
      duration_ms: params.durationMs,
      subagent_worktree_duration_ms: params.worktreeDurationMs,
      subagent_ttft_ms: params.ttftMs,
      subagent_query_loop_duration_ms: params.queryLoopDurationMs,
      subagent_cleanup_duration_ms: params.cleanupDurationMs,
      subagent_delivery_duration_ms: params.deliveryDurationMs,
      subagent_input_tokens: params.inputTokens,
      subagent_output_tokens: params.outputTokens,
      subagent_cache_read_tokens: params.cacheReadTokens,
      subagent_cache_write_tokens: params.cacheWriteTokens,
      subagent_thinking_tokens: params.thinkingTokens,
      total_tokens: params.totalTokens,
    };
  } catch {
    return undefined;
  }
}

/** 从原有子代理完成记录取值，保证扩展度量与原有遥测使用同一份执行事实。 */
export function buildSubagentExtensionRawRecord(
  params: SubagentFinishedReportParams,
): Readonly<Partial<ExtensionExecutionRawRecord>> {
  return Object.freeze({
    taskId: params.agentTaskId,
    agentId: params.agentId,
    subagentCredits: params.credits ?? '',
    subagentType: params.definition.name,
    agentSource: params.definition.metadata?.source ?? '',
    errorCode: normalizedErrorCode(params.failureStage, params.error) ?? '',
    subagentLoopIterationCount: params.loopIterationCount ?? '',
    subagentDurationMs: params.durationMs,
    subagentStatus: completionStatus(params.terminateReason, params.error),
    subagentErrorType: params.error ? getErrorType(params.error) : '',
  });
}
