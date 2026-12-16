// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import {
  DAEMON_APPROVAL_MODES,
  createSidebarMocks,
  installSidebarDomShims,
  sidebarSessionPage,
  staticSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';

const mocks = createSidebarMocks({
  connectionCapabilities: { qwenCodeVersion: '0.30.0', features: [] },
});

const pinnedHookCalls: Array<{ enabled?: boolean; autoLoad?: boolean }> = [];

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DAEMON_APPROVAL_MODES,
  useConnection: () => mocks.connection,
  useActions: () => mocks.actions,
  useWorkspace: () => mocks.workspace,
  useWorkspaceActions: () => mocks.workspaceActions,
  useChannels: () => mocks.channels,
  useSessions: (options?: { archiveState?: string; group?: string }) =>
    sidebarSessionPage(mocks, options),
}));

vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useWebShellSessions: (options?: {
    enabled?: boolean;
    autoLoad?: boolean;
    archiveState?: string;
    group?: string;
  }) => {
    if (options?.group === 'pinned') {
      pinnedHookCalls.push({
        enabled: options.enabled,
        autoLoad: options.autoLoad,
      });
    }
    return {
      ...sidebarSessionPage(mocks, options),
      catalogQuery: {
        routeKind: 'legacy' as const,
        workspaceCwd: '/project',
        options: { pageSize: 1000, archiveState: 'active' as const },
      },
    };
  },
  useSessionCatalogController: () => ({
    refreshQueries: mocks.refreshSessionCatalogQueries,
    invalidateWorkspace: vi.fn(),
    refreshWorkspace: vi.fn(),
    renamed: vi.fn(),
  }),
  useSessionCatalogPolling: () => undefined,
  useSessionCatalogQuery: () => staticSidebarSessionCatalogQuery(),
  useSessionCatalogQueries: mocks.useSessionCatalogQueries,
}));

vi.mock('./use-closed-activity-attention', () => ({
  useClosedActivityAttention: () => [],
}));

const { I18nProvider } = await import('../../i18n');
const { BrandProvider } = await import('../../brandContext');
const { WebShellSidebar } = await import('./WebShellSidebar');

installSidebarDomShims();
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const flatCapabilities = { qwenCodeVersion: '0.30.0', features: [] };
const organizationCapabilities = {
  qwenCodeVersion: '0.30.0',
  features: ['session_organization'],
};
const liveStateCapabilities = {
  qwenCodeVersion: '0.30.0',
  features: [
    'session_organization',
    'workspace_qualified_rest_core',
    'workspace_session_live_state',
  ],
  workspaces: [
    { id: 'ws-primary', cwd: '/project', primary: true, trusted: true },
  ],
};

function enableLiveStatePrimary() {
  mocks.connection.capabilities = liveStateCapabilities;
  mocks.workspace.capabilities = {
    ...liveStateCapabilities,
    workspaceCwd: '/project',
  };
  const client = mocks.workspace.client as unknown as {
    getWorkspaceSessionLiveState?: ReturnType<typeof vi.fn>;
  };
  client.getWorkspaceSessionLiveState = vi.fn(
    () => new Promise<never>(() => {}),
  );
  client.workspaceByCwd.mockImplementation(() => ({
    listWorkspaceSessionsPage: client.listWorkspaceSessionsPage,
    listWorkspaceSessions: vi.fn().mockResolvedValue([]),
    listSessionGroups: mocks.workspaceActions.listSessionGroups,
    gitStatus: vi.fn().mockResolvedValue({ branch: 'main' }),
  }));
  mocks.active.sessions = [makeSession('p1-1'), makeSession('p1-2')];
  mocks.active.data = mocks.active.sessions;
  mocks.active.nextCursor = 'primary-cursor-2';
}

function makeSession(
  id: string,
  overrides: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId: id,
    workspaceCwd: '/project',
    displayName: `Primary ${id}`,
    createdAt: '2026-12-15T00:00:00.000Z',
    updatedAt: '2026-12-15T00:00:00.000Z',
    clientCount: 0,
    hasActivePrompt: false,
    isArchived: false,
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  localStorage.clear();
  pinnedHookCalls.length = 0;
  mocks.connection.capabilities = flatCapabilities;
  mocks.workspace.capabilities = flatCapabilities;
  mocks.workspaceActions.listSessionGroups
    .mockReset()
    .mockResolvedValue({ groups: [], colorOptions: [] });
  mocks.workspace.client.listWorkspaceSessionsPage.mockReset();
  mocks.active.sessions = Array.from({ length: 6 }, (_, i) =>
    makeSession(`p1-${i + 1}`),
  );
  mocks.active.data = mocks.active.sessions;
  mocks.active.nextCursor = 'primary-cursor-2';
  mocks.pinned.sessions = [];
  mocks.pinned.data = [];
  mocks.archived.sessions = [];
  mocks.archived.data = [];
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

function renderSidebar(): void {
  act(() => {
    root.render(
      <I18nProvider language="en">
        <BrandProvider value={{}}>
          <WebShellSidebar
            collapsed={false}
            onCollapsedChange={() => {}}
            onOpenSettings={() => {}}
            onOpenDaemonStatus={() => {}}
            onOpenScheduledTasks={() => {}}
            onOpenWorkflows={() => {}}
            onOpenGoals={() => {}}
            onOpenSessions={() => {}}
            onOpenSplitView={() => {}}
            onNewSession={() => false}
            onLoadSession={vi.fn()}
            onError={() => {}}
            theme="dark"
            onThemeChange={() => {}}
            footer={{ items: ['version'] }}
          />
        </BrandProvider>
      </I18nProvider>,
    );
  });
}

function findButtonByText(text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find(
    (btn) => btn.textContent?.trim() === text,
  );
}

describe('WebShellSidebar primary workspace cursor pagination', () => {
  it('loads page 2 via nextCursor after expanding local page 1 and reveals newly fetched sessions', async () => {
    mocks.workspace.client.listWorkspaceSessionsPage.mockResolvedValueOnce({
      sessions: [makeSession('p2-1'), makeSession('p2-2')],
      nextCursor: undefined,
    });
    renderSidebar();

    // Local preview shows 5 of 6 first-page sessions with "Show 1 more".
    expect(container.textContent).not.toContain('Primary p1-6');
    const localBtn = findButtonByText('Show 1 more');
    expect(localBtn).toBeTruthy();

    act(() => {
      localBtn!.click();
    });
    expect(container.textContent).toContain('Primary p1-6');

    const loadMoreBtn = findButtonByText('Load more');
    expect(loadMoreBtn).toBeTruthy();

    await act(async () => {
      loadMoreBtn!.click();
      await Promise.resolve();
    });

    expect(
      mocks.workspace.client.listWorkspaceSessionsPage,
    ).toHaveBeenCalledWith('/project', {
      pageSize: 1000,
      archiveState: 'active',
      cursor: 'primary-cursor-2',
    });
    expect(container.textContent).toContain('Primary p2-1');
    expect(container.textContent).toContain('Primary p2-2');
    expect(findButtonByText('Load more')).toBeUndefined();
  });

  it('shows inline error status on failure and retries cleanly on the next click', async () => {
    mocks.active.sessions = [makeSession('p1-1'), makeSession('p1-2')];
    mocks.active.data = mocks.active.sessions;
    mocks.active.nextCursor = 'primary-retry-cursor';
    mocks.workspace.client.listWorkspaceSessionsPage
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce({
        sessions: [makeSession('p2-recovered')],
        nextCursor: undefined,
      });
    renderSidebar();

    await act(async () => {
      findButtonByText('Load more')!.click();
      await Promise.resolve();
    });
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'Failed to load more sessions. Click to retry.',
    );

    await act(async () => {
      findButtonByText('Load more')!.click();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Primary p2-recovered');
    expect(findButtonByText('Load more')).toBeUndefined();
  });

  it('reveals a page 2 larger than the local reveal step after a single Load more click', async () => {
    mocks.active.sessions = [makeSession('p1-1'), makeSession('p1-2')];
    mocks.active.data = mocks.active.sessions;
    mocks.active.nextCursor = 'primary-large-cursor';
    mocks.workspace.client.listWorkspaceSessionsPage.mockResolvedValueOnce({
      sessions: Array.from({ length: 12 }, (_, i) =>
        makeSession(`p2-${i + 1}`),
      ),
      nextCursor: undefined,
    });
    renderSidebar();

    const loadMoreBtn = findButtonByText('Load more');
    expect(loadMoreBtn).toBeTruthy();
    await act(async () => {
      loadMoreBtn!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container.textContent).toContain('Primary p2-12');
    expect(findButtonByText('Show 2 more')).toBeUndefined();
    expect(findButtonByText('Load more')).toBeUndefined();
  });

  it('appends fetched grouped sessions into their group, reveals them, and drops the footer on exhaustion', async () => {
    mocks.connection.capabilities = organizationCapabilities;
    mocks.workspace.capabilities = organizationCapabilities;
    mocks.workspaceActions.listSessionGroups.mockResolvedValue({
      groups: [
        {
          id: 'grp-1',
          name: 'PRs',
          color: 'blue',
          order: 0,
          createdAt: '2026-12-15T00:00:00.000Z',
          updatedAt: '2026-12-15T00:00:00.000Z',
        },
      ],
      colorOptions: ['red', 'blue'],
    });
    mocks.active.sessions = Array.from({ length: 5 }, (_, i) =>
      makeSession(`g1-${i + 1}`, { groupId: 'grp-1' }),
    );
    mocks.active.data = mocks.active.sessions;
    mocks.active.nextCursor = 'grouped-cursor-2';
    mocks.workspace.client.listWorkspaceSessionsPage.mockResolvedValueOnce({
      sessions: [makeSession('g1-6', { groupId: 'grp-1' })],
      nextCursor: undefined,
    });

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <BrandProvider value={{}}>
            <WebShellSidebar
              collapsed={false}
              onCollapsedChange={() => {}}
              onOpenSettings={() => {}}
              onOpenDaemonStatus={() => {}}
              onOpenScheduledTasks={() => {}}
              onOpenWorkflows={() => {}}
              onOpenGoals={() => {}}
              onOpenSessions={() => {}}
              onOpenSplitView={() => {}}
              onNewSession={() => false}
              onLoadSession={vi.fn()}
              onError={() => {}}
              theme="dark"
              onThemeChange={() => {}}
              footer={{ items: ['version'] }}
            />
          </BrandProvider>
        </I18nProvider>,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const group = container.querySelector('section[aria-label="PRs"]');
    expect(group?.textContent).toContain('Primary g1-1');
    expect(group?.textContent).not.toContain('Primary g1-6');
    const loadMoreBtn = findButtonByText('Load more');
    expect(loadMoreBtn).toBeTruthy();

    await act(async () => {
      loadMoreBtn!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const updatedGroup = container.querySelector('section[aria-label="PRs"]');
    expect(updatedGroup?.textContent).toContain('Primary g1-6');
    expect(findButtonByText('Show 1 more')).toBeUndefined();
    expect(findButtonByText('Load more')).toBeUndefined();
  });

  it('keeps the primary pinned fallback subscribed after loading the final cursor page', async () => {
    enableLiveStatePrimary();
    mocks.workspace.client.listWorkspaceSessionsPage.mockResolvedValueOnce({
      sessions: [makeSession('p2-1')],
      nextCursor: undefined,
    });
    renderSidebar();
    expect(pinnedHookCalls.at(-1)?.enabled).toBe(true);

    const loadMoreBtn = findButtonByText('Load more');
    expect(loadMoreBtn).toBeTruthy();
    await act(async () => {
      loadMoreBtn!.click();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Primary p2-1');
    // Page 2 returned no cursor, so the paged chain is exhausted; the pinned
    // fallback still stays enabled because it follows the committed first
    // page's cursor, not the local pagination cursor.
    expect(pinnedHookCalls.at(-1)?.enabled).toBe(true);

    // Exhausting the first-page cursor itself does flip the fallback off: a
    // non-truncated first page carries every pin.
    mocks.active.nextCursor = undefined;
    renderSidebar();
    expect(pinnedHookCalls.at(-1)?.enabled).toBe(false);
  });

  it('does not light the closed Activity bell from unpatched extra-page session state', async () => {
    enableLiveStatePrimary();
    mocks.workspace.client.listWorkspaceSessionsPage.mockResolvedValueOnce({
      sessions: [
        makeSession('p2-stale-wait', { isWaitingForPermission: true }),
      ],
      nextCursor: undefined,
    });
    renderSidebar();
    expect(container.querySelector('[data-activity-attention]')).toBeNull();
    const loadMoreBtn = findButtonByText('Load more');
    expect(loadMoreBtn).toBeTruthy();
    await act(async () => {
      loadMoreBtn!.click();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Primary p2-stale-wait');
    expect(container.querySelector('[data-activity-attention]')).toBeNull();
  });
});
