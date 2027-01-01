/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDaemonTranscriptStore,
  type PromptContentBlock,
} from '@qwen-code/sdk/daemon';
import type { DaemonSessionActions } from '@qwen-code/web-shell/daemon-react-sdk';
import { getTranslator } from '../i18n';
import { QueueRemovalReceipts } from './queued-prompt-owner';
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

it('retains live receipts until the corresponding owner reconciles', () => {
  const receipts = new QueueRemovalReceipts();
  const onRemoved = vi.fn();
  for (let i = 0; i <= 200; i++) {
    receipts.stash(String(i), [
      { id: i, text: 'sync', serverPromptId: 'same-id', onRemoved },
    ]);
  }
  receipts.reconciled('1');
  expect(receipts.take('1', 'same-id')).toBeUndefined();
  expect(receipts.take('0', 'same-id')).toBe(onRemoved);
  expect(receipts.take('0', 'same-id')).toBeUndefined();
});

describe('useQueuedPrompts generated prompt restore guard', () => {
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

  it.each([
    ['mid-turn', '/workspace', 'stay'],
    ['promoted', '/workspace', 'stay'],
    ['mid-turn', undefined, 'stay'],
    ['promoted', '/old', 'stay'],
    ['promoted', '/workspace', 'switch'],
    ['promoted', '/workspace', 'switch and refuse'],
  ] as const)(
    'restores only the original session receipt (%s, cwd %s, %s)',
    async (mode, initialCwd, duringDelete) => {
      const onRemoved = vi.fn();
      const onAdmitted = vi.fn();
      const text = 'Retarget verification';
      let id = '';
      let promoted = false;
      const reply = Promise.withResolvers<{ removed: boolean }>();
      const sessionActions = {
        enqueueMidTurnMessage: vi.fn(
          async (_text: string, options: { messageId: string }) => {
            id = options.messageId;
            return { accepted: true, messageId: id };
          },
        ),
        getPendingPrompts: vi.fn(async () => ({
          pendingPrompts: promoted
            ? [{ promptId: id, text, state: 'queued' }]
            : [],
        })),
        getMidTurnMessages: vi.fn(async () => ({
          messages: id && !promoted ? [{ messageId: id, text }] : [],
          settledMessageIds: [],
          promotedMessageIds: promoted ? [id] : [],
        })),
        removeMidTurnMessage: vi.fn().mockResolvedValue({ removed: true }),
        removePendingPrompt: vi.fn().mockReturnValue(reply.promise),
      } as unknown as DaemonSessionActions;
      const store = createDaemonTranscriptStore();
      let api: UseQueuedPromptsResult;
      function Harness({
        sessionId,
        workspaceCwd,
      }: {
        sessionId: string;
        workspaceCwd?: string;
      }) {
        api = useQueuedPrompts({
          connected: true,
          sessionId,
          workspaceCwd,
          canMutateMidTurn: true,
          canQueryMidTurn: true,
          canQueryPendingPrompts: true,
          canInjectMidTurnMedia: false,
          streamingState: 'responding',
          sessionHasActivePrompt: true,
          sessionActions,
          store,
          editorRef: { current: null },
          reportError: vi.fn(),
          t: getTranslator('en'),
        });
        return null;
      }
      container = document.createElement('div');
      root = createRoot(container);
      const render = (sessionId: string, workspaceCwd?: string) =>
        act(async () => {
          root!.render(
            <Harness sessionId={sessionId} workspaceCwd={workspaceCwd} />,
          );
        });
      const remove = () =>
        act(async () => {
          api.removeQueuedPrompt(api.queuedPrompts[0]!.id);
        });
      await render('a', initialCwd);
      await act(async () => {
        api.enqueuePrompt(
          text,
          undefined,
          undefined,
          undefined,
          undefined,
          onAdmitted,
          text,
          undefined,
          undefined,
          false,
          { restoreOnFailure: false, onRemoved },
        );
      });
      expect(onAdmitted).toHaveBeenCalledOnce();
      expect(api!.queuedPrompts[0]?.midTurnMessageId).toBe(id);
      await render('b', '/workspace');
      await remove();
      expect(onRemoved).not.toHaveBeenCalled();
      promoted = mode === 'promoted';
      await render('a', '/workspace');
      expect(api!.queuedPrompts[0]).toMatchObject(
        promoted ? { serverPromptId: id } : { midTurnMessageId: id },
      );
      await remove();
      const removed = duringDelete !== 'switch and refuse';
      if (promoted) {
        expect(sessionActions.removePendingPrompt).toHaveBeenCalledWith(id, {
          sessionId: 'a',
        });
        expect(onRemoved).not.toHaveBeenCalled();
        if (duringDelete !== 'stay') await render('b', '/workspace');
        await act(async () => reply.resolve({ removed }));
      }
      expect(onRemoved).toHaveBeenCalledTimes(removed ? 1 : 0);
      expect(onAdmitted).toHaveBeenCalledOnce();
    },
  );

  it('keeps a failed generated request out of the user draft', async () => {
    const setText = vi.fn();
    const submitPrompt = vi.fn().mockRejectedValue(new Error('network'));
    const resourceLink: PromptContentBlock = {
      type: 'resource_link',
      uri: 'https://host.example/context.txt',
      name: 'context.txt',
      mimeType: 'text/plain',
    };
    const sessionActions = {
      submitPrompt,
      getPendingPrompts: vi.fn().mockResolvedValue({ pendingPrompts: [] }),
      getMidTurnMessages: vi.fn().mockResolvedValue({
        messages: [],
        settledMessageIds: [],
        promotedMessageIds: [],
      }),
    } as unknown as DaemonSessionActions;
    const store = createDaemonTranscriptStore();
    let api: UseQueuedPromptsResult | undefined;

    function Harness() {
      api = useQueuedPrompts({
        connected: true,
        sessionId: 'sa-fail',
        canMutateMidTurn: false,
        canQueryMidTurn: false,
        canQueryPendingPrompts: true,
        canInjectMidTurnMedia: false,
        streamingState: 'responding',
        sessionHasActivePrompt: true,
        sessionActions,
        store,
        editorRef: { current: { getText: () => '', setText } as never },
        reportError: vi.fn(),
        t: getTranslator('en'),
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(<Harness />);
      await Promise.resolve();
    });

    await act(async () => {
      api!.enqueuePrompt(
        'Retarget verification',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        'Retarget verification',
        [resourceLink],
        undefined,
        false,
        { restoreOnFailure: false },
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(submitPrompt).toHaveBeenCalledWith(
      'Retarget verification',
      expect.anything(),
    );
    expect(api!.queuedPrompts).toHaveLength(0);
    expect(setText).not.toHaveBeenCalled();
  });
});
