/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { expect, it, vi } from 'vitest';
import * as recent from './hooks/useRecentSession';
import {
  flush,
  mockConnection,
  mockWorkspace,
  renderApp,
} from './test/app-fixture';

it('replaces the live transcript with a single scoped history read until handoff', async () => {
  const { workspaceCwd, sessionId } = mockConnection;
  const target = { workspaceCwd, sessionId };
  const cache = vi.spyOn(recent, 'useRecentSession').mockReturnValue({
    reading: undefined,
    preview: {
      messages: [{ role: 'user', id: 'cached', content: 'cached-only' }],
      position: { folds: new Map() },
    },
  });
  Object.assign(mockConnection, {
    status: 'error',
    sessionContext: { kind: 'workspace', cwd: workspaceCwd },
    retainedWorktree: target,
  });
  const getSessionTranscriptPage = vi.fn().mockResolvedValue({
    v: 1,
    sessionId,
    hasMore: false,
    events: [
      {
        v: 1,
        type: 'session_update',
        data: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'retained-only' },
        },
      },
    ],
  });
  const scoped = {
    ...mockWorkspace.client.workspaceByCwd(),
    getSessionTranscriptPage,
  };
  mockWorkspace.client.workspaceByCwd.mockReturnValue(scoped);
  const { container, rerender } = renderApp(
    {},
    undefined,
    false,
    false,
    undefined,
    true,
  );
  await flush();
  rerender();
  await flush();
  expect(
    container.querySelector('[data-retained-history]')?.textContent,
  ).toContain('retained-only');
  expect(
    container.querySelector('[data-session-preview], [data-testid="messages"]'),
  ).toBeNull();
  expect(mockWorkspace.client.workspaceByCwd).toHaveBeenCalledWith(
    workspaceCwd,
  );
  expect(getSessionTranscriptPage).toHaveBeenCalledExactlyOnceWith(sessionId, {
    direction: 'backward',
    limit: 100,
  });
  expect(mockWorkspace.client.getSessionTranscriptPage).not.toHaveBeenCalled();
  mockConnection.status = 'connecting';
  rerender();
  await flush();
  expect(container.querySelector('[data-retained-history]')).toBeNull();
  expect(
    container.querySelector('[data-session-preview]')?.textContent,
  ).toContain('cached-only');
  expect(container.querySelector('[data-testid="messages"]')).toBeNull();
  cache.mockReturnValue({ reading: undefined, preview: undefined });
  mockConnection.status = 'connected';
  rerender();
  await flush();
  expect(container.querySelector('[data-retained-history]')).toBeNull();
  expect(container.querySelector('[data-session-preview]')).toBeNull();
  expect(container.querySelectorAll('[data-testid="messages"]')).toHaveLength(
    1,
  );
  expect(getSessionTranscriptPage).toHaveBeenCalledTimes(1);
});
