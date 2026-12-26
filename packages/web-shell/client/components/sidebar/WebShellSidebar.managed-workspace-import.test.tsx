// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import type { ManagedWorkspaceImportSidebarActions } from '../managed/useLocalWorkspaceManagedImport';
import {
  clickSidebarElement,
  createSidebarMocks,
  DAEMON_APPROVAL_MODES,
  installSidebarDomShims,
  sidebarSessionPage,
  useResolvedWebShellSessions,
  useSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';

const mocks = createSidebarMocks({
  connection: { capabilities: undefined },
});
const {
  connection,
  workspace,
  workspaceActions,
  refreshSessionCatalogQueries,
} = mocks;

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DAEMON_APPROVAL_MODES,
  useConnection: () => mocks.connection,
  useActions: () => mocks.actions,
  useWorkspace: () => mocks.workspace,
  useWorkspaceActions: () => mocks.workspaceActions,
  useChannels: () => mocks.channels,
  useStreamingState: () => 'idle',
  useSessions: (options?: { archiveState?: string; group?: string }) =>
    sidebarSessionPage(mocks, options),
}));

vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useWebShellSessions: (options?: {
    enabled?: boolean;
    archiveState?: string;
    group?: string;
  }) => useResolvedWebShellSessions(mocks, options),
  useSessionCatalogController: () => ({
    refreshQueries: refreshSessionCatalogQueries,
    invalidateWorkspace: vi.fn(),
    refreshWorkspace: vi.fn(),
    renamed: vi.fn(),
    toggleSessionPinned: vi.fn(),
  }),
  useSessionCatalogPolling: () => undefined,
  useSessionCatalogQuery: (
    client: typeof mocks.workspace.client,
    query: { workspaceCwd: string; options?: Record<string, unknown> },
    options: { autoLoad?: boolean; enabled?: boolean },
  ) => useSidebarSessionCatalogQuery(client, query, options),
  useSessionCatalogQueries: () => [],
}));

vi.mock('../../live/live-presence', () => ({
  useLivePresence: () => null,
}));

const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');

installSidebarDomShims();

const capabilities = {
  qwenCodeVersion: '1.2.3',
  features: [
    'multi_workspace_sessions',
    'workspace_runtime_removal',
    'session_archive',
  ],
  workspaces: [
    {
      id: 'primary',
      cwd: '/tmp/project',
      primary: true,
      trusted: true,
      removable: false,
    },
  ],
} satisfies NonNullable<typeof workspace.capabilities>;

let root: Root;
let container: HTMLDivElement;

function renderSidebar(
  overrides: {
    managedWorkspaces?: ReactNode;
    managedWorkspaceImport?: ManagedWorkspaceImportSidebarActions;
  } = {},
): void {
  act(() => {
    root.render(
      <I18nProvider language="en">
        <WebShellSidebar
          collapsed={false}
          onCollapsedChange={() => {}}
          onOpenSettings={() => {}}
          onOpenDaemonStatus={() => {}}
          onOpenScheduledTasks={() => {}}
          onOpenGoals={() => {}}
          onOpenSessions={() => {}}
          onOpenSplitView={() => {}}
          onOpenPlugins={() => {}}
          onOpenChannels={() => {}}
          onOpenWorkflows={() => {}}
          theme="light"
          onThemeChange={() => {}}
          onLeaveCurrentStandaloneForDelete={async () => false}
          onNewSession={() => false}
          onLoadSession={mocks.loadSession}
          onError={() => {}}
          managedWorkspaces={overrides.managedWorkspaces}
          managedWorkspaceImport={overrides.managedWorkspaceImport}
        />
      </I18nProvider>,
    );
  });
}

function click(element: HTMLElement): void {
  clickSidebarElement(element, true);
}

function workspaceAction(cwd: string): HTMLButtonElement | undefined {
  return Array.from(
    container.querySelectorAll<HTMLButtonElement>(
      'button[aria-label="Workspace actions"]',
    ),
  ).find((button) =>
    button.parentElement?.parentElement?.textContent?.includes(
      cwd.split('/').at(-1)!,
    ),
  );
}

beforeEach(() => {
  window.localStorage.clear();
  connection.capabilities = capabilities;
  connection.sessionId = null;
  connection.workspaceCwd = '/tmp/project';
  workspace.capabilities = capabilities;
  workspace.refreshCapabilities.mockReset();
  workspace.refreshCapabilities.mockResolvedValue(capabilities);
  workspace.client.workspaceByCwd.mockImplementation(() => ({
    listWorkspaceSessions: vi.fn().mockResolvedValue([]),
    listSessionGroups: workspaceActions.listSessionGroups,
    updateSessionMetadata: vi.fn().mockResolvedValue({}),
    updateSessionOrganization: workspaceActions.updateSessionOrganization,
    gitStatus: vi.fn().mockResolvedValue({ branch: 'main' }),
  }));
  mocks.active.sessions = [];
  mocks.active.data = [];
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

describe('WebShellSidebar managed workspace import wiring', () => {
  it('renders the managed import trigger and workspace menu action', async () => {
    const onOpenDialog = vi.fn();
    const openInManaged = vi.fn();
    const getMenuAction = vi.fn((ws: DaemonWorkspaceCapability) => ({
      openInManaged: () => {
        openInManaged(ws.cwd);
      },
      openInManagedState: 'import' as const,
    }));
    const managedWorkspaceImport: ManagedWorkspaceImportSidebarActions = {
      onOpenDialog,
      getMenuAction,
    };
    renderSidebar({
      managedWorkspaces: <div data-testid="managed-history" />,
      managedWorkspaceImport,
    });

    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="sidebar-managed-local-import-trigger"]',
    );
    expect(trigger).not.toBeNull();
    await act(async () => click(trigger!));
    expect(onOpenDialog).toHaveBeenCalledTimes(1);

    const actionButton = workspaceAction('/tmp/project');
    expect(actionButton).toBeDefined();
    await act(async () => click(actionButton!));
    const menuItem = document.body.querySelector<HTMLElement>(
      '[data-testid="workspace-menu-managed-import"]',
    );
    expect(menuItem).not.toBeNull();
    expect(menuItem?.getAttribute('data-managed-import-state')).toBe('import');
    expect(getMenuAction).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: '/tmp/project' }),
    );
    await act(async () => click(menuItem!));
    expect(openInManaged).toHaveBeenCalledWith('/tmp/project');
  });
});
