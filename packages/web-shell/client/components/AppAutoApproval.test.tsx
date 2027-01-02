// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { expect, it } from 'vitest';
import {
  flush,
  mockConnection,
  mockSessionActions,
  mockStore,
  renderApp,
  testState,
} from '../test/app-fixture';

it.each([false, true])(
  'dispatches one notice per entry to Auto (attached: %s)',
  async (attached) => {
    if (!attached) mockConnection.sessionId = '';
    mockSessionActions.setApprovalMode.mockImplementation(
      async (mode: string) => ({ mode }),
    );
    renderApp();
    await flush();
    const select = async (mode: string, count: number) => {
      await act(async () =>
        testState.latestChatEditorProps!.onSelectMode!(mode),
      );
      await flush();
      const calls: [
        { type: string; text?: string; clearActiveText?: boolean }[],
      ][] = mockStore.dispatch.mock.calls;
      const notices = calls
        .flatMap(([events]) => events)
        .filter(
          (event) =>
            event.type === 'status' &&
            event.text?.startsWith('Auto mode enabled.'),
        );
      expect(notices).toHaveLength(count);
      expect(notices.every((event) => event.clearActiveText === false)).toBe(
        true,
      );
    };
    await select('auto', 1);
    await select('auto', 1);
    await select('default', 1);
    await select('auto', 2);
    expect(mockSessionActions.setApprovalMode).toHaveBeenCalledTimes(
      attached ? 4 : 0,
    );
  },
);

it.each([false, true])(
  'does not re-announce Auto when leaving plan mode (attached: %s)',
  async (attached) => {
    if (!attached) mockConnection.sessionId = '';
    mockSessionActions.setApprovalMode.mockImplementation(
      async (mode: string, options?: { planMode?: boolean }) => ({
        mode: options?.planMode ? 'plan' : mode,
        ...(options?.planMode ? { planExecutionMode: mode } : {}),
      }),
    );
    renderApp();
    await flush();
    const notices = () =>
      (mockStore.dispatch.mock.calls as [{ type: string; text?: string }[]][])
        .flatMap(([events]) => events)
        .filter(
          (event) =>
            event.type === 'status' &&
            event.text?.startsWith('Auto mode enabled.'),
        );
    await act(async () =>
      testState.latestChatEditorProps!.onSelectMode!('auto'),
    );
    await flush();
    expect(notices()).toHaveLength(1);
    expect(testState.latestChatEditorProps!.onTogglePlan).toBeTypeOf(
      'function',
    );
    await act(async () => testState.latestChatEditorProps!.onTogglePlan!());
    await flush();
    expect(notices()).toHaveLength(1);
    await act(async () => testState.latestChatEditorProps!.onTogglePlan!());
    await flush();
    expect(notices()).toHaveLength(1);
  },
);

it.each([false, true])(
  'announces Auto when leaving plan mode after choosing Auto in plan (attached: %s)',
  async (attached) => {
    if (!attached) mockConnection.sessionId = '';
    mockSessionActions.setApprovalMode.mockImplementation(
      async (mode: string, options?: { planMode?: boolean }) => ({
        mode: options?.planMode ? 'plan' : mode,
        ...(options?.planMode ? { planExecutionMode: mode } : {}),
      }),
    );
    renderApp();
    await flush();
    const notices = () =>
      (mockStore.dispatch.mock.calls as [{ type: string; text?: string }[]][])
        .flatMap(([events]) => events)
        .filter(
          (event) =>
            event.type === 'status' &&
            event.text?.startsWith('Auto mode enabled.'),
        );
    await act(async () => testState.latestChatEditorProps!.onTogglePlan!());
    await flush();
    expect(notices()).toHaveLength(0);
    await act(async () =>
      testState.latestChatEditorProps!.onSelectMode!('auto'),
    );
    await flush();
    expect(notices()).toHaveLength(0);
    await act(async () => testState.latestChatEditorProps!.onTogglePlan!());
    await flush();
    expect(notices()).toHaveLength(1);
  },
);
