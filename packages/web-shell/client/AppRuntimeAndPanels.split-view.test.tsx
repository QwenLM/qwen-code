// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  testState,
  editorFocus,
  renderApp,
  flush,
} from './test/app-fixture';
import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import {
  DaemonHttpError,
  STANDALONE_SESSIONS_CAPABILITY,
} from '@qwen-code/sdk/daemon';
import {
  loadSplitReturnTarget,
  loadSplitSessions,
  saveSplitSessions,
} from './utils/splitUrl';

// Split View exit semantics and pane-to-chat focus, split out of the oversized
// session-callbacks suite.
describe('App Split View return semantics', () => {
  it('returns to chat when leaving split view entered from the sidebar', async () => {
    const { container } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
        ?.click();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).not.toBeNull();

    editorFocus.mockClear();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-back"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();
    // Split closed; returns directly to chat and focuses the composer rather
    // than detouring through Session Overview.
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).toBeNull();
    expect(container.querySelector('[data-testid="inline-panel"]')).toBeNull();
    expect(editorFocus).toHaveBeenCalled();
  });

  it('returns to chat when leaving split view entered from a sidebar session menu action', async () => {
    const { container } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="add-split-s7"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).not.toBeNull();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-back"]')
        ?.click();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).toBeNull();
    expect(container.querySelector('[data-testid="inline-panel"]')).toBeNull();
  });

  it('returns to Session Overview when leaving split view entered from Session Overview', async () => {
    const { container } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sessions-overview"]',
        )
        ?.click();
      await Promise.resolve();
    });
    expect(
      container
        .querySelector('[data-testid="inline-panel"]')
        ?.getAttribute('aria-label'),
    ).toBe('Session Overview');

    await act(async () => {
      testState.latestSessionOverviewProps?.onOpenSplit?.(['s1', 's2']);
      await Promise.resolve();
    });
    await flush();
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).not.toBeNull();

    editorFocus.mockClear();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-back"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).toBeNull();
    const panel = container.querySelector('[data-testid="inline-panel"]');
    expect(panel).not.toBeNull();
    expect(panel?.getAttribute('aria-label')).toBe('Session Overview');
    expect(editorFocus).not.toHaveBeenCalled();
  });

  it('returns to Session Overview when leaving split view entered from a ?split= URL', async () => {
    window.history.pushState({}, '', '/?split=s1,s2');
    const { container } = renderApp();
    await flush();
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).not.toBeNull();

    editorFocus.mockClear();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-back"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).toBeNull();
    const panel = container.querySelector('[data-testid="inline-panel"]');
    expect(panel).not.toBeNull();
    expect(panel?.getAttribute('aria-label')).toBe('Session Overview');
    expect(editorFocus).not.toHaveBeenCalled();
  });

  it('preserves the chat return target across a persisted split reload', async () => {
    const first = renderApp();
    await flush();
    await act(async () => {
      first.container
        .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();
    first.unmount();

    const second = renderApp();
    await flush();
    expect(
      second.container.querySelector('[data-testid="split-view-page"]'),
    ).not.toBeNull();
    await act(async () => {
      second.container
        .querySelector<HTMLButtonElement>('[data-testid="split-back"]')
        ?.click();
      await Promise.resolve();
    });
    expect(
      second.container.querySelector('[data-testid="split-view-page"]'),
    ).toBeNull();
    expect(
      second.container.querySelector('[data-testid="inline-panel"]'),
    ).toBeNull();
  });

  it('focuses a split pane session in single-chat view preserving workspaceCwd', async () => {
    const { container } = renderApp();
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();
    mockSessionActions.loadSession.mockClear();

    await act(async () => {
      testState.latestSplitViewProps?.onOpenSessionInChat?.('s2', '/ws-other');
      await Promise.resolve();
    });
    await flush();

    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).toBeNull();
    expect(container.querySelector('[data-testid="inline-panel"]')).toBeNull();
    expect(loadSplitSessions()).toEqual([]);
    expect(mockSessionActions.loadSession).toHaveBeenCalledWith(
      's2',
      expect.objectContaining({
        workspaceCwd: '/ws-other',
        sessionContext: { kind: 'workspace', cwd: '/ws-other' },
      }),
    );
  });

  it('focuses the already-attached main session from split view without reloading it', async () => {
    mockConnection.status = 'connected';
    mockConnection.sessionId = 's1';
    mockConnection.workspaceCwd = '/tmp/project';
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
    const { container } = renderApp();
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();
    mockSessionActions.loadSession.mockClear();

    await act(async () => {
      testState.latestSplitViewProps?.onOpenSessionInChat?.(
        's1',
        '/tmp/project',
      );
      await Promise.resolve();
    });
    await flush();

    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).toBeNull();
    expect(mockSessionActions.loadSession).not.toHaveBeenCalled();
  });

  it('reuses the outer connection for a live-workspace pane instead of reloading it', async () => {
    // A registered live workspace must travel as { kind: 'live' }: the reuse
    // guard compares session-context kinds, so sending the workspace shape
    // would force a transcript reload and reset the composer.
    mockWorkspace.capabilities = {
      features: [],
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
        {
          id: 'live-1',
          cwd: '/live-ws',
          kind: 'live',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    mockConnection.status = 'connected';
    mockConnection.sessionId = 'live-s1';
    mockConnection.workspaceCwd = '/live-ws';
    mockConnection.sessionContext = { kind: 'live' };
    const { container } = renderApp();
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();
    mockSessionActions.loadSession.mockClear();

    await act(async () => {
      testState.latestSplitViewProps?.onOpenSessionInChat?.(
        'live-s1',
        '/live-ws',
      );
      await Promise.resolve();
    });
    await flush();

    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).toBeNull();
    expect(mockSessionActions.loadSession).not.toHaveBeenCalled();
  });

  it('clears persisted split view and exits when the only split pane is deleted from the sidebar', async () => {
    mockConnection.status = 'connected';
    mockConnection.sessionId = 'session-1';
    mockConnection.workspaceCwd = '/tmp/project';
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
    const first = renderApp();
    await flush();

    await act(async () => {
      first.container
        .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();
    expect(loadSplitSessions()).toEqual(['session-1']);

    await act(async () => {
      first.container
        .querySelector<HTMLButtonElement>('[data-testid="delete-session"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();

    expect(loadSplitSessions()).toEqual([]);
    expect(
      first.container.querySelector('[data-testid="split-view-page"]'),
    ).toBeNull();
    first.unmount();

    // Refreshing after deletion must not re-open Split View for the deleted session.
    const second = renderApp();
    await flush();
    expect(
      second.container.querySelector('[data-testid="split-view-page"]'),
    ).toBeNull();
  });

  it('prunes only the deleted session when other split panes remain', async () => {
    saveSplitSessions(['session-1', 'session-2']);
    const { container } = renderApp();
    await flush();
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).not.toBeNull();
    expect(loadSplitSessions()).toEqual(['session-1', 'session-2']);

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="delete-session"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();

    expect(loadSplitSessions()).toEqual(['session-2']);
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).not.toBeNull();
    expect(testState.latestSplitViewProps?.sessionIds).toEqual(['session-2']);
  });

  it('clears persisted split storage when a session is deleted from Session Overview outside Split View', async () => {
    const { container } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sessions-overview"]',
        )
        ?.click();
      await Promise.resolve();
    });
    saveSplitSessions(['s-deleted']);
    expect(loadSplitSessions()).toEqual(['s-deleted']);

    await act(async () => {
      testState.latestSessionOverviewProps?.onSessionsDeleted?.(['s-deleted']);
      await Promise.resolve();
    });
    await flush();

    expect(loadSplitSessions()).toEqual([]);
  });

  it('notifies onSplitSessionIdsChange with [] when deleting the last uncontrolled split pane', async () => {
    const onSplitSessionIdsChange = vi.fn();
    mockConnection.status = 'connected';
    mockConnection.sessionId = 'session-1';
    mockConnection.workspaceCwd = '/tmp/project';
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
    const { container } = renderApp({ onSplitSessionIdsChange });
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();
    expect(loadSplitSessions()).toEqual(['session-1']);
    onSplitSessionIdsChange.mockClear();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="delete-session"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();

    expect(loadSplitSessions()).toEqual([]);
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).toBeNull();
    expect(onSplitSessionIdsChange).toHaveBeenCalledTimes(1);
    expect(onSplitSessionIdsChange).toHaveBeenCalledWith([]);
  });

  it('preserves the sessions return target when a pane is deleted during pending split classification', async () => {
    const pendingResolvers: Array<(err: unknown) => void> = [];
    mockWorkspace.capabilities = {
      features: [STANDALONE_SESSIONS_CAPABILITY],
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
      ],
    } as typeof mockWorkspace.capabilities;
    mockWorkspace.client.getStandaloneSession.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          pendingResolvers.push(reject);
        }),
    );

    const { container } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sessions-overview"]',
        )
        ?.click();
      await Promise.resolve();
    });
    expect(
      container
        .querySelector('[data-testid="inline-panel"]')
        ?.getAttribute('aria-label'),
    ).toBe('Session Overview');

    const overviewOnSessionsDeleted =
      testState.latestSessionOverviewProps?.onSessionsDeleted;
    await act(async () => {
      testState.latestSessionOverviewProps?.onOpenSplit?.(['s1', 's2']);
      await Promise.resolve();
    });
    // Initial classification for ['s1', 's2'] is still pending.
    expect(pendingResolvers).toHaveLength(2);
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).toBeNull();

    // Delete s1 while classification is in flight; relaunch for ['s2'] must
    // preserve 'sessions' as the return target rather than deriving 'chat'.
    await act(async () => {
      overviewOnSessionsDeleted?.(['s1']);
      await Promise.resolve();
    });

    const notFound = new DaemonHttpError(
      404,
      { code: 'standalone_session_not_found' },
      'not found',
    );
    await act(async () => {
      for (const reject of pendingResolvers) reject(notFound);
      await Promise.resolve();
    });
    await flush();

    expect(loadSplitSessions()).toEqual(['s2']);
    expect(loadSplitReturnTarget()).toBe('sessions');
  });

  it('does not reopen a split view cancelled by navigation when one of its sessions finishes deleting', async () => {
    const pendingResolvers: Array<(err: unknown) => void> = [];
    mockWorkspace.capabilities = {
      features: [STANDALONE_SESSIONS_CAPABILITY],
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
      ],
    } as typeof mockWorkspace.capabilities;
    mockWorkspace.client.getStandaloneSession.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          pendingResolvers.push(reject);
        }),
    );

    const { container } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sessions-overview"]',
        )
        ?.click();
      await Promise.resolve();
    });

    const overviewOnSessionsDeleted =
      testState.latestSessionOverviewProps?.onSessionsDeleted;
    await act(async () => {
      testState.latestSessionOverviewProps?.onOpenSplit?.(['s1', 's2']);
      await Promise.resolve();
    });
    expect(pendingResolvers).toHaveLength(2);

    // User navigates away (opening Session Overview again bumps classification generation).
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sessions-overview"]',
        )
        ?.click();
      await Promise.resolve();
    });

    // Deletion of s1 completes after the user cancelled the split open.
    await act(async () => {
      overviewOnSessionsDeleted?.(['s1']);
      await Promise.resolve();
    });

    const notFound = new DaemonHttpError(
      404,
      { code: 'standalone_session_not_found' },
      'not found',
    );
    await act(async () => {
      for (const reject of pendingResolvers) reject(notFound);
      await Promise.resolve();
    });
    await flush();

    // Must remain on Session Overview, never reopening Split View for ['s2'].
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).toBeNull();
    expect(
      container
        .querySelector('[data-testid="inline-panel"]')
        ?.getAttribute('aria-label'),
    ).toBe('Session Overview');
    expect(pendingResolvers).toHaveLength(2);
  });

  it('does not cancel a newer pending split open when the last old pane is deleted (uncontrolled)', async () => {
    const notFound = new DaemonHttpError(
      404,
      { code: 'standalone_session_not_found' },
      'not found',
    );
    let rejectPendingS2: ((err: unknown) => void) | undefined;
    mockWorkspace.capabilities = {
      features: [STANDALONE_SESSIONS_CAPABILITY],
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
      ],
    } as typeof mockWorkspace.capabilities;
    mockWorkspace.client.getStandaloneSession.mockImplementation(
      (sessionId: string) => {
        if (sessionId === 's2') {
          return new Promise((_resolve, reject) => {
            rejectPendingS2 = reject;
          });
        }
        return Promise.reject(notFound);
      },
    );
    mockConnection.status = 'connected';
    mockConnection.sessionId = 'other-session';
    mockConnection.workspaceCwd = '/tmp/project';
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
    saveSplitSessions(['session-1']);

    const { container } = renderApp();
    await flush();
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).not.toBeNull();
    expect(testState.latestSplitViewProps?.sessionIds).toEqual(['session-1']);

    // Grab Session Overview's onOpenSplit callback, re-enter split ['session-1'],
    // then start opening ['s2'] while Split View is currently showing ['session-1'].
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sessions-overview"]',
        )
        ?.click();
      await Promise.resolve();
    });
    const overviewOpenSplit = testState.latestSessionOverviewProps?.onOpenSplit;
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).not.toBeNull();
    expect(testState.latestSplitViewProps?.sessionIds).toEqual(['session-1']);

    await act(async () => {
      overviewOpenSplit?.(['s2']);
      await Promise.resolve();
    });
    expect(rejectPendingS2).toBeDefined();

    // Delete 'session-1' while ['s2'] is classifying.
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="delete-session"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();

    // Now finish classifying 's2': Split View must open ['s2'], not exit.
    await act(async () => {
      rejectPendingS2!(notFound);
      await Promise.resolve();
    });
    await flush();

    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).not.toBeNull();
    expect(testState.latestSplitViewProps?.sessionIds).toEqual(['s2']);
    expect(loadSplitSessions()).toEqual(['s2']);
  });

  it('exits and flushes deferred deletion cleanup when the newer uncontrolled split classification fails with 503', async () => {
    const notFound = new DaemonHttpError(
      404,
      { code: 'standalone_session_not_found' },
      'not found',
    );
    const unavailable = new DaemonHttpError(
      503,
      { code: 'service_unavailable' },
      'unavailable',
    );
    let rejectPendingS2: ((err: unknown) => void) | undefined;
    mockWorkspace.capabilities = {
      features: [STANDALONE_SESSIONS_CAPABILITY],
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
      ],
    } as typeof mockWorkspace.capabilities;
    mockWorkspace.client.getStandaloneSession.mockImplementation(
      (sessionId: string) => {
        if (sessionId === 's2') {
          return new Promise((_resolve, reject) => {
            rejectPendingS2 = reject;
          });
        }
        return Promise.reject(notFound);
      },
    );
    mockConnection.status = 'connected';
    mockConnection.sessionId = 'other-session';
    mockConnection.workspaceCwd = '/tmp/project';
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
    saveSplitSessions(['session-1']);

    const onSplitSessionIdsChange = vi.fn();
    const { container } = renderApp({ onSplitSessionIdsChange });
    await flush();
    expect(testState.latestSplitViewProps?.sessionIds).toEqual(['session-1']);

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sessions-overview"]',
        )
        ?.click();
      await Promise.resolve();
    });
    const overviewOpenSplit = testState.latestSessionOverviewProps?.onOpenSplit;
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();
    onSplitSessionIdsChange.mockClear();

    await act(async () => {
      overviewOpenSplit?.(['s2']);
      await Promise.resolve();
    });
    expect(rejectPendingS2).toBeDefined();

    // Delete 'session-1' while ['s2'] is still classifying; cleanup is deferred.
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="delete-session"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();
    expect(onSplitSessionIdsChange).not.toHaveBeenCalled();

    // Now ['s2'] fails with 503: deferred cleanup must flush so Split View
    // stays exited, storage is empty, host learns [], and re-entering Split
    // View never resurrects the deleted 'session-1'.
    await act(async () => {
      rejectPendingS2!(unavailable);
      await Promise.resolve();
    });
    await flush();

    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).toBeNull();
    expect(loadSplitSessions()).toEqual([]);
    expect(onSplitSessionIdsChange).toHaveBeenCalledWith([]);

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();
    expect(testState.latestSplitViewProps?.sessionIds).toEqual([
      'other-session',
    ]);
  });

  it('does not cancel or overwrite a controlled pending split open when the last old pane is deleted', async () => {
    const notFound = new DaemonHttpError(
      404,
      { code: 'standalone_session_not_found' },
      'not found',
    );
    let rejectPendingS2: ((err: unknown) => void) | undefined;
    mockWorkspace.capabilities = {
      features: [STANDALONE_SESSIONS_CAPABILITY],
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
      ],
    } as typeof mockWorkspace.capabilities;
    mockWorkspace.client.getStandaloneSession.mockImplementation(
      (sessionId: string) => {
        if (sessionId === 's2') {
          return new Promise((_resolve, reject) => {
            rejectPendingS2 = reject;
          });
        }
        return Promise.reject(notFound);
      },
    );
    mockConnection.status = 'connected';
    mockConnection.sessionId = 'other-session';
    mockConnection.workspaceCwd = '/tmp/project';
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };

    const onSplitSessionIdsChange = vi.fn();
    const { container, rerender } = renderApp({
      splitSessionIds: ['session-1'],
      onSplitSessionIdsChange,
    });
    await flush();
    expect(testState.latestSplitViewProps?.sessionIds).toEqual(['session-1']);
    onSplitSessionIdsChange.mockClear();

    // Host switches controlled split prop to ['s2'] (stays pending).
    rerender({
      splitSessionIds: ['s2'],
      onSplitSessionIdsChange,
    });
    await flush();
    expect(rejectPendingS2).toBeDefined();

    // Delete 'session-1' while ['s2'] is still classifying.
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="delete-session"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();

    // Host must NOT be told to clear its newer ['s2'] request.
    expect(onSplitSessionIdsChange).not.toHaveBeenCalled();

    // Resolve 's2' classification: Split View transitions cleanly to ['s2'].
    await act(async () => {
      rejectPendingS2!(notFound);
      await Promise.resolve();
    });
    await flush();

    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).not.toBeNull();
    expect(testState.latestSplitViewProps?.sessionIds).toEqual(['s2']);
    expect(onSplitSessionIdsChange).not.toHaveBeenCalled();
  });
});
