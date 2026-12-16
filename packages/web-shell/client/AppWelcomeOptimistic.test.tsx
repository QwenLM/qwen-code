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
});
