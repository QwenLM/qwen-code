/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  Content,
  GenerateContentResponse,
  Part,
  SendMessageParameters,
} from '@google/genai';
import type { ChatRecordingService } from '../services/chatRecordingService.js';
import { getToolOutputProvenance } from '../tools/tool-output-size.js';
import { getStartupContextLength } from './environmentContext.js';
import { GenerateContentResponse as ModelResponse } from './genai-compat.js';
import {
  StalledToolError,
  type StalledToolGuard,
} from './stalled-tool-guard.js';

export async function observe(
  guard: StalledToolGuard,
  history: Content[],
  pending: Content,
  recorder?: Pick<ChatRecordingService, 'getExistingTranscriptPath'>,
) {
  // Resolve the live transcript only when confirmation was unavailable
  // for the entire batch and this conversation has a summary.
  const transcriptPath =
    recorder &&
    pending.parts?.length &&
    pending.parts.every(
      (part) => getToolOutputProvenance(part)?.approvalRequired,
    ) &&
    getStartupContextLength(history, { includeCompressed: true }) >
      getStartupContextLength(history)
      ? await recorder.getExistingTranscriptPath?.()
      : undefined;
  const decision = guard.observe(history.at(-1), pending, transcriptPath);
  if (decision?.action !== 'stop') return decision;

  // Include the reminder in the prompt estimate before checking the window.
  pending.parts = [
    ...(pending.parts ?? []),
    {
      text: `<system-reminder>Tool use has ended for this turn. ${decision.reason} Answer the user's original request now from the available evidence. State any remaining blocker honestly. Do not call tools.</system-reminder>`,
    },
  ];
  return {
    action: 'stop' as const,
    error: new StalledToolError(
      `Stopped repeated tool calls after automatic compaction. ${decision.reason}`,
    ),
  };
}

export function withoutTools(
  params: SendMessageParameters,
): SendMessageParameters {
  return {
    ...params,
    config: { ...params.config, tools: [], toolConfig: undefined },
  };
}

// Providers can still emit calls with an empty tool list. Catch them before
// exposing a preparation, scheduling a call or recording an orphan.
export function attemptsTool(
  chunk: GenerateContentResponse,
  preparationCount: number,
): boolean {
  return Boolean(
    preparationCount ||
      chunk.functionCalls?.length ||
      chunk.candidates?.some((c) =>
        c.content?.parts?.some((p) => p.functionCall),
      ),
  );
}

export function answerChunk(parts: Part[]): GenerateContentResponse {
  const answer = new ModelResponse();
  answer.candidates = [{ content: { role: 'model', parts } }];
  return answer;
}
