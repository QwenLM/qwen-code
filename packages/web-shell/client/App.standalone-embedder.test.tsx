/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, createRef } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PromptContentBlock } from '@qwen-code/sdk/daemon';
import type { WebShellComposerApi } from './customization';
import {
  clickSubmit,
  deferred,
  flush,
  mockConnection,
  mockSessionActions,
  rawEnqueuePrompt,
  renderApp,
  testState,
} from './test/app-fixture';

describe('App standalone embedder APIs (#20858)', () => {
  beforeEach(() => {
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.workspaceCwd = undefined;
    mockConnection.commands = [
      {
        name: 'tasks',
        description: 'Show background tasks',
        source: 'builtin-command',
      },
      { name: 'help', description: 'Show help', source: 'builtin-command' },
    ];
  });

  it('forwards prepareSubmit extraBlocks on direct send, queued send, and retries', async () => {
    const resourceLink: PromptContentBlock = {
      type: 'resource_link',
      uri: 'https://host.example/files/spec.pdf',
      name: 'spec.pdf',
      mimeType: 'application/pdf',
    };
    const prepareSubmit = vi.fn(async ({ prompt }: { prompt: string }) => ({
      prompt: prompt ? `${prompt} (prepared)` : '',
      extraBlocks: [resourceLink],
    }));

    const { container } = renderApp({ prepareSubmit });
    await flush();

    // 1. Direct send forwards extraBlocks to sessionActions.sendPrompt
    testState.prompt = 'Review this';
    await clickSubmit(container);
    await flush();

    expect(prepareSubmit).toHaveBeenCalledTimes(1);
    expect(mockSessionActions.sendPrompt).toHaveBeenLastCalledWith(
      'Review this (prepared)',
      expect.objectContaining({
        extraBlocks: [resourceLink],
      }),
    );

    // 2. Queued send while streaming forwards extraBlocks to rawEnqueuePrompt
    testState.streamingState = 'streaming';
    const queuedView = renderApp({ prepareSubmit });
    await flush();
    testState.prompt = 'Follow up';
    await clickSubmit(queuedView.container);
    await flush();

    expect(rawEnqueuePrompt).toHaveBeenCalledWith(
      'Follow up (prepared)',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      'Follow up',
      [resourceLink],
      undefined,
      false,
    );

    // 3. Failed-prompt retry re-sends the prepared extraBlocks without
    //    re-running prepareSubmit.
    testState.streamingState = 'idle';
    prepareSubmit.mockClear();
    const firstSend = deferred<void>();
    mockSessionActions.sendPrompt
      .mockReset()
      .mockImplementationOnce(() => {
        // The failed attempt appended this block but never got it admitted.
        testState.blocks = [{ id: 'user-1', kind: 'user', text: 'Retry me' }];
        return firstSend.promise;
      })
      .mockResolvedValueOnce({ stopReason: 'end_turn' });

    const retryView = renderApp({ prepareSubmit });
    await flush();
    testState.prompt = 'Retry me';
    await clickSubmit(retryView.container);
    await act(async () => {
      firstSend.reject(new Error('network fail'));
      await Promise.resolve();
    });
    await flush();

    expect(prepareSubmit).toHaveBeenCalledTimes(1);
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);

    const onRetryFailedPrompt =
      testState.latestMessageListProps?.onRetryFailedPrompt;
    expect(typeof onRetryFailedPrompt).toBe('function');
    await act(async () => {
      onRetryFailedPrompt?.();
    });
    await flush();

    expect(prepareSubmit).toHaveBeenCalledTimes(1);
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
    const [firstCall, retryCall] = mockSessionActions.sendPrompt.mock.calls;
    expect(firstCall[0]).toBe('Retry me (prepared)');
    expect(retryCall[0]).toBe('Retry me (prepared)');
    expect(firstCall[1]).toEqual(
      expect.objectContaining({ extraBlocks: [resourceLink] }),
    );
    expect(retryCall[1]).toEqual(
      expect.objectContaining({ extraBlocks: [resourceLink] }),
    );

    // 4. Extra-blocks-only submission (empty prompt) is admitted
    mockSessionActions.sendPrompt
      .mockReset()
      .mockResolvedValue({ stopReason: 'end_turn' });
    testState.prompt = '   ';
    prepareSubmit.mockImplementationOnce(async () => ({
      prompt: '',
      extraBlocks: [resourceLink],
    }));
    await clickSubmit(retryView.container);
    await flush();
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      '',
      expect.objectContaining({
        extraBlocks: [resourceLink],
      }),
    );
  });

  it('gates /tasks, background-task polling, and environment tasks when backendCapabilities.tasks is false', async () => {
    const toasts: Array<{ tone: string; message: string }> = [];
    const { container } = renderApp({
      backendCapabilities: { tasks: false },
      onToast: (tone, message) => toasts.push({ tone, message }),
    });
    await flush();

    // /tasks is filtered out of slash-command completions
    const commandNames = (testState.latestChatEditorProps?.commands ?? []).map(
      (cmd) => cmd.name,
    );
    expect(commandNames).not.toContain('tasks');
    expect(commandNames).toContain('help');

    // Submitting /tasks manually is blocked and never calls sessionActions.getTasks
    testState.prompt = '/tasks';
    await clickSubmit(container);
    await flush();

    expect(mockSessionActions.getTasks).not.toHaveBeenCalled();
    expect(toasts.some((toast) => toast.tone === 'info')).toBe(true);
  });

  it('forwards custom composerScopeKey while keeping standalone fallback and legacy history isolation', async () => {
    renderApp();
    await flush();
    expect(testState.latestChatEditorProps?.composerScopeKey).toBe(
      'standalone',
    );

    renderApp({ composerScopeKey: '   ' });
    await flush();
    expect(testState.latestChatEditorProps?.composerScopeKey).toBe(
      'standalone',
    );

    renderApp({ composerScopeKey: 'host-pane-alpha' });
    await flush();
    expect(testState.latestChatEditorProps?.composerScopeKey).toBe(
      'host-pane-alpha',
    );
    expect(
      (
        testState.latestChatEditorProps as {
          disableLegacyHistoryFallback?: boolean;
        }
      )?.disableLegacyHistoryFallback,
    ).toBe(true);
  });

  it('exposes read-only getText() on WebShellComposerApi via composerRef and onComposerReady', async () => {
    const composerRef = createRef<WebShellComposerApi>();
    let readyApi: WebShellComposerApi | undefined;

    renderApp({
      composerRef,
      onComposerReady: (api) => {
        readyApi = api;
      },
    });
    await flush();

    testState.prompt = 'draft from composer';
    expect(composerRef.current?.getText()).toBe('draft from composer');
    expect(readyApi?.getText()).toBe('draft from composer');
  });
});
