/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  appendLocalUserTranscriptMessage,
  createDaemonTranscriptState,
  normalizeDaemonEvent,
  reduceDaemonSessionEvents,
  reduceDaemonTranscriptEvents,
  type DaemonEvent,
  type DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';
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

  it.each([true, undefined])(
    'syncs selections after a local first prompt echo (initialSelection: %s)',
    (initialSelection) => {
      const events: DaemonEvent[] = [
        {
          v: 1,
          type: 'model_switched',
          data: {
            sessionId: 's',
            previousModelId: 'a',
            modelId: 'b',
            initialSelection,
          },
        },
        {
          v: 1,
          type: 'session_update',
          data: {
            sessionId: 's',
            update: {
              sessionUpdate: 'config_option_update',
              configOptions: [{ id: 'reasoning_effort', currentValue: 'high' }],
              _meta: {
                qwenInitialSelection: initialSelection,
                qwenReasoningEffortChange: { previous: 'medium', next: 'high' },
              },
            },
          },
        },
      ];
      const view = reduceDaemonSessionEvents(events);
      expect(view.currentModelId).toBe('b');
      expect(view.lastSessionUpdate).toEqual(events[1]!.data);
      const echo = appendLocalUserTranscriptMessage(
        createDaemonTranscriptState(),
        'first question',
      );
      const state = reduceDaemonTranscriptEvents(
        echo,
        events.flatMap((event) => normalizeDaemonEvent(event)),
      );
      const messages = transcriptBlocksToDaemonMessages(state.blocks);
      expect(
        messages.map((m) => (m.role === 'system' ? m.source : m.role)),
      ).toEqual(
        initialSelection
          ? ['user']
          : ['user', 'model_change', 'reasoning_effort_change'],
      );
    },
  );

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

  it('ignores structured model switches whose previous model is unknown', () => {
    const messages = transcriptBlocksToDaemonMessages([
      userBlock('u1', 'hi', 1),
      statusBlock('m1', 'Model switched: model-a', 2, {
        data: { modelId: 'model-a' },
      }),
    ]);
    expect(messages.map((m) => m.id)).toEqual(['u1']);
  });

  it('keeps model dividers in historical slices that start with a replayed notice', () => {
    const replayedModel = assistantBlock('rm1', 'Model switched: model-b', 3, {
      qwenDiscreteMessage: true,
      source: 'model_change',
      modelChange: { previousModelId: 'model-a', modelId: 'model-b' },
    });
    const messages = transcriptBlocksToDaemonMessages(
      [replayedModel, userBlock('u1', 'next', 4)],
      { assumePriorConversation: true },
    );
    expect(messages.map((m) => m.id)).toEqual(['rm1', 'u1']);
  });

  it('emits model dividers after thought and plan content', () => {
    const thought = {
      id: 't1',
      kind: 'thought',
      text: 'thinking',
      streaming: false,
      clientReceivedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    } as DaemonTranscriptBlock;
    const plan = {
      sessionUpdate: 'plan',
      entries: [{ content: 'step', priority: 'high', status: 'pending' }],
    };
    const switchBlock = statusBlock('m1', 'Model switched: model-b', 3, {
      data: { previousModelId: 'model-a', modelId: 'model-b' },
    });
    const afterThought = transcriptBlocksToDaemonMessages([
      thought,
      statusBlock('m2', 'Model switched: model-b', 2, {
        data: { previousModelId: 'model-a', modelId: 'model-b' },
      }),
    ]);
    expect(afterThought.map((m) => m.id)).toEqual(['t1', 'm2']);
    const afterPlan = transcriptBlocksToDaemonMessages([
      statusBlock('p1', `plan: ${JSON.stringify(plan)}`, 1),
      switchBlock,
    ]);
    expect(afterPlan.map((m) => m.id)).toEqual(['p1', 'm1']);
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
