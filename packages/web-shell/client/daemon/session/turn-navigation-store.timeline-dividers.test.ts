/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type {
  DaemonEvent,
  DaemonSessionTranscriptPage,
  DaemonSessionTurnIndexPage,
  DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import {
  createDaemonTurnNavigationStore,
  type DaemonTurnNavigationClient,
} from './turn-navigation-store.js';

describe('createDaemonTurnNavigationStore — timeline divider exclusion', () => {
  it('excludes synthetic replay divider blocks from scanConversation counts and search hits', async () => {
    const turnPage: DaemonSessionTurnIndexPage = {
      v: 1,
      sessionId: 'session-1',
      snapshot: 'snapshot-1',
      totalTurns: 1,
      start: 0,
      turns: [
        {
          ordinal: 0,
          turnId: 'u1',
          kind: 'prompt',
          label: 'Hello',
          promptId: 'prompt-u1',
        },
      ],
    };
    const transcriptPage: DaemonSessionTranscriptPage = {
      v: 1,
      sessionId: 'session-1',
      events: [
        { type: 'user_message_chunk', data: { recordId: 'u1' } } as DaemonEvent,
        {
          type: 'agent_message_chunk',
          data: { recordId: 'a1' },
        } as DaemonEvent,
        {
          type: 'agent_message_chunk',
          data: { recordId: 'div-model' },
        } as DaemonEvent,
        {
          type: 'agent_message_chunk',
          data: { recordId: 'div-effort' },
        } as DaemonEvent,
        {
          type: 'agent_message_chunk',
          data: { recordId: 'div-compaction' },
        } as DaemonEvent,
      ],
      hasMore: false,
      targetRecordId: 'u1',
    };

    const blocksByRecord: Record<string, DaemonTranscriptBlock> = {
      u1: {
        id: 'b-u1',
        kind: 'user',
        text: 'Hello model-b',
        sourceRecordIds: ['u1'],
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      },
      a1: {
        id: 'b-a1',
        kind: 'assistant',
        text: 'Regular assistant reply',
        sourceRecordIds: ['a1'],
        clientReceivedAt: 2,
        createdAt: 2,
        updatedAt: 2,
      },
      'div-model': {
        id: 'b-div-model',
        kind: 'assistant',
        text: 'Model switched: model-b',
        sourceRecordIds: ['div-model'],
        meta: {
          source: 'model_change',
          modelChange: { previousModelId: 'model-a', modelId: 'model-b' },
        },
        clientReceivedAt: 3,
        createdAt: 3,
        updatedAt: 3,
      },
      'div-effort': {
        id: 'b-div-effort',
        kind: 'assistant',
        text: 'Thinking Effort: medium → high',
        sourceRecordIds: ['div-effort'],
        meta: {
          source: 'reasoning_effort_change',
          reasoningEffortChange: { previous: 'medium', next: 'high' },
        },
        clientReceivedAt: 4,
        createdAt: 4,
        updatedAt: 4,
      },
      'div-compaction': {
        id: 'b-div-compaction',
        kind: 'assistant',
        text: 'Context compressed (128000 -> 32000).',
        sourceRecordIds: ['div-compaction'],
        meta: {
          source: 'chat_compression',
          contextCompression: {
            phase: 'done',
            originalTokenCount: 128_000,
            newTokenCount: 32_000,
            originalTokenCountIsEstimated: false,
            newTokenCountIsEstimated: false,
          },
        },
        clientReceivedAt: 5,
        createdAt: 5,
        updatedAt: 5,
      },
    };

    const client: DaemonTurnNavigationClient = {
      owner: {},
      getTurnIndexPage: vi.fn(async () => turnPage),
      getTranscriptPage: vi.fn(async () => transcriptPage),
      materializeTranscriptEvents: (events, nextBlockOrdinal) => {
        const recordIds = events.map(
          (event) => (event.data as { recordId: string }).recordId,
        );
        return {
          blocks: recordIds.map((id) => blocksByRecord[id]!),
          nextBlockOrdinal: nextBlockOrdinal + recordIds.length,
          encounteredRecordIds: recordIds,
        };
      },
    };

    const store = createDaemonTurnNavigationStore();
    store.configure({ sessionId: 'session-1', supported: true, client });
    await vi.waitFor(() => expect(store.getSnapshot().mode).toBe('ready'));

    // Also include live divider blocks to confirm remainingLive ignores them.
    store.observeLiveBlocks([
      blocksByRecord['div-model']!,
      blocksByRecord['div-effort']!,
      blocksByRecord['div-compaction']!,
    ]);

    const allScan = await store.scanConversation('', { isCurrent: () => true });
    expect(allScan.messageCount).toBe(2);

    const modelDividerScan = await store.scanConversation('Model switched', {
      isCurrent: () => true,
    });
    expect(modelDividerScan.hits).toEqual([]);
    expect(modelDividerScan.matchCount).toBe(0);

    const effortDividerScan = await store.scanConversation('Thinking Effort', {
      isCurrent: () => true,
    });
    expect(effortDividerScan.hits).toEqual([]);

    const compactionDividerScan = await store.scanConversation(
      'Context compressed',
      { isCurrent: () => true },
    );
    expect(compactionDividerScan.hits).toEqual([]);
  });
});
