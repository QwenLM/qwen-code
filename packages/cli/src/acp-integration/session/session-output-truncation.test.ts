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
  mockToolRegistry,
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

  it.each([
    {
      label: 'a later response',
      mainFinish: FinishReason.MAX_TOKENS,
      retry: undefined,
      expected: 'end_turn',
    },
    {
      label: 'an abandoned retry',
      mainFinish: FinishReason.STOP,
      retry: false,
      expected: 'end_turn',
    },
    {
      label: 'a recovery continuation',
      mainFinish: FinishReason.STOP,
      retry: true,
      expected: 'max_tokens',
    },
  ] as const)(
    'uses the last known Stop-hook finish after $label',
    async ({ mainFinish, retry, expected }) => {
      mockConfig.isUnifiedAgentLoopEnabled = vi.fn().mockReturnValue(false);
      const request = vi
        .fn()
        .mockResolvedValueOnce({
          success: true,
          output: { decision: 'block', reason: 'Finish the answer' },
        })
        .mockResolvedValue({ success: true, output: {} });
      mockConfig.getMessageBus = vi.fn().mockReturnValue({ request });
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
            ...(retry === undefined
              ? []
              : [
                  {
                    type: core.StreamEventType.CHUNK,
                    value: {
                      candidates: [
                        {
                          content: { parts: [{ text: 'Partial hook' }] },
                          finishReason: FinishReason.MAX_TOKENS,
                        },
                      ],
                    },
                  },
                  { type: core.StreamEventType.RETRY, isContinuation: retry },
                ]),
            {
              type: core.StreamEventType.CHUNK,
              value: {
                candidates: [
                  { content: { parts: [{ text: 'The rest of the answer.' }] } },
                ],
              },
            },
          ]),
        );

      const result = await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'write it' }],
      });

      expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
      expect(result.stopReason).toBe(expected);
      expect(result._meta?.['qwen.outputTruncated']).toBe(
        expected === 'max_tokens' ? true : undefined,
      );
    },
  );

  it.each([false, true])(
    'does not carry a tool-round output limit into a later response (shared loop: %s)',
    async (sharedLoop) => {
      mockConfig.isUnifiedAgentLoopEnabled = vi
        .fn()
        .mockReturnValue(sharedLoop);
      mockConfig.getApprovalMode = vi
        .fn()
        .mockReturnValue(core.ApprovalMode.YOLO);
      const execute = vi.fn().mockResolvedValue({
        llmContent: 'read result',
        returnDisplay: 'read result',
      });
      mockToolRegistry.getTool.mockReturnValue({
        name: 'read_file',
        kind: core.Kind.Read,
        build: vi.fn((params: Record<string, unknown> = {}) => ({
          params,
          getDefaultPermission: vi.fn().mockResolvedValue('allow'),
          getDescription: vi.fn().mockReturnValue('read_file'),
          toolLocations: vi.fn().mockReturnValue([]),
          execute,
        })),
      });
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                functionCalls: [
                  { id: 'call-read', name: 'read_file', args: {} },
                ],
                candidates: [{ finishReason: FinishReason.MAX_TOKENS }],
              },
            },
          ]),
        )
        .mockResolvedValueOnce(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                candidates: [{ content: { parts: [{ text: 'Answer' }] } }],
              },
            },
          ]),
        );

      const result = await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'read it' }],
      });

      expect(execute).toHaveBeenCalledOnce();
      expect(result).toEqual({ stopReason: 'end_turn' });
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
