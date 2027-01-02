/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDaemonTranscriptStore } from '@qwen-code/sdk/daemon';
import type {
  DaemonMidTurnMessagesResult,
  DaemonSendMidTurnMessagesNowResult,
  DaemonSessionActions,
  DaemonStreamingState,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { getTranslator } from '../i18n';
import { bumpPendingPromptVersion } from '../daemon/pendingPromptVersion';
import {
  useQueuedPrompts,
  type UseQueuedPromptsResult,
} from './useQueuedPrompts';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/web-shell/daemon-react-sdk')
    >();
  return {
    ...actual,
    useDaemonMidTurnInjected: () => ({ batches: [], consume: () => {} }),
    useDaemonSessionOwnerGuard: () => ({
      capture: () => ({ isCurrent: () => true }),
    }),
  };
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('useQueuedPrompts send-now feedback state', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(async () => {
    if (root) {
      await act(async () => root!.unmount());
      root = null;
    }
    container?.remove();
    container = null;
    vi.restoreAllMocks();
  });

  async function mountHarness(overrides?: {
    canQueryMidTurn?: boolean;
    sendMidTurnMessagesNow?: DaemonSessionActions['sendMidTurnMessagesNow'];
    getMidTurnMessages?: DaemonSessionActions['getMidTurnMessages'];
  }) {
    const reportError = vi.fn();
    const enqueueMidTurnMessage = vi
      .fn()
      .mockResolvedValue({ accepted: true, messageId: 'mid-1' });
    const sendMidTurnMessagesNow =
      overrides?.sendMidTurnMessagesNow ??
      vi.fn().mockResolvedValue({ requested: true });
    const getMidTurnMessages =
      overrides?.getMidTurnMessages ??
      vi.fn().mockResolvedValue({
        messages: [{ messageId: 'mid-1', text: 'follow up' }],
        settledMessageIds: [],
        promotedMessageIds: [],
      } satisfies DaemonMidTurnMessagesResult);
    const sessionActions = {
      submitPrompt: vi.fn().mockResolvedValue({ promptId: 'p-1' }),
      enqueueMidTurnMessage,
      sendMidTurnMessagesNow,
      getPendingPrompts: vi.fn().mockResolvedValue({ pendingPrompts: [] }),
      getMidTurnMessages,
      removeMidTurnMessage: vi.fn().mockResolvedValue({ removed: true }),
    } as unknown as DaemonSessionActions;

    const store = createDaemonTranscriptStore();
    const t = getTranslator('en');
    let api!: UseQueuedPromptsResult;

    function Harness({
      streamingState = 'responding',
    }: {
      streamingState?: DaemonStreamingState;
    }) {
      api = useQueuedPrompts({
        connected: true,
        sessionId: 'session-1',
        canMutateMidTurn: true,
        canQueryMidTurn: overrides?.canQueryMidTurn ?? true,
        canQueryPendingPrompts: true,
        canInjectMidTurnMedia: true,
        streamingState,
        sessionHasActivePrompt: streamingState !== 'idle',
        sessionActions,
        store,
        editorRef: { current: null },
        reportError,
        t,
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(<Harness />);
      await Promise.resolve();
      await Promise.resolve();
    });

    return {
      api: () => api,
      reportError,
      t,
      sendMidTurnMessagesNow,
      getMidTurnMessages,
      bumpVersion: async () => {
        await act(async () => {
          bumpPendingPromptVersion();
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });
      },
    };
  }

  it('tracks sending -> requested while queued, preserves it across reconcile, and clears on settle', async () => {
    const pendingSend = deferred<DaemonSendMidTurnMessagesNowResult>();
    let snapshot: DaemonMidTurnMessagesResult = {
      messages: [],
      settledMessageIds: [],
      promotedMessageIds: [],
    };
    const getMidTurnMessages = vi.fn(async () => snapshot);

    const harness = await mountHarness({
      sendMidTurnMessagesNow: vi.fn(() => pendingSend.promise),
      getMidTurnMessages,
    });

    snapshot = {
      messages: [{ messageId: 'mid-1', text: 'follow up' }],
      settledMessageIds: [],
      promotedMessageIds: [],
    };
    await act(async () => {
      harness.api().enqueuePrompt('follow up');
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(harness.api().queuedPrompts).toMatchObject([
      {
        text: 'follow up',
        midTurnState: 'queued',
        midTurnMessageId: 'mid-1',
      },
    ]);
    expect(harness.api().queuedPrompts[0]?.sendNowState).toBeUndefined();
    const rowId = harness.api().queuedPrompts[0]!.id;

    let sendPromise!: Promise<void>;
    await act(async () => {
      sendPromise = harness.api().sendQueuedPromptNow(rowId);
    });
    expect(harness.api().queuedPrompts[0]?.sendNowState).toBe('sending');

    await act(async () => {
      pendingSend.resolve({ requested: true });
      await sendPromise;
    });
    expect(harness.api().queuedPrompts[0]?.sendNowState).toBe('requested');

    // A refresh while still waiting keeps the inline pending confirmation.
    await harness.bumpVersion();
    expect(harness.api().queuedPrompts).toMatchObject([
      { midTurnMessageId: 'mid-1', sendNowState: 'requested' },
    ]);

    // Once the daemon settles the message, the row leaves the queue.
    snapshot = {
      messages: [],
      settledMessageIds: ['mid-1'],
      promotedMessageIds: [],
    };
    await harness.bumpVersion();
    expect(harness.api().queuedPrompts).toEqual([]);
  });

  it('clears sending state when send-now returns requested=false or fails', async () => {
    const sendMidTurnMessagesNow = vi
      .fn()
      .mockResolvedValueOnce({ requested: false })
      .mockRejectedValueOnce(new Error('network down'));

    const harness = await mountHarness({
      canQueryMidTurn: false,
      sendMidTurnMessagesNow,
    });

    await act(async () => {
      harness.api().enqueuePrompt('follow up');
      await Promise.resolve();
      await Promise.resolve();
    });
    const rowId = harness.api().queuedPrompts[0]!.id;

    await act(async () => {
      await harness.api().sendQueuedPromptNow(rowId);
    });
    expect(harness.api().queuedPrompts[0]?.sendNowState).toBeUndefined();

    await act(async () => {
      await harness.api().sendQueuedPromptNow(rowId);
    });
    expect(harness.api().queuedPrompts[0]?.sendNowState).toBeUndefined();
    expect(harness.reportError).toHaveBeenCalledWith(
      expect.any(Error),
      harness.t('queue.sendNowFailed'),
    );
  });
});
