// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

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
        routeKind: 'qualified' as const,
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
  mocks.connection.workspaceCwd = '/project';
  mocks.connection.capabilities = liveStateCapabilities;
  mocks.workspace.capabilities = {
    ...liveStateCapabilities,
    workspaceCwd: '/project',
  };
  mocks.workspaceActions.listSessionGroups
    .mockReset()
    .mockResolvedValue({ groups: [], colorOptions: [] });
  mocks.workspace.client.listWorkspaceSessionsPage.mockReset();
  (
    mocks.workspace.client as unknown as {
      getWorkspaceSessionLiveState?: ReturnType<typeof vi.fn>;
    }
  ).getWorkspaceSessionLiveState = vi.fn(() => new Promise<never>(() => {}));
  mocks.workspace.client.workspaceByCwd.mockImplementation(() => ({
    listWorkspaceSessionsPage: mocks.workspace.client.listWorkspaceSessionsPage,
    listWorkspaceSessions: vi.fn().mockResolvedValue([]),
    listSessionGroups: mocks.workspaceActions.listSessionGroups,
    gitStatus: vi.fn().mockResolvedValue({ branch: 'main' }),
  }));
  mocks.active.sessions = [makeSession('p1-1'), makeSession('p1-2')];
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

describe('WebShellSidebar primary pagination with pinned dedup and closed activity attention', () => {
  it('keeps the primary pinned fallback subscribed after loading the final cursor page', async () => {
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
    // non-truncated first page carries every pin, and this proves the flag is
    // still driven by the hook-level cursor rather than the fixture keeping it
    // truthy for the whole test.
    mocks.active.nextCursor = undefined;
    renderSidebar();
    expect(pinnedHookCalls.at(-1)?.enabled).toBe(false);
  });

  it('does not light the closed Activity bell from unpatched extra-page session state', async () => {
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
