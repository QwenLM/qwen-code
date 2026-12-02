// @vitest-environment jsdom

import { act, type ReactNode, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import type { WebShellProps } from '../App';
import { ManagedStandaloneApp } from '../ManagedStandaloneApp';
import { inferStandaloneBasePath } from '../utils/sessionPath';
import { Dialog, DialogContent, DialogTitle } from './ui/dialog';

const mocks = vi.hoisted(() => ({
  connection: {
    status: 'connected',
    sessionId: 'session-a',
    workspaceCwd: '/work/a',
  } as Record<string, unknown>,
  workspace: {
    status: 'connected',
    capabilities: {
      workspaceCwd: '/work/a',
      features: ['client_identity'],
      workspaces: [
        { id: 'a', cwd: '/work/a', primary: true, trusted: true },
        { id: 'b', cwd: '/work/b', primary: false, trusted: true },
      ],
    },
    refreshCapabilities: vi.fn(async () => undefined),
  } as Record<string, unknown>,
  addWorkspace: vi.fn(),
  getStandaloneSession: vi.fn(),
  unarchiveStandaloneSessions: vi.fn(),
  providerMounts: 0,
  providerUnmounts: 0,
  providerProps: [] as Array<Record<string, unknown>>,
  appProps: [] as Array<Record<string, unknown>>,
  appDialogOpen: false,
}));

vi.mock('../ManagedAgentWebShell', () => ({
  ManagedAgentWebShell: () => null,
}));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DaemonSessionProvider: ({
    children,
    ...props
  }: Record<string, unknown> & { children: ReactNode }) => {
    mocks.providerProps.push(props);
    useEffect(() => {
      mocks.providerMounts += 1;
      return () => {
        mocks.providerUnmounts += 1;
      };
    }, []);
    return children;
  },
  useWorkspace: () => mocks.workspace,
  useConnection: () => mocks.connection,
  useWorkspaceActions: () => ({ addWorkspace: mocks.addWorkspace }),
}));

vi.mock('../App', () => ({
  App: (props: Record<string, unknown>) => {
    mocks.appProps.push(props);
    return (
      <>
        <output>{String(props['initialSelectedWorkspaceCwd'] ?? '')}</output>
        {mocks.appDialogOpen && (
          <Dialog open>
            <DialogContent aria-describedby={undefined}>
              <DialogTitle>Old chat dialog</DialogTitle>
              <button>Dialog action</button>
            </DialogContent>
          </Dialog>
        )}
      </>
    );
  },
}));

import { WorkspaceSessionProvider } from './WorkspaceSessionProvider';

describe('WorkspaceSessionProvider targets', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    window.history.replaceState(null, '', '/');
    mocks.connection = {
      status: 'connected',
      sessionId: 'session-a',
      workspaceCwd: '/work/a',
    };
    mocks.workspace = {
      status: 'connected',
      capabilities: {
        workspaceCwd: '/work/a',
        features: ['client_identity'],
        workspaces: [
          { id: 'a', cwd: '/work/a', primary: true, trusted: true },
          { id: 'b', cwd: '/work/b', primary: false, trusted: true },
        ],
      },
      refreshCapabilities: vi.fn(async () => undefined),
    };
    mocks.addWorkspace.mockReset();
    mocks.getStandaloneSession.mockReset();
    mocks.unarchiveStandaloneSessions.mockReset();
    mocks.workspace.client = {
      getStandaloneSession: mocks.getStandaloneSession,
      unarchiveStandaloneSessions: mocks.unarchiveStandaloneSessions,
    };
    mocks.providerMounts = 0;
    mocks.providerUnmounts = 0;
    mocks.providerProps = [];
    mocks.appProps = [];
    mocks.appDialogOpen = false;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    window.history.replaceState(null, '', '/');
    vi.unstubAllGlobals();
  });

  async function renderTarget(
    sessionId: string,
    workspaceCwd: string,
    onSessionIdChange = vi.fn(),
  ) {
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId={sessionId}
          workspaceCwd={workspaceCwd}
          webShellProps={{ onSessionIdChange }}
        />,
      );
    });
    return onSessionIdChange;
  }

  it('updates the provider immediately without remounting for a different target', async () => {
    const onSessionIdChange = await renderTarget('session-a', '/work/a');
    expect(mocks.providerMounts).toBe(1);
    expect(container.textContent).toBe('/work/a');

    await renderTarget('session-b', '/work/b', onSessionIdChange);
    expect(mocks.providerMounts).toBe(1);
    expect(mocks.providerUnmounts).toBe(0);
    expect(mocks.providerProps.at(-1)).toMatchObject({
      sessionId: 'session-b',
      workspaceCwd: '/work/b',
    });
    expect(container.textContent).toBe('/work/b');
    expect(mocks.appProps.at(-1)).toMatchObject({
      initialSelectedWorkspaceCwd: '/work/b',
    });
  });

  it('removes portals and modal locks while the hidden view keeps its session attached', async () => {
    mocks.appDialogOpen = true;
    await renderTarget('session-a', '/work/a');
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(document.body.style.pointerEvents).toBe('none');
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="session-a"
          workspaceCwd="/work/a"
          viewHidden
          webShellProps={{}}
        />,
      );
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.body.style.pointerEvents).not.toBe('none');
    const loginInput = document.createElement('input');
    container.appendChild(loginInput);
    loginInput.focus();
    expect(document.activeElement).toBe(loginInput);
    expect(mocks.providerMounts).toBe(1);
    expect(mocks.providerUnmounts).toBe(0);
    expect(mocks.providerProps.at(-1)?.sessionId).toBe('session-a');
    mocks.appDialogOpen = false;
    await renderTarget('session-a', '/work/a');
    expect(container.textContent).toBe('/work/a');
    expect(mocks.providerMounts).toBe(1);
    expect(mocks.providerUnmounts).toBe(0);
  });

  it('waits for the primary workspace before mounting an initial session', async () => {
    const capabilities = mocks.workspace.capabilities;
    mocks.workspace = {
      ...mocks.workspace,
      status: 'connecting',
      capabilities: undefined,
    };
    const renderSession = () =>
      act(async () => {
        root.render(
          <WorkspaceSessionProvider sessionId="session-a" webShellProps={{}} />,
        );
      });

    await renderSession();
    expect(mocks.providerMounts).toBe(0);
    expect(container.querySelector('[role="status"]')).not.toBeNull();

    mocks.workspace = {
      ...mocks.workspace,
      status: 'connected',
      capabilities,
    };
    await renderSession();
    expect(mocks.providerMounts).toBe(1);
    expect(mocks.providerUnmounts).toBe(0);
    expect(mocks.providerProps.at(-1)).toMatchObject({
      sessionId: 'session-a',
    });
  });

  it('shows a retry when initial session workspace discovery fails', async () => {
    mocks.workspace = {
      ...mocks.workspace,
      status: 'error',
      capabilities: undefined,
    };
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider sessionId="session-a" webShellProps={{}} />,
      );
    });
    expect(mocks.providerMounts).toBe(0);
    expect(container.textContent).toContain(
      'The workspace service could not be reached.',
    );
    const retry = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Try again',
    );
    expect(retry).toBeDefined();
    await act(async () => retry?.click());
    expect(mocks.workspace.refreshCapabilities).toHaveBeenCalledOnce();
  });

  it.each([
    {
      language: 'en',
      guidance:
        'The workspace service could not be reached. Check the daemon and try again.',
    },
    {
      language: 'zh-CN',
      guidance: '无法连接工作区服务，请检查守护进程后重试。',
    },
  ] as const)(
    'shows guidance and the discovery error in $language',
    async ({ language, guidance }) => {
      mocks.workspace = {
        ...mocks.workspace,
        status: 'error',
        capabilities: undefined,
        error: new Error('502 Daemon restarting'),
      };
      await act(async () => {
        root.render(
          <WorkspaceSessionProvider
            sessionId="session-a"
            webShellProps={{ language }}
          />,
        );
      });
      expect(mocks.providerMounts).toBe(0);
      expect(container.textContent).toContain('502 Daemon restarting');
      expect(container.textContent).toContain(guidance);
    },
  );

  it('keeps the dark palette and English fallback when an embedder passes no opinion', async () => {
    const originalLanguage = navigator.language;
    Object.defineProperty(navigator, 'language', {
      value: 'zh-CN',
      configurable: true,
    });
    try {
      mocks.workspace = {
        ...mocks.workspace,
        status: 'error',
        capabilities: undefined,
        error: new Error('502 Daemon restarting'),
      };
      await act(async () => {
        root.render(
          <WorkspaceSessionProvider sessionId="session-a" webShellProps={{}} />,
        );
      });

      const surface = container.querySelector('[data-web-shell-root]');
      expect(surface?.className).toContain('dark');
      expect(container.textContent).toContain(
        'The workspace service could not be reached. Check the daemon and try again.',
      );
    } finally {
      Object.defineProperty(navigator, 'language', {
        value: originalLanguage,
        configurable: true,
      });
    }
  });

  it('keeps resolved document chrome on later error surfaces (#11955)', async () => {
    mocks.workspace = {
      ...mocks.workspace,
      status: 'error',
      capabilities: undefined,
      error: new Error('502 Daemon restarting'),
    };
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="session-a"
          chromeTheme="light"
          chromeLanguage="zh-CN"
          webShellProps={{}}
        />,
      );
    });

    const surface = container.querySelector('[data-web-shell-root]');
    expect(surface?.className).not.toContain('dark');
    expect(container.textContent).toContain(
      '无法连接工作区服务，请检查守护进程后重试。',
    );
  });

  it('keeps the app mounted when opening a standalone session from a workspace', async () => {
    const onSessionIdChange = await renderTarget('session-a', '/work/a');
    const app = container.querySelector('output');
    const appReport = mocks.appProps.at(-1)?.['onSessionIdChange'] as
      | NonNullable<WebShellProps['onSessionIdChange']>
      | undefined;

    act(() => {
      appReport?.('standalone-a', undefined, undefined, {
        kind: 'standalone',
      });
    });
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="standalone-a"
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{ onSessionIdChange }}
        />,
      );
    });

    expect(container.querySelector('output')).toBe(app);
    expect(mocks.getStandaloneSession).not.toHaveBeenCalled();
    expect(mocks.providerMounts).toBe(1);
    expect(mocks.providerUnmounts).toBe(0);
    expect(mocks.providerProps.at(-1)).toMatchObject({
      sessionId: 'standalone-a',
      sessionContext: { kind: 'standalone' },
      workspaceCwd: undefined,
    });
  });

  it('keeps the app mounted when leaving an initially loaded standalone session', async () => {
    const onSessionIdChange = vi.fn();
    mocks.workspace = {
      ...mocks.workspace,
      capabilities: {
        workspaceCwd: '/work/a',
        features: ['standalone_sessions_v1'],
        workspaces: [
          { id: 'a', cwd: '/work/a', primary: true, trusted: true },
          { id: 'b', cwd: '/work/b', primary: false, trusted: true },
        ],
      },
    };
    mocks.getStandaloneSession.mockResolvedValue({
      sessionId: 'standalone-a',
      sourceType: 'standalone',
      context: { kind: 'standalone' },
      isArchived: false,
    });
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="standalone-a"
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{ onSessionIdChange }}
        />,
      );
    });
    await vi.waitFor(() => expect(mocks.providerMounts).toBe(1));
    const app = container.querySelector('output');

    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="session-b"
          workspaceCwd="/work/b"
          webShellProps={{ onSessionIdChange }}
        />,
      );
    });

    expect(container.querySelector('output')).toBe(app);
    expect(mocks.providerMounts).toBe(1);
    expect(mocks.providerUnmounts).toBe(0);
    expect(mocks.providerProps.at(-1)).toMatchObject({
      sessionId: 'session-b',
      workspaceCwd: '/work/b',
    });
  });

  it('keeps one provider during rapid prop changes', async () => {
    const onSessionIdChange = await renderTarget('session-a', '/work/a');

    await renderTarget('session-b', '/work/b', onSessionIdChange);
    await renderTarget('session-a', '/work/a', onSessionIdChange);
    expect(mocks.providerProps.at(-1)).toMatchObject({
      sessionId: 'session-a',
      workspaceCwd: '/work/a',
    });
    await renderTarget('session-b', '/work/b', onSessionIdChange);
    expect(mocks.providerMounts).toBe(1);
    expect(mocks.providerUnmounts).toBe(0);
  });

  it('passes session changes from the app to the host', async () => {
    const onSessionIdChange = await renderTarget('session-a', '/work/a');
    expect(mocks.providerProps.at(-1)).not.toHaveProperty(
      'transactionalSessionSwitching',
    );
    const appReport = mocks.appProps.at(-1)?.['onSessionIdChange'] as (
      sessionId: string,
      workspaceId: string,
      workspaceCwd: string,
    ) => void;
    appReport('session-b', 'b', '/work/b');
    expect(onSessionIdChange).toHaveBeenCalledWith('session-b', 'b', '/work/b');
    expect(onSessionIdChange).toHaveBeenCalledOnce();
  });

  it('preserves an explicit workspace context for provider conflict checks', async () => {
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="session-b"
          workspaceCwd="/work/b"
          sessionContext={{ kind: 'workspace', cwd: '/work/a' }}
          webShellProps={{}}
        />,
      );
    });

    expect(mocks.providerProps.at(-1)).toMatchObject({
      sessionId: 'session-b',
      sessionContext: { kind: 'workspace', cwd: '/work/a' },
      workspaceCwd: '/work/b',
    });
  });

  it('resolves an explicit workspace context through the workspace gate', async () => {
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="session-b"
          sessionContext={{ kind: 'workspace', cwd: '/work/b' }}
          webShellProps={{}}
        />,
      );
    });

    expect(mocks.providerProps.at(-1)).toMatchObject({
      sessionId: 'session-b',
      sessionContext: { kind: 'workspace', cwd: '/work/b' },
      workspaceCwd: '/work/b',
    });
    expect(mocks.appProps.at(-1)).toMatchObject({
      initialSelectedWorkspaceCwd: '/work/b',
    });
  });

  it('recovers from an unavailable URL workspace to an empty chat', async () => {
    window.history.replaceState(null, '', '/session/missing?workspace=missing');
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider urlNavigation={{}} webShellProps={{}} />,
      );
    });
    expect(location.pathname).toBe('/session/missing');
    const startFresh = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'New session',
    );
    expect(startFresh).toBeDefined();
    await act(async () => startFresh!.click());
    expect(location.pathname).toBe('/');
    expect(location.search).toBe('');
    expect(mocks.providerProps.at(-1)).toMatchObject({ sessionId: undefined });
  });

  async function renderManagedShell(extra: { lockWorkspaceCwd?: string } = {}) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          mode: 'managed',
          productScope: 'local:installation-1',
          agentId: 'qwen-code',
          enableWorkspaceBinding: true,
        }),
      ),
    );
    await act(async () =>
      root.render(
        <ManagedStandaloneApp daemonToken="browser-token">
          {(managedAgentProvider) => (
            <WorkspaceSessionProvider
              urlNavigation={{
                basePath: inferStandaloneBasePath(window.location.pathname),
              }}
              lockWorkspaceCwd={extra.lockWorkspaceCwd}
              webShellProps={{ managedAgentProvider }}
            />
          )}
        </ManagedStandaloneApp>,
      ),
    );
  }

  async function renderManagedShellWithoutNavigation(
    extra: {
      sessionId?: string;
      workspaceCwd?: string;
      lockWorkspaceCwd?: string;
    } = {},
  ) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          mode: 'managed',
          productScope: 'local:installation-1',
          agentId: 'qwen-code',
          enableWorkspaceBinding: true,
        }),
      ),
    );
    await act(async () =>
      root.render(
        <ManagedStandaloneApp daemonToken="browser-token">
          {(managedAgentProvider) => (
            <WorkspaceSessionProvider
              sessionId={extra.sessionId}
              workspaceCwd={extra.workspaceCwd}
              lockWorkspaceCwd={extra.lockWorkspaceCwd}
              webShellProps={{ managedAgentProvider }}
            />
          )}
        </ManagedStandaloneApp>,
      ),
    );
  }

  it('keeps the workspace refusal for a props-driven host without urlNavigation', async () => {
    window.history.replaceState(null, '', '/');
    await renderManagedShellWithoutNavigation({
      sessionId: 'session-missing',
      workspaceCwd: '/work/missing',
    });
    // This path has no route, so the view is classified by the host target:
    // an explicit local session target must keep the daemon gate.
    expect(mocks.providerMounts).toBe(0);
    expect(container.textContent).toContain('Workspace not found');
  });

  it('keeps the managed home exempt for a props-driven host without a local target', async () => {
    window.history.replaceState(null, '', '/');
    mocks.addWorkspace.mockRejectedValueOnce(
      new Error('daemon unreachable') as never,
    );
    await renderManagedShellWithoutNavigation({
      lockWorkspaceCwd: '/work/locked',
    });
    await act(async () => {
      await Promise.resolve();
    });
    // No local target: the host still defaults to the managed home, so the
    // exemption has to survive the props-path classification.
    expect(mocks.providerMounts).toBe(1);
  });

  it('exempts the workspace-error gate for a managed view carrying a standalone context', async () => {
    window.history.replaceState(null, '', '/?managed=1');
    mocks.workspace = {
      ...mocks.workspace,
      status: 'error',
      capabilities: undefined,
    };
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="standalone-a"
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{ managedAgentProvider: { canCancel: true } }}
        />,
      );
    });

    // The managed home bypasses the daemon gate: the provider mounts instead
    // of the workspace-unavailable surface.
    expect(mocks.providerMounts).toBe(1);
    expect(mocks.providerProps.at(-1)).toMatchObject({
      sessionId: 'standalone-a',
      sessionContext: { kind: 'standalone' },
    });
  });

  it('skips the standalone resolution ladder for a managed view', async () => {
    window.history.replaceState(null, '', '/?managed=1');
    // Capabilities present but without the standalone feature: the resolver
    // effect early-returns, so the managed view must render before the
    // resolution gates instead of stranding on "Resolving session…".
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="standalone-a"
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{ managedAgentProvider: { canCancel: true } }}
        />,
      );
    });

    expect(mocks.providerMounts).toBe(1);
    expect(mocks.getStandaloneSession).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('Resolving session');
  });

  it('skips the resolution ladder for a managed view even when the daemon advertises standalone sessions', async () => {
    window.history.replaceState(null, '', '/?managed=1');
    // The capability alone must not start lookups the managed early return
    // would discard: the resolver effect carries the same managed guard.
    (mocks.workspace.capabilities as { features: string[] }).features.push(
      'standalone_sessions_v1',
    );
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="standalone-a"
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{ managedAgentProvider: { canCancel: true } }}
        />,
      );
    });
    expect(mocks.providerMounts).toBe(1);
    expect(mocks.getStandaloneSession).not.toHaveBeenCalled();
  });

  it.each([
    '/session/old-runtime?workspace=missing',
    '/app/session/old-runtime?workspace=missing',
    '/session/old-runtime?context=standalone',
    '/session/old-runtime?context=live',
  ])(
    'restores Managed history without a stale Local target from %s',
    async (path) => {
      window.history.replaceState(
        null,
        '',
        `${path}&managed=1&managedSession=gateway-session`,
      );
      await renderManagedShell();
      expect(mocks.providerMounts).toBe(1);
      expect(mocks.providerProps.at(-1)).toMatchObject({
        sessionId: undefined,
        sessionContext: undefined,
        workspaceCwd: undefined,
      });
      expect(mocks.appProps.at(-1)?.['managedAgentProvider']).toMatchObject({
        canCancel: true,
      });
      expect(mocks.getStandaloneSession).not.toHaveBeenCalled();
      expect(window.location.pathname).toBe(
        path.startsWith('/app/') ? '/app' : '/',
      );
      const params = new URLSearchParams(window.location.search);
      expect(params.get('managed')).toBe('1');
      expect(params.get('managedSession')).toBe('gateway-session');
      expect(params.has('workspace')).toBe(false);
      expect(params.has('context')).toBe(false);
    },
  );

  it('restores a Managed settings page without a stale Local history target', async () => {
    window.history.replaceState(
      {
        __qwenWebShellNavigation: {
          basePath: '',
          source: `${window.location.origin}/session/old-runtime?workspace=missing`,
        },
      },
      '',
      '/settings?managed=1&managedSession=gateway-session',
    );
    await renderManagedShell();
    expect(mocks.providerMounts).toBe(1);
    expect(mocks.providerProps.at(-1)?.['sessionId']).toBeUndefined();
    expect(window.location.pathname).toBe('/settings');
    expect(
      new URLSearchParams(window.location.search).get('managedSession'),
    ).toBe('gateway-session');
  });

  it('keeps an explicit Local session target when Managed is also available', async () => {
    window.history.replaceState(
      null,
      '',
      '/session/session-b?workspace=b&managed=0&managedSession=gateway-session',
    );
    await renderManagedShell();
    expect(mocks.providerProps.at(-1)).toMatchObject({
      sessionId: 'session-b',
      workspaceCwd: '/work/b',
    });
    expect(mocks.appProps.at(-1)).toMatchObject({
      initialSelectedWorkspaceCwd: '/work/b',
      managedAgentProvider: expect.objectContaining({ canCancel: true }),
    });
    expect(window.location.pathname).toBe('/session/session-b');
    expect(new URLSearchParams(window.location.search).get('workspace')).toBe(
      'b',
    );
    expect(new URLSearchParams(window.location.search).get('managed')).toBe(
      '0',
    );
  });

  it('keeps the unavailable workspace refusal for an explicit Local session', async () => {
    window.history.replaceState(
      null,
      '',
      '/session/session-missing?workspace=missing&managed=0',
    );
    await renderManagedShell();
    expect(mocks.providerMounts).toBe(0);
    expect(container.textContent).toContain('Workspace not found');
    expect(window.location.pathname).toBe('/session/session-missing');
    expect(new URLSearchParams(window.location.search).get('managed')).toBe(
      '0',
    );
  });

  it('keeps the workspace refusal for a local session without managed=0', async () => {
    window.history.replaceState(
      null,
      '',
      '/session/session-missing?workspace=missing',
    );
    await renderManagedShell();
    // The managed view is not what this URL selects: no `managed=1`, and the
    // chat route carries an explicit local session target. The daemon gate
    // must still refuse instead of mounting the shell.
    expect(mocks.providerMounts).toBe(0);
    expect(container.textContent).toContain('Workspace not found');
  });

  it('keeps the lockWorkspaceCwd constraint for a local session without managed=0', async () => {
    window.history.replaceState(null, '', '/session/session-a?workspace=a');
    mocks.addWorkspace.mockRejectedValueOnce(
      new Error('daemon unreachable') as never,
    );
    await renderManagedShell({ lockWorkspaceCwd: '/work/locked' });
    await act(async () => {
      await Promise.resolve();
    });
    // The host constraint must still hold for the local session even though a
    // managed provider is injected: no daemon session provider may mount while
    // the locked workspace is unresolved or refused.
    expect(mocks.providerMounts).toBe(0);
  });

  it('keeps the managed view exempt while it is the selected view', async () => {
    window.history.replaceState(null, '', '/?managed=1');
    mocks.addWorkspace.mockRejectedValueOnce(
      new Error('daemon unreachable') as never,
    );
    await renderManagedShell({ lockWorkspaceCwd: '/work/locked' });
    await act(async () => {
      await Promise.resolve();
    });
    // The managed view is explicitly selected, so the daemon workspace lock
    // must not take the page over.
    expect(mocks.providerMounts).toBe(1);
  });

  it('keeps the default managed home exempt without a managed param', async () => {
    window.history.replaceState(null, '', '/');
    mocks.addWorkspace.mockRejectedValueOnce(
      new Error('daemon unreachable') as never,
    );
    await renderManagedShell({ lockWorkspaceCwd: '/work/locked' });
    await act(async () => {
      await Promise.resolve();
    });
    // No `managed` param, but a root page defaults to the managed home, so the
    // exemption must hold; a `managed=1`-only rule would regress this.
    expect(mocks.providerMounts).toBe(1);
  });

  it('keeps the managed view exempt when the daemon workspace errors', async () => {
    window.history.replaceState(null, '', '/?managed=1');
    mocks.workspace = {
      status: 'error',
      capabilities: undefined,
      error: new Error('daemon down'),
      refreshCapabilities: vi.fn(async () => undefined),
    };
    await renderManagedShell({ lockWorkspaceCwd: '/work/locked' });
    await act(async () => {
      await Promise.resolve();
    });
    // The managed view owns its error surfaces; the daemon's full-page
    // workspace error must not take it over.
    expect(mocks.providerMounts).toBe(1);
    expect(container.textContent).not.toContain(
      'The workspace service could not be reached.',
    );
  });

  it('keeps the managed view exempt while daemon capabilities load', async () => {
    window.history.replaceState(null, '', '/?managed=1');
    mocks.workspace = {
      status: 'connecting',
      capabilities: undefined,
      refreshCapabilities: vi.fn(async () => undefined),
    };
    await renderManagedShell({ lockWorkspaceCwd: '/work/locked' });
    await act(async () => {
      await Promise.resolve();
    });
    // The capabilities spinner belongs to local sessions; the managed view
    // mounts immediately instead of waiting on the daemon.
    expect(mocks.providerMounts).toBe(1);
    expect(container.querySelector('[role="status"]')).toBeNull();
  });

  it('renders the local view for a route-less host with a resolvable local target', async () => {
    window.history.replaceState(null, '', '/');
    await renderManagedShellWithoutNavigation({
      sessionId: 'session-a',
      workspaceCwd: '/work/a',
    });
    await act(async () => {
      await Promise.resolve();
    });
    // The daemon session provider mounts (gates kept, workspace resolves), and
    // the app receives the local target — it must not classify the view as the
    // managed home and cover the local session.
    expect(mocks.providerMounts).toBe(1);
    expect(mocks.providerProps.at(-1)).toMatchObject({
      sessionId: 'session-a',
      workspaceCwd: '/work/a',
    });
    expect(container.textContent).toBe('/work/a');
  });

  it('drops an unavailable explicit context for a primary new session', async () => {
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="session-missing"
          sessionContext={{ kind: 'workspace', cwd: '/work/missing' }}
          webShellProps={{}}
        />,
      );
    });

    const startFresh = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'New session',
    );
    await act(async () => startFresh?.click());

    expect(mocks.providerProps.at(-1)).toMatchObject({
      sessionId: undefined,
      sessionContext: undefined,
      workspaceCwd: undefined,
    });
  });

  it('does not keep the previous app visible while a target is unresolved', async () => {
    const onSessionIdChange = await renderTarget('session-a', '/work/a');
    mocks.workspace = {
      ...mocks.workspace,
      capabilities: undefined,
    };

    await renderTarget('session-b', '/work/missing', onSessionIdChange);
    expect(mocks.providerUnmounts).toBe(1);
    expect(container.textContent).not.toContain('/work/a');
  });

  it('shows the target workspace error without restoring the previous app', async () => {
    const onSessionIdChange = await renderTarget('session-a', '/work/a');
    onSessionIdChange.mockClear();
    mocks.workspace = {
      ...mocks.workspace,
      status: 'error',
      capabilities: {
        workspaceCwd: '/work/a',
        features: ['client_identity'],
        workspaces: [{ id: 'a', cwd: '/work/a', primary: true, trusted: true }],
      },
    };

    await renderTarget('session-b', '/work/missing', onSessionIdChange);

    expect(container.textContent).not.toContain('/work/a');
    expect(container.textContent).toContain('Failed to load workspace');
    expect(onSessionIdChange).not.toHaveBeenCalled();

    await renderTarget('session-b', '/work/missing', onSessionIdChange);
    expect(onSessionIdChange).not.toHaveBeenCalled();
  });

  it('does not preserve a target that never connected', async () => {
    mocks.connection = { status: 'error' };
    const onSessionIdChange = await renderTarget('session-a', '/work/a');
    mocks.workspace = {
      ...mocks.workspace,
      capabilities: {
        workspaceCwd: '/work/a',
        features: ['client_identity'],
        workspaces: [{ id: 'a', cwd: '/work/a', primary: true, trusted: true }],
      },
    };

    await renderTarget('session-b', '/work/missing', onSessionIdChange);

    expect(mocks.providerUnmounts).toBe(1);
    expect(container.textContent).not.toContain('/work/a');
  });

  it('keeps one provider for legacy daemons', async () => {
    mocks.workspace = {
      ...mocks.workspace,
      capabilities: {
        workspaceCwd: '/work/a',
        features: [],
        workspaces: [
          { id: 'a', cwd: '/work/a', primary: true, trusted: true },
          { id: 'b', cwd: '/work/b', primary: false, trusted: true },
        ],
      },
    };
    const onSessionIdChange = await renderTarget('session-a', '/work/a');
    await renderTarget('session-b', '/work/b', onSessionIdChange);
    expect(mocks.providerMounts).toBe(1);
    expect(mocks.providerUnmounts).toBe(0);
    expect(mocks.appProps.at(-1)).toMatchObject({
      initialSelectedWorkspaceCwd: '/work/b',
    });
  });

  it('keeps an empty composer mounted while discovering the workspace', async () => {
    mocks.workspace = { ...mocks.workspace, capabilities: undefined };
    await act(async () => {
      root.render(<WorkspaceSessionProvider webShellProps={{}} />);
    });
    expect(mocks.providerMounts).toBe(1);

    mocks.workspace = {
      ...mocks.workspace,
      capabilities: {
        workspaceCwd: '/work/a',
        features: ['client_identity'],
        workspaces: [{ id: 'a', cwd: '/work/a', primary: true, trusted: true }],
      },
    };
    await act(async () => {
      root.render(<WorkspaceSessionProvider webShellProps={{}} />);
    });

    expect(mocks.providerMounts).toBe(1);
    expect(mocks.providerUnmounts).toBe(0);
  });

  it('passes a standalone child straight to the parent-scoped restore', async () => {
    mocks.workspace = {
      ...mocks.workspace,
      capabilities: { features: ['standalone_sessions_v1'], workspaces: [] },
      client: { getStandaloneSession: mocks.getStandaloneSession },
    };
    const sessionContext = {
      kind: 'standalone',
      parentSessionId: 'parent',
    } as const;
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="child"
          sessionContext={sessionContext}
          webShellProps={{}}
        />,
      );
    });
    expect(mocks.getStandaloneSession).not.toHaveBeenCalled();
    expect(mocks.providerProps.at(-1)).toMatchObject({
      sessionId: 'child',
      sessionContext,
      workspaceCwd: undefined,
    });
  });

  it('exact-checks a standalone deep link before mounting its provider', async () => {
    mocks.workspace = {
      ...mocks.workspace,
      capabilities: {
        workspaceCwd: '/work/a',
        features: ['standalone_sessions_v1'],
        workspaces: [{ id: 'a', cwd: '/work/a', primary: true, trusted: true }],
      },
      client: {
        getStandaloneSession: mocks.getStandaloneSession,
        unarchiveStandaloneSessions: mocks.unarchiveStandaloneSessions,
      },
    };
    mocks.getStandaloneSession.mockResolvedValue({
      sessionId: 'standalone-a',
      workspaceCwd: '/internal/conversations/standalone-a',
      sourceType: 'standalone',
      context: { kind: 'standalone' },
      isArchived: false,
    });

    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="standalone-a"
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{}}
        />,
      );
    });
    await act(async () => {
      await vi.waitFor(() =>
        expect(mocks.getStandaloneSession).toHaveBeenCalledWith('standalone-a'),
      );
    });
    await act(async () => Promise.resolve());

    expect(mocks.providerMounts).toBe(1);
    expect(mocks.providerProps.at(-1)).toMatchObject({
      sessionId: 'standalone-a',
      sessionContext: { kind: 'standalone' },
    });
    expect(mocks.providerProps.at(-1)?.['workspaceCwd']).toBeUndefined();
  });

  it('never calls a standalone route when the capability is absent', async () => {
    mocks.workspace = {
      ...mocks.workspace,
      capabilities: {
        workspaceCwd: '/work/a',
        features: [],
        workspaces: [{ id: 'a', cwd: '/work/a', primary: true, trusted: true }],
      },
      client: {
        getStandaloneSession: mocks.getStandaloneSession,
        unarchiveStandaloneSessions: mocks.unarchiveStandaloneSessions,
      },
    };

    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="standalone-a"
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{}}
        />,
      );
    });

    expect(mocks.getStandaloneSession).not.toHaveBeenCalled();
    expect(mocks.providerMounts).toBe(0);
    expect(container.textContent).toContain(
      'Standalone conversations are unavailable',
    );
  });

  it('offers a standalone draft when an exact deep link is missing', async () => {
    const onSessionIdChange = vi.fn();
    mocks.workspace = {
      ...mocks.workspace,
      capabilities: {
        workspaceCwd: '/work/a',
        features: ['standalone_sessions_v1'],
        workspaces: [{ id: 'a', cwd: '/work/a', primary: true, trusted: true }],
      },
      client: {
        getStandaloneSession: mocks.getStandaloneSession,
        unarchiveStandaloneSessions: mocks.unarchiveStandaloneSessions,
      },
    };
    mocks.getStandaloneSession.mockRejectedValue(
      new DaemonHttpError(
        404,
        { code: 'standalone_session_not_found' },
        'not found',
      ),
    );

    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="standalone-missing"
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{ onSessionIdChange }}
        />,
      );
    });
    await act(async () => {
      await vi.waitFor(() =>
        expect(container.textContent).toContain('Conversation not found'),
      );
    });

    const startFresh = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'New session',
    );
    await act(async () => startFresh?.click());

    expect(onSessionIdChange).toHaveBeenCalledWith(
      undefined,
      undefined,
      undefined,
      { kind: 'standalone' },
    );
    expect(mocks.providerMounts).toBe(0);
  });

  it('requires an explicit successful unarchive before mounting an archived deep link', async () => {
    mocks.workspace = {
      ...mocks.workspace,
      capabilities: {
        workspaceCwd: '/work/a',
        features: ['standalone_sessions_v1'],
        workspaces: [{ id: 'a', cwd: '/work/a', primary: true, trusted: true }],
      },
      client: {
        getStandaloneSession: mocks.getStandaloneSession,
        unarchiveStandaloneSessions: mocks.unarchiveStandaloneSessions,
      },
    };
    mocks.getStandaloneSession.mockResolvedValue({
      sessionId: 'standalone-a',
      workspaceCwd: '/internal/conversations/standalone-a',
      sourceType: 'standalone',
      context: { kind: 'standalone' },
      isArchived: true,
    });
    mocks.unarchiveStandaloneSessions.mockResolvedValue({
      unarchived: ['standalone-a'],
      alreadyActive: [],
      resolvedConflicts: [],
      notFound: [],
      errors: [],
    });

    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="standalone-a"
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{}}
        />,
      );
    });
    await act(async () => {
      await vi.waitFor(() =>
        expect(container.textContent).toContain(
          'This conversation is archived',
        ),
      );
    });
    expect(mocks.providerMounts).toBe(0);

    const unarchive = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Unarchive',
    );
    await act(async () => unarchive?.click());

    expect(mocks.unarchiveStandaloneSessions).toHaveBeenCalledWith([
      'standalone-a',
    ]);
    expect(mocks.providerMounts).toBe(1);
  });

  it('accepts normalized daemon ids when unarchiving a mixed-case deep link', async () => {
    mocks.workspace = {
      ...mocks.workspace,
      capabilities: {
        workspaceCwd: '/work/a',
        features: ['standalone_sessions_v1'],
        workspaces: [{ id: 'a', cwd: '/work/a', primary: true, trusted: true }],
      },
      client: {
        getStandaloneSession: mocks.getStandaloneSession,
        unarchiveStandaloneSessions: mocks.unarchiveStandaloneSessions,
      },
    };
    mocks.getStandaloneSession.mockResolvedValue({
      sessionId: 'standalone-a',
      sourceType: 'standalone',
      context: { kind: 'standalone' },
      isArchived: true,
    });
    mocks.unarchiveStandaloneSessions.mockResolvedValue({
      unarchived: ['standalone-a'],
      alreadyActive: [],
      resolvedConflicts: [],
      notFound: [],
      errors: [],
    });

    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="Standalone-A"
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{}}
        />,
      );
    });
    await vi.waitFor(() =>
      expect(container.textContent).toContain('This conversation is archived'),
    );
    const unarchive = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Unarchive',
    );

    await act(async () => unarchive?.click());

    expect(mocks.unarchiveStandaloneSessions).toHaveBeenCalledWith([
      'Standalone-A',
    ]);
    expect(mocks.providerMounts).toBe(1);
  });

  it('ignores a stale unarchive result after navigating to another standalone session', async () => {
    let resolveUnarchive!: (value: {
      unarchived: string[];
      alreadyActive: string[];
      resolvedConflicts: string[];
      notFound: string[];
      errors: Array<{ sessionId: string; message: string }>;
    }) => void;
    let resolveNextLookup!: (value: {
      sessionId: string;
      sourceType: 'standalone';
      context: { kind: 'standalone' };
      isArchived: boolean;
    }) => void;
    const unarchivePromise = new Promise<
      Parameters<typeof resolveUnarchive>[0]
    >((resolve) => {
      resolveUnarchive = resolve;
    });
    const nextLookupPromise = new Promise<
      Parameters<typeof resolveNextLookup>[0]
    >((resolve) => {
      resolveNextLookup = resolve;
    });
    mocks.workspace = {
      ...mocks.workspace,
      capabilities: {
        workspaceCwd: '/work/a',
        features: ['standalone_sessions_v1'],
        workspaces: [{ id: 'a', cwd: '/work/a', primary: true, trusted: true }],
      },
      client: {
        getStandaloneSession: mocks.getStandaloneSession,
        unarchiveStandaloneSessions: mocks.unarchiveStandaloneSessions,
      },
    };
    mocks.getStandaloneSession.mockImplementation((requestedSessionId) =>
      requestedSessionId === 'standalone-a'
        ? Promise.resolve({
            sessionId: 'standalone-a',
            sourceType: 'standalone',
            context: { kind: 'standalone' },
            isArchived: true,
          })
        : nextLookupPromise,
    );
    mocks.unarchiveStandaloneSessions.mockReturnValue(unarchivePromise);

    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="standalone-a"
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{}}
        />,
      );
    });
    await vi.waitFor(() =>
      expect(container.textContent).toContain('This conversation is archived'),
    );
    const unarchive = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Unarchive',
    );
    act(() => unarchive?.click());

    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="standalone-b"
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{}}
        />,
      );
    });
    await vi.waitFor(() =>
      expect(mocks.getStandaloneSession).toHaveBeenCalledWith('standalone-b'),
    );
    await act(async () => {
      resolveUnarchive({
        unarchived: ['standalone-a'],
        alreadyActive: [],
        resolvedConflicts: [],
        notFound: [],
        errors: [],
      });
      await unarchivePromise;
    });

    expect(container.textContent).toContain('Opening conversation');
    expect(mocks.providerMounts).toBe(0);

    await act(async () => {
      resolveNextLookup({
        sessionId: 'standalone-b',
        sourceType: 'standalone',
        context: { kind: 'standalone' },
        isArchived: true,
      });
      await nextLookupPromise;
    });
    await vi.waitFor(() =>
      expect(container.textContent).toContain('This conversation is archived'),
    );
    expect(mocks.providerMounts).toBe(0);
  });

  it('shows not found when an archived deep link disappears during unarchive', async () => {
    mocks.workspace = {
      ...mocks.workspace,
      capabilities: {
        workspaceCwd: '/work/a',
        features: ['standalone_sessions_v1'],
        workspaces: [{ id: 'a', cwd: '/work/a', primary: true, trusted: true }],
      },
      client: {
        getStandaloneSession: mocks.getStandaloneSession,
        unarchiveStandaloneSessions: mocks.unarchiveStandaloneSessions,
      },
    };
    mocks.getStandaloneSession.mockResolvedValue({
      sessionId: 'standalone-a',
      sourceType: 'standalone',
      context: { kind: 'standalone' },
      isArchived: true,
    });
    mocks.unarchiveStandaloneSessions.mockResolvedValue({
      unarchived: [],
      alreadyActive: [],
      notFound: ['standalone-a'],
      errors: [],
    });

    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="standalone-a"
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{}}
        />,
      );
    });
    await vi.waitFor(() =>
      expect(container.textContent).toContain('This conversation is archived'),
    );
    const unarchive = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Unarchive',
    );

    await act(async () => unarchive?.click());

    expect(container.textContent).toContain('Conversation not found');
    expect(mocks.providerMounts).toBe(0);
  });

  it('keeps a resolved standalone provider mounted across language and capability refreshes', async () => {
    mocks.workspace = {
      ...mocks.workspace,
      capabilities: {
        workspaceCwd: '/work/a',
        features: ['standalone_sessions_v1'],
      },
    };
    mocks.getStandaloneSession.mockResolvedValue({
      sessionId: 'standalone-a',
      sourceType: 'standalone',
      context: { kind: 'standalone' },
      isArchived: false,
    });
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="standalone-a"
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{ language: 'en' }}
        />,
      );
    });
    await vi.waitFor(() => expect(mocks.providerMounts).toBe(1));

    mocks.workspace = {
      ...mocks.workspace,
      capabilities: {
        workspaceCwd: '/work/a',
        features: ['standalone_sessions_v1'],
      },
    };
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="standalone-a"
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{ language: 'zh-CN' }}
        />,
      );
    });

    expect(mocks.getStandaloneSession).toHaveBeenCalledOnce();
    expect(mocks.providerMounts).toBe(1);
    expect(mocks.providerUnmounts).toBe(0);
  });

  it('trusts a standalone session id reported by the mounted App', async () => {
    const onSessionIdChange = vi.fn();
    mocks.workspace = {
      ...mocks.workspace,
      capabilities: {
        workspaceCwd: '/work/a',
        features: ['standalone_sessions_v1'],
      },
    };
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{ onSessionIdChange }}
        />,
      );
    });
    expect(mocks.providerMounts).toBe(1);
    const reportedChange = mocks.appProps.at(-1)?.['onSessionIdChange'] as
      | NonNullable<WebShellProps['onSessionIdChange']>
      | undefined;
    act(() => {
      reportedChange?.('standalone-created', undefined, undefined, {
        kind: 'standalone',
      });
    });
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="standalone-created"
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{ onSessionIdChange }}
        />,
      );
    });

    expect(onSessionIdChange).toHaveBeenCalled();
    expect(mocks.getStandaloneSession).not.toHaveBeenCalled();
    expect(mocks.providerMounts).toBe(1);
    expect(mocks.providerUnmounts).toBe(0);
  });

  it('does not show a stale lookup error for a newly created session', async () => {
    const onSessionIdChange = vi.fn();
    mocks.workspace = {
      ...mocks.workspace,
      capabilities: {
        workspaceCwd: '/work/a',
        features: ['standalone_sessions_v1'],
      },
    };
    mocks.getStandaloneSession.mockRejectedValue(
      new DaemonHttpError(
        404,
        { code: 'standalone_session_not_found' },
        'not found',
      ),
    );
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="missing"
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{ onSessionIdChange }}
        />,
      );
    });
    await vi.waitFor(() =>
      expect(container.textContent).toContain('Conversation not found'),
    );

    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{ onSessionIdChange }}
        />,
      );
    });
    const reportedChange = mocks.appProps.at(-1)?.['onSessionIdChange'] as
      | NonNullable<WebShellProps['onSessionIdChange']>
      | undefined;
    act(() => {
      reportedChange?.('standalone-created', undefined, undefined, {
        kind: 'standalone',
      });
    });
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="standalone-created"
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{ onSessionIdChange }}
        />,
      );
    });

    expect(container.textContent).not.toContain('Conversation not found');
    expect(mocks.providerMounts).toBeGreaterThan(0);
  });

  it('rejects conflicting standalone and workspace targets', async () => {
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="standalone-a"
          workspaceId="a"
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{}}
        />,
      );
    });

    expect(mocks.getStandaloneSession).not.toHaveBeenCalled();
    expect(mocks.providerMounts).toBe(0);
    expect(container.textContent).toContain(
      'A standalone or Live conversation link cannot include a workspace target.',
    );
  });
});
