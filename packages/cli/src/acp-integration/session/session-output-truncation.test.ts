/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  setupSessionTests,
  agentTelemetry,
  createEmptyStream,
  createStreamWithChunks,
  mockChat,
  mockConfig,
  mockClient,
  session,
} from './__tests__/session-test-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import { FinishReason } from '@qwen-code/qwen-code-core/core/genai-compat.js';
import * as core from '@qwen-code/qwen-code-core';

describe('Session output truncation', () => {
  setupSessionTests();

  it('reports the turn as max_tokens when the output limit left the answer truncated', async () => {
    mockChat.sendMessageStream = vi.fn().mockResolvedValueOnce(
      createStreamWithChunks([
        {
          type: core.StreamEventType.CHUNK,
          value: {
            candidates: [
              {
                content: { parts: [{ text: 'Half an ans' }] },
                finishReason: FinishReason.MAX_TOKENS,
              },
            ],
          },
        },
      ]),
    );

    const result = await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'write it' }],
    });

    expect(result.stopReason).toBe('max_tokens');
  });

  it.each([
    [FinishReason.MAX_TOKENS, FinishReason.STOP, 'end_turn'],
    [FinishReason.STOP, FinishReason.MAX_TOKENS, 'max_tokens'],
  ] as const)(
    'uses the Stop-hook continuation finish (%s then %s) for %s',
    async (mainFinish, hookFinish, stopReason) => {
      const messageBus = {
        request: vi.fn().mockResolvedValue({
          success: true,
          output: { decision: 'block', reason: 'Finish the answer' },
        }),
      };
      mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
      mockConfig.hasHooksForEvent = vi
        .fn()
        .mockImplementation((name: string) => name === 'Stop');
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                candidates: [
                  {
                    content: { parts: [{ text: 'Half an ans' }] },
                    finishReason: mainFinish,
                  },
                ],
              },
            },
          ]),
        )
        .mockResolvedValueOnce(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                candidates: [
                  {
                    content: { parts: [{ text: 'The rest of the answer.' }] },
                    finishReason: hookFinish,
                  },
                ],
              },
            },
          ]),
        )
        .mockResolvedValue(createEmptyStream());

      const result = await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'write it' }],
      });

      expect(result.stopReason).toBe(stopReason);
    },
  );

  it('keeps a failed-recovery rollback truncated as max_tokens', async () => {
    // Core's synthetic terminal chunk after a failed recovery attempt
    // carries MAX_TOKENS: the user-visible response is still the cut-off
    // text, so the turn must not resolve end_turn (issue #12113's symptom).
    mockChat.sendMessageStream = vi.fn().mockResolvedValueOnce(
      createStreamWithChunks([
        {
          type: core.StreamEventType.CHUNK,
          value: {
            candidates: [
              {
                content: { parts: [{ text: 'Half an ans' }] },
                finishReason: FinishReason.MAX_TOKENS,
              },
            ],
          },
        },
        { type: core.StreamEventType.RETRY, isContinuation: true },
        {
          type: core.StreamEventType.CHUNK,
          value: {
            candidates: [
              {
                content: { role: 'model', parts: [] },
                finishReason: FinishReason.MAX_TOKENS,
              },
            ],
          },
        },
      ]),
    );

    const result = await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'write it' }],
    });

    expect(result.stopReason).toBe('max_tokens');
  });

  it('still delivers the partial answer a truncated channel turn produced', async () => {
    // The turn outcome stays `end_turn` inside the package, so the
    // delivery gate keeps running; only the ACP reply says the answer is
    // incomplete. Rewriting the stop reason here instead would swallow the
    // partial answer: the user gets neither the text nor an error.
    vi.useFakeTimers();
    agentTelemetry.getActiveInteractionSpan.mockReturnValue(
      agentTelemetry.span,
    );
    mockChat.sendMessageStream = vi.fn().mockResolvedValue(
      createStreamWithChunks([
        {
          type: core.StreamEventType.CHUNK,
          value: {
            candidates: [
              {
                content: { parts: [{ text: 'Half an ans' }] },
                finishReason: FinishReason.MAX_TOKENS,
              },
            ],
          },
        },
      ]),
    );

    await expect(
      session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hello' }],
        _meta: {
          'qwen.daemon.channelDelivery': {
            deliveryId: 'prompt-1',
            target: {
              channelName: 'dingtalk',
              type: 'user',
              id: 'user-1',
            },
          },
        },
      }),
    ).resolves.toMatchObject({ stopReason: 'max_tokens' });

    await vi.runOnlyPendingTimersAsync();
    vi.useRealTimers();
    expect(mockClient.extMethod).toHaveBeenCalledWith(
      'qwen/control/channel-delivery',
      expect.objectContaining({ text: 'Half an ans' }),
    );
  });
});
