// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import type { WorkspaceLiveStateCoverage } from '../../session-catalog/session-catalog-hooks';
import { WebShellPortalRootContext } from '../../portalRoot';
import {
  createSidebarMocks,
  DAEMON_APPROVAL_MODES,
  flushSidebar,
  installSidebarDomShims,
  sidebarSessionPage,
  useResolvedWebShellSessions,
  type SidebarConnectionCapabilities,
  useSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';
import { resolveParentNavigationWorkspaceFacts } from './SessionTreeControls';

// Keep the original helper. Only record the caller-provided workspace facts.
vi.mock('./SessionTreeControls', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./SessionTreeControls')>();
  return {
    ...actual,
    resolveParentNavigationWorkspaceFacts: vi.fn(
      actual.resolveParentNavigationWorkspaceFacts,
    ),
  };
});

const primary: DaemonWorkspaceCapability = {
  id: '/tmp/project',
  cwd: '/tmp/project',
  primary: true,
  trusted: true,
};
const live: DaemonWorkspaceCapability = {
  id: '/tmp/live-parent',
  cwd: '/tmp/live-parent',
  primary: false,
  trusted: true,
  kind: 'live',
};
const scope: SidebarConnectionCapabilities = {
  qwenCodeVersion: 'test',
  workspaces: [live, primary],
  workspaceCwd: '/tmp/workspace-capabilities',
  features: [],
};
const connectionScope: SidebarConnectionCapabilities = {
  ...scope,
  workspaces: [
    live,
    {
      ...primary,
      id: '/tmp/connection-primary',
      cwd: '/tmp/connection-primary',
    },
  ],
  workspaceCwd: '/tmp/connection-capabilities',
};
const emptyLiveStateCoverage: WorkspaceLiveStateCoverage = {
  version: 0,
  isEnabled: () => false,
  getUserCount: () => 0,
};
const mocks = createSidebarMocks({
  workspaceCapabilities: scope,
  searchWorkspaceSessions: true,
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
  useStatusReport: () => ({ report: { full: { sessions: [] } } }),
}));

vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useWorkspaceLiveStateCoverage: () => emptyLiveStateCoverage,
  useWebShellSessions: (options?: {
    enabled?: boolean;
    archiveState?: string;
    group?: string;
  }) => useResolvedWebShellSessions(mocks, options),
  useSessionCatalogController: () => ({
    refreshQueries: mocks.refreshSessionCatalogQueries,
    invalidateWorkspace: vi.fn(),
    refreshWorkspace: vi.fn(),
    renamed: vi.fn(),
    toggleSessionPinned: vi.fn(),
  }),
  useSessionCatalogPolling: () => undefined,
  useSessionCatalogQueries: mocks.useSessionCatalogQueries,
  useSessionCatalogQuery: (
    client: typeof mocks.workspace.client,
    query:
      | { workspaceCwd: string; options?: Record<string, unknown> }
      | undefined,
    options: { autoLoad?: boolean; enabled?: boolean },
  ) =>
    useSidebarSessionCatalogQuery(
      client,
      query ?? { workspaceCwd: primary.cwd },
      {
        ...options,
        enabled: options.enabled && query !== undefined,
      },
    ),
}));

const { WebShellSidebar } = await import('./WebShellSidebar');
const { SessionOverviewPanel } = await import('../SessionOverviewPanel');

let root: Root;
let container: HTMLDivElement;

async function mount(element: React.ReactNode): Promise<void> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={null}>
          {element}
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    );
    await flushSidebar();
  });
}

function expectLiveDelegation(
  connection: SidebarConnectionCapabilities | undefined,
  workspaces: SidebarConnectionCapabilities['workspaces'],
  connectionWorkspaceCwd: string,
  primaryWorkspaceCwd: string,
): void {
  const helper = vi.mocked(resolveParentNavigationWorkspaceFacts);
  const options = helper.mock.calls.find(([input]) =>
    input.workspaces?.includes(live),
  )?.[0];
  expect(options).toBeDefined();
  expect(options?.workspaces).toBe(workspaces);
  expect(options?.connectionCapabilities).toBe(connection);
  expect(options?.workspaceCapabilities).toBe(scope);
  expect(options?.connectionWorkspaceCwd).toBe(connectionWorkspaceCwd);
  expect(
    helper.mock.results[
      helper.mock.calls.findIndex(([input]) => input === options)
    ]?.value,
  ).toMatchObject({
    workspaceCatalogAdvertised: true,
    primaryWorkspaceCwd,
  });
}

beforeEach(() => {
  installSidebarDomShims();
  vi.mocked(resolveParentNavigationWorkspaceFacts).mockClear();
  mocks.connection.workspaceCwd = '/tmp/connection-current';
  mocks.connection.sessionId = 'session-current';
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  window.localStorage.clear();
});

describe('parent-navigation caller delegation', () => {
  it('passes the complete workspace facts from the real sidebar to the helper', async () => {
    mocks.connection.capabilities = connectionScope;
    vi.mocked(resolveParentNavigationWorkspaceFacts).mockClear();
    await mount(
      <WebShellSidebar
        collapsed={false}
        onCollapsedChange={() => {}}
        onOpenSettings={() => {}}
        onOpenDaemonStatus={() => {}}
        onOpenScheduledTasks={() => {}}
        onOpenGoals={() => {}}
        onOpenPlugins={() => {}}
        onOpenChannels={() => {}}
        onOpenWorkflows={() => {}}
        theme="dark"
        onThemeChange={() => {}}
        onOpenSessions={() => {}}
        onOpenSplitView={() => {}}
        onLeaveCurrentStandaloneForDelete={async () => false}
        onNewSession={() => false}
        onLoadSession={mocks.loadSession}
        onError={() => {}}
      />,
    );
    await vi.waitFor(() =>
      expectLiveDelegation(
        connectionScope,
        scope.workspaces,
        '/tmp/connection-current',
        '/tmp/project',
      ),
    );
  });

  it('passes a caller-provided workspace catalog without filtering its entries', async () => {
    mocks.connection.capabilities = connectionScope;
    const provided: DaemonWorkspaceCapability[] = [
      {
        id: '/tmp/provided-primary',
        cwd: '/tmp/provided-primary',
        primary: true,
        trusted: true,
      },
      live,
      {
        id: '/tmp/provided-parent',
        cwd: '/tmp/provided-parent',
        primary: false,
        trusted: false,
      },
    ];
    vi.mocked(resolveParentNavigationWorkspaceFacts).mockClear();
    await mount(
      <WebShellSidebar
        collapsed={false}
        onCollapsedChange={() => {}}
        onOpenSettings={() => {}}
        onOpenDaemonStatus={() => {}}
        onOpenScheduledTasks={() => {}}
        onOpenGoals={() => {}}
        onOpenPlugins={() => {}}
        onOpenChannels={() => {}}
        onOpenWorkflows={() => {}}
        theme="dark"
        onThemeChange={() => {}}
        onOpenSessions={() => {}}
        onOpenSplitView={() => {}}
        onLeaveCurrentStandaloneForDelete={async () => false}
        onNewSession={() => false}
        onLoadSession={mocks.loadSession}
        onError={() => {}}
        workspaces={provided}
      />,
    );
    await vi.waitFor(() =>
      expectLiveDelegation(
        connectionScope,
        provided,
        '/tmp/connection-current',
        '/tmp/provided-primary',
      ),
    );
    await act(async () => flushSidebar());
  });

  it('passes the complete workspace facts from the real overview to the helper', async () => {
    mocks.connection.capabilities = connectionScope;
    mocks.active.sessions.push({
      sessionId: 'session-current',
      workspaceCwd: primary.cwd,
      displayName: 'Loaded overview session',
    });
    vi.mocked(resolveParentNavigationWorkspaceFacts).mockClear();
    await mount(<SessionOverviewPanel onOpenSession={() => {}} />);
    await vi.waitFor(() =>
      expectLiveDelegation(
        connectionScope,
        connectionScope.workspaces,
        '/tmp/connection-capabilities',
        '/tmp/connection-primary',
      ),
    );
    await vi.waitFor(() =>
      expect(container.textContent).toContain('Loaded overview session'),
    );
    expect(container.textContent).not.toContain('Failed to load sessions');
  });

  it('derives the overview live-state coverage from the helper result', async () => {
    mocks.connection.capabilities = connectionScope;
    const onLiveStateWorkspaceCwdsChange = vi.fn();
    vi.mocked(resolveParentNavigationWorkspaceFacts).mockReturnValueOnce({
      workspaceCatalogAdvertised: false,
      primaryWorkspaceCwd: '/tmp/helper-primary',
    });
    await mount(
      <SessionOverviewPanel
        onOpenSession={() => {}}
        onLiveStateWorkspaceCwdsChange={onLiveStateWorkspaceCwdsChange}
      />,
    );
    await vi.waitFor(() =>
      expect(onLiveStateWorkspaceCwdsChange).toHaveBeenCalledWith([
        '/tmp/helper-primary',
      ]),
    );
  });
});
