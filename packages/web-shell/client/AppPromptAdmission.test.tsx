// @vitest-environment jsdom
import type { App } from './test/app-fixture';
import {
  activeGoalSnapshot,
  mockConnection,
  mockSessionActions,
  paneContextFixture,
  mockWorkspace,
  mockWorkspaceActions,
  mockFollowup,
  testState,
  rawEnqueuePrompt,
  editorClear,
  editorCommit,
  editorInsertText,
  sessionCatalogController,
  renderApp,
  flush,
  clickSubmit,
  deferred,
  makePendingPermissionBlock,
} from './test/app-fixture';
import { describe, expect, it, vi } from 'vitest';
import { act, createRef } from 'react';

import {
  DaemonHttpError,
  type DaemonInputAnnotation,
  type DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import type { WebShellApi } from './App';

describe('App session callbacks', () => {
  it('cancels an approved direct submission after the session changes', async () => {
    let approve: (() => void) | undefined;
    const onSubmitBefore = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          approve = resolve;
        }),
    );
    const onSessionChange = vi.fn();
    const { container, rerender } = renderApp({
      onSubmitBefore,
      onSessionChange,
    });
    await flush();

    await clickSubmit(container);
    expect(onSubmitBefore).toHaveBeenCalledWith({
      sessionId: 'session-1',
      prompt: 'hello',
    });
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(editorCommit).not.toHaveBeenCalled();
    expect(editorClear).not.toHaveBeenCalled();
    expect(onSessionChange).not.toHaveBeenCalled();

    act(() => {
      mockConnection.sessionId = 'session-2';
      mockConnection.workspaceCwd = '/tmp/project-2';
      rerender({ onSubmitBefore, onSessionChange });
    });
    await act(async () => {
      approve?.();
      await Promise.resolve();
    });

    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(editorCommit).not.toHaveBeenCalled();
    expect(editorClear).not.toHaveBeenCalled();
    expect(onSessionChange).not.toHaveBeenCalled();
    expect(mockFollowup.clear).not.toHaveBeenCalled();
    expect(testState.prompt).toBe('hello');
    expect(testState.latestChatEditorProps?.isPreparing).toBe(false);
  });

  it('keeps a daemon-bound draft when onSubmitBefore rejects', async () => {
    // The direct-submission path (streaming idle) must leave the composer
    // untouched when the host refuses the prompt: clearing or committing the
    // editor on rejection silently discards what the user typed.
    const onSubmitBefore = vi.fn().mockRejectedValue(new Error('host says no'));
    const { container } = renderApp({ onSubmitBefore });
    await flush();

    await clickSubmit(container);
    await flush();

    expect(onSubmitBefore).toHaveBeenCalledWith({
      sessionId: 'session-1',
      prompt: 'hello',
    });
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(editorCommit).not.toHaveBeenCalled();
    expect(editorClear).not.toHaveBeenCalled();
    expect(testState.prompt).toBe('hello');
    expect(testState.latestChatEditorProps?.isPreparing).toBe(false);
  });

  it('cancels an approved direct submission after a session transition', async () => {
    let approve: (() => void) | undefined;
    const onSubmitBefore = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          approve = resolve;
        }),
    );
    const onSessionChange = vi.fn();
    const { container, rerender } = renderApp({
      onSubmitBefore,
      onSessionChange,
    });
    await flush();

    await clickSubmit(container);
    expect(onSubmitBefore).toHaveBeenCalledWith({
      sessionId: 'session-1',
      prompt: 'hello',
    });

    act(() => {
      mockConnection.loadingTranscript = true;
      rerender({
        onSubmitBefore,
        onSessionChange,
      });
    });
    act(() => {
      mockConnection.loadingTranscript = false;
      rerender({
        onSubmitBefore,
        onSessionChange,
      });
    });
    await act(async () => {
      approve?.();
      await Promise.resolve();
    });

    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(editorCommit).not.toHaveBeenCalled();
    expect(editorClear).not.toHaveBeenCalled();
    expect(onSessionChange).not.toHaveBeenCalled();
    expect(mockFollowup.clear).not.toHaveBeenCalled();
    expect(testState.prompt).toBe('hello');
    expect(testState.latestChatEditorProps?.isPreparing).toBe(false);
  });

  it('does not commit an approved submission after the App unmounts', async () => {
    const approval = deferred<void>();
    const onSubmitBefore = vi.fn(() => approval.promise);
    const { container, unmount } = renderApp({ onSubmitBefore });
    await flush();

    await clickSubmit(container);
    expect(onSubmitBefore).toHaveBeenCalledOnce();
    unmount();
    await act(async () => {
      approval.resolve();
      await approval.promise;
    });

    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(editorCommit).not.toHaveBeenCalled();
    expect(editorClear).not.toHaveBeenCalled();
    expect(mockFollowup.clear).not.toHaveBeenCalled();
  });

  it('cancels an approved new-task submission after its target workspace changes', async () => {
    let approve: (() => void) | undefined;
    const onSubmitBefore = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          approve = resolve;
        }),
    );
    mockConnection.sessionId = undefined;
    mockWorkspace.capabilities = {
      workspaces: [
        {
          id: 'primary',
          cwd: '/workspace',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/work/secondary',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const { container } = renderApp({ onSubmitBefore });
    await flush();

    await clickSubmit(container);
    expect(onSubmitBefore).toHaveBeenCalledWith({
      sessionId: undefined,
      prompt: 'hello',
    });

    act(() => {
      testState.latestChatEditorProps?.onSelectWorkspace?.('/work/secondary');
    });
    await act(async () => {
      approve?.();
      await Promise.resolve();
    });

    expect(mockSessionActions.createSession).not.toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(editorCommit).not.toHaveBeenCalled();
    expect(testState.prompt).toBe('hello');
    expect(testState.latestChatEditorProps?.isPreparing).toBe(false);
  });

  it('cancels an approved submission as soon as a workspace switch starts', async () => {
    let approve: (() => void) | undefined;
    let finishClear: (() => void) | undefined;
    const onSubmitBefore = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          approve = resolve;
        }),
    );
    mockSessionActions.clearSession.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishClear = resolve;
        }),
    );
    mockWorkspace.capabilities = {
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/work/secondary',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const { container } = renderApp({ onSubmitBefore });
    await flush();

    await clickSubmit(container);
    act(() => {
      testState.latestChatEditorProps?.onSelectWorkspace?.('/work/secondary');
    });
    await act(async () => {
      approve?.();
      await Promise.resolve();
    });

    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(editorCommit).not.toHaveBeenCalled();

    await act(async () => {
      finishClear?.();
      await Promise.resolve();
    });
  });

  it('does not rerender the composer while a draft waits for intent classification', async () => {
    vi.useFakeTimers();
    const ComposerFooter = vi.fn(() => null);

    renderApp({ renderComposerFooter: ComposerFooter });
    await flush();
    const renderCount = ComposerFooter.mock.calls.length;

    act(() => {
      testState.latestChatEditorProps?.onInputTextChange?.(
        'Help me brainstorm a separate Web Shell design proposal',
      );
      vi.advanceTimersByTime(121);
    });
    await flush();

    expect(ComposerFooter).toHaveBeenCalledTimes(renderCount);
  });

  it('keeps ChatEditor memoized across transcript-only app renders', async () => {
    testState.streamingState = 'responding';
    testState.messages = [{ role: 'assistant', content: 'first delta' }];
    const { rerender } = renderApp();
    await flush();
    const renderCount = testState.chatEditorRenderCount;

    testState.blocks = [{ kind: 'debug', text: 'streaming delta' }];
    testState.messages = [{ role: 'assistant', content: 'next delta' }];
    rerender();
    await flush();

    expect(testState.chatEditorRenderCount).toBe(renderCount);
  });

  it('does not suggest a new session for obvious follow-up prompts', async () => {
    vi.useFakeTimers();
    mockConnection.capabilities.features = ['session_generation'];
    (
      mockConnection as typeof mockConnection & {
        tokenCount?: number;
        contextWindow?: number;
      }
    ).tokenCount = 600;
    (
      mockConnection as typeof mockConnection & {
        tokenCount?: number;
        contextWindow?: number;
      }
    ).contextWindow = 1000;
    testState.messages = Array.from({ length: 8 }, (_, index) => ({
      id: `m-followup-${index}`,
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `existing session topic ${index} about daemon generation review work`,
      timestamp: index,
    }));
    testState.prompt = '顺手补个测试';

    const { container } = renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onInputTextChange?.(testState.prompt);
    });
    await flush();
    act(() => {
      vi.advanceTimersByTime(701);
    });
    await flush();

    expect(
      container.querySelector('[data-testid="new-session-suggestion"]'),
    ).toBeNull();
    expect(mockSessionActions.generateSessionContent).not.toHaveBeenCalled();
  });

  it('suggests starting a new session for a new-topic prompt and auto-sends it in the fresh session', async () => {
    vi.useFakeTimers();
    mockConnection.capabilities.features = ['session_generation'];
    (
      mockConnection as typeof mockConnection & {
        tokenCount?: number;
        contextWindow?: number;
      }
    ).tokenCount = 600;
    (
      mockConnection as typeof mockConnection & {
        tokenCount?: number;
        contextWindow?: number;
      }
    ).contextWindow = 1000;
    testState.messages = Array.from({ length: 8 }, (_, index) => ({
      id: `m-${index}`,
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `existing session topic ${index} about daemon generation review work`,
      timestamp: index,
    }));
    const suggestedPrompt =
      'Help me brainstorm Web Shell interaction ideas on top of this interface for a design doc';
    testState.prompt = suggestedPrompt;
    testState.promptImages = [{ data: 'abc', media_type: 'image/png' }];
    mockSessionActions.clearSession.mockImplementation(async () => {
      mockConnection.sessionId = undefined;
    });
    mockSessionActions.createSession.mockImplementation(async () => {
      mockConnection.sessionId = 'session-created';
      return { sessionId: 'session-created' };
    });
    mockSessionActions.generateSessionContent.mockImplementation(
      async function* () {
        yield {
          type: 'delta',
          requestId: 'req-1',
          seq: 0,
          text: JSON.stringify({
            suggestion: 'new_session',
            confidence: 0.91,
          }),
        };
        yield {
          type: 'done',
          requestId: 'req-1',
          model: 'fast-model',
          modelSource: 'fast',
        };
      },
    );

    const { container } = renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onInputTextChange?.(testState.prompt);
    });
    await flush();
    act(() => {
      vi.advanceTimersByTime(121);
    });
    await flush();
    act(() => {
      vi.advanceTimersByTime(701);
    });
    await flush();

    expect(
      container.querySelector('[data-testid="new-session-suggestion"]')
        ?.textContent,
    ).toContain('This looks like a new topic');

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="new-session-suggestion-start"]',
        )
        ?.click();
      await Promise.resolve();
    });

    expect(mockSessionActions.clearSession).toHaveBeenCalledTimes(1);
    act(() => {
      vi.runOnlyPendingTimers();
    });
    await flush();
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      suggestedPrompt,
      expect.objectContaining({
        images: [{ data: 'abc', media_type: 'image/png' }],
      }),
    );
    expect(editorInsertText).not.toHaveBeenCalled();
  });

  it('waits for the replacement Live session before sending an accepted new-topic suggestion', async () => {
    vi.useFakeTimers();
    mockConnection.sessionId = 'live-session-current';
    mockConnection.sessionContext = { kind: 'live' };
    mockConnection.workspaceCwd = '';
    mockConnection.capabilities.features = ['session_generation'];
    (
      mockConnection as typeof mockConnection & {
        tokenCount?: number;
        contextWindow?: number;
      }
    ).tokenCount = 600;
    (
      mockConnection as typeof mockConnection & {
        tokenCount?: number;
        contextWindow?: number;
      }
    ).contextWindow = 1000;
    testState.messages = Array.from({ length: 8 }, (_, index) => ({
      id: `live-message-${index}`,
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `existing Live topic ${index} about the current conversation`,
      timestamp: index,
    }));
    const suggestedPrompt = 'Start a different Live conversation about tests';
    testState.prompt = suggestedPrompt;
    mockSessionActions.generateSessionContent.mockImplementation(
      async function* () {
        yield {
          type: 'delta',
          requestId: 'live-suggestion',
          seq: 0,
          text: JSON.stringify({
            suggestion: 'new_session',
            confidence: 0.91,
          }),
        };
        yield {
          type: 'done',
          requestId: 'live-suggestion',
          model: 'fast-model',
          modelSource: 'fast',
        };
      },
    );
    mockConnection.commands = [
      { name: 'compress', description: '', source: 'builtin-command' },
    ];
    mockSessionActions.getContextUsage.mockResolvedValue({
      ...paneContextFixture,
      sessionId: 'live-session-current',
    });
    const onSessionIdChange = vi.fn();
    const props: React.ComponentProps<typeof App> = {
      onSessionIdChange,
      header: { items: ['contextUsage'] },
    };
    const { container, rerender } = renderApp(props);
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
      testState.latestChatEditorProps?.onInputTextChange?.(testState.prompt);
    });
    await flush();
    act(() => {
      vi.advanceTimersByTime(121);
    });
    await flush();
    act(() => {
      vi.advanceTimersByTime(701);
    });
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="new-session-suggestion-start"]',
        )
        ?.click();
      await Promise.resolve();
    });

    expect(compressButton.disabled).toBe(true);
    expect(mockWorkspace.client.startLive).toHaveBeenCalledWith('new');
    expect(mockSessionActions.clearSession).not.toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(onSessionIdChange).not.toHaveBeenCalledWith(undefined);

    act(() => {
      mockConnection.sessionId = 'live-session-next';
      rerender(props);
    });
    await flush();
    act(() => {
      vi.runOnlyPendingTimers();
    });
    await flush();

    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      suggestedPrompt,
      expect.any(Object),
    );
  });

  it('uses the locked workspace path when accepting a Live-context new-topic suggestion', async () => {
    vi.useFakeTimers();
    mockConnection.sessionId = 'live-session-current';
    mockConnection.sessionContext = { kind: 'live' };
    mockConnection.workspaceCwd = '';
    mockConnection.capabilities.features = ['session_generation'];
    mockWorkspace.capabilities = {
      features: ['standalone_sessions_v1'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    (
      mockConnection as typeof mockConnection & {
        tokenCount?: number;
        contextWindow?: number;
      }
    ).tokenCount = 600;
    (
      mockConnection as typeof mockConnection & {
        tokenCount?: number;
        contextWindow?: number;
      }
    ).contextWindow = 1000;
    testState.messages = Array.from({ length: 8 }, (_, index) => ({
      id: `locked-live-message-${index}`,
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `existing Live topic ${index} about the current conversation`,
      timestamp: index,
    }));
    const suggestedPrompt = 'Start a workspace conversation about tests';
    testState.prompt = suggestedPrompt;
    mockSessionActions.clearSession.mockImplementation(async () => {
      mockConnection.sessionId = undefined;
    });
    mockSessionActions.generateSessionContent.mockImplementation(
      async function* () {
        yield {
          type: 'delta',
          requestId: 'locked-live-suggestion',
          seq: 0,
          text: JSON.stringify({
            suggestion: 'new_session',
            confidence: 0.91,
          }),
        };
        yield {
          type: 'done',
          requestId: 'locked-live-suggestion',
          model: 'fast-model',
          modelSource: 'fast',
        };
      },
    );
    const onSessionIdChange = vi.fn();
    const { container } = renderApp({
      lockedWorkspaceCwd: '/tmp/project',
      onSessionIdChange,
    });
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onInputTextChange?.(testState.prompt);
    });
    await flush();
    act(() => vi.advanceTimersByTime(821));
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="new-session-suggestion-start"]',
        )
        ?.click();
      await Promise.resolve();
    });
    act(() => vi.runOnlyPendingTimers());
    await flush();

    expect(mockWorkspace.client.startLive).not.toHaveBeenCalled();
    expect(mockSessionActions.clearSession).toHaveBeenCalledOnce();
    expect(onSessionIdChange).toHaveBeenCalledWith(undefined);
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      suggestedPrompt,
      expect.any(Object),
    );
  });

  it('cancels an accepted Live new-topic suggestion when a newer global new-chat request wins', async () => {
    vi.useFakeTimers();
    const startLive = deferred<{
      v: 1;
      available: true;
      state: 'listening';
      shortcut: string;
    }>();
    mockConnection.sessionId = 'live-session-current';
    mockConnection.sessionContext = { kind: 'live' };
    mockConnection.workspaceCwd = '';
    mockConnection.capabilities.features = ['session_generation'];
    mockWorkspace.capabilities = {
      features: ['standalone_sessions_v1'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    (
      mockConnection as typeof mockConnection & {
        tokenCount?: number;
        contextWindow?: number;
      }
    ).tokenCount = 600;
    (
      mockConnection as typeof mockConnection & {
        tokenCount?: number;
        contextWindow?: number;
      }
    ).contextWindow = 1000;
    testState.messages = Array.from({ length: 8 }, (_, index) => ({
      id: `cancelled-live-message-${index}`,
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `existing Live topic ${index} about the current conversation`,
      timestamp: index,
    }));
    testState.prompt = 'Start a different Live conversation about tests';
    mockWorkspace.client.startLive.mockReturnValueOnce(startLive.promise);
    mockSessionActions.clearSession.mockImplementation(async () => {
      mockConnection.sessionId = undefined;
    });
    mockSessionActions.generateSessionContent.mockImplementation(
      async function* () {
        yield {
          type: 'delta',
          requestId: 'cancelled-live-suggestion',
          seq: 0,
          text: JSON.stringify({
            suggestion: 'new_session',
            confidence: 0.91,
          }),
        };
        yield {
          type: 'done',
          requestId: 'cancelled-live-suggestion',
          model: 'fast-model',
          modelSource: 'fast',
        };
      },
    );
    const shellRef = createRef<WebShellApi>();
    const { container } = renderApp({ shellRef });
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onInputTextChange?.(testState.prompt);
    });
    await flush();
    act(() => vi.advanceTimersByTime(821));
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="new-session-suggestion-start"]',
        )
        ?.click();
      await Promise.resolve();
    });

    await act(async () => {
      await shellRef.current?.createNewSession();
    });
    await act(async () => {
      startLive.resolve({
        v: 1,
        available: true,
        state: 'listening',
        shortcut: 'Command+Q',
      });
      await startLive.promise;
    });
    act(() => vi.runOnlyPendingTimers());
    await flush();

    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(testState.latestChatEditorProps?.disabled).toBe(false);
  });

  it('cancels an accepted Live new-topic suggestion after leaving Live', async () => {
    vi.useFakeTimers();
    mockConnection.sessionId = 'live-session-current';
    mockConnection.sessionContext = { kind: 'live' };
    mockConnection.workspaceCwd = '';
    mockConnection.capabilities.features = ['session_generation'];
    (
      mockConnection as typeof mockConnection & {
        tokenCount?: number;
        contextWindow?: number;
      }
    ).tokenCount = 600;
    (
      mockConnection as typeof mockConnection & {
        tokenCount?: number;
        contextWindow?: number;
      }
    ).contextWindow = 1000;
    testState.messages = Array.from({ length: 8 }, (_, index) => ({
      id: `live-message-${index}`,
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `existing Live topic ${index} about the current conversation`,
      timestamp: index,
    }));
    testState.prompt = 'Start a different Live conversation about tests';
    mockSessionActions.generateSessionContent.mockImplementation(
      async function* () {
        yield {
          type: 'delta',
          requestId: 'live-suggestion',
          seq: 0,
          text: JSON.stringify({
            suggestion: 'new_session',
            confidence: 0.91,
          }),
        };
        yield {
          type: 'done',
          requestId: 'live-suggestion',
          model: 'fast-model',
          modelSource: 'fast',
        };
      },
    );
    const { container, rerender } = renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onInputTextChange?.(testState.prompt);
    });
    await flush();
    act(() => {
      vi.advanceTimersByTime(121);
    });
    await flush();
    act(() => {
      vi.advanceTimersByTime(701);
    });
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="new-session-suggestion-start"]',
        )
        ?.click();
      await Promise.resolve();
    });

    act(() => {
      mockConnection.sessionId = 'workspace-session';
      mockConnection.sessionContext = {
        kind: 'workspace',
        cwd: '/workspace',
      };
      rerender();
    });
    await flush();
    act(() => {
      vi.runOnlyPendingTimers();
    });
    await flush();

    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });

  it('suggests sending a side question with BTW and clears the accepted draft', async () => {
    vi.useFakeTimers();
    mockConnection.capabilities.features = ['session_generation'];
    (
      mockConnection as typeof mockConnection & {
        tokenCount?: number;
        contextWindow?: number;
      }
    ).tokenCount = 600;
    (
      mockConnection as typeof mockConnection & {
        tokenCount?: number;
        contextWindow?: number;
      }
    ).contextWindow = 1000;
    testState.messages = Array.from({ length: 8 }, (_, index) => ({
      id: `m-btw-${index}`,
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `existing session topic ${index} about daemon generation review work`,
      timestamp: index,
    }));
    const sideQuestion = '这里的 confidence 阈值为什么是 0.75？';
    testState.prompt = sideQuestion;
    mockSessionActions.generateSessionContent.mockImplementation(
      async function* () {
        yield {
          type: 'delta',
          requestId: 'req-btw',
          seq: 0,
          text: JSON.stringify({
            suggestion: 'btw',
            confidence: 0.92,
          }),
        };
        yield {
          type: 'done',
          requestId: 'req-btw',
          model: 'fast-model',
          modelSource: 'fast',
        };
      },
    );

    const { container } = renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onInputTextChange?.(testState.prompt);
    });
    await flush();
    act(() => {
      vi.advanceTimersByTime(121);
    });
    await flush();
    act(() => {
      vi.advanceTimersByTime(701);
    });
    await flush();

    expect(
      container.querySelector('[data-testid="btw-suggestion"]')?.textContent,
    ).toContain('side question');

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="btw-suggestion-send"]')
        ?.click();
      await Promise.resolve();
    });

    expect(mockSessionActions.btwSessionStream).toHaveBeenCalledWith(
      sideQuestion,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(editorCommit).toHaveBeenCalledTimes(1);

    const newTask = '帮我写一篇新的设计文档，主题是 Web Shell 新功能方案';
    mockSessionActions.generateSessionContent.mockImplementation(
      async function* () {
        yield {
          type: 'delta',
          requestId: 'req-new-session-after-btw',
          seq: 0,
          text: JSON.stringify({
            suggestion: 'new_session',
            confidence: 0.94,
          }),
        };
        yield {
          type: 'done',
          requestId: 'req-new-session-after-btw',
          model: 'fast-model',
          modelSource: 'fast',
        };
      },
    );
    testState.prompt = newTask;
    act(() => {
      testState.latestChatEditorProps?.onInputTextChange?.(newTask);
    });
    await flush();
    act(() => {
      vi.advanceTimersByTime(121);
    });
    await flush();
    act(() => {
      vi.advanceTimersByTime(701);
    });
    await flush();

    expect(
      container.querySelector('[data-testid="new-session-suggestion"]'),
    ).not.toBeNull();
  });

  it('refuses a visible BTW suggestion when an inline tag is added before acceptance', async () => {
    vi.useFakeTimers();
    mockConnection.capabilities.features = ['session_generation'];
    (
      mockConnection as typeof mockConnection & {
        tokenCount?: number;
        contextWindow?: number;
      }
    ).tokenCount = 600;
    (
      mockConnection as typeof mockConnection & {
        tokenCount?: number;
        contextWindow?: number;
      }
    ).contextWindow = 1000;
    testState.messages = Array.from({ length: 8 }, (_, index) => ({
      id: `m-btw-attachment-${index}`,
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `existing session topic ${index} about daemon generation review work`,
      timestamp: index,
    }));
    testState.prompt = '顺便看看这里为什么会报错？';
    mockSessionActions.generateSessionContent.mockImplementation(
      async function* () {
        yield {
          type: 'delta',
          requestId: 'req-btw-attachment',
          seq: 0,
          text: JSON.stringify({
            suggestion: 'btw',
            confidence: 0.95,
          }),
        };
        yield {
          type: 'done',
          requestId: 'req-btw-attachment',
          model: 'fast-model',
          modelSource: 'fast',
        };
      },
    );

    const { container } = renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onInputTextChange?.(testState.prompt);
    });
    await flush();
    act(() => {
      vi.advanceTimersByTime(121);
    });
    await flush();
    act(() => {
      vi.advanceTimersByTime(701);
    });
    await flush();

    expect(
      container.querySelector('[data-testid="btw-suggestion"]'),
    ).not.toBeNull();

    testState.inputAnnotations = [
      {
        type: 'reference',
        text: '@src/App.tsx',
        start: 0,
        end: 12,
        reference: {
          id: 'src/App.tsx',
          value: 'src/App.tsx',
          serialized: '@src/App.tsx',
        },
      },
    ];
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="btw-suggestion-send"]')
        ?.click();
      await Promise.resolve();
    });

    expect(mockSessionActions.btwSessionStream).not.toHaveBeenCalled();
    expect(editorCommit).not.toHaveBeenCalled();
  });

  it('waits for the current session to detach before auto-submitting the suggested new-session draft', async () => {
    vi.useFakeTimers();
    const clear = deferred<void>();
    mockConnection.context = {
      v: 1,
      sessionId: 'session-1',
      workspaceCwd: '/tmp/project',
      state: {},
      recovery: { kind: 'interrupted_prompt', canContinue: true },
    };
    mockConnection.capabilities.features = ['session_generation'];
    (
      mockConnection as typeof mockConnection & {
        tokenCount?: number;
        contextWindow?: number;
      }
    ).tokenCount = 600;
    (
      mockConnection as typeof mockConnection & {
        tokenCount?: number;
        contextWindow?: number;
      }
    ).contextWindow = 1000;
    testState.messages = Array.from({ length: 8 }, (_, index) => ({
      id: `m-delayed-${index}`,
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `existing session topic ${index} about daemon generation review work`,
      timestamp: index,
    }));
    const delayedPrompt =
      'Help me brainstorm Web Shell interaction ideas on top of this interface for a design doc';
    testState.prompt = delayedPrompt;
    mockSessionActions.clearSession.mockImplementation(async () => {
      await clear.promise;
      mockConnection.sessionId = undefined;
    });
    mockSessionActions.generateSessionContent.mockImplementation(
      async function* () {
        yield {
          type: 'delta',
          requestId: 'req-2',
          seq: 0,
          text: JSON.stringify({
            suggestion: 'new_session',
            confidence: 0.91,
          }),
        };
        yield {
          type: 'done',
          requestId: 'req-2',
          model: 'fast-model',
          modelSource: 'fast',
        };
      },
    );

    const { container, rerender } = renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onInputTextChange?.(testState.prompt);
    });
    await flush();
    act(() => {
      vi.advanceTimersByTime(121);
    });
    await flush();
    act(() => {
      vi.advanceTimersByTime(701);
    });
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="new-session-suggestion-start"]',
        )
        ?.click();
      await Promise.resolve();
    });

    expect(mockSessionActions.clearSession).toHaveBeenCalledTimes(1);
    expect(mockConnection.sessionId).toBe('session-1');
    expect(testState.latestChatEditorProps?.disabled).toBe(true);
    expect(
      container.querySelector('[data-testid="session-recovery-banner"]'),
    ).toBeNull();
    expect(mockSessionActions.continueSession).not.toHaveBeenCalled();
    rerender();
    await flush();
    act(() => {
      vi.runOnlyPendingTimers();
    });
    await flush();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();

    await act(async () => clear.resolve());
    act(() => {
      vi.runOnlyPendingTimers();
    });
    await flush();

    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      delayedPrompt,
      expect.any(Object),
    );
  });

  it('dismisses a stale new-session suggestion after the draft changes before acceptance', async () => {
    vi.useFakeTimers();
    mockConnection.capabilities.features = ['session_generation'];
    (
      mockConnection as typeof mockConnection & {
        tokenCount?: number;
        contextWindow?: number;
      }
    ).tokenCount = 600;
    (
      mockConnection as typeof mockConnection & {
        tokenCount?: number;
        contextWindow?: number;
      }
    ).contextWindow = 1000;
    testState.messages = Array.from({ length: 8 }, (_, index) => ({
      id: `m-stale-${index}`,
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `existing session topic ${index} about daemon generation review work`,
      timestamp: index,
    }));
    testState.prompt =
      'Help me brainstorm Web Shell interaction ideas on top of this interface for a design doc';
    mockSessionActions.generateSessionContent.mockImplementation(
      async function* () {
        yield {
          type: 'delta',
          requestId: 'req-stale',
          seq: 0,
          text: JSON.stringify({
            suggestion: 'new_session',
            confidence: 0.91,
          }),
        };
        yield {
          type: 'done',
          requestId: 'req-stale',
          model: 'fast-model',
          modelSource: 'fast',
        };
      },
    );

    const { container } = renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onInputTextChange?.(testState.prompt);
    });
    await flush();
    act(() => {
      vi.advanceTimersByTime(121);
    });
    await flush();
    act(() => {
      vi.advanceTimersByTime(701);
    });
    await flush();

    expect(
      container.querySelector('[data-testid="new-session-suggestion"]'),
    ).not.toBeNull();

    testState.prompt = '顺手补个测试并继续当前实现';
    act(() => {
      testState.latestChatEditorProps?.onInputTextChange?.(testState.prompt);
    });
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="new-session-suggestion-start"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();

    expect(mockSessionActions.clearSession).not.toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-testid="new-session-suggestion"]'),
    ).toBeNull();
  });

  it('cancels the pending new-session auto-submit when another session becomes active first', async () => {
    vi.useFakeTimers();
    const clear = deferred<void>();
    mockConnection.capabilities.features = ['session_generation'];
    (
      mockConnection as typeof mockConnection & {
        tokenCount?: number;
        contextWindow?: number;
      }
    ).tokenCount = 600;
    (
      mockConnection as typeof mockConnection & {
        tokenCount?: number;
        contextWindow?: number;
      }
    ).contextWindow = 1000;
    testState.messages = Array.from({ length: 8 }, (_, index) => ({
      id: `m-switch-${index}`,
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `existing session topic ${index} about daemon generation review work`,
      timestamp: index,
    }));
    testState.prompt =
      'Help me brainstorm Web Shell interaction ideas on top of this interface for a design doc';
    mockSessionActions.clearSession.mockImplementation(() => clear.promise);
    mockSessionActions.generateSessionContent.mockImplementation(
      async function* () {
        yield {
          type: 'delta',
          requestId: 'req-switch',
          seq: 0,
          text: JSON.stringify({
            suggestion: 'new_session',
            confidence: 0.91,
          }),
        };
        yield {
          type: 'done',
          requestId: 'req-switch',
          model: 'fast-model',
          modelSource: 'fast',
        };
      },
    );

    const { container, rerender } = renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onInputTextChange?.(testState.prompt);
    });
    await flush();
    act(() => {
      vi.advanceTimersByTime(121);
    });
    await flush();
    act(() => {
      vi.advanceTimersByTime(701);
    });
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="new-session-suggestion-start"]',
        )
        ?.click();
      await Promise.resolve();
    });

    mockConnection.sessionId = 'session-other';
    rerender();
    await flush();

    await act(async () => clear.resolve());
    act(() => {
      vi.runOnlyPendingTimers();
    });
    await flush();

    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });

  it('keeps concurrent programmatic submissions behind session preparation', async () => {
    mockConnection.sessionId = undefined;
    const callbackStarted = deferred<void>();
    const callbackFinished = deferred<void>();
    mockSessionActions.createSession.mockImplementation(async () => {
      mockConnection.sessionId = 'session-created';
      mockConnection.workspaceCwd = '/workspace';
      return { sessionId: 'session-created' };
    });
    const onSessionCreated = vi.fn(async () => {
      callbackStarted.resolve();
      await callbackFinished.promise;
    });
    renderApp({ onSessionCreated });
    await flush();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('first');
      await callbackStarted.promise;
    });
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('second');
      await Promise.resolve();
    });

    expect(mockSessionActions.createSession).toHaveBeenCalledOnce();
    expect(mockSessionActions.attachSession).not.toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();

    await act(async () => {
      callbackFinished.resolve();
      await vi.waitFor(() => {
        expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
      });
    });
    expect(mockSessionActions.attachSession).toHaveBeenCalledOnce();
  });

  it('cancels an approved submission when navigation occurs during session preparation', async () => {
    mockConnection.sessionId = undefined;
    const callbackStarted = deferred<void>();
    const callbackFinished = deferred<void>();
    mockSessionActions.createSession.mockImplementation(async () => {
      mockConnection.sessionId = 'session-created';
      return { sessionId: 'session-created' };
    });
    const onSessionCreated = vi.fn(async () => {
      callbackStarted.resolve();
      await callbackFinished.promise;
    });
    const onSubmitBefore = vi.fn().mockResolvedValue(undefined);
    const onSessionChange = vi.fn();
    const { rerender } = renderApp({
      onSessionChange,
      onSessionCreated,
      onSubmitBefore,
    });
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('first');
    });
    await callbackStarted.promise;
    act(() => {
      mockConnection.loadingTranscript = true;
      rerender({
        onSessionChange,
        onSessionCreated,
        onSubmitBefore,
      });
    });
    act(() => {
      mockConnection.loadingTranscript = false;
      rerender({
        onSessionChange,
        onSessionCreated,
        onSubmitBefore,
      });
    });
    await act(async () => {
      callbackFinished.resolve();
      await callbackFinished.promise;
    });
    await flush();

    expect(mockSessionActions.attachSession).toHaveBeenCalledOnce();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(editorCommit).not.toHaveBeenCalled();
    expect(editorClear).not.toHaveBeenCalled();
    expect(mockFollowup.clear).not.toHaveBeenCalled();
    expect(onSessionChange).not.toHaveBeenCalled();
    expect(testState.prompt).toBe('hello');
  });

  it('cancels a default submission when navigation occurs during session preparation', async () => {
    mockConnection.sessionId = undefined;
    const callbackStarted = deferred<void>();
    const callbackFinished = deferred<void>();
    mockSessionActions.createSession.mockImplementation(async () => {
      mockConnection.sessionId = 'session-created';
      mockConnection.workspaceCwd = '/workspace';
      testState.ownerVersion += 1;
      return { sessionId: 'session-created' };
    });
    const onSessionCreated = vi.fn(async () => {
      callbackStarted.resolve();
      await callbackFinished.promise;
    });
    const onSessionChange = vi.fn();
    const { rerender } = renderApp({ onSessionChange, onSessionCreated });
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('first');
    });
    await callbackStarted.promise;
    const secondCommit = vi.fn();
    let secondAccepted: boolean | void;
    act(() => {
      secondAccepted = testState.latestChatEditorProps?.onSubmit(
        'second',
        undefined,
        secondCommit,
      );
      if (secondAccepted !== false) secondCommit();
    });
    expect(secondAccepted).toBe(false);
    expect(secondCommit).not.toHaveBeenCalled();
    act(() => {
      mockConnection.loadingTranscript = true;
      rerender({
        onSessionChange,
        onSessionCreated,
      });
    });
    act(() => {
      mockConnection.loadingTranscript = false;
      rerender({
        onSessionChange,
        onSessionCreated,
      });
    });
    await act(async () => {
      callbackFinished.resolve();
      await callbackFinished.promise;
    });
    await flush();

    expect(mockSessionActions.attachSession).toHaveBeenCalledOnce();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(editorCommit).not.toHaveBeenCalled();
    expect(secondCommit).not.toHaveBeenCalled();
    expect(editorClear).not.toHaveBeenCalled();
    expect(mockFollowup.clear).not.toHaveBeenCalled();
    expect(onSessionChange).not.toHaveBeenCalled();
    expect(testState.prompt).toBe('hello');
  });

  it('keeps the first prompt retryable through its lazy session commit', async () => {
    mockConnection.sessionId = undefined;
    const callbackStarted = deferred<void>();
    const callbackFinished = deferred<void>();
    mockSessionActions.createSession.mockImplementation(async () => {
      testState.ownerVersion += 1;
      return { sessionId: 'session-created' };
    });
    const onSessionCreated = vi.fn(async () => {
      callbackStarted.resolve();
      await callbackFinished.promise;
    });
    const onSubmitBefore = vi.fn().mockResolvedValue(undefined);
    const { container, rerender } = renderApp({
      onSessionCreated,
      onSubmitBefore,
    });
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('first');
    });
    await callbackStarted.promise;
    rerender({ onSessionCreated, onSubmitBefore });
    await act(async () => {
      callbackFinished.resolve();
      await callbackFinished.promise;
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();
    });
    act(() => {
      mockConnection.sessionId = 'session-created';
      mockConnection.workspaceCwd = '/workspace';
      rerender({ onSessionCreated, onSubmitBefore });
    });
    await flush();

    act(() => {
      testState.blocks = [
        { kind: 'error', source: 'turn_error', id: 'turn-error-created' },
      ];
      rerender({ onSessionCreated, onSubmitBefore });
    });
    expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
      await Promise.resolve();
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
    expect(mockSessionActions.sendPrompt).toHaveBeenLastCalledWith(
      'first',
      expect.objectContaining({ retry: true }),
    );
  });

  it('refreshes unknown-workspace retry ownership after accepting a prompt', async () => {
    mockConnection.workspaceCwd = undefined;
    const retrySend = deferred<void>();
    let retryAdmitted: (() => void) | undefined;
    mockSessionActions.sendPrompt
      .mockResolvedValueOnce(undefined)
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
      testState.ownerVersion += 1;
      rerender();
    });
    testState.prompt = 'after reconnect';
    await clickSubmit(container);
    act(() => {
      testState.blocks = [
        { kind: 'error', source: 'turn_error', id: 'turn-error-reconnect' },
      ];
      rerender();
    });
    await flush();
    expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
    });
    expect(retryAdmitted).toBeTypeOf('function');
    act(() => retryAdmitted?.());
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

  it.each(['none', 'low', undefined] as const)(
    'uses startup configuration for standalone welcome reasoning %s',
    async (selection) => {
      const modelId = 'qwen3.8-max';
      mockConnection.sessionId = undefined;
      mockConnection.workspaceCwd = undefined;
      mockConnection.sessionContext = { kind: 'standalone' };
      mockConnection.capabilities = {
        qwenCodeVersion: 'test',
        features: ['standalone_sessions_v1', 'session_startup_config'],
      };
      mockConnection.currentModel = modelId;
      mockConnection.models = [
        {
          id: modelId,
          label: 'Qwen',
          reasoningPreview: {
            enabled: true,
            effort: 'high',
            efforts: ['low', 'high'],
            defaultEffort: 'high',
            canDisable: true,
          },
        },
      ];
      mockSessionActions.createSession.mockImplementation(async () => {
        mockConnection.sessionId = 'session-created';
        return { sessionId: 'session-created' };
      });

      renderApp();
      await flush();
      if (selection !== undefined) {
        act(() => {
          testState.latestChatEditorProps?.onSelectReasoningEffort?.(selection);
        });
      }
      await act(async () => {
        testState.latestChatEditorProps?.onSubmit('first prompt');
        await vi.waitFor(() =>
          expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce(),
        );
      });

      const createOptions = mockSessionActions.createSession.mock.calls[0][0];
      expect(createOptions).toMatchObject({
        sessionContext: { kind: 'standalone' },
      });
      if (selection === undefined) {
        expect(createOptions).not.toHaveProperty('startupConfig');
      } else {
        expect(createOptions).toHaveProperty('startupConfig', {
          modelServiceId: modelId,
          reasoningEffort: selection,
        });
        expect(createOptions).not.toHaveProperty('modelServiceId');
      }
      expect(mockSessionActions.setReasoningEffort).not.toHaveBeenCalled();
    },
  );

  it('clears a stale welcome disable after reasoning becomes mandatory', async () => {
    const reasoningPreview = (canDisable: boolean) => ({
      enabled: true,
      effort: 'xhigh',
      efforts: ['low', 'medium', 'xhigh'],
      defaultEffort: 'xhigh',
      canDisable,
    });
    mockConnection.sessionId = undefined;
    mockConnection.workspaceCwd = '/workspace';
    mockConnection.currentModel = 'qwen3.8-max';
    mockConnection.models = [
      {
        id: 'qwen3.8-max',
        label: 'qwen3.8-max',
        reasoningPreview: reasoningPreview(true),
      },
    ];
    mockSessionActions.createSession.mockImplementation(async () => {
      mockConnection.sessionId = 'session-created';
      return { sessionId: 'session-created' };
    });

    const { rerender } = renderApp();
    await flush();
    act(() => {
      testState.latestChatEditorProps?.onSelectReasoningEffort?.('none');
    });
    await flush();
    expect(testState.latestChatEditorProps?.reasoning?.enabled).toBe(false);

    mockConnection.models = [
      {
        id: 'qwen3.8-max',
        label: 'qwen3.8-max',
        reasoningPreview: reasoningPreview(false),
      },
    ];
    rerender();
    await flush();
    expect(testState.latestChatEditorProps?.reasoning).toMatchObject({
      enabled: true,
      canDisable: false,
      effort: 'xhigh',
    });

    mockConnection.models = [
      {
        id: 'qwen3.8-max',
        label: 'qwen3.8-max',
        reasoningPreview: reasoningPreview(true),
      },
    ];
    rerender();
    await flush();
    expect(testState.latestChatEditorProps?.reasoning).toMatchObject({
      enabled: true,
      canDisable: true,
      effort: 'xhigh',
    });

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('first prompt');
      await vi.waitFor(() => {
        expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();
      });
    });
    expect(mockSessionActions.setReasoningEffort).toHaveBeenCalledWith(
      'default',
      { persistIfUnset: true },
    );
  });

  it.each([false, true])(
    'keeps reasoning persistence scoped with standalone=%s',
    async (standalone) => {
      mockConnection.sessionContext = standalone
        ? { kind: 'standalone' }
        : undefined;
      mockConnection.context = {
        v: 1,
        sessionId: 'session-1',
        workspaceCwd: '/tmp/project',
        state: {},
      };
      renderApp();
      await flush();
      await act(async () => {
        await testState.latestChatEditorProps?.onSelectReasoningEffort?.(
          'medium',
        );
      });
      expect(mockSessionActions.setReasoningEffort).toHaveBeenCalledWith(
        'medium',
        { persistIfUnset: !standalone },
      );
    },
  );

  it('does not retarget a stale model-bound reasoning intent', async () => {
    const reasoningPreview = (effort: string) => ({
      enabled: true,
      effort,
      efforts: ['low', 'medium', 'max'],
      defaultEffort: effort,
      canDisable: true,
    });
    mockConnection.sessionId = undefined;
    mockConnection.workspaceCwd = '/workspace';
    mockConnection.currentModel = 'model-a';
    mockConnection.models = [
      {
        id: 'model-a',
        label: 'model-a',
        reasoningPreview: reasoningPreview('low'),
      },
      {
        id: 'model-b',
        label: 'model-b',
        reasoningPreview: reasoningPreview('medium'),
      },
      {
        id: 'model-c',
        label: 'model-c',
        reasoningPreview: reasoningPreview('low'),
      },
    ];

    const { rerender } = renderApp();
    await flush();
    act(() => {
      testState.latestChatEditorProps?.onSelectReasoningEffort?.('max');
    });
    await flush();
    expect(testState.latestChatEditorProps?.reasoning?.effort).toBe('max');

    mockConnection.currentModel = 'model-b';
    rerender();
    await flush();
    expect(testState.latestChatEditorProps?.reasoning?.effort).toBe('medium');

    act(() => {
      testState.latestChatEditorProps?.onSelectModel?.('model-c');
    });
    await flush();

    expect(testState.latestChatEditorProps?.reasoning?.effort).toBe('low');
  });

  it.each([
    ['picker', 'none'],
    ['slash', 'none'],
    ['picker', 'medium'],
    ['slash', 'medium'],
  ] as const)(
    'retains compatible Welcome %s selection %s until first-prompt persistence',
    async (entry, selection) => {
      const targetModel = selection === 'none' ? 'qwen3.7-plus' : 'model-b';
      const tieredPreview = {
        enabled: true,
        effort: 'low',
        efforts: ['low', 'medium', 'xhigh'],
        defaultEffort: 'low',
        canDisable: true,
      };
      mockConnection.sessionId = undefined;
      mockConnection.workspaceCwd = '/workspace';
      mockConnection.currentModel = 'qwen3.8-max';
      mockConnection.models = [
        { id: 'qwen3.8-max', label: 'Source', reasoningPreview: tieredPreview },
        {
          id: targetModel,
          label: 'Target',
          reasoningPreview:
            selection === 'none'
              ? { enabled: true, efforts: [], canDisable: true }
              : tieredPreview,
        },
      ];
      mockSessionActions.createSession.mockImplementation(async () => {
        mockConnection.sessionId = 'session-created';
        return { sessionId: 'session-created' };
      });

      renderApp();
      await flush();
      act(() => {
        testState.latestChatEditorProps?.onSelectReasoningEffort?.(selection);
      });
      await flush();
      act(() => {
        if (entry === 'slash') {
          testState.latestChatEditorProps?.onSubmit(`/model ${targetModel}`);
        } else {
          testState.latestChatEditorProps?.onSelectModel?.(targetModel);
        }
      });
      await flush();

      expect(testState.latestChatEditorProps?.reasoning).toMatchObject(
        selection === 'none'
          ? { enabled: false, efforts: [] }
          : { enabled: true, effort: selection },
      );
      expect(mockSessionActions.createSession).not.toHaveBeenCalled();
      expect(mockSessionActions.setModel).not.toHaveBeenCalled();
      expect(mockSessionActions.setReasoningEffort).not.toHaveBeenCalled();

      await act(async () => {
        testState.latestChatEditorProps?.onSubmit('first prompt');
        await vi.waitFor(() =>
          expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce(),
        );
      });
      expect(mockSessionActions.setModel).toHaveBeenCalledWith(targetModel);
      expect(mockSessionActions.setReasoningEffort).toHaveBeenCalledWith(
        selection,
        { persistIfUnset: true },
      );
      expect(
        mockSessionActions.setReasoningEffort.mock.invocationCallOrder[0],
      ).toBeGreaterThan(
        mockSessionActions.setModel.mock.invocationCallOrder[0],
      );
      expect(
        mockSessionActions.sendPrompt.mock.invocationCallOrder[0],
      ).toBeGreaterThan(
        mockSessionActions.setReasoningEffort.mock.invocationCallOrder[0],
      );
    },
  );

  it('enables toggle-only Welcome thinking after a saved off preference', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.currentModel = 'qwen3.7-plus';
    mockConnection.models = [
      {
        id: 'qwen3.7-plus',
        label: 'Qwen',
        reasoningPreview: {
          enabled: false,
          effort: 'default',
          efforts: [],
          canDisable: true,
        },
      },
    ];
    renderApp();
    await flush();
    act(() =>
      testState.latestChatEditorProps?.onSelectReasoningEffort?.(
        'default',
        'toggle',
      ),
    );
    await flush();
    expect(testState.latestChatEditorProps?.reasoning?.enabled).toBe(true);
  });

  it.each([
    ['toggle', 'gpt-5.4', false, undefined, undefined],
    ['toggle', 'gpt-5.5', false, undefined, undefined],
    ['toggle', 'gpt-5.5', true, undefined, undefined],
    [undefined, 'gpt-5.4', false, undefined, undefined],
    [undefined, 'gpt-5.5', false, undefined, undefined],
    [undefined, 'gpt-5.5', false, false, undefined],
    [undefined, 'gpt-5.4', true, undefined, 'default'],
    [undefined, 'gpt-5.5', true, false, undefined],
  ] as const)(
    'keeps Welcome on intent tied to its source model (%s, %s, target enabled=%s, canEnable=%s, enableValue=%s)',
    async (source, targetModel, targetEnabled, canEnable, enableValue) => {
      const carryTier =
        source !== 'toggle' && canEnable !== false && enableValue !== 'default';
      mockConnection.sessionId = undefined;
      mockConnection.workspaceCwd = '/workspace';
      mockConnection.currentModel = 'qwen3.8-max';
      mockConnection.models = [
        {
          id: 'qwen3.8-max',
          label: 'Qwen',
          reasoningPreview: {
            enabled: false,
            effort: 'none',
            efforts: ['low', 'medium', 'xhigh'],
            defaultEffort: 'xhigh',
            canDisable: true,
          },
        },
        {
          id: targetModel,
          label: 'GPT',
          reasoningPreview: {
            enabled: targetEnabled,
            canEnable,
            enableValue,
            effort: 'medium',
            efforts: ['low', 'medium', 'high', 'xhigh'],
            defaultEffort: 'medium',
            canDisable: true,
          },
        },
      ];
      mockSessionActions.createSession.mockImplementation(async () => {
        mockConnection.sessionId = 'session-created';
        return { sessionId: 'session-created' };
      });
      renderApp();
      await flush();
      act(() =>
        testState.latestChatEditorProps?.onSelectReasoningEffort?.(
          'xhigh',
          source,
        ),
      );
      await flush();
      expect(testState.latestChatEditorProps?.reasoning).toMatchObject({
        enabled: true,
        effort: 'xhigh',
      });
      act(() => testState.latestChatEditorProps?.onSelectModel?.(targetModel));
      await flush();
      expect(testState.latestChatEditorProps?.reasoning).toMatchObject(
        carryTier
          ? { enabled: true, effort: 'xhigh' }
          : { enabled: targetEnabled, effort: 'medium' },
      );
      await act(async () => {
        testState.latestChatEditorProps?.onSubmit('first prompt');
        await vi.waitFor(() =>
          expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce(),
        );
      });
      if (!carryTier) {
        expect(mockSessionActions.setReasoningEffort).not.toHaveBeenCalled();
      } else {
        expect(mockSessionActions.setReasoningEffort).toHaveBeenCalledWith(
          'xhigh',
          { persistIfUnset: true },
        );
      }
    },
  );

  it.each([
    { enabled: false, canEnable: false },
    { enabled: true, effort: 'high', enableValue: 'default' },
  ] as const)(
    'drops a pending Welcome tier when refreshed metadata blocks it: %j',
    async (blockedState) => {
      mockConnection.sessionId = undefined;
      mockConnection.workspaceCwd = '/workspace';
      mockConnection.currentModel = 'gpt-5.5';
      const reasoningPreview = {
        enabled: false,
        effort: 'medium',
        efforts: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'medium',
        canDisable: true,
      };
      mockConnection.models = [
        { id: 'gpt-5.5', label: 'GPT', reasoningPreview },
      ];
      mockSessionActions.createSession.mockImplementation(async () => {
        mockConnection.sessionId = 'session-created';
        return { sessionId: 'session-created' };
      });
      const { rerender } = renderApp();
      await flush();
      act(() =>
        testState.latestChatEditorProps?.onSelectReasoningEffort?.('xhigh'),
      );
      await flush();
      expect(testState.latestChatEditorProps?.reasoning).toMatchObject({
        enabled: true,
        effort: 'xhigh',
      });
      mockConnection.models = [
        {
          id: 'gpt-5.5',
          label: 'GPT',
          reasoningPreview: { ...reasoningPreview, ...blockedState },
        },
      ];
      rerender();
      await flush();
      expect(testState.latestChatEditorProps?.reasoning).toEqual({
        ...reasoningPreview,
        ...blockedState,
      });
      await act(async () => {
        testState.latestChatEditorProps?.onSubmit('first prompt');
        await vi.waitFor(() =>
          expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce(),
        );
      });
      expect(mockSessionActions.setReasoningEffort).not.toHaveBeenCalled();
      expect(mockSessionActions.releaseSession).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['max', false],
    ['none', false],
    ['max', true],
    ['none', true],
  ] as const)(
    'uses the target Welcome preview without resetting %s (pending=%s)',
    async (selection, pending) => {
      const sourceModel = selection === 'max' ? 'gpt-6-astra' : 'gpt-5.5';
      const targetModel = selection === 'max' ? 'gpt-5.4' : 'gpt-6-astra';
      const targetPreview = {
        enabled: true,
        effort: selection === 'max' ? 'xhigh' : 'medium',
        efforts: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'medium',
        canDisable: selection === 'max',
      };
      mockConnection.sessionId = undefined;
      mockConnection.workspaceCwd = '/workspace';
      mockConnection.currentModel = sourceModel;
      mockConnection.models = [
        {
          id: sourceModel,
          label: sourceModel,
          reasoningPreview: {
            enabled: selection !== 'none',
            effort: selection,
            efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
            defaultEffort: 'medium',
            canDisable: selection === 'none',
          },
        },
        {
          id: targetModel,
          label: targetModel,
          reasoningPreview: targetPreview,
        },
      ];
      mockSessionActions.createSession.mockImplementation(async () => {
        mockConnection.sessionId = 'session-created';
        return { sessionId: 'session-created' };
      });
      renderApp();
      await flush();
      if (pending) {
        act(() =>
          testState.latestChatEditorProps?.onSelectReasoningEffort?.(selection),
        );
        await flush();
      }
      act(() => testState.latestChatEditorProps?.onSelectModel?.(targetModel));
      await flush();
      expect(testState.latestChatEditorProps?.reasoning).toEqual(targetPreview);
      await act(async () => {
        testState.latestChatEditorProps?.onSubmit('first prompt');
        await vi.waitFor(() =>
          expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce(),
        );
      });
      expect(mockSessionActions.setReasoningEffort).not.toHaveBeenCalled();
    },
  );

  it('commits the first prompt after creating its session', async () => {
    mockConnection.sessionId = undefined;
    mockSessionActions.createSession.mockImplementation(async () => {
      mockConnection.sessionId = 'session-created';
      return { sessionId: 'session-created' };
    });
    const commitAccepted = vi.fn();
    renderApp();
    await flush();

    let accepted: boolean | void = undefined;
    act(() => {
      accepted = testState.latestChatEditorProps?.onSubmit(
        'first prompt',
        undefined,
        undefined,
        commitAccepted,
      );
    });

    expect(accepted).toBe(false);
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledExactlyOnceWith(
        'first prompt',
        expect.objectContaining({ keepOnNavigation: true }),
      );
    });
    expect(mockFollowup.clear).toHaveBeenCalledOnce();
    expect(commitAccepted).toHaveBeenCalledOnce();
    expect(sessionCatalogController.sessionCreated).toHaveBeenCalledWith(
      '/workspace',
      'session-created',
    );
  });

  it('lets a selected session bypass a stale preparation promise', async () => {
    mockConnection.sessionId = undefined;
    const callbackStarted = deferred<void>();
    const callbackFinished = deferred<void>();
    mockSessionActions.createSession.mockImplementation(async () => {
      mockConnection.sessionId = 'session-created';
      return { sessionId: 'session-created' };
    });
    const onSessionCreated = vi.fn(async () => {
      callbackStarted.resolve();
      await callbackFinished.promise;
    });
    const { rerender } = renderApp({ onSessionCreated });
    await flush();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('first');
      await callbackStarted.promise;
    });
    mockConnection.sessionId = 'session-selected';
    rerender({ onSessionCreated });
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('second');
      await vi.waitFor(() => {
        expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
      });
    });

    expect(mockSessionActions.attachSession).not.toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      'second',
      expect.any(Object),
    );

    await act(async () => {
      callbackFinished.resolve();
      await vi.waitFor(() => {
        expect(mockSessionActions.releaseSession).toHaveBeenCalledWith(
          'session-created',
        );
      });
    });
    expect(mockSessionActions.attachSession).not.toHaveBeenCalled();
    expect(mockSessionActions.clearSession).not.toHaveBeenCalled();
  });

  it('lets a selected session bypass creation before its id is allocated', async () => {
    mockConnection.sessionId = undefined;
    const creationFinished = deferred<{ sessionId: string }>();
    mockSessionActions.createSession.mockImplementation(
      () => creationFinished.promise,
    );
    const { container, rerender } = renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('first');
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.createSession).toHaveBeenCalledOnce();
    });
    act(() => {
      mockConnection.sessionId = 'session-selected';
      testState.blocks = [
        { kind: 'error', source: 'turn_error', id: 'selected-error' },
      ];
      rerender();
    });
    expect(container.querySelector('[data-testid="retry"]')).toBeNull();
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('second');
      await vi.waitFor(() => {
        expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
      });
    });

    expect(mockSessionActions.attachSession).not.toHaveBeenCalled();
    await act(async () => {
      creationFinished.resolve({ sessionId: 'session-created' });
      await vi.waitFor(() => {
        expect(mockSessionActions.releaseSession).toHaveBeenCalledWith(
          'session-created',
        );
      });
    });
    expect(mockSessionActions.attachSession).not.toHaveBeenCalled();
    expect(mockSessionActions.clearSession).not.toHaveBeenCalled();
  });

  it('clears a shared rejected preparation so a later submit can retry', async () => {
    mockConnection.sessionId = undefined;
    const firstCreation = deferred<{ sessionId: string }>();
    mockSessionActions.createSession
      .mockImplementationOnce(() => firstCreation.promise)
      .mockImplementationOnce(async () => {
        mockConnection.sessionId = 'session-retry';
        return { sessionId: 'session-retry' };
      });
    renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('first');
      testState.latestChatEditorProps?.onSubmit('second');
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.createSession).toHaveBeenCalledOnce();
    });
    firstCreation.reject(new Error('create failed'));
    await flush();
    await flush();

    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(mockFollowup.clear).not.toHaveBeenCalled();
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('third');
      await vi.waitFor(() => {
        expect(mockSessionActions.createSession).toHaveBeenCalledTimes(2);
      });
      await vi.waitFor(() => {
        expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
      });
    });
    expect(mockFollowup.clear).toHaveBeenCalledOnce();
  });

  it('cancels direct submissions when onSubmitBefore rejects and preserves retry state', async () => {
    const onSubmitBefore = vi.fn((params: { prompt: string }) =>
      params.prompt === 'blocked'
        ? Promise.reject(new Error('blocked'))
        : Promise.resolve(),
    );
    const { container, rerender } = renderApp({ onSubmitBefore });
    await flush();

    testState.prompt = 'first';
    await clickSubmit(container);
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      'first',
      expect.objectContaining({ retry: undefined }),
    );

    act(() => {
      testState.blocks = [
        { kind: 'error', source: 'turn_error', id: 'turn-error-1' },
      ];
      rerender({ onSubmitBefore });
    });
    expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();

    mockSessionActions.sendPrompt.mockClear();
    editorClear.mockClear();
    editorCommit.mockClear();
    testState.prompt = 'blocked';
    await clickSubmit(container);
    await flush();

    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(mockFollowup.clear).toHaveBeenCalledTimes(1);
    expect(editorClear).toHaveBeenCalledTimes(0);
    expect(editorCommit).toHaveBeenCalledTimes(0);
    expect(testState.latestChatEditorProps?.isPreparing).toBe(false);
    expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
      await Promise.resolve();
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      'first',
      expect.objectContaining({ retry: true }),
    );
  });

  it('hides a turn-error retry while a newer prompt awaits admission', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const rejectedAdmission = deferred<void>();
    const approvedAdmission = deferred<void>();
    let admissionCount = 0;
    const onSubmitBefore = vi.fn(() => {
      admissionCount += 1;
      if (admissionCount === 1) return Promise.resolve();
      if (admissionCount === 2) return rejectedAdmission.promise;
      return approvedAdmission.promise;
    });
    const { container, rerender } = renderApp({ onSubmitBefore });
    await flush();

    testState.prompt = 'first';
    await clickSubmit(container);
    act(() => {
      testState.blocks = [
        {
          kind: 'error',
          source: 'turn_error',
          id: 'turn-error-1',
        },
      ];
      rerender({ onSubmitBefore });
    });
    expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();

    testState.prompt = 'newer';
    await clickSubmit(container);
    expect(testState.latestChatEditorProps?.isPreparing).toBe(true);
    expect(container.querySelector('[data-testid="retry"]')).toBeNull();

    await act(async () => {
      rejectedAdmission.reject(new Error('rejected'));
      await Promise.resolve();
    });
    await flush();
    expect(testState.latestChatEditorProps?.isPreparing).toBe(false);
    expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();

    await clickSubmit(container);
    expect(container.querySelector('[data-testid="retry"]')).toBeNull();
    await act(async () => {
      approvedAdmission.resolve();
      await approvedAdmission.promise;
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
    });
    expect(testState.latestChatEditorProps?.isPreparing).toBe(false);
    expect(container.querySelector('[data-testid="retry"]')).toBeNull();
  });

  it('restores a turn-error retry after switching away during admission', async () => {
    let approveRetry: (() => void) | undefined;
    let admissionCount = 0;
    const onSubmitBefore = vi.fn(() => {
      admissionCount += 1;
      if (admissionCount === 1) return Promise.resolve();
      return new Promise<void>((resolve) => {
        approveRetry = resolve;
      });
    });
    const { container, rerender } = renderApp({ onSubmitBefore });
    await flush();

    testState.prompt = 'first';
    await clickSubmit(container);
    act(() => {
      testState.blocks = [
        {
          kind: 'error',
          source: 'turn_error',
          id: 'turn-error-1',
          promptId: 'prompt-first',
        },
      ];
      rerender({ onSubmitBefore });
    });
    expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();

    mockSessionActions.sendPrompt.mockClear();
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
    });
    expect(onSubmitBefore).toHaveBeenCalledTimes(2);
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();

    act(() => {
      mockConnection.loadingTranscript = true;
      rerender({ onSubmitBefore });
    });
    const allowBPrompt = vi.fn().mockResolvedValue(undefined);
    act(() => {
      mockConnection.sessionId = 'session-2';
      mockConnection.workspaceCwd = '/tmp/project-2';
      testState.blocks = [];
      testState.ownerVersion += 1;
      mockConnection.loadingTranscript = false;
      rerender({
        onSubmitBefore: allowBPrompt,
      });
    });
    testState.prompt = 'second';
    await clickSubmit(container);
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();
    expect(mockSessionActions.sendPrompt).toHaveBeenLastCalledWith(
      'second',
      expect.objectContaining({ retry: undefined }),
    );
    await act(async () => {
      approveRetry?.();
      await Promise.resolve();
    });

    expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();
    expect(container.querySelector('[data-testid="retry"]')).toBeNull();

    act(() => {
      testState.blocks = [
        { kind: 'error', source: 'turn_error', id: 'turn-error-2' },
      ];
      rerender({ onSubmitBefore: allowBPrompt });
    });
    expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
      await Promise.resolve();
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
    expect(mockSessionActions.sendPrompt).toHaveBeenLastCalledWith(
      'second',
      expect.objectContaining({
        optimisticUserMessage: false,
        retry: true,
      }),
    );

    act(() => {
      mockConnection.sessionId = 'session-1';
      mockConnection.workspaceCwd = '/tmp/project';
      testState.blocks = [
        {
          kind: 'error',
          source: 'turn_error',
          id: 'turn-error-1',
          promptId: 'prompt-first',
        },
      ];
      testState.ownerVersion += 1;
      rerender({ onSubmitBefore });
    });
    await flush();

    expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();
    const allowRetry = vi.fn().mockResolvedValue(undefined);
    rerender({ onSubmitBefore: allowRetry });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
      await Promise.resolve();
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(3);
    expect(mockSessionActions.sendPrompt).toHaveBeenLastCalledWith(
      'first',
      expect.objectContaining({
        optimisticUserMessage: false,
        retry: true,
      }),
    );
  });

  it('carries file attachments through a cancelled turn-error retry restoration', async () => {
    let approveRetry: (() => void) | undefined;
    let admissionCount = 0;
    const onSubmitBefore = vi.fn(() => {
      admissionCount += 1;
      if (admissionCount === 1) return Promise.resolve();
      return new Promise<void>((resolve) => {
        approveRetry = resolve;
      });
    });
    const files = [
      { name: 'app.log', media_type: 'text/plain', text: 'SECRET=1' },
    ];
    const { container, rerender } = renderApp({ onSubmitBefore });
    await flush();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit(
        'first',
        undefined,
        files,
        undefined,
      );
      await Promise.resolve();
    });
    act(() => {
      testState.blocks = [
        {
          kind: 'error',
          source: 'turn_error',
          id: 'turn-error-1',
          promptId: 'prompt-first',
        },
      ];
      rerender({ onSubmitBefore });
    });
    expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();

    mockSessionActions.sendPrompt.mockClear();
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
    });
    act(() => {
      mockConnection.loadingTranscript = true;
      rerender({ onSubmitBefore });
    });

    const allowBPrompt = vi.fn().mockResolvedValue(undefined);
    act(() => {
      mockConnection.sessionId = 'session-2';
      mockConnection.workspaceCwd = '/tmp/project-2';
      testState.blocks = [];
      testState.ownerVersion += 1;
      mockConnection.loadingTranscript = false;
      rerender({ onSubmitBefore: allowBPrompt });
    });
    const otherFiles = [
      { name: 'b.log', media_type: 'text/plain', text: 'OTHER=1' },
    ];
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit(
        'second',
        undefined,
        otherFiles,
        undefined,
      );
      await Promise.resolve();
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenLastCalledWith(
      'second',
      expect.objectContaining({ files: otherFiles }),
    );
    await act(async () => {
      approveRetry?.();
      await Promise.resolve();
    });
    // The gate resolved after the session switched away — the cancelled
    // retry must NOT resubmit; only 'second' has been sent so far.
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);

    act(() => {
      mockConnection.sessionId = 'session-1';
      mockConnection.workspaceCwd = '/tmp/project';
      testState.blocks = [
        {
          kind: 'error',
          source: 'turn_error',
          id: 'turn-error-1',
          promptId: 'prompt-first',
        },
      ];
      testState.ownerVersion += 1;
      rerender({ onSubmitBefore });
    });
    await flush();

    expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();
    mockSessionActions.sendPrompt.mockClear();
    const allowRetry = vi.fn().mockResolvedValue(undefined);
    rerender({ onSubmitBefore: allowRetry });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
      await Promise.resolve();
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenLastCalledWith(
      'first',
      expect.objectContaining({
        files: [
          expect.objectContaining({
            name: 'app.log',
            media_type: 'text/plain',
            text: 'SECRET=1',
          }),
        ],
        optimisticUserMessage: false,
        retry: true,
      }),
    );
  });

  it('defers retry restoration until navigation commits', async () => {
    const retryApproval = deferred<void>();
    let admissionCount = 0;
    const onSubmitBefore = vi.fn(() => {
      admissionCount += 1;
      return admissionCount === 1 ? Promise.resolve() : retryApproval.promise;
    });
    const { container, rerender } = renderApp({ onSubmitBefore });
    await flush();

    testState.prompt = 'first';
    await clickSubmit(container);
    act(() => {
      testState.blocks = [
        {
          kind: 'error',
          source: 'turn_error',
          id: 'turn-error-1',
          promptId: 'prompt-first',
        },
      ];
      rerender({ onSubmitBefore });
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
      mockConnection.loadingTranscript = true;
      rerender({ onSubmitBefore });
    });
    await act(async () => {
      retryApproval.resolve();
      await retryApproval.promise;
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="retry"]')).toBeNull();
    act(() => {
      mockConnection.sessionId = 'session-1';
      mockConnection.workspaceCwd = '/tmp/project-2';
      testState.blocks = [
        { kind: 'error', source: 'turn_error', id: 'turn-error-2' },
      ];
      testState.ownerVersion += 1;
      mockConnection.loadingTranscript = false;
      rerender({ onSubmitBefore });
    });
    act(() => {
      mockConnection.sessionId = 'session-1';
      mockConnection.workspaceCwd = '/tmp/project';
      testState.blocks = [
        {
          kind: 'error',
          source: 'turn_error',
          id: 'turn-error-1',
          promptId: 'prompt-first',
        },
      ];
      testState.ownerVersion += 1;
      rerender({ onSubmitBefore });
    });
    await flush();

    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();
  });

  it('waits for the source transcript before restoring a cancelled retry', async () => {
    let approveRetry: (() => void) | undefined;
    let admissionCount = 0;
    const onSubmitBefore = vi.fn(() => {
      admissionCount += 1;
      if (admissionCount === 1) return Promise.resolve();
      return new Promise<void>((resolve) => {
        approveRetry = resolve;
      });
    });
    const { container, rerender } = renderApp({ onSubmitBefore });
    await flush();

    testState.prompt = 'first';
    await clickSubmit(container);
    act(() => {
      testState.blocks = [
        {
          kind: 'error',
          source: 'turn_error',
          id: 'turn-error-1',
          promptId: 'prompt-first',
        },
      ];
      rerender({ onSubmitBefore });
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
      mockConnection.loadingTranscript = true;
      rerender({ onSubmitBefore });
    });
    act(() => {
      mockConnection.sessionId = 'session-2';
      mockConnection.workspaceCwd = '/tmp/project-2';
      testState.blocks = [];
      testState.ownerVersion += 1;
      mockConnection.loadingTranscript = false;
      rerender({ onSubmitBefore });
    });
    act(() => {
      mockConnection.sessionId = 'session-1';
      mockConnection.workspaceCwd = '/tmp/project';
      mockConnection.loadingTranscript = true;
      testState.ownerVersion += 1;
      rerender({ onSubmitBefore });
    });
    await act(async () => {
      approveRetry?.();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="retry"]')).toBeNull();

    act(() => {
      mockConnection.loadingTranscript = false;
      testState.blocks = [
        {
          kind: 'error',
          source: 'turn_error',
          id: 'turn-error-1',
          promptId: 'prompt-first',
        },
      ];
      rerender({ onSubmitBefore });
    });
    await flush();

    expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();
  });

  it('does not restore a stale turn-error retry after the source advances', async () => {
    let approveRetry: (() => void) | undefined;
    let admissionCount = 0;
    const onSubmitBefore = vi.fn(() => {
      admissionCount += 1;
      if (admissionCount === 1) return Promise.resolve();
      return new Promise<void>((resolve) => {
        approveRetry = resolve;
      });
    });
    const { container, rerender } = renderApp({ onSubmitBefore });
    await flush();

    testState.prompt = 'first';
    await clickSubmit(container);
    act(() => {
      testState.blocks = [
        {
          kind: 'error',
          source: 'turn_error',
          id: 'turn-error-1',
          eventId: 100,
          promptId: 'prompt-old',
        },
      ];
      rerender({ onSubmitBefore });
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
    });

    act(() => {
      mockConnection.loadingTranscript = true;
      rerender({ onSubmitBefore });
    });
    act(() => {
      mockConnection.sessionId = 'session-2';
      mockConnection.workspaceCwd = '/tmp/project-2';
      testState.blocks = [];
      testState.ownerVersion += 1;
      mockConnection.loadingTranscript = false;
      rerender({ onSubmitBefore });
    });

    const allowNewerPrompt = vi.fn().mockResolvedValue(undefined);
    act(() => {
      mockConnection.sessionId = 'session-1';
      mockConnection.workspaceCwd = '/tmp/project';
      testState.blocks = [];
      testState.ownerVersion += 1;
      rerender({ onSubmitBefore: allowNewerPrompt });
    });
    testState.prompt = 'newer';
    await clickSubmit(container);
    act(() => {
      testState.blocks = [
        { kind: 'user', id: 'newer-user' },
        {
          kind: 'error',
          source: 'turn_error',
          id: 'turn-error-1',
          eventId: 200,
          promptId: 'prompt-new',
        },
      ];
      rerender({ onSubmitBefore: allowNewerPrompt });
    });
    expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();

    await act(async () => {
      approveRetry?.();
      await Promise.resolve();
    });
    await flush();

    expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
      await Promise.resolve();
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(3);
    expect(mockSessionActions.sendPrompt).toHaveBeenLastCalledWith(
      'newer',
      expect.objectContaining({ retry: true }),
    );
  });

  it('preserves the newer cancelled retry when admissions settle out of order', async () => {
    const oldRetryApproval = deferred<void>();
    const newerRetryApproval = deferred<void>();
    let admissionCount = 0;
    const onSubmitBefore = vi.fn(() => {
      admissionCount += 1;
      if (admissionCount === 2) return oldRetryApproval.promise;
      if (admissionCount === 4) return newerRetryApproval.promise;
      return Promise.resolve();
    });
    const oldError = {
      kind: 'error',
      source: 'turn_error',
      id: 'turn-error-old',
      promptId: 'prompt-old',
    } as const;
    const newerError = {
      kind: 'error',
      source: 'turn_error',
      id: 'turn-error-newer',
      promptId: 'prompt-newer',
    } as const;
    const { container, rerender } = renderApp({ onSubmitBefore });
    await flush();

    testState.prompt = 'first';
    await clickSubmit(container);
    act(() => {
      testState.blocks = [oldError];
      rerender({ onSubmitBefore });
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
    });
    expect(onSubmitBefore).toHaveBeenCalledTimes(2);

    act(() => {
      mockConnection.loadingTranscript = true;
      rerender({ onSubmitBefore });
    });
    act(() => {
      mockConnection.sessionId = 'session-2';
      mockConnection.workspaceCwd = '/tmp/project-2';
      testState.blocks = [];
      testState.ownerVersion += 1;
      mockConnection.loadingTranscript = false;
      rerender({ onSubmitBefore });
    });
    act(() => {
      mockConnection.sessionId = 'session-1';
      mockConnection.workspaceCwd = '/tmp/project';
      testState.blocks = [];
      testState.ownerVersion += 1;
      rerender({ onSubmitBefore });
    });

    testState.prompt = 'newer';
    await clickSubmit(container);
    act(() => {
      testState.blocks = [newerError];
      rerender({ onSubmitBefore });
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
    });
    expect(onSubmitBefore).toHaveBeenCalledTimes(4);

    act(() => {
      mockConnection.loadingTranscript = true;
      rerender({ onSubmitBefore });
    });
    act(() => {
      mockConnection.sessionId = 'session-2';
      mockConnection.workspaceCwd = '/tmp/project-2';
      testState.blocks = [];
      testState.ownerVersion += 1;
      mockConnection.loadingTranscript = false;
      rerender({ onSubmitBefore });
    });
    await act(async () => {
      newerRetryApproval.resolve();
      await newerRetryApproval.promise;
    });
    await act(async () => {
      oldRetryApproval.resolve();
      await oldRetryApproval.promise;
    });

    act(() => {
      mockConnection.sessionId = 'session-1';
      mockConnection.workspaceCwd = '/tmp/project';
      testState.blocks = [newerError];
      testState.ownerVersion += 1;
      rerender({ onSubmitBefore });
    });
    await flush();

    expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
      await Promise.resolve();
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(3);
    expect(mockSessionActions.sendPrompt).toHaveBeenLastCalledWith(
      'newer',
      expect.objectContaining({ retry: true }),
    );
  });

  it('allows manual retry after a model stream interrupted turn error with an active Goal', async () => {
    const retrySend = deferred<void>();
    mockConnection.goalState = activeGoalSnapshot('keep working');
    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = 'recover this stream';
    await clickSubmit(container);
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      'recover this stream',
      expect.objectContaining({ retry: undefined }),
    );

    mockSessionActions.sendPrompt.mockClear();
    act(() => {
      testState.blocks = [
        {
          kind: 'error',
          source: 'turn_error',
          id: 'turn-error-stream-interrupted',
          errorKind: 'model_stream_interrupted',
          text: 'terminated',
        },
      ];
      rerender();
    });

    expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();

    const staleRetry = testState.latestMessageListProps?.onRetryClick;
    act(() => {
      testState.sessionHasActivePrompt = true;
      rerender();
    });
    expect(container.querySelector('[data-testid="retry"]')).toBeNull();
    act(() => staleRetry?.());
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    act(() => {
      testState.sessionHasActivePrompt = false;
      rerender();
    });

    mockSessionActions.sendPrompt.mockImplementationOnce(
      () => retrySend.promise,
    );
    const retryStartedAt = Date.now();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
      await Promise.resolve();
    });

    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      'recover this stream',
      expect.objectContaining({
        optimisticUserMessage: false,
        retry: true,
      }),
    );

    testState.streamingState = 'responding';
    rerender();
    expect(testState.latestMessageListProps?.isResponding).toBe(false);
    expect(testState.latestMessageListProps?.transcriptReloadPaused).toBe(true);
    expect(
      testState.latestMessageListProps?.activeTurnStartedAt,
    ).toBeUndefined();

    const retryOptions = mockSessionActions.sendPrompt.mock.calls.at(
      -1,
    )?.[1] as { onAdmitted?: () => void } | undefined;
    act(() => retryOptions?.onAdmitted?.());

    expect(testState.latestMessageListProps?.isResponding).toBe(true);
    expect(
      testState.latestMessageListProps?.activeTurnStartedAt,
    ).toBeGreaterThanOrEqual(retryStartedAt);

    await act(async () => {
      retrySend.resolve();
      testState.streamingState = 'idle';
      rerender();
      await Promise.resolve();
    });
  });

  it('asks for a new instruction instead of retrying a loop-detected turn', async () => {
    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = 'repeat this';
    await clickSubmit(container);

    act(() => {
      testState.blocks = [
        {
          kind: 'error',
          source: 'turn_error',
          id: 'turn-error-loop',
          errorKind: 'loop_detected',
          text: 'internal fallback',
        },
      ];
      rerender();
    });

    expect(container.querySelector('[data-testid="retry"]')).toBeNull();
    expect(testState.latestChatEditorProps?.disabled).toBe(false);
  });

  it('still reports a loop-detected turn error through turn_complete', async () => {
    const onSessionChange = vi.fn();
    const { container, rerender } = renderApp({ onSessionChange });
    await flush();

    testState.prompt = 'repeat this';
    await clickSubmit(container);
    onSessionChange.mockClear();

    act(() => {
      testState.streamingState = 'responding';
      rerender({ onSessionChange });
    });
    act(() => {
      testState.blocks = [
        {
          kind: 'error',
          source: 'turn_error',
          id: 'turn-error-loop',
          errorKind: 'loop_detected',
          text: 'internal fallback',
        },
      ];
      testState.streamingState = 'idle';
      rerender({ onSessionChange });
    });

    expect(onSessionChange).toHaveBeenCalledWith({
      type: 'turn_complete',
      sessionId: 'session-1',
      error: expect.objectContaining({
        message: 'Turn error (block turn-error-loop)',
      }),
    });
    expect(container.querySelector('[data-testid="retry"]')).toBeNull();
  });

  it('reports the turn error through turn_complete across a trailing background notification', async () => {
    // turn_complete and the retry decision read the same backward walk, so
    // a background-notification user block after the turn error must not
    // hide the error from the host while the UI still offers retry.
    const onSessionChange = vi.fn();
    const { container, rerender } = renderApp({ onSessionChange });
    await flush();

    testState.prompt = 'interrupt this stream';
    await clickSubmit(container);
    onSessionChange.mockClear();

    act(() => {
      testState.streamingState = 'responding';
      rerender({ onSessionChange });
    });
    act(() => {
      testState.blocks = [
        {
          kind: 'error',
          source: 'turn_error',
          id: 'turn-error-with-notification',
          errorKind: 'model_stream_interrupted',
          text: 'terminated',
        },
        {
          id: 'background-1',
          kind: 'user',
          text: 'Background task completed',
          meta: { source: 'background_notification' },
        },
      ];
      testState.streamingState = 'idle';
      rerender({ onSessionChange });
    });

    expect(onSessionChange).toHaveBeenCalledWith({
      type: 'turn_complete',
      sessionId: 'session-1',
      error: expect.objectContaining({
        message: 'Turn error (block turn-error-with-notification)',
      }),
    });
    expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();
  });

  it('does not rearm a retry when the retried turn is loop-stopped', async () => {
    // When the retried turn itself is stopped by loop protection, the
    // catch path must not arm retry state on the loop error: Ctrl+Y
    // calls handleRetry() directly even while the retry button is
    // hidden, and resubmitting the stopped prompt tends to re-loop.
    const retrySend = deferred<void>();
    mockSessionActions.sendPrompt
      .mockResolvedValueOnce(undefined)
      .mockReturnValueOnce(retrySend.promise);
    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = 'repeat this';
    await clickSubmit(container);
    act(() => {
      testState.blocks = [
        {
          kind: 'error',
          source: 'turn_error',
          id: 'turn-error-1',
          promptId: 'prompt-1',
        },
      ];
      rerender();
    });
    expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
    });
    const retryOptions = mockSessionActions.sendPrompt.mock.calls[1]?.[1];

    // The loop turn_error lands before the rejection settles, so the
    // catch walk already sees it when the re-arm runs.
    act(() => {
      testState.blocks = [
        {
          kind: 'error',
          source: 'turn_error',
          id: 'turn-error-1',
          promptId: 'prompt-1',
        },
        {
          kind: 'error',
          source: 'turn_error',
          id: 'turn-error-loop',
          promptId: 'prompt-2',
          errorKind: 'loop_detected',
          text: 'internal fallback',
        },
      ];
      rerender();
    });
    act(() => {
      retryOptions?.onAdmissionStarted?.();
      retryOptions?.onAdmitted?.();
    });

    await act(async () => {
      retrySend.reject(
        Object.assign(new Error('loop protection stopped the turn'), {
          _daemonTurnError: true,
          body: 'LOOP_DETECTED',
        }),
      );
      await Promise.resolve();
    });
    await flush();

    expect(container.querySelector('[data-testid="retry"]')).toBeNull();
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'y', ctrlKey: true }),
      );
      await Promise.resolve();
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
  });

  it('does not reoffer a loop-stopped retry to a later unrelated turn error', async () => {
    // The rejection settles before the loop turn_error block commits
    // (microtask vs transcript flush), so the catch walk still sees the
    // original error. The stashed prompt must not survive the loop stop
    // and be consumed by a later unrelated retryable turn error, which
    // would resubmit the loop-stopped prompt misattributed to a turn
    // the user never submitted.
    const retrySend = deferred<void>();
    mockSessionActions.sendPrompt
      .mockResolvedValueOnce(undefined)
      .mockReturnValueOnce(retrySend.promise)
      .mockResolvedValueOnce(undefined);
    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = 'repeat this';
    await clickSubmit(container);
    act(() => {
      testState.blocks = [
        {
          kind: 'error',
          source: 'turn_error',
          id: 'turn-error-1',
          promptId: 'prompt-1',
        },
      ];
      rerender();
    });
    expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
    });
    const retryOptions = mockSessionActions.sendPrompt.mock.calls[1]?.[1];
    act(() => {
      retryOptions?.onAdmissionStarted?.();
      retryOptions?.onAdmitted?.();
    });

    await act(async () => {
      retrySend.reject(
        Object.assign(new Error('loop protection stopped the turn'), {
          _daemonTurnError: true,
          body: 'LOOP_DETECTED',
        }),
      );
      await Promise.resolve();
    });
    await flush();

    act(() => {
      testState.blocks = [
        {
          kind: 'error',
          source: 'turn_error',
          id: 'turn-error-1',
          promptId: 'prompt-1',
        },
        {
          kind: 'error',
          source: 'turn_error',
          id: 'turn-error-loop',
          promptId: 'prompt-2',
          errorKind: 'loop_detected',
          text: 'internal fallback',
        },
      ];
      rerender();
    });
    await flush();
    expect(container.querySelector('[data-testid="retry"]')).toBeNull();

    act(() => {
      testState.blocks = [
        {
          kind: 'error',
          source: 'turn_error',
          id: 'turn-error-1',
          promptId: 'prompt-1',
        },
        {
          kind: 'error',
          source: 'turn_error',
          id: 'turn-error-loop',
          promptId: 'prompt-2',
          errorKind: 'loop_detected',
          text: 'internal fallback',
        },
        {
          kind: 'error',
          source: 'turn_error',
          id: 'turn-error-3',
          promptId: 'prompt-3',
        },
      ];
      rerender();
    });
    await flush();

    expect(container.querySelector('[data-testid="retry"]')).toBeNull();
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'y', ctrlKey: true }),
      );
      await Promise.resolve();
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
  });

  it('does not report the previous turn error again when a retry settles without content', async () => {
    // The retry turn settles while the transcript still ends with the
    // original turn error (settle precedes the transcript flush); the
    // turn_complete for that turn must not re-report the error the user
    // already retried.
    const onSessionChange = vi.fn();
    const retrySend = deferred<void>();
    mockSessionActions.sendPrompt
      .mockResolvedValueOnce(undefined)
      .mockReturnValueOnce(retrySend.promise);
    const { container, rerender } = renderApp({ onSessionChange });
    await flush();

    testState.prompt = 'recover this stream';
    await clickSubmit(container);
    onSessionChange.mockClear();

    act(() => {
      testState.streamingState = 'responding';
      rerender({ onSessionChange });
    });
    act(() => {
      testState.blocks = [
        {
          kind: 'error',
          source: 'turn_error',
          id: 'turn-error-1',
          promptId: 'prompt-1',
        },
      ];
      testState.streamingState = 'idle';
      rerender({ onSessionChange });
    });
    expect(onSessionChange).toHaveBeenCalledWith({
      type: 'turn_complete',
      sessionId: 'session-1',
      error: expect.objectContaining({
        message: 'Turn error (block turn-error-1)',
      }),
    });
    expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
    });
    await act(async () => {
      retrySend.resolve();
      await Promise.resolve();
    });
    await flush();

    act(() => {
      testState.streamingState = 'responding';
      rerender({ onSessionChange });
    });
    onSessionChange.mockClear();
    act(() => {
      testState.streamingState = 'idle';
      rerender({ onSessionChange });
    });

    expect(onSessionChange).toHaveBeenCalledWith({
      type: 'turn_complete',
      sessionId: 'session-1',
      error: undefined,
    });
  });

  it.each([
    ['a fresh prompt id', 'prompt-2'],
    ['a reused prompt id', 'prompt-1'],
  ])(
    'reoffers a turn-error retry when the retried turn fails with %s',
    async (_label, nextPromptId) => {
      const retrySend = deferred<void>();
      mockSessionActions.sendPrompt
        .mockResolvedValueOnce(undefined)
        .mockReturnValueOnce(retrySend.promise)
        .mockResolvedValueOnce(undefined);
      const { container, rerender } = renderApp();
      await flush();

      testState.prompt = 'recover this stream';
      await clickSubmit(container);
      act(() => {
        testState.blocks = [
          {
            kind: 'error',
            source: 'turn_error',
            id: 'turn-error-1',
            promptId: 'prompt-1',
          },
        ];
        rerender();
      });
      act(() => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="retry"]')
          ?.click();
      });
      await vi.waitFor(() => {
        expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
      });
      const retryOptions = mockSessionActions.sendPrompt.mock.calls[1]?.[1];

      act(() => {
        retryOptions?.onAdmissionStarted?.();
        retryOptions?.onAdmitted?.();
      });
      await act(async () => {
        retrySend.reject(
          Object.assign(new Error('retried turn failed'), {
            _daemonTurnError: true,
          }),
        );
        await Promise.resolve();
      });
      expect(container.querySelector('[data-testid="retry"]')).toBeNull();
      act(() => {
        testState.blocks = [
          {
            kind: 'error',
            source: 'turn_error',
            id: 'turn-error-1',
            promptId: 'prompt-1',
          },
          {
            kind: 'error',
            source: 'turn_error',
            id: 'turn-error-2',
            promptId: nextPromptId,
          },
        ];
        rerender();
      });
      await flush();

      expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();
      act(() => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="retry"]')
          ?.click();
      });
      await flush();
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(3);
      expect(mockSessionActions.sendPrompt).toHaveBeenLastCalledWith(
        'recover this stream',
        expect.objectContaining({ retry: true }),
      );
    },
  );

  it('restores a turn-error retry when resend fails before admission starts', async () => {
    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = 'recover this stream';
    await clickSubmit(container);
    act(() => {
      testState.blocks = [
        { kind: 'error', source: 'turn_error', id: 'turn-error-network' },
      ];
      rerender();
    });
    mockSessionActions.sendPrompt.mockRejectedValueOnce(
      new TypeError('network unavailable'),
    );
    vi.spyOn(console, 'error').mockImplementation(() => {});
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
    });
    await flush();

    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();
  });

  it('keeps a turn-error retry visible through background notifications', async () => {
    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = 'recover this stream';
    await clickSubmit(container);
    act(() => {
      testState.blocks = [
        { kind: 'error', source: 'turn_error', id: 'turn-error-background' },
        {
          id: 'background-1',
          kind: 'user',
          text: 'Background task completed',
          meta: { source: 'background_notification' },
        },
      ];
      rerender();
    });

    expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();
  });

  it('preserves the turn-error retry while session writes are blocked', async () => {
    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = 'recover this stream';
    await clickSubmit(container);
    mockSessionActions.sendPrompt.mockClear();
    act(() => {
      testState.blocks = [
        {
          kind: 'error',
          source: 'turn_error',
          id: 'turn-error-switching',
          errorKind: 'model_stream_interrupted',
          text: 'terminated',
        },
      ];
      mockConnection.loadingTranscript = true;
      rerender({});
    });

    const retry = container.querySelector<HTMLButtonElement>(
      '[data-testid="retry"]',
    );
    expect(retry).not.toBeNull();
    act(() => retry?.click());

    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();

    act(() => {
      mockConnection.loadingTranscript = false;
      rerender({});
    });
    await flush();
    const unblockedRetry = container.querySelector<HTMLButtonElement>(
      '[data-testid="retry"]',
    );
    expect(unblockedRetry).not.toBeNull();
    act(() => unblockedRetry?.click());
    await flush();
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();
  });

  it('settles a rejected turn-error retry after workspace enrichment', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const retrySend = deferred<void>();
    mockConnection.sessionId = 'session-late';
    mockConnection.workspaceCwd = undefined;
    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = 'recover this stream';
    await clickSubmit(container);
    mockSessionActions.sendPrompt.mockClear();
    act(() => {
      testState.blocks = [
        {
          kind: 'error',
          source: 'turn_error',
          id: 'turn-error-workspace-enrichment',
          errorKind: 'model_stream_interrupted',
          text: 'terminated',
        },
      ];
      rerender();
    });
    mockSessionActions.sendPrompt.mockReturnValueOnce(retrySend.promise);

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();
    });
    act(() => {
      mockConnection.workspaceCwd = '/tmp/project';
      rerender();
    });
    await act(async () => {
      retrySend.reject(new DaemonHttpError(413, {}, 'Retry rejected'));
      await Promise.resolve();
    });
    await flush();

    expect(error).toHaveBeenCalled();
    act(() => {
      testState.streamingState = 'responding';
      rerender();
    });
    expect(
      container.querySelector('[data-testid="streaming-status"]'),
    ).not.toBeNull();
    expect(testState.latestMessageListProps?.isResponding).toBe(true);
  });

  it('does not settle a turn-error retry into a different workspace', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const retrySend = deferred<void>();
    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = 'recover this stream';
    await clickSubmit(container);
    mockSessionActions.sendPrompt.mockClear();
    act(() => {
      testState.blocks = [
        {
          kind: 'error',
          source: 'turn_error',
          id: 'turn-error-cross-workspace',
          errorKind: 'model_stream_interrupted',
          text: 'terminated',
        },
      ];
      rerender();
    });
    mockSessionActions.sendPrompt.mockReturnValueOnce(retrySend.promise);

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
      await Promise.resolve();
    });
    const retryOptions = mockSessionActions.sendPrompt.mock.calls[0]?.[1];
    act(() => {
      retryOptions?.onAdmissionStarted?.();
      mockConnection.workspaceCwd = '/other-workspace';
      testState.ownerVersion += 1;
      rerender();
    });
    await act(async () => {
      retrySend.reject(new Error('response lost'));
      await Promise.resolve();
    });

    expect(container.querySelector('[data-testid="retry"]')).toBeNull();
    expect(warn).not.toHaveBeenCalledWith(
      '[WebShell] post-turn retry admission outcome is unknown',
      expect.anything(),
    );
    warn.mockRestore();
  });

  it('keeps an image retry armed with the same idempotencyKey when its admission response is lost', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const onToast = vi.fn();
    const retrySend = deferred<void>();
    const images = [{ data: 'aGVsbG8=', media_type: 'image/png' }];
    const inputAnnotations: DaemonInputAnnotation[] = [
      {
        type: 'reference',
        start: 0,
        end: 5,
        text: 'hello',
        reference: { id: 'file:hello', kind: 'file', value: 'hello' },
      },
    ];
    const { container, rerender } = renderApp({ onToast });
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
    await flush();
    const initialKey =
      mockSessionActions.sendPrompt.mock.calls[0]?.[1]?.idempotencyKey;
    expect(typeof initialKey).toBe('string');
    mockSessionActions.sendPrompt.mockClear();
    act(() => {
      testState.blocks = [
        {
          kind: 'error',
          source: 'turn_error',
          id: 'turn-error-retry',
          errorKind: 'model_stream_interrupted',
          text: 'terminated',
        },
      ];
      rerender();
    });
    expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();
    mockSessionActions.sendPrompt.mockReturnValueOnce(retrySend.promise);

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();
    });
    const retryOptions = mockSessionActions.sendPrompt.mock.calls[0]?.[1];
    expect(retryOptions).toMatchObject({
      images,
      inputAnnotations,
      optimisticUserMessage: false,
      retry: true,
    });
    expect(typeof retryOptions?.idempotencyKey).toBe('string');
    expect(retryOptions?.idempotencyKey).not.toBe(initialKey);
    act(() => retryOptions?.onAdmissionStarted?.());
    await act(async () => {
      retrySend.reject(new Error('response lost'));
      await Promise.resolve();
    });
    await flush();

    expect(
      container.querySelector('[data-testid="prompt-admission-unknown"]'),
    ).toBeNull();
    expect(testState.latestChatEditorProps?.disabled).toBe(false);
    expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();
    expect(onToast).toHaveBeenCalledWith(
      'warning',
      expect.stringContaining('Message may not have sent'),
    );
    expect(
      sessionCatalogController.promptAdmissionUncertain,
    ).toHaveBeenCalledWith('/tmp/project');
    expect(sessionCatalogController.promptAdmitted).not.toHaveBeenCalled();

    const secondRetry = deferred<void>();
    mockSessionActions.sendPrompt.mockReturnValueOnce(secondRetry.promise);
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
    });
    expect(
      mockSessionActions.sendPrompt.mock.calls[1]?.[1]?.idempotencyKey,
    ).toBe(retryOptions?.idempotencyKey);
    warn.mockRestore();
  });

  it('gates queued submissions and only enqueues after approval', async () => {
    let approve: (() => void) | undefined;
    const onSubmitBefore = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          approve = resolve;
        }),
    );
    const onSessionChange = vi.fn();
    const { container, rerender } = renderApp({
      onSubmitBefore,
      onSessionChange,
    });
    await flush();

    act(() => {
      testState.streamingState = 'responding';
      rerender({ onSubmitBefore, onSessionChange });
    });
    testState.prompt = 'queued';
    await clickSubmit(container);
    expect(rawEnqueuePrompt).not.toHaveBeenCalled();
    expect(editorClear).not.toHaveBeenCalled();
    expect(editorCommit).not.toHaveBeenCalled();

    await act(async () => {
      approve?.();
      await Promise.resolve();
    });

    expect(rawEnqueuePrompt).toHaveBeenCalledWith(
      'queued',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      'queued',
    );
    expect(onSessionChange).toHaveBeenCalledWith({
      type: 'submit',
      sessionId: 'session-1',
      prompt: 'queued',
      queued: true,
    });
    expect(editorCommit).toHaveBeenCalledTimes(1);
    expect(editorClear).not.toHaveBeenCalled();
  });

  it('freezes a normalized prepared submission before it enters the queue', async () => {
    const inputAnnotations: DaemonInputAnnotation[] = [
      {
        type: 'reference',
        start: 0,
        end: 6,
        text: 'queued',
        reference: { id: 'queued', kind: 'file' },
      },
    ];
    const prepareSubmit = vi.fn().mockResolvedValue({
      prompt: 'queued target',
      inputAnnotations,
    });
    const onSessionChange = vi.fn();
    const { container, rerender } = renderApp({
      prepareSubmit,
      onSessionChange,
    });
    await flush();

    act(() => {
      testState.streamingState = 'responding';
      rerender({ prepareSubmit, onSessionChange });
    });
    testState.prompt = 'queued';
    await clickSubmit(container);
    await flush();

    expect(prepareSubmit).toHaveBeenCalledOnce();
    expect(prepareSubmit).toHaveBeenCalledWith({
      sessionId: 'session-1',
      prompt: 'queued',
      inputAnnotations: [],
    });
    expect(rawEnqueuePrompt).toHaveBeenCalledWith(
      'queued target',
      undefined,
      undefined,
      undefined,
      inputAnnotations,
      undefined,
      'queued',
    );
    expect(onSessionChange).toHaveBeenCalledWith({
      type: 'submit',
      sessionId: 'session-1',
      prompt: 'queued target',
      queued: true,
    });
  });

  it('cancels an approved queued submission after an A-to-B-to-A owner cycle', async () => {
    let approve: (() => void) | undefined;
    const onSubmitBefore = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          approve = resolve;
        }),
    );
    const { container, rerender } = renderApp({ onSubmitBefore });
    await flush();

    act(() => {
      testState.streamingState = 'responding';
      rerender({ onSubmitBefore });
    });
    testState.prompt = 'queued';
    await clickSubmit(container);

    act(() => {
      mockConnection.sessionId = 'session-2';
      mockConnection.workspaceCwd = '/tmp/project-2';
      testState.ownerVersion += 1;
      rerender({ onSubmitBefore });
    });
    act(() => {
      mockConnection.sessionId = 'session-1';
      mockConnection.workspaceCwd = '/tmp/project';
      testState.ownerVersion += 1;
      rerender({ onSubmitBefore });
    });
    await act(async () => {
      approve?.();
      await Promise.resolve();
    });

    expect(rawEnqueuePrompt).not.toHaveBeenCalled();
    expect(editorCommit).not.toHaveBeenCalled();
    expect(editorClear).not.toHaveBeenCalled();
  });

  it('cancels an approved queued submission after a session transition', async () => {
    let approve: (() => void) | undefined;
    const onSubmitBefore = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          approve = resolve;
        }),
    );
    const onSessionChange = vi.fn();
    const { container, rerender } = renderApp({
      onSubmitBefore,
      onSessionChange,
    });
    await flush();

    act(() => {
      testState.streamingState = 'responding';
      rerender({ onSubmitBefore, onSessionChange });
    });
    testState.prompt = 'queued';
    await clickSubmit(container);

    act(() => {
      mockConnection.loadingTranscript = true;
      rerender({
        onSubmitBefore,
        onSessionChange,
      });
    });
    act(() => {
      mockConnection.loadingTranscript = false;
      rerender({
        onSubmitBefore,
        onSessionChange,
      });
    });
    await act(async () => {
      approve?.();
      await Promise.resolve();
    });

    expect(rawEnqueuePrompt).not.toHaveBeenCalled();
    expect(editorCommit).not.toHaveBeenCalled();
    expect(editorClear).not.toHaveBeenCalled();
    expect(onSessionChange).not.toHaveBeenCalled();
    expect(testState.prompt).toBe('queued');
  });

  it('does not enqueue an approved queued submission after the App unmounts', async () => {
    const approval = deferred<void>();
    const onSubmitBefore = vi.fn(() => approval.promise);
    const { container, rerender, unmount } = renderApp({ onSubmitBefore });
    await flush();

    act(() => {
      testState.streamingState = 'responding';
      rerender({ onSubmitBefore });
    });
    testState.prompt = 'queued';
    await clickSubmit(container);
    expect(onSubmitBefore).toHaveBeenCalledOnce();
    unmount();
    await act(async () => {
      approval.resolve();
      await approval.promise;
    });

    expect(rawEnqueuePrompt).not.toHaveBeenCalled();
    expect(editorCommit).not.toHaveBeenCalled();
    expect(editorClear).not.toHaveBeenCalled();
  });

  it('cancels queued submissions when onSubmitBefore rejects', async () => {
    const onSubmitBefore = vi.fn().mockRejectedValue(new Error('blocked'));
    const { container, rerender } = renderApp({ onSubmitBefore });
    await flush();

    act(() => {
      testState.streamingState = 'responding';
      rerender({ onSubmitBefore });
    });
    await clickSubmit(container);
    await flush();

    expect(rawEnqueuePrompt).not.toHaveBeenCalled();
    expect(editorClear).not.toHaveBeenCalled();
    expect(editorCommit).not.toHaveBeenCalled();
  });

  it('cancels a queued submission when the owner changes while preparing', async () => {
    let finishPrepare: (() => void) | undefined;
    const prepareSubmit = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishPrepare = resolve;
        }),
    );
    const onSubmitBefore = vi.fn().mockResolvedValue(undefined);
    const { container, rerender } = renderApp({
      prepareSubmit,
      onSubmitBefore,
    });
    await flush();

    act(() => {
      testState.streamingState = 'responding';
      rerender({ prepareSubmit, onSubmitBefore });
    });
    testState.prompt = 'queued';
    await clickSubmit(container);
    expect(prepareSubmit).toHaveBeenCalledOnce();

    act(() => {
      mockConnection.sessionId = 'session-2';
      mockConnection.workspaceCwd = '/tmp/project-2';
      testState.ownerVersion += 1;
      rerender({ prepareSubmit, onSubmitBefore });
    });
    act(() => {
      mockConnection.sessionId = 'session-1';
      mockConnection.workspaceCwd = '/tmp/project';
      testState.ownerVersion += 1;
      rerender({ prepareSubmit, onSubmitBefore });
    });
    await act(async () => {
      finishPrepare?.();
      await Promise.resolve();
    });

    expect(onSubmitBefore).not.toHaveBeenCalled();
    expect(rawEnqueuePrompt).not.toHaveBeenCalled();
    expect(editorCommit).not.toHaveBeenCalled();
    expect(editorClear).not.toHaveBeenCalled();
    expect(testState.prompt).toBe('queued');
  });

  it('cancels queued submissions when prepareSubmit rejects', async () => {
    const prepareSubmit = vi.fn().mockRejectedValue(new Error('host failed'));
    const { container, rerender } = renderApp({ prepareSubmit });
    await flush();

    act(() => {
      testState.streamingState = 'responding';
      rerender({ prepareSubmit });
    });
    testState.prompt = 'queued';
    await clickSubmit(container);
    await flush();

    expect(prepareSubmit).toHaveBeenCalledOnce();
    expect(rawEnqueuePrompt).not.toHaveBeenCalled();
    expect(editorCommit).not.toHaveBeenCalled();
    expect(editorClear).not.toHaveBeenCalled();
    expect(testState.prompt).toBe('queued');
  });

  it('keeps the draft when preparation empties a queued prompt', async () => {
    const prepareSubmit = vi.fn().mockResolvedValue({
      prompt: '',
      inputAnnotations: [],
    });
    const { container, rerender } = renderApp({ prepareSubmit });
    await flush();

    act(() => {
      testState.streamingState = 'responding';
      rerender({ prepareSubmit });
    });
    testState.prompt = 'queued';
    await clickSubmit(container);
    await flush();

    expect(prepareSubmit).toHaveBeenCalledOnce();
    expect(rawEnqueuePrompt).not.toHaveBeenCalled();
    expect(editorCommit).not.toHaveBeenCalled();
    expect(editorClear).not.toHaveBeenCalled();
    expect(testState.prompt).toBe('queued');
  });

  it('keeps goal controls on the control plane instead of prompt admission', async () => {
    const onSubmitBefore = vi.fn().mockRejectedValue(new Error('blocked'));
    const { container } = renderApp({ onSubmitBefore });
    await flush();

    testState.prompt = '/goal ship it';
    await clickSubmit(container);
    await flush();

    await vi.waitFor(() => {
      expect(mockSessionActions.controlGoal).toHaveBeenCalledWith({
        action: 'create',
        objective: 'ship it',
      });
    });
    expect(onSubmitBefore).not.toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });

  it('refreshes background tasks after /fork launches', async () => {
    mockSessionActions.forkSession.mockResolvedValue({
      sessionId: 'session-1',
      description: 'Review current changes',
      launched: true,
    });
    const { container } = renderApp();
    await flush();

    testState.prompt = '/fork Review current changes';
    await clickSubmit(container);
    await flush();

    expect(mockSessionActions.forkSession).toHaveBeenCalledWith(
      'Review current changes',
    );
    expect(testState.latestBackgroundTasksRefreshTrigger).toBe(1);
  });

  it.each([
    { sessionId: 'session-1', hiddenSlashCommands: [], enabled: true },
    { sessionId: undefined, hiddenSlashCommands: [], enabled: false },
    { sessionId: 'session-1', hiddenSlashCommands: ['/BTW'], enabled: false },
  ])(
    'gates the BTW menu entry by session and host policy: %j',
    async ({ sessionId, hiddenSlashCommands, enabled }) => {
      mockConnection.sessionId = sessionId;
      renderApp({ hiddenSlashCommands });
      await flush();
      expect(testState.latestChatEditorProps?.btwEnabled).toBe(enabled);
    },
  );

  it('keeps /btw as a lightweight side question when side tasks are available', async () => {
    mockConnection.capabilities.features = ['session_side_task'];
    const { container } = renderApp();
    await flush();

    testState.prompt = '/btw explain the current implementation';
    await clickSubmit(container);
    await flush();

    expect(mockSessionActions.forkSession).not.toHaveBeenCalled();
    expect(mockSessionActions.btwSessionStream).toHaveBeenCalledWith(
      'explain the current implementation',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(container.querySelector('button[title="Side task"]')).toBeNull();
  });

  it.each([false, true])(
    'preserves a settled btw answer for context-card keys with an empty composer (shadow: %s)',
    async (shadow) => {
      const { container } = renderApp();
      await flush();
      testState.prompt = '/btw keep this answer';
      await clickSubmit(container);
      await flush();
      testState.prompt = '';
      expect(testState.latestBtwMessageProps?.isPending).toBe(false);
      const btw = () => container.querySelector('[class*="btwPanel"]');
      expect(btw()).not.toBeNull();

      const host = document.createElement('div');
      const parent = shadow ? host.attachShadow({ mode: 'open' }) : host;
      const card = document.createElement('div');
      card.setAttribute('data-web-shell-context-popover', '');
      const action = document.createElement('button');
      card.append(action);
      parent.append(card);
      container.append(host);
      for (const key of ['Enter', ' ', 'Escape']) {
        const event = new KeyboardEvent('keydown', {
          key,
          bubbles: true,
          composed: true,
          cancelable: true,
        });
        act(() => action.dispatchEvent(event));
        expect(event.defaultPrevented).toBe(false);
        expect(btw()).not.toBeNull();
      }
      act(() =>
        container.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
            cancelable: true,
          }),
        ),
      );
      expect(btw()).toBeNull();
    },
  );

  it('dismisses a settled btw answer with Escape on the focused pane title', async () => {
    const { container } = renderApp();
    await flush();
    testState.prompt = '/btw keep this answer';
    await clickSubmit(container);
    await flush();
    testState.prompt = '';
    expect(testState.latestBtwMessageProps?.isPending).toBe(false);
    const btw = () => container.querySelector('[class*="btwPanel"]');
    expect(btw()).not.toBeNull();

    const title = container.querySelector<HTMLElement>(
      '[data-testid="chat-context-header"] [data-web-shell-pane-title]',
    );
    expect(title).not.toBeNull();
    act(() => {
      title!.focus();
    });
    const event = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    act(() => title!.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(true);
    expect(btw()).toBeNull();
  });

  it('cancels a pending btw with Ctrl+C on the focused pane title', async () => {
    const hold = deferred<void>();
    let signal: AbortSignal | undefined;
    mockSessionActions.btwSessionStream.mockImplementationOnce(async function* (
      _question?: unknown,
      opts?: { signal?: AbortSignal },
    ) {
      signal = opts?.signal;
      yield {
        v: 1,
        type: 'answer',
        requestId: 'btw-request',
        answer: 'Working on it',
      } as const;
      await hold.promise;
    });
    const { container } = renderApp();
    await flush();
    testState.prompt = '/btw slow answer';
    await clickSubmit(container);
    await flush();
    expect(testState.latestBtwMessageProps?.isPending).toBe(true);
    const btw = () => container.querySelector('[class*="btwPanel"]');
    expect(btw()).not.toBeNull();

    const title = container.querySelector<HTMLElement>(
      '[data-testid="chat-context-header"] [data-web-shell-pane-title]',
    );
    expect(title).not.toBeNull();
    act(() => {
      title!.focus();
    });
    const event = new KeyboardEvent('keydown', {
      key: 'c',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => title!.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(true);
    expect(btw()).toBeNull();
    expect(signal?.aborted).toBe(true);
  });

  it('lets the inline rename input keep a space with a settled btw answer', async () => {
    const { container } = renderApp();
    await flush();
    testState.prompt = '/btw keep this answer';
    await clickSubmit(container);
    await flush();
    testState.prompt = '';
    expect(testState.latestBtwMessageProps?.isPending).toBe(false);
    const btw = () => container.querySelector('[class*="btwPanel"]');
    expect(btw()).not.toBeNull();

    const title = container.querySelector<HTMLElement>(
      '[data-testid="chat-context-header"] [data-web-shell-pane-title]',
    );
    expect(title).not.toBeNull();
    await act(async () => {
      title!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, detail: 1 }),
      );
    });
    const input = container.querySelector<HTMLInputElement>(
      '[data-web-shell-pane-title-input]',
    );
    expect(input).not.toBeNull();
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, 'Project ');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const space = new KeyboardEvent('keydown', {
      key: ' ',
      bubbles: true,
      cancelable: true,
    });
    act(() => input!.dispatchEvent(space));
    expect(space.defaultPrevented).toBe(false);
    expect(input.value).toBe('Project ');
    expect(btw()).not.toBeNull();
  });

  it('lets Enter on the pane title open the rename with a settled btw answer', async () => {
    const { container } = renderApp();
    await flush();
    testState.prompt = '/btw keep this answer';
    await clickSubmit(container);
    await flush();
    testState.prompt = '';
    expect(testState.latestBtwMessageProps?.isPending).toBe(false);
    const btw = () => container.querySelector('[class*="btwPanel"]');
    expect(btw()).not.toBeNull();

    const title = container.querySelector<HTMLElement>(
      '[data-testid="chat-context-header"] [data-web-shell-pane-title]',
    );
    expect(title).not.toBeNull();
    act(() => {
      title!.focus();
    });
    act(() =>
      title!.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    const input = container.querySelector<HTMLInputElement>(
      '[data-web-shell-pane-title-input]',
    );
    expect(input).not.toBeNull();
    expect(btw()).not.toBeNull();
  });

  it('dismisses a settled btw answer with Escape from another editable target', async () => {
    const { container } = renderApp();
    await flush();
    testState.prompt = '/btw keep this answer';
    await clickSubmit(container);
    await flush();
    testState.prompt = '';
    expect(testState.latestBtwMessageProps?.isPending).toBe(false);
    const btw = () => container.querySelector('[class*="btwPanel"]');
    expect(btw()).not.toBeNull();

    const field = document.createElement('input');
    container.append(field);
    const event = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    act(() => field.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(true);
    expect(btw()).toBeNull();
  });

  it('cancels a pending btw with Ctrl+C from another editable target', async () => {
    const hold = deferred<void>();
    let signal: AbortSignal | undefined;
    mockSessionActions.btwSessionStream.mockImplementationOnce(async function* (
      _question?: unknown,
      opts?: { signal?: AbortSignal },
    ) {
      signal = opts?.signal;
      yield {
        v: 1,
        type: 'answer',
        requestId: 'btw-request',
        answer: 'Working on it',
      } as const;
      await hold.promise;
    });
    const { container } = renderApp();
    await flush();
    testState.prompt = '/btw slow answer';
    await clickSubmit(container);
    await flush();
    expect(testState.latestBtwMessageProps?.isPending).toBe(true);
    const btw = () => container.querySelector('[class*="btwPanel"]');
    expect(btw()).not.toBeNull();

    const field = document.createElement('input');
    container.append(field);
    const event = new KeyboardEvent('keydown', {
      key: 'c',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => field.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(true);
    expect(btw()).toBeNull();
    expect(signal?.aborted).toBe(true);
  });

  it('settles visible recap after a same-id attachment replacement', async () => {
    const recap = deferred<{ sessionId: string; recap: string | null }>();
    mockSessionActions.recapSession.mockReturnValueOnce(recap.promise);
    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = '/recap';
    await clickSubmit(container);
    expect(
      testState.latestMessageListProps?.messages?.some((message) =>
        message.content?.includes('Generating recap'),
      ),
    ).toBe(true);

    act(() => {
      testState.ownerVersion += 1;
      rerender();
    });
    await act(async () => {
      recap.resolve({ sessionId: 'session-1', recap: 'Reconnect-safe recap' });
      await recap.promise;
    });

    expect(
      testState.latestMessageListProps?.messages?.some((message) =>
        message.content?.includes('Reconnect-safe recap'),
      ),
    ).toBe(true);
  });

  it('replaces partial BTW text with the completed snapshot', async () => {
    const finish = deferred<void>();
    mockSessionActions.btwSessionStream.mockImplementationOnce(
      async function* () {
        yield {
          v: 1,
          type: 'answer',
          requestId: 'btw-request',
          answer: 'Partial answer',
        } as const;
        await finish.promise;
        yield {
          v: 1,
          type: 'done',
          requestId: 'btw-request',
          answer: 'Partial answer, complete.',
        } as const;
      },
    );
    const { container } = renderApp();
    await flush();
    testState.prompt = '/btw Explain';
    await clickSubmit(container);
    await flush();
    expect(testState.latestBtwMessageProps).toMatchObject({
      answer: 'Partial answer',
      isPending: true,
    });
    await act(async () => {
      finish.resolve();
      await finish.promise;
    });
    expect(testState.latestBtwMessageProps).toMatchObject({
      answer: 'Partial answer, complete.',
      isPending: false,
    });
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });

  it('keeps received BTW text after a terminal failure', async () => {
    const fail = deferred<void>();
    mockSessionActions.btwSessionStream.mockImplementationOnce(
      async function* () {
        yield {
          v: 1,
          type: 'answer',
          requestId: 'request',
          answer: 'Already received text',
        } as const;
        await fail.promise;
        throw Object.assign(new Error('Stream failed'), {
          _alreadyDispatched: true,
        });
      },
    );
    const { container } = renderApp();
    await flush();
    testState.prompt = '/btw Explain';
    await clickSubmit(container);
    await flush();
    expect(testState.latestBtwMessageProps).toMatchObject({
      answer: 'Already received text',
      isPending: true,
    });
    await act(async () => {
      fail.resolve();
      await fail.promise;
    });
    await flush();
    expect(testState.latestBtwMessageProps).toMatchObject({
      answer: 'Already received text',
      isPending: false,
    });
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });

  it('settles visible btw after a same-id attachment replacement', async () => {
    const btw = deferred<{ answer: string }>();
    mockSessionActions.btwSessionStream.mockImplementationOnce(
      async function* () {
        const result = await btw.promise;
        yield {
          v: 1,
          type: 'done',
          requestId: 'btw-request',
          answer: result.answer,
        } as const;
      },
    );
    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = '/btw keep this answer';
    await clickSubmit(container);
    expect(testState.latestBtwMessageProps).toMatchObject({
      question: 'keep this answer',
      isPending: true,
    });

    act(() => {
      testState.ownerVersion += 1;
      rerender();
    });
    await act(async () => {
      btw.resolve({ answer: 'Reconnect-safe answer' });
      await btw.promise;
    });

    expect(testState.latestBtwMessageProps).toMatchObject({
      question: 'keep this answer',
      answer: 'Reconnect-safe answer',
      isPending: false,
    });
  });

  it('opens a new side task for /btw side when the capability is available', async () => {
    mockConnection.capabilities.features = ['session_side_task'];
    const { container } = renderApp();
    await flush();

    testState.prompt = '/btw side explain the current implementation';
    await clickSubmit(container);
    await flush();

    expect(mockSessionActions.forkSession).not.toHaveBeenCalled();
    expect(mockSessionActions.btwSessionStream).not.toHaveBeenCalled();
    expect(container.querySelector('button[title="Side task"]')).not.toBeNull();
  });

  it.each([
    {
      features: ['session_side_task', 'session_archive'],
      archiveAvailable: false,
      restoreAvailable: true,
    },
    {
      features: [
        'session_side_task',
        'session_archive',
        'session_archive_idle_guard',
      ],
      archiveAvailable: true,
      restoreAvailable: true,
    },
  ])(
    'requires the atomic idle guard before exposing side-task archive: $archiveAvailable',
    async ({ features, archiveAvailable, restoreAvailable }) => {
      mockConnection.capabilities.features = features;
      const { container } = renderApp();
      await flush();
      act(() => {
        container
          .querySelector<HTMLButtonElement>(
            'button[aria-label="Toggle right panel"]',
          )
          ?.click();
      });
      await flush();
      expect(
        Boolean(testState.latestArtifactPanelProps?.onArchiveSideTasks),
      ).toBe(archiveAvailable);
      expect(
        Boolean(testState.latestArtifactPanelProps?.onUnarchiveSideTasks),
      ).toBe(restoreAvailable);
    },
  );

  it('splits side-task archive requests at the route limit', async () => {
    mockConnection.capabilities.features = [
      'session_side_task',
      'session_archive',
      'session_archive_idle_guard',
    ];
    const sideTasks = Array.from({ length: 101 }, (_, index) => ({
      sessionId: `side-${index}`,
      title: `Side task ${index}`,
      workspaceCwd: '/tmp/project',
      archivable: true,
    }));
    const workspaceArchiveSessionsData = vi.fn(async (sessionIds: string[]) => {
      if (sessionIds.includes('side-100')) throw new Error('offline');
      return {
        archived: [...sessionIds],
        alreadyArchived: [],
        resolvedConflicts: [],
        notFound: [],
        errors: [],
      };
    });
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      getSessionToolCalls: mockWorkspace.client.getSessionToolCalls,
      getSessionTurnIndexPage: mockWorkspace.client.getSessionTurnIndexPage,
      workspaceGit: vi.fn().mockResolvedValue({ branch: 'main' }),
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
      workspaceGitHubPullRequests: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/tmp/project',
        available: true,
        pullRequests: [],
      }),
      archiveSessionsData: workspaceArchiveSessionsData,
    }));
    const onToast = vi.fn();
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    const { container } = renderApp({ onToast });
    await flush();
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
    });
    await flush();
    act(() => {
      testState.latestArtifactPanelProps?.onOpenSideTask?.(sideTasks[0]!);
      testState.latestArtifactPanelProps?.onOpenSideTask?.(sideTasks[100]!);
    });
    await flush();
    const catalogRequestCount =
      mockWorkspace.client.listWorkspaceSessions.mock.calls.length;

    await act(async () => {
      await testState.latestArtifactPanelProps?.onArchiveSideTasks?.(sideTasks);
    });

    expect(workspaceArchiveSessionsData).toHaveBeenCalledTimes(2);
    expect(workspaceArchiveSessionsData).toHaveBeenNthCalledWith(
      1,
      sideTasks.slice(0, 100).map((sideTask) => sideTask.sessionId),
      { requireIdle: true },
    );
    expect(workspaceArchiveSessionsData).toHaveBeenNthCalledWith(
      2,
      [sideTasks[100]!.sessionId],
      { requireIdle: true },
    );
    expect(mockWorkspace.client.workspaceByCwd).toHaveBeenCalledWith(
      '/tmp/project',
    );
    expect(mockWorkspace.client.archiveSessionsData).not.toHaveBeenCalled();
    expect(
      mockWorkspace.client.listWorkspaceSessions.mock.calls.length,
    ).toBeGreaterThan(catalogRequestCount);
    expect(container.querySelector('button[title="Side task 0"]')).toBeNull();
    expect(
      container.querySelector('button[title="Side task 100"]'),
    ).not.toBeNull();
    expect(onToast).toHaveBeenCalledWith(
      'error',
      expect.stringContaining('side-100: offline'),
    );
    consoleError.mockRestore();
  });

  it('archives and restores each side task through its owning workspace catalog', async () => {
    mockConnection.capabilities.features = [
      'session_side_task',
      'session_archive',
      'session_archive_idle_guard',
    ];
    const archiveRequests: string[][] = [];
    const unarchiveRequests: string[][] = [];
    const workspaceCalls: string[] = [];
    mockWorkspace.client.workspaceByCwd.mockImplementation(
      (workspaceCwd: string) => {
        workspaceCalls.push(workspaceCwd);
        return {
          getSessionToolCalls: mockWorkspace.client.getSessionToolCalls,
          getSessionTurnIndexPage: mockWorkspace.client.getSessionTurnIndexPage,
          workspaceGit: vi.fn().mockResolvedValue({ branch: 'main' }),
          workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
          workspaceGitHubPullRequests: vi.fn().mockResolvedValue({
            v: 1,
            workspaceCwd,
            available: true,
            pullRequests: [],
          }),
          archiveSessionsData: vi.fn(async (sessionIds: string[]) => {
            archiveRequests.push(sessionIds);
            return {
              archived: [...sessionIds],
              alreadyArchived: [],
              resolvedConflicts: [],
              notFound: [],
              errors: [],
            };
          }),
          unarchiveSessionsData: vi.fn(async (sessionIds: string[]) => {
            unarchiveRequests.push(sessionIds);
            return {
              unarchived: [...sessionIds],
              alreadyActive: [],
              resolvedConflicts: [],
              notFound: [],
              errors: [],
            };
          }),
        };
      },
    );
    const { container } = renderApp();
    await flush();
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
    });
    await flush();

    await act(async () => {
      await testState.latestArtifactPanelProps?.onArchiveSideTasks?.([
        {
          sessionId: 'side-secondary',
          title: 'Secondary task',
          workspaceCwd: '/tmp/secondary',
          archivable: true,
        },
        {
          sessionId: 'side-standalone',
          title: 'Standalone task',
          archivable: true,
        },
      ]);
      await testState.latestArtifactPanelProps?.onUnarchiveSideTasks?.([
        {
          sessionId: 'arch-secondary',
          title: 'Archived secondary',
          workspaceCwd: '/tmp/secondary',
        },
        { sessionId: 'arch-standalone', title: 'Archived standalone' },
      ]);
    });

    expect(workspaceCalls).toContain('/tmp/secondary');
    expect(archiveRequests).toEqual([['side-secondary']]);
    expect(unarchiveRequests).toEqual([['arch-secondary']]);
    expect(mockWorkspace.client.archiveSessionsData).toHaveBeenCalledWith(
      ['side-standalone'],
      { requireIdle: true },
    );
    expect(mockWorkspace.client.unarchiveSessionsData).toHaveBeenCalledWith([
      'arch-standalone',
    ]);
  });

  it('keeps a side task and reports an error when its workspace answers notFound', async () => {
    mockConnection.capabilities.features = [
      'session_side_task',
      'session_archive',
      'session_archive_idle_guard',
    ];
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      getSessionToolCalls: mockWorkspace.client.getSessionToolCalls,
      getSessionTurnIndexPage: mockWorkspace.client.getSessionTurnIndexPage,
      workspaceGit: vi.fn().mockResolvedValue({ branch: 'main' }),
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
      workspaceGitHubPullRequests: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/tmp/secondary',
        available: true,
        pullRequests: [],
      }),
      archiveSessionsData: vi.fn(async (sessionIds: string[]) => ({
        archived: [],
        alreadyArchived: [],
        resolvedConflicts: [],
        notFound: [...sessionIds],
        errors: [],
      })),
    }));
    const onToast = vi.fn();
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    const { container } = renderApp({ onToast });
    await flush();
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
    });
    await flush();
    const sideTask = {
      sessionId: 'side-secondary',
      title: 'Secondary task',
      workspaceCwd: '/tmp/secondary',
      archivable: true,
    };
    act(() => {
      testState.latestArtifactPanelProps?.onOpenSideTask?.(sideTask);
    });
    await flush();

    await act(async () => {
      await testState.latestArtifactPanelProps?.onArchiveSideTasks?.([
        sideTask,
      ]);
    });

    expect(mockWorkspace.client.archiveSessionsData).not.toHaveBeenCalled();
    expect(
      container.querySelector('button[title="Secondary task"]'),
    ).not.toBeNull();
    expect(onToast).toHaveBeenCalledWith(
      'error',
      expect.stringContaining(
        'side-secondary: not found in its workspace catalog',
      ),
    );
    consoleError.mockRestore();
  });

  it('refreshes side-task archive eligibility when the menu opens', async () => {
    mockConnection.capabilities.features = [
      'session_side_task',
      'session_archive',
      'session_archive_idle_guard',
    ];
    const activeRequests: Array<
      ReturnType<typeof deferred<DaemonSessionSummary[]>>
    > = [];
    const archivedRequests: Array<
      ReturnType<typeof deferred<DaemonSessionSummary[]>>
    > = [];
    mockWorkspace.client.listWorkspaceSessions.mockImplementation(
      (_workspaceCwd, options) => {
        const request = deferred<DaemonSessionSummary[]>();
        (options?.archiveState === 'archived'
          ? archivedRequests
          : activeRequests
        ).push(request);
        return request.promise;
      },
    );
    const { container } = renderApp();
    await flush();
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
    });
    await flush();
    expect(activeRequests.length).toBeGreaterThan(0);
    expect(archivedRequests.length).toBeGreaterThan(0);
    await act(async () => {
      for (const request of activeRequests) {
        request.resolve([
          {
            sessionId: 'side-transitioning',
            workspaceCwd: '/tmp/project',
            displayName: 'Transitioning task',
            activeWorkState: 'active',
            hasActivePrompt: true,
          },
        ]);
      }
      for (const request of archivedRequests) request.resolve([]);
      await Promise.all([
        ...activeRequests.map((request) => request.promise),
        ...archivedRequests.map((request) => request.promise),
      ]);
    });
    await flush();
    expect(testState.latestArtifactPanelProps?.sideTasks).toEqual([
      expect.objectContaining({
        sessionId: 'side-transitioning',
        archivable: false,
      }),
    ]);
    const activeRequestCount = activeRequests.length;
    const archivedRequestCount = archivedRequests.length;

    act(() => {
      testState.latestArtifactPanelProps?.onSideTaskMenuOpen?.();
    });
    await flush();
    expect(activeRequests.length).toBeGreaterThan(activeRequestCount);
    expect(archivedRequests.length).toBeGreaterThan(archivedRequestCount);
    const refreshedActiveRequests = activeRequests.slice(activeRequestCount);
    const refreshedArchivedRequests =
      archivedRequests.slice(archivedRequestCount);
    await act(async () => {
      for (const request of refreshedActiveRequests) {
        request.resolve([
          {
            sessionId: 'side-transitioning',
            workspaceCwd: '/tmp/project',
            displayName: 'Transitioning task',
            activeWorkState: 'idle',
            hasActivePrompt: false,
          },
        ]);
      }
      for (const request of refreshedArchivedRequests) request.resolve([]);
      await Promise.all([
        ...refreshedActiveRequests.map((request) => request.promise),
        ...refreshedArchivedRequests.map((request) => request.promise),
      ]);
    });
    await flush();
    expect(testState.latestArtifactPanelProps?.sideTasks).toEqual([
      expect.objectContaining({
        sessionId: 'side-transitioning',
        archivable: true,
      }),
    ]);
  });

  it('archives settled side tasks without reviving stale catalog or saved tabs', async () => {
    mockConnection.capabilities.features = [
      'session_side_task',
      'session_archive',
      'session_archive_idle_guard',
    ];
    const completed = {
      sessionId: 'side-complete',
      title: 'Completed research',
      workspaceCwd: '/tmp/project',
      archivable: true,
    };
    const revived = {
      sessionId: 'side-revived',
      title: 'Revived research',
      workspaceCwd: '/tmp/project',
      archivable: true,
    };
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        v: 1,
        ['/tmp/project\0session-2']: {
          open: true,
          activeTabId: 'side-task:side-complete',
          tabs: [
            {
              id: 'side-task:side-complete',
              kind: 'side_task',
              title: completed.title,
              sessionId: completed.sessionId,
              parentSessionId: 'session-2',
              workspaceCwd: '/tmp/project',
            },
          ],
        },
      }),
    );
    const createCatalogRequest = () => deferred<DaemonSessionSummary[]>();
    const staleCatalogs: Array<ReturnType<typeof createCatalogRequest>> = [];
    const refreshedCatalog = createCatalogRequest();
    let archiveStarted = false;
    mockWorkspace.client.listWorkspaceSessions.mockImplementation(
      (_workspaceCwd, options) => {
        if (options?.archiveState === 'archived') return Promise.resolve([]);
        if (archiveStarted) {
          return refreshedCatalog.promise;
        }
        const request = createCatalogRequest();
        staleCatalogs.push(request);
        return request.promise;
      },
    );
    const workspaceArchiveSessionsData = vi.fn().mockResolvedValueOnce({
      archived: [completed.sessionId],
      alreadyArchived: [],
      resolvedConflicts: [],
      notFound: [],
      errors: [
        {
          sessionId: revived.sessionId,
          error: 'Session has active or unconfirmed work',
        },
      ],
    });
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      getSessionToolCalls: mockWorkspace.client.getSessionToolCalls,
      getSessionTurnIndexPage: mockWorkspace.client.getSessionTurnIndexPage,
      workspaceGit: vi.fn().mockResolvedValue({ branch: 'main' }),
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
      workspaceGitHubPullRequests: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/tmp/project',
        available: true,
        pullRequests: [],
      }),
      archiveSessionsData: workspaceArchiveSessionsData,
    }));
    const onToast = vi.fn();
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    const { container } = renderApp({ onToast });

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
    });
    await flush();
    act(() => {
      testState.latestArtifactPanelProps?.onOpenSideTask?.(completed);
      testState.latestArtifactPanelProps?.onOpenSideTask?.(revived);
    });
    await flush();

    await vi.waitFor(() => expect(staleCatalogs.length).toBeGreaterThan(0));
    const preArchiveRequestCount =
      mockWorkspace.client.listWorkspaceSessions.mock.calls.length;
    await act(async () => {
      archiveStarted = true;
      await testState.latestArtifactPanelProps?.onArchiveSideTasks?.([
        completed,
        revived,
      ]);
    });
    await vi.waitFor(() => {
      expect(workspaceArchiveSessionsData).toHaveBeenCalledWith(
        [completed.sessionId, revived.sessionId],
        { requireIdle: true },
      );
      expect(
        mockWorkspace.client.listWorkspaceSessions.mock.calls.length,
      ).toBeGreaterThan(preArchiveRequestCount);
    });
    await act(async () => {
      refreshedCatalog.resolve([
        {
          sessionId: revived.sessionId,
          workspaceCwd: '/tmp/project',
          displayName: revived.title,
          activeWorkState: 'active',
          hasActivePrompt: true,
        },
      ]);
      await refreshedCatalog.promise;
    });
    await act(async () => {
      for (const request of staleCatalogs) {
        request.resolve([
          {
            sessionId: completed.sessionId,
            workspaceCwd: '/tmp/project',
            displayName: completed.title,
            activeWorkState: 'idle',
          },
          {
            sessionId: revived.sessionId,
            workspaceCwd: '/tmp/project',
            displayName: revived.title,
            activeWorkState: 'idle',
          },
        ]);
      }
      await Promise.all(staleCatalogs.map((request) => request.promise));
    });
    await vi.waitFor(() => {
      expect(testState.latestArtifactPanelProps?.sideTasks).toEqual([
        expect.objectContaining({
          sessionId: revived.sessionId,
          archivable: false,
        }),
      ]);
    });
    expect(
      container.querySelector('button[title="Completed research"]'),
    ).toBeNull();
    const persisted = JSON.parse(
      window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
        '{}',
    );
    for (const key of ['/tmp/project\0session-1', '/tmp/project\0session-2']) {
      expect(persisted[key]?.tabs).not.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ sessionId: completed.sessionId }),
        ]),
      );
    }
    expect(onToast).toHaveBeenCalledWith(
      'error',
      expect.stringContaining('active or unconfirmed work'),
    );
    consoleError.mockRestore();
  });

  it('restores archived side tasks into the active parent catalog', async () => {
    mockConnection.capabilities.features = [
      'session_side_task',
      'session_archive',
      'session_archive_idle_guard',
    ];
    const archived = {
      sessionId: 'side-archived',
      workspaceCwd: '/tmp/project',
      displayName: 'Archived research',
      sourceType: 'side_task',
      sourceId: 'session-1',
    };
    let restored = false;
    mockWorkspace.client.listWorkspaceSessions.mockImplementation(
      (_workspaceCwd, options) =>
        Promise.resolve(
          options?.archiveState === 'archived'
            ? restored
              ? []
              : [archived]
            : restored
              ? [archived]
              : [],
        ),
    );
    const workspaceUnarchiveSessionsData = vi
      .fn()
      .mockImplementationOnce(async () => {
        restored = true;
        return {
          unarchived: [archived.sessionId],
          alreadyActive: [],
          resolvedConflicts: [],
          notFound: [],
          errors: [],
        };
      });
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      getSessionToolCalls: mockWorkspace.client.getSessionToolCalls,
      getSessionTurnIndexPage: mockWorkspace.client.getSessionTurnIndexPage,
      workspaceGit: vi.fn().mockResolvedValue({ branch: 'main' }),
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
      workspaceGitHubPullRequests: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/tmp/project',
        available: true,
        pullRequests: [],
      }),
      unarchiveSessionsData: workspaceUnarchiveSessionsData,
    }));
    const { container } = renderApp();
    await flush();
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
    });
    await flush();
    expect(testState.latestArtifactPanelProps?.archivedSideTasks).toEqual([
      expect.objectContaining({ sessionId: archived.sessionId }),
    ]);

    await act(async () => {
      await testState.latestArtifactPanelProps?.onUnarchiveSideTasks?.([
        {
          sessionId: archived.sessionId,
          title: archived.displayName,
          workspaceCwd: archived.workspaceCwd,
        },
      ]);
    });

    expect(workspaceUnarchiveSessionsData).toHaveBeenCalledWith([
      archived.sessionId,
    ]);
    await flush();
    expect(testState.latestArtifactPanelProps?.archivedSideTasks).toEqual([]);
    expect(testState.latestArtifactPanelProps?.sideTasks).toEqual([
      expect.objectContaining({
        sessionId: archived.sessionId,
        archivable: true,
      }),
    ]);
  });

  it.each([false, true])(
    'creates and reopens a side task in the secondary workspace (busy=%s)',
    async (busy) => {
      const workspaceCwd = '/tmp/secondary';
      mockWorkspace.capabilities.workspaces = [
        { id: 'primary', cwd: '/tmp/project', primary: true },
        { id: 'secondary', cwd: workspaceCwd, primary: false },
      ];
      mockConnection.workspaceCwd = workspaceCwd;
      mockConnection.capabilities.features = ['session_side_task'];
      testState.streamingState = busy ? 'responding' : 'idle';
      testState.sessionHasActivePrompt = busy;
      mockWorkspace.client.createSideTaskSession.mockResolvedValueOnce({
        sessionId: 'secondary-side-task',
        clientId: 'side-client',
        workspaceCwd,
        displayName: 'Secondary side task',
      });
      const { container } = renderApp();
      await flush();

      testState.prompt = '/btw side inspect the secondary project';
      await clickSubmit(container);
      await flush();

      expect(
        mockWorkspace.client.createSideTaskSession,
      ).toHaveBeenCalledExactlyOnceWith(
        'session-1',
        { name: 'Side task' },
        'client-1',
      );
      expect(mockSessionActions.btwSessionStream).not.toHaveBeenCalled();
      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
      expect(mockWorkspace.client.detachSession).toHaveBeenCalledWith(
        'secondary-side-task',
        'side-client',
      );
      expect(sessionCatalogController.sessionCreated).toHaveBeenCalledWith(
        workspaceCwd,
        'secondary-side-task',
      );
      expect(testState.latestArtifactPanelProps?.tabs).toEqual([
        expect.objectContaining({
          kind: 'side_task',
          sessionId: 'secondary-side-task',
          parentSessionId: 'session-1',
          workspaceCwd,
          initialPrompt: 'inspect the secondary project',
        }),
      ]);
      expect(mockWorkspace.client.listWorkspaceSessions).toHaveBeenCalledWith(
        workspaceCwd,
        expect.objectContaining({
          sourceType: 'side_task',
          sourceId: 'session-1',
        }),
      );

      const panel = testState.latestArtifactPanelProps!;
      act(() => panel.onCloseTab(panel.tabs[0]!.id));
      await flush();
      expect(
        container.querySelector('button[title="Secondary side task"]'),
      ).toBeNull();
      act(() => {
        panel.onOpenSideTask?.({
          sessionId: 'secondary-side-task',
          title: 'Secondary side task',
          workspaceCwd,
        });
      });
      await flush();
      expect(testState.latestArtifactPanelProps?.tabs).toEqual([
        expect.objectContaining({
          kind: 'side_task',
          sessionId: 'secondary-side-task',
          parentSessionId: 'session-1',
          workspaceCwd,
        }),
      ]);
      expect(mockWorkspace.client.createSideTaskSession).toHaveBeenCalledOnce();
    },
  );

  it('refuses a host-disabled model setup side task before provisioning', async () => {
    mockConnection.capabilities.features = ['session_side_task'];
    const onToast = vi.fn();
    const { container } = renderApp({
      modelManagement: { allowAdd: false, allowDelete: false },
      onToast,
    });
    await flush();

    testState.prompt = '/btw side /auth';
    await clickSubmit(container);
    await flush();

    expect(mockWorkspace.client.createSideTaskSession).not.toHaveBeenCalled();
    expect(container.querySelector('button[title="Side task"]')).toBeNull();
    expect(onToast).toHaveBeenCalledWith(
      'info',
      'Adding models is disabled by the host.',
    );
  });

  it('allows an ordinary side task while model setup is disabled', async () => {
    mockConnection.capabilities.features = ['session_side_task'];
    const { container } = renderApp({ modelManagement: { allowAdd: false } });
    await flush();
    testState.prompt = '/btw side ordinary side question';
    await clickSubmit(container);
    await flush();
    expect(mockWorkspace.client.createSideTaskSession).toHaveBeenCalledOnce();
    expect(testState.latestArtifactPanelProps?.tabs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'side_task',
          initialPrompt: 'ordinary side question',
        }),
      ]),
    );
  });

  it('keeps /btw side as a lightweight question without the capability', async () => {
    const { container } = renderApp();
    await flush();

    testState.prompt = '/btw side explain the current implementation';
    await clickSubmit(container);
    await flush();

    expect(mockSessionActions.btwSessionStream).toHaveBeenCalledWith(
      'side explain the current implementation',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(container.querySelector('button[title="Side task"]')).toBeNull();
  });

  it('opens a prefilled details side task from a pending ask-user question', async () => {
    mockConnection.capabilities.features = ['session_side_task'];
    mockWorkspace.client.createSideTaskSession.mockResolvedValueOnce({
      sessionId: 'details-side-task',
      clientId: 'side-client',
      workspaceCwd: '/tmp/project',
      displayName: 'Details side task',
    });
    const { rerender } = renderApp();
    await flush();

    await act(async () => {
      testState.blocks = [
        makePendingPermissionBlock({ toolName: 'ask_user_question' }),
      ];
      rerender();
      await Promise.resolve();
    });
    expect(testState.latestAskUserQuestionOnAskDetails).not.toBeNull();

    await act(async () => {
      await testState.latestAskUserQuestionOnAskDetails!();
    });
    await flush();

    expect(
      mockWorkspace.client.createSideTaskSession,
    ).toHaveBeenCalledExactlyOnceWith(
      'session-1',
      { name: 'Side task' },
      'client-1',
    );
    // The pending question stays pending: no answer, no main-session prompt.
    expect(mockSessionActions.submitPermission).not.toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    const tab = testState.latestArtifactPanelProps?.tabs[0];
    expect(tab).toEqual(
      expect.objectContaining({
        kind: 'side_task',
        parentSessionId: 'session-1',
        sessionId: 'details-side-task',
      }),
    );
    const initialPrompt = tab?.kind === 'side_task' ? tab.initialPrompt : '';
    expect(initialPrompt).toContain('Pick one');
    expect(initialPrompt).toContain('ASD-STE100');
    expect(initialPrompt).toContain('.qwen/tmp/');
  });

  it('does not offer the details action without the side-task capability', async () => {
    const { rerender } = renderApp();
    await flush();

    await act(async () => {
      testState.blocks = [
        makePendingPermissionBlock({ toolName: 'ask_user_question' }),
      ];
      rerender();
      await Promise.resolve();
    });
    expect(testState.latestAskUserQuestionOnAskDetails).toBeNull();
  });
});
