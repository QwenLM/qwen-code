/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { CompressionStatus } from '@qwen-code/qwen-code-core/core/compression-status.js';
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
            compressionStatus: CompressionStatus.COMPRESSED,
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
            compressionStatus: CompressionStatus.COMPRESSED,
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

  it('replays model switch and Thinking Effort transitions from session_model records and ignores a same-binding rewind re-append', () => {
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

  it('replays a model switch effort transition and ignores the later no-op effort record', () => {
    const machine = createTranscriptReplayMachine();
    const turn = {
      uuid: 'u1',
      type: 'user',
      timestamp: '2026-12-28T00:00:01Z',
      message: { role: 'user', parts: [{ text: 'turn 1' }] },
    };
    const reply = {
      uuid: 'a1',
      type: 'assistant',
      timestamp: '2026-12-28T00:00:02Z',
      model: 'model-a',
      message: { role: 'model', parts: [{ text: 'reply 1' }] },
    };
    const emissions = [
      ...machine.project({ ...BASE, ...turn } as never),
      ...machine.project({ ...BASE, ...reply } as never),
      ...machine.project({
        ...BASE,
        uuid: 'sm-switch',
        type: 'system',
        subtype: 'session_model',
        timestamp: '2026-12-28T00:00:03Z',
        systemPayload: {
          modelId: 'model-b',
          authType: 'openai',
          previousModelId: 'model-a',
          previousReasoningEffort: 'max',
          nextReasoningEffort: 'low',
        },
      }),
      ...machine.project({
        ...BASE,
        uuid: 'sm-noop',
        type: 'system',
        subtype: 'session_model',
        timestamp: '2026-12-28T00:00:04Z',
        systemPayload: {
          modelId: 'model-b',
          authType: 'openai',
          reasoningEffort: 'low',
        },
      }),
    ];
    const dividers = emissions
      .map((emission) => ({
        id: emission.sourceRecordId,
        meta: (emission.update as { _meta?: Record<string, unknown> })._meta,
      }))
      .filter(
        (entry) =>
          entry.meta?.['source'] === 'model_change' ||
          entry.meta?.['source'] === 'reasoning_effort_change',
      );

    expect(dividers).toHaveLength(2);
    expect(dividers[0]!.id).toBe('sm-switch');
    expect(dividers[0]!.meta?.['source']).toBe('model_change');
    expect(dividers[1]!.id).toBe('sm-switch');
    expect(dividers[1]!.meta?.['source']).toBe('reasoning_effort_change');
    expect(dividers[1]!.meta?.['reasoningEffortChange']).toEqual({
      previous: 'max',
      next: 'low',
    });
    expect(dividers.some((entry) => entry.id === 'sm-noop')).toBe(false);
  });

  it('does not resurrect a divider when a rewind re-appends a changed binding', () => {
    const dividerIds = (records: Array<Record<string, unknown>>) => {
      const machine = createTranscriptReplayMachine();
      return records
        .flatMap((record) => [
          ...machine.project({ ...BASE, ...record } as never),
        ])
        .map((emission) => ({
          id: emission.sourceRecordId,
          source: (emission.update as { _meta?: Record<string, unknown> })
            ._meta?.['source'],
        }))
        .filter(
          (entry) =>
            entry.source === 'model_change' ||
            entry.source === 'reasoning_effort_change',
        )
        .map((entry) => entry.id);
    };

    const turn = {
      uuid: 'u1',
      type: 'user',
      timestamp: '2026-12-28T00:00:01Z',
      message: { role: 'user', parts: [{ text: 'turn 1' }] },
    };
    const reply = (model: string) => ({
      uuid: 'a1',
      type: 'assistant',
      timestamp: '2026-12-28T00:00:02Z',
      model,
      message: { role: 'model', parts: [{ text: 'reply 1' }] },
    });
    // What `ChatRecordingService.rewindRecording` writes: the rewind record,
    // then the live binding again with every transition field stripped.
    const rewind = (timestamp: string) => ({
      uuid: 'rw',
      type: 'system',
      subtype: 'rewind',
      timestamp,
      systemPayload: { targetTurnIndex: 0 },
    });
    const rebind = (payload: Record<string, unknown>) => ({
      uuid: 'sm-rebind',
      type: 'system',
      subtype: 'session_model',
      timestamp: '2026-12-28T00:00:04Z',
      systemPayload: { authType: 'openai', ...payload },
    });

    // The rewind dropped a model switch: the retained branch ends on model-a
    // while the live binding is already model-b.
    expect(
      dividerIds([
        turn,
        reply('model-a'),
        rewind('2026-12-28T00:00:03Z'),
        rebind({ modelId: 'model-b' }),
      ]),
    ).toEqual([]);

    // Same for an effort the rewind dropped, while a genuine legacy record
    // still replays as a divider.
    expect(
      dividerIds([
        turn,
        reply('model-b'),
        {
          uuid: 'sm-medium',
          type: 'system',
          subtype: 'session_model',
          timestamp: '2026-12-28T00:00:03Z',
          systemPayload: {
            modelId: 'model-b',
            authType: 'openai',
            reasoningEffort: 'medium',
          },
        },
        rewind('2026-12-28T00:00:04Z'),
        { ...rebind({ modelId: 'model-b', reasoningEffort: 'high' }) },
      ]),
    ).toEqual(['sm-medium']);
  });

  it('seeds the replayed previous model from the session-bound model, not a fallback serving model', () => {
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
        model: 'model-f',
        sessionModelId: 'model-a',
        message: { role: 'model', parts: [{ text: 'fallback reply' }] },
      } as never),
      ...machine.project({
        ...BASE,
        uuid: 'sm-effort',
        type: 'system',
        subtype: 'session_model',
        timestamp: '2026-12-28T00:00:03Z',
        systemPayload: {
          modelId: 'model-a',
          authType: 'openai',
          reasoningEffort: 'high',
        },
      }),
    ];
    const dividers = emissions
      .map((emission) => ({
        id: emission.sourceRecordId,
        meta: (emission.update as { _meta?: Record<string, unknown> })._meta,
      }))
      .filter(
        (entry) =>
          entry.meta?.['source'] === 'model_change' ||
          entry.meta?.['source'] === 'reasoning_effort_change',
      );

    expect(dividers).toHaveLength(1);
    expect(dividers[0]!.id).toBe('sm-effort');
    expect(dividers[0]!.meta?.['source']).toBe('reasoning_effort_change');
    expect(dividers[0]!.meta?.['reasoningEffortChange']).toEqual({
      next: 'high',
    });
  });
});
