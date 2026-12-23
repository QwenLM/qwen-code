/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { cloneUsage } from '../protocol/provider/empty-usage.js';
import {
  createAssistantMessage,
  createUserMessage,
} from '../protocol/transcript/conversions.js';
import {
  buildMalformedToolUseRecoveryState,
  buildMaxOutputTokensRecoveryState,
  buildPromptTooLongRecoveryState,
  buildReactiveCompactRecoveryState,
  getEscalatedMaxOutputTokens,
  getOutputLimitScene,
} from './query-recovery.js';
import type { QueryRuntimeState } from './query-runtime-state.js';
import { MAX_PTL_RETRIES } from '../compression-v2/ptl-retry.js';

function makeAssistant(text: string) {
  return createAssistantMessage({
    messageId: `assistant-${text}`,

    blocks: [{ type: 'text', text }],

    model: 'test-model',
    stopReason: 'end_turn',

    usage: ((value) => ({
      inputTokens: value.input_tokens,
      outputTokens: value.output_tokens,
      cacheReadInputTokens: value.cache_read_input_tokens,
      cacheCreationInputTokens: value.cache_creation_input_tokens,
    }))(cloneUsage()),
  });
}

describe('query-recovery', () => {
  it('preserves the malformed assistant and appends a corrective meta message', () => {
    const originalUser = createUserMessage('Run the tool');
    const malformedAssistant = makeAssistant('<invoke>');
    const state: QueryRuntimeState = {
      messages: [originalUser],
      turnCount: 0,
      stopHookActive: false,
      malformedToolUseRetryCount: 0,
      hasAttemptedReactiveCompact: false,
      autoCompactTracking: { consecutiveFailures: 0 },
    };

    const recovery = buildMalformedToolUseRecoveryState({
      state,
      assistantMessages: [malformedAssistant],
      promptId: 'prompt-1',
      permissionMode: 'default',
      nextTurnCount: 1,
    });

    expect(recovery.state.messages).toEqual([
      originalUser,
      malformedAssistant,
      recovery.correctiveMessage,
    ]);
    expect(recovery.state.transition).toEqual({
      reason: 'malformed_tool_use_retry',
    });
    expect(recovery.state.malformedToolUseRetryCount).toBe(1);
    expect(recovery.state.turnCount).toBe(1);
    expect(recovery.correctiveMessage).toMatchObject({
      isMeta: true,
      promptId: 'prompt-1',
      permissionMode: 'default',
      origin: { kind: 'malformed-tool-use-retry' },
    });
    expect(recovery.state.pendingUserMessageUuid).toBe(
      recovery.correctiveMessage.uuid,
    );
  });

  it.each([
    [32_000, 64_000],
    [64_000, 128_000],
    [96_000, 128_000],
    [128_000, null],
    [160_000, null],
    [undefined, null],
  ])('doubles the sent limit %s with a 128k ceiling', (current, expected) => {
    expect(getEscalatedMaxOutputTokens(current)).toBe(expected);
  });

  it('appends a recovery user message after hitting the output token limit', () => {
    const state: QueryRuntimeState = {
      messages: [createUserMessage('Earlier prompt'), makeAssistant('Partial')],
      turnCount: 1,
      stopHookActive: false,
      malformedToolUseRetryCount: 0,
      hasAttemptedReactiveCompact: false,
      autoCompactTracking: { consecutiveFailures: 0 },
    };

    const escalation = {
      modelKey: 'test-model',
      previousLimit: 32_000,
      limit: 64_000,
    };
    const nextState = buildMaxOutputTokensRecoveryState({
      state,
      promptId: 'prompt-1',
      permissionMode: 'default',
      escalation,
    });

    expect(nextState.transition).toEqual({
      reason: 'max_output_tokens_escalate',
      nextMaxOutputTokens: 64_000,
    });
    expect(nextState.outputTokenEscalation).toEqual(escalation);
    expect(nextState.messages.at(-1)).toMatchObject({
      type: 'user',
      message: {
        content: `Output token limit hit. Resume directly — no apology or recap.
Continue from the last verifiable point in the visible conversation and tool results.
Break the remaining work into smaller pieces and continue until the original task is complete. Do not stop after completing only one piece.`,
      },
      isMeta: true,
      promptId: 'prompt-1',
      permissionMode: 'default',
      origin: { kind: 'human' },
    });
  });

  it('includes abandoned tool call details in the max output tokens recovery prompt', () => {
    const state: QueryRuntimeState = {
      messages: [createUserMessage('Earlier prompt')],
      turnCount: 1,
      stopHookActive: false,
      malformedToolUseRetryCount: 0,
      hasAttemptedReactiveCompact: false,
      autoCompactTracking: { consecutiveFailures: 0 },
    };

    const nextState = buildMaxOutputTokensRecoveryState({
      state,
      promptId: 'prompt-1',
      abandonedToolCalls: [
        { index: 0, id: 'tool-1', name: 'Write' },
        { index: 1, id: '', name: 'Edit' },
        { index: 2, id: '', name: '' },
      ],
      escalation: {
        modelKey: 'test-model',
        previousLimit: 32_000,
        limit: 64_000,
      },
    });

    expect(nextState.messages.at(-1)).toMatchObject({
      type: 'user',
      isMeta: true,
      message: {
        content: `Output token limit hit. Resume directly — no apology or recap.
Continue from the last verifiable point in the visible conversation and tool results.
Break the remaining work into smaller pieces and continue until the original task is complete. Do not stop after completing only one piece.

The following tool calls were cut off by the output limit and were not executed:
- tool-1 (Write)
- Edit
Reissue them in smaller pieces if still needed. Do not repeat tool calls that already completed.`,
      },
    });
  });

  it('drops the projected prefix after prompt-too-long recovery truncates runtime history', () => {
    const firstUser = createUserMessage('Earlier prompt');
    const assistant = makeAssistant('Earlier response');
    const pendingUser = createUserMessage('Current prompt');
    const state: QueryRuntimeState = {
      messages: [firstUser, assistant, pendingUser],
      turnCount: 0,
      stopHookActive: false,
      malformedToolUseRetryCount: 0,
      hasAttemptedReactiveCompact: false,
      autoCompactTracking: { consecutiveFailures: 0 },
      pendingUserMessageUuid: pendingUser.uuid,
      preProjectedMessages: [
        {
          role: 'user',
          content: [{ type: 'text', text: 'Projected earlier prompt' }],
        },
      ],
      preProjectedMessageCount: 1,
      preProjectedProjectInstructionRemainingBytes: { agentsMd: 400, rules: 200 },
      compressionState: {
        promptTooLongRetryCount: 0,
      },
    };

    const nextState = buildPromptTooLongRecoveryState({
      state,
      error: new Error(
        'Prompt is too long: 120000 tokens exceeds the limit 100000',
      ),
    });

    expect(nextState).not.toBeNull();
    expect(nextState?.transition).toEqual({
      reason: 'prompt_too_long_recovery',
      attempt: 1,
    });
    expect(nextState?.preProjectedMessages).toBeUndefined();
    expect(nextState?.preProjectedMessageCount).toBeUndefined();
    expect(
      nextState?.preProjectedProjectInstructionRemainingBytes,
    ).toBeUndefined();
    expect(nextState?.messages.at(-1)?.uuid).toBe(pendingUser.uuid);
  });

  it('preserves pendingUserMessageUuid on PTL retry when trailing attachments follow the pending user message', () => {
    const firstUser = createUserMessage('Earlier prompt');
    const assistant = makeAssistant('Earlier response');
    const pendingUser = createUserMessage('Current prompt');
    const attachment = {
      type: 'attachment' as const,
      uuid: 'att-yolo-1',
      attachment: {
        type: 'critical_system_reminder' as const,
        content: 'reminder',
      },
      timestamp: '2026-12-04T00:00:00.000Z',
    };
    const state: QueryRuntimeState = {
      messages: [firstUser, assistant, pendingUser, attachment],
      turnCount: 0,
      stopHookActive: false,
      malformedToolUseRetryCount: 0,
      hasAttemptedReactiveCompact: false,
      autoCompactTracking: { consecutiveFailures: 0 },
      pendingUserMessageUuid: pendingUser.uuid,
      compressionState: {
        promptTooLongRetryCount: 0,
      },
    };

    const nextState = buildPromptTooLongRecoveryState({
      state,
      error: new Error(
        'Prompt is too long: 120000 tokens exceeds the limit 100000',
      ),
    });

    expect(nextState).not.toBeNull();
    expect(nextState?.pendingUserMessageUuid).toBe(pendingUser.uuid);
  });

  it('rejects another truncation after three retries without a successful main response, including after compaction', () => {
    const firstUser = createUserMessage('Earlier prompt');
    const assistant = makeAssistant('Earlier response');
    const pendingUser = createUserMessage('Current prompt');
    const state: QueryRuntimeState = {
      messages: [firstUser, assistant, pendingUser],
      turnCount: 0,
      stopHookActive: false,
      malformedToolUseRetryCount: 0,
      hasAttemptedReactiveCompact: false,
      autoCompactTracking: { consecutiveFailures: 0 },
      pendingUserMessageUuid: pendingUser.uuid,
      compressionState: {
        promptTooLongRetryCount: MAX_PTL_RETRIES,
      },
    };

    const nextState = buildPromptTooLongRecoveryState({
      state,
      error: new Error(
        'Prompt is too long: 120000 tokens exceeds the limit 100000',
      ),
    });

    expect(nextState).toBeNull();

    const compactedState = buildReactiveCompactRecoveryState({
      state,
      newHistory: [firstUser, assistant, pendingUser],
    });
    expect(compactedState.compressionState?.promptTooLongRetryCount).toBe(
      MAX_PTL_RETRIES,
    );
    expect(
      buildPromptTooLongRecoveryState({
        state: compactedState,
        error: new Error('Prompt is too long'),
      }),
    ).toBeNull();
  });
});

describe('output limit scene', () => {
  it('prioritizes abandoned tools over thinking and preserves visible text as ordinary continuation', () => {
    const base = {
      messageId: 'm',
      model: 'test',
      stopReason: 'max_tokens' as const,
    };
    const thinking = {
      type: 'thinking' as const,
      thinking: 'private reasoning',
    };
    expect(getOutputLimitScene({ ...base, blocks: [thinking] })).toBe(
      'thinking_only',
    );
    expect(
      getOutputLimitScene({
        ...base,
        blocks: [thinking, { type: 'text', text: '  ' }],
      }),
    ).toBe('thinking_only');
    expect(
      getOutputLimitScene({
        ...base,
        blocks: [thinking, { type: 'text', text: 'Visible partial answer' }],
      }),
    ).toBe('other');
    expect(
      getOutputLimitScene({
        ...base,
        blocks: [thinking],
        abandonedToolCalls: [{ id: 'tool-1', name: 'Write', index: 1 }],
      }),
    ).toBe('tool_cut');
    expect(
      getOutputLimitScene({
        ...base,
        blocks: [
          thinking,
          { type: 'tool_use', id: 'done', name: 'Read', input: {} },
        ],
      }),
    ).toBe('other');
  });
});
