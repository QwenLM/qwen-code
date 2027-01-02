// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { act, createRef, type ReactElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import {
  clickSubmit,
  flush,
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  mockWorkspaceActions,
  renderApp,
  testState,
} from './test/app-fixture';
import * as sidebarModule from './components/sidebar/WebShellSidebar';
import type { WebShellApi } from './App';
const ws = (id: string, cwd: string, primary: boolean) => ({
  id,
  cwd,
  primary,
  trusted: true,
});
const PRIMARY = ws('primary', '/tmp/project', true);
const SECONDARY = ws('secondary', '/work/secondary', false);
function draftContext(): void {
  mockConnection.sessionId = undefined;
  mockConnection.workspaceCwd = '/tmp/project';
  mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
}
function setFeatures(features: string[], workspaces: unknown[]): void {
  mockWorkspace.capabilities = {
    ...mockWorkspace.capabilities,
    features,
    workspaces,
  } as typeof mockWorkspace.capabilities;
}
async function openSettings(container: HTMLElement): Promise<void> {
  await act(async () =>
    container
      .querySelector<HTMLButtonElement>('[data-testid="open-sidebar-settings"]')
      ?.click(),
  );
  await flush();
}
function captureGuard(): { action?: () => void; cancel?: () => void } {
  const captured: { action?: () => void; cancel?: () => void } = {};
  act(() =>
    testState.latestSettingsRegisterCloseGuard?.((action, cancel) => {
      captured.action = action;
      captured.cancel = cancel;
    }),
  );
  return captured;
}
const paletteCwd = () => testState.latestCommandPalette?.selectedWorkspaceCwd;
const persistedPaneIds = (): string[] => {
  const stored = JSON.parse(
    window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
      '{}',
  );
  return (stored['/tmp/project\0session-1']?.tabs ?? []).map(
    (tab: { id: string }) => tab.id,
  );
};
const controlledSidebar = () => ({
  primaryNav: {
    items: ['newTask'] as const,
    customItems: [
      {
        id: 'alpha',
        label: 'Alpha',
        icon: <span>A</span>,
        panelKey: 'alpha-panel',
        renderContent: () => <div data-testid="custom-alpha" />,
      },
      {
        id: 'beta',
        label: 'Beta',
        icon: <span>B</span>,
        panelKey: 'beta-panel',
        renderContent: () => <div data-testid="custom-beta" />,
      },
    ],
  },
});
const openArtifacts = async (container: HTMLElement): Promise<void> => {
  await act(async () => {
    container
      .querySelector<HTMLButtonElement>(
        '[data-testid="open-artifacts-library"]',
      )
      ?.click();
    await Promise.resolve();
  });
  await flush();
};
describe('App settings leave-guard regressions', () => {
  it('guards draft workspace switches from the command palette', async () => {
    draftContext();
    setFeatures([], [PRIMARY, SECONDARY]);
    const { container } = renderApp();
    await flush();
    await openSettings(container);
    const guard = captureGuard();
    await act(async () =>
      testState.latestCommandPalette?.onSelectWorkspace?.(undefined),
    );
    expect(guard.action).toBeUndefined();
    await act(async () =>
      testState.latestCommandPalette?.onSelectWorkspace?.('/work/secondary'),
    );
    expect(guard.action).toBeDefined();
    expect(paletteCwd()).toBe('/tmp/project');
    await act(async () => guard.cancel?.());
    expect(paletteCwd()).toBe('/tmp/project');
    const standaloneGuard = captureGuard();
    await act(async () => {
      await testState.latestChatEditorProps?.onSelectStandaloneTarget?.();
      await Promise.resolve();
    });
    expect(standaloneGuard.action).toBeDefined();
    expect(testState.latestChatEditorProps?.selectedWorkspaceCwd).toBe(
      '/tmp/project',
    );
    await act(async () => standaloneGuard.cancel?.());
    expect(testState.latestChatEditorProps?.selectedWorkspaceCwd).toBe(
      '/tmp/project',
    );
  });
  it('guards adding a workspace while Settings is open without a session', async () => {
    draftContext();
    setFeatures(['dynamic_workspace_registration'], [PRIMARY]);
    const added = ws('payments', '/tmp/payments', false);
    mockWorkspaceActions.addWorkspace.mockResolvedValue(added);
    mockWorkspace.refreshCapabilities.mockResolvedValue({
      ...mockWorkspace.capabilities,
      workspaces: [...mockWorkspace.capabilities.workspaces, added],
    });
    const { container } = renderApp();
    await flush();
    await openSettings(container);
    const guard = captureGuard();
    act(() => testState.latestChatEditorProps?.onOpenExistingWorkspace?.());
    let adding!: Promise<void>;
    await act(async () => {
      adding = testState.latestAddWorkspaceDialogProps!.onAdd(
        '/tmp/payments',
        true,
      );
      await Promise.resolve();
    });
    expect(guard.action).toBeDefined();
    expect(paletteCwd()).toBe('/tmp/project');
    await act(async () => {
      guard.cancel?.();
      await adding;
    });
    expect(paletteCwd()).toBe('/tmp/project');
  });
  it('guards a scratch-workspace retry switch while Settings is open', async () => {
    draftContext();
    setFeatures(['scratch_workspace_registration'], [PRIMARY]);
    const scratch = ws('scratch', '/managed/scratch', false);
    mockWorkspaceActions.addScratchWorkspace.mockResolvedValue({
      ...scratch,
      persisted: false,
    });
    mockWorkspace.refreshCapabilities.mockResolvedValueOnce(undefined);
    const { container } = renderApp();
    await flush();
    await openSettings(container);
    const guard = captureGuard();
    await act(async () => {
      testState.latestChatEditorProps?.onCreateScratchWorkspace?.();
      await vi.waitFor(() =>
        expect(mockWorkspace.refreshCapabilities).toHaveBeenCalledOnce(),
      );
    });
    await flush();
    mockWorkspace.refreshCapabilities.mockResolvedValue({
      ...mockWorkspace.capabilities,
      workspaces: [PRIMARY, scratch],
    });
    const refresh = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent === 'Refresh workspace list',
    );
    expect(refresh).toBeDefined();
    await act(async () => {
      refresh!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(guard.action).toBeDefined();
    expect(paletteCwd()).toBe('/tmp/project');
    await act(async () => guard.cancel?.());
    expect(paletteCwd()).toBe('/tmp/project');
  });
  it('silences a cancelled autofix start and disarms its title after a failed create', async () => {
    draftContext();
    setFeatures(['autofix_pr_watches'], [PRIMARY]);
    const toasts: string[] = [];
    const { container } = renderApp({ onToast: (_t, m) => toasts.push(m) });
    await flush();
    await openSettings(container);
    let guard = captureGuard();
    const start = (sessionTitle: string) =>
      testState.autofixCtx!.startInNewSession!({
        prompt: '/autofix-pr https://github.com/o/r/pull/42',
        workspaceCwd: '/tmp/project',
        sessionTitle,
      });
    let pending!: Promise<void>;
    await act(async () => {
      pending = start('Autofix PR #42');
      await Promise.resolve();
    });
    expect(guard.action).toBeDefined();
    await act(async () => {
      guard.cancel?.();
      await pending;
    });
    expect(toasts).toEqual([]);
    expect(mockSessionActions.createSession).not.toHaveBeenCalled();
    guard = captureGuard();
    let inSession!: Promise<void>;
    await act(async () => {
      inSession = testState.autofixCtx!.startInSession!({
        prompt: '/autofix-pr https://github.com/o/r/pull/42',
        sessionId: 'session-1',
        workspaceCwd: '/tmp/project',
        surfaceFailure: true,
      });
      await Promise.resolve();
    });
    expect(guard.action).toBeDefined();
    await act(async () => {
      guard.cancel?.();
      await inSession;
    });
    expect(toasts).toEqual([]);
    expect(mockSessionActions.loadSession).not.toHaveBeenCalled();
    guard = captureGuard();
    mockSessionActions.clearSession.mockRejectedValueOnce(
      new Error('clear failed'),
    );
    await act(async () => {
      pending = start('Autofix PR #42');
      await Promise.resolve();
    });
    await act(async () => {
      guard.action?.();
      await pending;
    });
    mockSessionActions.createSession.mockResolvedValue({
      sessionId: 'ordinary-session',
    });
    mockSessionActions.renameSession.mockClear();
    testState.prompt = 'ordinary question';
    await clickSubmit(container);
    await flush();
    expect(mockSessionActions.renameSession).not.toHaveBeenCalledWith(
      'Autofix PR #42',
    );
  });
  it('withdraws a queued split when the host clears the panes', async () => {
    const { container, rerender } = renderApp({ splitSessionIds: [] });
    await openSettings(container);
    const guard = Object.assign(vi.fn(), { withdraw: vi.fn() });
    testState.latestSettingsRegisterCloseGuard?.(guard);
    rerender({ splitSessionIds: ['pane-session'] });
    await flush();
    expect(guard).toHaveBeenCalledOnce();
    rerender({ splitSessionIds: [] });
    expect(guard.withdraw).toHaveBeenCalledWith(guard.mock.calls[0][0]);
  });
  it('applies the confirmed route instead of rearming a deferred controlled split', async () => {
    mockConnection.sessionId = 'session-1';
    mockConnection.workspaceCwd = '/tmp/project';
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
    setFeatures(['workspace_artifact_library'], [PRIMARY]);
    const onChange = vi.fn();
    window.history.replaceState(null, '', '/settings?category=Model');
    try {
      const { container, rerender } = renderApp(
        { splitSessionIds: [], onSplitSessionIdsChange: onChange },
        undefined,
        false,
        true,
      );
      await flush();
      const guard = captureGuard();
      rerender({
        splitSessionIds: ['s1', 's2'],
        onSplitSessionIdsChange: onChange,
      });
      await flush();
      expect(guard.action).toBeDefined();
      window.history.pushState(null, '', '/artifacts');
      act(() => window.dispatchEvent(new PopStateEvent('popstate')));
      await flush();
      await act(async () => guard.action?.());
      await flush();
      expect(window.location.pathname).toBe('/artifacts');
      expect(
        container.querySelector('[data-testid="split-view-mock"]'),
      ).toBeNull();
      expect(onChange).not.toHaveBeenCalled();
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });
  it('keeps restored pane usage tabs while a controlled split waits on Settings guard', async () => {
    mockConnection.sessionId = 'session-1';
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
    setFeatures(
      ['standalone_sessions_v1'],
      mockWorkspace.capabilities.workspaces,
    );
    const { DaemonHttpError } = await import('@qwen-code/sdk/daemon');
    let rejectClassification!: (reason: unknown) => void;
    mockWorkspace.client.getStandaloneSession.mockReturnValue(
      new Promise((_resolve, reject) => {
        rejectClassification = reject;
      }),
    );
    const tab = {
      id: 'context-usage:pane-session',
      kind: 'context_usage',
      title: 'Pane context usage',
      sessionId: 'pane-session',
      closeWithPane: true,
    };
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: tab.id,
          tabs: [tab],
        },
      }),
    );
    window.history.replaceState(null, '', '/settings?category=Model');
    try {
      const { container } = renderApp(
        { splitSessionIds: ['pane-session'] },
        undefined,
        true,
        true,
      );
      await flush();
      const guard = captureGuard();
      await act(async () =>
        rejectClassification(
          new DaemonHttpError(
            404,
            { code: 'standalone_session_not_found' },
            'Not found',
          ),
        ),
      );
      await flush();
      expect(guard.action).toBeDefined();
      const paneButton = () =>
        document.body.querySelector('button[title="Pane context usage"]');
      expect(paneButton()).not.toBeNull();
      await act(async () => guard.cancel?.());
      await flush();
      expect(paneButton()).not.toBeNull();
      expect(persistedPaneIds()).toContain('context-usage:pane-session');
      const leaveGuard = captureGuard();
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>('[data-testid="open-home"]')
          ?.click(),
      );
      expect(leaveGuard.action).toBeDefined();
      await act(async () => leaveGuard.action?.());
      await flush();
      if (leaveGuard.action) {
        await act(async () => leaveGuard.action?.());
        await flush();
      }
      expect(persistedPaneIds()).not.toContain('context-usage:pane-session');
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });
  it('notifies a controlled host when an equality openSplitView drops a pane', async () => {
    mockConnection.sessionId = 'session-1';
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
    setFeatures(
      ['standalone_sessions_v1'],
      mockWorkspace.capabilities.workspaces,
    );
    const { DaemonHttpError } = await import('@qwen-code/sdk/daemon');
    const notFound = new DaemonHttpError(
      404,
      { code: 'standalone_session_not_found' },
      'Not found',
    );
    const handlers = new Map<
      string,
      { resolve: (value: unknown) => void; reject: (reason: unknown) => void }
    >();
    mockWorkspace.client.getStandaloneSession.mockRejectedValue(notFound);
    const onChange = vi.fn();
    const shellRef = createRef<WebShellApi>();
    const props = {
      sidebar: false,
      splitSessionIds: ['s1', 's2'],
      onSplitSessionIdsChange: onChange,
      shellRef,
    };
    const { rerender } = renderApp(props);
    await flush();
    onChange.mockClear();
    setFeatures(
      ['standalone_sessions_v1'],
      mockWorkspace.capabilities.workspaces,
    );
    mockWorkspace.client.getStandaloneSession.mockImplementation(
      (sessionId: string) =>
        new Promise((resolve, reject) => {
          handlers.set(sessionId, { resolve, reject });
        }),
    );
    rerender(props);
    await act(async () => shellRef.current?.openSplitView());
    await act(async () => {
      handlers.get('s1')!.reject(notFound);
      handlers.get('s2')!.resolve({ state: 'creating', sessionId: 's2' });
    });
    await flush();
    expect(onChange).toHaveBeenCalledWith(['s1']);
  });
  it('opens a pending controlled custom sidebar request after cancelling the guard', async () => {
    setFeatures([], [PRIMARY]);
    const base = {
      sidebar: controlledSidebar(),
      activeCustomSidebarItemId: 'alpha',
      onActiveCustomSidebarItemChange: vi.fn(),
    };
    const { container, rerender } = renderApp({ ...base });
    await flush();
    expect(
      container.querySelector('[data-testid="custom-alpha"]'),
    ).not.toBeNull();
    await openSettings(container);
    const guard = captureGuard();
    rerender({ ...base, activeCustomSidebarItemId: 'beta' });
    await flush();
    expect(guard.action).toBeDefined();
    await act(async () => guard.cancel?.());
    await flush();
    const leave = captureGuard();
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-home"]')
        ?.click(),
    );
    await flush();
    await act(async () => leave.action?.());
    await flush();
    expect(
      container.querySelector('[data-testid="custom-beta"]'),
    ).not.toBeNull();
  });
  it('surfaces a deferred artifact jump load failure', async () => {
    setFeatures(['session_artifacts', 'workspace_artifact_library'], [PRIMARY]);
    const onToast = vi.fn();
    const { container } = renderApp({ onToast });
    await flush();
    await openArtifacts(container);
    const jump = testState.latestArtifactLibraryProps?.onJumpToSessionArtifact;
    await openSettings(container);
    const guard = captureGuard();
    mockSessionActions.loadSession.mockRejectedValueOnce(
      new Error('session deleted mid-jump'),
    );
    await act(async () => {
      jump?.('sess-load-reject', 'art-snap-reject', 'active');
      await Promise.resolve();
    });
    await flush();
    expect(mockSessionActions.loadSession).not.toHaveBeenCalled();
    await act(async () => guard.action?.());
    await flush();
    expect(onToast).toHaveBeenCalledWith('error', 'session deleted mid-jump');
  });
  it('sweeps orphan pane usage tabs while Settings keeps the requested pane', async () => {
    mockConnection.sessionId = 'session-1';
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
    setFeatures(
      ['standalone_sessions_v1'],
      mockWorkspace.capabilities.workspaces,
    );
    const { DaemonHttpError } = await import('@qwen-code/sdk/daemon');
    let rejectClassification!: (reason: unknown) => void;
    mockWorkspace.client.getStandaloneSession.mockReturnValue(
      new Promise((_resolve, reject) => {
        rejectClassification = reject;
      }),
    );
    const tab = (sessionId: string, kind = 'context_usage') => ({
      id: `${kind.replace('_', '-')}:${sessionId}`,
      kind,
      title: `Usage ${sessionId}`,
      sessionId,
      closeWithPane: true,
    });
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'context-usage:pane-session',
          tabs: [tab('pane-session'), tab('orphan-session', 'token_usage')],
        },
      }),
    );
    window.history.replaceState(null, '', '/settings?category=Model');
    try {
      renderApp({ splitSessionIds: ['pane-session'] }, undefined, true, true);
      await flush();
      const guard = captureGuard();
      await act(async () =>
        rejectClassification(
          new DaemonHttpError(
            404,
            { code: 'standalone_session_not_found' },
            'Not found',
          ),
        ),
      );
      await flush();
      await act(async () => guard.cancel?.());
      await flush();
      expect(
        document.body.querySelector('button[title="Usage pane-session"]'),
      ).not.toBeNull();
      expect(
        document.body.querySelector('button[title="Usage orphan-session"]'),
      ).toBeNull();
      expect(persistedPaneIds()).toEqual(['context-usage:pane-session']);
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });
  it('keeps the settings guard across workspace links, custom items, and Escape', async () => {
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
    setFeatures(['workspace_settings'], [PRIMARY, SECONDARY]);
    const onClick = vi.fn();
    const item = { ...controlledSidebar().primaryNav.customItems[0], onClick };
    const spy = vi.spyOn(sidebarModule, 'WebShellSidebar');
    window.history.replaceState(null, '', '/settings');
    try {
      const props = {
        sidebar: controlledSidebar(),
        splitSessionIds: ['session-1'],
        onSplitSessionIdsChange: vi.fn(),
        shellRef: createRef<WebShellApi>(),
      };
      const { container } = renderApp(props, undefined, false, true);
      await flush();
      await openSettings(container);
      let guard = captureGuard();
      act(() =>
        testState.onOpenWorkspaceManagement?.('settings', SECONDARY.cwd),
      );
      const control = testState.latestSettingsWorkspaceControl as ReactElement<{
        value: string;
      }>;
      expect(control.props.value).toBe('/tmp/project');
      guard = captureGuard();
      act(() => spy.mock.lastCall![0].onSelectCustomItem?.(item));
      expect(onClick).not.toHaveBeenCalled();
      guard = captureGuard();
      act(() => props.shellRef.current?.openSplitView());
      expect(guard.cancel).toBeDefined();
      guard = captureGuard();
      act(() => {
        window.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
      });
      expect(window.location.pathname).toBe('/settings');
    } finally {
      spy.mockRestore();
      window.history.replaceState(null, '', '/');
    }
  });
});
