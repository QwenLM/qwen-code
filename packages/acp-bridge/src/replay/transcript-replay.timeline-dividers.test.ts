/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { createTranscriptReplayMachine } from './transcript-replay.js';

const BASE = {
  parentUuid: null as string | null,
  sessionId: 'sess-1',
};

describe('TranscriptReplayMachine — timeline dividers', () => {
  it('replays automatic chat_compression once and skips manual chat_compression duplicates', () => {
    const machine = createTranscriptReplayMachine();
    const emissions = [
      ...machine.project({
        ...BASE,
        uuid: 'u1',
        type: 'user',
        timestamp: '2026-12-28T00:00:01Z',
        message: { role: 'user', parts: [{ text: 'hello' }] },
      }),
      ...machine.project({
        ...BASE,
        uuid: 'c-auto',
        type: 'system',
        subtype: 'chat_compression',
        timestamp: '2026-12-28T00:00:02Z',
        systemPayload: {
          info: {
            compressionStatus: 'compressed',
            triggerReason: 'token_limit',
            originalTokenCount: 128_000,
            newTokenCount: 32_000,
            originalTokenCountIsEstimated: false,
            newTokenCountIsEstimated: false,
          },
          compressedHistory: [],
        },
      }),
      ...machine.project({
        ...BASE,
        uuid: 'c-manual',
        type: 'system',
        subtype: 'chat_compression',
        timestamp: '2026-12-28T00:00:03Z',
        systemPayload: {
          info: {
            compressionStatus: 'compressed',
            triggerReason: 'manual',
            originalTokenCount: 64_000,
            newTokenCount: 16_000,
          },
          compressedHistory: [],
        },
      }),
    ];

    const compressionEmissions = emissions.filter(
      (e) =>
        (e.update as { _meta?: Record<string, unknown> })._meta?.['source'] ===
        'chat_compression',
    );
    expect(compressionEmissions).toHaveLength(1);
    expect(compressionEmissions[0]!.sourceRecordId).toBe('c-auto');
    expect(
      (compressionEmissions[0]!.update as { _meta?: Record<string, unknown> })
        ._meta?.['contextCompression'],
    ).toEqual({
      phase: 'done',
      originalTokenCount: 128_000,
      newTokenCount: 32_000,
      originalTokenCountIsEstimated: false,
      newTokenCountIsEstimated: false,
    });
  });

  it('replays model switch and Thinking Effort transitions from session_model records and ignores rewind re-appends', () => {
    const machine = createTranscriptReplayMachine();
    const emissions = [
      ...machine.project({
        ...BASE,
        uuid: 'u1',
        type: 'user',
        timestamp: '2026-12-28T00:00:01Z',
        message: { role: 'user', parts: [{ text: 'turn 1' }] },
      }),
      ...machine.project({
        ...BASE,
        uuid: 'a1',
        type: 'assistant',
        timestamp: '2026-12-28T00:00:02Z',
        model: 'model-a',
        message: { role: 'model', parts: [{ text: 'reply 1' }] },
      } as never),
      ...machine.project({
        ...BASE,
        uuid: 'sm-model',
        type: 'system',
        subtype: 'session_model',
        timestamp: '2026-12-28T00:00:03Z',
        systemPayload: {
          modelId: 'model-b',
          authType: 'openai',
          previousModelId: 'model-a',
        },
      }),
      ...machine.project({
        ...BASE,
        uuid: 'sm-effort',
        type: 'system',
        subtype: 'session_model',
        timestamp: '2026-12-28T00:00:04Z',
        systemPayload: {
          modelId: 'model-b',
          authType: 'openai',
          reasoningEffort: 'high',
          previousReasoningEffort: 'medium',
          nextReasoningEffort: 'high',
        },
      }),
      // Rewind re-append of the active binding without transition metadata
      ...machine.project({
        ...BASE,
        uuid: 'sm-rewind-reappend',
        type: 'system',
        subtype: 'session_model',
        timestamp: '2026-12-28T00:00:05Z',
        systemPayload: {
          modelId: 'model-b',
          authType: 'openai',
          reasoningEffort: 'high',
        },
      }),
    ];

    const metaList = emissions
      .map((e) => ({
        id: e.sourceRecordId,
        meta: (e.update as { _meta?: Record<string, unknown> })._meta,
      }))
      .filter(
        (entry) =>
          entry.meta?.['source'] === 'model_change' ||
          entry.meta?.['source'] === 'reasoning_effort_change',
      );

    expect(metaList).toHaveLength(2);
    expect(metaList[0]!.id).toBe('sm-model');
    expect(metaList[0]!.meta?.['modelChange']).toEqual({
      previousModelId: 'model-a',
      modelId: 'model-b',
    });
    expect(metaList[1]!.id).toBe('sm-effort');
    expect(metaList[1]!.meta?.['reasoningEffortChange']).toEqual({
      previous: 'medium',
      next: 'high',
    });
  });
});
