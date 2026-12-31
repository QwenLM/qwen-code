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

async function listForCwd(cwd: string) {
  if (failForCwd === cwd) {
    failForCwd = null;
    throw new Error(
      'GET /workspaces/:workspace/sessions: private catalog detail',
    );
  }
  return { sessions: [removedSession(cwd)] };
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

const workspaceClient = {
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

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => connectionState,
  useActions: () => workspaceActions,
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

  function renderPanel(workspaceCwd?: string) {
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <SessionOverviewPanel
              onBack={vi.fn()}
              onOpenSession={onOpenSession}
              includeOtherWorkspaces={false}
              workspaceCwd={workspaceCwd}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
  }

  async function restoreButton() {
    let button: HTMLButtonElement | null = null;
    await vi.waitFor(() => {
      button = container!.querySelector<HTMLButtonElement>(
        '[data-web-shell-session-restore-worktree]',
      );
      expect(button).not.toBeNull();
    });
    return button!;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    failForCwd = null;
    connectionState = {
      sessionId: 's-current',
      workspaceCwd: primary,
      capabilities: {
        features: [
          'session_worktree_restore_v1',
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
    ['workspace-locked', secondary],
    ['unlocked primary', undefined],
  ] as const)(
    'reports a locked list refresh failure once without raw catalog text (%s)',
    async (_name, workspaceCwd) => {
      const targetCwd = workspaceCwd ?? primary;
      renderPanel(workspaceCwd);
      const button = await restoreButton();
      const restored = restoredClient(targetCwd);
      workspaceActions.restoreWorktreeSession.mockResolvedValueOnce(restored);
      failForCwd = targetCwd;
      await act(async () => button.click());
      await vi.waitFor(() =>
        expect(container!.querySelector('[role="alert"]')).not.toBeNull(),
      );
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
    },
  );
});
