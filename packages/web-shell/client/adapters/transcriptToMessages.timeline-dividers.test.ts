/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import {
  assistantBlockRendersAsSystemNotice,
  transcriptBlocksToDaemonMessages,
} from './transcriptToMessages';

function userBlock(
  id: string,
  text: string,
  ts: number,
): DaemonTranscriptBlock {
  return {
    id,
    kind: 'user',
    text,
    streaming: false,
    clientReceivedAt: ts,
    createdAt: ts,
    updatedAt: ts,
  };
}

function assistantBlock(
  id: string,
  text: string,
  ts: number,
  meta?: Record<string, unknown>,
  streaming = false,
): DaemonTranscriptBlock {
  return {
    id,
    kind: 'assistant',
    text,
    streaming,
    ...(meta ? { meta } : {}),
    clientReceivedAt: ts,
    createdAt: ts,
    updatedAt: ts,
  };
}

function statusBlock(
  id: string,
  text: string,
  ts: number,
  extra?: Partial<Extract<DaemonTranscriptBlock, { kind: 'status' }>>,
): DaemonTranscriptBlock {
  return {
    id,
    kind: 'status',
    text,
    clientReceivedAt: ts,
    createdAt: ts,
    updatedAt: ts,
    ...extra,
  };
}

describe('transcriptBlocksToDaemonMessages — timeline dividers', () => {
  it('suppresses model and effort dividers before any conversation turn exists', () => {
    const messages = transcriptBlocksToDaemonMessages([
      statusBlock('m0', 'Model switched: model-b', 1, {
        data: { previousModelId: 'model-a', modelId: 'model-b' },
      }),
      statusBlock('e0', 'Thinking Effort: medium → high', 2, {
        source: 'reasoning_effort_change',
        data: { previous: 'medium', next: 'high' },
      }),
    ]);
    expect(messages).toEqual([]);
  });

  it('projects live model switch and Thinking Effort dividers in order after conversation starts', () => {
    const messages = transcriptBlocksToDaemonMessages([
      userBlock('u1', 'first question', 1),
      assistantBlock('a1', 'first answer', 2),
      statusBlock('m1', 'Model switched: model-b', 3, {
        data: {
          previousModelId: 'model-a',
          previousModelLabel: 'Model A',
          modelId: 'model-b',
          modelLabel: 'Model B',
        },
      }),
      statusBlock('e1', 'Thinking Effort: medium → high', 4, {
        source: 'reasoning_effort_change',
        data: { previous: 'medium', next: 'high' },
      }),
      userBlock('u2', 'second question', 5),
    ]);

    expect(
      messages.map((m) =>
        m.role === 'system' ? `${m.role}:${m.source}` : m.role,
      ),
    ).toEqual([
      'user',
      'assistant',
      'system:model_change',
      'system:reasoning_effort_change',
      'user',
    ]);
    expect(messages[2]).toMatchObject({
      role: 'system',
      source: 'model_change',
      data: {
        previousModelId: 'model-a',
        previousModelLabel: 'Model A',
        modelId: 'model-b',
        modelLabel: 'Model B',
      },
    });
    expect(messages[3]).toMatchObject({
      role: 'system',
      source: 'reasoning_effort_change',
      data: { previous: 'medium', next: 'high' },
    });
  });

  it('drops no-op model switches and no-op effort changes', () => {
    const messages = transcriptBlocksToDaemonMessages([
      userBlock('u1', 'hi', 1),
      statusBlock('m1', 'Model switched: model-a', 2, {
        data: { previousModelId: 'model-a', modelId: 'model-a' },
      }),
      statusBlock('e1', 'Thinking Effort: high → high', 3, {
        source: 'reasoning_effort_change',
        data: { previous: 'high', next: 'high' },
      }),
    ]);
    expect(messages.map((m) => m.id)).toEqual(['u1']);
  });

  it('projects replayed discrete model, effort, and automatic compaction blocks as system notices', () => {
    const replayedModel = assistantBlock('rm1', 'Model switched: model-b', 3, {
      qwenDiscreteMessage: true,
      source: 'model_change',
      modelChange: { previousModelId: 'model-a', modelId: 'model-b' },
    });
    const replayedEffort = assistantBlock(
      're1',
      'Thinking Effort: medium → high',
      4,
      {
        qwenDiscreteMessage: true,
        source: 'reasoning_effort_change',
        reasoningEffortChange: { previous: 'medium', next: 'high' },
      },
    );
    const replayedCompaction = assistantBlock(
      'rc1',
      'Context compressed (128000 -> 32000).',
      5,
      {
        qwenDiscreteMessage: true,
        source: 'chat_compression',
        contextCompression: {
          phase: 'done',
          originalTokenCount: 128_000,
          newTokenCount: 32_000,
          originalTokenCountIsEstimated: false,
          newTokenCountIsEstimated: false,
        },
      },
    );

    expect(assistantBlockRendersAsSystemNotice(replayedModel)).toBe(true);
    expect(assistantBlockRendersAsSystemNotice(replayedEffort)).toBe(true);
    expect(assistantBlockRendersAsSystemNotice(replayedCompaction)).toBe(true);

    const messages = transcriptBlocksToDaemonMessages([
      userBlock('u1', 'hi', 1),
      assistantBlock('a1', 'hello', 2),
      replayedModel,
      replayedEffort,
      replayedCompaction,
      assistantBlock('a2', 'after', 6),
    ]);

    expect(
      messages.map((m) =>
        m.role === 'system' ? `${m.id}:${m.source}` : `${m.id}:${m.role}`,
      ),
    ).toEqual([
      'u1:user',
      'a1:assistant',
      'rm1:model_change',
      're1:reasoning_effort_change',
      'rc1:context_compression',
      'a2:assistant',
    ]);
  });
});
