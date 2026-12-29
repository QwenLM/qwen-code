// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { getSessionCatalogStore } from './session-catalog/session-catalog-store';
import {
  flush,
  mockConnection,
  mockUseWorkspaceSessionLiveState,
  mockWorkspace,
  renderApp,
  testState,
} from './test/app-fixture';

function liveSession(hasRunningBackgroundTasks: boolean) {
  return {
    sessionId: 'session-1',
    clientCount: 1,
    hasActivePrompt: true,
    hasRunningBackgroundTasks,
    isWaitingForPermission: false,
    isWaitingForUserQuestion: false,
  };
}

describe('App background task cold-start signal', () => {
  it('passes the session status hasRunningBackgroundTasks flag to useBackgroundTasks', async () => {
    mockWorkspace.client.sessionStatus.mockResolvedValue({
      workspaceCwd: '/tmp/project',
      hasRunningBackgroundTasks: true,
    });

    renderApp();
    await flush();

    await vi.waitFor(() => {
      expect(testState.latestHasRunningBackgroundTasks).toBe(true);
    });
  });

  it('prefers live session state over the session summary flag', async () => {
    const store = getSessionCatalogStore(mockWorkspace.client);
    mockWorkspace.client.sessionStatus.mockResolvedValue({
      workspaceCwd: '/tmp/project',
      hasRunningBackgroundTasks: false,
    });
    act(() => {
      store.applyLiveState('/tmp/project', [liveSession(true)]);
    });

    renderApp();
    await flush();
    expect(testState.latestHasRunningBackgroundTasks).toBe(true);

    act(() => {
      store.applyLiveState('/tmp/project', []);
    });
  });

  it('wakes when the live flag arrives after mount through the store revision subscription', async () => {
    const store = getSessionCatalogStore(mockWorkspace.client);
    mockWorkspace.client.sessionStatus.mockResolvedValue({
      workspaceCwd: '/tmp/project',
      hasRunningBackgroundTasks: false,
    });

    renderApp();
    await flush();
    expect(testState.latestHasRunningBackgroundTasks).toBe(false);

    await act(async () => {
      store.applyLiveState('/tmp/project', [liveSession(true)]);
    });
    await flush();
    await vi.waitFor(() => {
      expect(testState.latestHasRunningBackgroundTasks).toBe(true);
    });

    await act(async () => {
      store.applyLiveState('/tmp/project', [liveSession(false)]);
    });
    await flush();
    await vi.waitFor(() => {
      expect(testState.latestHasRunningBackgroundTasks).toBe(false);
    });

    act(() => {
      store.applyLiveState('/tmp/project', []);
    });
  });

  it('reads and follows the live background flag across trusted live workspaces when the active prompt workspace is ambiguous', async () => {
    const store = getSessionCatalogStore(mockWorkspace.client);
    mockConnection.sessionContext = { kind: 'live' };
    mockConnection.workspaceCwd = undefined;
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      workspaces: [
        {
          id: 'live-a',
          cwd: '/tmp/live-a',
          primary: false,
          trusted: true,
          kind: 'live',
        },
        {
          id: 'live-b',
          cwd: '/tmp/live-b',
          primary: false,
          trusted: true,
          kind: 'live',
        },
      ],
    };
    mockWorkspace.client.sessionStatus.mockResolvedValue({
      workspaceCwd: '/tmp/live-b',
      hasRunningBackgroundTasks: true,
    });
    act(() => {
      store.applyLiveState('/tmp/live-b', [liveSession(false)]);
    });

    renderApp();
    await flush();
    expect(testState.latestHasRunningBackgroundTasks).toBe(false);

    await act(async () => {
      store.applyLiveState('/tmp/live-b', [liveSession(true)]);
    });
    await flush();
    await vi.waitFor(() => {
      expect(testState.latestHasRunningBackgroundTasks).toBe(true);
    });

    act(() => {
      store.applyLiveState('/tmp/live-b', []);
    });
  });

  it('polls trusted Live workspaces from the App live-state owner when the sidebar is enabled', async () => {
    mockConnection.sessionContext = { kind: 'live' };
    mockConnection.workspaceCwd = undefined;
    mockConnection.capabilities.features = ['workspace_session_live_state'];
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      workspaces: [
        {
          id: 'live-a',
          cwd: '/tmp/live-a',
          primary: false,
          trusted: true,
          kind: 'live',
        },
        {
          id: 'live-b',
          cwd: '/tmp/live-b',
          primary: false,
          trusted: true,
          kind: 'live',
        },
      ],
    };
    mockWorkspace.client.sessionStatus.mockResolvedValue({
      workspaceCwd: '/tmp/live-b',
      hasRunningBackgroundTasks: false,
    });

    renderApp();
    await flush();

    expect(mockUseWorkspaceSessionLiveState).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        enabled: true,
        workspaceCwds: ['/tmp/live-a', '/tmp/live-b'],
      }),
    );
  });

  it('lets a live false flag override a stale summary true flag', async () => {
    const store = getSessionCatalogStore(mockWorkspace.client);
    mockWorkspace.client.sessionStatus.mockResolvedValue({
      workspaceCwd: '/tmp/project',
      hasRunningBackgroundTasks: true,
    });
    act(() => {
      store.applyLiveState('/tmp/project', [liveSession(false)]);
    });

    renderApp();
    await flush();
    expect(testState.latestHasRunningBackgroundTasks).toBe(false);

    act(() => {
      store.applyLiveState('/tmp/project', []);
    });
  });

  it('falls back to the session summary when a live row omits hasRunningBackgroundTasks', async () => {
    const store = getSessionCatalogStore(mockWorkspace.client);
    mockWorkspace.client.sessionStatus.mockResolvedValue({
      workspaceCwd: '/tmp/project',
      hasRunningBackgroundTasks: true,
    });
    act(() => {
      store.applyLiveState('/tmp/project', [
        { ...liveSession(true), hasRunningBackgroundTasks: undefined },
      ]);
    });

    renderApp();
    await flush();
    expect(testState.latestHasRunningBackgroundTasks).toBe(true);

    act(() => {
      store.applyLiveState('/tmp/project', []);
    });
  });
});
