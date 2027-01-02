// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonCapabilities,
  DaemonSessionSummary,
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
    reload: vi.fn(async () => scopedSessions),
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

describe('SessionOverviewPanel onSessionsDeleted callback', () => {
  let container: HTMLDivElement | null = null;
  let portalRoot: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    connectionState = {
      sessionId: 's-current',
      workspaceCwd: '/w',
      capabilities: {
        features: ['session_archive', 'session_delete_idle_guard'],
        workspaceCwd: '/w',
        workspaces: [{ id: 'w-p', cwd: '/w', primary: true, trusted: true }],
      },
    };
    scopedSessions = [
      {
        sessionId: 's-ok',
        workspaceCwd: '/w',
        displayName: 'Session OK',
        clientCount: 0,
        updatedAt: '2026-01-01T00:00:00Z',
      },
      {
        sessionId: 's-fail',
        workspaceCwd: '/w',
        displayName: 'Session Fail',
        clientCount: 0,
        updatedAt: '2026-01-01T00:00:01Z',
      },
    ];
    container = document.createElement('div');
    portalRoot = document.createElement('div');
    document.body.append(container, portalRoot);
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

  it('reports only the succeeded session ids on a partial bulk delete', async () => {
    workspaceClient.deleteSessionsData.mockResolvedValue({
      removed: ['s-ok'],
      notFound: [],
      errors: [{ sessionId: 's-fail', error: 'locked' }],
    });
    const onSessionsDeleted = vi.fn();

    act(() => {
      root!.render(
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <I18nProvider initialLanguage="en">
            <SessionOverviewPanel
              onOpenSession={vi.fn()}
              onSessionsDeleted={onSessionsDeleted}
            />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
    });

    const selectAll = container!.querySelector<HTMLButtonElement>(
      'thead [data-slot="checkbox"]',
    );
    expect(selectAll).not.toBeNull();
    act(() => {
      selectAll!.click();
    });

    const bulkDeleteBtn = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) => btn.textContent?.trim() === 'Delete');
    expect(bulkDeleteBtn).toBeDefined();
    act(() => {
      bulkDeleteBtn!.click();
    });

    const confirmBtn = Array.from(
      portalRoot!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) => btn.textContent?.trim() === 'Delete');
    expect(confirmBtn).toBeDefined();
    await act(async () => {
      confirmBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(workspaceClient.deleteSessionsData).toHaveBeenCalledWith(
      expect.arrayContaining(['s-ok', 's-fail']),
    );
    expect(onSessionsDeleted).toHaveBeenCalledTimes(1);
    expect(onSessionsDeleted).toHaveBeenCalledWith(['s-ok']);
  });
});
