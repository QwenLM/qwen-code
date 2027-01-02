/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { act } from 'react';
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import { expect, it, vi } from 'vitest';
import { markNoticeDispatched } from './daemon/session/actions';
import * as recent from './hooks/useRecentSession';
import {
  flush,
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  renderApp,
  testState,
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

it('keeps the selected workspace across a retained open and manual restore from a different draft', async () => {
  const target = { sessionId: 'session-2', workspaceCwd: '/tmp/project' };
  const sessionContext = { kind: 'workspace', cwd: target.workspaceCwd };
  mockConnection.sessionId = undefined;
  mockConnection.capabilities.features = ['session_worktree_restore_v1'];
  const workspaces = [
    { id: 'primary', cwd: target.workspaceCwd, primary: true, trusted: true },
    { id: 'other', cwd: '/other', primary: false, trusted: true },
  ];
  mockWorkspace.capabilities.workspaces = workspaces;
  const getSessionTranscriptPage = vi.fn().mockResolvedValue({
    ...target,
    events: [],
    hasMore: false,
  });
  const scoped = {
    ...mockWorkspace.client.workspaceByCwd(),
    getSessionTranscriptPage,
  };
  mockWorkspace.client.workspaceByCwd.mockReturnValue(scoped);
  const error = markNoticeDispatched(
    new DaemonHttpError(
      409,
      { code: 'worktree_restore_unavailable', sessionId: target.sessionId },
      'retained',
    ),
  );
  mockSessionActions.loadSession.mockImplementationOnce(async () => {
    Object.assign(mockConnection, {
      ...target,
      sessionContext,
      status: 'error',
      retainedWorktree: target,
    });
    throw error;
  });
  const { container, rerender } = renderApp();
  const header = () =>
    container
      .querySelector('[data-testid="chat-header-workspace"]')
      ?.getAttribute('aria-label');
  await act(async () => testState.latestSidebarOnSelectWorkspace!('/other'));
  expect(testState.latestSidebarSelectedWorkspaceCwd).toBe('/other');
  await act(async () => {
    await expect(
      testState.latestSidebarOnLoadSession!(
        target.sessionId,
        target.workspaceCwd,
      ),
    ).rejects.toBe(error);
  });
  rerender();
  await flush();
  expect(header()).toContain('project');
  expect(getSessionTranscriptPage).toHaveBeenCalledOnce();

  expect(
    container.querySelector('[data-testid="retained-worktree"]'),
  ).toBeNull();
  expect(mockSessionActions.restoreWorktreeSession).not.toHaveBeenCalled();
  mockSessionActions.restoreWorktreeSession.mockRejectedValueOnce(
    new DaemonHttpError(
      409,
      { code: 'worktree_restore_active' },
      'private detail',
    ),
  );
  const lookup = vi.fn().mockResolvedValue({
    sessions: [
      {
        sessionId: target.sessionId,
        workspaceCwd: target.workspaceCwd,
        isArchived: false,
        worktree: {
          path: `${target.workspaceCwd}/.qwen/worktrees/reclaimed`,
          slug: 'reclaimed',
          branch: '',
          worktreeRemoved: { archiveKey: 'archive-key' },
          canRestore: true,
        },
      },
    ],
  });
  Object.assign(mockWorkspace.client, { listWorkspaceSessionsPage: lookup });
  await act(async () => {
    testState.latestChatEditorProps!.onSubmit(
      'draft',
      undefined,
      undefined,
      vi.fn(),
      {
        isCurrentDraft: () => true,
      },
    );
  });
  for (
    let i = 0;
    i < 20 &&
    !container.querySelector('[data-testid="retained-worktree"] button');
    i++
  ) {
    await act(async () => {
      await Promise.resolve();
    });
  }
  expect(lookup).toHaveBeenCalledWith(target.workspaceCwd, {
    cursor: undefined,
  });
  expect(mockSessionActions.restoreWorktreeSession).toHaveBeenCalledOnce();
  const restoredSession = { ...target, restoreStrategy: { kind: 'workspace' } };
  mockSessionActions.restoreWorktreeSession.mockResolvedValueOnce(
    restoredSession,
  );
  mockSessionActions.loadSession.mockImplementationOnce(async () => {
    Object.assign(mockConnection, {
      status: 'connected',
      retainedWorktree: undefined,
    });
  });
  await act(async () =>
    container
      .querySelector<HTMLButtonElement>(
        '[data-testid="retained-worktree"] button',
      )!
      .click(),
  );
  rerender();
  await flush();
  expect(mockSessionActions.loadSession).toHaveBeenLastCalledWith(
    target.sessionId,
    {
      sessionContext,
      workspaceCwd: target.workspaceCwd,
      restoredSession,
    },
  );
  expect(header()).toContain('project');
});
