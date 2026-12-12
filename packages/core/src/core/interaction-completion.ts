/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  endInteractionSpan as EndInteractionSpan,
  getActiveInteractionSpan as GetActiveInteractionSpan,
  AgentOutputMessageCapture,
} from '../telemetry/index.js';
import type { Turn } from './turn.js';

export function createInteractionCompletion({
  promptId,
  hostOwnsInteraction,
  getInteractionOwner,
  agentOutput,
  endInteractionSpan,
  getActiveInteractionSpan,
  deferTruncated,
  clearStart,
  hasStructuredOutputSchema,
  hasStructuredOutputContract,
}: {
  promptId: string;
  hostOwnsInteraction: boolean;
  getInteractionOwner: () => ReturnType<typeof GetActiveInteractionSpan>;
  agentOutput: Pick<AgentOutputMessageCapture, 'writeToSpan'>;
  endInteractionSpan: typeof EndInteractionSpan;
  getActiveInteractionSpan: typeof GetActiveInteractionSpan;
  deferTruncated?: boolean;
  clearStart: () => void;
  hasStructuredOutputSchema: () => boolean;
  hasStructuredOutputContract: () => boolean;
}) {
  let deferred = false;
  const endCurrentInteraction = (
    status: 'ok' | 'error' | 'cancelled',
    errorMessage?: string,
    errorType?: string,
  ) => {
    if (hostOwnsInteraction) {
      clearStart();
      return;
    }
    const interactionOwner = getInteractionOwner();
    if (
      interactionOwner &&
      getActiveInteractionSpan(promptId) !== interactionOwner
    ) {
      return;
    }
    const ownsStructuredOutputContract = hasStructuredOutputContract();
    clearStart();
    if (!interactionOwner) return;
    if (
      status === 'ok' &&
      ownsStructuredOutputContract &&
      hasStructuredOutputSchema()
    ) {
      endInteractionSpan('error', {
        promptId,
        errorMessage: 'model did not produce structured output',
        errorType: 'structured_output_missing',
      });
      return;
    }
    if (status === 'ok') {
      agentOutput.writeToSpan(interactionOwner);
    }
    endInteractionSpan(status, {
      promptId,
      ...(errorMessage ? { errorMessage } : {}),
      ...(errorType ? { errorType } : {}),
    });
  };
  return {
    endCurrentInteraction,
    completeTurnInteraction(
      turn: Turn,
      status: 'ok' | 'cancelled' = 'ok',
      source: 'local' | 'continuation' = 'local',
    ) {
      if (
        status === 'ok' &&
        deferTruncated &&
        turn.finishReason === 'MAX_TOKENS'
      ) {
        deferred = true;
        const owner = getInteractionOwner();
        if (
          // A recursive send has already captured its own answer.
          source === 'local' &&
          !hostOwnsInteraction &&
          owner &&
          getActiveInteractionSpan(promptId) === owner &&
          !(hasStructuredOutputContract() && hasStructuredOutputSchema())
        ) {
          agentOutput.writeToSpan(owner);
        }
        clearStart();
        return;
      }
      endCurrentInteraction(status);
    },
    isDeferred: () => deferred,
  };
}
