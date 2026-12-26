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

if (!globalThis.PointerEvent) {
  globalThis.PointerEvent = MouseEvent as typeof PointerEvent;
}
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
}
if (!window.matchMedia) {
  window.matchMedia = () =>
    ({
      matches: true,
      media: '',
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList;
}

const sessionCatalogController = vi.hoisted(() => ({
  refreshWorkspace: vi.fn(),
  renamed: vi.fn(),
}));

let connectionState: {
  sessionId?: string;
  capabilities?: DaemonCapabilities;
  workspaceCwd?: string;
};
let sessionsState: {
  sessions: DaemonSessionSummary[];
  loading: boolean;
};

const sessionsReload = vi.fn(async () => sessionsState.sessions);
const moveSession = vi.fn(
  async (sessionId: string, opts: { targetCwd: string }) => ({
    sessionId,
    workspaceCwd: opts.targetCwd,
  }),
);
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
  moveSession,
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
  useScopedSessions: () => ({ ...sessionsState, reload: sessionsReload }),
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

describe('SessionOverviewPanel session move', () => {
  let container: HTMLDivElement;
  let portalRoot: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    connectionState = {
      workspaceCwd: '/repo/a',
      capabilities: {
        features: [
          'session_archive',
          'session_move_v1',
          'session_move_worktree_v1',
          'workspace_qualified_rest_core',
        ],
        workspaceCwd: '/repo/a',
        workspaces: [
          { id: 'ws-a', cwd: '/repo/a', primary: true, trusted: true },
          { id: 'ws-b', cwd: '/repo/b', primary: false, trusted: true },
        ],
      },
    };
    sessionsState = {
      loading: false,
      sessions: [
        {
          sessionId: 'wt-1',
          displayName: 'Worktree Session',
          workspaceCwd: '/repo/a',
          updatedAt: '2026-12-23T01:00:00Z',
          worktree: {
            slug: 'feat-wt',
            path: '/repo/a/.qwen/worktrees/feat-wt',
            branch: 'feat/wt',
          },
        },
        {
          sessionId: 's-2',
          displayName: 'Plain Session',
          workspaceCwd: '/repo/a',
          updatedAt: '2026-12-23T00:30:00Z',
        },
      ],
    };
    container = document.createElement('div');
    portalRoot = document.createElement('div');
    document.body.appendChild(container);
    document.body.appendChild(portalRoot);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    portalRoot.remove();
  });

  function installMatchMediaMock(mobile: boolean) {
    const original = window.matchMedia;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn(
        (query: string): MediaQueryList =>
          ({
            matches: query === '(max-width: 767px)' ? mobile : false,
            media: query,
            onchange: null,
            addListener: () => {},
            removeListener: () => {},
            addEventListener: () => {},
            removeEventListener: () => {},
            dispatchEvent: () => true,
          }) as MediaQueryList,
      ),
    });
    return {
      restore() {
        Object.defineProperty(window, 'matchMedia', {
          configurable: true,
          writable: true,
          value: original,
        });
      },
    };
  }

  const flushTimers = () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
    });

  async function renderPanel() {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <SessionOverviewPanel onOpenSession={vi.fn()} />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
      await Promise.resolve();
    });
  }

  async function pickTarget(label: string) {
    const target = [
      ...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
    ].find((btn) => btn.textContent?.includes(label));
    expect(target).toBeDefined();
    await act(async () => {
      target!.click();
      await Promise.resolve();
    });
  }

  it('moves a worktree session from the desktop row action button', async () => {
    await renderPanel();

    const moveButtons = container.querySelectorAll<HTMLButtonElement>(
      '[data-web-shell-overview-row-move]',
    );
    expect(moveButtons.length).toBe(2);

    await act(async () => {
      moveButtons[0]!.click();
      await Promise.resolve();
    });

    await pickTarget('/repo/b');

    expect(moveSession).toHaveBeenCalledWith('wt-1', {
      targetCwd: '/repo/b',
      workspaceCwd: '/repo/a',
    });
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
      '/repo/a',
    );
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
      '/repo/b',
    );
  });

  it('moves multiple selected sessions from the desktop bulk toolbar', async () => {
    await renderPanel();

    const rowCheckboxes = [
      ...container.querySelectorAll<HTMLElement>('tbody [role="checkbox"]'),
    ];
    expect(rowCheckboxes.length).toBe(2);
    await act(async () => {
      rowCheckboxes[0]!.click();
      rowCheckboxes[1]!.click();
      await Promise.resolve();
    });

    const bulkMoveBtn = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-overview-bulk-move]',
    );
    expect(bulkMoveBtn).not.toBeNull();
    expect(bulkMoveBtn?.disabled).toBe(false);

    await act(async () => {
      bulkMoveBtn!.click();
      await Promise.resolve();
    });

    await pickTarget('/repo/b');

    expect(moveSession).toHaveBeenCalledTimes(2);
    expect(moveSession).toHaveBeenCalledWith('wt-1', {
      targetCwd: '/repo/b',
      workspaceCwd: '/repo/a',
    });
    expect(moveSession).toHaveBeenCalledWith('s-2', {
      targetCwd: '/repo/b',
      workspaceCwd: '/repo/a',
    });
  });

  it('shows the worktree hint when a live worktree session is moved', async () => {
    await renderPanel();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-overview-row-move]')!
        .click();
      await Promise.resolve();
    });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      'Worktree sessions move their branch and local changes',
    );
  });

  it('omits the worktree hint when the worktree was already removed', async () => {
    sessionsState.sessions = [
      {
        sessionId: 'wt-removed',
        displayName: 'Removed Worktree',
        workspaceCwd: '/repo/a',
        worktree: {
          slug: 'gone',
          path: '/repo/a/.qwen/worktrees/gone',
          branch: 'feat/gone',
          worktreeRemoved: { archiveKey: 'gone' },
        },
      },
    ];
    await renderPanel();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-overview-row-move]')!
        .click();
      await Promise.resolve();
    });
    expect(
      document.querySelector('[role="dialog"]')?.textContent,
    ).not.toContain('Worktree sessions move their branch');
  });

  it('fits all seven desktop row actions in the widened actions column', async () => {
    connectionState.capabilities = {
      ...connectionState.capabilities!,
      features: [
        ...(connectionState.capabilities?.features ?? []),
        'workspace_session_metadata',
        'session_export',
      ],
    };
    await renderPanel();

    const headerCells = [
      ...container.querySelectorAll<HTMLTableCellElement>('thead th'),
    ];
    const actionsHeader = headerCells[headerCells.length - 1]!;
    expect(actionsHeader.textContent).toContain('Actions');
    expect(actionsHeader.style.width).toBe('220px');
    const firstRow = container.querySelector('tbody tr');
    expect(firstRow).not.toBeNull();
    const actionsCell = firstRow!.querySelector('td:last-child');
    expect(
      actionsCell?.querySelectorAll('button').length,
    ).toBeGreaterThanOrEqual(7);
  });

  it('moves a session from the mobile action sheet and restores focus', async () => {
    const media = installMatchMediaMock(true);
    try {
      await renderPanel();
      const rowTrigger = container.querySelector<HTMLButtonElement>(
        '[data-web-shell-overview-row-actions]',
      )!;
      await act(async () => {
        rowTrigger.click();
        await Promise.resolve();
      });
      await flushTimers();

      const moveItem = portalRoot.querySelector<HTMLButtonElement>(
        '[data-web-shell-session-move]',
      );
      expect(moveItem).not.toBeNull();
      await act(async () => {
        moveItem!.click();
        await Promise.resolve();
      });
      await flushTimers();

      await pickTarget('/repo/b');
      await flushTimers();
      expect(moveSession).toHaveBeenCalledWith('wt-1', {
        targetCwd: '/repo/b',
        workspaceCwd: '/repo/a',
      });
      expect(document.activeElement).toBe(rowTrigger);
    } finally {
      media.restore();
    }
  });

  it('moves the selection from the mobile batch sheet and restores focus', async () => {
    const media = installMatchMediaMock(true);
    try {
      await renderPanel();
      const selectToggle = container.querySelector<HTMLButtonElement>(
        '[data-web-shell-overview-mobile-select-toggle]',
      )!;
      await act(async () => {
        selectToggle.click();
        await Promise.resolve();
      });
      const checkbox = container.querySelector<HTMLElement>(
        'button[role="checkbox"][aria-label="Select Plain Session"]',
      );
      expect(checkbox).not.toBeNull();
      await act(async () => {
        checkbox!.click();
        await Promise.resolve();
      });
      const batchMore = container.querySelector<HTMLButtonElement>(
        '[data-web-shell-overview-mobile-batch-more]',
      )!;
      expect(batchMore.disabled).toBe(false);
      await act(async () => {
        batchMore.click();
        await Promise.resolve();
      });
      await flushTimers();

      const moveItem = portalRoot.querySelector<HTMLButtonElement>(
        '[data-web-shell-overview-mobile-batch-move]',
      );
      expect(moveItem).not.toBeNull();
      await act(async () => {
        moveItem!.click();
        await Promise.resolve();
      });
      await flushTimers();

      await pickTarget('/repo/b');
      await flushTimers();
      expect(moveSession).toHaveBeenCalledWith('s-2', {
        targetCwd: '/repo/b',
        workspaceCwd: '/repo/a',
      });
      expect(document.activeElement).toBe(
        container.querySelector<HTMLElement>(
          '[data-web-shell-overview-mobile-selection-cancel]',
        ),
      );
    } finally {
      media.restore();
    }
  });
});
