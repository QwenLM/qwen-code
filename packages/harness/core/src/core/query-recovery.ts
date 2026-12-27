/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  MAX_PTL_RETRIES,
  truncateHeadForPtlRetry,
} from '../compression-v2/ptl-retry.js';
import { createUserMessage } from '../protocol/transcript/conversions.js';
import type {
  ModelMessage,
  ModelAbandonedToolCall,
} from '../provider/event/modelCompleteEvent.js';
import type {
  AssistantMessage,
  Message,
} from '../protocol/transcript/message.js';
import { MALFORMED_TOOL_USE_RETRY_PROMPT } from './malformed-tool-use.js';

import {
  createContinuationState,
  getPendingTurnMessages,
  type QueryRuntimeState,
} from './query-runtime-state.js';

export const MAX_ESCALATED_OUTPUT_TOKENS = 128_000;

export function buildMalformedToolUseRecoveryState(options: {
  state: QueryRuntimeState;
  assistantMessages: readonly AssistantMessage[];
  promptId: string;
  permissionMode?: string;
  nextTurnCount: number;
}): {
  state: QueryRuntimeState;
  correctiveMessage: ReturnType<typeof createUserMessage>;
} {
  const { state, assistantMessages, promptId, permissionMode, nextTurnCount } =
    options;
  const correctiveMessage = createUserMessage(MALFORMED_TOOL_USE_RETRY_PROMPT, {
    isMeta: true,
    permissionMode,
    origin: { kind: 'malformed-tool-use-retry' },
  });
  correctiveMessage.promptId = promptId;

  return {
    state: createContinuationState(
      state,
      {
        messages: [...state.messages, ...assistantMessages, correctiveMessage],
        pendingUserMessageUuid: correctiveMessage.uuid,
        turnCount: nextTurnCount,
        malformedToolUseRetryCount: 1,
      },
      { reason: 'malformed_tool_use_retry' },
    ),
    correctiveMessage,
  };
}

export function shouldRecoverFromMaxOutputTokens(stopReason: string | null) {
  return stopReason === 'max_tokens';
}

export type OutputLimitScene = 'tool_cut' | 'thinking_only' | 'other';

export function getOutputLimitScene(
  message: ModelMessage | undefined,
): OutputLimitScene {
  if (message?.abandonedToolCalls?.length) return 'tool_cut';
  const blocks = message?.blocks ?? [];
  return blocks.some(
    (block) => block.type === 'thinking' || block.type === 'redacted_thinking',
  ) &&
    !blocks.some(
      (block) =>
        block.type === 'tool_use' ||
        (block.type === 'text' && block.text.trim()),
    )
    ? 'thinking_only'
    : 'other';
}

export function outputLimitRecoverySkipReason(
  businessLimit: number | undefined,
  alreadyAttempted: boolean,
  currentLimit: number | undefined,
):
  | 'business_limit'
  | 'already_attempted'
  | 'at_cap'
  | 'unknown_limit'
  | undefined {
  if (businessLimit !== undefined) return 'business_limit';
  if (alreadyAttempted) return 'already_attempted';
  if (currentLimit === undefined) return 'unknown_limit';
  if (currentLimit >= MAX_ESCALATED_OUTPUT_TOKENS) return 'at_cap';
  return undefined;
}

export function buildMaxOutputTokensRecoveryState(options: {
  state: QueryRuntimeState;
  promptId: string;
  permissionMode?: string;
  abandonedToolCalls?: readonly ModelAbandonedToolCall[];
  escalation: NonNullable<QueryRuntimeState['outputTokenEscalation']>;
}): QueryRuntimeState {
  const { state, promptId, permissionMode, abandonedToolCalls, escalation } =
    options;

  const basePrompt =
    escalation.scene === 'thinking_only'
      ? `Output token limit hit before any answer or complete tool call.
Restart from the visible conversation and verified tool results.
Keep reasoning brief and produce an answer or a complete tool call promptly.
Do not attempt to resume the discarded thinking block.`
      : `Output token limit hit. Resume directly — no apology or recap.
Continue from the last verifiable point in the visible conversation and tool results.
Break the remaining work into smaller pieces and continue until the original task is complete. Do not stop after completing only one piece.`;
  const abandonedLines = abandonedToolCalls
    ?.filter((call) => call.id || call.name)
    .map((call) => {
      if (call.id && call.name) return `- ${call.id} (${call.name})`;
      return `- ${call.name || call.id}`;
    });
  const prompt =
    abandonedLines && abandonedLines.length > 0
      ? `${basePrompt}

The following tool calls were cut off by the output limit and were not executed:
${abandonedLines.join('\n')}
Reissue them in smaller pieces if still needed. Do not repeat tool calls that already completed.`
      : basePrompt;

  const recoveryMessage = createUserMessage(prompt, {
    isMeta: true,
    permissionMode,
    origin: { kind: 'human' },
  });
  recoveryMessage.promptId = promptId;

  return createContinuationState(
    state,
    {
      messages: [...state.messages, recoveryMessage],
      pendingUserMessageUuid: recoveryMessage.uuid,
      maxOutputTokensOverride: undefined,
      outputTokenEscalation: escalation,
    },
    {
      reason: 'max_output_tokens_escalate',
      nextMaxOutputTokens: escalation.limit,
    },
  );
}

export function getEscalatedMaxOutputTokens(
  current: number | undefined,
): number | null {
  if (current === undefined || current >= MAX_ESCALATED_OUTPUT_TOKENS) {
    return null;
  }
  return Math.min(current * 2, MAX_ESCALATED_OUTPUT_TOKENS);
}

export function buildPromptTooLongRecoveryState(options: {
  state: QueryRuntimeState;
  error: unknown;
}): QueryRuntimeState | null {
  const { state, error } = options;
  const currentCount = state.compressionState?.promptTooLongRetryCount ?? 0;
  if (currentCount >= MAX_PTL_RETRIES) {
    return null;
  }
  const truncated = truncateHeadForPtlRetry([...state.messages], error);
  if (!truncated) {
    return null;
  }

  const pendingUserMessageUuid = getPendingTurnMessages({
    ...state,
    messages: truncated,
  })?.[0].uuid;

  const nextAttempt = currentCount + 1;

  return createContinuationState(
    state,
    {
      messages: truncated,
      pendingUserMessageUuid,
      preProjectedMessages: undefined,
      preProjectedMessageCount: undefined,
      preProjectedProjectInstructionRemainingBytes: undefined,
      compressionState: {
        ...(state.compressionState ?? { promptTooLongRetryCount: 0 }),
        promptTooLongRetryCount: nextAttempt,
      },
    },
    {
      reason: 'prompt_too_long_recovery',
      attempt: nextAttempt,
    },
  );
}

/**
 * Build a QueryRuntimeState that replaces the current messages with the
 * reactively-compacted history, clears pre-projected caches, and marks
 * `hasAttemptedReactiveCompact` so the reactive path fires at most once
 * per query iteration.
 */
export function buildReactiveCompactRecoveryState(options: {
  state: QueryRuntimeState;
  newHistory: readonly Message[];
}): QueryRuntimeState {
  const { state, newHistory } = options;

  // Preserve the pending user message if it survived compaction.
  const pendingUuid = state.pendingUserMessageUuid;
  const preservedPending =
    pendingUuid !== undefined &&
    newHistory.some(
      (m) => m.type === 'user' && (m as { uuid?: string }).uuid === pendingUuid,
    )
      ? pendingUuid
      : undefined;

  return createContinuationState(
    state,
    {
      messages: [...newHistory],
      hasAttemptedReactiveCompact: true,
      pendingUserMessageUuid: preservedPending,
      // Clear pre-projected caches so the next iteration re-projects from
      // the freshly compacted history.
      preProjectedMessages: undefined,
      preProjectedMessageCount: undefined,
      preProjectedProjectInstructionRemainingBytes: undefined,
    },
    { reason: 'reactive_compact_retry' },
  );
}
