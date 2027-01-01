// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonStreamingState } from '@qwen-code/web-shell/daemon-react-sdk';
import { formatAsyncUserReply } from '@qwen-code/qwen-code-core/utils/async-user-reply.js';
import {
  useQueuedPrompts,
  type UseQueuedPromptsResult,
} from './useQueuedPrompts';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const sdkMock = vi.hoisted(() => {
  const pendingEventListeners = new Set<() => void>();
  const mock = {
    actions: {
      uploadAttachment: vi.fn(),
      removeAttachment: vi.fn(),
      enqueueMidTurnMessage: vi.fn(),
      getMidTurnMessages: vi.fn(),
      submitPrompt: vi.fn(),
      removePendingPrompt: vi.fn(),
      getPendingPrompts: vi.fn(),
      removeMidTurnMessage: vi.fn(),
      sendMidTurnMessagesNow: vi.fn(),
      reorderMidTurnMessages: vi.fn(),
    },
    injectedBatches: [] as Array<{
      sessionId: string;
      messages: readonly string[];
      messageIds?: readonly string[];
      originatorClientId?: string;
    }>,
    consumeInjected: vi.fn(),
    pendingEvents: [] as Array<Record<string, unknown>>,
    ownerVersion: 0,
    pendingEventListeners,
    publishPendingEvents: (events: Array<Record<string, unknown>>) => {
      mock.pendingEvents = events;
      for (const listener of [...pendingEventListeners]) listener();
    },
  };
  return mock;
});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', async () => {
  const actual = await vi.importActual<
    typeof import('@qwen-code/web-shell/daemon-react-sdk')
  >('@qwen-code/web-shell/daemon-react-sdk');
  return {
    ...actual,
    useDaemonMidTurnInjected: () => ({
      batches: sdkMock.injectedBatches,
      consume: sdkMock.consumeInjected,
    }),
    useDaemonSessionOwnerGuard: () => ({
      capture: () => {
        const version = sdkMock.ownerVersion;
        return { isCurrent: () => sdkMock.ownerVersion === version };
      },
    }),
    subscribePendingPromptEvents: (listener: () => void) => {
      sdkMock.pendingEventListeners.add(listener);
      return () => {
        sdkMock.pendingEventListeners.delete(listener);
      };
    },
    getPendingPromptEvents: () => sdkMock.pendingEvents,
    subscribePendingPromptVersion: () => () => {},
    getPendingPromptVersion: () => 0,
    consumePendingPromptEvents: (handled: readonly unknown[]) => {
      if (handled.length === 0) return;
      const handledSet = new Set(handled);
      const next = sdkMock.pendingEvents.filter(
        (event) => !handledSet.has(event),
      );
      if (next.length === sdkMock.pendingEvents.length) return;
      sdkMock.publishPendingEvents(next);
    },
  };
});

const CLIENT_ID = 'client-self';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface HarnessOptions {
  connected?: boolean;
  sessionId?: string;
  streamingState?: DaemonStreamingState;
  canQueryMidTurn?: boolean;
  shellCommandEnabled?: boolean;
  holdQueuedPromptsLocally?: boolean;
  canReorderMidTurn?: boolean;
}

function createHarness() {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root: Root = createRoot(container);
  let latest: UseQueuedPromptsResult | undefined;
  const snapshots: Array<Array<{ id: number; state?: string; text: string }>> =
    [];

  const stableStore = {
    appendLocalUserMessage: vi.fn(),
    dispatch: vi.fn(),
  };
  const stableEditor = {
    getText: vi.fn(() => ''),
    setText: vi.fn(),
    restoreImages: vi.fn(),
    restoreFiles: vi.fn(),
    restoreInputAnnotations: vi.fn(),
    focus: vi.fn(),
  };
  const stableEditorRef = { current: stableEditor } as never;
  const stableT = ((key: string) => key) as never;
  const stableReportError = vi.fn();

  function TestComponent(opts: HarnessOptions) {
    latest = useQueuedPrompts({
      connected: opts.connected ?? true,
      writeBlocked: false,
      sessionId: opts.sessionId ?? 'session-a',
      workspaceCwd: '/workspace',
      clientId: CLIENT_ID,
      canMutateMidTurn: true,
      canReorderMidTurn: opts.canReorderMidTurn,
      canQueryMidTurn: opts.canQueryMidTurn ?? true,
      canQueryPendingPrompts: true,
      canInjectMidTurnMedia: true,
      shellCommandEnabled: opts.shellCommandEnabled ?? true,
      streamingState: opts.streamingState ?? 'responding',
      sessionHasActivePrompt: false,
      holdQueuedPromptsLocally: opts.holdQueuedPromptsLocally ?? false,
      sessionActions: sdkMock.actions as never,
      store: stableStore as never,
      editorRef: stableEditorRef,
      reportError: stableReportError,
      t: stableT,
    });
    snapshots.push(
      latest.queuedPrompts.map((row) => ({
        id: row.id,
        state: row.midTurnState,
        text: row.text,
      })),
    );
    return null;
  }

  const render = async (opts: HarnessOptions = {}) => {
    await act(async () => {
      root.render(<TestComponent {...opts} />);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  };

  const dispose = async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  };

  return {
    render,
    dispose,
    snapshots,
    store: stableStore,
    editor: stableEditor,
    reportError: stableReportError,
    result: () => {
      if (!latest) throw new Error('harness not rendered');
      return latest;
    },
  };
}

describe('useQueuedPrompts optimistic plain-text mid-turn submission', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sdkMock.ownerVersion = 0;
    sdkMock.injectedBatches = [];
    sdkMock.pendingEvents = [];
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { messageId?: string }) =>
        Promise.resolve({ accepted: true, messageId: opts?.messageId }),
    );
    sdkMock.actions.uploadAttachment.mockResolvedValue({
      type: 'image',
      attachmentId: 'media-1',
      mimeType: 'image/png',
      size: 3,
    });
    sdkMock.actions.removeAttachment.mockResolvedValue(true);
    sdkMock.actions.getMidTurnMessages.mockResolvedValue({
      messages: [],
      settledMessageIds: [],
      promotedMessageIds: [],
    });
    sdkMock.actions.getPendingPrompts.mockResolvedValue({
      pendingPrompts: [],
    });
    sdkMock.actions.submitPrompt.mockResolvedValue({ promptId: 'prompt-1' });
    sdkMock.actions.removeMidTurnMessage.mockResolvedValue({ removed: true });
    sdkMock.actions.sendMidTurnMessagesNow.mockResolvedValue({
      requested: true,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('applies snapshot order to existing rows by ID and refreshes after a stale move', async () => {
    const a = {
      messageId: 'a',
      text: 'same',
      content: [{ type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }],
    };
    const b = { messageId: 'b', text: 'same' };
    const snapshot = {
      messages: [a, b],
      settledMessageIds: [],
      promotedMessageIds: [],
    };
    sdkMock.actions.getMidTurnMessages.mockResolvedValue(snapshot);
    const harness = createHarness();
    try {
      await harness.render();
      expect(harness.result().reorderQueuedPrompts).toBeUndefined();
      const [first, second] = harness.result().queuedPrompts;
      expect(first?.images).toHaveLength(1);
      await harness.render({ canReorderMidTurn: true });
      sdkMock.actions.reorderMidTurnMessages.mockResolvedValue({
        reordered: true,
      });
      sdkMock.actions.getMidTurnMessages.mockResolvedValue({
        ...snapshot,
        messages: [b, a],
      });
      await act(async () =>
        harness.result().reorderQueuedPrompts!('a', 'b', 'after'),
      );
      expect(sdkMock.actions.reorderMidTurnMessages).toHaveBeenCalledWith(
        'a',
        'b',
        'after',
        { sessionId: 'session-a' },
      );
      expect(harness.result().queuedPrompts).toEqual([second, first]);

      sdkMock.actions.reorderMidTurnMessages.mockResolvedValue({
        reordered: false,
      });
      sdkMock.actions.getMidTurnMessages.mockResolvedValue({
        ...snapshot,
        messages: [a],
        settledMessageIds: ['b'],
      });
      await act(async () =>
        harness.result().reorderQueuedPrompts!('b', 'a', 'after'),
      );
      expect(harness.result().queuedPrompts).toEqual([first]);
      expect(sdkMock.actions.enqueueMidTurnMessage).not.toHaveBeenCalled();
      expect(sdkMock.actions.removeMidTurnMessage).not.toHaveBeenCalled();
      expect(sdkMock.actions.submitPrompt).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  const answer = formatAsyncUserReply('q1', { 0: 'June' });

  it('keeps a restored answer queued on either edit action until explicitly deleted', async () => {
    sdkMock.actions.getMidTurnMessages.mockResolvedValueOnce({
      messages: [{ messageId: 'mid-1', text: answer }],
      settledMessageIds: [],
      promotedMessageIds: [],
    });
    const harness = createHarness();
    try {
      await harness.render();
      const [row] = harness.result().queuedPrompts;
      expect(row).toMatchObject({ text: answer, midTurnState: 'queued' });
      await act(async () => {
        await harness.result().editQueuedPrompt(row.id);
        expect(harness.result().editLastQueuedPrompt()).toBe(true);
      });
      expect(sdkMock.actions.removeMidTurnMessage).not.toHaveBeenCalled();
      expect(harness.editor.setText).not.toHaveBeenCalled();
      expect(harness.result().queuedPrompts).toEqual([row]);
      await act(async () => {
        harness.result().removeQueuedPrompt(row.id);
      });
      expect(sdkMock.actions.removeMidTurnMessage).toHaveBeenCalledOnce();
      expect(harness.result().queuedPrompts).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  it('falls back to normal admission when the turn ends during an answer', async () => {
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      async (_text, opts) => {
        opts.onAdmissionStarted();
        return { accepted: false, reason: 'session_idle' };
      },
    );
    const harness = createHarness();
    try {
      await harness.render();
      sdkMock.actions.getPendingPrompts.mockResolvedValue({
        pendingPrompts: [
          { promptId: 'prompt-1', text: answer, state: 'queued' },
        ],
      });
      await act(async () => {
        harness.result().enqueuePrompt(answer);
      });
      expect(
        sdkMock.actions.enqueueMidTurnMessage,
      ).toHaveBeenCalledExactlyOnceWith(answer, expect.any(Object));
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledExactlyOnceWith(
        answer,
        expect.any(Object),
      );
      expect(sdkMock.actions.sendMidTurnMessagesNow).not.toHaveBeenCalled();
      const [row] = harness.result().queuedPrompts;
      expect(row).toMatchObject({ text: answer, serverState: 'queued' });
      expect(row.payloadCompleteness).not.toBe('summary-only');
      await act(async () => {
        expect(harness.result().editLastQueuedPrompt()).toBe(true);
      });
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
      expect(harness.result().queuedPrompts).toEqual([row]);
      expect(harness.editor.setText).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  it('leaves the composer draft intact when an answer cannot be dispatched', async () => {
    sdkMock.actions.enqueueMidTurnMessage.mockResolvedValueOnce({
      accepted: false,
    });
    const harness = createHarness();
    try {
      harness.editor.getText.mockReturnValue('draft');
      await harness.render();
      await act(async () => {
        harness.result().enqueuePrompt(answer);
      });
      expect(harness.result().queuedPrompts).toEqual([]);
      expect(harness.reportError).toHaveBeenCalledOnce();
      expect(harness.editor.setText).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  it('inserts plain-text mid-turn immediately and upgrades in place without flicker', async () => {
    const postDeferred = deferred<{ accepted: boolean; messageId?: string }>();
    const reconcileDeferred = deferred<{
      messages: Array<{ messageId: string; text: string }>;
      settledMessageIds: string[];
      promotedMessageIds: string[];
    }>();
    sdkMock.actions.enqueueMidTurnMessage.mockReturnValueOnce(
      postDeferred.promise,
    );

    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      harness.snapshots.length = 0;

      act(() => {
        harness.result().enqueuePrompt('steer immediately');
      });

      const optimisticRow = harness.result().queuedPrompts[0];
      expect(optimisticRow).toMatchObject({
        text: 'steer immediately',
        midTurnState: 'submitting',
        midTurnMessageId: expect.any(String),
      });
      const rowId = optimisticRow!.id;
      const messageId = optimisticRow!.midTurnMessageId!;

      sdkMock.actions.getMidTurnMessages.mockReturnValueOnce(
        reconcileDeferred.promise,
      );
      await act(async () => {
        postDeferred.resolve({ accepted: true, messageId });
        await Promise.resolve();
      });

      // Row transitions in place from submitting -> queued without disappearing
      // while the confirmation GET is still in flight.
      expect(harness.result().queuedPrompts).toEqual([
        expect.objectContaining({
          id: rowId,
          text: 'steer immediately',
          midTurnState: 'queued',
          midTurnMessageId: messageId,
        }),
      ]);

      await act(async () => {
        reconcileDeferred.resolve({
          messages: [{ messageId, text: 'steer immediately' }],
          settledMessageIds: [],
          promotedMessageIds: [],
        });
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(harness.result().queuedPrompts).toEqual([
        expect.objectContaining({
          id: rowId,
          text: 'steer immediately',
          midTurnState: 'queued',
          midTurnMessageId: messageId,
        }),
      ]);
      // Never dropped to empty between submit, POST acceptance, and reconcile.
      expect(harness.snapshots.every((list) => list.length === 1)).toBe(true);
      expect(harness.snapshots.every((list) => list[0]?.id === rowId)).toBe(
        true,
      );
    } finally {
      await harness.dispose();
    }
  });

  it('ignores edit, delete, and send-now while a plain-text mid-turn row is submitting', async () => {
    const postDeferred = deferred<{ accepted: boolean; messageId?: string }>();
    sdkMock.actions.enqueueMidTurnMessage.mockReturnValueOnce(
      postDeferred.promise,
    );
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      act(() => {
        harness.result().enqueuePrompt('in flight');
      });
      const rowId = harness.result().queuedPrompts[0]!.id;

      await act(async () => {
        harness.result().removeQueuedPrompt(rowId);
        await harness.result().editQueuedPrompt(rowId);
        harness.result().editLastQueuedPrompt();
        await harness.result().sendQueuedPromptNow(rowId);
      });

      expect(sdkMock.actions.removeMidTurnMessage).not.toHaveBeenCalled();
      expect(sdkMock.actions.sendMidTurnMessagesNow).not.toHaveBeenCalled();
      expect(harness.editor.setText).not.toHaveBeenCalled();
      expect(harness.result().queuedPrompts).toHaveLength(1);
      expect(harness.result().queuedPrompts[0]?.midTurnState).toBe(
        'submitting',
      );
    } finally {
      await harness.dispose();
    }
  });

  it('does not resurrect a row that SSE already injected before POST resolved', async () => {
    const postDeferred = deferred<{ accepted: boolean; messageId?: string }>();
    sdkMock.actions.enqueueMidTurnMessage.mockReturnValueOnce(
      postDeferred.promise,
    );
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      await act(async () => {
        harness.result().enqueuePrompt('fast inject');
      });
      const messageId = harness.result().queuedPrompts[0]!.midTurnMessageId!;

      sdkMock.injectedBatches = [
        {
          sessionId: 'session-a',
          messages: ['fast inject'],
          messageIds: [messageId],
          originatorClientId: CLIENT_ID,
        },
      ];
      await harness.render({ streamingState: 'responding' });
      expect(harness.result().queuedPrompts).toEqual([]);

      await act(async () => {
        postDeferred.resolve({ accepted: true, messageId });
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(harness.result().queuedPrompts).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  it('removes the optimistic row cleanly when POST is rejected or session switches', async () => {
    const rejectDeferred = deferred<{
      accepted: boolean;
      reason?: string;
    }>();
    sdkMock.actions.enqueueMidTurnMessage.mockReturnValueOnce(
      rejectDeferred.promise,
    );
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      await act(async () => {
        harness.result().enqueuePrompt('rejected note');
      });
      expect(harness.result().queuedPrompts).toHaveLength(1);

      await act(async () => {
        rejectDeferred.resolve({ accepted: false, reason: 'queue_full' });
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(harness.result().queuedPrompts).toEqual([]);
      expect(harness.reportError).toHaveBeenCalled();

      // Switch session while another optimistic row is in flight.
      const switchDeferred = deferred<{
        accepted: boolean;
        messageId?: string;
      }>();
      sdkMock.actions.enqueueMidTurnMessage.mockReturnValueOnce(
        switchDeferred.promise,
      );
      await act(async () => {
        harness.result().enqueuePrompt('old session note');
      });
      const oldMessageId = harness.result().queuedPrompts[0]!.midTurnMessageId!;
      await harness.render({
        sessionId: 'session-b',
        streamingState: 'responding',
      });
      expect(harness.result().queuedPrompts).toEqual([]);

      await act(async () => {
        switchDeferred.resolve({ accepted: true, messageId: oldMessageId });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(harness.result().queuedPrompts).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  it.each(['started', 'removed', 'delete'] as const)(
    'notifies only the matching mid-turn row before it leaves the queue (%s)',
    async (event) => {
      const harness = createHarness();
      try {
        await harness.render();
        const onQueueEvent = vi.fn();
        sdkMock.actions.getMidTurnMessages.mockImplementation(async () => ({
          messages: harness.result().queuedPrompts.map((p) => ({
            messageId: p.midTurnMessageId,
            text: p.text,
          })),
          settledMessageIds: [],
          promotedMessageIds: [],
        }));
        await act(async () => {
          harness
            .result()
            .enqueuePrompt(
              'retarget',
              undefined,
              undefined,
              undefined,
              undefined,
              { onQueueEvent },
            );
        });
        const row = harness.result().queuedPrompts[0]!;
        const promptId = row.midTurnMessageId!;
        expect(promptId).toBeTruthy();
        expect(row.serverPromptId).toBeUndefined();
        await act(async () => {
          sdkMock.publishPendingEvents([
            {
              type: 'pending_prompt_started',
              data: {
                sessionId: 'session-a',
                promptId: 'other',
                text: row.text,
              },
            },
          ]);
        });
        expect(onQueueEvent).not.toHaveBeenCalled();
        await act(async () => {
          if (event === 'delete') {
            harness.result().removeQueuedPrompt(row.id);
          } else {
            sdkMock.publishPendingEvents([
              {
                type:
                  event === 'started'
                    ? 'pending_prompt_started'
                    : 'pending_prompt_completed',
                data: {
                  sessionId: 'session-a',
                  promptId,
                  text: row.text,
                  state: 'removed',
                },
              },
            ]);
          }
        });
        expect(onQueueEvent).toHaveBeenCalledWith(
          event === 'delete' ? 'removed' : event,
          promptId,
        );
        expect(harness.result().queuedPrompts).toHaveLength(0);
      } finally {
        await harness.dispose();
      }
    },
  );

  it('drops the submitting row instead of upgrading when POST accepts after idle or after pending_prompt_started', async () => {
    const idlePost = deferred<{ accepted: boolean; messageId?: string }>();
    sdkMock.actions.enqueueMidTurnMessage.mockReturnValueOnce(idlePost.promise);
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      await act(async () => {
        harness.result().enqueuePrompt('late accept at idle');
      });
      const idleMessageId =
        harness.result().queuedPrompts[0]!.midTurnMessageId!;

      await harness.render({ streamingState: 'idle' });
      sdkMock.actions.getMidTurnMessages.mockRejectedValueOnce(
        new Error('reconcile unavailable'),
      );
      await act(async () => {
        idlePost.resolve({ accepted: true, messageId: idleMessageId });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(harness.result().queuedPrompts).toEqual([]);

      // Now verify when pending_prompt_started beats POST resolution while active.
      await harness.render({ streamingState: 'responding' });
      const racedPost = deferred<{ accepted: boolean; messageId?: string }>();
      sdkMock.actions.enqueueMidTurnMessage.mockReturnValueOnce(
        racedPost.promise,
      );
      await act(async () => {
        harness.result().enqueuePrompt('promoted before post returns');
      });
      const racedId = harness.result().queuedPrompts[0]!.midTurnMessageId!;

      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: racedId,
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: racedId,
              text: 'promoted before post returns',
            },
          },
        ]);
      });
      expect(harness.result().queuedPrompts).toEqual([]);

      await act(async () => {
        racedPost.resolve({ accepted: true, messageId: racedId });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(harness.result().queuedPrompts).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  it('retains promoted media in pending admissions when an idle acceptance removes the submitting row', async () => {
    const postDeferred = deferred<{ accepted: boolean; messageId?: string }>();
    sdkMock.actions.enqueueMidTurnMessage.mockReturnValueOnce(
      postDeferred.promise,
    );
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('', [{ data: 'aW1n', media_type: 'image/png' }]);
        await Promise.resolve();
      });
      const messageId = harness.result().queuedPrompts[0]!.midTurnMessageId!;

      sdkMock.actions.getMidTurnMessages.mockResolvedValue({
        messages: [],
        settledMessageIds: [],
        promotedMessageIds: [messageId],
      });
      sdkMock.actions.getPendingPrompts.mockRejectedValue(
        new Error('pending snapshot unavailable'),
      );
      await harness.render({ streamingState: 'idle' });
      await act(async () => {
        postDeferred.resolve({ accepted: true, messageId });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(harness.result().queuedPrompts).toEqual([]);

      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: messageId,
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: messageId,
              text: '',
            },
          },
        ]);
      });

      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        '',
        [{ data: 'aW1n', mimeType: 'image/png' }],
        { promptId: messageId },
        undefined,
      );
    } finally {
      await harness.dispose();
    }
  });
  it('inserts a bang prompt mid-turn when shell commands are unsupported', async () => {
    const harness = createHarness();
    try {
      await harness.render({ shellCommandEnabled: false });
      await act(async () => {
        harness.result().enqueuePrompt('!ls');
      });
      expect(sdkMock.actions.enqueueMidTurnMessage).toHaveBeenCalledWith(
        '!ls',
        expect.objectContaining({ messageId: expect.any(String) }),
      );
    } finally {
      await harness.dispose();
    }
  });
  it('inserts a held bang prompt when shell commands are unsupported', async () => {
    const harness = createHarness();
    try {
      await harness.render({
        shellCommandEnabled: false,
        holdQueuedPromptsLocally: true,
      });
      act(() => harness.result().enqueuePrompt('!ls'));
      expect(sdkMock.actions.enqueueMidTurnMessage).not.toHaveBeenCalled();
      const id = harness.result().queuedPrompts[0]!.id;
      await act(async () => harness.result().insertQueuedPrompt(id));
      expect(sdkMock.actions.enqueueMidTurnMessage).toHaveBeenCalledWith(
        '!ls',
        expect.objectContaining({ messageId: expect.any(String) }),
      );
    } finally {
      await harness.dispose();
    }
  });
});
