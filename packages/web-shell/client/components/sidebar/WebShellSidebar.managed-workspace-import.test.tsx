// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type ComponentProps } from 'react';
import type { ManagedSidebarHostFilters } from '../managed/managed-sidebar-bridge';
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
const { mixedWorkspaceRows } = await import('./MixedWorkspaceList');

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
  overrides: Pick<
    ComponentProps<typeof WebShellSidebar>,
    | 'managedWorkspaces'
    | 'managedWorkspaceImport'
    | 'managedSidebarSnapshot'
    | 'onManagedHostFiltersChange'
  > = {},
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
          onNewSession={() => false}
          onLoadSession={mocks.loadSession}
          onError={() => {}}
          {...overrides}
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
  it('applies a saved local rank without sinking managed rows', () => {
    const local = capabilities.workspaces[0]!;
    const first = { ...local, id: 'z', cwd: '/tmp/zulu' };
    const managed = { workspaceId: local.cwd, label: 'alpha' };
    const { rows, ordered } = mixedWorkspaceRows(
      [local, first],
      [managed],
      [first.cwd],
    );
    // `alpha` still leads by label; the saved rank only swaps the two
    // same-named local rows among themselves.
    expect(rows).toEqual([managed, first, local]);
    expect(ordered).toEqual([first, local]);
  });

  it('interleaves managed slots and local rows under one disclosure', async () => {
    let targets: ManagedSidebarHostFilters['workspaceTargets'];
    renderSidebar({
      managedWorkspaces: <nav />,
      managedSidebarSnapshot: {
        workspaces: [
          { workspaceId: 'z', label: 'zulu' },
          { workspaceId: 'primary', label: 'project' },
          { workspaceId: 'a', label: 'alpha' },
        ],
        searchCandidates: [],
      },
      onManagedHostFiltersChange: (filters) => {
        targets = filters.workspaceTargets;
      },
    });
    await act(async () => {});
    const local = container.querySelector(
      '[data-sidebar-workspace="/tmp/project"]',
    )!;
    const siblings = local.parentElement!.children;
    expect(siblings).toHaveLength(5);
    expect(siblings[4]!.querySelector('nav')).not.toBeNull();
    expect(siblings[0]).toBe(targets!.get('a'));
    expect(siblings[1]).toBe(local);
    expect(siblings[2]).toBe(targets!.get('primary'));
    expect(siblings[3]).toBe(targets!.get('z'));
    const toggle = [
      ...container.querySelectorAll<HTMLButtonElement>('button[aria-expanded]'),
    ].find((button) => button.textContent === 'Workspaces')!;
    for (const collapsed of [true, false]) {
      await act(async () => click(toggle));
      for (const node of [local, ...targets!.values()]) {
        expect(Boolean(node.closest('[hidden]'))).toBe(collapsed);
      }
    }
  });

  it('keeps the import trigger outside the collapsed workspace list', async () => {
    const onOpenDialog = vi.fn();
    renderSidebar({
      managedWorkspaces: <nav />,
      managedWorkspaceImport: {
        onOpenDialog,
        getMenuAction: () => undefined,
      },
    });
    const trigger = () =>
      container.querySelector<HTMLElement>(
        '[data-testid="sidebar-managed-local-import-trigger"]',
      );
    expect(trigger()?.closest('[hidden]')).toBeNull();
    const toggle = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[aria-expanded]'),
    ).find((button) => button.textContent === 'Workspaces')!;
    await act(async () => click(toggle));
    expect(trigger()).not.toBeNull();
    expect(trigger()?.closest('[hidden]')).toBeNull();
  });

  it('keeps the disclosure honest for a persisted managed filter', () => {
    window.localStorage.setItem(
      'qwen.web-shell.sidebar.workspace-expanded:projects',
      'false',
    );
    window.localStorage.setItem(
      `web-shell:workspace-filter:${window.location.origin}`,
      'managed:ws-a',
    );
    renderSidebar({
      managedWorkspaces: <nav data-testid="managed-host" />,
      managedSidebarSnapshot: {
        workspaces: [{ workspaceId: 'ws-a', label: 'alpha' }],
        searchCandidates: [],
      },
      onManagedHostFiltersChange: vi.fn(),
    });
    const toggle = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[aria-expanded]'),
    ).find((button) => button.textContent === 'Workspaces');
    const collapsed =
      container
        .querySelector('[data-testid="managed-host"]')
        ?.closest('[hidden]') !== null;
    expect(toggle?.getAttribute('aria-expanded')).toBe(String(!collapsed));
  });

  it('offers the filter with one local project and expands a managed selection', async () => {
    window.localStorage.setItem(
      'qwen.web-shell.sidebar.workspace-expanded:projects',
      'false',
    );
    renderSidebar({
      managedWorkspaces: <nav data-testid="managed-host" />,
      managedSidebarSnapshot: {
        workspaces: [{ workspaceId: 'ws-a', label: 'alpha' }],
        searchCandidates: [],
      },
      onManagedHostFiltersChange: vi.fn(),
    });
    const toggle = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[aria-expanded]'),
    ).find((button) => button.textContent === 'Workspaces');
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    const display = container.querySelector<HTMLElement>(
      'button[aria-label="Display options"]',
    )!;
    expect(display).not.toBeNull();
    await act(async () => click(display));
    const workspaceTrigger = Array.from(
      document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.textContent?.startsWith('Workspace'))!;
    await act(async () => {
      workspaceTrigger.focus();
      workspaceTrigger.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
      );
    });
    const option = Array.from(
      document.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
    ).find(
      (item) =>
        (item.getAttribute('aria-label') ?? item.textContent) ===
        'alpha · Managed',
    )!;
    await act(async () => click(option));
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    expect(
      container
        .querySelector('[data-testid="managed-host"]')
        ?.closest('[hidden]'),
    ).toBeNull();
  });

  it('still offers a relative move when a managed group separates the rows', async () => {
    connection.capabilities = {
      ...capabilities,
      workspaces: [
        { id: 'aaa', cwd: '/tmp/aaa', primary: true, trusted: true },
        { id: 'zzz', cwd: '/tmp/zzz', primary: false, trusted: true },
      ],
    };
    workspace.capabilities = connection.capabilities;
    renderSidebar({
      managedWorkspaces: <nav />,
      managedSidebarSnapshot: {
        workspaces: [{ workspaceId: 'ws-a', label: 'mmm' }],
        searchCandidates: [],
      },
      onManagedHostFiltersChange: vi.fn(),
    });
    await act(async () => {});
    await act(async () => click(workspaceAction('/tmp/aaa')!));
    const labels = Array.from(
      document.querySelectorAll('[role="menuitem"]'),
    ).map((item) => item.textContent);
    // Touch has no drag fallback, so the capability must survive the split.
    expect(labels).toContain('Move down');
  });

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

  it('clears a matching managed workspace filter when notified of removal', async () => {
    window.localStorage.setItem(
      `web-shell:workspace-filter:${window.location.origin}`,
      'managed:ws-a',
    );
    let latest: ManagedSidebarHostFilters | undefined;
    renderSidebar({
      managedWorkspaces: <nav />,
      managedSidebarSnapshot: {
        workspaces: [{ workspaceId: 'ws-a', label: 'alpha' }],
        searchCandidates: [],
      },
      onManagedHostFiltersChange: (filters) => {
        latest = filters;
      },
    });
    await act(async () => {});
    expect(latest?.workspaceFilter).toBe('managed:ws-a');
    await act(async () => latest?.onWorkspaceRemoved?.('ws-other'));
    expect(latest?.workspaceFilter).toBe('managed:ws-a');
    await act(async () => latest?.onWorkspaceRemoved?.('ws-a'));
    expect(latest?.workspaceFilter).toBe('all');
  });
});
