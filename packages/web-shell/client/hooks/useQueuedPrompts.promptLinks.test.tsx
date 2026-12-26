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

function createHarness() {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root: Root = createRoot(container);
  let latest: UseQueuedPromptsResult | undefined;

  const stableStore = {
    appendLocalUserMessage: vi.fn(),
    dispatch: vi.fn(),
  };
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
    stat: vi.fn(async () => ({
      type: 'file',
      sizeBytes: 5,
      modifiedMs: 1,
    })),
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

const promptLink = {
  promptLinkId: 'abcdefghijklmnop',
  promptLinkEdited: true,
};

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
    sdkMock.actions.getMidTurnMessages.mockResolvedValue({
      messages: [],
      settledMessageIds: [],
      promotedMessageIds: [],
    });
    sdkMock.actions.submitPrompt.mockResolvedValue({ promptId: 'prompt-1' });
    sdkMock.actions.sendPrompt.mockResolvedValue(undefined);
    sdkMock.actions.getPendingPrompts.mockResolvedValue({
      pendingPrompts: [],
    });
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
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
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
});
