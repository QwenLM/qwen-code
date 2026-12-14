// @vitest-environment jsdom
import {
  activeGoalSnapshot,
  sessionWorkflowSetting,
  mockConnection,
  mockSessionActions,
  paneContextFixture,
  mockWorkspace,
  mockWorkspaceActions,
  mockStore,
  testState,
  notifyTranscriptUpdate,
  rawEnqueuePrompt,
  editorCommit,
  editorInsertText,
  editorRestoreImages,
  editorRestoreFiles,
  sessionCatalogController,
  unlinkedWorkflowTask,
  renderApp,
  flush,
  clickSubmit,
  deferred,
  mockRuntimeStopChoice,
} from './test/app-fixture';
import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';

import {
  createScheduledTaskCancellation,
  createScheduledTaskDrop,
  isScheduledTaskCancellation,
} from './utils/scheduledTaskManualRun';

import {
  DaemonHttpError,
  GOAL_PAUSE_REASON_COMMAND,
  type DaemonInputAnnotation,
} from '@qwen-code/sdk/daemon';

describe('App prompt send failure retry', () => {
  it('does not mark delivery unknown when lazy session creation fails before prompt admission', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockConnection.sessionId = undefined;
    mockSessionActions.createSession.mockRejectedValueOnce(
      new Error('session creation failed'),
    );
    renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit(
        'hello',
        undefined,
        undefined,
        editorCommit,
      );
    });
    await flush();

    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(editorCommit).not.toHaveBeenCalled();
    expect(
      document.querySelector('[data-testid="prompt-admission-unknown"]'),
    ).toBeNull();
    expect(testState.latestChatEditorProps?.disabled).toBe(false);
  });

  it('keeps an unknown lazy-session admission scoped to its allocated session', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockConnection.sessionId = undefined;
    mockSessionActions.createSession.mockImplementationOnce(async () => {
      testState.ownerVersion += 1;
      return { sessionId: 'session-created' };
    });
    const firstSend = deferred<void>();
    mockSessionActions.sendPrompt.mockImplementationOnce(() => {
      testState.blocks = [{ id: 'u-created', kind: 'user', text: 'hello' }];
      testState.messages = [
        { id: 'u-created', role: 'user', content: 'hello' },
      ];
      return firstSend.promise;
    });
    const { rerender } = renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit(
        'hello',
        undefined,
        undefined,
        editorCommit,
      );
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();
    });
    const firstSendOptions = mockSessionActions.sendPrompt.mock.calls[0]?.[1];
    act(() => {
      firstSendOptions?.onAdmissionStarted?.();
      mockConnection.sessionId = 'session-created';
      rerender();
    });
    await act(async () => {
      firstSend.reject(new Error('connection closed before response'));
      await Promise.resolve();
    });

    expect(editorCommit).toHaveBeenCalledOnce();
    expect(
      document.querySelector('[data-testid="prompt-admission-unknown"]'),
    ).toBeNull();
    const retry = document.querySelector('[data-testid="failed-prompt-retry"]');
    expect(retry?.textContent).toBe('u-created');
    expect(retry?.getAttribute('data-failed-status')).toBe('uncertain');
    expect(
      sessionCatalogController.promptAdmissionUncertain,
    ).toHaveBeenCalledWith('/workspace');

    act(() => {
      mockConnection.sessionId = 'session-other';
      rerender();
    });
    expect(
      document.querySelector('[data-testid="failed-prompt-retry"]'),
    ).toBeNull();
  });

  it('shows uncertain resend indicator without locking composer, reuses idempotencyKey, and auto-clears on reply or promptId', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const firstSend = deferred<void>();
    mockSessionActions.sendPrompt.mockImplementationOnce((_text, options) => {
      testState.blocks = [{ id: 'u1', kind: 'user', text: 'hello' }];
      testState.messages = [{ id: 'u1', role: 'user', content: 'hello' }];
      options?.onAdmissionStarted?.();
      return firstSend.promise;
    });
    mockConnection.commands = [
      { name: 'compress', description: '', source: 'builtin-command' },
    ];
    mockSessionActions.getContextUsage.mockResolvedValue({
      ...paneContextFixture,
      sessionId: 'session-1',
    });
    const { container, rerender } = renderApp({
      header: { items: ['contextUsage'] },
    });
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="chat-context-header"] [aria-label="Context Usage"]',
        )!
        .click();
    });
    const compressButton = Array.from(
      document.body.querySelectorAll('button'),
    ).find((button) => button.textContent === 'Compress context')!;
    expect(compressButton.disabled).toBe(false);

    act(() => {
      testState.latestChatEditorProps?.onSubmit('hello');
    });
    await act(async () => {
      firstSend.reject(new Error('connection closed before response'));
      await Promise.resolve();
    });

    expect(
      document.querySelector('[data-testid="prompt-admission-unknown"]'),
    ).toBeNull();
    expect(compressButton.disabled).toBe(false);
    expect(testState.latestChatEditorProps?.disabled).toBe(false);
    const retry = document.querySelector<HTMLButtonElement>(
      '[data-testid="failed-prompt-retry"]',
    );
    expect(retry?.textContent).toBe('u1');
    expect(retry?.getAttribute('data-failed-status')).toBe('uncertain');
    const firstKey =
      mockSessionActions.sendPrompt.mock.calls[0]?.[1]?.idempotencyKey;
    expect(typeof firstKey).toBe('string');

    act(() => {
      testState.streamingState = 'responding';
      rerender();
    });
    expect(
      document.querySelector('[data-testid="failed-prompt-retry"]'),
    ).toBeNull();
    expect(testState.latestChatEditorProps?.disabled).toBe(false);

    act(() => {
      testState.streamingState = 'idle';
      rerender();
    });
    expect(
      document.querySelector('[data-testid="failed-prompt-retry"]'),
    ).not.toBeNull();

    // Auto-clears once an assistant reply lands.
    act(() => {
      testState.blocks = [
        { id: 'u1', kind: 'user', text: 'hello' },
        { id: 'a1', kind: 'assistant', text: 'done' },
      ];
      testState.messages = [
        { id: 'u1', role: 'user', content: 'hello' },
        { id: 'a1', role: 'assistant', content: 'done' },
      ];
      rerender();
    });
    expect(
      document.querySelector('[data-testid="failed-prompt-retry"]'),
    ).toBeNull();

    // Resend path also reuses the same idempotencyKey when clicked directly.
    const secondSend = deferred<void>();
    mockSessionActions.sendPrompt.mockImplementationOnce((_text, options) => {
      testState.blocks = [{ id: 'u2', kind: 'user', text: 'second' }];
      testState.messages = [{ id: 'u2', role: 'user', content: 'second' }];
      options?.onAdmissionStarted?.();
      return secondSend.promise;
    });
    act(() => {
      testState.latestChatEditorProps?.onSubmit('second');
    });
    await act(async () => {
      secondSend.reject(new Error('connection closed before response'));
      await Promise.resolve();
    });
    const secondKey =
      mockSessionActions.sendPrompt.mock.calls[1]?.[1]?.idempotencyKey;
    const retrySecond = document.querySelector<HTMLButtonElement>(
      '[data-testid="failed-prompt-retry"]',
    );
    expect(retrySecond?.textContent).toBe('u2');
    act(() => {
      retrySecond?.click();
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(3);
    });
    expect(
      mockSessionActions.sendPrompt.mock.calls[2]?.[1]?.idempotencyKey,
    ).toBe(secondKey);

    // Auto-clears if daemon binds promptId on the user block.
    const thirdSend = deferred<void>();
    mockSessionActions.sendPrompt.mockImplementationOnce((_text, options) => {
      testState.blocks = [{ id: 'u3', kind: 'user', text: 'third' }];
      testState.messages = [{ id: 'u3', role: 'user', content: 'third' }];
      options?.onAdmissionStarted?.();
      return thirdSend.promise;
    });
    act(() => {
      testState.latestChatEditorProps?.onSubmit('third');
    });
    await act(async () => {
      thirdSend.reject(new Error('connection closed before response'));
      await Promise.resolve();
    });
    expect(
      document.querySelector('[data-testid="failed-prompt-retry"]'),
    ).not.toBeNull();
    act(() => {
      testState.blocks = [
        { id: 'u3', kind: 'user', text: 'third', promptId: 'daemon-u3' },
      ];
      rerender();
    });
    expect(
      document.querySelector('[data-testid="failed-prompt-retry"]'),
    ).toBeNull();
  });

  it('allows submitting a new turn and exposes recovery after an interrupted turn following uncertain admission', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const firstSend = deferred<void>();
    const secondSend = deferred<void>();
    mockSessionActions.sendPrompt
      .mockImplementationOnce((_text, options) => {
        testState.blocks = [{ id: 'u-a', kind: 'user', text: 'request A' }];
        testState.messages = [
          { id: 'u-a', role: 'user', content: 'request A' },
        ];
        options?.onAdmissionStarted?.();
        return firstSend.promise;
      })
      .mockImplementationOnce((_text, options) => {
        testState.blocks = [
          { id: 'u-a', kind: 'user', text: 'request A' },
          { id: 'u-b', kind: 'user', text: 'request B' },
        ];
        testState.messages = [
          { id: 'u-a', role: 'user', content: 'request A' },
          { id: 'u-b', role: 'user', content: 'request B' },
        ];
        options?.onAdmissionStarted?.();
        options?.onAdmitted?.();
        return secondSend.promise;
      });
    mockSessionActions.continueSession.mockResolvedValue(undefined);
    const recoveryContext = {
      v: 1 as const,
      sessionId: 'session-1',
      workspaceCwd: '/tmp/project',
      state: {},
      recovery: { kind: 'interrupted_prompt' as const, canContinue: true },
    };
    mockConnection.context = recoveryContext;
    const { container, rerender } = renderApp();
    await flush();
    const banner = () =>
      container.querySelector('[data-testid="session-recovery-banner"]');
    expect(banner()).not.toBeNull();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('request A');
      await Promise.resolve();
    });
    await vi.waitFor(() =>
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1),
    );
    await act(async () => {
      firstSend.reject(new Error('admission response lost'));
      await Promise.resolve();
    });
    expect(testState.latestChatEditorProps?.disabled).toBe(false);
    expect(
      container.querySelector('[data-testid="failed-prompt-retry"]'),
    ).not.toBeNull();

    act(() => {
      mockConnection.context = {
        ...recoveryContext,
        recovery: { ...recoveryContext.recovery, canContinue: false },
      };
      rerender();
    });
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('request B');
      await Promise.resolve();
    });
    await vi.waitFor(() =>
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2),
    );
    expect(sessionCatalogController.promptAdmitted).toHaveBeenCalledWith(
      '/tmp/project',
      'session-1',
    );
    act(() => {
      testState.streamingState = 'responding';
      testState.sessionHasActivePrompt = true;
      rerender();
    });
    expect(banner()).toBeNull();
    await act(async () => {
      secondSend.reject(
        Object.assign(new Error('interrupted'), { _daemonTurnError: true }),
      );
      await Promise.resolve();
      testState.streamingState = 'idle';
      testState.sessionHasActivePrompt = false;
      testState.blocks = [
        {
          kind: 'error',
          source: 'turn_error',
          id: 'request-b-error',
          text: 'interrupted',
        },
      ];
      mockConnection.context = { ...recoveryContext };
      rerender();
    });
    await flush();
    expect(testState.latestChatEditorProps?.disabled).toBe(false);
    expect(
      container.querySelector('[data-testid="failed-prompt-retry"]'),
    ).toBeNull();
    const continueButton = banner()?.querySelector('button');
    expect(continueButton).toBeTruthy();
    await act(async () => continueButton?.click());
    expect(mockSessionActions.continueSession).toHaveBeenCalledOnce();
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
  });

  it('resends direct prompt annotations with the same idempotencyKey after uncertain admission', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const firstSend = deferred<void>();
    mockSessionActions.sendPrompt.mockImplementationOnce((_text, options) => {
      testState.blocks = [{ id: 'u-ann', kind: 'user', text: '@file.ts fix' }];
      testState.messages = [
        { id: 'u-ann', role: 'user', content: '@file.ts fix' },
      ];
      options?.onAdmissionStarted?.();
      return firstSend.promise;
    });
    const inputAnnotations: DaemonInputAnnotation[] = [
      {
        type: 'reference',
        start: 0,
        end: 8,
        text: '@file.ts',
        reference: { id: 'file:file.ts', kind: 'file', value: 'file.ts' },
      },
    ];
    renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit(
        '@file.ts fix',
        undefined,
        undefined,
        editorCommit,
        { inputAnnotations },
      );
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();
    });
    await act(async () => {
      firstSend.reject(new Error('response lost'));
      await Promise.resolve();
    });
    const firstKey =
      mockSessionActions.sendPrompt.mock.calls[0]?.[1]?.idempotencyKey;
    const retry = document.querySelector<HTMLButtonElement>(
      '[data-testid="failed-prompt-retry"]',
    );
    expect(retry?.getAttribute('data-failed-status')).toBe('uncertain');
    act(() => {
      retry?.click();
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenLastCalledWith(
      '@file.ts fix',
      expect.objectContaining({
        inputAnnotations,
        optimisticUserMessage: false,
        bindBlockId: 'u-ann',
        idempotencyKey: firstKey,
      }),
    );
    warn.mockRestore();
  });

  it('reuses the first prepared payload without preparing retry again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const firstSend = deferred<void>();
    const inputAnnotations: DaemonInputAnnotation[] = [
      {
        type: 'reference',
        start: 0,
        end: 8,
        text: 'resolved',
        reference: { id: 'resolved', kind: 'file' },
      },
    ];
    const prepareSubmit = vi.fn().mockResolvedValueOnce({
      prompt: 'resolved',
      inputAnnotations,
    });
    const onSubmitBefore = vi.fn().mockResolvedValue(undefined);
    mockSessionActions.sendPrompt.mockImplementationOnce(() => {
      testState.blocks = [{ id: 'u1', kind: 'user' }];
      return firstSend.promise;
    });
    const { container } = renderApp({ prepareSubmit, onSubmitBefore });
    await flush();

    await clickSubmit(container);
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      'resolved',
      expect.objectContaining({ inputAnnotations }),
    );
    testState.messages = [{ id: 'u1', role: 'user', content: 'resolved' }];
    await act(async () => {
      firstSend.reject(new DaemonHttpError(413, {}, 'Prompt too large'));
      await Promise.resolve();
    });

    await act(async () => {
      document
        .querySelector<HTMLButtonElement>('[data-testid="failed-prompt-retry"]')
        ?.click();
      await Promise.resolve();
    });

    expect(prepareSubmit).toHaveBeenCalledOnce();
    expect(prepareSubmit).toHaveBeenCalledWith({
      sessionId: 'session-1',
      prompt: 'hello',
      inputAnnotations: [],
    });
    expect(onSubmitBefore).toHaveBeenNthCalledWith(1, {
      sessionId: 'session-1',
      prompt: 'resolved',
    });
    expect(onSubmitBefore).toHaveBeenNthCalledWith(2, {
      sessionId: 'session-1',
      prompt: 'resolved',
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenLastCalledWith(
      'resolved',
      expect.objectContaining({
        inputAnnotations,
        optimisticUserMessage: false,
      }),
    );
  });

  it('clears a failed prompt when the transcript advances through the store subscription', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const firstSend = deferred<void>();
    mockSessionActions.sendPrompt.mockImplementationOnce(() => {
      testState.blocks = [
        {
          id: 'clear-u1',
          kind: 'user',
          text: 'recover after this action arrives',
          clientReceivedAt: 1,
          createdAt: 1,
          updatedAt: 1,
        },
      ];
      return firstSend.promise;
    });
    renderApp();
    await flush();
    act(() => {
      testState.latestChatEditorProps?.onSubmit(
        'recover after this action arrives',
      );
    });
    testState.messages = [
      {
        id: 'clear-u1',
        role: 'user',
        content: 'recover after this action arrives',
      },
    ];
    await act(async () => {
      firstSend.reject(new Error('simulated transport failure'));
      await Promise.resolve();
    });
    expect(
      document.querySelector('[data-testid="failed-prompt-retry"]'),
    ).not.toBeNull();
    expect(mockStore.subscribe).toHaveBeenCalled();

    testState.messages = [
      ...(testState.messages as Array<Record<string, unknown>>),
      { id: 'clear-a1', role: 'assistant', content: 'Recovered' },
    ];
    act(() => {
      notifyTranscriptUpdate([
        ...(testState.blocks as Array<Record<string, unknown>>),
        {
          id: 'clear-a1',
          kind: 'assistant',
          text: 'Recovered',
          streaming: false,
          clientReceivedAt: 2,
          createdAt: 2,
          updatedAt: 2,
        },
      ]);
    });
    expect(
      document.querySelector('[data-testid="failed-prompt-retry"]'),
    ).toBeNull();
  });

  it('marks and retries a failed prompt while an active Goal is known', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockConnection.goalState = activeGoalSnapshot('keep working');
    const firstSend = deferred<void>();
    mockSessionActions.sendPrompt.mockImplementationOnce(() => {
      testState.blocks = [{ id: 'u1', kind: 'user' }];
      return firstSend.promise;
    });
    const inputAnnotations = [
      {
        type: 'reference',
        start: 0,
        end: 5,
        text: 'hello',
        reference: { id: 'file:hello', kind: 'file', value: 'hello' },
      },
    ] as DaemonInputAnnotation[];
    const images = [{ data: 'aGVsbG8=', media_type: 'image/png' }];
    const { rerender } = renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit(
        'hello',
        images,
        undefined,
        editorCommit,
        {
          inputAnnotations,
        },
      );
    });
    testState.messages = [{ id: 'u1', role: 'user', content: 'hello' }];
    await act(async () => {
      firstSend.reject(new DaemonHttpError(413, {}, 'Prompt too large'));
      await Promise.resolve();
    });

    expect(
      document.querySelector('[data-testid="failed-prompt-retry"]')
        ?.textContent,
    ).toBe('u1');

    const staleRetry = testState.latestMessageListProps?.onRetryFailedPrompt;
    act(() => {
      testState.sessionHasActivePrompt = true;
      rerender();
    });
    expect(
      document.querySelector('[data-testid="failed-prompt-retry"]'),
    ).toBeNull();
    act(() => staleRetry?.());
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
    act(() => {
      testState.sessionHasActivePrompt = false;
      rerender();
    });

    await act(async () => {
      document
        .querySelector<HTMLButtonElement>('[data-testid="failed-prompt-retry"]')
        ?.click();
      await Promise.resolve();
    });

    expect(
      document.querySelector('[data-testid="failed-prompt-retry"]'),
    ).toBeNull();
    expect(mockSessionActions.sendPrompt).toHaveBeenLastCalledWith(
      'hello',
      expect.objectContaining({
        images,
        inputAnnotations,
        optimisticUserMessage: false,
      }),
    );
  });

  it.each([false, true])(
    'preserves an unadmitted slash prompt after failure (new input: %s)',
    async (hasNewInput) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const firstSend = deferred<void>();
      mockSessionActions.sendPrompt.mockImplementationOnce(
        () => firstSend.promise,
      );
      const images = [{ data: 'AQID', mimeType: 'image/png' }];
      const files = [
        {
          name: 'review.txt',
          media_type: 'text/plain',
          text: 'review context',
        },
      ];
      const onToast = vi.fn();
      testState.prompt = '/review this image';
      renderApp({ onToast });
      await flush();
      act(() => {
        const accepted = testState.latestChatEditorProps?.onSubmit(
          '/review this image',
          images,
          files,
        );
        expect(accepted).toBe(true);
        testState.prompt = '';
      });
      await flush();
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();
      if (hasNewInput) testState.prompt = 'a newer message';
      await act(async () => {
        firstSend.reject(new Error('Loading commands timed out after 5000ms'));
        await Promise.resolve();
      });
      expect(onToast).toHaveBeenCalledWith(
        'error',
        expect.stringContaining('Loading commands timed out'),
      );
      expect(testState.prompt).toBe(
        hasNewInput ? 'a newer message' : '/review this image',
      );
      if (hasNewInput) {
        expect(editorRestoreImages).not.toHaveBeenCalled();
        expect(editorRestoreFiles).not.toHaveBeenCalled();
      } else {
        expect(editorRestoreImages).toHaveBeenCalledWith(images);
        expect(editorRestoreFiles).toHaveBeenCalledWith(files);
      }
    },
  );

  it('retries a rejected failed prompt with its file attachment intact', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const firstSend = deferred<void>();
    mockSessionActions.sendPrompt.mockImplementationOnce(() => {
      testState.blocks = [{ id: 'u1', kind: 'user' }];
      return firstSend.promise;
    });
    const files = [
      { name: 'app.log', media_type: 'text/plain', text: 'SECRET=1' },
    ];
    renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit(
        'hello',
        undefined,
        files,
        editorCommit,
      );
    });
    testState.messages = [{ id: 'u1', role: 'user', content: 'hello' }];
    await act(async () => {
      firstSend.reject(new DaemonHttpError(413, {}, 'Prompt too large'));
      await Promise.resolve();
    });

    expect(
      document.querySelector('[data-testid="failed-prompt-retry"]')
        ?.textContent,
    ).toBe('u1');

    await act(async () => {
      document
        .querySelector<HTMLButtonElement>('[data-testid="failed-prompt-retry"]')
        ?.click();
      await Promise.resolve();
    });

    expect(mockSessionActions.sendPrompt).toHaveBeenLastCalledWith(
      'hello',
      expect.objectContaining({
        files: [
          expect.objectContaining({
            name: 'app.log',
            media_type: 'text/plain',
            text: 'SECRET=1',
          }),
        ],
        optimisticUserMessage: false,
      }),
    );
  });

  it('does not resend a failed-prompt retry with daemon retry semantics', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const prepareSubmit = vi.fn().mockResolvedValue({
      prompt: 'prepared hello',
      inputAnnotations: [],
    });
    const firstSend = deferred<void>();
    mockSessionActions.sendPrompt.mockImplementationOnce(() => {
      testState.blocks = [{ id: 'u1', kind: 'user' }];
      return firstSend.promise;
    });
    renderApp({ prepareSubmit });
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('hello');
    });
    testState.messages = [
      { id: 'u1', role: 'user', content: 'prepared hello' },
    ];
    await act(async () => {
      firstSend.reject(new DaemonHttpError(413, {}, 'Prompt too large'));
      await Promise.resolve();
    });

    expect(prepareSubmit).toHaveBeenCalledOnce();
    expect(
      document.querySelector('[data-testid="failed-prompt-retry"]'),
    ).not.toBeNull();

    await act(async () => {
      document
        .querySelector<HTMLButtonElement>('[data-testid="failed-prompt-retry"]')
        ?.click();
      await Promise.resolve();
    });

    // The failed prompt was never admitted, so no user-message record exists
    // for it; daemon retry semantics skip that record and would drop the
    // turn's user message from the transcript. The retry must reuse the
    // prepared payload without forwarding `retry` to the daemon.
    expect(prepareSubmit).toHaveBeenCalledOnce();
    expect(mockSessionActions.sendPrompt).toHaveBeenLastCalledWith(
      'prepared hello',
      expect.objectContaining({
        optimisticUserMessage: false,
        retry: undefined,
      }),
    );
  });

  it('keeps a failed-prompt retry visible through background notifications', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const firstSend = deferred<void>();
    mockSessionActions.sendPrompt.mockImplementationOnce(() => {
      testState.blocks = [{ id: 'u1', kind: 'user', text: 'hello' }];
      return firstSend.promise;
    });
    const { container, rerender } = renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('hello');
    });
    testState.messages = [{ id: 'u1', role: 'user', content: 'hello' }];
    await act(async () => {
      firstSend.reject(new DaemonHttpError(413, {}, 'Prompt too large'));
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="failed-prompt-retry"]'),
    ).not.toBeNull();

    act(() => {
      testState.blocks = [
        { id: 'u1', kind: 'user', text: 'hello' },
        {
          id: 'background-1',
          kind: 'assistant',
          text: 'Background task completed',
          meta: { source: 'background_notification' },
        },
      ];
      testState.messages = [
        { id: 'u1', role: 'user', content: 'hello' },
        {
          id: 'background-1',
          role: 'system',
          content: 'Background task completed',
          source: 'background_notification',
        },
      ];
      rerender();
    });
    await flush();

    expect(
      container.querySelector('[data-testid="failed-prompt-retry"]')
        ?.textContent,
    ).toBe('u1');
  });

  it('keeps a failed-prompt retry when its optimistic block is cloned', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const firstSend = deferred<void>();
    const optimisticUser = { id: 'u1', kind: 'user', text: 'hello' } as const;
    mockSessionActions.sendPrompt.mockImplementationOnce(() => {
      testState.blocks = [optimisticUser];
      return firstSend.promise;
    });
    const { container, rerender } = renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('hello');
    });
    act(() => {
      testState.blocks = [{ ...optimisticUser, text: 'hello echoed' }];
      testState.messages = [
        { id: 'u1', role: 'user', content: 'hello echoed' },
      ];
      rerender();
    });
    await act(async () => {
      firstSend.reject(new DaemonHttpError(413, {}, 'Prompt too large'));
      await Promise.resolve();
    });
    await flush();

    expect(
      container.querySelector('[data-testid="failed-prompt-retry"]')
        ?.textContent,
    ).toBe('u1');
  });

  it('keeps a failed-prompt retry when its workspace becomes available', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockConnection.sessionId = 'session-late';
    mockConnection.workspaceCwd = undefined;
    const firstSend = deferred<void>();
    mockSessionActions.sendPrompt.mockImplementationOnce(() => {
      testState.blocks = [{ id: 'u1', kind: 'user' }];
      return firstSend.promise;
    });
    const { container, rerender } = renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('hello');
    });
    testState.messages = [{ id: 'u1', role: 'user', content: 'hello' }];
    await act(async () => {
      firstSend.reject(new DaemonHttpError(413, {}, 'Prompt too large'));
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="failed-prompt-retry"]'),
    ).not.toBeNull();

    act(() => {
      mockConnection.workspaceCwd = '/tmp/project';
      rerender();
    });
    await flush();

    expect(
      container.querySelector('[data-testid="failed-prompt-retry"]')
        ?.textContent,
    ).toBe('u1');
  });

  it('restores a pending failed-prompt retry after workspace enrichment', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const retryApproval = deferred<void>();
    let admissionCount = 0;
    const onSubmitBefore = vi.fn(() => {
      admissionCount += 1;
      return admissionCount === 2 ? retryApproval.promise : Promise.resolve();
    });
    mockConnection.sessionId = 'session-late';
    mockConnection.workspaceCwd = undefined;
    const firstSend = deferred<void>();
    mockSessionActions.sendPrompt.mockImplementationOnce(() => {
      testState.blocks = [{ id: 'u1', kind: 'user' }];
      return firstSend.promise;
    });
    const { container, rerender } = renderApp({ onSubmitBefore });
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('hello');
    });
    testState.messages = [{ id: 'u1', role: 'user', content: 'hello' }];
    await act(async () => {
      firstSend.reject(new DaemonHttpError(413, {}, 'Prompt too large'));
      await Promise.resolve();
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="failed-prompt-retry"]')
        ?.click();
      mockConnection.workspaceCwd = '/tmp/project';
      rerender({ onSubmitBefore });
    });
    await act(async () => {
      retryApproval.resolve();
      await retryApproval.promise;
    });
    await flush();

    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector('[data-testid="failed-prompt-retry"]')
        ?.textContent,
    ).toBe('u1');
  });

  it('restores a rejected failed-prompt retry after workspace enrichment', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockConnection.sessionId = 'session-late';
    mockConnection.workspaceCwd = undefined;
    const firstSend = deferred<void>();
    const retrySend = deferred<void>();
    mockSessionActions.sendPrompt
      .mockImplementationOnce(() => {
        testState.blocks = [{ id: 'u1', kind: 'user' }];
        return firstSend.promise;
      })
      .mockImplementationOnce(() => retrySend.promise);
    const { container, rerender } = renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('hello');
    });
    testState.messages = [{ id: 'u1', role: 'user', content: 'hello' }];
    await act(async () => {
      firstSend.reject(new DaemonHttpError(413, {}, 'Prompt too large'));
      await Promise.resolve();
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="failed-prompt-retry"]')
        ?.click();
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
    });
    act(() => {
      mockConnection.workspaceCwd = '/tmp/project';
      rerender();
    });
    await act(async () => {
      retrySend.reject(new DaemonHttpError(413, {}, 'Prompt too large'));
      await Promise.resolve();
    });
    await flush();

    expect(
      container.querySelector('[data-testid="failed-prompt-retry"]')
        ?.textContent,
    ).toBe('u1');
  });

  it('rehydrates a rejected failed-prompt retry after attachment reset', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const firstSend = deferred<void>();
    const retrySend = deferred<void>();
    const originalAnchor = {
      id: 'user-1',
      kind: 'user',
      text: 'original anchor',
      sourceRecordIds: ['record-anchor'],
    };
    testState.blocks = [originalAnchor];
    testState.messages = [
      { id: 'user-1', role: 'user', content: 'original anchor' },
    ];
    mockStore.appendLocalUserMessage.mockImplementationOnce(() => {
      testState.blocks = [
        ...testState.blocks,
        { id: 'user-3', kind: 'user', text: 'hello' },
      ];
      testState.messages = [
        ...testState.messages,
        { id: 'user-3', role: 'user', content: 'hello' },
      ];
    });
    mockSessionActions.sendPrompt
      .mockImplementationOnce(() => {
        testState.blocks = [
          originalAnchor,
          { id: 'user-2', kind: 'user', text: 'hello' },
        ];
        return firstSend.promise;
      })
      .mockImplementationOnce(() => retrySend.promise);
    const { container, rerender } = renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('hello');
    });
    testState.messages = [
      { id: 'user-1', role: 'user', content: 'original anchor' },
      { id: 'user-2', role: 'user', content: 'hello' },
    ];
    await act(async () => {
      firstSend.reject(new DaemonHttpError(413, {}, 'Prompt too large'));
      await Promise.resolve();
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="failed-prompt-retry"]')
        ?.click();
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
    });

    act(() => {
      testState.ownerVersion += 1;
      testState.blocks = [
        {
          id: 'user-9',
          kind: 'user',
          text: 'original anchor',
          sourceRecordIds: ['record-anchor'],
        },
      ];
      testState.messages = [
        { id: 'user-9', role: 'user', content: 'original anchor' },
      ];
      rerender();
    });
    await act(async () => {
      retrySend.reject(new DaemonHttpError(413, {}, 'Prompt too large'));
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(mockStore.appendLocalUserMessage).toHaveBeenCalledWith(
        'hello',
        undefined,
        undefined,
        undefined,
      );
    });
    act(() => {
      testState.blocks = [...testState.blocks];
      testState.messages = [...testState.messages];
      rerender();
    });
    await flush();

    expect(
      container.querySelector('[data-testid="failed-prompt-retry"]')
        ?.textContent,
    ).toBe('user-3');
  });

  it('drops a known-workspace failed retry when a replacement reuses its local user id', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const firstSend = deferred<void>();
    mockSessionActions.sendPrompt.mockImplementationOnce(() => {
      testState.blocks = [{ id: 'user-1', kind: 'user', text: 'hello' }];
      return firstSend.promise;
    });
    const { container, rerender } = renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('hello');
    });
    testState.messages = [{ id: 'user-1', role: 'user', content: 'hello' }];
    await act(async () => {
      firstSend.reject(new DaemonHttpError(413, {}, 'Prompt too large'));
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="failed-prompt-retry"]'),
    ).not.toBeNull();
    const retry = testState.latestMessageListProps?.onRetryFailedPrompt;

    act(() => {
      testState.ownerVersion += 1;
      testState.blocks = [
        { id: 'user-1', kind: 'user', text: 'replacement prompt' },
      ];
      testState.messages = [
        { id: 'user-1', role: 'user', content: 'replacement prompt' },
      ];
      retry?.();
      rerender();
    });
    await flush();

    expect(
      container.querySelector('[data-testid="failed-prompt-retry"]'),
    ).toBeNull();
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
  });

  it('drops an uncertain failed retry response after a known-workspace transcript replacement', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const firstSend = deferred<void>();
    const retrySend = deferred<void>();
    mockSessionActions.sendPrompt
      .mockImplementationOnce(() => {
        testState.blocks = [{ id: 'user-1', kind: 'user', text: 'first' }];
        return firstSend.promise;
      })
      .mockReturnValueOnce(retrySend.promise);
    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = 'first';
    await clickSubmit(container);
    testState.messages = [{ id: 'user-1', role: 'user', content: 'first' }];
    await act(async () => {
      firstSend.reject(new DaemonHttpError(413, {}, 'Prompt too large'));
      await Promise.resolve();
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="failed-prompt-retry"]')
        ?.click();
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
    });
    const retryOptions = mockSessionActions.sendPrompt.mock.calls[1]?.[1];

    act(() => {
      retryOptions?.onAdmissionStarted?.();
      testState.ownerVersion += 1;
      testState.blocks = [{ id: 'user-1', kind: 'user', text: 'replacement' }];
      testState.messages = [
        { id: 'user-1', role: 'user', content: 'replacement' },
      ];
      rerender();
    });
    await act(async () => {
      retrySend.reject(new Error('response lost'));
      await Promise.resolve();
    });

    expect(
      container.querySelector('[data-testid="failed-prompt-retry"]'),
    ).toBeNull();
    expect(warn).not.toHaveBeenCalledWith(
      '[WebShell] prompt retry admission outcome is unknown',
      expect.anything(),
    );
  });

  it('drops a visible workspace-unknown failed retry after its attachment is replaced', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockConnection.sessionId = 'session-late';
    mockConnection.workspaceCwd = undefined;
    const firstSend = deferred<void>();
    mockSessionActions.sendPrompt.mockImplementationOnce(() => {
      testState.blocks = [{ id: 'user-1', kind: 'user' }];
      return firstSend.promise;
    });
    const { container, rerender } = renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('hello');
    });
    testState.messages = [{ id: 'user-1', role: 'user', content: 'hello' }];
    await act(async () => {
      firstSend.reject(new DaemonHttpError(413, {}, 'Prompt too large'));
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="failed-prompt-retry"]'),
    ).not.toBeNull();
    const retry = testState.latestMessageListProps?.onRetryFailedPrompt;

    act(() => {
      testState.ownerVersion += 1;
      rerender();
    });
    expect(
      container.querySelector('[data-testid="failed-prompt-retry"]'),
    ).toBeNull();
    act(() => retry?.());
    await flush();

    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
  });

  it('does not let an in-flight workspace-unknown failed retry suppress a replacement attachment', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockConnection.sessionId = 'session-late';
    mockConnection.workspaceCwd = undefined;
    const firstSend = deferred<void>();
    const retrySend = deferred<void>();
    let retryAdmitted: (() => void) | undefined;
    mockSessionActions.sendPrompt
      .mockImplementationOnce(() => {
        testState.blocks = [{ id: 'user-1', kind: 'user' }];
        return firstSend.promise;
      })
      .mockImplementationOnce(
        (
          _text: string,
          options?: {
            onAdmitted?: () => void;
          },
        ) => {
          retryAdmitted = options?.onAdmitted;
          return retrySend.promise;
        },
      );
    const { container, rerender } = renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('hello');
    });
    testState.messages = [{ id: 'user-1', role: 'user', content: 'hello' }];
    await act(async () => {
      firstSend.reject(new DaemonHttpError(413, {}, 'Prompt too large'));
      await Promise.resolve();
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="failed-prompt-retry"]')
        ?.click();
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
    });

    act(() => {
      testState.ownerVersion += 1;
      testState.streamingState = 'responding';
      rerender();
    });
    act(() => retryAdmitted?.());
    await act(async () => {
      retrySend.resolve();
      await retrySend.promise;
    });
    act(() => rerender());

    expect(testState.latestMessageListProps?.isResponding).toBe(true);
  });

  it('does not revive an old workspace-unknown failure when a replacement reuses its local id', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockConnection.sessionId = 'session-late';
    mockConnection.workspaceCwd = undefined;
    const firstSend = deferred<void>();
    const replacementSend = deferred<void>();
    mockSessionActions.sendPrompt
      .mockImplementationOnce(() => {
        testState.blocks = [{ id: 'user-1', kind: 'user' }];
        return firstSend.promise;
      })
      .mockImplementationOnce(() => {
        testState.blocks = [{ id: 'user-1', kind: 'user' }];
        return replacementSend.promise;
      });
    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = 'old';
    await clickSubmit(container);
    testState.messages = [{ id: 'user-1', role: 'user', content: 'old' }];
    await act(async () => {
      firstSend.reject(new DaemonHttpError(413, {}, 'Prompt too large'));
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="failed-prompt-retry"]'),
    ).not.toBeNull();

    act(() => {
      testState.ownerVersion += 1;
      testState.blocks = [];
      testState.messages = [];
      rerender();
    });
    expect(
      container.querySelector('[data-testid="failed-prompt-retry"]'),
    ).toBeNull();

    testState.prompt = 'new';
    await clickSubmit(container);
    act(() => {
      testState.messages = [{ id: 'user-1', role: 'user', content: 'new' }];
      rerender();
    });

    expect(
      container.querySelector('[data-testid="failed-prompt-retry"]'),
    ).toBeNull();
    await act(async () => {
      replacementSend.resolve();
      await replacementSend.promise;
    });
  });

  it('drops a workspace-unknown failed-prompt retry when its owner changes', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const retryApproval = deferred<void>();
    let admissionCount = 0;
    const onSubmitBefore = vi.fn(() => {
      admissionCount += 1;
      return admissionCount === 2 ? retryApproval.promise : Promise.resolve();
    });
    mockConnection.sessionId = 'session-late';
    mockConnection.workspaceCwd = undefined;
    const firstSend = deferred<void>();
    mockSessionActions.sendPrompt.mockImplementationOnce(() => {
      testState.blocks = [{ id: 'user-1', kind: 'user' }];
      return firstSend.promise;
    });
    const { container, rerender } = renderApp({ onSubmitBefore });
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('hello');
    });
    testState.messages = [{ id: 'user-1', role: 'user', content: 'hello' }];
    await act(async () => {
      firstSend.reject(new DaemonHttpError(413, {}, 'Prompt too large'));
      await Promise.resolve();
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="failed-prompt-retry"]')
        ?.click();
      mockConnection.loadingTranscript = true;
      rerender({ onSubmitBefore });
    });
    act(() => {
      mockConnection.workspaceCwd = '/tmp/project-2';
      testState.blocks = [{ id: 'user-1', kind: 'user' }];
      testState.messages = [
        { id: 'user-1', role: 'user', content: 'other owner' },
      ];
      testState.ownerVersion += 1;
      mockConnection.loadingTranscript = false;
      rerender({ onSubmitBefore });
    });
    await act(async () => {
      retryApproval.resolve();
      await retryApproval.promise;
    });

    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector('[data-testid="failed-prompt-retry"]'),
    ).toBeNull();
    act(() => {
      mockConnection.workspaceCwd = '/tmp/project';
      testState.blocks = [{ id: 'user-1', kind: 'user' }];
      testState.messages = [{ id: 'user-1', role: 'user', content: 'hello' }];
      testState.ownerVersion += 1;
      rerender({ onSubmitBefore });
    });
    await flush();

    expect(
      container.querySelector('[data-testid="failed-prompt-retry"]'),
    ).toBeNull();
  });

  it('tracks the first failed message with the lazily allocated session id', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockConnection.sessionId = undefined;
    mockSessionActions.createSession.mockResolvedValueOnce({
      sessionId: 'session-created',
    });
    mockSessionActions.attachSession.mockImplementationOnce(async () => {
      testState.ownerVersion += 1;
    });
    const firstSend = deferred<void>();
    mockSessionActions.sendPrompt.mockImplementationOnce(() => {
      testState.blocks = [{ id: 'u1', kind: 'user' }];
      return firstSend.promise;
    });
    const { rerender } = renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('first message');
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();
    });
    expect(mockConnection.sessionId).toBeUndefined();

    act(() => {
      mockConnection.sessionId = 'session-created';
      testState.messages = [
        { id: 'u1', role: 'user', content: 'first message' },
      ];
      rerender();
    });
    await act(async () => {
      firstSend.reject(new DaemonHttpError(413, {}, 'Prompt too large'));
      await Promise.resolve();
    });

    expect(
      document.querySelector('[data-testid="failed-prompt-retry"]')
        ?.textContent,
    ).toBe('u1');
  });

  it('restores a failed-prompt retry after an empty transcript returns', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let approveRetry: (() => void) | undefined;
    let admissionCount = 0;
    const onSubmitBefore = vi.fn(() => {
      admissionCount += 1;
      if (admissionCount === 1) return Promise.resolve();
      return new Promise<void>((resolve) => {
        approveRetry = resolve;
      });
    });
    const firstSend = deferred<void>();
    mockStore.appendLocalUserMessage.mockImplementationOnce(() => {
      testState.blocks = [{ id: 'user-1', kind: 'user', text: 'hello' }];
      testState.messages = [{ id: 'user-1', role: 'user', content: 'hello' }];
    });
    mockSessionActions.sendPrompt.mockImplementationOnce(() => {
      testState.blocks = [{ id: 'user-1', kind: 'user', text: 'hello' }];
      return firstSend.promise;
    });
    const { container, rerender } = renderApp({ onSubmitBefore });
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('hello');
    });
    testState.messages = [{ id: 'user-1', role: 'user', content: 'hello' }];
    await act(async () => {
      firstSend.reject(new DaemonHttpError(413, {}, 'Prompt too large'));
      await Promise.resolve();
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="failed-prompt-retry"]')
        ?.click();
      mockConnection.loadingTranscript = true;
      rerender({ onSubmitBefore });
    });
    act(() => {
      mockConnection.workspaceCwd = '/tmp/project-2';
      testState.blocks = [];
      testState.messages = [];
      testState.ownerVersion += 1;
      mockConnection.loadingTranscript = false;
      rerender({ onSubmitBefore });
    });
    await act(async () => {
      approveRetry?.();
      await Promise.resolve();
    });

    act(() => {
      mockConnection.workspaceCwd = '/tmp/project';
      testState.blocks = [];
      testState.messages = [];
      testState.ownerVersion += 1;
      rerender({ onSubmitBefore });
    });
    act(() => {
      rerender({ onSubmitBefore });
    });
    await flush();

    expect(mockStore.appendLocalUserMessage).toHaveBeenCalledWith(
      'hello',
      undefined,
      undefined,
      undefined,
    );
    expect(
      container.querySelector('[data-testid="failed-prompt-retry"]')
        ?.textContent,
    ).toBe('user-1');
  });

  it('restores a failed-prompt retry after switching away during admission', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let approveRetry: (() => void) | undefined;
    let admissionCount = 0;
    const onSubmitBefore = vi.fn(() => {
      admissionCount += 1;
      if (admissionCount === 1) return Promise.resolve();
      return new Promise<void>((resolve) => {
        approveRetry = resolve;
      });
    });
    const firstSend = deferred<void>();
    const originalAnchor = {
      id: 'user-2',
      kind: 'user',
      text: 'original anchor',
      sourceRecordIds: ['record-anchor'],
    };
    testState.blocks = [originalAnchor];
    testState.messages = [
      { id: 'user-2', role: 'user', content: 'original anchor' },
    ];
    mockStore.appendLocalUserMessage.mockImplementationOnce(() => {
      testState.blocks = [
        ...testState.blocks,
        { id: 'user-10', kind: 'user', text: 'hello' },
      ];
      testState.messages = [
        ...testState.messages,
        { id: 'user-10', role: 'user', content: 'hello' },
      ];
    });
    mockSessionActions.sendPrompt.mockImplementationOnce(() => {
      testState.blocks = [
        originalAnchor,
        { id: 'user-3', kind: 'user', text: 'hello' },
      ];
      return firstSend.promise;
    });
    const { container, rerender } = renderApp({ onSubmitBefore });
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('hello');
    });
    testState.messages = [
      { id: 'user-2', role: 'user', content: 'original anchor' },
      { id: 'user-3', role: 'user', content: 'hello' },
    ];
    await act(async () => {
      firstSend.reject(new DaemonHttpError(413, {}, 'Prompt too large'));
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="failed-prompt-retry"]'),
    ).not.toBeNull();

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="failed-prompt-retry"]')
        ?.click();
    });
    expect(onSubmitBefore).toHaveBeenCalledTimes(2);
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="load-session"]')
        ?.click();
      await Promise.resolve();
    });
    act(() => {
      mockConnection.loadingTranscript = true;
      rerender({ onSubmitBefore });
    });
    act(() => {
      mockConnection.sessionId = 'session-1';
      mockConnection.workspaceCwd = '/tmp/project-2';
      testState.blocks = [];
      testState.messages = [];
      testState.ownerVersion += 1;
      mockConnection.loadingTranscript = false;
      rerender({ onSubmitBefore });
    });
    await act(async () => {
      approveRetry?.();
      await Promise.resolve();
    });

    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector('[data-testid="failed-prompt-retry"]'),
    ).toBeNull();

    act(() => {
      mockConnection.sessionId = 'session-1';
      mockConnection.workspaceCwd = '/tmp/project';
      testState.blocks = [
        {
          id: 'user-1',
          kind: 'user',
          text: 'original anchor',
          sourceRecordIds: ['record-anchor'],
        },
      ];
      testState.messages = [
        { id: 'user-1', role: 'user', content: 'original anchor' },
      ];
      testState.ownerVersion += 1;
      rerender({ onSubmitBefore });
    });
    expect(mockStore.appendLocalUserMessage).toHaveBeenCalledWith(
      'hello',
      undefined,
      undefined,
      undefined,
    );
    act(() => {
      rerender({ onSubmitBefore });
    });
    await flush();

    expect(
      container.querySelector('[data-testid="failed-prompt-retry"]')
        ?.textContent,
    ).toBe('user-10');
    const allowRetry = vi.fn().mockResolvedValue(undefined);
    rerender({ onSubmitBefore: allowRetry });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="failed-prompt-retry"]')
        ?.click();
      await Promise.resolve();
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
    expect(mockSessionActions.sendPrompt).toHaveBeenLastCalledWith(
      'hello',
      expect.objectContaining({ optimisticUserMessage: false }),
    );
  });

  it('restores a failed-prompt retry onto the replayed stable user record', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let approveRetry: (() => void) | undefined;
    let admissionCount = 0;
    const onSubmitBefore = vi.fn(() => {
      admissionCount += 1;
      if (admissionCount === 1) return Promise.resolve();
      return new Promise<void>((resolve) => {
        approveRetry = resolve;
      });
    });
    const firstSend = deferred<void>();
    const failedUser = {
      id: 'user-2',
      kind: 'user',
      text: 'hello',
      sourceRecordIds: ['record-failed'],
    } as const;
    mockSessionActions.sendPrompt.mockImplementationOnce(() => {
      testState.blocks = [failedUser];
      return firstSend.promise;
    });
    const { container, rerender } = renderApp({ onSubmitBefore });
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('hello');
    });
    testState.messages = [{ id: 'user-2', role: 'user', content: 'hello' }];
    await act(async () => {
      firstSend.reject(new DaemonHttpError(413, {}, 'Prompt too large'));
      await Promise.resolve();
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="failed-prompt-retry"]')
        ?.click();
      mockConnection.loadingTranscript = true;
      rerender({ onSubmitBefore });
    });
    act(() => {
      mockConnection.workspaceCwd = '/tmp/project-2';
      testState.blocks = [];
      testState.messages = [];
      testState.ownerVersion += 1;
      mockConnection.loadingTranscript = false;
      rerender({ onSubmitBefore });
    });
    await act(async () => {
      approveRetry?.();
      await Promise.resolve();
    });
    act(() => {
      mockConnection.workspaceCwd = '/tmp/project';
      testState.blocks = [
        {
          id: 'user-9',
          kind: 'user',
          text: 'rewritten display text',
          sourceRecordIds: ['record-failed'],
        },
      ];
      testState.messages = [
        { id: 'user-9', role: 'user', content: 'rewritten display text' },
      ];
      testState.ownerVersion += 1;
      rerender({ onSubmitBefore });
    });
    await flush();

    expect(
      container.querySelector('[data-testid="failed-prompt-retry"]')
        ?.textContent,
    ).toBe('user-9');
  });

  it('drops a cancelled failed-prompt retry when its transcript anchor changes', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let approveRetry: (() => void) | undefined;
    let admissionCount = 0;
    const onSubmitBefore = vi.fn(() => {
      admissionCount += 1;
      if (admissionCount === 1) return Promise.resolve();
      return new Promise<void>((resolve) => {
        approveRetry = resolve;
      });
    });
    const firstSend = deferred<void>();
    const originalAnchor = {
      id: 'user-1',
      kind: 'user',
      text: 'original anchor',
    };
    testState.blocks = [originalAnchor];
    testState.messages = [
      { id: 'user-1', role: 'user', content: 'original anchor' },
    ];
    mockSessionActions.sendPrompt.mockImplementationOnce(() => {
      testState.blocks = [
        originalAnchor,
        { id: 'user-2', kind: 'user', text: 'hello' },
      ];
      return firstSend.promise;
    });
    const { container, rerender } = renderApp({ onSubmitBefore });
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('hello');
    });
    testState.messages = [
      { id: 'user-1', role: 'user', content: 'original anchor' },
      { id: 'user-2', role: 'user', content: 'hello' },
    ];
    await act(async () => {
      firstSend.reject(new DaemonHttpError(413, {}, 'Prompt too large'));
      await Promise.resolve();
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="failed-prompt-retry"]')
        ?.click();
      mockConnection.loadingTranscript = true;
      rerender({ onSubmitBefore });
    });
    act(() => {
      mockConnection.workspaceCwd = '/tmp/project-2';
      testState.blocks = [];
      testState.messages = [];
      testState.ownerVersion += 1;
      mockConnection.loadingTranscript = false;
      rerender({ onSubmitBefore });
    });
    await act(async () => {
      approveRetry?.();
      await Promise.resolve();
    });

    act(() => {
      mockConnection.workspaceCwd = '/tmp/project';
      testState.blocks = [
        { id: 'user-1', kind: 'user', text: 'replacement anchor' },
        { id: 'user-2', kind: 'user', text: 'unrelated message' },
      ];
      testState.messages = [
        { id: 'user-1', role: 'user', content: 'replacement anchor' },
        { id: 'user-2', role: 'user', content: 'unrelated message' },
      ];
      testState.ownerVersion += 1;
      rerender({ onSubmitBefore });
    });
    await flush();

    expect(mockStore.appendLocalUserMessage).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-testid="failed-prompt-retry"]'),
    ).toBeNull();
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();
  });

  it('restores the retry action when resending fails again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const firstSend = deferred<void>();
    const retrySend = deferred<void>();
    const secondRetrySend = deferred<void>();
    mockSessionActions.sendPrompt
      .mockImplementationOnce(() => {
        testState.blocks = [{ id: 'u1', kind: 'user' }];
        return firstSend.promise;
      })
      .mockImplementationOnce(() => retrySend.promise)
      .mockImplementationOnce(() => secondRetrySend.promise);
    const { container, rerender } = renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('hello');
    });
    testState.messages = [{ id: 'u1', role: 'user', content: 'hello' }];
    await act(async () => {
      firstSend.reject(new DaemonHttpError(413, {}, 'Prompt too large'));
      await Promise.resolve();
    });
    act(() =>
      document
        .querySelector<HTMLButtonElement>('[data-testid="failed-prompt-retry"]')
        ?.click(),
    );
    await act(async () => {
      retrySend.reject(new DaemonHttpError(413, {}, 'Prompt too large'));
      await Promise.resolve();
    });

    expect(
      document.querySelector('[data-testid="failed-prompt-retry"]')
        ?.textContent,
    ).toBe('u1');

    await act(async () => {
      await Promise.resolve();
    });
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="failed-prompt-retry"]')
        ?.click(),
    );
    testState.streamingState = 'responding';
    rerender();

    expect(
      container.querySelector('[data-testid="streaming-status"]'),
    ).toBeNull();
    expect(testState.latestMessageListProps?.isResponding).toBe(false);
    expect(
      testState.latestMessageListProps?.activeTurnStartedAt,
    ).toBeUndefined();

    await act(async () => {
      secondRetrySend.resolve();
      testState.streamingState = 'idle';
      rerender();
      await Promise.resolve();
    });
  });

  it('settles a prompt retry after a same-id attachment replacement', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const firstSend = deferred<void>();
    const retrySend = deferred<void>();
    let retryAdmitted: (() => void) | undefined;
    const originalUser = {
      id: 'u1',
      kind: 'user',
      text: 'hello',
      sourceRecordIds: ['record-1'],
    } as const;
    const replayedUser = {
      id: 'u2',
      kind: 'user',
      text: 'hello',
      sourceRecordIds: ['record-1'],
    } as const;
    mockSessionActions.sendPrompt
      .mockImplementationOnce(() => {
        testState.blocks = [originalUser];
        return firstSend.promise;
      })
      .mockImplementationOnce(
        (
          _text: string,
          options?: {
            onAdmitted?: () => void;
          },
        ) => {
          retryAdmitted = options?.onAdmitted;
          return retrySend.promise;
        },
      );
    const { container, rerender } = renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('hello');
    });
    testState.messages = [{ id: 'u1', role: 'user', content: 'hello' }];
    await act(async () => {
      firstSend.reject(new DaemonHttpError(413, {}, 'Prompt too large'));
      await Promise.resolve();
    });
    await flush();
    expect(
      container.querySelector('[data-testid="failed-prompt-retry"]'),
    ).not.toBeNull();
    act(() => {
      testState.ownerVersion += 1;
      testState.blocks = [replayedUser];
      testState.messages = [{ id: 'u2', role: 'user', content: 'hello' }];
      rerender();
    });
    await flush();
    expect(
      container.querySelector('[data-testid="failed-prompt-retry"]')
        ?.textContent,
    ).toBe('u2');
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="failed-prompt-retry"]')
        ?.click();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
    });
    expect(retryAdmitted).toBeTypeOf('function');

    act(() => {
      retryAdmitted?.();
    });
    await act(async () => {
      retrySend.resolve();
      await retrySend.promise;
      testState.streamingState = 'idle';
      rerender();
      await Promise.resolve();
    });
    act(() => {
      testState.streamingState = 'responding';
      rerender();
    });

    expect(testState.latestMessageListProps?.isResponding).toBe(true);
    expect(
      container.querySelector('[data-testid="streaming-status"]'),
    ).not.toBeNull();
  });

  it('anchors a local send before the authoritative user echo arrives', async () => {
    testState.messages = [
      {
        id: 'old-user',
        role: 'user',
        content: 'old question',
        timestamp: 1000,
      },
    ];
    testState.streamingState = 'waiting';
    Object.assign(mockConnection, {
      localPrompt: { sessionId: mockConnection.sessionId, startedAt: 9000 },
    });
    try {
      const { container } = renderApp();
      await flush();
      expect(
        container
          .querySelector('[data-testid="streaming-status"]')
          ?.getAttribute('data-started-at'),
      ).toBe('9000');
      expect(testState.latestMessageListProps?.activeTurnStartedAt).toBe(9000);
    } finally {
      Reflect.deleteProperty(mockConnection, 'localPrompt');
    }
  });

  it('shows processing only after retry admission and restarts its timer', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const firstSend = deferred<void>();
    const retrySend = deferred<void>();
    mockSessionActions.sendPrompt
      .mockImplementationOnce(() => {
        testState.blocks = [{ id: 'u1', kind: 'user' }];
        return firstSend.promise;
      })
      .mockImplementationOnce(() => retrySend.promise);
    const { container, rerender } = renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('hello');
    });
    testState.messages = [{ id: 'u1', role: 'user', content: 'hello' }];
    await act(async () => {
      firstSend.reject(new DaemonHttpError(413, {}, 'Prompt too large'));
      await Promise.resolve();
    });

    const retryStartedAt = Date.now();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="failed-prompt-retry"]')
        ?.click();
      await Promise.resolve();
    });
    testState.streamingState = 'responding';
    rerender();

    expect(
      container.querySelector('[data-testid="streaming-status"]'),
    ).toBeNull();
    expect(testState.latestMessageListProps?.isResponding).toBe(false);
    expect(
      testState.latestMessageListProps?.activeTurnStartedAt,
    ).toBeUndefined();

    const retryOptions = mockSessionActions.sendPrompt.mock.calls.at(
      -1,
    )?.[1] as { onAdmitted?: () => void } | undefined;
    act(() => retryOptions?.onAdmitted?.());

    const status = container.querySelector('[data-testid="streaming-status"]');
    expect(status).not.toBeNull();
    expect(
      Number(status?.getAttribute('data-started-at')),
    ).toBeGreaterThanOrEqual(retryStartedAt);
    expect(testState.latestMessageListProps?.isResponding).toBe(true);
    expect(
      testState.latestMessageListProps?.activeTurnStartedAt,
    ).toBeGreaterThanOrEqual(retryStartedAt);

    await act(async () => {
      retrySend.resolve();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="streaming-status"]'),
    ).toBeNull();
    expect(testState.latestMessageListProps?.isResponding).toBe(false);
    expect(
      testState.latestMessageListProps?.activeTurnStartedAt,
    ).toBeUndefined();

    testState.streamingState = 'idle';
    rerender();
  });

  it('hides the old retry action when a newer user message appears', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const firstSend = deferred<void>();
    const newerSend = deferred<void>();
    mockSessionActions.sendPrompt
      .mockImplementationOnce(() => {
        testState.blocks = [{ id: 'u1', kind: 'user' }];
        return firstSend.promise;
      })
      .mockImplementationOnce(() => newerSend.promise);
    const { rerender } = renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('first');
    });
    testState.messages = [{ id: 'u1', role: 'user', content: 'first' }];
    await act(async () => {
      firstSend.reject(new DaemonHttpError(413, {}, 'Prompt too large'));
      await Promise.resolve();
    });
    expect(
      document.querySelector('[data-testid="failed-prompt-retry"]'),
    ).not.toBeNull();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('second');
    });
    testState.blocks = [
      { id: 'u1', kind: 'user' },
      { id: 'u2', kind: 'user' },
    ];
    testState.messages = [
      { id: 'u1', role: 'user', content: 'first' },
      { id: 'u2', role: 'user', content: 'second' },
    ];
    rerender();
    await flush();

    expect(
      document.querySelector('[data-testid="failed-prompt-retry"]'),
    ).toBeNull();
    newerSend.resolve();
  });

  it('does not attach an old send failure to the newly selected session', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const firstSend = deferred<void>();
    mockSessionActions.sendPrompt.mockImplementationOnce(() => {
      testState.blocks = [{ id: 'u1', kind: 'user' }];
      return firstSend.promise;
    });
    const { rerender } = renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('from session one');
    });
    testState.messages = [
      { id: 'u1', role: 'user', content: 'from session one' },
    ];
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();
    });

    act(() => {
      mockConnection.sessionId = 'session-2';
      testState.blocks = [{ id: 'u2', kind: 'user' }];
      testState.messages = [
        { id: 'u2', role: 'user', content: 'from session two' },
      ];
      rerender();
    });
    await act(async () => {
      firstSend.reject(new Error('old session disconnected'));
      await Promise.resolve();
    });

    expect(
      document.querySelector('[data-testid="failed-prompt-retry"]'),
    ).toBeNull();
  });

  it('does not restore retry when a newer user message arrived before failure', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const firstSend = deferred<void>();
    mockSessionActions.sendPrompt.mockImplementationOnce(() => {
      testState.blocks = [{ id: 'u1', kind: 'user' }];
      return firstSend.promise;
    });
    const { rerender } = renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('first');
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();
    });

    act(() => {
      testState.blocks = [
        { id: 'u1', kind: 'user' },
        { id: 'u2', kind: 'user' },
      ];
      testState.messages = [
        { id: 'u1', role: 'user', content: 'first' },
        { id: 'u2', role: 'user', content: 'newer' },
      ];
      rerender();
    });
    await act(async () => {
      firstSend.reject(new Error('first send failed late'));
      await Promise.resolve();
    });

    expect(
      document.querySelector('[data-testid="failed-prompt-retry"]'),
    ).toBeNull();
  });

  it('leaves admitted turn failures to the existing turn-error UI', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockSessionActions.sendPrompt.mockImplementationOnce(
      (
        _text: string,
        options?: {
          onAdmitted?: () => void;
        },
      ) => {
        options?.onAdmitted?.();
        return Promise.reject(new Error('generation failed'));
      },
    );
    renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('hello');
    });
    testState.blocks = [{ id: 'u1', kind: 'user' }];
    testState.messages = [{ id: 'u1', role: 'user', content: 'hello' }];
    await flush();

    expect(
      document.querySelector('[data-testid="failed-prompt-retry"]'),
    ).toBeNull();
  });
});

describe('App PR watches page', () => {
  it('offers the page and the watch state on task cards only when the daemon lists watches', async () => {
    const { container, rerender } = renderApp();
    await flush();
    const openButton = () =>
      container.querySelector<HTMLButtonElement>(
        '[data-testid="open-pr-watches"]',
      )!;
    expect(openButton().dataset.hasPrWatches).toBe('false');
    testState.prompt = '/schedule';
    await clickSubmit(container);
    await flush();
    expect(testState.latestScheduledTasksProps?.autofixPrWatchesAvailable).toBe(
      false,
    );

    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: ['autofix_pr_watches'],
    };
    rerender();
    await flush();
    expect(openButton().dataset.hasPrWatches).toBe('true');
    expect(testState.latestScheduledTasksProps?.autofixPrWatchesAvailable).toBe(
      true,
    );
    await act(async () => {
      openButton().click();
      await Promise.resolve();
    });
    await flush();
    expect(
      container.querySelector('[data-testid="pr-watches-page"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="scheduled-tasks-page"]'),
    ).toBeNull();
    expect(
      container
        .querySelector('[data-testid="sidebar"]')
        ?.getAttribute('data-active-page'),
    ).toBe('prWatches');
    expect(typeof testState.latestPrWatchesProps?.onRunPrompt).toBe('function');

    // A daemon that stops listing watches leaves no page to show.
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: [],
    };
    rerender();
    await flush();
    expect(
      container.querySelector('[data-testid="pr-watches-page"]'),
    ).toBeNull();
    // The view itself goes back to the chat, not only its page.
    expect(
      container
        .querySelector('[data-testid="sidebar"]')
        ?.getAttribute('data-active-page'),
    ).not.toBe('prWatches');
  });
});

describe('App PR watches from another context', () => {
  it.each(['standalone', 'live'] as const)(
    "restores a watch's session in its workspace from a %s conversation",
    async (kind) => {
      // One ordinary workspace; the current conversation is not in it.
      mockWorkspace.capabilities = {
        ...mockWorkspace.capabilities,
        features: ['autofix_pr_watches'],
        workspaces: [
          {
            id: 'primary',
            cwd: '/tmp/project',
            primary: true,
            trusted: true,
            kind: 'ordinary',
          },
        ],
      };
      mockConnection.sessionContext = { kind };
      const { container } = renderApp();
      await flush();
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="open-pr-watches"]')
          ?.click();
        await Promise.resolve();
      });
      await flush();
      const props = testState.latestPrWatchesProps;
      expect(props).not.toBeNull();
      const workspaceTarget = expect.objectContaining({
        sessionContext: { kind: 'workspace', cwd: '/tmp/project' },
      });

      await act(async () => {
        props!.onOpenSession!('session-2', '/tmp/project');
        await Promise.resolve();
      });
      expect(mockSessionActions.loadSession).toHaveBeenLastCalledWith(
        'session-2',
        workspaceTarget,
      );

      vi.useFakeTimers();
      await act(async () => {
        void props!.onRunPrompt!(
          '/autofix-pr stop 12',
          'session-3',
          '/tmp/project',
        ).catch(() => {});
        await Promise.resolve();
      });
      expect(mockSessionActions.loadSession).toHaveBeenLastCalledWith(
        'session-3',
        workspaceTarget,
      );
      vi.clearAllTimers();
    },
  );

  it('starts /autofix-pr in a fresh trusted workspace session and refuses untrusted targets', async () => {
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: ['autofix_pr_watches'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
          kind: 'ordinary',
        },
        {
          id: 'untrusted',
          cwd: '/tmp/untrusted',
          primary: false,
          trusted: false,
          kind: 'ordinary',
        },
      ],
    };
    mockConnection.sessionId = 'existing-session';
    mockConnection.workspaceCwd = '/tmp/project';
    mockConnection.goalState = { v: 2, activity: 'idle', goal: null };

    const { container, rerender } = renderApp();
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-pr-watches"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();
    const onStartWatch = testState.latestPrWatchesProps?.onStartWatch;
    expect(typeof onStartWatch).toBe('function');

    let untrustedErr: unknown;
    await act(async () => {
      try {
        await onStartWatch!({
          prompt: '/autofix-pr https://github.com/o/r/pull/99',
          workspaceCwd: '/tmp/untrusted',
          sessionTitle: 'Autofix PR #99',
        });
      } catch (err) {
        untrustedErr = err;
      }
    });
    expect(untrustedErr).toBeInstanceOf(Error);
    expect(mockSessionActions.clearSession).not.toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();

    mockSessionActions.createSession.mockResolvedValue({
      sessionId: 'new-autofix-session',
    });
    mockSessionActions.sendPrompt.mockImplementation(
      (_text: string, opts?: { onAdmitted?: () => void }) => {
        opts?.onAdmitted?.();
        return Promise.resolve();
      },
    );
    let settled = false;
    let startError: unknown;
    let startPromise!: Promise<void>;
    await act(async () => {
      startPromise = onStartWatch!({
        prompt: '/autofix-pr https://github.com/o/r/pull/42',
        workspaceCwd: '/tmp/project',
        sessionTitle: 'Autofix PR #42',
      })
        .then(() => {
          settled = true;
        })
        .catch((err) => {
          startError = err;
        });
      await Promise.resolve();
    });
    await flush();
    expect(mockSessionActions.clearSession).toHaveBeenCalledOnce();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(settled).toBe(false);

    mockConnection.sessionId = undefined;
    rerender();
    await flush();
    await startPromise;
    expect(startError).toBeUndefined();
    expect(settled).toBe(true);
    expect(mockSessionActions.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceCwd: '/tmp/project',
        sessionContext: { kind: 'workspace', cwd: '/tmp/project' },
      }),
    );
    expect(mockSessionActions.renameSession).toHaveBeenCalledWith(
      'Autofix PR #42',
    );
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      '/autofix-pr https://github.com/o/r/pull/42',
      expect.any(Object),
    );
  });

  it('exposes onStartWatch when primary is untrusted but a trusted secondary workspace exists', async () => {
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: ['autofix_pr_watches'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/untrusted-primary',
          primary: true,
          trusted: false,
          kind: 'ordinary',
        },
        {
          id: 'secondary',
          cwd: '/tmp/trusted-secondary',
          primary: false,
          trusted: true,
          kind: 'ordinary',
        },
      ],
    };
    const { container } = renderApp();
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-pr-watches"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();
    expect(typeof testState.latestPrWatchesProps?.onStartWatch).toBe(
      'function',
    );
  });

  it('disarms the carried autofix manual title when the new-session latch times out and rejects on unmount', async () => {
    vi.useFakeTimers();
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: ['autofix_pr_watches'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
          kind: 'ordinary',
        },
      ],
    };
    mockConnection.sessionId = 'stuck-session';
    mockConnection.workspaceCwd = '/tmp/project';
    mockConnection.goalState = { v: 2, activity: 'idle', goal: null };

    const { container, unmount } = renderApp();
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-pr-watches"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();
    const onStartWatch = testState.latestPrWatchesProps!.onStartWatch!;

    let timeoutErr: unknown;
    await act(async () => {
      const p = onStartWatch({
        prompt: '/autofix-pr https://github.com/o/r/pull/55',
        workspaceCwd: '/tmp/project',
        sessionTitle: 'Autofix PR #55',
      }).catch((err) => {
        timeoutErr = err;
      });
      await Promise.resolve();
      await Promise.resolve();
      vi.advanceTimersByTime(31_000);
      await p;
    });
    expect(timeoutErr).toBeInstanceOf(Error);

    // Subsequent ordinary send on a fresh draft must NOT inherit the timed-out title.
    mockConnection.sessionId = undefined;
    mockSessionActions.createSession.mockResolvedValue({
      sessionId: 'ordinary-session',
    });
    mockSessionActions.renameSession.mockClear();
    testState.prompt = 'ordinary question';
    await clickSubmit(container);
    await flush();
    expect(mockSessionActions.renameSession).not.toHaveBeenCalledWith(
      'Autofix PR #55',
    );

    // Unmounting while a latch waits rejects with AbortError instead of hanging.
    mockConnection.sessionId = 'stuck-again';
    let unmountErr: unknown;
    let unmountPromise!: Promise<void>;
    await act(async () => {
      unmountPromise = onStartWatch({
        prompt: '/autofix-pr https://github.com/o/r/pull/56',
        workspaceCwd: '/tmp/project',
        sessionTitle: 'Autofix PR #56',
      }).catch((err) => {
        unmountErr = err;
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    unmount();
    await unmountPromise;
    expect(unmountErr).toBeInstanceOf(DOMException);
    expect((unmountErr as DOMException).name).toBe('AbortError');
    vi.useRealTimers();
  });

  it('rejects a waiting autofix start with AbortError when runTaskManually supersedes it, preserves winning title on same-PR supersede, and localizes timeout error', async () => {
    vi.useFakeTimers();
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: ['autofix_pr_watches'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
          kind: 'ordinary',
        },
      ],
    };
    mockConnection.sessionId = 'existing-session';
    mockConnection.workspaceCwd = '/tmp/project';
    mockConnection.goalState = { v: 2, activity: 'idle', goal: null };
    mockSessionActions.createSession.mockResolvedValue({
      sessionId: 'new-autofix-session',
    });
    mockSessionActions.sendPrompt.mockImplementation(
      (_text: string, opts?: { onAdmitted?: () => void }) => {
        opts?.onAdmitted?.();
        return Promise.resolve();
      },
    );

    const { container, rerender } = renderApp({ language: 'zh-CN' });
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-pr-watches"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();
    const { onStartWatch, onRunPrompt } = testState.latestPrWatchesProps!;

    // R2-1: runTaskManually superseding a waiting onStartWatch rejects it immediately with AbortError.
    let supersededByBoundErr: unknown;
    let firstWaiting!: Promise<void>;
    await act(async () => {
      firstWaiting = onStartWatch!({
        prompt: '/autofix-pr https://github.com/o/r/pull/40',
        workspaceCwd: '/tmp/project',
        sessionTitle: 'Autofix PR #40',
      }).catch((err) => {
        supersededByBoundErr = err;
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      void onRunPrompt!(
        '/autofix-pr stop 12',
        'other-session',
        '/tmp/project',
      ).catch(() => {});
      await Promise.resolve();
    });
    await firstWaiting;
    expect(supersededByBoundErr).toBeInstanceOf(DOMException);
    expect((supersededByBoundErr as DOMException).name).toBe('AbortError');

    // R2-6 + R2-8: superseding a waiting start for the SAME PR #42 rejects the
    // first with AbortError without clearing the winning run's carried title
    // and without showing a failure toast.
    mockConnection.sessionId = 'existing-session';
    mockSessionActions.renameSession.mockClear();
    let firstSamePrErr: unknown;
    let p1!: Promise<void>;
    let p2!: Promise<void>;
    await act(async () => {
      p1 = onStartWatch!({
        prompt: '/autofix-pr https://github.com/o/r/pull/42',
        workspaceCwd: '/tmp/project',
        sessionTitle: 'Autofix PR #42',
      }).catch((err) => {
        firstSamePrErr = err;
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      p2 = onStartWatch!({
        prompt: '/autofix-pr https://github.com/o/r/pull/42',
        workspaceCwd: '/tmp/project',
        sessionTitle: 'Autofix PR #42',
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    await p1;
    expect(firstSamePrErr).toBeInstanceOf(DOMException);
    expect((firstSamePrErr as DOMException).name).toBe('AbortError');
    expect(document.body.textContent).not.toContain(
      'superseded by another run',
    );

    mockConnection.sessionId = undefined;
    rerender();
    await flush();
    await p2;
    expect(mockSessionActions.renameSession).toHaveBeenCalledWith(
      'Autofix PR #42',
    );

    // R2-9: timeout rejects with localized zh-CN copy instead of raw English.
    mockConnection.sessionId = 'stuck-zh';
    rerender();
    let zhTimeoutErr: unknown;
    await act(async () => {
      const p = onStartWatch!({
        prompt: '/autofix-pr https://github.com/o/r/pull/91',
        workspaceCwd: '/tmp/project',
        sessionTitle: 'Autofix PR #91',
      }).catch((err) => {
        zhTimeoutErr = err;
      });
      await Promise.resolve();
      await Promise.resolve();
      vi.advanceTimersByTime(31_000);
      await p;
    });
    expect(zhTimeoutErr).toBeInstanceOf(Error);
    expect((zhTimeoutErr as Error).message).toBe('启动 /autofix-pr 失败');
    expect((zhTimeoutErr as Error).message).not.toContain('Timed out');

    // B2 concurrency: if Run 1's clearSession resolves AFTER Run 2 starts,
    // Run 1 aborts without clobbering Run 2's latch or carried title.
    let resolveClear1!: () => void;
    mockSessionActions.clearSession
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveClear1 = resolve;
          }),
      )
      .mockResolvedValueOnce(undefined);
    mockSessionActions.renameSession.mockClear();
    mockSessionActions.sendPrompt.mockClear();
    mockConnection.sessionId = 'slow-clear';
    rerender();

    let slowRun1Err: unknown;
    let slowRun1!: Promise<void>;
    let fastRun2!: Promise<void>;
    await act(async () => {
      slowRun1 = onStartWatch!({
        prompt: '/autofix-pr https://github.com/o/r/pull/42',
        workspaceCwd: '/tmp/project',
        sessionTitle: 'Autofix PR #42',
      }).catch((err) => {
        slowRun1Err = err;
      });
      await Promise.resolve();
    });
    await act(async () => {
      fastRun2 = onStartWatch!({
        prompt: '/autofix-pr https://github.com/o/r/pull/42 --once',
        workspaceCwd: '/tmp/project',
        sessionTitle: 'Autofix PR #42',
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      resolveClear1();
      await slowRun1;
    });
    expect(slowRun1Err).toBeInstanceOf(DOMException);
    expect((slowRun1Err as DOMException).name).toBe('AbortError');

    mockConnection.sessionId = undefined;
    rerender();
    await flush();
    await fastRun2;
    expect(mockSessionActions.renameSession).toHaveBeenCalledWith(
      'Autofix PR #42',
    );
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      '/autofix-pr https://github.com/o/r/pull/42 --once',
      expect.any(Object),
    );
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('reports an in-session autofix start refused because another run is dispatching', async () => {
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: ['autofix_pr_watches'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
          kind: 'ordinary',
        },
      ],
    };
    mockConnection.sessionId = 'existing-session';
    mockConnection.workspaceCwd = '/tmp/project';
    mockConnection.goalState = { v: 2, activity: 'idle', goal: null };
    // Dispatch the first run but never admit it: `dispatchStarted` is set before
    // the prompt is enqueued and the entry only clears at admission, so the next
    // click is refused rather than superseding a waiting attempt.
    mockSessionActions.sendPrompt.mockImplementation(
      () => new Promise<void>(() => {}),
    );

    const toasts: Array<[string, string]> = [];
    renderApp({ onToast: (tone, msg) => toasts.push([tone, msg]) });
    await flush();
    const startInSession = testState.autofixCtx?.startInSession;
    expect(typeof startInSession).toBe('function');

    await act(async () => {
      void Promise.resolve(
        startInSession!({
          prompt:
            '/autofix-pr https://github.com/o/r/pull/81 --in-place --watch',
          sessionId: 'existing-session',
          workspaceCwd: '/tmp/project',
        }),
      ).catch(() => {});
      await Promise.resolve();
    });
    await flush();

    await act(async () => {
      await startInSession!({
        prompt: '/autofix-pr https://github.com/o/r/pull/82 --in-place --watch',
        sessionId: 'existing-session',
        workspaceCwd: '/tmp/project',
      });
    });
    await flush();

    // The refusal is an AbortError, which the generic sink discards; only the
    // abort-aware sink surfaces it. Reverting the sink makes this go silent.
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
    // Directly observe what startInSession dispatched, not just its error path.
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      '/autofix-pr https://github.com/o/r/pull/81 --in-place --watch',
      expect.anything(),
    );
    expect(toasts.map(([, m]) => m)).toContain('Could not start /autofix-pr');

    // A resume carries its own copy, so a refused resume must not read as a
    // failed start. Reverting the fallback read to the constant would mislabel
    // exactly this case.
    toasts.length = 0;
    await act(async () => {
      await startInSession!({
        prompt: '/autofix-pr resume 103',
        sessionId: 'existing-session',
        workspaceCwd: '/tmp/project',
        failureFallback: 'Could not resume the watch',
      });
    });
    await flush();
    expect(toasts.map(([, m]) => m)).toContain('Could not resume the watch');
    expect(toasts.map(([, m]) => m)).not.toContain(
      'Could not start /autofix-pr',
    );
  });

  it('wires the PR watches page to the abort-aware error sink so a dropped row action is reported', async () => {
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: ['autofix_pr_watches'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
          kind: 'ordinary',
        },
      ],
    };
    const toasts: Array<[string, string]> = [];
    const { container } = renderApp({
      onToast: (tone, msg) => toasts.push([tone, msg]),
    });
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-pr-watches"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();
    const { onError } = testState.latestPrWatchesProps!;
    expect(typeof onError).toBe('function');

    act(() => {
      onError!(
        createScheduledTaskDrop('superseded by another run'),
        'Could not stop the watch',
      );
    });
    await flush();

    // The generic sink discards every AbortError, which would leave a stop that
    // never reached the daemon looking like it worked.
    expect(toasts.map(([, m]) => m)).toContain('Could not stop the watch');
    // At the 2-argument sink the tag selects the localized copy, so the toast is
    // exactly the fallback and never leaks the producer's internal text.
    expect(
      toasts.every(([, m]) => !m.includes('superseded by another run')),
    ).toBe(true);

    // Also exercise the clause where it is observable: with error context
    // requested, both tagged abort kinds yield the localized copy, whereas an
    // untagged AbortError appends its message.
    toasts.length = 0;
    act(() => {
      onError!(
        createScheduledTaskCancellation('Another run is already dispatching'),
        'Could not stop the watch',
        true,
      );
      onError!(
        createScheduledTaskDrop('superseded by another run'),
        'Could not stop the watch',
        true,
      );
    });
    await flush();
    expect(toasts.map(([, m]) => m)).toEqual([
      'Could not stop the watch',
      'Could not stop the watch',
    ]);

    toasts.length = 0;
    act(() => {
      onError!(
        new DOMException('revalidation failed', 'AbortError'),
        'Could not stop the watch',
        true,
      );
    });
    await flush();
    expect(toasts.map(([, m]) => m)).toEqual([
      'Could not stop the watch: revalidation failed',
    ]);
  });

  it('stays silent when a waiting in-session autofix start is superseded by a later bound run', async () => {
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: ['autofix_pr_watches'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
          kind: 'ordinary',
        },
      ],
    };
    // Keep the replay catching up on the very session being targeted, so the
    // first bound run stays latched and no navigation replaces its target. A
    // later bound run therefore drops it rather than replacing it.
    mockConnection.sessionId = 'existing-session';
    mockConnection.workspaceCwd = '/tmp/project';
    mockConnection.catchingUp = true;
    mockConnection.goalState = { v: 2, activity: 'idle', goal: null };
    mockSessionActions.sendPrompt.mockImplementation(
      () => new Promise<void>(() => {}),
    );

    const toasts: Array<[string, string]> = [];
    renderApp({ onToast: (tone, msg) => toasts.push([tone, msg]) });
    await flush();
    const startInSession = testState.autofixCtx?.startInSession;
    expect(typeof startInSession).toBe('function');

    let superseded!: Promise<void>;
    await act(async () => {
      superseded = Promise.resolve(
        startInSession!({
          prompt:
            '/autofix-pr https://github.com/o/r/pull/77 --in-place --watch',
          sessionId: 'existing-session',
          workspaceCwd: '/tmp/project',
        }),
      );
      // A second bound run arriving while the first still waits drops it.
      void Promise.resolve(
        startInSession!({
          prompt:
            '/autofix-pr https://github.com/o/r/pull/78 --in-place --watch',
          sessionId: 'existing-session',
          workspaceCwd: '/tmp/project',
        }),
      ).catch(() => {});
      await Promise.resolve();
    });
    await superseded;

    // A deliberately dropped attempt must emit NO toast at all: deleting the
    // drop early-return, or untagging its producer, surfaces a failure toast
    // (with or without a `: <reason>` suffix).
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(toasts).toEqual([]);
  });

  it('stays silent when a dedicated-session start supersedes a waiting in-session autofix start', async () => {
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: ['autofix_pr_watches'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
          kind: 'ordinary',
        },
      ],
    };
    mockConnection.sessionId = 'existing-session';
    mockConnection.workspaceCwd = '/tmp/project';
    mockConnection.catchingUp = true;
    mockConnection.goalState = { v: 2, activity: 'idle', goal: null };
    mockSessionActions.sendPrompt.mockImplementation(
      () => new Promise<void>(() => {}),
    );

    const toasts: Array<[string, string]> = [];
    renderApp({ onToast: (tone, msg) => toasts.push([tone, msg]) });
    await flush();
    const startInSession = testState.autofixCtx?.startInSession;
    const startInNewSession = testState.autofixCtx?.startInNewSession;
    expect(typeof startInSession).toBe('function');
    expect(typeof startInNewSession).toBe('function');

    let superseded!: Promise<void>;
    await act(async () => {
      superseded = Promise.resolve(
        startInSession!({
          prompt:
            '/autofix-pr https://github.com/o/r/pull/79 --in-place --watch',
          sessionId: 'existing-session',
          workspaceCwd: '/tmp/project',
        }),
      );
      // Drive the second drop producer in startAutofixPrInNewSession directly.
      void Promise.resolve(
        startInNewSession!({
          prompt: '/autofix-pr https://github.com/o/r/pull/80',
          workspaceCwd: '/tmp/project',
          sessionTitle: 'Autofix PR #80',
        }),
      ).catch(() => {});
      await Promise.resolve();
    });
    await superseded;

    // Untagging the sibling drop producer in startAutofixPrInNewSession makes
    // startInSession report a failed start (with `: superseded by another run`)
    // and turns this empty-toast assertion red.
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(toasts).toEqual([]);
  });

  it('reports a dedicated-session autofix start refused while an in-session start is dispatching', async () => {
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: ['autofix_pr_watches'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
          kind: 'ordinary',
        },
      ],
    };
    mockConnection.sessionId = 'existing-session';
    mockConnection.workspaceCwd = '/tmp/project';
    mockConnection.goalState = { v: 2, activity: 'idle', goal: null };
    mockSessionActions.sendPrompt.mockImplementation(
      () => new Promise<void>(() => {}),
    );

    const toasts: Array<[string, string]> = [];
    renderApp({ onToast: (tone, msg) => toasts.push([tone, msg]) });
    await flush();
    const startInSession = testState.autofixCtx?.startInSession;
    const startInNewSession = testState.autofixCtx?.startInNewSession;
    expect(typeof startInSession).toBe('function');
    expect(typeof startInNewSession).toBe('function');

    // Enter dispatchStarted=true via an in-session run that never admits.
    await act(async () => {
      void Promise.resolve(
        startInSession!({
          prompt:
            '/autofix-pr https://github.com/o/r/pull/83 --in-place --watch',
          sessionId: 'existing-session',
          workspaceCwd: '/tmp/project',
        }),
      ).catch(() => {});
      await Promise.resolve();
    });
    await flush();

    // Now the dedicated-session start hits the "already dispatching" refusal
    // and must surface a toast instead of silently returning on AbortError.
    await act(async () => {
      await startInNewSession!({
        prompt: '/autofix-pr https://github.com/o/r/pull/84',
        workspaceCwd: '/tmp/project',
        sessionTitle: 'Autofix PR #84',
      });
    });
    await flush();

    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
    expect(toasts.map(([, m]) => m)).toContain('Could not start /autofix-pr');
  });

  it('scopes AutofixPrContext.getWatchListForWorkspace strictly to each operable workspace without cross-workspace leakage', async () => {
    const primaryWatch = {
      pr: 91,
      repo: 'o/r',
      host: 'github.com',
      url: 'https://github.com/o/r/pull/91',
      headRefName: 'feat/primary',
      headSha: 'a'.repeat(40),
      pushes: 1,
      maxPushes: 10,
      session: 'sess-primary',
      preparedAt: null,
      lastCheck: null,
      checkedRecently: false,
      lastRound: null,
      stopped: null,
      watch: { every: 2, reply: true, instructions: '', task: null },
      ended: null,
      needsHuman: [],
      worktreeExists: true,
      fix: null,
    };
    const secondaryWatch = {
      ...primaryWatch,
      pr: 92,
      url: 'https://github.com/o/r/pull/92',
      session: 'sess-secondary',
    };
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      workspaceCwd: '/tmp/project',
      features: ['autofix_pr_watches'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          name: 'project',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/tmp/second',
          name: 'second',
          primary: false,
          trusted: true,
        },
        {
          id: 'untrusted',
          cwd: '/tmp/untrusted',
          name: 'untrusted',
          primary: false,
          trusted: false,
        },
      ],
    };
    mockWorkspaceActions.listAutofixPrWatches.mockImplementation(
      async (workspaceId?: string) => ({
        available: true,
        watches:
          workspaceId === 'secondary' ? [secondaryWatch] : [primaryWatch],
      }),
    );

    renderApp();
    await flush();

    const getWatchListForWorkspace =
      testState.autofixCtx?.getWatchListForWorkspace;
    expect(typeof getWatchListForWorkspace).toBe('function');
    expect(
      getWatchListForWorkspace!('/tmp/project')?.watches.map((w) => w.pr),
    ).toEqual([91]);
    expect(
      getWatchListForWorkspace!('/tmp/second')?.watches.map((w) => w.pr),
    ).toEqual([92]);
    // Untrusted and unregistered workspaces fail closed rather than falling
    // back to the primary watch list.
    expect(getWatchListForWorkspace!('/tmp/untrusted')).toBeUndefined();
    expect(getWatchListForWorkspace!('/tmp/unknown')).toBeUndefined();
  });
});

describe('App /goal command', () => {
  it('opens the Goals page for a bare /goal instead of sending a prompt', async () => {
    const { container } = renderApp();
    await flush();

    testState.prompt = '/goal';
    await clickSubmit(container);
    await flush();

    expect(
      container.querySelector('[data-testid="goals-page"]'),
    ).not.toBeNull();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });

  // The macOS overlay titlebar inset lives on `.contextShell`'s padding-top;
  // it reaches the absolutely positioned `.fullPage` views only because they
  // mount inside the chat pane, which carries the `chatPaneShowingPage`
  // positioning context (position: relative) whenever a full-page view is
  // shown. If the views ever move out of the padded shell, the desktop drag
  // strip overlaps their header controls — pin the ancestor chain.
  it('keeps full-page views inside the positioned chat pane under the padded shell', async () => {
    const { container } = renderApp();
    await flush();

    testState.prompt = '/goal';
    await clickSubmit(container);
    await flush();

    const page = container.querySelector('[data-testid="goals-page"]');
    expect(page).not.toBeNull();
    const chatPane = page!.closest('[data-testid="chat-pane-container"]');
    expect(chatPane).not.toBeNull();
    expect(chatPane!.className).toContain('chatPaneShowingPage');
    const contextBody = chatPane!.closest('[data-testid="context-body"]');
    expect(contextBody).not.toBeNull();
    let shell: Element | null = contextBody!;
    while (shell && !shell.className.includes('contextShell')) {
      shell = shell.parentElement;
    }
    expect(shell).not.toBeNull();
  });

  it('opens the Goals page for a bare /goal even while a turn is running', async () => {
    const { container, rerender } = renderApp();
    await flush();
    act(() => {
      testState.streamingState = 'responding';
      rerender({});
    });

    testState.prompt = '/goal';
    await clickSubmit(container);
    await flush();

    expect(
      container.querySelector('[data-testid="goals-page"]'),
    ).not.toBeNull();
    expect(rawEnqueuePrompt).not.toHaveBeenCalled();
  });

  it('creates a goal through the canonical control plane without sending a prompt', async () => {
    const { container } = renderApp();
    await flush();
    mockSessionActions.getGoal.mockClear();
    mockSessionActions.controlGoal.mockResolvedValueOnce({
      snapshot: activeGoalSnapshot('ship it'),
    });

    testState.prompt = '/goal ship it';
    await clickSubmit(container);
    await vi.waitFor(() => {
      expect(mockSessionActions.controlGoal).toHaveBeenCalledWith({
        action: 'create',
        objective: 'ship it',
      });
    });

    expect(container.querySelector('[data-testid="goals-page"]')).toBeNull();
    expect(mockSessionActions.getGoal).toHaveBeenCalledTimes(1);
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(mockStore.appendLocalUserMessage).toHaveBeenCalledWith(
      '/goal ship it',
      undefined,
      { localCommandId: expect.stringMatching(/^local-command:/) },
    );
  });

  it('refuses a composer control while another goal control is in flight', async () => {
    // The strip disables its buttons while a control runs; the composer has no
    // disabled state, so without this refusal both controls read the same
    // snapshot, stamp the same expected revision, and the daemon rejects the
    // loser with a 409 surfaced as "Failed to …the goal".
    const pendingControl = deferred<{
      snapshot: ReturnType<typeof activeGoalSnapshot>;
    }>();
    mockSessionActions.controlGoal.mockReturnValueOnce(pendingControl.promise);
    const { container } = renderApp();
    await flush();

    testState.prompt = '/goal ship it';
    await clickSubmit(container);
    await vi.waitFor(() => {
      expect(mockSessionActions.controlGoal).toHaveBeenCalledTimes(1);
    });

    testState.prompt = '/goal ship something else';
    await clickSubmit(container);
    await flush();

    expect(mockSessionActions.controlGoal).toHaveBeenCalledTimes(1);
    expect(mockStore.appendLocalUserMessage).toHaveBeenCalledTimes(1);
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();

    await act(async () => {
      pendingControl.resolve({ snapshot: activeGoalSnapshot('ship it') });
      await flush();
    });
  });

  it.each([false, true])(
    'continues a capacity-rejected prepared draft once (unknown outcome: %s)',
    async (unknownOutcome) => {
      const onToast = vi.fn();
      const isCurrentDraft = vi.fn(() => true);
      mockSessionActions.sendPrompt.mockImplementationOnce(
        async (_text, options) => {
          options?.onAdmissionStarted?.();
          if (unknownOutcome) throw new TypeError('lost admission response');
          options?.onAdmitted?.();
        },
      );
      mockConnection.sessionId = undefined;
      const stopRuntime = mockRuntimeStopChoice();
      mockSessionActions.createSession.mockRejectedValueOnce(
        new DaemonHttpError(
          503,
          { code: 'acp_child_capacity_exhausted' },
          'full',
        ),
      );
      const prepareSubmit = vi.fn(async () => ({ prompt: 'prepared hello' }));
      const onSubmitBefore = vi.fn();
      renderApp({ language: 'en', prepareSubmit, onSubmitBefore, onToast });
      await flush();
      act(() => {
        testState.latestChatEditorProps?.onSubmit(
          'hello',
          undefined,
          undefined,
          editorCommit,
          { isCurrentDraft },
        );
      });
      await flush();
      expect(
        document.querySelector('[data-testid="capacity-recovery-dialog"]'),
      ).not.toBeNull();
      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
      const clears = mockSessionActions.clearSession.mock.calls.length;
      await act(async () =>
        window.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'l',
            ctrlKey: true,
            bubbles: true,
          }),
        ),
      );
      expect(mockSessionActions.clearSession).toHaveBeenCalledTimes(clears);
      await act(async () => {
        (document.querySelector('[role="radio"]') as HTMLElement).click();
      });
      await act(async () => {
        [...document.querySelectorAll('button')]
          .find(
            (node) => node.textContent === 'Stop these sessions and continue',
          )!
          .click();
      });
      await flush();
      expect(stopRuntime).toHaveBeenCalledTimes(1);
      expect(mockSessionActions.createSession).toHaveBeenCalledTimes(2);
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
      expect(mockSessionActions.sendPrompt.mock.calls[0][0]).toBe(
        'prepared hello',
      );
      expect(prepareSubmit).toHaveBeenCalledTimes(1);
      expect(onSubmitBefore).toHaveBeenCalledTimes(1);
      expect(isCurrentDraft).toHaveBeenCalledWith({
        allowSessionAssignment: true,
      });
      expect(editorCommit).toHaveBeenCalledTimes(unknownOutcome ? 0 : 1);
      if (unknownOutcome)
        expect(onToast).toHaveBeenCalledWith(
          'warning',
          expect.stringContaining('Message may not have sent'),
        );
    },
  );

  it.each(['/goal set first objective', 'hello', '!pwd'])(
    'preserves a cold-session draft when capacity rejects %s',
    async (prompt) => {
      mockConnection.sessionId = undefined;
      mockSessionActions.createSession.mockRejectedValueOnce(
        new DaemonHttpError(
          503,
          { code: 'acp_child_capacity_exhausted' },
          'capacity reached',
        ),
      );
      const onToast = vi.fn();
      renderApp({ language: 'zh-CN', onToast });
      await flush();
      let accepted: boolean | undefined;
      act(() => {
        accepted = testState.latestChatEditorProps?.onSubmit(
          prompt,
          undefined,
          undefined,
          editorCommit,
        );
      });
      await flush();
      expect(accepted).toBe(false);
      expect(onToast).toHaveBeenCalledWith(
        'error',
        '已达到当前服务的并发容量上限，暂时无法启动此会话。请稍后重试，或取消本次操作。',
      );
      expect(mockSessionActions.createSession).toHaveBeenCalledOnce();
      expect(editorCommit).not.toHaveBeenCalled();
      expect(mockSessionActions.controlGoal).not.toHaveBeenCalled();
      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    },
  );

  it('creates a goal as the first command while the new session is still committing', async () => {
    mockConnection.sessionId = undefined;
    mockSessionActions.createSession.mockResolvedValueOnce({
      sessionId: 'session-created',
    });
    mockWorkspaceActions.controlGoal.mockResolvedValueOnce({
      snapshot: activeGoalSnapshot('first objective'),
    });
    const { container } = renderApp();
    await flush();

    testState.prompt = '/goal first objective';
    await clickSubmit(container);
    await vi.waitFor(() => {
      expect(mockWorkspaceActions.controlGoal).toHaveBeenCalledWith(
        'session-created',
        { action: 'create', objective: 'first objective' },
      );
    });

    expect(mockSessionActions.createSession).toHaveBeenCalledOnce();
    expect(mockSessionActions.attachSession).toHaveBeenCalledOnce();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });

  it('re-syncs canonical Goal state after creating it in an allocated session', async () => {
    const active = activeGoalSnapshot('first objective');
    mockConnection.sessionId = undefined;
    mockSessionActions.createSession.mockResolvedValueOnce({
      sessionId: 'session-created',
    });
    mockSessionActions.attachSession.mockImplementationOnce(async () => {
      mockConnection.sessionId = 'session-created';
      mockConnection.goalState = { v: 2, activity: 'idle', goal: null };
    });
    mockWorkspaceActions.controlGoal.mockResolvedValueOnce({
      snapshot: active,
    });
    mockSessionActions.getGoal.mockImplementationOnce(async () => {
      mockConnection.goalState = active;
      return { snapshot: active };
    });
    const { container } = renderApp();
    await flush();

    testState.prompt = '/goal first objective';
    await clickSubmit(container);
    await vi.waitFor(() => {
      expect(mockSessionActions.getGoal).toHaveBeenCalledOnce();
    });

    expect(
      mockWorkspaceActions.controlGoal.mock.invocationCallOrder[0],
    ).toBeLessThan(mockSessionActions.getGoal.mock.invocationCallOrder[0]!);
    expect(mockConnection.goalState).toBe(active);
  });

  it('installs the allocated-session Goal before its re-sync resolves', async () => {
    // `workspaceActions.controlGoal` does not write `connection.goalState`, so
    // install the create response without waiting for the follow-up GET.
    const active = activeGoalSnapshot('first objective');
    mockConnection.sessionId = undefined;
    mockSessionActions.createSession.mockResolvedValueOnce({
      sessionId: 'session-created',
    });
    mockSessionActions.attachSession.mockImplementationOnce(async () => {
      mockConnection.sessionId = 'session-created';
      mockConnection.goalState = { v: 2, activity: 'idle', goal: null };
    });
    mockWorkspaceActions.controlGoal.mockResolvedValueOnce({
      snapshot: active,
    });
    // The re-sync never resolves: the create response has to stand on its own.
    mockSessionActions.getGoal.mockImplementationOnce(
      () => new Promise(() => {}),
    );
    const { container } = renderApp();
    await flush();

    testState.prompt = '/goal first objective';
    await clickSubmit(container);
    await vi.waitFor(() => {
      expect(mockSessionActions.applyGoalSnapshot).toHaveBeenCalledWith(
        'session-created',
        active,
      );
    });
    await flush();

    expect(mockConnection.goalState).toBe(active);
    expect(testState.queuedPromptHoldHistory.at(-1)).toBe(false);
    // The App's own snapshot drives the strip; asserting only the connection
    // state would re-read what this test's mock wrote.
    expect(
      container.querySelector('[data-testid="goal-status-strip"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain('first objective');

    rawEnqueuePrompt.mockClear();
    mockSessionActions.sendPrompt.mockClear();
    testState.prompt = 'continue normally';
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('continue normally');
      await flush();
    });

    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      'continue normally',
      expect.objectContaining({ retry: undefined }),
    );
    expect(rawEnqueuePrompt).not.toHaveBeenCalled();
  });

  it('keeps a session-less /goal control in the composer', async () => {
    // Returning true wipes the composer, so a control that cannot run without
    // a session has to be refused before that happens — the async path would
    // otherwise clear the text and leave only a toast.
    mockConnection.sessionId = undefined;
    renderApp();
    await flush();

    let accepted: boolean | undefined;
    act(() => {
      accepted = testState.latestChatEditorProps?.onSubmit(
        '/goal clear',
        undefined,
        undefined,
        editorCommit,
      );
    });
    await flush();

    expect(accepted).toBe(false);
    expect(editorCommit).not.toHaveBeenCalled();
    expect(mockSessionActions.controlGoal).not.toHaveBeenCalled();
    expect(mockSessionActions.createSession).not.toHaveBeenCalled();
  });

  it('reports an objective-less /goal set through the i18n layer', async () => {
    // `formatError` prefers `error.message`, so a hardcoded English string in
    // the parser would reach the toast untranslated. Localized copy comes from
    // the dictionaries, which the zh-CN mount below exercises.
    const onToast = vi.fn();
    const { rerender } = renderApp({ onToast });
    await flush();

    let accepted: boolean | undefined;
    act(() => {
      accepted = testState.latestChatEditorProps?.onSubmit(
        '/goal set',
        undefined,
        undefined,
        editorCommit,
      );
    });
    await flush();

    expect(accepted).toBe(false);
    expect(editorCommit).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith(
      'error',
      '/goal set requires an objective.',
    );

    act(() => rerender({ onToast, language: 'zh-CN' }));
    await flush();
    act(() => {
      testState.latestChatEditorProps?.onSubmit(
        '/goal edit',
        undefined,
        undefined,
        editorCommit,
      );
    });
    await flush();

    expect(onToast).toHaveBeenLastCalledWith(
      'error',
      '/goal edit 需要提供目标内容。',
    );
  });

  it('keeps /goal attachments in the composer instead of discarding them', async () => {
    renderApp();
    await flush();
    testState.prompt = '/goal inspect this screenshot';
    const images = [{ data: 'abc', media_type: 'image/png' }];

    let accepted: boolean | undefined;
    act(() => {
      accepted = testState.latestChatEditorProps?.onSubmit(
        testState.prompt,
        images,
        undefined,
        editorCommit,
      );
    });
    await flush();

    expect(accepted).toBe(false);
    expect(mockSessionActions.controlGoal).not.toHaveBeenCalled();
    expect(mockWorkspaceActions.controlGoal).not.toHaveBeenCalled();
    expect(editorCommit).not.toHaveBeenCalled();
    expect(testState.prompt).toBe('/goal inspect this screenshot');
  });

  it('drops a lazy /goal create when another session wins allocation', async () => {
    mockConnection.sessionId = undefined;
    mockSessionActions.createSession.mockResolvedValueOnce({
      sessionId: 'session-created',
    });
    const attach = deferred<void>();
    mockSessionActions.attachSession.mockReturnValueOnce(attach.promise);
    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = '/goal first objective';
    void clickSubmit(container);
    await vi.waitFor(() => {
      expect(mockSessionActions.attachSession).toHaveBeenCalledOnce();
    });

    act(() => {
      testState.ownerVersion += 1;
      mockConnection.sessionId = 'other-session';
      rerender({});
    });
    await act(async () => {
      attach.resolve();
      await attach.promise;
    });
    await flush();

    expect(mockWorkspaceActions.controlGoal).not.toHaveBeenCalled();
    expect(mockStore.appendLocalUserMessage).not.toHaveBeenCalledWith(
      '/goal first objective',
      undefined,
      expect.objectContaining({ localCommandId: expect.any(String) }),
    );
  });

  it('refuses non-set Goal controls without allocating a session', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockConnection.sessionId = undefined;
    const { container } = renderApp();
    await flush();

    testState.prompt = '/goal clear';
    await clickSubmit(container);
    await flush();

    expect(mockSessionActions.createSession).not.toHaveBeenCalled();
    expect(mockSessionActions.attachSession).not.toHaveBeenCalled();
    expect(mockSessionActions.controlGoal).not.toHaveBeenCalled();
    expect(mockStore.appendLocalUserMessage).not.toHaveBeenCalledWith(
      '/goal clear',
      undefined,
      expect.objectContaining({ localCommandId: expect.any(String) }),
    );
  });

  it('replaces an existing goal with compare-and-swap identity', async () => {
    const current = activeGoalSnapshot('old objective', 7);
    mockConnection.goalState = current;
    mockSessionActions.getGoal.mockResolvedValue({ snapshot: current });
    mockSessionActions.controlGoal.mockResolvedValueOnce({
      snapshot: activeGoalSnapshot('new objective', 8),
    });
    const { container } = renderApp();
    await flush();

    testState.prompt = '/goal new objective';
    await clickSubmit(container);
    await vi.waitFor(() => {
      expect(mockSessionActions.controlGoal).toHaveBeenCalledWith({
        action: 'replace',
        objective: 'new objective',
        expectedGoalId: 'goal-1',
        expectedRevision: 7,
      });
    });

    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });

  it('clears a goal directly without a confirmation or legacy clear call', async () => {
    const current = activeGoalSnapshot('ship it', 4);
    mockConnection.goalState = current;
    mockSessionActions.getGoal.mockResolvedValue({ snapshot: current });
    const { container } = renderApp();
    await flush();
    mockSessionActions.controlGoal.mockResolvedValueOnce({
      snapshot: { v: 2, activity: 'idle', goal: null },
    });

    testState.prompt = '/goal clear';
    await clickSubmit(container);
    await vi.waitFor(() => {
      expect(mockSessionActions.controlGoal).toHaveBeenCalledWith({
        action: 'clear',
        expectedGoalId: 'goal-1',
        expectedRevision: 4,
      });
    });

    expect(mockSessionActions.clearGoal).not.toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });

  it('applies explicit controls immediately while a turn is running', async () => {
    const current = activeGoalSnapshot('ship it', 5);
    mockConnection.goalState = current;
    mockSessionActions.getGoal.mockResolvedValue({ snapshot: current });
    const { container, rerender } = renderApp();
    await flush();
    act(() => {
      testState.streamingState = 'responding';
      rerender({});
    });

    testState.prompt = '/goal pause';
    await clickSubmit(container);
    await vi.waitFor(() => {
      expect(mockSessionActions.controlGoal).toHaveBeenCalledWith({
        action: 'pause',
        expectedGoalId: 'goal-1',
        expectedRevision: 5,
        reason: GOAL_PAUSE_REASON_COMMAND,
      });
    });

    expect(rawEnqueuePrompt).not.toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });

  it('starts a canonical goal in a fresh session from the Goals page', async () => {
    const onSessionIdChange = vi.fn();
    const { container } = renderApp({ onSessionIdChange });
    await flush();

    testState.prompt = '/goal';
    await clickSubmit(container);
    await flush();

    const onCreateGoal = testState.latestGoalsProps?.onCreateGoal;
    if (!onCreateGoal) throw new Error('onCreateGoal was not captured');
    mockSessionActions.clearSession.mockClear();
    mockSessionActions.getGoal.mockClear();
    mockSessionActions.controlGoal.mockResolvedValueOnce({
      snapshot: activeGoalSnapshot('all tests pass'),
    });

    await act(async () => {
      await onCreateGoal('all tests pass');
    });

    expect(mockSessionActions.clearSession).toHaveBeenCalledTimes(1);
    expect(mockSessionActions.controlGoal).toHaveBeenCalledWith({
      action: 'create',
      objective: 'all tests pass',
    });
    // Order is the invariant the flow exists for: dispatching the create
    // before the allocation completes would start the Goal inside the
    // conversation the user is leaving.
    expect(
      mockSessionActions.clearSession.mock.invocationCallOrder[0],
    ).toBeLessThan(mockSessionActions.controlGoal.mock.invocationCallOrder[0]!);
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(onSessionIdChange).not.toHaveBeenCalledWith(undefined);
    expect(container.querySelector('[data-testid="goals-page"]')).toBeNull();
  });

  it('does not create a goal session in an untrusted primary workspace', async () => {
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: false,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const { container } = renderApp();
    await flush();

    testState.prompt = '/goal';
    await clickSubmit(container);
    await flush();
    const onCreateGoal = testState.latestGoalsProps?.onCreateGoal;
    if (!onCreateGoal) throw new Error('onCreateGoal was not captured');
    mockSessionActions.clearSession.mockClear();
    mockSessionActions.controlGoal.mockClear();

    await act(async () => {
      await onCreateGoal('all tests pass');
    });

    expect(mockSessionActions.clearSession).not.toHaveBeenCalled();
    expect(mockSessionActions.controlGoal).not.toHaveBeenCalled();
  });

  it('refuses a picker cwd outside the trusted workspace list without touching the session', async () => {
    // The dialog reconciles stale selections itself; this guard is the
    // backstop for a capabilities change racing the submit. It must refuse
    // BEFORE createNewSession, which clears the current session first.
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/tmp/secondary',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const onToast = vi.fn();
    const { container } = renderApp({ onToast });
    await flush();

    testState.prompt = '/goal';
    await clickSubmit(container);
    await flush();
    const onCreateGoal = testState.latestGoalsProps?.onCreateGoal;
    if (!onCreateGoal) throw new Error('onCreateGoal was not captured');
    mockSessionActions.clearSession.mockClear();
    mockSessionActions.controlGoal.mockClear();

    let result: boolean | void;
    await act(async () => {
      result = await onCreateGoal('all tests pass', '/tmp/revoked');
    });

    expect(result).toBe(false);
    expect(mockSessionActions.clearSession).not.toHaveBeenCalled();
    expect(mockSessionActions.controlGoal).not.toHaveBeenCalled();
    // The toast is the only user-visible surface of this refusal; removing
    // the reportError call must red this assertion.
    expect(onToast).toHaveBeenCalledWith(
      'error',
      'The selected workspace is unavailable or untrusted.',
    );
  });

  it.each(['resolve', 'reject'] as const)(
    'ignores a stale Goal edit %s after the session changes',
    async (outcome) => {
      const goalA = activeGoalSnapshot('session A objective', 5);
      const goalB = {
        ...activeGoalSnapshot('session B objective', 1),
        goal: {
          ...activeGoalSnapshot('session B objective', 1).goal!,
          goalId: 'goal-b',
        },
      };
      const pending = deferred<{ snapshot: typeof goalA }>();
      mockConnection.goalState = goalA;
      mockSessionActions.getGoal.mockResolvedValue({ snapshot: goalA });
      mockSessionActions.controlGoal.mockReturnValueOnce(pending.promise);
      const { container, rerender } = renderApp();
      await flush();

      const editA = container.querySelector<HTMLButtonElement>(
        '[data-testid="goal-status-strip"] button[aria-label="Edit goal"]',
      );
      if (!editA) throw new Error('session A edit control was not rendered');
      act(() => editA.click());
      const saveA = [
        ...document.querySelectorAll<HTMLButtonElement>('button'),
      ].find((button) => button.textContent === 'Save');
      if (!saveA) throw new Error('session A save control was not rendered');
      act(() => saveA.click());
      await vi.waitFor(() => {
        expect(mockSessionActions.controlGoal).toHaveBeenCalledTimes(1);
      });

      act(() => {
        testState.ownerVersion += 1;
        mockConnection.sessionId = 'session-b';
        mockConnection.goalState = goalB;
        rerender({});
      });
      // Session A's dialog must be gone before B's is opened: left open, it
      // re-syncs its textarea from B's objective and the user edits B believing
      // it is still A. (The same-session replacement case, which only the
      // goalId-keyed reset effect covers, is pinned below.)
      expect(document.querySelector('textarea')).toBeNull();
      const editB = container.querySelector<HTMLButtonElement>(
        '[data-testid="goal-status-strip"] button[aria-label="Edit goal"]',
      );
      if (!editB) throw new Error('session B edit control was not rendered');
      act(() => editB.click());
      expect(document.querySelector('textarea')).not.toBeNull();

      await act(async () => {
        if (outcome === 'resolve') pending.resolve({ snapshot: goalA });
        else pending.reject(new Error('session A edit failed'));
        await Promise.resolve();
      });

      expect(document.querySelector('textarea')).not.toBeNull();
      expect(document.querySelector('[role="alert"]')).toBeNull();
      // The stale resolution must not install session A's goal over B's: the
      // strip and the dialog would then describe the wrong session's goal.
      expect(container.textContent).toContain('session B objective');
      expect(container.textContent).not.toContain('session A objective');
      expect(
        document.querySelector<HTMLTextAreaElement>('textarea')?.value,
      ).toBe('session B objective');
    },
  );

  it('keeps a Goal control busy latch owned by its own session', async () => {
    // Session A's control settles after the user moved to B. Releasing the
    // latch unconditionally re-enables B's strip mid-flight, and a second click
    // dispatches a duplicate control that dies in the daemon's CAS.
    const goalA = activeGoalSnapshot('goal A', 5);
    const goalB = {
      ...activeGoalSnapshot('goal B', 1),
      goal: {
        ...activeGoalSnapshot('goal B', 1).goal!,
        goalId: 'goal-b',
      },
    };
    const pendingA = deferred<{ snapshot: typeof goalA }>();
    const pendingB = deferred<{ snapshot: typeof goalB }>();
    mockConnection.goalState = goalA;
    mockSessionActions.getGoal
      .mockReturnValueOnce(pendingA.promise)
      .mockReturnValueOnce(pendingB.promise);
    const { container, rerender } = renderApp();
    await flush();

    const pauseA = container.querySelector<HTMLButtonElement>(
      '[data-testid="goal-status-strip"] button[aria-label="Pause goal"]',
    );
    if (!pauseA) throw new Error('session A pause control was not rendered');
    act(() => pauseA.click());

    act(() => {
      testState.ownerVersion += 1;
      mockConnection.sessionId = 'session-b';
      mockConnection.goalState = goalB;
      rerender({});
    });
    const pauseB = container.querySelector<HTMLButtonElement>(
      '[data-testid="goal-status-strip"] button[aria-label="Pause goal"]',
    );
    if (!pauseB) throw new Error('session B pause control was not rendered');
    act(() => pauseB.click());
    expect(
      container.querySelector<HTMLButtonElement>(
        '[data-testid="goal-status-strip"] button[aria-label="Pause goal"]',
      )?.disabled,
    ).toBe(true);

    await act(async () => {
      pendingA.resolve({ snapshot: goalA });
      await flush();
    });

    expect(
      container.querySelector<HTMLButtonElement>(
        '[data-testid="goal-status-strip"] button[aria-label="Pause goal"]',
      )?.disabled,
    ).toBe(true);

    await act(async () => {
      pendingB.resolve({ snapshot: goalB });
      await flush();
    });
  });

  it('keeps the busy latch when an allocated-session create settles late', async () => {
    // `createGoalForAllocatedSession` shares the latch with `controlCurrentGoal`
    // but used to release it unconditionally, so a create that settles after
    // the user moved on re-enabled the strip under the new session's control.
    const created = activeGoalSnapshot('first objective');
    const goalB = activeGoalSnapshot('goal B', 1);
    mockConnection.sessionId = undefined;
    mockSessionActions.createSession.mockResolvedValueOnce({
      sessionId: 'session-created',
    });
    const pendingCreate = deferred<{ snapshot: typeof created }>();
    const pendingPause = deferred<{ snapshot: typeof goalB }>();
    mockWorkspaceActions.controlGoal.mockReturnValueOnce(pendingCreate.promise);
    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = '/goal first objective';
    await clickSubmit(container);
    await vi.waitFor(() => {
      expect(mockWorkspaceActions.controlGoal).toHaveBeenCalledTimes(1);
    });

    // The user leaves for a session that already has a Goal and pauses it.
    mockSessionActions.getGoal.mockReturnValueOnce(pendingPause.promise);
    act(() => {
      testState.ownerVersion += 1;
      mockConnection.sessionId = 'session-b';
      mockConnection.goalState = goalB;
      rerender({});
    });
    const pause = container.querySelector<HTMLButtonElement>(
      '[data-testid="goal-status-strip"] button[aria-label="Pause goal"]',
    );
    if (!pause) throw new Error('session B pause control was not rendered');
    act(() => pause.click());
    expect(
      container.querySelector<HTMLButtonElement>(
        '[data-testid="goal-status-strip"] button[aria-label="Pause goal"]',
      )?.disabled,
    ).toBe(true);

    await act(async () => {
      pendingCreate.resolve({ snapshot: created });
      await flush();
    });

    expect(
      container.querySelector<HTMLButtonElement>(
        '[data-testid="goal-status-strip"] button[aria-label="Pause goal"]',
      )?.disabled,
    ).toBe(true);

    await act(async () => {
      pendingPause.resolve({ snapshot: goalB });
      await flush();
    });
  });

  it('closes the Goal edit dialog when the same session replaces its goal', async () => {
    // Only the goalId-keyed reset effect can close it here — the session key is
    // unchanged — and an open dialog would re-sync its textarea to the new
    // goal's objective while the user believes they are editing the old one.
    const goalA = activeGoalSnapshot('goal A', 5);
    const goalB = {
      ...activeGoalSnapshot('goal B', 1),
      goal: {
        ...activeGoalSnapshot('goal B', 1).goal!,
        goalId: 'goal-b',
      },
    };
    mockConnection.goalState = goalA;
    mockSessionActions.getGoal.mockResolvedValue({ snapshot: goalA });
    const { container, rerender } = renderApp();
    await flush();

    const edit = container.querySelector<HTMLButtonElement>(
      '[data-testid="goal-status-strip"] button[aria-label="Edit goal"]',
    );
    if (!edit) throw new Error('edit control was not rendered');
    act(() => edit.click());
    expect(document.querySelector('textarea')).not.toBeNull();

    act(() => {
      mockConnection.goalState = goalB;
      rerender({});
    });

    expect(document.querySelector('textarea')).toBeNull();
  });

  it('rejects a Goal edit when the same session replaces the goal', async () => {
    const goalA = activeGoalSnapshot('goal A', 5);
    const goalB = {
      ...activeGoalSnapshot('goal B', 1),
      goal: {
        ...activeGoalSnapshot('goal B', 1).goal!,
        goalId: 'goal-b',
      },
    };
    const pendingGoal = deferred<{ snapshot: typeof goalB }>();
    mockConnection.goalState = goalA;
    mockSessionActions.getGoal.mockReturnValueOnce(pendingGoal.promise);
    const { container, rerender } = renderApp();
    await flush();

    const edit = container.querySelector<HTMLButtonElement>(
      '[data-testid="goal-status-strip"] button[aria-label="Edit goal"]',
    );
    if (!edit) throw new Error('edit control was not rendered');
    act(() => edit.click());
    const save = [
      ...document.querySelectorAll<HTMLButtonElement>('button'),
    ].find((button) => button.textContent === 'Save');
    if (!save) throw new Error('save control was not rendered');
    act(() => save.click());
    act(() => {
      mockConnection.goalState = goalB;
      rerender({});
    });
    await act(async () => pendingGoal.resolve({ snapshot: goalB }));

    expect(mockSessionActions.controlGoal).not.toHaveBeenCalled();
  });

  it('keeps the Goals page open when canonical creation is rejected', async () => {
    const { container } = renderApp();
    await flush();

    testState.prompt = '/goal';
    await clickSubmit(container);
    await flush();

    const onCreateGoal = testState.latestGoalsProps?.onCreateGoal;
    if (!onCreateGoal) throw new Error('onCreateGoal was not captured');
    mockSessionActions.controlGoal.mockRejectedValueOnce(
      new Error('daemon says no'),
    );

    await act(async () => {
      await expect(onCreateGoal('all tests pass')).rejects.toThrow(
        'daemon says no',
      );
    });

    expect(
      container.querySelector('[data-testid="goals-page"]'),
    ).not.toBeNull();
  });

  it('reuses the empty session left by a rejected canonical creation', async () => {
    const { container } = renderApp();
    await flush();

    testState.prompt = '/goal';
    await clickSubmit(container);
    await flush();

    const onCreateGoal = testState.latestGoalsProps?.onCreateGoal;
    if (!onCreateGoal) throw new Error('onCreateGoal was not captured');
    mockSessionActions.clearSession.mockClear();
    mockSessionActions.controlGoal.mockRejectedValueOnce(
      new Error('daemon says no'),
    );

    await act(async () => {
      await expect(onCreateGoal('all tests pass')).rejects.toThrow(
        'daemon says no',
      );
    });
    expect(mockSessionActions.clearSession).toHaveBeenCalledTimes(1);

    await act(async () => {
      await onCreateGoal('all tests pass');
    });

    expect(mockSessionActions.clearSession).toHaveBeenCalledTimes(1);
    expect(mockSessionActions.controlGoal).toHaveBeenLastCalledWith({
      action: 'create',
      objective: 'all tests pass',
    });
  });

  it('forgets a rejected goal session after leaving the Goals page', async () => {
    const pendingCreate = deferred<{
      snapshot: ReturnType<typeof activeGoalSnapshot>;
    }>();
    const { container } = renderApp();
    await flush();

    testState.prompt = '/goal';
    await clickSubmit(container);
    await flush();
    const onCreateGoal = testState.latestGoalsProps?.onCreateGoal;
    if (!onCreateGoal) throw new Error('onCreateGoal was not captured');
    mockSessionActions.clearSession.mockClear();
    mockSessionActions.controlGoal.mockReturnValueOnce(pendingCreate.promise);

    let firstCreate!: Promise<void>;
    act(() => {
      firstCreate = onCreateGoal('all tests pass');
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.controlGoal).toHaveBeenCalledOnce();
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="goals-page"] button')
        ?.click();
    });
    await flush();
    expect(container.querySelector('[data-testid="goals-page"]')).toBeNull();
    pendingCreate.reject(new Error('daemon says no'));
    await act(async () => {
      await expect(firstCreate).rejects.toThrow('daemon says no');
    });

    testState.prompt = '/goal';
    await clickSubmit(container);
    await flush();
    const retryCreate = testState.latestGoalsProps?.onCreateGoal;
    if (!retryCreate) throw new Error('onCreateGoal was not recaptured');
    await act(async () => {
      await retryCreate('all tests pass');
    });

    expect(mockSessionActions.clearSession).toHaveBeenCalledTimes(2);
  });

  it('forgets a stranded session recorded before the user leaves the page', async () => {
    // Reject FIRST, leave the page second: the `[mainView]` cleanup effect is
    // the only thing that forgets the stranded session in that order, and
    // without it a later create reuses a session the user has since turned into
    // a real conversation.
    const { container } = renderApp();
    await flush();

    testState.prompt = '/goal';
    await clickSubmit(container);
    await flush();
    const onCreateGoal = testState.latestGoalsProps?.onCreateGoal;
    if (!onCreateGoal) throw new Error('onCreateGoal was not captured');
    mockSessionActions.clearSession.mockClear();
    mockSessionActions.controlGoal.mockRejectedValueOnce(
      new Error('daemon says no'),
    );

    await act(async () => {
      await expect(onCreateGoal('all tests pass')).rejects.toThrow(
        'daemon says no',
      );
    });
    expect(mockSessionActions.clearSession).toHaveBeenCalledTimes(1);

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="goals-page"] button')
        ?.click();
    });
    await flush();

    testState.prompt = '/goal';
    await clickSubmit(container);
    await flush();
    const retryCreate = testState.latestGoalsProps?.onCreateGoal;
    if (!retryCreate) throw new Error('onCreateGoal was not recaptured');
    await act(async () => {
      await retryCreate('all tests pass');
    });

    expect(mockSessionActions.clearSession).toHaveBeenCalledTimes(2);
  });

  it('starts a fresh session for a goal created after a successful one', async () => {
    // A failed create records its session so the retry can reuse it. The
    // success path has to forget it again — otherwise the NEXT create reuses
    // the session the running Goal now owns and degrades into a CAS replace
    // against it.
    const { container } = renderApp();
    await flush();

    testState.prompt = '/goal';
    await clickSubmit(container);
    await flush();
    const onCreateGoal = testState.latestGoalsProps?.onCreateGoal;
    if (!onCreateGoal) throw new Error('onCreateGoal was not captured');
    mockSessionActions.clearSession.mockClear();
    mockSessionActions.controlGoal.mockRejectedValueOnce(
      new Error('daemon says no'),
    );

    await act(async () => {
      await expect(onCreateGoal('all tests pass')).rejects.toThrow(
        'daemon says no',
      );
    });
    expect(mockSessionActions.clearSession).toHaveBeenCalledTimes(1);

    // The retry reuses the stranded session rather than piling up a blank one.
    mockSessionActions.controlGoal.mockResolvedValue({
      snapshot: activeGoalSnapshot('all tests pass'),
    });
    await act(async () => {
      await onCreateGoal('all tests pass');
    });
    expect(mockSessionActions.clearSession).toHaveBeenCalledTimes(1);

    testState.prompt = '/goal';
    await clickSubmit(container);
    await flush();
    const nextCreate = testState.latestGoalsProps?.onCreateGoal;
    if (!nextCreate) throw new Error('onCreateGoal was not recaptured');
    await act(async () => {
      await nextCreate('and lint is clean');
    });

    expect(mockSessionActions.clearSession).toHaveBeenCalledTimes(2);
  });

  it('does not reuse a session selected while goal creation is in flight', async () => {
    const pendingCreate = deferred<{
      snapshot: ReturnType<typeof activeGoalSnapshot>;
    }>();
    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = '/goal';
    await clickSubmit(container);
    await flush();

    const onCreateGoal = testState.latestGoalsProps?.onCreateGoal;
    if (!onCreateGoal) throw new Error('onCreateGoal was not captured');
    mockSessionActions.clearSession.mockClear();
    mockSessionActions.controlGoal.mockReturnValueOnce(pendingCreate.promise);

    let firstCreate!: Promise<void>;
    act(() => {
      firstCreate = onCreateGoal('all tests pass');
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.controlGoal).toHaveBeenCalledTimes(1);
    });

    act(() => {
      testState.ownerVersion += 1;
      mockConnection.sessionId = 'conversation-session';
      rerender({});
    });
    pendingCreate.reject(new Error('daemon says no'));
    await act(async () => {
      await expect(firstCreate).rejects.toThrow('daemon says no');
    });

    const retryCreate = testState.latestGoalsProps?.onCreateGoal;
    if (!retryCreate) throw new Error('onCreateGoal was not recaptured');
    mockSessionActions.controlGoal.mockResolvedValueOnce({
      snapshot: activeGoalSnapshot('all tests pass'),
    });
    await act(async () => {
      await retryCreate('all tests pass');
    });

    expect(mockSessionActions.clearSession).toHaveBeenCalledTimes(2);
  });

  it('locks goal controls while the current snapshot refresh is in flight', async () => {
    const current = activeGoalSnapshot('ship it', 5);
    const pendingGoal = deferred<{ snapshot: typeof current }>();
    mockConnection.goalState = current;
    mockSessionActions.getGoal.mockReturnValueOnce(pendingGoal.promise);
    mockSessionActions.controlGoal.mockResolvedValueOnce({ snapshot: current });
    const { container } = renderApp();
    await flush();

    const pause = container.querySelector<HTMLButtonElement>(
      '[data-testid="goal-status-strip"] button[aria-label="Pause goal"]',
    );
    if (!pause) throw new Error('pause control was not rendered');
    act(() => pause.click());

    expect(pause.disabled).toBe(true);
    act(() => pause.click());
    expect(mockSessionActions.getGoal).toHaveBeenCalledTimes(1);

    await act(async () => pendingGoal.resolve({ snapshot: current }));
    await vi.waitFor(() => {
      expect(mockSessionActions.controlGoal).toHaveBeenCalledTimes(1);
    });
  });

  it('does not dispatch a Goal control after the session changes during refresh', async () => {
    const current = activeGoalSnapshot('ship it', 5);
    const pendingGoal = deferred<{ snapshot: typeof current }>();
    mockConnection.goalState = current;
    mockSessionActions.getGoal.mockReturnValueOnce(pendingGoal.promise);
    const { container, rerender } = renderApp();
    await flush();

    const pause = container.querySelector<HTMLButtonElement>(
      '[data-testid="goal-status-strip"] button[aria-label="Pause goal"]',
    );
    if (!pause) throw new Error('pause control was not rendered');
    act(() => pause.click());
    act(() => {
      testState.ownerVersion += 1;
      mockConnection.sessionId = 'session-b';
      rerender({});
    });
    await act(async () => pendingGoal.resolve({ snapshot: current }));

    expect(mockSessionActions.controlGoal).not.toHaveBeenCalled();
  });

  it('releases Goal control busy state after a same-session reattach', async () => {
    const current = activeGoalSnapshot('ship it', 5);
    const pendingControl = deferred<{ snapshot: typeof current }>();
    mockConnection.goalState = current;
    mockSessionActions.getGoal.mockResolvedValue({ snapshot: current });
    mockSessionActions.controlGoal.mockReturnValueOnce(pendingControl.promise);
    const { container, rerender } = renderApp();
    await flush();

    const pause = container.querySelector<HTMLButtonElement>(
      '[data-testid="goal-status-strip"] button[aria-label="Pause goal"]',
    );
    if (!pause) throw new Error('pause control was not rendered');
    act(() => pause.click());
    await vi.waitFor(() =>
      expect(mockSessionActions.controlGoal).toHaveBeenCalledOnce(),
    );
    act(() => {
      testState.ownerVersion += 1;
      rerender({});
    });
    await act(async () => pendingControl.resolve({ snapshot: current }));

    expect(
      container.querySelector<HTMLButtonElement>(
        '[data-testid="goal-status-strip"] button[aria-label="Pause goal"]',
      )?.disabled,
    ).toBe(false);
  });

  it('reports an edit failure after the edited Goal disappears', async () => {
    const current = activeGoalSnapshot('ship it', 5);
    const pendingGoal = deferred<{
      snapshot: { v: 2; activity: 'idle'; goal: null };
    }>();
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    mockConnection.goalState = current;
    mockSessionActions.getGoal.mockReturnValueOnce(pendingGoal.promise);
    const { container, rerender } = renderApp();
    await flush();

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="goal-status-strip"] button[aria-label="Edit goal"]',
        )
        ?.click();
    });
    const save = [
      ...document.querySelectorAll<HTMLButtonElement>('button'),
    ].find((button) => button.textContent === 'Save');
    if (!save) throw new Error('save control was not rendered');
    act(() => save.click());
    act(() => {
      mockConnection.goalState = { v: 2, activity: 'idle', goal: null };
      rerender({});
    });
    await act(async () =>
      pendingGoal.resolve({
        snapshot: { v: 2, activity: 'idle', goal: null },
      }),
    );

    expect(consoleError).toHaveBeenCalledWith(
      '[web-shell]',
      expect.stringContaining('goal'),
      expect.any(Error),
    );
    consoleError.mockRestore();
  });

  it("opens a goal's session in the chat view", async () => {
    // The goal's session transcript IS its history, so the Goals page has to be
    // able to hand off to it. Nothing exercised this wiring before.
    const { container } = renderApp();
    await flush();

    testState.prompt = '/goal';
    await clickSubmit(container);
    await flush();
    expect(
      container.querySelector('[data-testid="goals-page"]'),
    ).not.toBeNull();

    const onOpenSession = testState.latestGoalsProps?.onOpenSession;
    if (!onOpenSession) throw new Error('onOpenSession was not captured');
    mockSessionActions.loadSession.mockClear();

    await act(async () => {
      onOpenSession('goal-session-9');
    });
    await flush();

    // Pin the session id, not the options bag — main added a `{ workspaceCwd }`
    // second argument and will likely keep evolving it; the id is what this test
    // is about.
    expect(mockSessionActions.loadSession.mock.calls[0][0]).toBe(
      'goal-session-9',
    );
    // It must leave the Goals page, or the user loads a transcript they cannot see.
    expect(container.querySelector('[data-testid="goals-page"]')).toBeNull();
  });

  it("opens a goal's session in the goal's own workspace context", async () => {
    // The dialog tags each goal with its workspace cwd; dropping the second
    // argument here would load a secondary goal's transcript in the previously
    // selected workspace, landing follow-up prompts in the wrong project.
    const { container } = renderApp();
    await flush();

    testState.prompt = '/goal';
    await clickSubmit(container);
    await flush();

    const onOpenSession = testState.latestGoalsProps?.onOpenSession;
    if (!onOpenSession) throw new Error('onOpenSession was not captured');
    mockSessionActions.loadSession.mockClear();

    await act(async () => {
      onOpenSession('goal-session-9', '/tmp/secondary-workspace');
    });
    await flush();

    expect(mockSessionActions.loadSession.mock.calls[0][0]).toBe(
      'goal-session-9',
    );
    expect(mockSessionActions.loadSession.mock.calls[0][1]).toMatchObject({
      workspaceCwd: '/tmp/secondary-workspace',
    });
  });

  it("reports a failure to open a goal's session instead of swallowing it", async () => {
    const { container } = renderApp();
    await flush();

    testState.prompt = '/goal';
    await clickSubmit(container);
    await flush();

    const onOpenSession = testState.latestGoalsProps?.onOpenSession;
    if (!onOpenSession) throw new Error('onOpenSession was not captured');
    mockSessionActions.loadSession.mockRejectedValueOnce(
      new Error('session is gone'),
    );
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});

    await act(async () => {
      onOpenSession('goal-session-9');
    });
    await flush();

    // `loadSidebarSession` rethrows, so the handler's own `.catch` is the only
    // thing standing between a dead session and an unhandled rejection. It has
    // to route the failure to `reportError` (console + toast), not swallow it.
    expect(consoleError).toHaveBeenCalledWith(
      '[web-shell]',
      expect.stringContaining('session is gone'),
      expect.anything(),
    );
    consoleError.mockRestore();
  });

  it('does not drop the goal into the current session when the new session fails', async () => {
    const { container } = renderApp();
    await flush();

    testState.prompt = '/goal';
    await clickSubmit(container);
    await flush();

    const onCreateGoal = testState.latestGoalsProps?.onCreateGoal;
    if (!onCreateGoal) throw new Error('onCreateGoal was not captured');
    mockSessionActions.clearSession.mockRejectedValueOnce(
      new Error('daemon unreachable'),
    );
    mockSessionActions.controlGoal.mockClear();

    await act(async () => {
      await onCreateGoal('all tests pass');
    });

    expect(mockSessionActions.controlGoal).not.toHaveBeenCalled();
  });
});

describe('App workflow history entry', () => {
  it('keeps an opened tasks panel on the workflow-aware endpoint', async () => {
    mockConnection.supportedCommands = { workflowsEnabled: true };
    renderApp();
    await flush();

    await act(async () => {
      testState.latestTaskChipsOnSelectTask?.(unlinkedWorkflowTask, true);
      await Promise.resolve();
    });
    await flush();

    expect(testState.latestTasksStatusProps?.includeWorkflows).toBe(true);
  });

  it('refreshes background-task polling when a task-dialog workflow starts', async () => {
    mockConnection.supportedCommands = { workflowsEnabled: true };
    renderApp();
    await flush();

    await act(async () => {
      testState.latestTaskChipsOnSelectTask?.(unlinkedWorkflowTask, true);
      await Promise.resolve();
    });
    await flush();

    expect(testState.latestBackgroundTasksRefreshTrigger).toBe(0);
    act(() => testState.latestTasksStatusProps?.onWorkflowRunStarted?.());
    expect(testState.latestBackgroundTasksRefreshTrigger).toBe(1);
  });

  it('refreshes background-task polling when a saved workflow starts', async () => {
    mockConnection.supportedCommands = { workflowsEnabled: true };
    const { container } = renderApp();
    await flush();

    testState.prompt = '/workflows';
    await clickSubmit(container);
    await flush();

    expect(testState.latestBackgroundTasksRefreshTrigger).toBe(0);
    act(() => testState.latestWorkflowRunsProps?.onWorkflowRunStarted?.());
    expect(testState.latestBackgroundTasksRefreshTrigger).toBe(1);
  });

  it('starts a fresh workflow-creation chat from the runs page', async () => {
    mockConnection.supportedCommands = { workflowsEnabled: true };
    const { container } = renderApp();
    await flush();

    testState.prompt = '/workflows';
    await clickSubmit(container);
    await flush();

    const onCreateViaChat = testState.latestWorkflowRunsProps?.onCreateViaChat;
    if (!onCreateViaChat) throw new Error('onCreateViaChat was not captured');
    mockSessionActions.clearSession.mockClear();
    editorInsertText.mockClear();

    await act(async () => onCreateViaChat());
    await flush();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(mockSessionActions.clearSession).toHaveBeenCalledTimes(1);
    expect(editorInsertText).toHaveBeenCalledWith('/workflow-creator ', {
      mode: 'replace',
    });
  });

  it('does not prime the current chat when workflow session creation fails', async () => {
    mockConnection.supportedCommands = { workflowsEnabled: true };
    const { container } = renderApp();
    await flush();

    testState.prompt = '/workflows';
    await clickSubmit(container);
    await flush();

    const onCreateViaChat = testState.latestWorkflowRunsProps?.onCreateViaChat;
    if (!onCreateViaChat) throw new Error('onCreateViaChat was not captured');
    mockSessionActions.clearSession.mockRejectedValueOnce(new Error('boom'));
    editorInsertText.mockClear();

    await act(async () => onCreateViaChat());
    await flush();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(editorInsertText).not.toHaveBeenCalled();
  });

  it('opens workflows from a session-less enabled workspace', async () => {
    mockConnection.sessionId = undefined;
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      workspaces: [
        {
          id: 'primary',
          cwd: '/workspace',
          primary: true,
          workflowsEnabled: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    mockConnection.supportedCommands = { workflowsEnabled: false };

    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = '/workflows';
    await clickSubmit(container);
    await flush();
    expect(
      container.querySelector('[data-testid="workflow-runs-page"]'),
    ).not.toBeNull();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();

    mockConnection.sessionId = 'session-1';
    mockConnection.workspaceCwd = '/workspace';
    mockConnection.supportedCommands = { workflowsEnabled: false };
    rerender();
    await flush();
    expect(
      container.querySelector('[data-testid="workflow-runs-page"]'),
    ).toBeNull();
  });

  it('opens the workflow runs page for a bare /workflows command', async () => {
    mockConnection.supportedCommands = { workflowsEnabled: true };
    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = '/workflows';
    await clickSubmit(container);
    await flush();

    expect(
      container.querySelector('[data-testid="workflow-runs-page"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="workflow-runs-content"]'),
    ).not.toBeNull();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();

    mockConnection.supportedCommands = { workflowsEnabled: false };
    rerender();
    await flush();
    expect(
      container.querySelector('[data-testid="workflow-runs-page"]'),
    ).toBeNull();
  });

  it('forwards /workflows in a non-workspace session', async () => {
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.supportedCommands = { workflowsEnabled: true };
    const { container } = renderApp();
    await flush();

    testState.prompt = '/workflows';
    await clickSubmit(container);
    await flush();

    expect(
      container.querySelector('[data-testid="workflow-runs-page"]'),
    ).toBeNull();
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      '/workflows',
      expect.any(Object),
    );
  });

  it('does not expose the local workflow page when workflows are disabled', async () => {
    const { container } = renderApp();
    await flush();

    expect(
      container.querySelector('button[aria-label="Workflows"]'),
    ).toBeNull();
    testState.prompt = '/workflows';
    await clickSubmit(container);
    await flush();

    expect(
      container.querySelector('[data-testid="workflow-runs-page"]'),
    ).toBeNull();
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      '/workflows',
      expect.any(Object),
    );
  });
});

it('gates the scheduled-task entry on the host environment section with live data', async () => {
  testState.messages = [
    {
      id: 'scheduled-config-activity',
      role: 'tool_group',
      tools: [
        {
          callId: 'scheduled-config-create',
          toolName: 'cron_create',
          status: 'completed',
          args: {
            cron: '*/5 * * * *',
            prompt: 'Check the release pipeline',
            recurring: true,
          },
          rawOutput: {
            returnDisplay: 'Created scheduled task (id: cron-config-visible)',
          },
        },
      ],
    },
  ];
  testState.sessionScheduledTasks = [
    {
      id: 'cron-config-visible',
      source: 'cron',
      cronExpr: '*/5 * * * *',
      prompt: 'Check the release pipeline',
      recurring: true,
      enabled: true,
      createdAt: 1_000,
      expiresAt: null,
      lastFiredAt: null,
      nextRunAt: Date.now() + 60_000,
    },
  ];

  const excludedHeader = vi.fn(() => null);
  const excluded = renderApp({
    environmentPanel: { items: ['environment'] },
    renderChatHeader: excludedHeader,
  });
  await vi.waitFor(async () => {
    await flush();
    expect(
      excludedHeader.mock.calls.some(
        ([props]) => props.scheduledTaskCount === 1,
      ),
    ).toBe(true);
  });
  expect(
    excludedHeader.mock.lastCall?.[0].onOpenScheduledTasks,
  ).toBeUndefined();
  excluded.unmount();

  const includedHeader = vi.fn(() => null);
  const included = renderApp({
    environmentPanel: { items: ['scheduledTasks'] },
    renderChatHeader: includedHeader,
  });
  await vi.waitFor(async () => {
    await flush();
    expect(
      includedHeader.mock.calls.some(
        ([props]) => props.scheduledTaskCount === 1,
      ),
    ).toBe(true);
  });
  expect(includedHeader.mock.lastCall?.[0].onOpenScheduledTasks).toEqual(
    expect.any(Function),
  );
  await act(async () => {
    includedHeader.mock.lastCall?.[0].onOpenScheduledTasks?.();
  });
  await flush();
  const manageAll = Array.from(
    included.container.querySelectorAll<HTMLButtonElement>('button'),
  ).find((button) => button.textContent === 'Manage all');
  expect(manageAll).toBeDefined();
  await act(async () => {
    manageAll?.click();
  });
  await flush();
  expect(testState.latestScheduledTasksProps).not.toBeNull();
});

it('does not offer an unreachable scheduled-task opener in the cockpit', async () => {
  testState.settings = [sessionWorkflowSetting()];
  testState.messages = [
    {
      id: 'cockpit-scheduled-config-activity',
      role: 'tool_group',
      tools: [
        {
          callId: 'cockpit-scheduled-config-create',
          toolName: 'cron_create',
          status: 'completed',
          args: {
            cron: '*/5 * * * *',
            prompt: 'Check the release pipeline',
            recurring: true,
          },
          rawOutput: {
            returnDisplay:
              'Created scheduled task (id: cockpit-cron-config-visible)',
          },
        },
      ],
    },
  ];
  testState.sessionScheduledTasks = [
    {
      id: 'cockpit-cron-config-visible',
      source: 'cron',
      cronExpr: '*/5 * * * *',
      prompt: 'Check the release pipeline',
      recurring: true,
      enabled: true,
      createdAt: 1_000,
      expiresAt: null,
      lastFiredAt: null,
      nextRunAt: Date.now() + 60_000,
    },
  ];
  window.history.replaceState(null, '', '/');
  const renderChatHeader = vi.fn(() => null);
  const { container } = renderApp({
    environmentPanel: { items: ['scheduledTasks'] },
    renderChatHeader,
  });
  await flush();
  await act(async () => {
    renderChatHeader.mock.lastCall?.[0].onOpenScheduledTasks?.();
  });
  await vi.waitFor(async () => {
    await flush();
    expect(
      container.querySelector('[data-testid="environment-scheduled-task"]'),
    ).not.toBeNull();
  });
  window.history.pushState(null, '', '/?view=cockpit');
  act(() => window.dispatchEvent(new PopStateEvent('popstate')));
  await flush();
  expect(
    container.querySelector('[data-testid="cockpit-page"]'),
  ).not.toBeNull();
  expect(
    container.querySelector('[data-testid="environment-scheduled-task"]'),
  ).toBeNull();
  expect(
    container.querySelector('[data-web-shell-scheduled-tasks-entry]'),
  ).toBeNull();
});

describe('App manual-run orchestration (scheduled tasks)', () => {
  // Drives App's real runTaskManually / enqueueManualRun / tryFireBoundRun via
  // the onRunPrompt prop the (captured) ScheduledTasksDialog mock receives.
  // Opening the page with /schedule mounts the dialog and captures the handler.
  async function openRunHandler(
    container: HTMLElement,
  ): Promise<
    (
      prompt: string,
      sessionId: string | null,
      workspaceCwd?: string,
      isStale?: () => boolean,
      beforeTaskDispatch?: () => void | Promise<void>,
    ) => Promise<void>
  > {
    mockConnection.goalState ??= {
      v: 2,
      activity: 'idle',
      goal: null,
    };
    testState.prompt = '/schedule';
    await clickSubmit(container);
    await flush();
    const handler = testState.latestScheduledTasksProps?.onRunPrompt;
    if (!handler) throw new Error('onRunPrompt was not captured');
    return handler;
  }

  // Make sendPrompt admit the prompt (fire onAdmitted) then resolve, the normal
  // "daemon accepted it" path.
  const admitOnSend = () =>
    mockSessionActions.sendPrompt.mockImplementation(
      (_text: string, opts?: { onAdmitted?: () => void }) => {
        opts?.onAdmitted?.();
        return Promise.resolve(undefined);
      },
    );

  it('resolves an unbound run once the daemon admits the prompt', async () => {
    admitOnSend();
    const { container } = renderApp();
    await flush();
    const run = await openRunHandler(container);
    await act(async () => {
      await expect(run('do the thing', null)).resolves.toBeUndefined();
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      'do the thing',
      expect.not.objectContaining({ submittedPrompt: expect.anything() }),
    );
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      'do the thing',
      expect.objectContaining({ suppressInputHistory: true }),
    );
  });

  it('preserves the host history opt-out through a manual-run retry', async () => {
    admitOnSend();
    const { container, rerender } = renderApp();
    await flush();
    const run = await openRunHandler(container);
    await act(async () => {
      await expect(run('do the thing', null)).resolves.toBeUndefined();
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenNthCalledWith(
      1,
      'do the thing',
      expect.objectContaining({ suppressInputHistory: true }),
    );

    await act(async () => {
      testState.blocks = [
        { kind: 'error', source: 'turn_error', id: 'scheduled-retry' },
      ];
      rerender();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();
    mockSessionActions.sendPrompt.mockClear();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
      await Promise.resolve();
    });

    expect(mockSessionActions.sendPrompt).toHaveBeenNthCalledWith(
      1,
      'do the thing',
      expect.objectContaining({
        retry: true,
        suppressInputHistory: true,
      }),
    );
  });

  it('preserves the history opt-out after a rejected retry admission', async () => {
    admitOnSend();
    const { container, rerender } = renderApp();
    await flush();
    const run = await openRunHandler(container);
    await act(async () => {
      await run('do the thing', null);
    });
    await act(async () => {
      testState.blocks = [
        { kind: 'error', source: 'turn_error', id: 'scheduled-retry' },
      ];
      rerender();
      await Promise.resolve();
    });

    mockSessionActions.sendPrompt.mockClear();
    mockSessionActions.sendPrompt.mockImplementationOnce((_text, options) => {
      options?.onAdmissionStarted?.();
      return Promise.reject(
        new DaemonHttpError(413, {}, 'Retry rejected before admission'),
      );
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
      await Promise.resolve();
    });
    await vi.waitFor(() =>
      expect(container.querySelector('[data-testid="retry"]')).not.toBeNull(),
    );

    mockSessionActions.sendPrompt.mockClear();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
      await Promise.resolve();
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledExactlyOnceWith(
      'do the thing',
      expect.objectContaining({
        retry: true,
        suppressInputHistory: true,
      }),
    );
  });

  // Admission becomes uncertain after the daemon started handling a retry.
  it('preserves history opt-out on uncertain manual-run admission', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    admitOnSend();
    const { container, rerender } = renderApp();
    await flush();
    const run = await openRunHandler(container);
    await act(async () => {
      await run('do the thing', null);
    });
    await act(async () => {
      testState.blocks = [
        { kind: 'error', source: 'turn_error', id: 'scheduled-retry' },
      ];
      rerender();
      await Promise.resolve();
    });

    mockSessionActions.sendPrompt.mockClear();
    const firstAdmission = deferred<void>();
    mockSessionActions.sendPrompt.mockReturnValueOnce(firstAdmission.promise);
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();
    });
    const firstRetry = mockSessionActions.sendPrompt.mock.calls[0]?.[1];
    expect(firstRetry).toMatchObject({
      retry: true,
      suppressInputHistory: true,
    });
    act(() => firstRetry?.onAdmissionStarted?.());
    await act(async () => {
      firstAdmission.reject(new Error('response lost'));
      await Promise.resolve();
    });
    await flush();
    await vi.waitFor(() =>
      expect(container.querySelector('[data-testid="retry"]')).not.toBeNull(),
    );

    mockSessionActions.sendPrompt.mockClear();
    const restoredAdmission = deferred<void>();
    mockSessionActions.sendPrompt.mockReturnValueOnce(
      restoredAdmission.promise,
    );
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();
    });
    const restoredOptions = mockSessionActions.sendPrompt.mock.calls[0]?.[1];
    expect(restoredOptions?.suppressInputHistory).toBe(true);
    expect(restoredOptions?.idempotencyKey).toEqual(expect.any(String));
    expect(restoredOptions?.idempotencyKey).toBe(firstRetry?.idempotencyKey);
    warn.mockRestore();
  });

  it('restores a cancelled manual-run retry with its history opt-out', async () => {
    admitOnSend();
    mockConnection.sessionId = 'session-1';
    mockConnection.workspaceCwd = '/tmp/project';
    const { container, rerender } = renderApp();
    await flush();
    const run = await openRunHandler(container);
    await act(async () => {
      await run('do the thing', null);
    });
    await act(async () => {
      testState.blocks = [
        {
          kind: 'error',
          source: 'turn_error',
          id: 'scheduled-retry',
          promptId: 'scheduled-prompt',
        },
      ];
      rerender();
      await Promise.resolve();
    });

    let approveRetry!: () => void;
    const onSubmitBefore = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          approveRetry = resolve;
        }),
    );
    mockSessionActions.sendPrompt.mockClear();
    rerender({ onSubmitBefore });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
      await Promise.resolve();
    });
    expect(onSubmitBefore).toHaveBeenCalledOnce();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();

    act(() => {
      mockConnection.loadingTranscript = true;
      rerender({ onSubmitBefore });
    });
    act(() => {
      mockConnection.workspaceCwd = '/tmp/project-2';
      testState.blocks = [];
      testState.ownerVersion += 1;
      mockConnection.loadingTranscript = false;
      rerender({ onSubmitBefore });
    });
    await act(async () => {
      approveRetry();
      await Promise.resolve();
    });
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();

    act(() => {
      mockConnection.workspaceCwd = '/tmp/project';
      testState.blocks = [
        {
          kind: 'error',
          source: 'turn_error',
          id: 'scheduled-retry',
          promptId: 'scheduled-prompt',
        },
      ];
      testState.ownerVersion += 1;
      rerender();
    });
    await flush();
    expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();
    rerender({ onSubmitBefore: vi.fn().mockResolvedValue(undefined) });
    mockSessionActions.sendPrompt.mockClear();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
      await Promise.resolve();
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledExactlyOnceWith(
      'do the thing',
      expect.objectContaining({
        retry: true,
        suppressInputHistory: true,
      }),
    );
  });

  it('rejects an unbound run that settles without admitting (cancel path)', async () => {
    // Default sendPrompt resolves WITHOUT onAdmitted → onSubmitBefore cancel /
    // never reached the session: the caller must skip recording a run.
    const { container } = renderApp();
    await flush();
    const run = await openRunHandler(container);
    await act(async () => {
      await expect(run('do the thing', null)).rejects.toThrow(
        /cancelled before it started/,
      );
    });
  });

  it('rejects an unbound run when the send throws before admission', async () => {
    mockSessionActions.sendPrompt.mockRejectedValue(new Error('daemon boom'));
    const { container } = renderApp();
    await flush();
    const run = await openRunHandler(container);
    await act(async () => {
      await expect(run('do the thing', null)).rejects.toThrow('daemon boom');
    });
  });

  it('rejects an unbound run before admission while Goal is active', async () => {
    mockConnection.goalState = activeGoalSnapshot('keep working');
    const { container } = renderApp();
    await flush();
    const run = await openRunHandler(container);

    await act(async () => {
      await expect(run('do the thing', null)).rejects.toThrow(/Goal is active/);
    });
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });

  it('rejects an unbound run while Goal state is hydrating', async () => {
    mockConnection.goalState = undefined;
    const { container } = renderApp();
    await flush();
    const run = await openRunHandler(container);
    mockConnection.goalState = undefined;

    await act(async () => {
      await expect(run('do the thing', null)).rejects.toThrow(/Goal is active/);
    });
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });

  it('starts an unbound manual run when no session is attached yet', async () => {
    // Session-less means no Goal can exist and `sendPrompt` allocates a session
    // itself, so gating the run on an unknown Goal state here would make every
    // Run now on a fresh workspace fail.
    admitOnSend();
    const { container, rerender } = renderApp();
    await flush();
    const run = await openRunHandler(container);
    act(() => {
      mockConnection.sessionId = undefined;
      mockConnection.goalState = undefined;
      rerender({});
    });

    await act(async () => {
      await expect(run('do the thing', null)).resolves.toBeUndefined();
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalled();
  });

  it('waits for bound-session Goal hydration before admitting a run', async () => {
    const { container, rerender } = renderApp();
    await flush();
    const run = await openRunHandler(container);
    act(() => {
      mockConnection.goalState = undefined;
      rerender({});
    });

    let runError: unknown;
    act(() => {
      void run('do the thing', 'session-1').catch((error) => {
        runError = error;
      });
    });
    await flush();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();

    act(() => {
      mockConnection.goalState = activeGoalSnapshot('keep working');
      rerender({});
    });
    await vi.waitFor(() => {
      expect((runError as Error | undefined)?.message).toMatch(
        /Goal is active/,
      );
    });
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });

  it('fires a bound run immediately when its session is already active', async () => {
    admitOnSend();
    const { container } = renderApp();
    await flush();
    const run = await openRunHandler(container);
    // session-1 is the current, fully-loaded session, so tryFireBoundRun fires
    // right after loadSidebarSession without waiting on a dep-change effect.
    await act(async () => {
      await expect(run('do the thing', 'session-1')).resolves.toBeUndefined();
    });
    expect(mockSessionActions.loadSession).toHaveBeenCalledWith('session-1', {
      workspaceCwd: undefined,
    });
  });

  it.each([{ deleted: true }, { deleted: false }])(
    'R21 scheduling replay checks confirmed deletion ($deleted)',
    async ({ deleted }) => {
      admitOnSend();
      const restore = deferred<void>();
      const { container, rerender } = renderApp();
      await flush();
      const run = await openRunHandler(container);
      mockSessionActions.loadSession.mockImplementationOnce(async () => {
        mockConnection.sessionId = 'bound-session';
        mockConnection.catchingUp = true;
        await restore.promise;
      });
      let stale = false;
      let runError: unknown;
      let runRecordings = 0;

      act(() => {
        void run('do the thing', 'bound-session', undefined, () => stale).then(
          () => {
            runRecordings += 1;
          },
          (error) => {
            runError = error;
          },
        );
      });
      await flush();
      stale = deleted;
      await act(async () => {
        mockConnection.catchingUp = false;
        rerender({});
        restore.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      if (deleted) {
        expect((runError as Error | undefined)?.name).toBe('AbortError');
        expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
        expect(runRecordings).toBe(0);
      } else {
        expect(runError).toBeUndefined();
        expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
        expect(runRecordings).toBe(1);
      }
    },
  );

  it.each([
    {
      title: 'A-B-A navigation',
      steps: [
        {
          sessionId: 'other-session',
          workspaceCwd: '/repo/owner',
          catchingUp: true,
        },
        {
          sessionId: 'bound-session',
          workspaceCwd: '/repo/owner',
          catchingUp: false,
        },
      ],
    },
    {
      title: 'a workspace change',
      steps: [
        {
          sessionId: 'bound-session',
          workspaceCwd: '/repo/other',
          catchingUp: false,
        },
      ],
    },
  ])(
    'cancels a first binding during $title before restore',
    async ({ steps }) => {
      const restore = deferred<void>();
      const { container, rerender } = renderApp();
      await flush();
      const run = await openRunHandler(container);
      mockSessionActions.loadSession.mockImplementationOnce(
        async () => restore.promise,
      );
      let runError: unknown;
      act(() => {
        void run('do the thing', 'bound-session', '/repo/owner').catch(
          (error) => {
            runError = error;
          },
        );
      });
      await flush();

      for (const step of steps) {
        testState.ownerVersion += 1;
        await act(async () => {
          mockConnection.sessionId = step.sessionId;
          mockConnection.workspaceCwd = step.workspaceCwd;
          mockConnection.catchingUp = step.catchingUp;
          rerender({});
          await Promise.resolve();
        });
      }
      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
      await act(async () => {
        restore.resolve();
        await Promise.resolve();
      });

      await vi.waitFor(() => {
        expect((runError as Error | undefined)?.name).toBe('AbortError');
      });
      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    },
  );

  it('reads the latest runtime during an incomplete first restore', async () => {
    const restore = deferred<void>();
    const { container, rerender } = renderApp();
    await flush();
    const run = await openRunHandler(container);
    mockSessionActions.loadSession.mockImplementationOnce(
      async () => restore.promise,
    );
    let runError: unknown;
    let records = 0;
    act(() => {
      void run('do the thing', 'bound-session', '/repo/owner').then(
        () => {
          records += 1;
        },
        (error) => {
          runError = error;
        },
      );
    });
    await flush();

    await act(async () => {
      testState.workspaceRuntime = {
        ...mockWorkspace,
        client: Object.create(mockWorkspace.client) as never,
      };
      mockConnection.sessionId = 'bound-session';
      mockConnection.workspaceCwd = '/repo/owner';
      mockConnection.catchingUp = false;
      rerender({});
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect((runError as Error | undefined)?.name).toBe('AbortError');
    });
    expect(isScheduledTaskCancellation(runError)).toBe(true);
    expect(records).toBe(0);
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    await act(async () => {
      restore.resolve();
      await Promise.resolve();
    });
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });

  it.each([
    {
      nextSessionId: 'bound-session',
      nextWorkspaceCwd: '/repo/owner',
      admitted: true,
    },
    {
      nextSessionId: 'other-session',
      nextWorkspaceCwd: '/repo/owner',
      admitted: false,
    },
    {
      nextSessionId: 'bound-session',
      nextWorkspaceCwd: '/repo/other',
      admitted: false,
    },
    {
      nextSessionId: 'bound-session',
      nextWorkspaceCwd: '/repo/owner',
      viaOtherSession: true,
      admitted: false,
    },
    {
      nextSessionId: 'bound-session',
      nextWorkspaceCwd: '/repo/owner',
      runtimeChanged: true,
      admitted: false,
    },
    {
      nextSessionId: 'bound-session',
      nextWorkspaceCwd: '/repo/owner',
      runtimeChanged: true,
      replaceOwner: false,
      admitted: false,
    },
  ])(
    'follows a re-attached SDK owner only within the original session/workspace ($admitted)',
    async ({
      nextSessionId,
      nextWorkspaceCwd,
      viaOtherSession,
      runtimeChanged,
      replaceOwner,
      admitted,
    }) => {
      admitOnSend();
      const restore = deferred<void>();
      const { container, rerender } = renderApp();
      await flush();
      const run = await openRunHandler(container);
      mockSessionActions.loadSession.mockImplementationOnce(async () => {
        mockConnection.sessionId = 'bound-session';
        mockConnection.workspaceCwd = '/repo/owner';
        mockConnection.catchingUp = true;
        await restore.promise;
      });
      let runError: unknown;
      let runRecordings = 0;

      act(() => {
        void run(
          'do the thing',
          'bound-session',
          '/repo/owner',
          () => false,
        ).then(
          () => {
            runRecordings += 1;
          },
          (error) => {
            runError = error;
          },
        );
      });
      await flush();
      await act(async () => {
        restore.resolve();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      if (viaOtherSession) {
        await act(async () => {
          mockConnection.sessionId = 'other-session';
          mockConnection.workspaceCwd = '/repo/owner';
          mockConnection.catchingUp = true;
          rerender({});
          await Promise.resolve();
        });
      }
      if (runtimeChanged) {
        mockWorkspace.client = Object.create(mockWorkspace.client) as never;
      }
      if (replaceOwner !== false) testState.ownerVersion += 1;
      await act(async () => {
        mockConnection.sessionId = nextSessionId;
        mockConnection.workspaceCwd = nextWorkspaceCwd;
        mockConnection.catchingUp = false;
        rerender({});
        await Promise.resolve();
        await Promise.resolve();
      });

      if (admitted) {
        expect(runError).toBeUndefined();
        expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
        expect(runRecordings).toBe(1);
      } else {
        await vi.waitFor(() => {
          expect((runError as Error | undefined)?.name).toBe('AbortError');
        });
        expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
        expect(runRecordings).toBe(0);
      }
    },
  );

  it.each([{ deleted: true }, { deleted: false }])(
    'R21 checks deletion during unbound admission preflight ($deleted)',
    async ({ deleted }) => {
      admitOnSend();
      const { container } = renderApp();
      await flush();
      const run = await openRunHandler(container);
      let stale = false;
      let outcome: unknown;
      await act(async () => {
        const settlement = run('unbound', null, undefined, () => stale).then(
          () => null,
          (error) => error,
        );
        stale = deleted;
        outcome = await settlement;
      });

      if (deleted) {
        expect((outcome as Error | null)?.message).toBe(
          'Run was cancelled before it started',
        );
        expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
      } else {
        expect(outcome).toBeNull();
        expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
      }
    },
  );

  it.each([
    { nextWorkspaceCwd: '/tmp/project', admitted: true },
    { nextWorkspaceCwd: '/repo/other', admitted: false },
  ])(
    'rebinds a scheduled admission owner only inside the same scope ($admitted)',
    async ({ nextWorkspaceCwd, admitted }) => {
      const preflight = deferred<void>();
      const onSubmitBefore = vi.fn(async () => preflight.promise);
      const { container, rerender } = renderApp({ onSubmitBefore });
      admitOnSend();
      await flush();
      const run = await openRunHandler(container);
      let runError: unknown;
      let records = 0;
      await act(async () => {
        void run('do the thing', 'session-1', undefined, () => false).then(
          () => {
            records += 1;
          },
          (error) => {
            runError = error;
          },
        );
        await vi.waitFor(() => expect(onSubmitBefore).toHaveBeenCalledOnce());
      });

      testState.ownerVersion += 1;
      await act(async () => {
        mockConnection.workspaceCwd = nextWorkspaceCwd;
        rerender({});
        await Promise.resolve();
      });
      await act(async () => {
        preflight.resolve();
        await Promise.resolve();
      });

      if (admitted) {
        expect(runError).toBeUndefined();
        expect(records).toBe(1);
        expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
      } else {
        await vi.waitFor(() =>
          expect((runError as Error | undefined)?.name).toBe('AbortError'),
        );
        expect(records).toBe(0);
        expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
      }
    },
  );

  it('rejects a stale revalidation after its original scope is cleared', async () => {
    const { container, rerender } = renderApp();
    await flush();
    const run = await openRunHandler(container);
    interface InterceptedOptions {
      beforeAdmission?: () => void | Promise<void>;
      beforeDispatch?: () => void | Promise<void>;
      onAdmitted?: () => void;
    }
    const rawCallbacks: InterceptedOptions[] = [];
    let admitted = 0;
    mockSessionActions.sendPrompt.mockImplementation(
      async (_prompt: string, options: unknown) => {
        const opts = options as InterceptedOptions;
        rawCallbacks.push(opts);
        await opts.beforeAdmission?.();
        await opts.beforeDispatch?.();
        admitted += 1;
        opts.onAdmitted?.();
      },
    );
    const revalidation = deferred<void>();
    const remoteRevalidation = vi.fn(async () => revalidation.promise);
    let deleted = false;
    let settlement!: Promise<unknown>;
    await act(async () => {
      settlement = run(
        'do the thing',
        'session-1',
        '/tmp/project',
        () => deleted,
        remoteRevalidation,
      ).catch((error) => error);
      await vi.waitFor(() => expect(remoteRevalidation).toHaveBeenCalledOnce());
    });

    await act(async () => {
      deleted = true;
      mockConnection.workspaceCwd = '/repo/other';
      deleted = false;
      rerender({});
      await Promise.resolve();
    });
    expect(rawCallbacks).toHaveLength(1);
    revalidation.resolve();

    const result = await settlement;
    expect(isScheduledTaskCancellation(result)).toBe(true);
    expect(admitted).toBe(0);
  });

  it('does not revive a cancelled run after owner reattachment', async () => {
    const restore = deferred<void>();
    const { container, rerender } = renderApp();
    admitOnSend();
    await flush();
    const run = await openRunHandler(container);
    mockSessionActions.loadSession.mockImplementationOnce(async () => {
      mockConnection.sessionId = 'session-2';
      mockConnection.workspaceCwd = '/repo/owner';
      mockConnection.catchingUp = true;
      await restore.promise;
    });
    let settlement!: Promise<unknown>;
    act(() => {
      settlement = run(
        'do the thing',
        'session-2',
        '/repo/owner',
        () => false,
      ).catch((error) => error);
    });
    await flush();
    testState.ownerVersion += 1;

    testState.prompt = '/resume session-3';
    await clickSubmit(container);
    await vi.waitFor(() => {
      expect(mockSessionActions.loadSession).toHaveBeenCalledWith('session-3', {
        workspaceCwd: undefined,
      });
    });
    const result = await settlement;
    expect(isScheduledTaskCancellation(result)).toBe(true);

    await act(async () => {
      restore.resolve();
      mockConnection.catchingUp = false;
      rerender({});
      await Promise.resolve();
    });
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });

  it('blocks queued admission after a pending run is cancelled', async () => {
    const { container } = renderApp();
    await flush();
    const run = await openRunHandler(container);
    mockSessionActions.loadSession.mockImplementationOnce(async () => {
      mockConnection.sessionId = 'session-2';
      mockConnection.workspaceCwd = '/repo/owner';
    });
    const rawCallbacks: Array<{
      beforeDispatch?: () => void | Promise<void>;
    }> = [];
    mockSessionActions.sendPrompt.mockImplementationOnce(
      async (_prompt: string, options: unknown) => {
        const opts = options as {
          beforeDispatch?: () => void | Promise<void>;
        };
        rawCallbacks.push(opts);
        try {
          await opts.beforeDispatch?.();
        } catch (error) {
          if (error instanceof DOMException && error.name === 'AbortError') {
            return { stopReason: 'cancelled' };
          }
          throw error;
        }
        return undefined;
      },
    );
    const revalidation = deferred<void>();
    const remoteRevalidation = vi.fn(async () => revalidation.promise);
    let settlement!: Promise<unknown>;
    act(() => {
      settlement = run(
        'do the thing',
        'session-2',
        '/repo/owner',
        () => false,
        remoteRevalidation,
      ).catch((error) => error);
    });
    await vi.waitFor(() => expect(remoteRevalidation).toHaveBeenCalledOnce());

    testState.prompt = '/resume session-3';
    await clickSubmit(container);
    await vi.waitFor(() => {
      expect(mockSessionActions.loadSession).toHaveBeenCalledWith('session-3', {
        workspaceCwd: undefined,
      });
    });
    revalidation.resolve();

    const result = await settlement;
    expect(isScheduledTaskCancellation(result)).toBe(true);
    expect(rawCallbacks).toHaveLength(1);
  });

  it('does not cancel an already-dispatched bound run when navigating before onAdmitted', async () => {
    const { container } = renderApp();
    await flush();
    const run = await openRunHandler(container);
    mockSessionActions.loadSession.mockImplementationOnce(async () => {
      mockConnection.sessionId = 'session-2';
      mockConnection.workspaceCwd = '/repo/owner';
    });
    const admitGate = deferred<void>();
    let admissionStarted = false;
    mockSessionActions.sendPrompt.mockImplementationOnce(
      async (_prompt: string, options: unknown) => {
        const opts = options as {
          beforeDispatch?: () => void | Promise<void>;
          onAdmissionStarted?: () => void;
          onAdmitted?: (admission: { promptId: string }) => void;
        };
        opts.onAdmissionStarted?.();
        admissionStarted = true;
        await opts.beforeDispatch?.();
        await admitGate.promise;
        opts.onAdmitted?.({ promptId: 'prompt-in-flight' });
        return undefined;
      },
    );

    let firstOutcome: unknown = 'pending';
    let firstPromise!: Promise<void>;
    act(() => {
      firstPromise = run('record me', 'session-2', '/repo/owner', () => false)
        .then(() => {
          firstOutcome = 'recorded';
        })
        .catch((error) => {
          firstOutcome = error;
        });
    });
    await vi.waitFor(() => expect(admissionStarted).toBe(true));

    // Navigating away after the HTTP POST is already in flight must not cancel
    // the dispatching run, and an incoming second bound run must be refused
    // instead of killing it.
    testState.prompt = '/resume session-3';
    await clickSubmit(container);
    await vi.waitFor(() => {
      expect(mockSessionActions.loadSession).toHaveBeenCalledWith('session-3', {
        workspaceCwd: undefined,
      });
    });
    const secondOutcome = await run(
      'incoming',
      'session-4',
      '/repo/owner',
    ).catch((error) => error);
    expect(isScheduledTaskCancellation(secondOutcome)).toBe(true);

    admitGate.resolve();
    await firstPromise;
    expect(firstOutcome).toBe('recorded');
  });

  it('keeps a pending bound run alive when re-opening its own target session without a workspace cwd', async () => {
    admitOnSend();
    const { container, rerender } = renderApp();
    await flush();
    const run = await openRunHandler(container);
    const initialLoad = deferred<void>();
    mockSessionActions.loadSession
      .mockReturnValueOnce(initialLoad.promise)
      .mockResolvedValueOnce(undefined);

    let outcome: unknown = 'pending';
    let running!: Promise<void>;
    act(() => {
      running = run('keep me', 'session-2', '/repo/owner', () => false)
        .then(() => {
          outcome = 'admitted';
        })
        .catch((error) => {
          outcome = error;
        });
    });
    await vi.waitFor(() =>
      expect(mockSessionActions.loadSession).toHaveBeenCalledWith(
        'session-2',
        expect.objectContaining({ workspaceCwd: '/repo/owner' }),
      ),
    );

    // /resume session-2 opens the exact same target session with workspaceCwd: undefined.
    testState.prompt = '/resume session-2';
    await clickSubmit(container);
    await vi.waitFor(() =>
      expect(mockSessionActions.loadSession).toHaveBeenCalledWith('session-2', {
        workspaceCwd: undefined,
      }),
    );

    mockConnection.sessionId = 'session-2';
    mockConnection.workspaceCwd = '/repo/owner';
    await act(async () => {
      initialLoad.resolve();
      rerender();
      await Promise.resolve();
    });
    await running;

    expect(outcome).toBe('admitted');
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      'keep me',
      expect.any(Object),
    );
  });

  it('R21 binds a live stale guard to the raw dispatch hooks', async () => {
    const { container } = renderApp();
    await flush();
    const run = await openRunHandler(container);
    const options: unknown[] = [];
    mockSessionActions.sendPrompt.mockImplementation((...args: unknown[]) => {
      options.push(args[1]);
      return Promise.resolve();
    });
    let stale = false;
    const beforeTaskDispatch = vi.fn(async () => undefined);
    let settlement!: Promise<unknown>;
    await act(async () => {
      settlement = run(
        'unbound',
        null,
        undefined,
        () => stale,
        beforeTaskDispatch,
      ).catch((error) => error);
      await vi.waitFor(() =>
        expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1),
      );
    });
    const callbacks = options[0] as Record<string, () => unknown>;
    expect(callbacks).toMatchObject({
      beforeDispatch: expect.any(Function),
      onAdmissionStarted: expect.any(Function),
    });

    await expect(callbacks.beforeDispatch()).resolves.toBeUndefined();
    expect(beforeTaskDispatch).toHaveBeenCalledOnce();
    stale = true;
    await expect(callbacks.beforeDispatch()).rejects.toThrow(
      /before prompt admission/,
    );
    expect(callbacks.onAdmissionStarted).toThrow(/before prompt admission/);
    await expect(settlement).resolves.toEqual(expect.any(Error));
  });

  it('R21 forwards the live stale guard through detached creation', async () => {
    const { container, rerender } = renderApp();
    await flush();
    const run = await openRunHandler(container);
    const create = deferred<{ sessionId: string }>();
    const detachedClient = {
      sessionId: 'session-1',
      updateMetadata: vi.fn(async () => ({})),
      setModel: vi.fn(async () => ({})),
      setConfigOption: vi.fn(async () => ({})),
      close: vi.fn(async () => {}),
      detach: vi.fn(async () => {}),
      client: { setSessionApprovalMode: vi.fn(async () => ({ mode: 'plan' })) },
    };
    mockSessionActions.createSession.mockImplementationOnce(
      async (options?: { navigationOutcome?: { bound: boolean } }) => {
        const result = await create.promise;
        if (options?.navigationOutcome) {
          options.navigationOutcome.bound = false;
        }
        return { ...result, ...detachedClient };
      },
    );
    const sendOptions: Array<Record<string, () => unknown> | undefined> = [];
    mockSessionActions.sendDetachedPrompt.mockImplementationOnce(
      (_session: unknown, _text: string, options?: unknown) => {
        sendOptions.push(options as Record<string, () => unknown> | undefined);
        return Promise.resolve({ promptId: 'detached-prompt' });
      },
    );
    act(() => {
      mockConnection.sessionId = undefined;
      mockConnection.displayName = undefined;
      rerender({});
    });
    let stale = false;
    const beforeTaskDispatch = vi.fn(async () => undefined);
    let settlement!: Promise<unknown>;
    act(() => {
      settlement = run(
        'manual detached',
        null,
        undefined,
        () => stale,
        beforeTaskDispatch,
      ).catch((error) => error);
    });
    await act(async () => {
      await vi.waitFor(() => {
        expect(mockSessionActions.createSession).toHaveBeenCalled();
      });
    });
    act(() => {
      mockConnection.sessionId = 'session-2';
      testState.ownerVersion += 1;
      rerender({});
    });
    await act(async () => {
      create.resolve({ sessionId: 'session-1' });
      await create.promise;
    });
    await act(async () => {
      await vi.waitFor(() => {
        expect(mockSessionActions.sendDetachedPrompt).toHaveBeenCalled();
      });
    });
    const beforeDetachedDispatch = sendOptions[0]?.beforeDetachedDispatch;
    expect(beforeDetachedDispatch).toEqual(expect.any(Function));
    await expect(beforeDetachedDispatch?.()).resolves.toBeUndefined();
    expect(beforeTaskDispatch).toHaveBeenCalledOnce();
    stale = true;
    await expect(beforeDetachedDispatch?.()).rejects.toThrow(
      /before prompt admission/,
    );
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    await expect(settlement).resolves.toEqual(expect.any(Error));
  });

  it("restores a bound run's session in the workspace it is given", async () => {
    // A watch or task of another workspace: restoring its session from this
    // conversation's workspace would be refused.
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
        { id: 'other', cwd: '/other', primary: false, trusted: true },
      ],
    };
    const { container } = renderApp();
    await flush();
    const run = await openRunHandler(container);
    vi.useFakeTimers();
    await act(async () => {
      void run('/autofix-pr stop 12', 'session-2', '/other').catch(() => {});
      await Promise.resolve();
    });
    expect(mockSessionActions.loadSession).toHaveBeenCalledWith(
      'session-2',
      expect.objectContaining({ workspaceCwd: '/other' }),
    );
    vi.clearAllTimers();
  });

  it('supersedes an older pending bound run with a newer one', async () => {
    // Neither target is the active session, so both stay latched; the second
    // must reject the first so its caller does not record a dropped run.
    const { container } = renderApp();
    await flush();
    const run = await openRunHandler(container);
    vi.useFakeTimers();
    let firstErr: unknown;
    let second: Promise<void> | undefined;
    await act(async () => {
      void run('first', 'sess-A').catch((e) => {
        firstErr = e;
      });
      second = run('second', 'sess-B').catch(() => {});
      await Promise.resolve();
    });
    expect((firstErr as Error | undefined)?.message).toMatch(/superseded/);
    vi.clearAllTimers();
    void second;
  });

  it('does not let an old same-target failure clear a newer bound run', async () => {
    admitOnSend();
    const { container, rerender } = renderApp();
    await flush();
    const run = await openRunHandler(container);
    const firstRestore = deferred<void>();
    const secondRestore = deferred<void>();
    mockSessionActions.loadSession
      .mockReturnValueOnce(firstRestore.promise)
      .mockReturnValueOnce(secondRestore.promise);
    let firstError: unknown;
    let secondSettled = false;

    await act(async () => {
      void run('first', 'same-target').catch((error) => {
        firstError = error;
      });
      void run('second', 'same-target').then(
        () => {
          secondSettled = true;
        },
        () => {
          secondSettled = true;
        },
      );
      await Promise.resolve();
    });
    expect((firstError as Error | undefined)?.message).toMatch(/superseded/);

    await act(async () => {
      firstRestore.reject(new Error('old restore failed'));
      await Promise.resolve();
    });
    expect(secondSettled).toBe(false);

    mockConnection.sessionId = 'same-target';
    await act(async () => {
      secondRestore.resolve();
      rerender();
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(secondSettled).toBe(true));
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      'second',
      expect.any(Object),
    );
  });

  it('cancels a pending bound run with a structured cancellation when New Chat is clicked', async () => {
    const onToast = vi.fn();
    const { container } = renderApp({ onToast });
    await flush();
    const run = await openRunHandler(container);
    const restore = deferred<void>();
    mockSessionActions.loadSession.mockReturnValueOnce(restore.promise);
    mockSessionActions.clearSession.mockImplementationOnce(async () => {
      restore.reject(new DOMException('Session cleared', 'AbortError'));
    });

    let settlement!: Promise<unknown>;
    await act(async () => {
      settlement = run('scheduled work', 'session-bound').catch(
        (error) => error,
      );
      await Promise.resolve();
    });
    await vi.waitFor(() =>
      expect(mockSessionActions.loadSession).toHaveBeenCalledWith(
        'session-bound',
        expect.any(Object),
      ),
    );

    const newSessionBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.trim() === 'new session');
    expect(newSessionBtn).toBeDefined();
    await act(async () => {
      newSessionBtn?.click();
      await Promise.resolve();
    });

    const result = await settlement;
    expect(isScheduledTaskCancellation(result)).toBe(true);
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(onToast).not.toHaveBeenCalled();
  });

  it('blocks an unbound manual run from dispatching after switching away from the initiating session', async () => {
    mockConnection.sessionId = 'session-a';
    mockConnection.workspaceCwd = '/tmp/project';
    const { container, rerender } = renderApp();
    await flush();
    const run = await openRunHandler(container);
    const revalidation = deferred<void>();
    const rawOptions: Array<{ beforeDispatch?: () => void | Promise<void> }> =
      [];
    mockSessionActions.sendPrompt.mockImplementationOnce(
      (_prompt: string, options: unknown) => {
        rawOptions.push(
          options as { beforeDispatch?: () => void | Promise<void> },
        );
        return new Promise<void>(() => {});
      },
    );

    let pending!: Promise<void>;
    await act(async () => {
      pending = run(
        'unbound scheduled task',
        null,
        undefined,
        () => false,
        () => revalidation.promise,
      );
      pending.catch(() => {});
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(rawOptions[0]?.beforeDispatch).toBeDefined());

    const guard = Promise.resolve(rawOptions[0]!.beforeDispatch!());
    guard.catch(() => {});

    // Switch to another session while the unbound task's revalidation is in flight.
    mockConnection.sessionId = 'session-b';
    await act(async () => {
      rerender();
      await Promise.resolve();
    });
    await flush();
    revalidation.resolve();

    await expect(guard).rejects.toSatisfy(isScheduledTaskCancellation);

    // Even if beforeTaskDispatch itself throws a revalidation error (e.g.
    // owner/candidate mismatch) after the user already switched away, the
    // rejection must still be classified as a structured cancellation so no
    // error toast leaks into the destination session.
    const failedRevalidation = deferred<void>();
    mockConnection.sessionId = 'session-a';
    await act(async () => {
      rerender();
      await Promise.resolve();
    });
    const runAgain = await openRunHandler(container);
    const secondOptions: Array<{
      beforeDispatch?: () => void | Promise<void>;
    }> = [];
    mockSessionActions.sendPrompt.mockImplementationOnce(
      (_prompt: string, options: unknown) => {
        secondOptions.push(
          options as { beforeDispatch?: () => void | Promise<void> },
        );
        return new Promise<void>(() => {});
      },
    );
    let secondPending!: Promise<void>;
    await act(async () => {
      secondPending = runAgain(
        'unbound scheduled task 2',
        null,
        undefined,
        () => false,
        async () => {
          await failedRevalidation.promise;
          throw new DOMException('Failed to record the run', 'AbortError');
        },
      );
      secondPending.catch(() => {});
      await Promise.resolve();
    });
    await vi.waitFor(() =>
      expect(secondOptions[0]?.beforeDispatch).toBeDefined(),
    );
    const secondGuard = Promise.resolve(secondOptions[0]!.beforeDispatch!());
    secondGuard.catch(() => {});
    mockConnection.sessionId = 'session-b';
    await act(async () => {
      rerender();
      await Promise.resolve();
    });
    await flush();
    failedRevalidation.resolve();
    await expect(secondGuard).rejects.toSatisfy(isScheduledTaskCancellation);

    // Unbound run started when connection.sessionId is initially undefined
    // (e.g. /scheduled-tasks full page allocating a new session) must allow
    // admission start before React commits the allocated session, enter
    // beforeTaskDispatch, and then convert any revalidation rejection after
    // switching to session-b into a structured cancellation with no toast.
    const allocatedRevalidation = deferred<void>();
    let enteredAllocatedRevalidation = false;
    let admissionStartError: unknown = null;
    mockConnection.sessionId = undefined;
    await act(async () => {
      rerender();
      await Promise.resolve();
    });
    const runFromEmpty = await openRunHandler(container);
    mockSessionActions.createSession.mockResolvedValueOnce({
      sessionId: 'allocated-session',
      workspaceCwd: '/tmp/project',
    });
    const thirdOptions: Array<{
      beforeDispatch?: () => void | Promise<void>;
      onAdmissionStarted?: () => void;
    }> = [];
    mockSessionActions.sendPrompt.mockImplementationOnce(
      (_prompt: string, options: unknown) => {
        const opts = options as {
          beforeDispatch?: () => void | Promise<void>;
          onAdmissionStarted?: () => void;
        };
        thirdOptions.push(opts);
        try {
          opts.onAdmissionStarted?.();
        } catch (error) {
          admissionStartError = error;
          return Promise.reject(error);
        }
        return new Promise<void>(() => {});
      },
    );
    let thirdPending!: Promise<void>;
    await act(async () => {
      thirdPending = runFromEmpty(
        'unbound from empty page',
        null,
        undefined,
        () => false,
        async () => {
          enteredAllocatedRevalidation = true;
          await allocatedRevalidation.promise;
          throw new DOMException('Failed to record the run', 'AbortError');
        },
      );
      thirdPending.catch(() => {});
      await Promise.resolve();
    });
    await vi.waitFor(() =>
      expect(thirdOptions[0]?.beforeDispatch).toBeDefined(),
    );
    expect(admissionStartError).toBeNull();
    const thirdGuard = Promise.resolve(thirdOptions[0]!.beforeDispatch!());
    thirdGuard.catch(() => {});
    await vi.waitFor(() => expect(enteredAllocatedRevalidation).toBe(true));
    mockConnection.sessionId = 'session-b';
    await act(async () => {
      rerender();
      await Promise.resolve();
    });
    await flush();
    allocatedRevalidation.resolve();
    await expect(thirdGuard).rejects.toSatisfy(isScheduledTaskCancellation);

    // Clicking New Chat while POST /session is in flight (detached outcome with
    // connection.sessionId still undefined) must cancel the detached dispatch.
    const createForNewChat = deferred<{ sessionId: string }>();
    mockConnection.sessionId = undefined;
    await act(async () => {
      rerender();
      await Promise.resolve();
    });
    const runBeforeNewChat = await openRunHandler(container);
    mockSessionActions.createSession.mockImplementationOnce(
      async (options?: { navigationOutcome?: { bound: boolean } }) => {
        const created = await createForNewChat.promise;
        if (options?.navigationOutcome) {
          options.navigationOutcome.bound = false;
        }
        return {
          ...created,
          updateMetadata: vi.fn(async () => ({})),
          setModel: vi.fn(async () => ({})),
          setConfigOption: vi.fn(async () => ({})),
          close: vi.fn(async () => {}),
          detach: vi.fn(async () => {}),
          client: {
            setSessionApprovalMode: vi.fn(async () => ({ mode: 'plan' })),
          },
        };
      },
    );
    let detachedGuardError: unknown = null;
    mockSessionActions.sendDetachedPrompt.mockImplementationOnce(
      async (_session: unknown, _text: string, options?: unknown) => {
        const opts = options as {
          onAdmissionStarted?: () => void;
          beforeDetachedDispatch?: () => void | Promise<void>;
        };
        opts.onAdmissionStarted?.();
        await opts.beforeDetachedDispatch?.();
        return { promptId: 'unexpected-detached' };
      },
    );
    let newChatSettlement!: Promise<unknown>;
    await act(async () => {
      newChatSettlement = runBeforeNewChat(
        'unbound before new chat',
        null,
        undefined,
        () => false,
        async () => {},
      ).catch((error) => {
        detachedGuardError = error;
        return error;
      });
      await Promise.resolve();
    });
    await vi.waitFor(() =>
      expect(mockSessionActions.createSession).toHaveBeenCalled(),
    );
    const newSessionBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.trim() === 'new session');
    expect(newSessionBtn).toBeDefined();
    await act(async () => {
      newSessionBtn?.click();
      await Promise.resolve();
    });
    await act(async () => {
      createForNewChat.resolve({ sessionId: 'detached-after-new-chat' });
      await createForNewChat.promise;
    });
    await newChatSettlement;
    expect(isScheduledTaskCancellation(detachedGuardError)).toBe(true);

    // Navigating to another session while attachSession() is still pending
    // (before onAdmissionStarted runs) must also classify the rejection as a
    // structured cancellation instead of leaking a raw attach error.
    const createForSwitch = deferred<{ sessionId: string }>();
    mockConnection.sessionId = undefined;
    await act(async () => {
      rerender();
      await Promise.resolve();
    });
    const runBeforeSwitch = await openRunHandler(container);
    mockSessionActions.createSession.mockImplementationOnce(async () => {
      await createForSwitch.promise;
      throw new DOMException(
        'Session load superseded by a newer request',
        'AbortError',
      );
    });
    let switchSettlement!: Promise<unknown>;
    await act(async () => {
      switchSettlement = runBeforeSwitch(
        'unbound before switch',
        null,
        undefined,
        () => false,
        async () => {},
      ).catch((error) => error);
      await Promise.resolve();
    });
    testState.prompt = '/resume session-b';
    await clickSubmit(container);
    await vi.waitFor(() =>
      expect(mockSessionActions.loadSession).toHaveBeenCalledWith(
        'session-b',
        expect.any(Object),
      ),
    );
    createForSwitch.resolve({ sessionId: 'superseded-session' });
    expect(isScheduledTaskCancellation(await switchSettlement)).toBe(true);
  });

  it('does not apply the catch-up timeout while restore is pending', async () => {
    const { container } = renderApp();
    await flush();
    const run = await openRunHandler(container);
    const restore = deferred<void>();
    mockSessionActions.loadSession.mockReturnValueOnce(restore.promise);
    vi.useFakeTimers();
    let err: unknown;
    await act(async () => {
      void run('do the thing', 'never-active').catch((e) => {
        err = e;
      });
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(30_000);
    });
    expect(err).toBeUndefined();
    await act(async () => {
      restore.reject(new Error('restore timed out'));
      await Promise.resolve();
    });
    expect((err as Error | undefined)?.message).toBe('restore timed out');
  });

  it('starts the 30 second timeout only after commit while catching up', async () => {
    const { container } = renderApp();
    await flush();
    const run = await openRunHandler(container);
    mockSessionActions.loadSession.mockImplementationOnce(async () => {
      mockConnection.sessionId = 'bound-session';
      mockConnection.catchingUp = true;
    });
    vi.useFakeTimers();
    let err: unknown;
    await act(async () => {
      void run('do the thing', 'bound-session').catch((error) => {
        err = error;
      });
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(29_999);
    });
    expect(err).toBeUndefined();
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect((err as Error | undefined)?.message).toMatch(/session replay/);
  });

  it('bounds waiting when the restored session never finishes loading its transcript', async () => {
    const { container } = renderApp();
    await flush();
    const run = await openRunHandler(container);
    mockSessionActions.loadSession.mockImplementationOnce(async () => {
      mockConnection.sessionId = 'loading-session';
      mockConnection.loadingTranscript = true;
    });
    vi.useFakeTimers();
    let err: unknown;
    await act(async () => {
      void run('do the thing', 'loading-session').catch((error) => {
        err = error;
      });
      await Promise.resolve();
    });
    await act(async () => vi.advanceTimersByTimeAsync(29_999));
    expect(err).toBeUndefined();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect((err as Error | undefined)?.message).toMatch(/session replay/);
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });

  it('clears a pending bound run when the App unmounts', async () => {
    const { container, unmount } = renderApp();
    await flush();
    const run = await openRunHandler(container);
    mockSessionActions.loadSession.mockImplementationOnce(async () => {
      mockConnection.sessionId = 'loading-session';
      mockConnection.loadingTranscript = true;
    });
    vi.useFakeTimers();
    let err: unknown;
    await act(async () => {
      void run('do the thing', 'loading-session').catch((error) => {
        err = error;
      });
      await Promise.resolve();
    });
    await act(async () => {
      unmount();
      await Promise.resolve();
    });
    expect((err as Error | undefined)?.name).toBe('AbortError');
  });

  it('"create via chat" starts a fresh session and primes the composer', async () => {
    const { container } = renderApp();
    await flush();
    testState.prompt = '/schedule';
    await clickSubmit(container);
    await flush();
    const onCreateViaChat =
      testState.latestScheduledTasksProps?.onCreateViaChat;
    if (!onCreateViaChat) throw new Error('onCreateViaChat was not captured');
    mockSessionActions.clearSession.mockClear();
    editorInsertText.mockClear();
    await act(async () => {
      onCreateViaChat();
    });
    await flush();
    // Jumps to a NEW session (clearSession is how createNewSession starts one)
    // rather than piling the task-creation chat onto the current conversation.
    expect(mockSessionActions.clearSession).toHaveBeenCalledTimes(1);
    // ...then primes the composer with the task starter (deferred one tick).
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(editorInsertText).toHaveBeenCalled();
  });

  it('does not start task creation in an untrusted primary workspace', async () => {
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: false,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const { container } = renderApp();
    await flush();
    testState.prompt = '/schedule';
    await clickSubmit(container);
    await flush();
    const onCreateViaChat =
      testState.latestScheduledTasksProps?.onCreateViaChat;
    if (!onCreateViaChat) throw new Error('onCreateViaChat was not captured');
    mockSessionActions.clearSession.mockClear();
    editorInsertText.mockClear();

    act(() => onCreateViaChat());
    await flush();

    expect(mockSessionActions.clearSession).not.toHaveBeenCalled();
    expect(editorInsertText).not.toHaveBeenCalled();
  });

  it('"create via chat" does NOT prime the composer when the new session fails', async () => {
    // If createNewSession() fails, the error is already surfaced — priming the
    // (still-current) session would drop the task starter into the wrong chat.
    const { container } = renderApp();
    await flush();
    testState.prompt = '/schedule';
    await clickSubmit(container);
    await flush();
    const onCreateViaChat =
      testState.latestScheduledTasksProps?.onCreateViaChat;
    if (!onCreateViaChat) throw new Error('onCreateViaChat was not captured');
    mockSessionActions.clearSession.mockClear();
    mockSessionActions.clearSession.mockRejectedValueOnce(new Error('boom'));
    editorInsertText.mockClear();
    await act(async () => {
      onCreateViaChat();
    });
    await flush();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(mockSessionActions.clearSession).toHaveBeenCalledTimes(1); // attempted
    expect(editorInsertText).not.toHaveBeenCalled(); // but priming skipped
  });
});
