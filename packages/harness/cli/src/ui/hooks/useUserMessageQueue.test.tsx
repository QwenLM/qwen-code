/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { renderHook } from '../../test-utils/render.js';
import {
  removeByFilter,
  type ModelInputContentBlock,
  type PastedContent,
} from '@qwen-code/core';
import { useUserMessageQueue } from './useUserMessageQueue.js';

interface QueueItem {
  prompt: string | ModelInputContentBlock[];
  commandMode: string;
  queueId?: string;
  sessionId?: string;
  targetAgentId?: string;
  isMeta?: boolean;
  origin?: { kind: string; sessionId?: string };
  pastedContents?: Record<number, PastedContent>;
  skipSlashCommands?: boolean;
  suppressWorkflowKeyword?: boolean;
}

const queueState: { items: QueueItem[]; subscribers: Set<() => void> } = {
  items: [],
  subscribers: new Set(),
};

function notify() {
  for (const s of queueState.subscribers) s();
}

vi.mock('@qwen-code/core', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...(actual as Record<string, unknown>),
    enqueue: vi.fn((cmd: QueueItem) => {
      queueState.items = [...queueState.items, cmd];
      notify();
    }),
    clearCommandQueue: vi.fn(() => {
      queueState.items = [];
      notify();
    }),
    dequeueAllMatching: vi.fn((pred: (cmd: QueueItem) => boolean) => {
      const matched = queueState.items.filter(pred);
      queueState.items = queueState.items.filter((c) => !pred(c));
      notify();
      return matched;
    }),
    removeByFilter: vi.fn((pred: (cmd: QueueItem) => boolean) => {
      const matched = queueState.items.filter(pred);
      queueState.items = queueState.items.filter((c) => !pred(c));
      notify();
      return matched;
    }),
    subscribeToCommandQueue: vi.fn((cb: () => void) => {
      queueState.subscribers.add(cb);
      return () => queueState.subscribers.delete(cb);
    }),
    getCommandQueueSnapshot: vi.fn(() => queueState.items),
  };
});

describe('useUserMessageQueue', () => {
  beforeEach(() => {
    queueState.items = [];
    queueState.subscribers = new Set();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('starts empty', async () => {
    const { result } = await renderHook(() => useUserMessageQueue());
    expect(result.current.messageQueue).toEqual([]);
    expect(result.current.getQueuedMessagesText()).toBe('');
  });

  it('addMessage trims and enqueues a user prompt; messageQueue projects it', async () => {
    const { result } = await renderHook(() => useUserMessageQueue());

    act(() => {
      result.current.addMessage('  hello  ');
    });

    expect(result.current.messageQueue).toEqual(['hello']);
    expect(result.current.getQueuedMessagesText()).toBe('hello');
  });

  it('addMessage drops empty / whitespace-only messages', async () => {
    const { result } = await renderHook(() => useUserMessageQueue());

    act(() => {
      result.current.addMessage('   ');
    });

    expect(result.current.messageQueue).toEqual([]);
  });

  it('marks path-like queued prompts to bypass slash routing', async () => {
    const shouldSkipSlashCommands = vi.fn(() => true);
    const { result } = await renderHook(() =>
      useUserMessageQueue(shouldSkipSlashCommands),
    );

    act(() => {
      result.current.addMessage('/Users/me/project 这里面有啥');
    });

    expect(shouldSkipSlashCommands).toHaveBeenCalledWith(
      '/Users/me/project 这里面有啥',
    );
    expect(queueState.items[0]).toMatchObject({
      skipSlashCommands: true,
    });
  });

  it('preserves the per-prompt ultracode suppression choice', async () => {
    const { result } = await renderHook(() => useUserMessageQueue());

    act(() => {
      result.current.addMessage('ultracode inspect this', {
        suppressWorkflowKeyword: true,
      });
    });

    expect(queueState.items[0]).toMatchObject({
      prompt: 'ultracode inspect this',
      suppressWorkflowKeyword: true,
    });
  });

  it('messageQueue filters out agent-targeted commands', async () => {
    const { result } = await renderHook(() => useUserMessageQueue());

    act(() => {
      queueState.items = [
        { prompt: 'hi', commandMode: 'prompt' },
        { prompt: 'agent', commandMode: 'prompt', targetAgentId: 'a1' },
        { prompt: 'cmd', commandMode: 'slash' },
      ];
      for (const s of queueState.subscribers) s();
    });

    expect(result.current.messageQueue).toEqual(['hi']);
  });

  it('popAllMessages drains user prompts and joins them with double-newline', async () => {
    const { result } = await renderHook(() => useUserMessageQueue());

    act(() => {
      result.current.addMessage('one');
      result.current.addMessage('two');
    });

    let popped: string | undefined;
    act(() => {
      popped = result.current.popAllMessages();
    });

    expect(popped).toBe('one\n\ntwo');
    expect(result.current.messageQueue).toEqual([]);
  });

  it('popAllMessages returns undefined when nothing matches', async () => {
    const { result } = await renderHook(() => useUserMessageQueue());

    let popped: string | undefined = 'sentinel';
    act(() => {
      popped = result.current.popAllMessages();
    });

    expect(popped).toBeUndefined();
  });

  it('stamps queueId and sessionId on addMessage when sessionId is provided', async () => {
    const { result } = await renderHook(() =>
      useUserMessageQueue(undefined, 'sess-1'),
    );

    act(() => {
      result.current.addMessage('queued msg');
    });

    expect(queueState.items[0]).toMatchObject({
      prompt: 'queued msg',
      sessionId: 'sess-1',
      origin: { kind: 'human' },
    });
    expect(typeof queueState.items[0]?.queueId).toBe('string');
    expect(queueState.items[0]?.queueId?.length).toBeGreaterThan(0);
  });

  it('includes bridge-origin and multimodal image commands in messageQueue', async () => {
    const { result } = await renderHook(() =>
      useUserMessageQueue(undefined, 'sess-1'),
    );

    act(() => {
      queueState.items = [
        {
          prompt: 'from desktop',
          commandMode: 'prompt',
          sessionId: 'sess-1',
          origin: { kind: 'human' },
        },
        {
          prompt: [
            { type: 'text', text: 'from mobile' },
            {
              type: 'image',
              source: {
                type: 'base64',
                mediaType: 'image/png',
                data: 'AAAA',
              },
            },
          ],
          commandMode: 'prompt',
          sessionId: 'sess-1',
          origin: { kind: 'bridge', sessionId: 'rc-1' },
        },
        {
          prompt: [
            {
              type: 'image',
              source: {
                type: 'base64',
                mediaType: 'image/jpeg',
                data: 'BBBB',
              },
            },
          ],
          commandMode: 'prompt',
          sessionId: 'sess-1',
          origin: { kind: 'bridge', sessionId: 'rc-1' },
        },
        {
          prompt: 'other session',
          commandMode: 'prompt',
          sessionId: 'sess-2',
          origin: { kind: 'human' },
        },
      ];
      notify();
    });

    expect(result.current.messageQueue).toEqual([
      'from desktop',
      'from mobile [Image]',
      '[Image]',
    ]);
  });

  it('popAllMessages uses removeByFilter and restores both local and bridge images as placeholders', async () => {
    const { result } = await renderHook(() =>
      useUserMessageQueue(undefined, 'sess-1'),
    );

    act(() => {
      queueState.items = [
        {
          prompt: 'local [Image #0]',
          commandMode: 'prompt',
          sessionId: 'sess-1',
          origin: { kind: 'human' },
          pastedContents: {
            0: {
              id: 0,
              type: 'image',
              content: 'LOCAL_B64',
              mediaType: 'image/png',
              filename: 'local.png',
            },
          },
        },
        {
          prompt: [
            { type: 'text', text: 'mobile check' },
            {
              type: 'image',
              source: {
                type: 'base64',
                mediaType: 'image/jpeg',
                data: 'MOBILE_B64',
              },
            },
          ],
          commandMode: 'prompt',
          sessionId: 'sess-1',
          origin: { kind: 'bridge', sessionId: 'rc-1' },
        },
      ];
      notify();
    });

    let nextId = 5;
    const addedImages: Array<{ id: number; content: PastedContent }> = [];
    const target = {
      reserveImagePasteIds: (count: number) =>
        Array.from({ length: count }, () => nextId++),
      addImagePaste: (id: number, content: PastedContent) => {
        addedImages.push({ id, content });
      },
    };

    let popped: string | undefined;
    act(() => {
      popped = result.current.popAllMessages(target);
    });

    expect(removeByFilter).toHaveBeenCalled();
    expect(popped).toBe('local [Image #5]\n\nmobile check [Image #6]');
    expect(addedImages).toEqual([
      {
        id: 5,
        content: {
          id: 5,
          type: 'image',
          content: 'LOCAL_B64',
          mediaType: 'image/png',
          filename: 'local.png',
        },
      },
      {
        id: 6,
        content: {
          id: 6,
          type: 'image',
          content: 'MOBILE_B64',
          mediaType: 'image/jpeg',
          filename: 'Pasted image',
        },
      },
    ]);
    expect(result.current.messageQueue).toEqual([]);
  });

  it('does not append duplicate [Image] tag when bridge text already carries [Image #n] placeholders', async () => {
    const { result } = await renderHook(() =>
      useUserMessageQueue(undefined, 'sess-1'),
    );

    act(() => {
      queueState.items = [
        {
          prompt: [
            { type: 'text', text: '[Image #0]图里有什么？' },
            {
              type: 'image',
              source: {
                type: 'base64',
                mediaType: 'image/png',
                data: 'WEB_IMG_B64',
              },
            },
          ],
          commandMode: 'prompt',
          sessionId: 'sess-1',
          origin: { kind: 'bridge', sessionId: 'rc-1' },
        },
      ];
      notify();
    });

    expect(result.current.messageQueue).toEqual(['[Image #0]图里有什么？']);

    let nextId = 3;
    const addedImages: Array<{ id: number; content: PastedContent }> = [];
    let popped: string | undefined;
    act(() => {
      popped = result.current.popAllMessages({
        reserveImagePasteIds: (count: number) =>
          Array.from({ length: count }, () => nextId++),
        addImagePaste: (id: number, content: PastedContent) => {
          addedImages.push({ id, content });
        },
      });
    });

    expect(popped).toBe('[Image #3]图里有什么？');
    expect(addedImages).toHaveLength(1);
    expect(addedImages[0]?.id).toBe(3);
  });
});
