// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import './test/app-fixture';
import {
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  testState,
  renderApp,
  flush,
  deferred,
} from './test/app-fixture';
import { describe, expect, it } from 'vitest';
import { act } from 'react';

describe('App Welcome optimistic user message', () => {
  it('renders an optimistic user bubble before createSession resolves and clears it on failure', async () => {
    mockConnection.sessionId = undefined;
    const createGate = deferred<{ sessionId: string }>();
    mockSessionActions.createSession.mockImplementationOnce(
      () => createGate.promise,
    );
    renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('hello from welcome');
    });
    await flush();

    const duringCreate = testState.latestMessageListProps?.messages ?? [];
    expect(
      duringCreate.some(
        (m) => m.role === 'user' && m.content === 'hello from welcome',
      ),
    ).toBe(true);

    await act(async () => {
      createGate.reject(new Error('create failed'));
      await flush();
    });

    const afterFailure = testState.latestMessageListProps?.messages ?? [];
    expect(afterFailure.some((m) => m.id === 'pending-welcome-user')).toBe(
      false,
    );
  });

  it('hides the pending welcome bubble when switching to another session mid-create', async () => {
    mockConnection.sessionId = undefined;
    const createGate = deferred<{ sessionId: string }>();
    mockSessionActions.createSession.mockImplementationOnce(
      () => createGate.promise,
    );
    const { rerender } = renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('hello pending');
    });
    await flush();
    expect(
      (testState.latestMessageListProps?.messages ?? []).some(
        (m) => m.id === 'pending-welcome-user',
      ),
    ).toBe(true);

    mockConnection.sessionId = 'existing-other';
    rerender();
    await flush();

    expect(
      (testState.latestMessageListProps?.messages ?? []).some(
        (m) => m.id === 'pending-welcome-user',
      ),
    ).toBe(false);

    createGate.resolve({ sessionId: 'late-created' });
    await flush();
  });

  it('wires first tasks into the standalone welcome editor only while fresh', async () => {
    mockConnection.sessionId = undefined;
    mockWorkspace.capabilities = {
      firstTaskAvailable: true,
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    testState.settings = [
      {
        key: 'ui.hideTips',
        type: 'boolean',
        label: 'Hide tips',
        category: 'UI',
        requiresRestart: false,
        default: false,
        values: { effective: false, user: false },
      },
    ];
    const { rerender } = renderApp({}, undefined, true);
    await flush();
    expect(typeof testState.latestChatEditorProps?.renderFirstTasks).toBe(
      'function',
    );
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      firstTaskAvailable: undefined,
    };
    rerender();
    await flush();
    expect(testState.latestChatEditorProps?.renderFirstTasks).toBeUndefined();
  });
});
