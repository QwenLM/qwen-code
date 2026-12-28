// @vitest-environment jsdom

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonTranscriptBlock,
  DaemonTranscriptStore,
} from '@qwen-code/sdk/daemon';
import { useMessagesFromBlocks } from './useMessages';
import {
  useAppTranscriptSummary,
  type AppTranscriptSummary,
} from './useAppTranscriptSummary';
import { resetBackgroundAgentResolutionsForTesting } from './background-agent-resolutions';
import { hasActiveTaskActivity } from '../utils/taskActivity';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const hookState = vi.hoisted(() => {
  const resolveSubagentSession = vi.fn();
  const listeners = new Set<() => void>();
  const state = {
    blocks: [] as DaemonTranscriptBlock[],
    connection: {
      sessionId: 'session-leaf-to-root',
      status: 'connected',
      loadingTranscript: false,
      catchingUp: false,
    },
    client: { resolveSubagentSession },
    resolveSubagentSession,
    store: {
      getSnapshot: () => ({ blocks: state.blocks }),
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    } as unknown as DaemonTranscriptStore,
  };
  return state;
});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => hookState.connection,
  useTranscriptBlocks: () => hookState.blocks,
  useTranscriptStore: () => hookState.store,
  useWorkspace: () => ({ client: hookState.client }),
}));

describe('useMessagesFromBlocks -> root summary resolution share', () => {
  afterEach(() => {
    resetBackgroundAgentResolutionsForTesting();
    hookState.resolveSubagentSession.mockReset();
  });

  it('publishes leaf probe resolutions so root task activity clears without direct publishing', async () => {
    const blocks: DaemonTranscriptBlock[] = [
      {
        id: 'u1',
        kind: 'user',
        text: 'launch background agent',
        clientReceivedAt: 1000,
        createdAt: 1000,
        updatedAt: 1000,
      },
      {
        id: 't-agent',
        kind: 'tool',
        toolCallId: 'call-agent-live',
        title: 'Agent',
        toolName: 'agent',
        background: true,
        status: 'in_progress',
        rawInput: { run_in_background: true },
        rawOutput: { executionMode: 'background', status: 'running' },
        preview: { kind: 'text', text: 'working' },
        clientReceivedAt: 1200,
        createdAt: 1200,
        updatedAt: 1200,
      },
    ];
    hookState.blocks = blocks;
    const t = (key: string) => key;

    let resolveProbe!: (value: {
      status: 'completed';
      durationMs: number;
    }) => void;
    hookState.resolveSubagentSession.mockImplementation(
      () =>
        new Promise<{ status: 'completed'; durationMs: number }>((resolve) => {
          resolveProbe = resolve;
        }),
    );

    let latestSummary!: AppTranscriptSummary;
    function LeafAndRoot() {
      useMessagesFromBlocks(t, blocks);
      latestSummary = useAppTranscriptSummary({
        t,
        sessionId: hookState.connection.sessionId,
        failedPromptMessageId: null,
        failedPromptRetryKey: '',
      }).summary;
      return null;
    }

    const container = document.createElement('div');
    const root = createRoot(container);
    await act(async () => {
      root.render(createElement(LeafAndRoot));
    });

    expect(hookState.resolveSubagentSession).toHaveBeenCalledWith(
      'session-leaf-to-root',
      'call-agent-live',
    );
    expect(hasActiveTaskActivity(latestSummary.toolActivityMessages)).toBe(
      true,
    );

    await act(async () => {
      resolveProbe({ status: 'completed', durationMs: 42 });
      await Promise.resolve();
    });

    await vi.waitFor(() => {
      expect(hasActiveTaskActivity(latestSummary.toolActivityMessages)).toBe(
        false,
      );
    });

    await act(async () => {
      root.unmount();
    });
  });
});
