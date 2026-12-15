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
  }) => ({
    ...sidebarSessionPage(mocks, options),
    catalogQuery: {
      routeKind: 'legacy' as const,
      workspaceCwd: '/project',
      options: { pageSize: 1000, archiveState: 'active' as const },
    },
  }),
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

const { I18nProvider } = await import('../../i18n');
const { BrandProvider } = await import('../../brandContext');
const { WebShellSidebar } = await import('./WebShellSidebar');

installSidebarDomShims();
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function makeSession(id: string): DaemonSessionSummary {
  return {
    sessionId: id,
    workspaceCwd: '/project',
    displayName: `Primary ${id}`,
    createdAt: '2026-12-15T00:00:00.000Z',
    updatedAt: '2026-12-15T00:00:00.000Z',
    clientCount: 0,
    hasActivePrompt: false,
    isArchived: false,
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  localStorage.clear();
  mocks.workspace.client.listWorkspaceSessionsPage.mockReset();
  mocks.active.sessions = Array.from({ length: 6 }, (_, i) =>
    makeSession(`p1-${i + 1}`),
  );
  mocks.active.data = mocks.active.sessions;
  mocks.active.nextCursor = 'primary-cursor-2';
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
});
