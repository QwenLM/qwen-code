/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import type { Message } from '../adapters/types';
import type { DaemonConnectionState } from '../daemon/session/types';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const hoisted = vi.hoisted(() => ({
  connection: {
    status: 'connected',
    sessionId: 'sess-1',
    models: [
      { id: 'qwen-route:openai:a', label: 'Model A' },
      { id: 'qwen-route:openai:b', label: 'Model B' },
    ],
  } as DaemonConnectionState,
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => hoisted.connection,
  useTranscriptBlocks: () => [],
  useWorkspace: () => ({ client: undefined }),
}));

import { useMessagesFromBlocks } from './useMessages';

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
});

const t = (key: string) => key;

function runHook(blocks: readonly DaemonTranscriptBlock[]): Message[] {
  let latest: Message[] = [];
  function Probe() {
    latest = useMessagesFromBlocks(t, blocks);
    return null;
  }
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(<Probe />);
  });
  mounted.push({ root, container });
  return latest;
}

describe('useMessagesFromBlocks — timeline dividers', () => {
  const userTurn: DaemonTranscriptBlock = {
    id: 'u1',
    kind: 'user',
    text: 'hello',
    streaming: false,
    clientReceivedAt: 1,
    createdAt: 1,
    updatedAt: 1,
  };

  it('resolves friendly model labels for opaque route ids from connection.models', () => {
    hoisted.connection = {
      status: 'connected',
      sessionId: 'sess-1',
      models: [
        { id: 'qwen-route:openai:a', label: 'Model A' },
        { id: 'qwen-route:openai:b', label: 'Model B' },
      ],
    };
    const messages = runHook([
      userTurn,
      {
        id: 'm1',
        kind: 'status',
        text: 'Model switched: qwen-route:openai:b',
        data: {
          previousModelId: 'qwen-route:openai:a',
          modelId: 'qwen-route:openai:b',
        },
        clientReceivedAt: 2,
        createdAt: 2,
        updatedAt: 2,
      },
    ]);

    expect(messages[1]).toMatchObject({
      role: 'system',
      source: 'model_change',
      data: {
        previousModelId: 'qwen-route:openai:a',
        previousModelLabel: 'Model A',
        modelId: 'qwen-route:openai:b',
        modelLabel: 'Model B',
      },
    });
  });

  it('shows pending divider during switch, suppresses duplicate once committed, and hides on empty chat', () => {
    hoisted.connection = {
      status: 'connected',
      sessionId: 'sess-1',
      pendingTimelineChange: {
        kind: 'reasoning_effort',
        sessionId: 'sess-1',
        token: 1,
        previous: 'medium',
        next: 'high',
      },
    };

    // Empty conversation: no pending divider
    expect(runHook([])).toEqual([]);

    // Active conversation: pending divider appended
    const pendingMessages = runHook([userTurn]);
    expect(pendingMessages).toHaveLength(2);
    expect(pendingMessages[1]).toMatchObject({
      role: 'system',
      source: 'reasoning_effort_change',
      data: { previous: 'medium', next: 'high', pending: true },
    });

    // Matching committed divider at tail: no duplicate pending row
    const committedMessages = runHook([
      userTurn,
      {
        id: 'e1',
        kind: 'status',
        source: 'reasoning_effort_change',
        text: 'Thinking Effort: medium → high',
        data: { previous: 'medium', next: 'high' },
        clientReceivedAt: 3,
        createdAt: 3,
        updatedAt: 3,
      },
    ]);
    expect(committedMessages).toHaveLength(2);
    expect(committedMessages[1]).toMatchObject({
      id: 'e1',
      role: 'system',
      source: 'reasoning_effort_change',
      data: { previous: 'medium', next: 'high' },
    });
  });

  it('inserts a pending divider ahead of messages sent during the switch', () => {
    hoisted.connection = {
      status: 'connected',
      sessionId: 'sess-1',
      pendingTimelineChange: {
        kind: 'model',
        sessionId: 'sess-1',
        token: 2,
        startedAt: 2,
        previousModelId: 'qwen-route:openai:a',
        modelId: 'qwen-route:openai:b',
      },
    };
    const secondUser: DaemonTranscriptBlock = {
      id: 'u2',
      kind: 'user',
      text: 'sent during switch',
      streaming: false,
      clientReceivedAt: 3,
      createdAt: 3,
      updatedAt: 3,
    };

    const messages = runHook([userTurn, secondUser]);
    expect(messages.map((m) => m.id)).toEqual([
      'u1',
      'pending-timeline-model:2',
      'u2',
    ]);
    expect(messages[messages.length - 1]?.role).toBe('user');
  });
});
