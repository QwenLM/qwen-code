// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  useQueuedPrompts,
  type UseQueuedPromptsResult,
} from './useQueuedPrompts';
import type { DaemonStreamingState } from '@qwen-code/web-shell/daemon-react-sdk';
import { getTranslator } from '../i18n';
import { expandPromptWithReplyQuotes } from '../utils/reply-quote';
import { replyQuote } from '../test/replyQuoteHelper';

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
      sendPrompt: vi.fn(),
      removePendingPrompt: vi.fn(),
      getPendingPrompts: vi.fn(),
      removeMidTurnMessage: vi.fn(),
      sendMidTurnMessagesNow: vi.fn(),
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

interface HarnessOptions {
  canQueryMidTurn?: boolean;
  canQueryPendingPrompts?: boolean;
  streamingState?: DaemonStreamingState;
  sessionHasActivePrompt?: boolean;
  holdQueuedPromptsLocally?: boolean;
  onRestorePromptLink?: (restore: {
    promptLink: { promptLinkId: string; promptLinkEdited: boolean };
    appliedText: string;
    fillToken: string;
    sessionId?: string;
  }) => void;
}

const batch = (messages: string[], messageIds: string[]) => ({
  sessionId: 'session-a',
  messages,
  messageIds,
});

const RESP_OPTS = {
  streamingState: 'responding',
  sessionHasActivePrompt: true,
} as const;
const IDLE_OPTS = {
  streamingState: 'idle',
  sessionHasActivePrompt: false,
} as const;

function createHarness() {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root: Root = createRoot(container);
  let latest: UseQueuedPromptsResult | undefined;

  const stableStore = { appendLocalUserMessage: vi.fn(), dispatch: vi.fn() };
  const stableEditor = {
    getText: vi.fn(() => ''),
    setText: vi.fn(),
    addReplyQuote: vi.fn(),
    restoreReplyQuotes: vi.fn(),
    getReplyQuotes: vi.fn(() => []),
    getImages: vi.fn(() => []),
    getFiles: vi.fn(() => []),
    restoreImages: vi.fn(),
    restoreFiles: vi.fn(),
    restoreInputAnnotations: vi.fn(),
    focus: vi.fn(),
  };
  const stableEditorRef = { current: stableEditor } as never;
  const stableT = getTranslator('en') as never;
  const stableReportError = vi.fn();
  const restorePromptLink = vi.fn();
  const stableWorkspaceFileActions = {
    stat: vi.fn(async () => ({ type: 'file', sizeBytes: 5, modifiedMs: 1 })),
    readFileBytes: vi.fn(async (path: string) => ({
      kind: 'file_bytes',
      path,
      offset: 0,
      sizeBytes: 5,
      returnedBytes: 5,
      truncated: false,
      contentBase64: btoa('hello'),
    })),
  };

  function TestComponent(opts: HarnessOptions) {
    latest = useQueuedPrompts({
      connected: true,
      writeBlocked: false,
      sessionId: 'session-a',
      workspaceCwd: '/workspace',
      clientId: 'client-self',
      canMutateMidTurn: true,
      canQueryMidTurn: opts.canQueryMidTurn ?? true,
      canQueryPendingPrompts: opts.canQueryPendingPrompts ?? true,
      canInjectMidTurnMedia: true,
      workspaceFileActions: stableWorkspaceFileActions as never,
      streamingState: opts.streamingState ?? 'responding',
      sessionHasActivePrompt: opts.sessionHasActivePrompt ?? false,
      holdQueuedPromptsLocally: opts.holdQueuedPromptsLocally ?? false,
      sessionActions: sdkMock.actions as never,
      store: stableStore as never,
      editorRef: stableEditorRef,
      reportError: stableReportError,
      t: stableT,
      onRestorePromptLink: opts.onRestorePromptLink ?? restorePromptLink,
    });
    return null;
  }

  const render = async (opts: HarnessOptions) => {
    await act(async () => {
      root.render(<TestComponent {...opts} />);
    });
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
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
    result: () => {
      if (!latest) throw new Error('harness not rendered');
      return latest;
    },
    editor: stableEditor,
    reportError: stableReportError,
    restorePromptLink,
  };
}

const promptLink = { promptLinkId: 'abcdefghijklmnop', promptLinkEdited: true };

type PromptIdReply = { promptId: string };
const turnCancel = (promptId: string) => ({
  type: 'turn_complete',
  data: { sessionId: 'session-a', promptId, stopReason: 'cancelled' },
});
type MidReply = { accepted: boolean; messageId: string };
function deferredPromise<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((r, j) => {
    resolve = r;
    reject = j;
  });
  return { promise, resolve, reject };
}
const firstMidId = () =>
  sdkMock.actions.enqueueMidTurnMessage.mock.calls[0]![1]!.messageId as string;

const replyOk = (messageId: string) => ({ accepted: true, messageId });
const startedEvent = (promptId: string) => ({
  type: 'pending_prompt_started',
  data: { sessionId: 'session-a', promptId, text: 'fix PR CI' },
});
const addedEvent = (promptId: string) => ({
  type: 'pending_prompt_added',
  data: { sessionId: 'session-a', promptId, text: 'fix PR CI' },
});
const snap = (
  messages: unknown[],
  settledMessageIds: string[],
  promotedMessageIds: string[],
) => ({
  messages,
  settledMessageIds,
  promotedMessageIds,
});

const removedEvent = (promptId: string) => ({
  type: 'pending_prompt_completed',
  data: { sessionId: 'session-a', promptId, state: 'removed' },
});
const abortWithAdmission = (admittedPromptId: string) =>
  Object.assign(new DOMException('Aborted', 'AbortError'), {
    admittedPromptId,
  });

async function withAdmissionHarness(
  opts: Parameters<ReturnType<typeof createHarness>['render']>[0],
  body: (
    harness: ReturnType<typeof createHarness>,
    onAdmitted: ReturnType<typeof vi.fn>,
  ) => Promise<void>,
) {
  const harness = createHarness();
  const onAdmitted = vi.fn();
  try {
    await harness.render(opts);
    await body(harness, onAdmitted);
  } finally {
    await harness.dispose();
  }
}

type EnqueueArgs = Parameters<UseQueuedPromptsResult['enqueuePrompt']>;

async function renderIdleWithQueuedPrompt(
  harness: ReturnType<typeof createHarness>,
  rawPrompt: string,
  images?: EnqueueArgs[1],
  files?: EnqueueArgs[2],
  inputAnnotations?: EnqueueArgs[4],
) {
  await harness.render({
    streamingState: 'idle',
    sessionHasActivePrompt: false,
    holdQueuedPromptsLocally: true,
  });
  await act(async () => {
    harness
      .result()
      .enqueuePrompt(rawPrompt, images, files, undefined, inputAnnotations);
    await Promise.resolve();
  });
}

async function editQueued(
  harness: ReturnType<typeof createHarness>,
  row: { id: number },
) {
  await act(async () => {
    await harness.result().editQueuedPrompt(row.id);
    for (let i = 0; i < 4; i += 1) await Promise.resolve();
  });
}

async function enqueueAndEdit(
  harness: ReturnType<typeof createHarness>,
  rawPrompt: string,
  images?: EnqueueArgs[1],
  files?: EnqueueArgs[2],
) {
  await renderIdleWithQueuedPrompt(harness, rawPrompt, images, files);
  await editQueued(harness, harness.result().queuedPrompts[0]!);
}

describe('useQueuedPrompts prompt-link attribution', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sdkMock.ownerVersion = 0;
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
    sdkMock.actions.getMidTurnMessages.mockResolvedValue(snap([], [], []));
    sdkMock.actions.submitPrompt.mockResolvedValue({ promptId: 'prompt-1' });
    sdkMock.actions.sendPrompt.mockResolvedValue(undefined);
    sdkMock.actions.getPendingPrompts.mockResolvedValue({ pendingPrompts: [] });
    sdkMock.actions.removeMidTurnMessage.mockResolvedValue({ removed: true });
    sdkMock.actions.removePendingPrompt.mockResolvedValue({ removed: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    sdkMock.injectedBatches = [];
    sdkMock.pendingEvents = [];
  });
  it('forwards attribution when a session_idle rejection falls back to submitPrompt', async () => {
    let rejectAdmission: (() => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) =>
        new Promise((resolve) => {
          opts?.onAdmissionStarted?.();
          rejectAdmission = () =>
            resolve({ accepted: false, reason: 'session_idle' });
        }),
    );
    const harness = createHarness();
    try {
      await harness.render(RESP_OPTS);
      for (let i = 0; i < 3; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      await act(async () => {
        harness
          .result()
          .enqueuePrompt(
            'edited tracked prompt',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'edited tracked prompt',
            undefined,
            promptLink,
          );
      });
      expect(sdkMock.actions.enqueueMidTurnMessage).toHaveBeenCalledOnce();
      expect(sdkMock.actions.enqueueMidTurnMessage).toHaveBeenCalledWith(
        'edited tracked prompt',
        expect.objectContaining({
          promptLinkId: promptLink.promptLinkId,
          promptLinkEdited: true,
        }),
      );
      await act(async () => {
        rejectAdmission?.();
        for (let i = 0; i < 4; i += 1) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledWith(
        'edited tracked prompt',
        expect.objectContaining({
          promptLinkId: promptLink.promptLinkId,
          promptLinkEdited: true,
          sessionId: 'session-a',
        }),
      );
    } finally {
      await harness.dispose();
    }
  });
  it('forwards attribution when a legacy mid-turn rejection falls back to submitPrompt', async () => {
    sdkMock.actions.enqueueMidTurnMessage.mockResolvedValueOnce({
      accepted: false,
    });
    const harness = createHarness();
    try {
      await harness.render({
        canQueryMidTurn: false,
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt(
            'legacy fallback prompt',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'legacy fallback prompt',
            undefined,
            promptLink,
          );
      });
      await act(async () => {
        for (let i = 0; i < 4; i += 1) await Promise.resolve();
      });
      expect(sdkMock.actions.enqueueMidTurnMessage).toHaveBeenCalledWith(
        'legacy fallback prompt',
        expect.objectContaining({
          promptLinkId: promptLink.promptLinkId,
          promptLinkEdited: true,
        }),
      );
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledWith(
        'legacy fallback prompt',
        expect.objectContaining({
          promptLinkId: promptLink.promptLinkId,
          promptLinkEdited: true,
        }),
      );
    } finally {
      await harness.dispose();
    }
  });
  it('re-arms attribution with a fill token when editing a queued prompt restores it', async () => {
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'idle',
        sessionHasActivePrompt: false,
        holdQueuedPromptsLocally: true,
      });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt(
            'edited tracked prompt',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'edited tracked prompt',
            undefined,
            promptLink,
          );
        await Promise.resolve();
      });
      const row = harness.result().queuedPrompts[0];
      expect(row?.text).toBe('edited tracked prompt');
      await act(async () => {
        await harness.result().editQueuedPrompt(row!.id);
        for (let i = 0; i < 4; i += 1) await Promise.resolve();
      });
      expect(harness.editor.setText).toHaveBeenCalledWith(
        'edited tracked prompt',
        { fillToken: expect.stringMatching(/^prompt-link-fill-/) },
      );
      expect(harness.restorePromptLink).toHaveBeenCalledWith({
        promptLink,
        appliedText: '',
        fillToken: expect.stringMatching(/^prompt-link-fill-/),
        sessionId: 'session-a',
      });
    } finally {
      await harness.dispose();
    }
  });
  it('restores quoted queued prompts as body text plus compact quote chips', async () => {
    const harness = createHarness();
    const quote = replyQuote('assistant-queued', 'Queued quoted reply');
    const rawPrompt = expandPromptWithReplyQuotes([quote], 'Follow up queued');
    try {
      await enqueueAndEdit(harness, rawPrompt);
      expect(harness.editor.setText).toHaveBeenCalledWith('Follow up queued');
      expect(harness.editor.restoreReplyQuotes).toHaveBeenCalledWith([quote]);
      expect(harness.editor.addReplyQuote).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });
  it('restores missing queue images on explicit edit even when the draft body already matches', async () => {
    const harness = createHarness();
    const quote = replyQuote('assistant-image-queue', 'Quoted image context');
    const rawPrompt = expandPromptWithReplyQuotes([quote], 'Why?');
    const image = { data: 'cG5n', media_type: 'image/png' };
    const extraImage = { data: 'anBuZw==', media_type: 'image/png' };
    const file = {
      name: 'notes.txt',
      media_type: 'text/plain',
      text: 'hello',
      size: 5,
    };
    const extraFile = {
      name: 'todo.txt',
      media_type: 'text/plain',
      text: 'later',
      size: 5,
    };
    harness.editor.getText.mockReturnValue('Why?');
    harness.editor.getImages.mockReturnValue([]);
    harness.editor.getFiles.mockReturnValue([]);
    try {
      await enqueueAndEdit(harness, rawPrompt, [image], [file]);
      expect(harness.result().queuedPrompts).toHaveLength(0);
      expect(harness.editor.setText).not.toHaveBeenCalled();
      expect(harness.editor.restoreReplyQuotes).toHaveBeenCalledWith([quote]);
      expect(harness.editor.restoreImages).toHaveBeenCalledWith([image]);
      expect(harness.editor.restoreFiles).toHaveBeenCalledWith([file]);

      const secondHarness = createHarness();
      secondHarness.editor.getText.mockReturnValue('Why?');
      secondHarness.editor.getImages.mockReturnValue([image]);
      secondHarness.editor.getFiles.mockReturnValue([file]);
      try {
        await enqueueAndEdit(
          secondHarness,
          rawPrompt,
          [image, extraImage],
          [file, extraFile],
        );
        expect(secondHarness.editor.restoreImages).toHaveBeenCalledWith([
          extraImage,
        ]);
        expect(secondHarness.editor.restoreFiles).toHaveBeenCalledWith([
          extraFile,
        ]);
      } finally {
        await secondHarness.dispose();
      }
    } finally {
      await harness.dispose();
    }
  });
  it('restores missing queued images through editLastQueuedPrompt when body matches', async () => {
    const harness = createHarness();
    const image = { data: 'cG5n', media_type: 'image/png' };
    harness.editor.getText.mockReturnValue('Why?');
    harness.editor.getImages.mockReturnValue([]);
    try {
      await renderIdleWithQueuedPrompt(harness, 'Why?', [image]);
      await act(async () => {
        expect(harness.result().editLastQueuedPrompt()).toBe(true);
        for (let i = 0; i < 4; i += 1) await Promise.resolve();
      });
      expect(harness.result().queuedPrompts).toHaveLength(0);
      expect(harness.editor.setText).not.toHaveBeenCalled();
      expect(harness.editor.restoreImages).toHaveBeenCalledWith([image]);
    } finally {
      await harness.dispose();
    }
  });
  it('keeps a quoted queued prompt when the draft already holds the quote capacity', async () => {
    const harness = createHarness();
    const draftQuotes = Array.from({ length: 10 }, (_, index) =>
      replyQuote(`assistant-draft-${index}`, `Draft quote ${index}`),
    );
    const newQuote = replyQuote(
      'assistant-queued-full',
      'Queued quote beyond capacity',
    );
    const rawPrompt = expandPromptWithReplyQuotes(
      [newQuote],
      'Queued follow up',
    );
    harness.editor.getReplyQuotes.mockReturnValue(draftQuotes);
    try {
      await renderIdleWithQueuedPrompt(harness, rawPrompt);
      const row = harness.result().queuedPrompts[0]!;
      await editQueued(harness, row);
      expect(harness.result().queuedPrompts).toHaveLength(1);
      expect(harness.editor.setText).not.toHaveBeenCalled();
      expect(harness.editor.addReplyQuote).not.toHaveBeenCalled();
      expect(harness.editor.restoreReplyQuotes).not.toHaveBeenCalled();
      expect(harness.reportError).toHaveBeenCalledWith(
        expect.any(Error),
        expect.stringContaining('Up to 10'),
      );

      harness.editor.getReplyQuotes.mockReturnValue(draftQuotes.slice(0, 9));
      await editQueued(harness, row);
      expect(harness.result().queuedPrompts).toHaveLength(0);
      expect(harness.editor.setText).toHaveBeenCalledWith('Queued follow up');
      expect(harness.editor.restoreReplyQuotes).toHaveBeenCalledWith([
        newQuote,
      ]);
    } finally {
      await harness.dispose();
    }
  });
  it('forwards attribution to sendPrompt for hosts without native queue routes', async () => {
    sdkMock.actions.sendPrompt.mockImplementationOnce(
      async (_text: string, opts?: { onAdmitted?: () => void }) => {
        opts?.onAdmitted?.();
      },
    );
    const harness = createHarness();
    try {
      await harness.render({
        canQueryPendingPrompts: false,
        streamingState: 'idle',
        sessionHasActivePrompt: false,
      });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt(
            'tracked draft',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'tracked draft',
            undefined,
            promptLink,
          );
        await Promise.resolve();
      });
      expect(sdkMock.actions.sendPrompt).toHaveBeenCalledWith(
        'tracked draft',
        expect.objectContaining({
          promptLinkId: promptLink.promptLinkId,
          promptLinkEdited: true,
        }),
      );
    } finally {
      await harness.dispose();
    }
  });
  it('prepends restored queued text and maps annotations without replacing the draft', async () => {
    const harness = createHarness();
    const quote = replyQuote('q-prepend', 'Queued prepend');
    const body = '@queue.txt explain';
    const rawPrompt = expandPromptWithReplyQuotes([quote], body);
    const prefix = rawPrompt.length - body.length;
    harness.editor.getText.mockReturnValue('Existing draft');
    try {
      await renderIdleWithQueuedPrompt(
        harness,
        rawPrompt,
        undefined,
        undefined,
        [
          {
            type: 'reference',
            start: prefix,
            end: prefix + '@queue.txt'.length,
            text: '@queue.txt',
            reference: { id: 'file:@queue.txt' },
          },
        ],
      );
      await editQueued(harness, harness.result().queuedPrompts[0]!);
      expect(harness.editor.setText).toHaveBeenCalledWith(
        '@queue.txt explain\n',
        { prepend: true },
      );
      expect(harness.editor.restoreInputAnnotations).toHaveBeenCalledWith([
        expect.objectContaining({
          start: 0,
          end: '@queue.txt'.length,
          text: '@queue.txt',
        }),
      ]);
    } finally {
      await harness.dispose();
    }
  });

  const actPump = async (fn: () => void, n = 6) => {
    await act(async () => {
      fn();
      for (let i = 0; i < n; i += 1) await Promise.resolve();
    });
  };
  const send = (
    r: UseQueuedPromptsResult,
    cb: () => void,
    onRemoved?: () => void,
    text = 'fix PR CI',
  ) =>
    r.enqueuePrompt(
      text,
      undefined,
      undefined,
      undefined,
      undefined,
      cb,
      undefined,
      undefined,
      undefined,
      false,
      { onRemoved },
    );

  it.each(['event', 'reply'])('mid-turn removal: %s first', async (first) => {
    const removed = vi.fn();
    const reply = deferredPromise<{ removed: boolean }>();
    sdkMock.actions.removeMidTurnMessage
      .mockResolvedValueOnce({ removed: false })
      .mockReturnValueOnce(reply.promise);
    sdkMock.actions.getMidTurnMessages.mockImplementation(async () =>
      snap(
        sdkMock.actions.enqueueMidTurnMessage.mock.calls.length
          ? [{ messageId: firstMidId(), text: 'fix PR CI' }]
          : [],
        [],
        [],
      ),
    );
    await withAdmissionHarness(RESP_OPTS, async (harness, onAdmitted) => {
      await actPump(() => send(harness.result(), onAdmitted, removed));
      expect(onAdmitted).toHaveBeenCalledOnce();
      const id = harness.result().queuedPrompts[0]!.id;
      await actPump(() => harness.result().removeQueuedPrompt(id), 12);
      expect(removed).not.toHaveBeenCalled();
      expect(harness.result().queuedPrompts).toHaveLength(1);
      await actPump(() => harness.result().removeQueuedPrompt(id));
      expect(sdkMock.actions.removeMidTurnMessage).toHaveBeenCalledTimes(2);
      expect(removed).not.toHaveBeenCalled();
      const event = () =>
        sdkMock.publishPendingEvents([removedEvent(firstMidId())]);
      const respond = () => reply.resolve({ removed: true });
      await actPump(first === 'event' ? event : respond);
      expect(removed).toHaveBeenCalledOnce();
      await actPump(first === 'event' ? respond : event);
      expect(removed).toHaveBeenCalledOnce();
      expect(harness.result().queuedPrompts).toHaveLength(0);
    });
  });

  it.each([
    ['delete', true],
    ['delete', false],
    ['clear', true],
    ['clear', false],
  ] as const)(
    'server queue %s reports onRemoved only for removed=%s',
    async (action, removed) => {
      sdkMock.actions.removePendingPrompt.mockResolvedValueOnce({ removed });
      await withAdmissionHarness(RESP_OPTS, async (harness, onAdmitted) => {
        const onRemoved = vi.fn();
        const text = '/review';
        const prompt = { promptId: 'prompt-1', text, state: 'queued' };
        sdkMock.actions.getPendingPrompts.mockResolvedValue({
          pendingPrompts: [{ ...prompt, clientId: 'client-self' }],
        });
        await actPump(() =>
          send(harness.result(), onAdmitted, onRemoved, text),
        );
        expect(onAdmitted).toHaveBeenCalledOnce();
        const queue = harness.result();
        await actPump(() => {
          if (action === 'clear') queue.clearQueuedPrompts();
          else queue.removeQueuedPrompt(queue.queuedPrompts[0]!.id);
        });
        expect(sdkMock.actions.removePendingPrompt).toHaveBeenCalledOnce();
        expect(onRemoved).toHaveBeenCalledTimes(removed ? 1 : 0);
      });
    },
  );

  it.each([
    ['modern mid-turn', true],
    ['legacy mid-turn', false],
  ] as const)(
    'fires onAdmitted once after owner change during %s admission',
    async (_label, canQueryMidTurn) => {
      const post = deferredPromise<MidReply>();
      sdkMock.actions.enqueueMidTurnMessage.mockReturnValueOnce(post.promise);
      await withAdmissionHarness(
        { ...RESP_OPTS, canQueryMidTurn },
        async (harness, onAdmitted) => {
          await actPump(() => send(harness.result(), onAdmitted));
          expect(sdkMock.actions.enqueueMidTurnMessage).toHaveBeenCalledOnce();
          expect(onAdmitted).not.toHaveBeenCalled();
          sdkMock.ownerVersion += 1;
          await actPump(() => post.resolve(replyOk('m-1')));
          expect(onAdmitted).toHaveBeenCalledOnce();
        },
      );
    },
  );

  it('keeps callbacks for all outstanding mid-turn requests', async () => {
    const first = deferredPromise<MidReply>();
    const rest = deferredPromise<void>();
    const enqueue = sdkMock.actions.enqueueMidTurnMessage;
    enqueue
      .mockReturnValueOnce(first.promise)
      .mockImplementation(
        async (_text: string, { messageId }: { messageId: string }) => {
          await rest.promise;
          return replyOk(messageId);
        },
      );
    await withAdmissionHarness(RESP_OPTS, async (harness, onAdmitted) => {
      const other = vi.fn();
      await actPump(() => {
        send(harness.result(), onAdmitted);
        for (let i = 0; i < 500; i++) send(harness.result(), other);
      });
      expect(enqueue).toHaveBeenCalledTimes(501);
      await actPump(() => rest.resolve());
      expect(other).toHaveBeenCalledTimes(500);
      expect(onAdmitted).not.toHaveBeenCalled();
      await actPump(() => first.resolve(replyOk(firstMidId())));
      expect(onAdmitted).toHaveBeenCalledOnce();
    });
  });

  it('fires onAdmitted once for native admission across session switch and abort cleanup', async () => {
    const post = deferredPromise<PromptIdReply>();
    sdkMock.actions.submitPrompt.mockReturnValueOnce(post.promise);
    await withAdmissionHarness(IDLE_OPTS, async (harness, onAdmitted) => {
      await actPump(() => send(harness.result(), onAdmitted), 1);
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(1);
      expect(onAdmitted).not.toHaveBeenCalled();
      sdkMock.ownerVersion += 1;
      await actPump(() => post.resolve({ promptId: 'prompt-1' }));
      expect(onAdmitted).toHaveBeenCalledTimes(1);

      const keptAbort = abortWithAdmission('prompt-2');
      sdkMock.actions.submitPrompt.mockRejectedValueOnce(keptAbort);
      await actPump(() => send(harness.result(), onAdmitted), 8);
      expect(onAdmitted).toHaveBeenCalledTimes(2);

      sdkMock.actions.submitPrompt.mockRejectedValueOnce(
        new DOMException('Aborted', 'AbortError'),
      );
      await actPump(() => send(harness.result(), onAdmitted), 8);
      expect(onAdmitted).toHaveBeenCalledTimes(2);
    });
  });

  it('skips onAdmitted when removed before start before post-admission abort reject', async () => {
    const { promise: rejP, reject } = deferredPromise<unknown>();
    sdkMock.actions.submitPrompt.mockImplementationOnce(() => rejP);
    await withAdmissionHarness(IDLE_OPTS, async (harness, onAdmitted) => {
      await actPump(() => send(harness.result(), onAdmitted), 2);
      await actPump(() =>
        sdkMock.publishPendingEvents([removedEvent('prompt-1')]),
      );
      sdkMock.ownerVersion += 1;
      await harness.render(IDLE_OPTS);
      await actPump(() => reject?.(abortWithAdmission('prompt-1')), 8);
      expect(onAdmitted).not.toHaveBeenCalled();
    });
  });

  it('skips onAdmitted on late direct mid-turn accepted after removal before start', async () => {
    const { promise: midP, resolve: release } = deferredPromise<MidReply>();
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(() => midP);
    await withAdmissionHarness(RESP_OPTS, async (harness, onAdmitted) => {
      await actPump(() => send(harness.result(), onAdmitted));
      const messageId = firstMidId();
      await actPump(() =>
        sdkMock.publishPendingEvents([removedEvent(messageId)]),
      );
      await actPump(() => release?.({ accepted: true, messageId }));
      expect(onAdmitted).not.toHaveBeenCalled();
    });
  });

  it.each([
    ['queued', 1],
    ['promoted', 1],
    ['none', 0],
  ] as const)(
    'reconciles dropped mid-turn reply for %s into onAdmitted',
    async (mode, expected) => {
      let midId = '';
      sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
        (_t: string, opts: { messageId: string }) => {
          midId = opts.messageId;
          return Promise.reject(new Error('connection reset'));
        },
      );
      sdkMock.actions.getMidTurnMessages.mockImplementation(async () => ({
        messages:
          mode === 'queued' && midId
            ? [{ messageId: midId, text: 'fix PR CI' }]
            : [],
        settledMessageIds: [],
        promotedMessageIds: mode === 'promoted' && midId ? [midId] : [],
      }));
      await withAdmissionHarness(RESP_OPTS, async (harness, onAdmitted) => {
        await actPump(() => send(harness.result(), onAdmitted), 15);
        expect(sdkMock.actions.enqueueMidTurnMessage).toHaveBeenCalledTimes(1);
        expect(onAdmitted).toHaveBeenCalledTimes(expected);
        sdkMock.injectedBatches = [batch(['fix PR CI'], [midId])];
        await harness.render(IDLE_OPTS);
        expect(onAdmitted).toHaveBeenCalledOnce();
      });
    },
  );

  it('fires onAdmitted once when winning snapshot confirms before older held recovery GET returns', async () => {
    let releaseGet1: ((v: unknown) => void) | undefined;
    let midId = '';
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_t: string, opts: { messageId: string }) => {
        midId = opts.messageId;
        return Promise.reject(new Error('connection reset'));
      },
    );
    await withAdmissionHarness(RESP_OPTS, async (harness, onAdmitted) => {
      await actPump(() => {}, 8);
      sdkMock.actions.getMidTurnMessages.mockClear();
      let getCount = 0;
      sdkMock.actions.getMidTurnMessages.mockImplementation(() => {
        getCount += 1;
        if (getCount === 1)
          return new Promise((r) => {
            releaseGet1 = r;
          });
        return Promise.resolve({
          messages: [{ messageId: midId, text: 'fix PR CI' }],
          settledMessageIds: [],
          promotedMessageIds: [],
        });
      });
      await actPump(() => send(harness.result(), onAdmitted), 8);
      expect(getCount).toBe(1);
      expect(releaseGet1).toBeDefined();
      sdkMock.injectedBatches = [batch(['other'], ['other-mid'])];
      await harness.render(IDLE_OPTS);
      await actPump(() => {}, 12);
      expect(getCount).toBeGreaterThanOrEqual(2);
      expect(onAdmitted).toHaveBeenCalledTimes(1);
      sdkMock.injectedBatches = [];
      await actPump(() => releaseGet1?.(snap([], [], [])), 12);
      expect(onAdmitted).toHaveBeenCalledTimes(1);
    });
  });

  it('fires onAdmitted once on explicit mid-turn injection before late POST reply', async () => {
    const { promise: midP, resolve: release } = deferredPromise<MidReply>();
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(() => midP);
    await withAdmissionHarness(RESP_OPTS, async (harness, onAdmitted) => {
      await actPump(() => send(harness.result(), onAdmitted), 5);
      const midId = firstMidId();
      sdkMock.injectedBatches = [batch(['fix PR CI'], [midId])];
      await actPump(async () => harness.render(IDLE_OPTS), 8);
      expect(onAdmitted).toHaveBeenCalledTimes(1);
      sdkMock.injectedBatches = [];
      await actPump(() => release?.(replyOk(midId)), 8);
      expect(onAdmitted).toHaveBeenCalledTimes(1);
    });
  });

  it.each(['added', 'settled'] as const)(
    'keeps admission callback across %s cleanup until injection',
    async (mode) => {
      const { promise: postP, resolve: releasePost } =
        deferredPromise<MidReply>();
      sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(() => postP);
      const harness = createHarness();
      const onAdmitted = vi.fn();
      const rerender = (st: 'responding' | 'idle') =>
        act(async () => {
          await harness.render({
            streamingState: st,
            sessionHasActivePrompt: st === 'responding',
          });
        });
      try {
        await rerender('responding');
        await actPump(() => send(harness.result(), onAdmitted), 5);
        const midId = firstMidId();
        if (mode === 'added') {
          await actPump(
            () => sdkMock.publishPendingEvents([addedEvent(midId)]),
            4,
          );
        } else {
          sdkMock.actions.getMidTurnMessages.mockResolvedValueOnce(
            snap([], [midId], []),
          );
          sdkMock.injectedBatches = [batch(['other'], ['other-mid'])];
          await rerender('responding');
          await actPump(() => {}, 8);
          sdkMock.injectedBatches = [];
          await rerender('responding');
          await actPump(() => {}, 4);
        }
        expect(onAdmitted).not.toHaveBeenCalled();
        sdkMock.injectedBatches = [batch(['fix PR CI'], [midId])];
        await rerender('idle');
        await actPump(() => {}, 8);
        expect(onAdmitted).toHaveBeenCalledTimes(1);
        await actPump(() => releasePost?.(replyOk(midId)), 8);
        expect(onAdmitted).toHaveBeenCalledTimes(1);
      } finally {
        await harness.dispose();
      }
    },
  );

  it('fires onAdmitted once for promoted snapshot id even when pending refresh fails 503', async () => {
    const { promise: postP, resolve: releasePost } =
      deferredPromise<MidReply>();
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(() => postP);
    sdkMock.actions.getPendingPrompts.mockRejectedValue(new Error('503'));
    await withAdmissionHarness(RESP_OPTS, async (harness, onAdmitted) => {
      await actPump(() => send(harness.result(), onAdmitted), 5);
      const midId = firstMidId();
      sdkMock.actions.getMidTurnMessages.mockResolvedValue(
        snap([], [], [midId]),
      );
      sdkMock.injectedBatches = [batch(['other'], ['other-mid'])];
      await harness.render(IDLE_OPTS);
      await actPump(() => {}, 12);
      expect(onAdmitted).toHaveBeenCalledTimes(1);
      await actPump(() => releasePost?.(replyOk(midId)), 8);
      expect(onAdmitted).toHaveBeenCalledTimes(1);
    });
  });

  it.each([true, false])(
    'honors a mid-turn start before removal and a late reply (started=%s)',
    async (started) => {
      const post = deferredPromise<MidReply>();
      sdkMock.actions.enqueueMidTurnMessage.mockReturnValueOnce(post.promise);
      await withAdmissionHarness(RESP_OPTS, async (harness, onAdmitted) => {
        await actPump(() => send(harness.result(), onAdmitted));
        const id = firstMidId();
        if (started) {
          await actPump(() => sdkMock.publishPendingEvents([startedEvent(id)]));
        }
        await actPump(() => sdkMock.publishPendingEvents([removedEvent(id)]));
        await actPump(() => post.resolve(replyOk(id)));
        expect(onAdmitted).toHaveBeenCalledTimes(started ? 1 : 0);
      });
    },
  );

  it.each([199, 200, 499, 500, 501])(
    'keeps pre-start removal across %s rollover events while outstanding',
    async (count) => {
      const post = deferredPromise<PromptIdReply>();
      sdkMock.actions.submitPrompt.mockReturnValueOnce(post.promise);
      await withAdmissionHarness(IDLE_OPTS, async (harness, onAdmitted) => {
        await actPump(() => send(harness.result(), onAdmitted));
        expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
        await actPump(() => sdkMock.publishPendingEvents([removedEvent('p')]));
        for (let i = 0; i < count; i += 50) {
          const size = Math.min(50, count - i);
          const later = Array.from({ length: size }, (_, j) =>
            removedEvent(`p-${i + j}`),
          );
          await actPump(() => sdkMock.publishPendingEvents(later));
        }
        await actPump(() => post.resolve({ promptId: 'p' }));
        expect(onAdmitted).not.toHaveBeenCalled();
      });
    },
  );

  it.each([
    ['direct', true],
    ['direct', false],
    ['idle fallback', true],
    ['idle fallback', false],
  ] as const)(
    'honors recorded start on %s prompt stopped before late 202 (started=%s)',
    async (path, started) => {
      const fallback = path === 'idle fallback';
      if (fallback) {
        sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
          async (_text: string, opts: { onAdmissionStarted: () => void }) => {
            opts.onAdmissionStarted();
            return { accepted: false, reason: 'session_idle' };
          },
        );
      }
      const post = deferredPromise<PromptIdReply>();
      sdkMock.actions.submitPrompt.mockReturnValueOnce(post.promise);
      const opts = fallback ? RESP_OPTS : IDLE_OPTS;
      await withAdmissionHarness(opts, async (harness, onAdmitted) => {
        await actPump(() => send(harness.result(), onAdmitted));
        expect(sdkMock.actions.enqueueMidTurnMessage).toHaveBeenCalledTimes(
          fallback ? 1 : 0,
        );
        expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
        const pid = 'p-ord';
        if (started) {
          await actPump(() =>
            sdkMock.publishPendingEvents([startedEvent(pid)]),
          );
        }
        await actPump(() => sdkMock.publishPendingEvents([removedEvent(pid)]));
        await actPump(() => sdkMock.publishPendingEvents([turnCancel(pid)]));
        await actPump(() => post.resolve({ promptId: pid }));
        expect(onAdmitted).toHaveBeenCalledTimes(started ? 1 : 0);
      });
    },
  );
});
