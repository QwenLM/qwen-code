// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonTextTranscriptBlock,
  DaemonToolTranscriptBlock,
  DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import {
  projectAppendedTailResult,
  reuseUnchangedProjectedPrefix,
  transcriptBlocksToLocalizedMessages,
  useMessagesFromBlocks,
} from './useMessages';
import type { Message } from '../adapters/types';
import { getTranslator } from '../i18n';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const hookState = vi.hoisted(() => ({
  connection: {
    sessionId: 'session-1',
    status: 'connected',
    loadingTranscript: false,
    catchingUp: false,
  },
  client: { resolveSubagentSession: vi.fn() },
}));

const adapterSpies = vi.hoisted(() => ({
  projectedCounts: [] as number[],
}));

vi.mock('../adapters/transcriptToMessages', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../adapters/transcriptToMessages')>();
  return {
    ...actual,
    transcriptBlocksToDaemonMessages: (
      ...args: Parameters<typeof actual.transcriptBlocksToDaemonMessages>
    ) => {
      adapterSpies.projectedCounts.push(args[0].length);
      return actual.transcriptBlocksToDaemonMessages(...args);
    },
  };
});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => hookState.connection,
  useTranscriptBlocks: () => [],
  useWorkspace: () => ({ client: hookState.client }),
}));

const t = getTranslator('en');

function makeUserBlock(
  id: string,
  text: string,
  extra?: Partial<DaemonTextTranscriptBlock>,
): DaemonTextTranscriptBlock {
  return {
    id,
    kind: 'user',
    text,
    streaming: false,
    clientReceivedAt: 1_000,
    ...extra,
  };
}

function makeAssistantBlock(
  id: string,
  text: string,
  extra?: Partial<DaemonTextTranscriptBlock>,
): DaemonTextTranscriptBlock {
  return {
    id,
    kind: 'assistant',
    text,
    streaming: false,
    clientReceivedAt: 1_000,
    ...extra,
  };
}

function makeToolBlock(
  id: string,
  toolCallId: string,
  status: DaemonToolTranscriptBlock['status'],
): DaemonToolTranscriptBlock {
  return {
    id,
    kind: 'tool',
    toolCallId,
    toolName: 'Read',
    title: 'Read file',
    status,
    clientReceivedAt: 1_000,
  };
}

afterEach(() => {
  adapterSpies.projectedCounts = [];
  hookState.connection.sessionId = 'session-1';
  vi.clearAllMocks();
});

describe('projectAppendedTailResult messages', () => {
  it('projects only the appended user block and preserves all prefix message references', () => {
    const prefixBlocks: DaemonTranscriptBlock[] = [];
    for (let index = 0; index < 40; index += 1) {
      prefixBlocks.push(makeUserBlock(`u-${index}`, `prompt ${index}`));
      prefixBlocks.push(makeAssistantBlock(`a-${index}`, `reply ${index}`));
    }
    const previousMessages = transcriptBlocksToLocalizedMessages(
      prefixBlocks,
      t,
    );
    adapterSpies.projectedCounts = [];

    const appended = makeUserBlock('local-user-1', 'new message');
    const nextBlocks = [...prefixBlocks, appended];
    const incremental = projectAppendedTailResult(
      { blocks: prefixBlocks, messages: previousMessages, t },
      nextBlocks,
      t,
    )?.messages;

    expect(incremental).toBeDefined();
    expect(adapterSpies.projectedCounts).toEqual([1]);
    expect(incremental).toHaveLength(previousMessages.length + 1);
    for (let index = 0; index < previousMessages.length; index += 1) {
      expect(incremental![index]).toBe(previousMessages[index]);
    }
    expect(incremental).toEqual(
      transcriptBlocksToLocalizedMessages(nextBlocks, t),
    );
  });

  it('bails out when a prefix block was replaced in place, even if the tail grew', () => {
    // The optimistic attachment patch COW-replaces a prefix user block, so a
    // longer array is not proof that the prefix is untouched.
    const prefixBlocks: DaemonTranscriptBlock[] = [
      makeUserBlock('u-1', 'first'),
      makeAssistantBlock('a-1', 'answer'),
    ];
    const previousMessages = transcriptBlocksToLocalizedMessages(
      prefixBlocks,
      t,
    );
    const replaced: DaemonTranscriptBlock[] = [
      makeUserBlock('u-1', 'first'),
      prefixBlocks[1]!,
      makeUserBlock('local-user-1', 'new message'),
    ];

    expect(
      projectAppendedTailResult(
        { blocks: prefixBlocks, messages: previousMessages, t },
        replaced,
        t,
      )?.messages,
    ).toBeUndefined();
  });

  it('bails out when the block array shrank or stayed the same length', () => {
    const prefixBlocks: DaemonTranscriptBlock[] = [
      makeUserBlock('u-1', 'first'),
      makeAssistantBlock('a-1', 'answer'),
      makeUserBlock('u-2', 'second'),
    ];
    const previousMessages = transcriptBlocksToLocalizedMessages(
      prefixBlocks,
      t,
    );
    const previous = { blocks: prefixBlocks, messages: previousMessages, t };

    expect(
      projectAppendedTailResult(previous, prefixBlocks.slice(0, 2), t)
        ?.messages,
    ).toBeUndefined();
    expect(
      projectAppendedTailResult(previous, prefixBlocks.slice(0, 1), t)
        ?.messages,
    ).toBeUndefined();
    expect(
      projectAppendedTailResult(previous, [], t)?.messages,
    ).toBeUndefined();
    expect(
      projectAppendedTailResult(previous, [...prefixBlocks], t)?.messages,
    ).toBeUndefined();
  });

  it('bails out when the translator instance changed', () => {
    const prefixBlocks: DaemonTranscriptBlock[] = [
      makeUserBlock('u-1', 'first'),
    ];
    const previousMessages = transcriptBlocksToLocalizedMessages(
      prefixBlocks,
      t,
    );

    expect(
      projectAppendedTailResult(
        { blocks: prefixBlocks, messages: previousMessages, t },
        [...prefixBlocks, makeUserBlock('local-user-1', 'new message')],
        getTranslator('zh-CN'),
      )?.messages,
    ).toBeUndefined();
  });

  it('supports appending multiple standalone user blocks including mid-turn injections', () => {
    const prefixBlocks: DaemonTranscriptBlock[] = [
      makeUserBlock('u-1', 'first'),
      makeAssistantBlock('a-1', 'answer'),
    ];
    const previousMessages = transcriptBlocksToLocalizedMessages(
      prefixBlocks,
      t,
    );
    const nextBlocks: DaemonTranscriptBlock[] = [
      ...prefixBlocks,
      makeUserBlock('injected-1', 'steer now', {
        meta: { source: 'mid_turn_message_injected' },
      } as Partial<DaemonTextTranscriptBlock>),
      makeUserBlock('local-user-2', 'follow up'),
    ];

    const incremental = projectAppendedTailResult(
      { blocks: prefixBlocks, messages: previousMessages, t },
      nextBlocks,
      t,
    )?.messages;

    expect(incremental).toBeDefined();
    expect(incremental![0]).toBe(previousMessages[0]);
    expect(incremental![1]).toBe(previousMessages[1]);
    expect(incremental).toEqual(
      transcriptBlocksToLocalizedMessages(nextBlocks, t),
    );
  });

  it('falls back for non-user, background-turn, duplicate-id, or promptId-inheriting tail blocks', () => {
    const prefixBlocks: DaemonTranscriptBlock[] = [
      makeUserBlock('u-1', 'first'),
      makeAssistantBlock('a-1', 'answer'),
    ];
    const previousMessages = transcriptBlocksToLocalizedMessages(
      prefixBlocks,
      t,
    );
    const previous = { blocks: prefixBlocks, messages: previousMessages, t };

    expect(
      projectAppendedTailResult(
        previous,
        [...prefixBlocks, makeAssistantBlock('a-2', 'more')],
        t,
      )?.messages,
    ).toBeUndefined();

    expect(
      projectAppendedTailResult(
        previous,
        [...prefixBlocks, makeUserBlock('u-1', 'duplicate id')],
        t,
      )?.messages,
    ).toBeUndefined();

    expect(
      projectAppendedTailResult(
        previous,
        [
          ...prefixBlocks,
          makeUserBlock('bg-1', 'completed', {
            meta: { source: 'background_task_completed' },
          } as Partial<DaemonTextTranscriptBlock>),
        ],
        t,
      )?.messages,
    ).toBeUndefined();

    expect(
      projectAppendedTailResult(
        previous,
        [
          ...prefixBlocks,
          makeUserBlock('bg-2', 'started', {
            backgroundTurn: {
              turnId: 'bg-turn-1',
              taskId: 'task-1',
              kind: 'agent',
              startedAt: 2_000,
            },
          }),
        ],
        t,
      )?.messages,
    ).toBeUndefined();

    const bgPrefix: DaemonTranscriptBlock[] = [
      makeAssistantBlock('a-bg', 'bg start', {
        backgroundTurn: {
          turnId: 'bg-turn-1',
          taskId: 'task-1',
          kind: 'agent',
          startedAt: 1_500,
        },
      }),
    ];
    const bgMessages = transcriptBlocksToLocalizedMessages(bgPrefix, t);
    expect(
      projectAppendedTailResult(
        { blocks: bgPrefix, messages: bgMessages, t },
        [
          ...bgPrefix,
          makeUserBlock('u-bg-child', 'inherits background turn', {
            promptId: 'bg-turn-1',
          }),
        ],
        t,
      )?.messages,
    ).toBeUndefined();
  });
});

describe('reuseUnchangedProjectedPrefix', () => {
  it('reuses unchanged prefix references when tail grows with assistant or tool blocks', () => {
    const blocks1: DaemonTranscriptBlock[] = [
      makeUserBlock('u-1', 'first'),
      makeAssistantBlock('a-1', 'reply 1'),
      makeUserBlock('u-2', 'second'),
    ];
    const messages1 = transcriptBlocksToLocalizedMessages(blocks1, t);

    const blocks2: DaemonTranscriptBlock[] = [
      ...blocks1,
      makeAssistantBlock('a-2', 'reply 2', { streaming: true }),
    ];
    const fresh2 = transcriptBlocksToLocalizedMessages(blocks2, t);
    const stabilized = reuseUnchangedProjectedPrefix(
      { blocks: blocks1, messages: messages1, t },
      blocks2,
      fresh2,
      t,
    );

    expect(stabilized).toHaveLength(4);
    expect(stabilized[0]).toBe(messages1[0]);
    expect(stabilized[1]).toBe(messages1[1]);
    expect(stabilized[2]).toBe(messages1[2]);
    expect(stabilized[3]).toBe(fresh2[3]);
  });

  it('replaces a mutated earlier tool_group while preserving unrelated prefix and suffix rows', () => {
    const blocks1: DaemonTranscriptBlock[] = [
      makeUserBlock('u-1', 'first'),
      makeToolBlock('t-1', 'call-1', 'in_progress'),
      makeAssistantBlock('a-1', 'interim'),
    ];
    const messages1 = transcriptBlocksToLocalizedMessages(blocks1, t);

    const blocks2: DaemonTranscriptBlock[] = [
      ...blocks1,
      makeToolBlock('t-1-done', 'call-1', 'completed'),
    ];
    const fresh2 = transcriptBlocksToLocalizedMessages(blocks2, t);
    const stabilized = reuseUnchangedProjectedPrefix(
      { blocks: blocks1, messages: messages1, t },
      blocks2,
      fresh2,
      t,
    );

    expect(stabilized[0]).toBe(messages1[0]);
    expect(stabilized[1]).not.toBe(messages1[1]);
    expect(stabilized[1]).toEqual(fresh2[1]);
    expect(stabilized[2]).toBe(messages1[2]);
  });

  it('does not treat distinct non-plain objects (e.g. Blob) as equal', () => {
    const blobA = new Blob(['a'], { type: 'text/plain' });
    const blobB = new Blob(['b'], { type: 'text/plain' });
    const blockA = makeUserBlock('u-1', 'file', {
      files: [{ name: 'a.txt', mimeType: 'text/plain', data: blobA }],
    });
    const blockB = makeUserBlock('u-1', 'file', {
      files: [{ name: 'a.txt', mimeType: 'text/plain', data: blobB }],
    });
    const msgA = transcriptBlocksToLocalizedMessages([blockA], t);
    const msgB = transcriptBlocksToLocalizedMessages([blockB], t);

    const stabilized = reuseUnchangedProjectedPrefix(
      { blocks: [blockA], messages: msgA, t },
      [blockA, makeUserBlock('u-2', 'other')],
      [
        msgB[0],
        ...transcriptBlocksToLocalizedMessages(
          [makeUserBlock('u-2', 'other')],
          t,
        ),
      ],
      t,
    );

    expect(stabilized[0]).toBe(msgB[0]);
  });
});

describe('useMessagesFromBlocks incremental tail append', () => {
  it('avoids full re-projection and preserves history references when appending a local user message', () => {
    const historyBlocks: DaemonTranscriptBlock[] = [];
    for (let index = 0; index < 60; index += 1) {
      historyBlocks.push(makeUserBlock(`u-${index}`, `prompt ${index}`));
      historyBlocks.push(makeAssistantBlock(`a-${index}`, `reply ${index}`));
    }

    let rendered: Message[] = [];
    function Harness({ blocks }: { blocks: readonly DaemonTranscriptBlock[] }) {
      rendered = useMessagesFromBlocks(t, blocks);
      return null;
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() => {
        root.render(createElement(Harness, { blocks: historyBlocks }));
      });
      const before = rendered;
      expect(before).toHaveLength(120);
      adapterSpies.projectedCounts = [];

      const nextBlocks = [
        ...historyBlocks,
        makeUserBlock('local-user-1', 'instant send'),
      ];
      act(() => {
        root.render(createElement(Harness, { blocks: nextBlocks }));
      });

      expect(adapterSpies.projectedCounts).toEqual([1]);
      expect(rendered).toHaveLength(121);
      for (let index = 0; index < before.length; index += 1) {
        expect(rendered[index]).toBe(before[index]);
      }
      expect(rendered[120]).toMatchObject({
        id: 'local-user-1',
        role: 'user',
        content: 'instant send',
      });
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('does not re-project blocks when only background-agent reconciliation updates', async () => {
    const blocks: DaemonTranscriptBlock[] = [
      makeUserBlock('u-1', 'run agent'),
      {
        id: 't-agent',
        kind: 'tool',
        toolCallId: 'agent-call-1',
        toolName: 'Agent',
        title: 'Explore',
        status: 'in_progress',
        clientReceivedAt: 1_000,
        rawInput: { run_in_background: true },
        rawOutput: { status: 'async_launched', agentId: 'sub-1' },
      } as DaemonToolTranscriptBlock,
    ];
    let resolveAgent!: (value: { status: 'completed' }) => void;
    hookState.client.resolveSubagentSession.mockReturnValueOnce(
      new Promise<{ status: 'completed' }>((resolve) => {
        resolveAgent = resolve;
      }),
    );

    let rendered: Message[] = [];
    function Harness({ items }: { items: readonly DaemonTranscriptBlock[] }) {
      rendered = useMessagesFromBlocks(t, items);
      return null;
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() => {
        root.render(createElement(Harness, { items: blocks }));
      });
      const initialUser = rendered[0];
      expect(adapterSpies.projectedCounts).toEqual([2]);
      adapterSpies.projectedCounts = [];

      await act(async () => {
        resolveAgent({ status: 'completed' });
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(adapterSpies.projectedCounts).toEqual([]);
      expect(rendered[0]).toBe(initialUser);
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });
});

describe('projectAppendedTailResult', () => {
  it('emits an append-tail delta matching full transcript projection', () => {
    const prefixBlocks: DaemonTranscriptBlock[] = [
      makeUserBlock('u-1', 'first'),
      makeAssistantBlock('a-1', 'reply'),
    ];
    const previousMessages = transcriptBlocksToLocalizedMessages(
      prefixBlocks,
      t,
    );
    const nextBlocks = [...prefixBlocks, makeUserBlock('u-2', 'follow-up')];

    const result = projectAppendedTailResult(
      { blocks: prefixBlocks, messages: previousMessages, t },
      nextBlocks,
      t,
    );

    expect(result).toBeDefined();
    expect(result!.messages).toEqual(
      transcriptBlocksToLocalizedMessages(nextBlocks, t),
    );
    expect(result!.delta).toEqual({
      kind: 'append-tail',
      previous: previousMessages,
      appendedStartIndex: previousMessages.length,
    });
    expect(result!.delta?.previous).toBe(previousMessages);
  });

  it('returns undefined when incremental tail append must bail out', () => {
    const prefixBlocks: DaemonTranscriptBlock[] = [
      makeUserBlock('u-1', 'first'),
      makeAssistantBlock('a-1', 'reply'),
    ];
    const previousMessages = transcriptBlocksToLocalizedMessages(
      prefixBlocks,
      t,
    );

    expect(
      projectAppendedTailResult(
        { blocks: prefixBlocks, messages: previousMessages, t },
        [...prefixBlocks, makeAssistantBlock('a-2', 'non-user tail')],
        t,
      ),
    ).toBeUndefined();
    expect(
      projectAppendedTailResult(
        { blocks: prefixBlocks, messages: previousMessages, t },
        [
          makeUserBlock('u-1', 'edited'),
          prefixBlocks[1]!,
          makeUserBlock('u-2', 'next'),
        ],
        t,
      ),
    ).toBeUndefined();
  });
});
