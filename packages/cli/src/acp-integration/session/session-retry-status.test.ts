/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  setupSessionTests,
  createStreamWithChunks,
  mockChat,
  mockClient,
  pinLegacyLoop,
  session,
} from './__tests__/session-test-fixture.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StreamEventType } from '@qwen-code/qwen-code-core/core/llm-chat.js';

function retryNotifications() {
  return vi
    .mocked(mockClient.extNotification)
    .mock.calls.filter(
      ([method]) => method === 'qwen/notify/session/retry-status',
    );
}

describe('Session retry-status notifications', () => {
  setupSessionTests();

  afterEach(() => {
    vi.useRealTimers();
  });

  it('announces a retry with a cleaned error summary and clears once after content', async () => {
    pinLegacyLoop();
    vi.mocked(mockClient.extNotification).mockClear();
    vi.mocked(mockChat.sendMessageStream).mockResolvedValueOnce(
      createStreamWithChunks([
        {
          type: StreamEventType.RETRY,
          retryInfo: {
            attempt: 2,
            maxRetries: 5,
            delayMs: 12_000,
            message: 'Too Many Requests\n  503 from upstream\nretry soon',
            skipDelay: () => {},
          },
        },
        {
          type: StreamEventType.CHUNK,
          value: {
            candidates: [{ content: { parts: [{ text: 'ok' }] } }],
          },
        },
      ] as never) as never,
    );

    const result = await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'hi' }],
    });

    expect(result).toEqual({ stopReason: 'end_turn' });
    const calls = retryNotifications();
    expect(calls).toHaveLength(2);
    expect(calls[0]?.[1]).toMatchObject({
      v: 1,
      sessionId: 'test-session-id',
      active: true,
      attempt: 2,
      maxRetries: 5,
      delayMs: 12_000,
      statusCode: 503,
      errorMessage: 'Too Many Requests 503 from upstream retry soon',
    });
    expect(calls[0]?.[1]).toEqual(
      expect.objectContaining({ retryAt: expect.any(Number) }),
    );
    expect(calls[1]?.[1]).toEqual({
      v: 1,
      sessionId: 'test-session-id',
      active: false,
    });
  });

  it('clears an active retry when the stream ends without output', async () => {
    pinLegacyLoop();
    vi.mocked(mockClient.extNotification).mockClear();
    vi.mocked(mockChat.sendMessageStream).mockResolvedValueOnce(
      createStreamWithChunks([
        {
          type: StreamEventType.RETRY,
          retryInfo: {
            attempt: 1,
            maxRetries: 3,
            delayMs: 5_000,
            message: '429 rate limited',
            skipDelay: () => {},
          },
        },
      ] as never) as never,
    );

    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'hi' }],
    });

    const calls = retryNotifications();
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(calls[0]?.[1]).toMatchObject({ active: true, statusCode: 429 });
    expect(
      calls.filter(([, payload]) => payload['active'] === false),
    ).toHaveLength(1);
  });
});
