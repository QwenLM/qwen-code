// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { readWorkspaceFilter, writeWorkspaceFilter } from './SessionSortMenu';
import {
  DAEMON_APPROVAL_MODES,
  clickSidebarElement,
  createSidebarMocks,
  installSidebarDomShims,
  staticSidebarSessionCatalogQuery,
  resolveWebShellSessions,
} from '../../test/sidebarHarness';
const mocks = createSidebarMocks({
  workspaceBaseUrl: '',
  includePageData: false,
});
const { connection, workspace, active, archived } = mocks;
const listStandaloneSessionsPage = vi.fn().mockResolvedValue({ sessions: [] });
Object.assign(workspace.client, {
  listStandaloneSessionsPage,
  listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions: [] }),
});
const useSessions = vi.fn(
  (options?: { archiveState?: string; sourceType?: string; group?: string }) =>
    options?.archiveState === 'archived' ? archived : active,
);
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DAEMON_APPROVAL_MODES,
  useConnection: () => connection,
  useActions: () => mocks.actions,
  useStreamingState: () => 'idle',
  useWorkspace: () => workspace,
  useWorkspaceActions: () => mocks.workspaceActions,
  useChannels: () => mocks.channels,
  useSessions: (options?: { archiveState?: string; sourceType?: string }) =>
    useSessions(options),
}));
const controller = {
  refreshQueries: mocks.refreshSessionCatalogQueries,
  invalidateWorkspace: vi.fn(),
  refreshWorkspace: vi.fn(),
  renamed: vi.fn(),
};
vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useWebShellSessions: (options?: {
    enabled?: boolean;
    archiveState?: string;
    sourceType?: string;
  }) => {
    const state = useSessions(options);
    const catalogQuery = {
      routeKind: 'legacy',
      workspaceCwd: connection.workspaceCwd,
      options,
    };
    return resolveWebShellSessions(
      state,
      options?.enabled !== false,
      catalogQuery,
    );
  },

  useSessionCatalogController: () => controller,
  useSessionCatalogPolling: () => undefined,
  useSessionCatalogQuery: () => staticSidebarSessionCatalogQuery(),
  useSessionCatalogQueries: mocks.useSessionCatalogQueries,
}));
installSidebarDomShims();
const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');
const capabilities = {
  qwenCodeVersion: '1.2.3',
  features: [
    'multi_workspace_sessions',
    'workspace_runtime_removal',
    'session_archive',
    'workspace_qualified_rest_core',
    'workspace_session_metadata',
    'session_source_metadata',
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
};
let root: Root;
let container: HTMLDivElement;
let archivedSessionsTarget: HTMLDivElement;

let renderedSidebarProps: Parameters<typeof renderSidebar>[0];
let archiveSettingsOpen = false;

function renderSidebar(
  overrides: Partial<ComponentProps<typeof WebShellSidebar>> = {},
) {
  renderedSidebarProps = overrides;
  act(() => {
    root.render(
      <I18nProvider language="en">
        <WebShellSidebar
          archivedSessionsTarget={
            archiveSettingsOpen ? archivedSessionsTarget : null
          }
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
          {...overrides}
        />
      </I18nProvider>,
    );
  });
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

function menuItemLabels(): string[] {
  return Array.from(
    document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).map((item) => item.textContent ?? '');
}

function click(element: HTMLElement): void {
  clickSidebarElement(element, true);
}

async function ensureWorkspaceExpanded(name: string): Promise<void> {
  const button = Array.from(
    container.querySelectorAll<HTMLButtonElement>('button'),
  ).find((candidate) => candidate.textContent?.includes(name));
  expect(button).toBeDefined();
  if (button?.getAttribute('aria-expanded') !== 'true') {
    await act(async () => {
      click(button);
      await Promise.resolve();
      await Promise.resolve();
    });
  } else {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }
}

async function openArchiveSettings(): Promise<void> {
  archiveSettingsOpen = true;
  renderSidebar(renderedSidebarProps);
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(
    archivedSessionsTarget.querySelector('[class*="archivedList"]'),
  ).not.toBeNull();
}

async function switchSessionSource(
  label: 'Tasks' | 'Channels' | 'Scheduled tasks',
): Promise<HTMLButtonElement> {
  const tab = Array.from(
    container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
  ).find((button) => button.textContent?.trim() === label);
  expect(tab).toBeDefined();
  await act(async () => {
    tab!.dispatchEvent(
      new MouseEvent('mousedown', { bubbles: true, button: 0 }),
    );
    tab!.click();
    await Promise.resolve();
  });
  return tab!;
}

beforeEach(() => {
  archiveSettingsOpen = false;

  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container.appendChild(document.createElement('div')));
  archivedSessionsTarget = container.appendChild(document.createElement('div'));
  connection.sessionId = null;
  connection.sessionContext = undefined;
  connection.workspaceCwd = '/tmp/project';
  connection.supportedCommands = undefined;
  connection.capabilities = capabilities;
  workspace.capabilities = capabilities;

  useSessions.mockImplementation((options) =>
    options?.archiveState === 'archived' ? archived : active,
  );
  archived.sessions.length = 0;
  listStandaloneSessionsPage.mockResolvedValue({ sessions: [] });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});
describe('Scheduled task session sources', () => {
  it('lists bound scheduled-task sessions under the Scheduled tasks tab', async () => {
    const taskSession: DaemonSessionSummary = {
      sessionId: 'task-session',
      displayName: 'Task session',
      workspaceCwd: '/tmp/project',
      sourceType: 'default',
    };
    const boundSession: DaemonSessionSummary = {
      sessionId: 'bound-session',
      displayName: 'Hourly review',
      workspaceCwd: '/tmp/project',
      sourceType: 'scheduled_task',
      sourceId: 'task-1',
    };
    useSessions.mockImplementation(
      (options?: { archiveState?: string; sourceType?: string }) => {
        if (options?.archiveState === 'archived') return archived;
        return options?.sourceType === 'scheduled_task'
          ? { ...active, sessions: [boundSession] }
          : { ...active, sessions: [taskSession] };
      },
    );

    renderSidebar();
    await ensureWorkspaceExpanded('project');

    // The default Tasks tab stays unchanged: the bound controller session
    // stays outside the default catalog (#12576).
    expect(container.textContent).toContain('Task session');
    expect(container.textContent).not.toContain('Hourly review');

    const scheduledTab = await switchSessionSource('Scheduled tasks');
    expect(scheduledTab?.getAttribute('data-state')).toBe('active');
    expect(container.textContent).toContain('Hourly review');
    expect(container.textContent).not.toContain('Task session');
    // The row carries the scheduled-task marker.
    expect(
      container.querySelector('[data-web-shell-scheduled-task-session]'),
    ).not.toBeNull();
    // The catalog query is scoped to the exact source.
    expect(
      useSessions.mock.calls.some(
        ([options]) =>
          options?.archiveState !== 'archived' &&
          options?.sourceType === 'scheduled_task',
      ),
    ).toBe(true);
  });

  it('hides the default-source create affordances on the Scheduled tasks tab', async () => {
    // A default-source session created from this tab would not appear in
    // the scoped list, so the create paths must not offer it.
    const standaloneCapabilities = {
      ...capabilities,
      features: [...capabilities.features, 'standalone_sessions_v1'],
    };
    connection.capabilities = standaloneCapabilities;
    workspace.capabilities = standaloneCapabilities;
    renderSidebar({
      onLoadStandaloneSession: vi.fn(),
      onStandaloneNotice: vi.fn(),
    });
    // The standalone section is listed on the default tab...
    expect(
      container.querySelector('[data-testid="standalone-active-group"]'),
    ).not.toBeNull();
    await switchSessionSource('Scheduled tasks');

    // ...but is scoped away from this tab entirely: no visible list with a
    // dead create button.
    expect(
      container.querySelector('[data-testid="standalone-active-group"]'),
    ).toBeNull();

    // The workspace overflow menu drops both create entries.
    act(() => click(workspaceAction('/tmp/project')!));
    await act(async () => {
      await Promise.resolve();
    });
    expect(menuItemLabels()).not.toContain('New session');
    expect(menuItemLabels()).not.toContain('New worktree session');
  });

  it('keeps archived standalone chats out of the scheduled-task filter', async () => {
    const standaloneCapabilities = {
      ...capabilities,
      features: [...capabilities.features, 'standalone_sessions_v1'],
    };
    connection.capabilities = standaloneCapabilities;
    workspace.capabilities = standaloneCapabilities;
    archived.sessions.push({
      sessionId: 'archived-bound-session',
      displayName: 'Archived bound session',
      workspaceCwd: '/tmp/project',
      sourceType: 'scheduled_task',
      sourceId: 'task-1',
      isArchived: true,
    });
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: [
        {
          sessionId: 'archived-standalone-chat',
          displayName: 'Archived standalone chat',
          context: { kind: 'standalone' },
        },
      ],
    });
    renderSidebar({
      layout: 'rail',
      activePage: 'settings',
      primaryNav: { items: ['channels'] },
      onLoadStandaloneSession: vi.fn(),
      onStandaloneNotice: vi.fn(),
    });
    await openArchiveSettings();
    const filterTrigger =
      archivedSessionsTarget.querySelector<HTMLButtonElement>(
        'button[aria-label="Filter and sort archived conversations"]',
      )!;
    expect(filterTrigger).not.toBeNull();

    const pickArchiveFilterOption = async (label: string) => {
      await act(async () => {
        click(filterTrigger);
        await Promise.resolve();
      });
      const item = Array.from(
        document.body.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
      ).find((candidate) => candidate.textContent?.trim() === label)!;
      expect(item).toBeDefined();
      await act(async () => {
        click(item);
        await Promise.resolve();
      });
    };

    // R5-1 regression: pick the `__standalone__` workspace filter first,
    // then switch the type. The stale filter must reset with the switch,
    // not leave the panel empty under a control that reads "All workspaces".
    // The status callback that feeds the workspace-filter option lands one
    // parent re-render behind the group's rows, so flush one extra tick.
    await vi.waitFor(() =>
      expect(
        archivedSessionsTarget.querySelector(
          '[data-testid="standalone-archived-group"]',
        )?.textContent,
      ).toContain('Archived standalone chat'),
    );
    await act(async () => {
      await Promise.resolve();
    });
    const workspaceFilterTrigger =
      archivedSessionsTarget.querySelector<HTMLButtonElement>(
        'button[aria-label="All workspaces"]',
      );
    expect(workspaceFilterTrigger).not.toBeNull();
    await act(async () => {
      workspaceFilterTrigger!.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
      );
      workspaceFilterTrigger!.dispatchEvent(
        new PointerEvent('pointerup', { bubbles: true }),
      );
      workspaceFilterTrigger!.click();
      await Promise.resolve();
    });
    // The option renders its count badge inside the item, so match the
    // label by prefix rather than an exact textContent.
    const noWorkspaceOption = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((candidate) =>
      candidate.textContent?.trim().startsWith('No-workspace sessions'),
    );
    expect(noWorkspaceOption).toBeDefined();
    await act(async () => {
      noWorkspaceOption!.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
      );
      noWorkspaceOption!.dispatchEvent(
        new PointerEvent('pointerup', { bubbles: true }),
      );
      noWorkspaceOption!.click();
      await Promise.resolve();
    });
    // The filter is applied: the standalone row is listed, the bound group is not.
    expect(archivedSessionsTarget.textContent).toContain(
      'Archived standalone chat',
    );
    expect(archivedSessionsTarget.textContent).not.toContain(
      'Archived bound session',
    );

    listStandaloneSessionsPage.mockClear();
    await pickArchiveFilterOption('Scheduled tasks');

    // The archived read is scoped to bound controller sessions...
    expect(
      useSessions.mock.calls.findLast(
        ([options]) => options?.archiveState === 'archived',
      )?.[0]?.sourceType,
    ).toBe('scheduled_task');
    // ...and the standalone catalog is neither fetched nor rendered in the
    // archived panel under it (the live list keeps showing it: default source).
    expect(archivedSessionsTarget.textContent).toContain(
      'Archived bound session',
    );
    expect(archivedSessionsTarget.textContent).not.toContain(
      'Archived standalone chat',
    );
    expect(listStandaloneSessionsPage).not.toHaveBeenCalled();
    // The stale `__standalone__` filter reset with the switch: no
    // workspace-scoped empty state lingers over the bound row.
    expect(archivedSessionsTarget.textContent).not.toContain(
      'No archived conversations in this workspace.',
    );
    expect(archivedSessionsTarget.textContent).not.toContain(
      'Show all workspaces',
    );
  });

  it('disables New session while a non-default source is selected', async () => {
    renderSidebar();
    const newTask = container.querySelector<HTMLButtonElement>(
      'button[aria-label="New session"]',
    );
    expect(newTask).not.toBeNull();
    expect(newTask?.disabled).toBe(false);

    await switchSessionSource('Scheduled tasks');
    expect(newTask?.disabled).toBe(true);

    await switchSessionSource('Tasks');
    expect(newTask?.disabled).toBe(false);
  });

  it.each(['Scheduled tasks', 'Channels'] as const)(
    'resets the saved standalone filter on %s',
    async (label) => {
      writeWorkspaceFilter(window.location.origin, 'standalone');
      renderSidebar();
      expect(readWorkspaceFilter(window.location.origin)).toBe('standalone');
      await switchSessionSource(label);
      expect(readWorkspaceFilter(window.location.origin)).toBe('all');
    },
  );
});
