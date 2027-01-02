/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../../config/config.js';
import {
  finalizeToolResponses,
  toolResponseTextLength,
} from '../../tools/tool-response-finalizer.js';
import { isToolResultBoundaryDiagnosticsEnabled } from '../../tools/tool-result-boundary-diagnostics.js';
import type { CompletedToolCall } from '../coreToolScheduler.js';

export async function applyBatchOutputBudget(
  config: Config,
  completedCalls: CompletedToolCall[],
  isFinished?: () => boolean,
): Promise<CompletedToolCall[]> {
  if (isFinished?.()) return completedCalls;
  const budget =
    config.getToolOutputBatchBudget?.() ?? Number.POSITIVE_INFINITY;
  const observeFinalizerBoundary = isToolResultBoundaryDiagnosticsEnabled();
  if ((!Number.isFinite(budget) || budget <= 0) && !observeFinalizerBoundary) {
    return completedCalls;
  }
  const finalized = await finalizeToolResponses(
    config,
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
