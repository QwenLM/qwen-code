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
  DaemonHttpError,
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

let scopedSessions: DaemonSessionSummary[] = [];
let scopedError: Error | undefined;
const sessionsReload = vi.fn(async () => scopedSessions);

const workspaceClient = {
  listWorkspaceSessionsPage: vi.fn(async () => ({ sessions: [] })),
  workspaceByCwd: vi.fn(() => ({
    listWorkspaceSessionsPage: vi.fn(async () => ({ sessions: [] })),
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

const workspaceActions = {
  deleteSession: vi.fn(),
  archiveSession: vi.fn(),
  renameSession: vi.fn(),
  bindSessionPr: vi.fn(),
  exportSession: vi.fn(),
  restoreWorktreeSession: vi.fn(),
};

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => connectionState,
  useActions: () => workspaceActions,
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

vi.mock('../hooks/useScopedSessions', () => ({
  useScopedSessions: () => ({
    sessions: scopedSessions,
    loading: false,
    error: scopedError,
    reload: sessionsReload,
  }),
}));

vi.mock('../session-catalog/workspace-session-live-state', () => ({
  useWorkspaceSessionLiveState: () => new Map(),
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

describe('SessionOverviewPanel worktree snapshot restore handoff and errors', () => {
  const cwd = '/work/secondary';
  let container: HTMLDivElement | null = null;
  let portalRoot: HTMLDivElement | null = null;
  let root: Root | null = null;
  const onOpenSession = vi.fn();

  function restoredClient() {
    return {
      sessionId: 'removed-session',
      workspaceCwd: cwd,
      detach: vi.fn(async () => undefined),
    } as unknown as DaemonSessionClient & { detach: ReturnType<typeof vi.fn> };
  }

  function restoreButton(): HTMLButtonElement {
    const button = container!.querySelector<HTMLButtonElement>(
      '[data-web-shell-session-restore-worktree]',
    );
    expect(button).not.toBeNull();
    return button!;
  }

  function renderPanel() {
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <SessionOverviewPanel
              onBack={vi.fn()}
              onOpenSession={onOpenSession}
              workspaceCwd={cwd}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    scopedError = undefined;
    connectionState = {
      sessionId: 's-current',
      workspaceCwd: '/work/primary',
      capabilities: {
        features: ['session_worktree_restore_v1'],
        workspaceCwd: '/work/primary',
        workspaces: [
          { id: 'w-p', cwd: '/work/primary', primary: true, trusted: true },
          { id: 'w-s', cwd, primary: false, trusted: true },
        ],
      },
    };
    scopedSessions = [
      {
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
      },
    ];
    container = document.createElement('div');
    portalRoot = document.createElement('div');
    document.body.appendChild(container);
    document.body.appendChild(portalRoot);
    root = createRoot(container);
    renderPanel();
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

  it.each([false, true])(
    'waits for restore acceptance before cleanup (accepted: %s)',
    async (accepted) => {
      const restored = restoredClient();
      workspaceActions.restoreWorktreeSession.mockResolvedValueOnce(restored);
      let finish!: () => void;
      onOpenSession.mockImplementationOnce(
        (_id, _cwd, _context, _client, options) =>
          new Promise<void>((resolve) => {
            finish = () => {
              if (accepted) options.onRestoreAccepted();
              resolve();
            };
          }),
      );
      await act(async () => restoreButton().click());
      expect(restoreButton().disabled).toBe(true);
      expect(restored.detach).not.toHaveBeenCalled();
      await act(async () => finish());
      expect(restored.detach).toHaveBeenCalledTimes(accepted ? 0 : 1);
      expect(restoreButton().disabled).toBe(false);
    },
  );

  it.each([
    [
      new DaemonHttpError(
        409,
        { code: 'worktree_restore_active', error: 'private detail' },
        'POST',
      ),
      'The session is busy. Wait for the current operation to finish, then refresh the session list.',
    ],
    [
      new Error('private detail'),
      'Could not confirm snapshot restoration. Check the connection and refresh the session list before retrying.',
    ],
  ] as const)(
    'shows safe guidance and releases busy state: %s',
    async (error, message) => {
      workspaceActions.restoreWorktreeSession.mockRejectedValueOnce(error);
      const button = restoreButton();
      await act(async () => {
        button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      await vi.waitFor(() => expect(button.disabled).toBe(false));
      expect(container!.querySelector('[role="alert"]')?.textContent).toBe(
        message,
      );
      expect(container!.textContent).not.toContain('private detail');
      expect(workspaceActions.restoreWorktreeSession).toHaveBeenCalledOnce();
      expect(onOpenSession).not.toHaveBeenCalled();
    },
  );

  it('keeps unrelated catalog list errors visible alongside restore failure feedback', async () => {
    scopedError = new Error('unrelated list failure');
    renderPanel();
    const restored = restoredClient();
    workspaceActions.restoreWorktreeSession.mockResolvedValueOnce(restored);
    sessionsReload.mockRejectedValueOnce(new Error('refresh failed'));
    await act(async () => restoreButton().click());
    await vi.waitFor(() => expect(restoreButton().disabled).toBe(false));
    const alerts = Array.from(
      container!.querySelectorAll('[role="alert"]'),
    ).map((alert) => alert.textContent);
    expect(alerts).toEqual([
      'Snapshot restored, but the session did not open. Refresh the session list and open it again.',
      'Failed to load sessions: unrelated list failure',
    ]);
    expect(restored.detach).toHaveBeenCalledOnce();
    expect(onOpenSession).not.toHaveBeenCalled();
  });
});
