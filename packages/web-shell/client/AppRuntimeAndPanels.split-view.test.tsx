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
});
