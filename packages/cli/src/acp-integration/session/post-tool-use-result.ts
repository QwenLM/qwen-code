/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AgentSideConnection } from '@agentclientprotocol/sdk';
import type { Part } from '@google/genai';
import { convertToFunctionResponse } from '@qwen-code/qwen-code-core/core/coreToolScheduler.js';
import type { PostToolUseHookResult } from '@qwen-code/qwen-code-core/core/toolHookTriggers.js';
import { emitHookArtifactsNotification } from './session-hook-artifacts.js';

/**
 * Apply what a successful call's PostToolUse hooks returned besides a stop:
 * report their artifacts, and give the model their replacement output, if
 * any, followed by their additional context.
 */
export async function applyPostToolUseResult(
  client: Pick<AgentSideConnection, 'extNotification'>,
  sessionId: string,
  call: { toolName: string; modelFacingToolName: string; callId: string },
  parts: Part[],
  result: PostToolUseHookResult,
): Promise<Part[]> {
  await emitHookArtifactsNotification(client, sessionId, {
    hookEventName: 'PostToolUse',
    toolName: call.toolName,
    toolCallId: call.callId,
    artifacts: result.artifacts,
  });
  const output =
    result.updatedToolOutput === undefined
      ? parts
      : convertToFunctionResponse(
          call.modelFacingToolName,
          call.callId,
          result.updatedToolOutput,
        );
  return result.additionalContext
    ? [...output, { text: result.additionalContext }]
    : output;
}
