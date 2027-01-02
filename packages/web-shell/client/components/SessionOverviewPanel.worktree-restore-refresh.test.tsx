// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type DaemonCapabilities,
  type DaemonSessionClient,
  type DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const sessionCatalogController = vi.hoisted(() => ({
  refreshWorkspace: vi.fn(),
  renamed: vi.fn(),
}));

let connectionState: {
  sessionId?: string;
  capabilities?: DaemonCapabilities;
  workspaceCwd?: string;
};

let failForCwd: string | null = null;
let targetCwd: string;
let failingLiveCwds = new Set<string>();

function removedSession(cwd: string): DaemonSessionSummary {
  return {
    sessionId: 'removed-session',
    workspaceCwd: cwd,
    displayName: 'Reclaimed session',
    clientCount: 0,
    updatedAt: '2026-01-01T00:00:00Z',
    worktree: {
      slug: 'reclaimed',
      path: `${cwd}/.qwen/worktrees/reclaimed`,
      branch: '',
      worktreeRemoved: {
        archiveKey: 'removed-session.1.1.worktree-snapshot.tar.gz',
      },
      canRestore: true,
    },
  };
}

const listForCwd = vi.fn(async (cwd: string) => {
  if (failForCwd === cwd) {
    failForCwd = null;
    throw new Error(
      'GET /workspaces/:workspace/sessions: private catalog detail',
    );
  }
  return { sessions: cwd === targetCwd ? [removedSession(cwd)] : [] };
});

function targetListRequests() {
  return listForCwd.mock.calls.filter(([cwd]) => cwd === targetCwd).length;
}

const workspaceActions = {
  deleteSession: vi.fn(),
  deleteSessions: vi.fn(),
  archiveSession: vi.fn(),
  renameSession: vi.fn(),
  bindSessionPr: vi.fn(),
  exportSession: vi.fn(),
  restoreWorktreeSession: vi.fn(),
};

const clientMethods = {
  getWorkspaceSessionLiveState: vi.fn(async (cwd: string) => {
    if (failingLiveCwds.has(cwd)) throw new Error('live-state unavailable');
    return {
      v: 1,
      catalogVersion: { generation: 'test', revision: 1 },
      sessions: [],
    };
  }),
  listWorkspaceSessionsPage: vi.fn(async (cwd: string) => listForCwd(cwd)),
  workspaceByCwd: vi.fn((cwd: string) => ({
    listWorkspaceSessionsPage: vi.fn(async () => listForCwd(cwd)),
  })),
  archiveSessionsData: vi.fn(),
  deleteSessionsData: vi.fn(),
  listStandaloneSessionsPage: vi.fn(async () => ({ sessions: [] })),
  renameStandaloneSession: vi.fn(),
  exportStandaloneSession: vi.fn(),
  archiveStandaloneSessions: vi.fn(),
  deleteStandaloneSessions: vi.fn(),
  detachSession: vi.fn(),
  updateSessionMetadata: vi.fn(),
};

let workspaceClient: typeof clientMethods;

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => connectionState,
  useActions: () => workspaceActions,
  useWorkspaceEventSignals: () => ({ subSessionTaskVersions: {} }),
  useSessions: () => ({
    releaseSession: undefined,
    releaseSessionAction: undefined,
    loadSession: vi.fn(),
    resumeSession: vi.fn(),
    newSession: vi.fn(),
    exportSession: vi.fn(),
  }),
  useStatusReport: () => ({
    report: undefined,
    reload: vi.fn(async () => undefined),
  }),
  useWorkspace: () => ({
    client: workspaceClient,
    actions: workspaceActions,
    capabilities: connectionState.capabilities,
    workspaceCwd: connectionState.workspaceCwd,
  }),
}));

vi.mock('../session-catalog/session-catalog-hooks', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../session-catalog/session-catalog-hooks')
  >()),
  useSessionCatalogController: () => sessionCatalogController,
}));

vi.mock('../hooks/useExternalLinkOpener', () => ({
  useExternalLinkOpener: () => () => false,
}));

const { SessionOverviewPanel } = await import('./SessionOverviewPanel');

describe('SessionOverviewPanel worktree restore catalog refresh', () => {
  const primary = '/work/primary';
  const secondary = '/work/secondary';
  let container: HTMLDivElement | null = null;
  let portalRoot: HTMLDivElement | null = null;
  let root: Root | null = null;
  const onOpenSession = vi.fn();

  function restoredClient(cwd: string) {
    return {
      sessionId: 'removed-session',
      workspaceCwd: cwd,
      detach: vi.fn(async () => undefined),
    } as unknown as DaemonSessionClient & { detach: ReturnType<typeof vi.fn> };
  }

  async function renderPanel(workspaceCwd?: string, parentView = false) {
    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <SessionOverviewPanel
              onBack={vi.fn()}
              onOpenSession={onOpenSession}
              workspaceCwd={workspaceCwd}
              parentScope={
                parentView
                  ? {
                      sessionId: 'parent',
                      workspaceCwd: targetCwd,
                      tasks: [
                        {
                          kind: 'session',
                          id: 'task',
                          sessionId: 'removed-session',
                          workspaceCwd: targetCwd,
                          label: 'Reclaimed session',
                          status: 'completed',
                          startTime: 1000,
                          runtimeMs: 100,
                          byPerson: true,
                        },
                      ],
                      refresh: vi.fn(),
                    }
                  : undefined
              }
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
  }

  function restoreButton() {
    return container!.querySelector<HTMLButtonElement>(
      '[data-web-shell-session-restore-worktree]',
    )!;
  }

  function refreshButton() {
    return Array.from(container!.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Refresh'),
    )!;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    onOpenSession.mockReset();
    failingLiveCwds = new Set();
    window.localStorage.clear();
    workspaceClient = { ...clientMethods };
    failForCwd = null;
    connectionState = {
      sessionId: 's-current',
      workspaceCwd: primary,
      capabilities: {
        features: [
          'session_worktree_restore_v1',
          'workspace_session_live_state',
          'workspace_qualified_rest_core',
        ],
        workspaceCwd: primary,
        workspaces: [
          { id: 'w-p', cwd: primary, primary: true, trusted: true },
          { id: 'w-s', cwd: secondary, primary: false, trusted: true },
        ],
      },
    };
    container = document.createElement('div');
    portalRoot = document.createElement('div');
    document.body.appendChild(container);
    document.body.appendChild(portalRoot);
    root = createRoot(container);
  });

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    container?.remove();
    portalRoot?.remove();
    container = null;
    portalRoot = null;
  });

  it.each([
    ['workspace-locked', secondary, secondary],
    ['unlocked primary', primary, undefined],
    ['unlocked secondary', secondary, undefined],
  ] as const)(
    'reports a failed refresh once without raw catalog text (%s)',
    async (_name, cwd, workspaceCwd) => {
      targetCwd = cwd;
      await renderPanel(workspaceCwd);
      const button = restoreButton();
      const restored = restoredClient(targetCwd);
      workspaceActions.restoreWorktreeSession.mockResolvedValueOnce(restored);
      failForCwd = targetCwd;
      await act(async () => button.click());
      await vi.waitFor(() => expect(button.disabled).toBe(false));
      const alerts = Array.from(
        container!.querySelectorAll('[role="alert"]'),
      ).map((alert) => alert.textContent);
      expect(alerts).toEqual([
        'Snapshot restored, but the session did not open. Refresh the session list and open it again.',
      ]);
      expect(container!.textContent).not.toContain('private catalog detail');
      expect(restored.detach).toHaveBeenCalledOnce();
      expect(onOpenSession).not.toHaveBeenCalled();

      const cards = container!.querySelector<HTMLButtonElement>(
        '[data-testid="overview-view-cards"]',
      )!;
      await act(async () => cards.click());
      expect(container!.querySelectorAll('[role="alert"]')).toHaveLength(1);
      expect(container!.textContent).not.toContain('private catalog detail');

      const refresh = refreshButton();
      const beforeRetry = targetListRequests();
      failForCwd = targetCwd;
      await act(async () => refresh.click());
      expect(targetListRequests()).toBe(beforeRetry + 1);
      expect(container!.querySelectorAll('[role="alert"]')).toHaveLength(1);
      expect(container!.querySelector('[role="alert"]')?.textContent).toBe(
        alerts[0],
      );
      expect(container!.textContent).not.toContain('private catalog detail');
      await act(async () => refresh.click());
      expect(targetListRequests()).toBe(beforeRetry + 2);
      expect(workspaceActions.restoreWorktreeSession).toHaveBeenCalledOnce();
      expect(container!.querySelector('[role="alert"]')).toBeNull();
    },
  );

  it('keeps a separate live-state failure visible during recovery', async () => {
    targetCwd = secondary;
    await renderPanel();
    workspaceActions.restoreWorktreeSession.mockResolvedValueOnce(
      restoredClient(secondary),
    );
    failForCwd = secondary;
    await act(async () => restoreButton().click());
    const cards = container!.querySelector<HTMLButtonElement>(
      '[data-testid="overview-view-cards"]',
    )!;
    await act(async () => cards.click());
    expect(container!.querySelectorAll('[role="alert"]')).toHaveLength(1);
    failingLiveCwds = new Set([secondary]);
    await act(async () => {
      window.dispatchEvent(new Event('online'));
    });
    const alerts = Array.from(
      container!.querySelectorAll('[role="alert"]'),
      (alert) => alert.textContent,
    );
    expect(alerts).toEqual([
      expect.stringContaining(
        'Snapshot restored, but the session did not open.',
      ),
      'Failed to load sessions.',
    ]);
  });

  it('keeps manual retry available when reconnecting during catalog backoff', async () => {
    targetCwd = secondary;
    await renderPanel();
    const restored = restoredClient(secondary);
    workspaceActions.restoreWorktreeSession.mockResolvedValueOnce(restored);
    failForCwd = secondary;
    await act(async () => restoreButton().click());

    const beforeRetry = targetListRequests();
    workspaceClient.getWorkspaceSessionLiveState.mockClear();
    await act(async () => {
      window.dispatchEvent(new Event('online'));
    });
    expect(workspaceClient.getWorkspaceSessionLiveState).toHaveBeenCalledWith(
      secondary,
    );
    expect(targetListRequests()).toBe(beforeRetry);
    expect(container!.querySelector('[role="alert"]')?.textContent).toContain(
      'Snapshot restored, but the session did not open.',
    );
    const refresh = refreshButton();
    expect(refresh.disabled).toBe(false);
    await act(async () => refresh.click());
    expect(targetListRequests()).toBe(beforeRetry + 1);
    expect(container!.querySelector('[role="alert"]')).toBeNull();
    expect(workspaceActions.restoreWorktreeSession).toHaveBeenCalledOnce();
    expect(restored.detach).toHaveBeenCalledOnce();
  });

  function restoreChild() {
    Array.from(container!.querySelectorAll('button'))
      .find(
        (button) =>
          button.textContent === 'Restore snapshot and switch to this session',
      )!
      .click();
  }

  it('allows repeated parent retries while another workspace cannot sync', async () => {
    targetCwd = primary;
    await renderPanel(undefined, true);
    const restored = restoredClient(primary);
    workspaceActions.restoreWorktreeSession.mockResolvedValueOnce(restored);
    failingLiveCwds = new Set([secondary]);
    failForCwd = primary;
    await act(async () => restoreChild());
    const alert = () => container!.querySelector('[role="alert"]')!;
    const retry = () => alert().querySelector('button')!.click();
    const message = alert().textContent;
    expect(message).toContain(
      'Snapshot restored, but the session did not open.',
    );
    const beforeRetry = targetListRequests();
    failForCwd = primary;
    await act(async () => retry());
    expect(targetListRequests()).toBe(beforeRetry + 1);
    expect(alert().textContent).toBe(message);
    await act(async () => retry());
    expect(targetListRequests()).toBe(beforeRetry + 2);
    expect(alert().textContent).toContain(secondary);
    expect(container!.textContent).not.toContain('Snapshot restored');
    expect(workspaceActions.restoreWorktreeSession).toHaveBeenCalledOnce();
    expect(restored.detach).toHaveBeenCalledOnce();
    expect(onOpenSession).not.toHaveBeenCalled();
  });

  it('retries only the catalog and clears the parent dialog alert after a secondary refresh failure', async () => {
    targetCwd = secondary;
    await renderPanel(undefined, true);
    const restored = restoredClient(secondary);
    workspaceActions.restoreWorktreeSession.mockResolvedValueOnce(restored);
    failForCwd = secondary;
    await act(async () => restoreChild());
    const alert = container!.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain(
      'Snapshot restored, but the session did not open.',
    );
    const retry = alert.querySelector('button')!;
    expect(retry).not.toBeNull();
    const beforeRetry = targetListRequests();
    await act(async () => retry.click());
    expect(targetListRequests()).toBe(beforeRetry + 1);
    expect(container!.querySelector('[role="alert"]')).toBeNull();
    expect(workspaceActions.restoreWorktreeSession).toHaveBeenCalledOnce();
    expect(restored.detach).toHaveBeenCalledOnce();
    expect(onOpenSession).not.toHaveBeenCalled();

    workspaceActions.restoreWorktreeSession.mockRejectedValueOnce(
      new Error('private restore detail'),
    );
    await act(async () => restoreChild());
    const nextAlert = container!.querySelector('[role="alert"]')!;
    expect(nextAlert.textContent).toContain(
      'Could not confirm snapshot restoration.',
    );
    expect(nextAlert.querySelector('button')).toBeNull();
  });

  it.each([
    [secondary, primary],
    [secondary, '/work/third'],
    [primary, secondary],
  ])(
    'opens %s without waiting for live-state in %s',
    async (target, failing) => {
      connectionState.capabilities!.workspaces!.push({
        id: 'w-t',
        cwd: '/work/third',
        primary: false,
        trusted: true,
      });
      targetCwd = target;
      await renderPanel();
      const restored = restoredClient(target);
      workspaceActions.restoreWorktreeSession.mockResolvedValueOnce(restored);
      onOpenSession.mockImplementationOnce((...args) =>
        args[4].onRestoreAccepted(),
      );
      const beforeRestore = targetListRequests();
      workspaceClient.getWorkspaceSessionLiveState.mockClear();
      failingLiveCwds = new Set([failing]);
      await act(async () => restoreButton().click());
      expect(workspaceClient.getWorkspaceSessionLiveState).toHaveBeenCalledWith(
        failing,
      );
      expect(targetListRequests()).toBe(beforeRestore + 1);
      expect(onOpenSession).toHaveBeenCalledOnce();
      expect(restored.detach).not.toHaveBeenCalled();
    },
  );

  it('still opens a restored secondary session if only the primary refresh fails', async () => {
    targetCwd = secondary;
    await renderPanel();
    const button = restoreButton();
    const restored = restoredClient(secondary);
    workspaceActions.restoreWorktreeSession.mockResolvedValueOnce(restored);
    onOpenSession.mockImplementationOnce((...args) =>
      args[4].onRestoreAccepted(),
    );
    failForCwd = primary;
    await act(async () => button.click());
    expect(onOpenSession).toHaveBeenCalledOnce();
    expect(restored.detach).not.toHaveBeenCalled();
    expect(container!.textContent).toContain('private catalog detail');
  });

  it('hides raw catalog errors while a restore is in flight', async () => {
    targetCwd = primary;
    connectionState.capabilities!.features = [
      'session_worktree_restore_v1',
      'workspace_qualified_rest_core',
    ];
    await renderPanel();
    let resolveRestore!: (client: DaemonSessionClient) => void;
    workspaceActions.restoreWorktreeSession.mockReturnValueOnce(
      new Promise<DaemonSessionClient>((resolve) => {
        resolveRestore = resolve;
      }),
    );

    await act(async () => restoreButton().click());
    const beforeOnline = targetListRequests();
    failForCwd = primary;
    await act(async () => {
      window.dispatchEvent(new Event('online'));
    });
    expect(targetListRequests()).toBe(beforeOnline + 1);
    expect(failForCwd).toBeNull();
    expect(container!.querySelectorAll('[role="alert"]')).toHaveLength(0);
    expect(container!.textContent).not.toContain('private catalog detail');

    const restored = restoredClient(primary);
    onOpenSession.mockImplementationOnce((...args) =>
      args[4].onRestoreAccepted(),
    );
    await act(async () => {
      resolveRestore(restored);
      await Promise.resolve();
    });
    expect(onOpenSession).toHaveBeenCalledOnce();
    expect(restored.detach).not.toHaveBeenCalled();
  });

  it('bypasses live-state backoff only for the restored workspace', async () => {
    vi.useFakeTimers();
    try {
      const third = '/work/third';
      connectionState.capabilities!.workspaces!.push({
        id: 'w-t',
        cwd: third,
        primary: false,
        trusted: true,
      });
      targetCwd = secondary;
      await renderPanel();

      // Park all three workspaces in live-state error backoff.
      failingLiveCwds = new Set([primary, secondary, third]);
      await act(async () => {
        window.dispatchEvent(new Event('online'));
      });
      expect(workspaceClient.getWorkspaceSessionLiveState).toHaveBeenCalledWith(
        primary,
      );
      expect(workspaceClient.getWorkspaceSessionLiveState).toHaveBeenCalledWith(
        secondary,
      );
      expect(workspaceClient.getWorkspaceSessionLiveState).toHaveBeenCalledWith(
        third,
      );

      // Restore secondary during backoff: only secondary bypasses retryAt.
      failingLiveCwds = new Set([primary, third]);
      workspaceClient.getWorkspaceSessionLiveState.mockClear();
      const restored = restoredClient(secondary);
      workspaceActions.restoreWorktreeSession.mockResolvedValueOnce(restored);
      onOpenSession.mockImplementationOnce((...args) =>
        args[4].onRestoreAccepted(),
      );

      const beforeRestore = targetListRequests();
      await act(async () => restoreButton().click());
      expect(workspaceClient.getWorkspaceSessionLiveState).toHaveBeenCalledWith(
        secondary,
      );
      expect(
        workspaceClient.getWorkspaceSessionLiveState,
      ).not.toHaveBeenCalledWith(primary);
      expect(
        workspaceClient.getWorkspaceSessionLiveState,
      ).not.toHaveBeenCalledWith(third);
      expect(targetListRequests()).toBe(beforeRestore + 1);
      expect(onOpenSession).toHaveBeenCalledOnce();
      expect(restored.detach).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('respects non-live-state catalog backoff on resume and allows manual retry', async () => {
    vi.useFakeTimers();
    try {
      targetCwd = secondary;
      connectionState.capabilities!.features = [
        'session_worktree_restore_v1',
        'workspace_qualified_rest_core',
      ];
      await renderPanel();
      const restored = restoredClient(secondary);
      workspaceActions.restoreWorktreeSession.mockResolvedValueOnce(restored);
      failForCwd = secondary;
      await act(async () => restoreButton().click());

      const beforeResume = targetListRequests();
      await act(async () => {
        window.dispatchEvent(new Event('online'));
      });
      expect(targetListRequests()).toBe(beforeResume);
      expect(container!.querySelector('[role="alert"]')?.textContent).toContain(
        'Snapshot restored, but the session did not open.',
      );

      const refresh = refreshButton();
      expect(refresh.disabled).toBe(false);
      await act(async () => refresh.click());
      expect(targetListRequests()).toBe(beforeResume + 1);
      expect(container!.querySelector('[role="alert"]')).toBeNull();
      expect(workspaceActions.restoreWorktreeSession).toHaveBeenCalledOnce();
      expect(restored.detach).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps suppressing secondary list errors after the 30s automatic retry publishes a new Error', async () => {
    vi.useFakeTimers();
    try {
      targetCwd = secondary;
      connectionState.capabilities!.features = [
        'session_worktree_restore_v1',
        'workspace_qualified_rest_core',
      ];
      await renderPanel();
      const restored = restoredClient(secondary);
      workspaceActions.restoreWorktreeSession.mockResolvedValueOnce(restored);
      failForCwd = secondary;
      await act(async () => restoreButton().click());

      const cards = container!.querySelector<HTMLButtonElement>(
        '[data-testid="overview-view-cards"]',
      )!;
      await act(async () => cards.click());
      expect(container!.querySelectorAll('[role="alert"]')).toHaveLength(1);

      const beforeAutoRetry = targetListRequests();
      failForCwd = secondary;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(targetListRequests()).toBe(beforeAutoRetry + 1);
      const alerts = Array.from(
        container!.querySelectorAll('[role="alert"]'),
        (alert) => alert.textContent,
      );
      expect(alerts).toEqual([
        'Snapshot restored, but the session did not open. Refresh the session list and open it again.',
      ]);
      expect(container!.textContent).not.toContain('private catalog detail');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps refreshing disabled when a restore refresh fails during an in-flight toolbar refresh', async () => {
    targetCwd = primary;
    connectionState.capabilities!.features = [
      'session_worktree_restore_v1',
      'workspace_qualified_rest_core',
    ];
    await renderPanel();

    let resolveSecondaryRefresh:
      | ((value: { sessions: never[] }) => void)
      | undefined;
    const baseList = listForCwd.getMockImplementation()!;
    listForCwd.mockImplementation(async (cwd: string) => {
      if (cwd === secondary && !resolveSecondaryRefresh) {
        return new Promise<{ sessions: never[] }>((resolve) => {
          resolveSecondaryRefresh = resolve;
        });
      }
      return baseList(cwd);
    });

    try {
      const refresh = refreshButton();
      await act(async () => refresh.click());
      expect(refresh.disabled).toBe(true);
      expect(resolveSecondaryRefresh).toBeDefined();

      const restored = restoredClient(primary);
      workspaceActions.restoreWorktreeSession.mockResolvedValueOnce(restored);
      failForCwd = primary;
      await act(async () => restoreButton().click());

      expect(container!.querySelector('[role="alert"]')?.textContent).toContain(
        'Snapshot restored, but the session did not open.',
      );
      expect(refresh.disabled).toBe(true);

      const beforeBlockedClick = targetListRequests();
      await act(async () => refresh.click());
      expect(targetListRequests()).toBe(beforeBlockedClick);

      await act(async () => {
        resolveSecondaryRefresh!({ sessions: [] });
        await Promise.resolve();
      });
      await vi.waitFor(() => expect(refresh.disabled).toBe(false));

      await act(async () => refresh.click());
      expect(targetListRequests()).toBe(beforeBlockedClick + 1);
      expect(container!.querySelector('[role="alert"]')).toBeNull();
    } finally {
      listForCwd.mockImplementation(baseList);
    }
  });

  it('allows retrying after both reconciliation attempts see version changes and polling then fails', async () => {
    vi.useFakeTimers();
    const live = workspaceClient.getWorkspaceSessionLiveState;
    const baseLive = live.getMockImplementation()!;
    try {
      targetCwd = primary;
      await renderPanel();

      let revision = 0;
      live.mockImplementation(async (cwd) => {
        if (cwd !== secondary) return baseLive(cwd);
        if (revision === 3) throw new Error('live-state unavailable');
        const result = await baseLive(cwd);
        result.catalogVersion.revision = ++revision;
        return result;
      });
      const refresh = refreshButton();
      await act(async () => refresh.click());
      expect(revision).toBe(3);
      live.mockClear();

      const restored = restoredClient(primary);
      workspaceActions.restoreWorktreeSession.mockResolvedValueOnce(restored);
      failForCwd = primary;
      await act(async () => restoreButton().click());

      expect(container!.querySelector('[role="alert"]')?.textContent).toContain(
        'Snapshot restored, but the session did not open.',
      );
      expect(refresh.disabled).toBe(false);

      // Advance 120s while secondary keeps failing in backoff.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000);
      });
      expect(refresh.disabled).toBe(false);
      expect(container!.querySelector('[role="alert"]')?.textContent).toContain(
        'Snapshot restored, but the session did not open.',
      );

      const primaryBeforeRetry = targetListRequests();
      const secondaryRequests = () =>
        live.mock.calls.filter(([cwd]) => cwd === secondary).length;
      const secondaryLiveBeforeRetry = secondaryRequests();
      expect(secondaryLiveBeforeRetry).toBeGreaterThanOrEqual(5);

      await act(async () => refresh.click());

      expect(targetListRequests()).toBe(primaryBeforeRetry + 1);
      expect(secondaryRequests()).toBe(secondaryLiveBeforeRetry);
      expect(workspaceActions.restoreWorktreeSession).toHaveBeenCalledOnce();
      expect(container!.querySelector('[role="alert"]')).toBeNull();
    } finally {
      live.mockImplementation(baseLive);
      vi.useRealTimers();
    }
  });

  it.each([
    [primary, secondary],
    [secondary, primary],
  ])(
    'allows retrying %s when a toolbar refresh hits live-state backoff in %s',
    async (target, failing) => {
      targetCwd = target;
      await renderPanel();
      failingLiveCwds = new Set([failing]);
      const live = workspaceClient.getWorkspaceSessionLiveState;
      live.mockClear();
      await act(async () => refreshButton().click());
      expect(live).toHaveBeenCalledWith(failing);

      workspaceActions.restoreWorktreeSession.mockResolvedValueOnce(
        restoredClient(target),
      );
      failForCwd = target;
      await act(async () => restoreButton().click());
      expect(container!.textContent).toContain('Snapshot restored');
      expect(refreshButton().disabled).toBe(false);

      const beforeRetry = targetListRequests();
      live.mockClear();
      await act(async () => refreshButton().click());
      expect(targetListRequests()).toBe(beforeRetry + 1);
      expect(live).not.toHaveBeenCalledWith(failing);
      expect(workspaceActions.restoreWorktreeSession).toHaveBeenCalledOnce();
      expect(container!.textContent).not.toContain('Snapshot restored');
    },
  );

  async function startPendingRetry() {
    const retry = Promise.withResolvers<void>();
    const baseList = listForCwd.getMockImplementation()!;
    const before = targetListRequests();
    listForCwd.mockImplementation(async (cwd) => {
      if (cwd === targetCwd) await retry.promise;
      return baseList(cwd);
    });
    try {
      await act(async () => refreshButton().click());
      expect(targetListRequests()).toBe(before + 1);
      expect(refreshButton().disabled).toBe(true);
    } finally {
      listForCwd.mockImplementation(baseList);
    }
    return async () => {
      await act(async () => retry.resolve());
      expect(refreshButton().disabled).toBe(false);
    };
  }

  it.each([
    [primary, secondary],
    [secondary, primary],
  ])(
    'keeps %s errors hidden when %s also fails during its retry',
    async (first, next) => {
      targetCwd = first;
      const baseList = listForCwd.getMockImplementation()!;
      listForCwd.mockImplementation(async (cwd) => {
        const page = await baseList(cwd);
        return cwd === next
          ? {
              sessions: [
                { ...removedSession(next), displayName: 'Other snapshot' },
              ],
            }
          : page;
      });
      const restore = async (cwd: string, label: string) => {
        const button = Array.from(
          container!.querySelectorAll<HTMLButtonElement>(
            '[data-web-shell-session-restore-worktree]',
          ),
        ).find((element) =>
          element.closest('tr')?.textContent?.includes(label),
        )!;
        const restored = restoredClient(cwd);
        workspaceActions.restoreWorktreeSession.mockResolvedValueOnce(restored);
        failForCwd = cwd;
        await act(async () => button.click());
        expect(restored.detach).toHaveBeenCalledOnce();
        expect(failForCwd).toBeNull();
      };
      const expectRecoveryOnly = () => {
        const alerts = container!.querySelectorAll('[role="alert"]');
        expect(alerts).toHaveLength(1);
        expect(alerts[0]?.textContent).toContain('Snapshot restored');
        expect(container!.textContent).not.toContain('private catalog detail');
      };
      try {
        await renderPanel();
        await restore(first, 'Reclaimed session');
        const finishRetry = await startPendingRetry();
        await restore(next, 'Other snapshot');
        expect(refreshButton().disabled).toBe(true);
        expectRecoveryOnly();
        const cards = container!.querySelector<HTMLButtonElement>(
          '[data-testid="overview-view-cards"]',
        )!;
        await act(async () => cards.click());
        expectRecoveryOnly();
        await finishRetry();
        expectRecoveryOnly();
        await act(async () => refreshButton().click());
        expect(container!.querySelector('[role="alert"]')).toBeNull();
        expect(workspaceActions.restoreWorktreeSession).toHaveBeenCalledTimes(
          2,
        );
      } finally {
        listForCwd.mockImplementation(baseList);
      }
    },
  );

  it('disables refresh and drops duplicate clicks while a restore retry is in flight', async () => {
    targetCwd = primary;
    connectionState.capabilities!.features = [
      'session_worktree_restore_v1',
      'workspace_qualified_rest_core',
    ];
    await renderPanel();

    const restored = restoredClient(primary);
    workspaceActions.restoreWorktreeSession.mockResolvedValueOnce(restored);
    failForCwd = primary;
    await act(async () => restoreButton().click());

    const beforeRetry = targetListRequests();
    const finishRetry = await startPendingRetry();
    await act(async () => refreshButton().click());
    expect(targetListRequests()).toBe(beforeRetry + 1);
    await finishRetry();
    expect(container!.querySelector('[role="alert"]')).toBeNull();
  });

  it('keeps refresh disabled and raw catalog errors suppressed if a sibling action clears the alert mid-retry', async () => {
    targetCwd = primary;
    connectionState.capabilities!.features = [
      'session_worktree_restore_v1',
      'workspace_qualified_rest_core',
      'workspace_session_metadata',
    ];
    await renderPanel();

    const restored = restoredClient(primary);
    workspaceActions.restoreWorktreeSession.mockResolvedValueOnce(restored);
    failForCwd = primary;
    await act(async () => restoreButton().click());

    const finishRetry = await startPendingRetry();
    const rename = container!.querySelector<HTMLButtonElement>(
      'button[aria-label^="Rename"]',
    );
    expect(rename).not.toBeNull();
    await act(async () => rename!.click());

    expect(container!.querySelector('[role="alert"]')).toBeNull();
    expect(refreshButton().disabled).toBe(true);
    expect(container!.textContent).not.toContain('private catalog detail');
    await finishRetry();
  });
});
