/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { StreamEventType } from '@qwen-code/qwen-code-core/core/llm-chat.js';
import {
  parseTurnTimingMeta,
  TURN_TIMING_META_KEY,
  TURN_TIMING_REQUEST_META_KEY,
} from '@qwen-code/qwen-code-core/telemetry/turn-timing.js';
import {
  createStreamWithChunks,
  mockChat,
  session,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';

describe('Session turn timing _meta opt-in', () => {
  setupSessionTests();

  it('omits _meta[qwen.turnTiming] unless requested via qwen.includeTurnTiming', async () => {
    mockChat.sendMessageStream = vi.fn().mockResolvedValueOnce(
      createStreamWithChunks([
        {
          type: StreamEventType.CHUNK,
          value: {
            candidates: [{ content: { parts: [{ text: 'hello' }] } }],
          },
        },
      ]),
    );

    const plain = await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'plain' }],
    });
    expect(plain).toEqual({ stopReason: 'end_turn' });
  });

  it('attaches a validated qwen.turnTiming summary on PromptResponse._meta when opted in', async () => {
    mockChat.sendMessageStream = vi.fn().mockResolvedValueOnce(
      createStreamWithChunks([
        {
          type: StreamEventType.CHUNK,
          value: {
            candidates: [{ content: { parts: [{ text: 'hello opted in' }] } }],
          },
        },
      ]),
    );

    const result = await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'measure me' }],
      _meta: { [TURN_TIMING_REQUEST_META_KEY]: true },
    });

    expect(result.stopReason).toBe('end_turn');
    const rawMeta = (result._meta as Record<string, unknown> | undefined)?.[
      TURN_TIMING_META_KEY
    ];
    const parsed = parseTurnTimingMeta(rawMeta);
    expect(parsed).toBeDefined();
    expect(parsed?.status).toBe('complete');
    expect(parsed?.outcome).toBe('ok');
    expect(parsed?.durationMs).toBeGreaterThanOrEqual(0);
    expect(parsed?.durations).toEqual({
      samplingMs: expect.any(Number),
      retryBackoffMs: expect.any(Number),
      compactionMs: expect.any(Number),
      autoReviewMs: expect.any(Number),
      userWaitMs: expect.any(Number),
      toolsMs: expect.any(Number),
      overheadMs: expect.any(Number),
      unknownMs: expect.any(Number),
    });
  });
});
