/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type {
  DaemonStatusTranscriptBlock,
  DaemonTextTranscriptBlock,
  DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import {
  projectStreamingTailResult,
  transcriptBlocksToLocalizedMessages,
} from './useMessages';

const t = (key: string) => key;

function makeTextBlock(
  overrides: Partial<DaemonTextTranscriptBlock> &
    Pick<DaemonTextTranscriptBlock, 'id' | 'kind' | 'text'>,
): DaemonTextTranscriptBlock {
  return {
    clientReceivedAt: 1_000,
    ...overrides,
  };
}

function makeModLogBlock(
  id: string,
  text: string,
): DaemonStatusTranscriptBlock {
  return {
    id,
    kind: 'status',
    variant: 'info',
    source: 'mod_log',
    text,
    clientReceivedAt: 1_500,
  };
}

describe('projectStreamingTailResult', () => {
  it('emits a replace-one delta for assistant and thinking streaming appends', () => {
    const user = makeTextBlock({ id: 'u-1', kind: 'user', text: 'hello' });
    const assistant = makeTextBlock({
      id: 'a-1',
      kind: 'assistant',
      text: 'hel',
      streaming: true,
    });
    const previousMessages = transcriptBlocksToLocalizedMessages(
      [user, assistant],
      t,
    );
    const nextBlocks: DaemonTranscriptBlock[] = [
      user,
      { ...assistant, text: 'hello world' },
    ];

    const result = projectStreamingTailResult(
      { blocks: [user, assistant], messages: previousMessages, t },
      nextBlocks,
      t,
    );

    expect(result).toBeDefined();
    expect(result!.messages).toEqual(
      transcriptBlocksToLocalizedMessages(nextBlocks, t),
    );
    expect(result!.delta).toEqual({
      kind: 'replace-one',
      previous: previousMessages,
      index: 1,
    });
    expect(result!.delta?.previous).toBe(previousMessages);

    const thought = makeTextBlock({
      id: 't-1',
      kind: 'thought',
      text: 'step 1',
      streaming: true,
    });
    const thoughtMessages = transcriptBlocksToLocalizedMessages(
      [user, thought],
      t,
    );
    const thoughtResult = projectStreamingTailResult(
      { blocks: [user, thought], messages: thoughtMessages, t },
      [user, { ...thought, text: 'step 1, step 2' }],
      t,
    );
    expect(thoughtResult?.delta).toEqual({
      kind: 'replace-one',
      previous: thoughtMessages,
      index: 1,
    });
  });

  it('points replace-one index before trailing mod_log status messages', () => {
    const user = makeTextBlock({ id: 'u-1', kind: 'user', text: 'hello' });
    const assistant = makeTextBlock({
      id: 'a-1',
      kind: 'assistant',
      text: 'part 1',
      streaming: true,
    });
    const modLog = makeModLogBlock('m-1', 'mod applied');
    const previousBlocks: DaemonTranscriptBlock[] = [user, assistant, modLog];
    const previousMessages = transcriptBlocksToLocalizedMessages(
      previousBlocks,
      t,
    );
    const nextBlocks: DaemonTranscriptBlock[] = [
      user,
      { ...assistant, text: 'part 1 + part 2' },
      modLog,
    ];

    const result = projectStreamingTailResult(
      { blocks: previousBlocks, messages: previousMessages, t },
      nextBlocks,
      t,
    );

    expect(result).toBeDefined();
    expect(result!.messages).toHaveLength(3);
    expect(result!.messages[2]).toBe(previousMessages[2]);
    expect(result!.delta).toEqual({
      kind: 'replace-one',
      previous: previousMessages,
      index: 1,
    });
    expect(result!.delta?.previous).toBe(previousMessages);
  });

  it('omits delta when an insight marker forces tail re-projection', () => {
    const user = makeTextBlock({ id: 'u-1', kind: 'user', text: 'analyze' });
    const assistant = makeTextBlock({
      id: 'a-1',
      kind: 'assistant',
      text: '{"insight_progress":{"stage":"scanning","progress":10}',
      streaming: true,
    });
    const previousMessages = transcriptBlocksToLocalizedMessages(
      [user, assistant],
      t,
    );
    const nextBlocks: DaemonTranscriptBlock[] = [
      user,
      { ...assistant, text: `${assistant.text}}` },
    ];

    const result = projectStreamingTailResult(
      { blocks: [user, assistant], messages: previousMessages, t },
      nextBlocks,
      t,
    );

    expect(result).toBeDefined();
    expect(result!.delta).toBeUndefined();
    expect(result!.messages[0]).toBe(previousMessages[0]);
    expect(result!.messages).toMatchObject([
      { role: 'user' },
      { role: 'insight_progress' },
    ]);
  });

  it('returns undefined when streaming tail fast path must bail out', () => {
    const user = makeTextBlock({ id: 'u-1', kind: 'user', text: 'hello' });
    const assistant = makeTextBlock({
      id: 'a-1',
      kind: 'assistant',
      text: 'abc',
      streaming: true,
    });
    const previousMessages = transcriptBlocksToLocalizedMessages(
      [user, assistant],
      t,
    );

    expect(
      projectStreamingTailResult(
        { blocks: [user, assistant], messages: previousMessages, t },
        [
          { ...user, text: 'edited' },
          { ...assistant, text: 'abcd' },
        ],
        t,
      ),
    ).toBeUndefined();

    expect(
      projectStreamingTailResult(
        { blocks: [user, assistant], messages: previousMessages, t },
        [user, { ...assistant, text: 'replaced' }],
        t,
      ),
    ).toBeUndefined();

    expect(
      projectStreamingTailResult(
        {
          blocks: [user, assistant],
          messages: previousMessages,
          t,
          blockChangeSummary: {
            source: {},
            revision: 1,
            tailAppendBarrierRevision: 1,
          },
        },
        [user, { ...assistant, text: 'abcd' }],
        t,
        {
          source: {},
          revision: 2,
          tailAppendBarrierRevision: 1,
          tailBlockId: assistant.id,
        },
      ),
    ).toBeUndefined();

    const source = {};
    expect(
      projectStreamingTailResult(
        {
          blocks: [user, assistant],
          messages: previousMessages,
          t,
          blockChangeSummary: {
            source,
            revision: 1,
            tailAppendBarrierRevision: 1,
          },
        },
        [user, { ...assistant, text: 'ab' }],
        t,
        {
          source,
          revision: 2,
          tailAppendBarrierRevision: 1,
          tailBlockId: assistant.id,
        },
      ),
    ).toBeUndefined();
  });
});
