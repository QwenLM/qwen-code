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

const hoisted = vi.hoisted(() => {
  const pageBlocks: DaemonTranscriptBlock[] = [
    {
      id: 'hist-model-1',
      kind: 'assistant',
      text: 'Model switched: qwen-route:openai:b',
      meta: {
        source: 'model_change',
        modelChange: {
          previousModelId: 'qwen-route:openai:a',
          modelId: 'qwen-route:openai:b',
        },
      },
      clientReceivedAt: 10,
      createdAt: 10,
      updatedAt: 10,
    },
  ];
  const viewportSnapshot = {
    sessionId: 'sess-1',
    revision: 1,
    connected: true,
    pages: new Map([['page-1', { id: 'page-1', blocks: pageBlocks }]]),
    ranges: [
      {
        id: 'range-1',
        pageIds: ['page-1'],
        older: { kind: 'start' as const },
        newer: { kind: 'live' as const },
      },
    ],
  };
  const navigationSnapshot = {
    mode: 'ready' as const,
    totalTurns: 5,
    provisionalTurns: [],
  };
  const store = {
    subscribe: () => () => {},
    getViewportSnapshot: () => viewportSnapshot,
    getSnapshot: () => navigationSnapshot,
    setViewportAnchor: vi.fn(),
    captureLiveBoundary: () => ({
      reachable: true,
      beforeRecordId: 'r-live',
    }),
    hasLiveOverlap: () => true,
    locateViewportOrdinal: vi.fn(async () => ({
      blockId: 'hist-model-1',
      view: 'historical' as const,
      rangeId: 'range-1',
      pageId: 'page-1',
    })),
    locateViewportSearchHit: vi.fn(),
    loadViewportBoundary: vi.fn(),
  };
  const connection = {
    status: 'connected',
    sessionId: 'sess-1',
    models: [
      { id: 'qwen-route:openai:a', label: 'Model A' },
      { id: 'qwen-route:openai:b', label: 'Model B' },
    ],
  } as DaemonConnectionState;
  return { store, connection };
});

vi.mock('../daemon/session/DaemonSessionProvider', () => ({
  useDaemonHistoryNavigationStore: () => hoisted.store,
  useDaemonConnection: () => hoisted.connection,
}));

import { useTranscriptViewport } from './useTranscriptViewport';

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
});

describe('useTranscriptViewport — timeline divider label enrichment', () => {
  it('enriches historical model_change dividers with catalog labels for opaque route ids', async () => {
    let latest: ReturnType<typeof useTranscriptViewport> | undefined;
    const liveMessages: Message[] = [];
    const t = (key: string) => key;

    function Probe() {
      latest = useTranscriptViewport(liveMessages, t);
      return null;
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(<Probe />);
    });
    expect(latest?.historical).toBe(false);

    await act(async () => {
      await latest!.selectOrdinal(0);
    });

    expect(latest?.historical).toBe(true);
    expect(latest?.messages).toEqual([
      expect.objectContaining({
        role: 'system',
        source: 'model_change',
        data: {
          previousModelId: 'qwen-route:openai:a',
          previousModelLabel: 'Model A',
          modelId: 'qwen-route:openai:b',
          modelLabel: 'Model B',
        },
      }),
    ]);
  });
});
