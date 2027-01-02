// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import {
  flush,
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  renderApp,
  testState,
} from './test/app-fixture';

describe('App queued shell command panel wiring', () => {
  beforeEach(() => {
    testState.renderRealQueuedPromptDisplay = true;
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: ['session_shell_command'],
    } as typeof mockWorkspace.capabilities;
    mockSessionActions.sendShellCommand.mockClear();
    mockSessionActions.sendPrompt.mockClear();
  });

  it('renders queued shell rows and wires per-command delete and edit actions', async () => {
    const onToast = vi.fn();
    const { container, rerender } = renderApp({ language: 'en', onToast });
    await flush();

    act(() => {
      testState.streamingState = 'responding';
      rerender({ language: 'en', onToast });
    });
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('!echo first');
      testState.latestChatEditorProps?.onSubmit('!echo second');
      await Promise.resolve();
    });
    await flush();

    const rows = () =>
      Array.from(
        container.querySelectorAll('[data-web-shell-queued-shell-command]'),
      );
    expect(rows()).toHaveLength(2);
    expect(rows()[0]?.textContent).toContain('echo first');
    expect(
      container.querySelector(
        'button[aria-label="Remove shell command: echo first"]',
      ),
    ).not.toBeNull();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Remove shell command: echo first"]',
        )!
        .click();
      await Promise.resolve();
    });
    expect(rows()).toHaveLength(1);
    expect(rows()[0]?.textContent).toContain('echo second');

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Edit shell command: echo second"]',
        )!
        .click();
      await Promise.resolve();
    });
    expect(rows()).toHaveLength(0);
    expect(testState.chatEditorShellMode).toBe(true);
    expect(testState.prompt).toBe('echo second');
    expect(mockSessionActions.sendShellCommand).not.toHaveBeenCalled();
  });

  it('resubmits an edited multiline queued shell command through /shell', async () => {
    const { container, rerender } = renderApp({ language: 'en' });
    await flush();

    act(() => {
      testState.streamingState = 'responding';
      rerender({ language: 'en' });
    });
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit(
        '!echo first\necho second',
        undefined,
        undefined,
        undefined,
        { shellMode: true },
      );
      await Promise.resolve();
    });
    await flush();

    const rows = () =>
      Array.from(
        container.querySelectorAll('[data-web-shell-queued-shell-command]'),
      );
    expect(rows()).toHaveLength(1);

    await act(async () => {
      rows()[0]!.querySelector<HTMLButtonElement>('button')!.click();
      await Promise.resolve();
    });
    expect(rows()).toHaveLength(0);
    expect(testState.chatEditorShellMode).toBe(true);
    expect(testState.prompt).toBe('echo first\necho second');

    act(() => {
      testState.streamingState = 'idle';
      rerender({ language: 'en' });
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="submit"]')!
        .click();
      await flush();
    });

    expect(mockSessionActions.sendShellCommand).toHaveBeenCalledWith(
      'echo first\necho second',
    );
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });

  it('clears queued shell commands and warns when the runtime stops', async () => {
    const onToast = vi.fn();
    const { container, rerender } = renderApp({ language: 'en', onToast });
    await flush();

    act(() => {
      testState.streamingState = 'responding';
      rerender({ language: 'en', onToast });
    });
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('!echo first');
      await Promise.resolve();
    });
    await flush();

    const rows = () =>
      Array.from(
        container.querySelectorAll('[data-web-shell-queued-shell-command]'),
      );
    expect(rows()).toHaveLength(1);
    onToast.mockClear();

    act(() => {
      mockConnection.runtimeStopped = true;
      rerender({ language: 'en', onToast });
    });
    await flush();

    expect(rows()).toHaveLength(0);
    expect(onToast).toHaveBeenCalledWith(
      'warning',
      '1 queued shell command will not run.',
    );
  });
});
