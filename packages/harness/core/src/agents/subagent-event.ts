/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { LocalAgentDefinition } from './types.js';

import { collectErrorCodes, getErrorType } from '../utils/errors.js';

import type { ExtensionExecutionRawRecord } from '../extensions/extension-features.js';

export interface SubagentExtensionResult {
  agentTaskId: string;
  agentId: string;
  credits?: number;
  definition: LocalAgentDefinition;
  terminateReason: string;
  failureStage?: string;
  loopIterationCount?: number;
  error?: unknown;
  durationMs: number;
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

export function buildSubagentExtensionRawRecord(
  params: SubagentExtensionResult,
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
