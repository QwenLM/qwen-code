// @vitest-environment jsdom
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import {
  clickSidebarElement,
  flushSidebar,
  installSidebarDomShims,
  resolveWebShellSessions,
} from '../../test/sidebarHarness';
import type { ActivityEntry } from './activity-model';

const capturedPalette = vi.hoisted(() => ({
  onOpenSettings: undefined as (() => void) | undefined,
}));

const { connection, workspace, workspaceActions, active, activity } =
  vi.hoisted(() => {
    const active = {
      sessions: [] as DaemonSessionSummary[],
      data: [] as DaemonSessionSummary[] | undefined,
      loading: false,
      error: null as Error | null,
      reload: vi.fn().mockResolvedValue(undefined),
      deleteSession: vi.fn().mockResolvedValue(true),
      archiveSession: vi.fn().mockResolvedValue(true),
      unarchiveSession: vi.fn().mockResolvedValue(true),
      exportSession: vi.fn(),
    };
    return {
      connection: {
        status: 'connected',
        sessionId: null as string | null,
        workspaceCwd: '/tmp/project',
        capabilities: undefined as
          | {
              qwenCodeVersion: string;
              features: string[];
              workspaces?: DaemonWorkspaceCapability[];
            }
          | undefined,
      },
      workspace: {
        baseUrl: '',
        capabilities: undefined as
          | {
              qwenCodeVersion: string;
              features: string[];
              workspaces?: DaemonWorkspaceCapability[];
            }
          | undefined,
        client: {
          getWorkspaceOrder: vi.fn().mockResolvedValue({ cwds: [] }),
          setWorkspaceOrder: vi.fn().mockResolvedValue({ cwds: [] }),
          searchWorkspaceSessions: vi.fn().mockResolvedValue({ results: [] }),
          listWorkspaceSessionsPage: vi.fn(),
          workspaceByCwd: vi.fn(() => ({
            listWorkspaceSessions: vi.fn().mockResolvedValue([]),
            workspaceGit: vi
              .fn()
              .mockResolvedValue({ v: 2, workspaceCwd: '', branch: null }),
            listSessionGroups: vi
              .fn()
              .mockResolvedValue({ groups: [], colorOptions: [] }),
            updateSessionOrganization: vi.fn().mockResolvedValue({}),
            workspaceChannelTypes: vi.fn().mockResolvedValue([]),
            workspaceChannels: vi
              .fn()
              .mockResolvedValue({ revision: '0', instances: {} }),
          })),
        },
        refreshCapabilities: vi.fn(),
      },
      workspaceActions: {
        addWorkspace: vi.fn(),
        updateWorkspace: vi.fn(),
        removeWorkspace: vi.fn(),
        listSessionGroups: vi
          .fn()
          .mockResolvedValue({ groups: [], colorOptions: [] }),
        updateSessionOrganization: vi.fn().mockResolvedValue({}),
      },
      active,
      activity: {
        entries: [] as ActivityEntry[],
        open: false,
        loading: false,
        unavailable: false,
        hasMore: false,
        retry: vi.fn(),
        archive: vi.fn(),
        undo: vi.fn(),
        loadPreview: vi.fn().mockResolvedValue(undefined),
        options: undefined as
          | {
              open: boolean;
              sortBy?: string;
              groupByParent?: boolean;
              sourceType?: string;
            }
          | undefined,
      },
    };
  });

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DAEMON_APPROVAL_MODES: ['default', 'plan', 'auto-edit', 'auto', 'yolo'],
  useConnection: () => connection,
  useActions: () => ({ renameSession: vi.fn() }),
  useWorkspace: () => workspace,
  useWorkspaceActions: () => workspaceActions,
  useSessions: () => active,
  useChannels: () => ({ data: undefined, catalog: [], channels: {} }),
}));

vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useWebShellSessions: (options?: {
    enabled?: boolean;
    archiveState?: string;
  }) =>
    resolveWebShellSessions(active, options?.enabled !== false, {
      routeKind: 'legacy',
      workspaceCwd: connection.workspaceCwd,
      options,
    }),
  useSessionCatalogController: () => ({
    refreshQueries: vi.fn(),
    invalidateWorkspace: vi.fn(),
    refreshWorkspace: vi.fn(),
    renamed: vi.fn(),
    toggleSessionPinned: vi.fn(),
  }),
  useSessionCatalogPolling: () => undefined,
  useSessionCatalogQuery: () => ({
    sessions: [],
    loading: false,
    error: undefined,
    reload: vi.fn().mockResolvedValue({ sessions: [] }),
  }),
  useSessionCatalogQueries: () => [],
}));

vi.mock('./use-activity-catalog', () => ({
  activityKey: (workspaceCwd: string, sessionId: string) =>
    JSON.stringify([workspaceCwd, sessionId]),
  useActivityCatalog: (options: {
    open: boolean;
    sortBy?: string;
    groupByParent?: boolean;
    sourceType?: string;
  }) => {
    activity.open = options.open;
    activity.options = options;
    return activity;
  },
}));

vi.mock('./SessionSearchDialog', () => ({
  SessionSearchDialog: (props: {
    onSelect: (value: {
      session: { sessionId: string };
      workspaceCwd: string;
    }) => void;
    commandPalette?: {
      onOpenWorkflows?: () => void;
      selectedWorkspaceCwd?: string | null;
      onOpenPlugins?: () => void;
      onOpenScheduledTasks?: () => void;
      onOpenEventInbox?: () => void;
      onOpenPrWatches?: () => void;
      onOpenGoals?: () => void;
      onOpenArtifacts?: () => void;
      onOpenSessions?: () => void;
      onOpenWorkspacesOverview?: () => void;
      onOpenDaemonStatus?: () => void;
      onOpenSettings?: () => void;
      onOpenSkills?: () => void;
    };
  }) => {
    capturedPalette.onOpenSettings = props.commandPalette?.onOpenSettings;
    return (
      <button
        data-testid="session-search-result"
        data-has-workflows={String(
          Boolean(props.commandPalette?.onOpenWorkflows),
        )}
        data-selected-workspace={
          props.commandPalette?.selectedWorkspaceCwd ?? 'none'
        }
        data-palette-actions={Object.entries({
          skills: props.commandPalette?.onOpenSkills,
          plugins: props.commandPalette?.onOpenPlugins,
          scheduledTasks: props.commandPalette?.onOpenScheduledTasks,
          eventInbox: props.commandPalette?.onOpenEventInbox,
          prWatches: props.commandPalette?.onOpenPrWatches,
          goals: props.commandPalette?.onOpenGoals,
          artifacts: props.commandPalette?.onOpenArtifacts,
          sessions: props.commandPalette?.onOpenSessions,
          workspacesOverview: props.commandPalette?.onOpenWorkspacesOverview,
          daemonStatus: props.commandPalette?.onOpenDaemonStatus,
          settings: props.commandPalette?.onOpenSettings,
        })
          .filter(([, value]) => Boolean(value))
          .map(([key]) => key)
          .join(',')}
        onClick={() =>
          props.onSelect({
            session: { sessionId: 'search-hit' },
            workspaceCwd: '/tmp/project',
          })
        }
      >
        Search result
      </button>
    );
  },
}));

const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');

installSidebarDomShims();

const capabilities = {
  qwenCodeVersion: '1.2.3',
  features: [
    'multi_workspace_sessions',
    'workspace_qualified_rest_core',
    'workspace_session_metadata',
    'session_organization',
  ],
  workspaces: [
    {
      id: 'primary',
      cwd: '/tmp/project',
      primary: true,
      trusted: true,
      removable: false,
    },
    {
      id: 'second',
      cwd: '/tmp/second',
      primary: false,
      trusted: true,
      removable: true,
    },
  ],
} satisfies NonNullable<typeof workspace.capabilities>;

let root: Root;
let container: HTMLDivElement;
const onLoadSession = vi.fn();

function renderSidebar(
  overrides: Partial<ComponentProps<typeof WebShellSidebar>> = {},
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
          onNewSession={() => false}
          onLoadSession={onLoadSession}
          onError={() => {}}
          sessionActions={{ inlineItems: ['pin'] }}
          {...overrides}
        />
      </I18nProvider>,
    );
  });
}

function activityEntry(
  sessionId: string,
  workspaceCwd: string,
  extra: Partial<DaemonSessionSummary> = {},
): ActivityEntry {
  const session = {
    sessionId,
    workspaceCwd,
    displayName: sessionId,
    updatedAt: localDay(0),
    ...extra,
  } as DaemonSessionSummary;
  return { key: JSON.stringify([workspaceCwd, sessionId]), session };
}

function localDay(offset: number): string {
  const date = new Date();
  date.setHours(12, 0, 0, 0);
  date.setDate(date.getDate() + offset);
  return date.toISOString();
}

function workspaceCwds(): string[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>('[data-sidebar-workspace]'),
  ).map((row) => row.getAttribute('data-sidebar-workspace') ?? '');
}

async function openDisplayMenu(): Promise<void> {
  const trigger = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Display options"]',
  );
  expect(trigger).not.toBeNull();
  await act(async () => {
    clickSidebarElement(trigger!, true);
    await Promise.resolve();
  });
}

const submenuRadio =
  '[data-slot="dropdown-menu-sub-content"] [role="menuitemradio"]';

async function openGroupBy(): Promise<void> {
  await openDisplayMenu();
  const trigger = Array.from(
    document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((item) => item.textContent?.startsWith('Group by'));
  expect(trigger).toBeDefined();
  await act(async () => {
    trigger!.focus();
    trigger!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
    );
    await Promise.resolve();
  });
}

async function selectGroupBy(label: string): Promise<void> {
  await openGroupBy();
  const item = Array.from(
    document.body.querySelectorAll<HTMLElement>(submenuRadio),
  ).find((candidate) => candidate.textContent === label);
  expect(item).toBeDefined();
  await act(async () => {
    clickSidebarElement(item!, true);
    await Promise.resolve();
  });
  await flushSidebar();
}

async function selectWorkspaceFilter(label: string): Promise<void> {
  await openDisplayMenu();
  const trigger = Array.from(
    document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((item) => item.textContent?.startsWith('Workspace'));
  expect(trigger).toBeDefined();
  await act(async () => {
    trigger!.focus();
    trigger!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
    );
    await Promise.resolve();
  });
  const item = Array.from(
    document.body.querySelectorAll<HTMLElement>(submenuRadio),
  ).find((candidate) => candidate.textContent === label);
  expect(item).toBeDefined();
  await act(async () => {
    clickSidebarElement(item!, true);
    await Promise.resolve();
  });
  await flushSidebar();
}

beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  connection.sessionId = null;
  connection.workspaceCwd = '/tmp/project';
  connection.capabilities = capabilities;
  workspace.capabilities = capabilities;
  workspace.baseUrl = '';
  active.sessions = [];
  active.data = [];
  active.loading = false;
  active.error = null;
  activity.entries = [];
  activity.open = false;
  activity.loading = false;
  activity.unavailable = false;
  activity.hasMore = false;
  activity.retry.mockClear();
  onLoadSession.mockClear();
  workspaceActions.updateSessionOrganization.mockReset().mockResolvedValue({});
  workspace.client.listWorkspaceSessionsPage
    .mockReset()
    .mockResolvedValue({ sessions: [] });
  workspace.client.getWorkspaceOrder
    .mockReset()
    .mockResolvedValue({ cwds: [] });
  workspace.client.setWorkspaceOrder
    .mockReset()
    .mockResolvedValue({ cwds: [] });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = '';
});

describe('WebShellSidebar session grouping', () => {
  it('moves branch metadata below the title and restores compact rows', async () => {
    const key = 'web-shell:session-layout';
    localStorage.setItem(key, 'unknown');
    active.sessions = [
      activityEntry('alpha', '/tmp/project', {
        branch: { name: 'feat/sidebar', baseBranch: 'main' },
        updatedAt: new Date(Date.now() - 180_000).toISOString(),
      }).session,
    ];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();
    const meta = () =>
      container.querySelector('[data-web-shell-session-secondary-meta]');
    expect(meta()).toBeNull();
    await openDisplayMenu();
    const layout = Array.from(
      document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.textContent?.startsWith('Session layout'))!;
    await act(async () => {
      layout.focus();
      layout.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
      );
    });
    const detailed = document.querySelector<HTMLElement>(
      `${submenuRadio}[data-state="unchecked"]`,
    )!;
    expect(detailed.textContent).toBe('Detailed');
    await act(async () => clickSidebarElement(detailed, true));
    await flushSidebar();
    expect(meta()?.textContent).toContain('feat/sidebar');
    const time = meta()?.querySelector('time');
    expect(time?.textContent).toBe('3m');
    expect(time?.title).toBe('3 min ago');
    expect(time?.getAttribute('aria-label')).toBe('3 min ago');
    expect(localStorage.getItem(key)).toBe('detailed');
    await openDisplayMenu();
    const reset = Array.from(
      document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.textContent === 'Restore defaults')!;
    await act(async () => clickSidebarElement(reset, true));
    await flushSidebar();
    expect(meta()).toBeNull();
    expect(localStorage.getItem(key)).toBe('compact');
  });

  it('keeps first-line action width reserved only for parent tree rows in detailed mode', async () => {
    const key = 'web-shell:session-layout';
    const updatedAt = new Date(Date.now() - 180_000).toISOString();
    active.sessions = [
      activityEntry('parent-row', '/tmp/project', { updatedAt }).session,
      activityEntry('child-row', '/tmp/project', {
        updatedAt,
        parentSessionId: 'parent-row',
      }).session,
      activityEntry('pr-row', '/tmp/project', {
        updatedAt,
        prs: [
          {
            number: 42,
            state: 'open',
            url: 'https://github.com/QwenLM/qwen-code/pull/42',
          },
        ],
      }).session,
      activityEntry('goal-row', '/tmp/project', {
        updatedAt,
        goal: { status: 'active', objective: 'ship', updatedAt },
      }).session,
    ];
    active.data = active.sessions;
    localStorage.setItem(key, 'compact');
    renderSidebar();
    await flushSidebar();
    const workspaceRow = (name: string) =>
      Array.from(
        container.querySelectorAll<HTMLElement>(
          '[data-sidebar-workspace] [data-web-shell-session-title]',
        ),
      )
        .find((el) => el.textContent === name)
        ?.closest<HTMLElement>('[role="button"]');
    const isReserved = (name: string) =>
      Boolean(
        workspaceRow(name)?.querySelector('[class*="sessionMetaSlotReserved"]'),
      );
    expect(isReserved('parent-row')).toBe(true);
    expect(isReserved('pr-row')).toBe(true);
    expect(isReserved('goal-row')).toBe(true);

    await openDisplayMenu();
    const layout = Array.from(
      document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.textContent?.startsWith('Session layout'))!;
    await act(async () => {
      layout.focus();
      layout.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
      );
    });
    const detailed = document.querySelector<HTMLElement>(
      `${submenuRadio}[data-state="unchecked"]`,
    )!;
    await act(async () => clickSidebarElement(detailed, true));
    await flushSidebar();

    expect(isReserved('parent-row')).toBe(true);
    expect(isReserved('pr-row')).toBe(false);
    expect(isReserved('goal-row')).toBe(false);
  });

  it('abbreviates time beside any secondary metadata in detailed mode and leaves standalone time unchanged', async () => {
    const updatedAt = new Date(Date.now() - 180_000).toISOString();
    localStorage.setItem('web-shell:session-layout', 'detailed');
    active.sessions = [
      activityEntry('continue-only', '/tmp/project', {
        updatedAt,
        needsContinuation: true,
      }).session,
      activityEntry('goal-only', '/tmp/project', {
        updatedAt,
        goal: { status: 'active', objective: 'ship', updatedAt },
      }).session,
      activityEntry('scheduled-only', '/tmp/project', {
        updatedAt,
        sourceType: 'scheduled_task',
      }).session,
      activityEntry('approval-only', '/tmp/project', {
        updatedAt,
        isWaitingForPermission: true,
      }).session,
      activityEntry('time-only', '/tmp/project', { updatedAt }).session,
    ];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();

    const rowTime = (name: string) => {
      const row = Array.from(
        container.querySelectorAll<HTMLElement>(
          '[data-sidebar-workspace] [data-web-shell-session-title]',
        ),
      )
        .find((el) => el.textContent === name)
        ?.closest<HTMLElement>('[role="button"]');
      return row?.querySelector('time');
    };
    for (const name of [
      'continue-only',
      'goal-only',
      'scheduled-only',
      'approval-only',
    ]) {
      const time = rowTime(name);
      expect({
        name,
        text: time?.textContent,
        title: time?.title,
        ariaLabel: time?.getAttribute('aria-label'),
      }).toEqual({
        name,
        text: '3m',
        title: '3 min ago',
        ariaLabel: '3 min ago',
      });
    }
    const standalone = rowTime('time-only');
    expect(standalone?.textContent).toBe('3 min ago');
    expect(standalone?.title).toBe('');
    expect(standalone?.getAttribute('aria-label')).toBeNull();
  });

  it('displays the active sort timestamp in detailed rows instead of hardcoding updatedAt', async () => {
    const now = Date.now();
    const ago = (minutes: number) =>
      new Date(
        now - minutes * 60_000 - (minutes > 0 ? 5_000 : 0),
      ).toISOString();
    connection.capabilities = {
      ...capabilities,
      features: [
        ...capabilities.features,
        'session_recency_sort',
        'session_created_at_sort',
        'session_last_user_prompt_sort',
      ],
    };
    workspace.capabilities = connection.capabilities;
    localStorage.setItem('web-shell:session-layout', 'detailed');
    localStorage.setItem(
      `web-shell:session-sort:${window.location.origin}`,
      'createdAt',
    );
    active.sessions = [
      activityEntry('alpha', '/tmp/project', {
        createdAt: ago(3 * 24 * 60),
        updatedAt: ago(0),
        recencyAt: ago(15),
        lastUserPromptAt: ago(45),
      }).session,
    ];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();
    const rowTime = () =>
      container.querySelector('[data-web-shell-session-secondary-meta] time')
        ?.textContent;
    expect(rowTime()).toBe('3d ago');

    // Switching sort to Recent follows recencyAt rather than updatedAt.
    localStorage.setItem(
      `web-shell:session-sort:${window.location.origin}`,
      'recencyAt',
    );
    act(() => root.unmount());
    root = createRoot(container);
    renderSidebar();
    await flushSidebar();
    expect(rowTime()).toBe('15 min ago');

    // Switching sort to Last question follows lastUserPromptAt.
    localStorage.setItem(
      `web-shell:session-sort:${window.location.origin}`,
      'lastUserPromptAt',
    );
    act(() => root.unmount());
    root = createRoot(container);
    renderSidebar();
    await flushSidebar();
    expect(rowTime()).toBe('45 min ago');
  });

  it('renders cross-workspace date groups with full rows and preserves search and outer sections', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'session_source_metadata'],
    };
    workspace.capabilities = connection.capabilities;
    localStorage.setItem(
      `web-shell:session-group-by:${window.location.origin}`,
      'activityDate',
    );
    const pinned = activityEntry('pinned', '/tmp/project', {
      isPinned: true,
    });
    activity.entries = [
      activityEntry('alpha', '/tmp/project'),
      activityEntry('beta', '/tmp/second', {
        updatedAt: localDay(0),
        parentSessionId: 'parent',
      }),
      pinned,
      activityEntry('scheduled', '/tmp/project', {
        sourceType: 'default',
        sourceId: 'scheduled_task_run:job',
      }),
      activityEntry('voice', '/tmp/project', {
        sourceId: 'realtime_voice:call',
      }),
      activityEntry('channel', '/tmp/project', { sourceType: 'channel' }),
    ];
    active.sessions = [pinned.session];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();
    expect(activity.open).toBe(true);
    expect(workspaceCwds()).toEqual([]);
    const today = container.querySelector<HTMLElement>(
      'section[aria-label="Today"]',
    );
    expect(today?.textContent).toContain('alpha');
    expect(today?.textContent).toContain('beta');
    expect(today?.textContent).not.toContain('pinned');
    expect(today?.textContent).not.toContain('scheduled');
    expect(today?.textContent).not.toContain('voice');
    expect(today?.textContent).not.toContain('channel');
    expect(
      today?.querySelector('button[aria-label="More actions"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain('Pinned');
    expect(
      container.querySelector('[data-testid="recent-sessions"]'),
    ).toBeNull();
    expect(
      container.querySelector('button[aria-label="Collapse all workspaces"]'),
    ).toBeNull();

    const search = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Search sessions"]',
    )!;
    await act(async () => search.click());
    const result = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="session-search-result"]',
    )!;
    await act(async () => result.click());
    expect(onLoadSession.mock.calls[0]?.slice(0, 2)).toEqual([
      'search-hit',
      '/tmp/project',
    ]);
  });

  it('hides the palette Workflows action when workflows are disabled for the active workspace', async () => {
    connection.sessionId = undefined;
    connection.sessionContext = undefined;
    connection.workspaceCwd = '/tmp/project';
    connection.supportedCommands = undefined;
    const onOpenWorkflows = vi.fn();
    const appPalette = {
      workspaceSettings: [],
      settingsAvailable: true,
      projectFeaturesAvailable: true,
      workspaceSettingsWritable: true,
      hasLiveSetup: false,
      hasModelManagement: false,
      commands: [],
      onOpenSettingTarget: vi.fn(),
      onRunCommand: vi.fn(),
      onNewSession: vi.fn(() => true),
      shortcutDisabled: false,
    };
    const workspacesWithWorkflows = (workflowsEnabled: boolean) =>
      [
        { ...capabilities.workspaces[0], workflowsEnabled },
        { ...capabilities.workspaces[1], workflowsEnabled },
      ] as typeof capabilities.workspaces;

    renderSidebar({
      commandPalette: appPalette,
      workspaces: workspacesWithWorkflows(false),
      onOpenWorkflows,
    });
    const search = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Search sessions"]',
    )!;
    await act(async () => search.click());
    expect(
      document.body
        .querySelector('[data-testid="session-search-result"]')
        ?.getAttribute('data-has-workflows'),
    ).toBe('false');
    expect(
      document.body
        .querySelector('[data-testid="session-search-result"]')
        ?.getAttribute('data-selected-workspace'),
    ).toBe('/tmp/project');

    renderSidebar({
      commandPalette: appPalette,
      workspaces: workspacesWithWorkflows(true),
      onOpenWorkflows,
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      document.body
        .querySelector('[data-testid="session-search-result"]')
        ?.getAttribute('data-has-workflows'),
    ).toBe('true');
  });

  it('gates palette actions to the host-customized sidebar navigation', async () => {
    connection.sessionId = undefined;
    connection.sessionContext = undefined;
    connection.workspaceCwd = '/tmp/project';
    const appPalette = {
      workspaceSettings: [],
      settingsAvailable: true,
      projectFeaturesAvailable: true,
      workspaceSettingsWritable: true,
      hasLiveSetup: false,
      hasModelManagement: false,
      commands: [],
      onOpenSettingTarget: vi.fn(),
      onRunCommand: vi.fn(),
      onNewSession: vi.fn(() => true),
      onOpenSkills: vi.fn(),
      shortcutDisabled: false,
    };
    renderSidebar({
      commandPalette: appPalette,
      primaryNav: { items: ['newTask'] },
      footer: { items: ['theme'] },
      onOpenPlugins: vi.fn(),
      onOpenScheduledTasks: vi.fn(),
      onOpenEventInbox: vi.fn(),
      onOpenPrWatches: vi.fn(),
      onOpenGoals: vi.fn(),
      onOpenArtifacts: vi.fn(),
      onOpenWorkflows: vi.fn(),
      onOpenWorkspacesOverview: vi.fn(),
      onOpenDaemonStatus: vi.fn(),
      onOpenSettings: vi.fn(),
    });
    const search = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Search sessions"]',
    )!;
    await act(async () => search.click());
    expect(
      document.body
        .querySelector('[data-testid="session-search-result"]')
        ?.getAttribute('data-palette-actions'),
    ).toBe('');
  });

  it('routes the palette settings action through the host footer settings override', async () => {
    connection.sessionId = undefined;
    connection.sessionContext = undefined;
    connection.workspaceCwd = '/tmp/project';
    const appPalette = {
      workspaceSettings: [],
      settingsAvailable: true,
      projectFeaturesAvailable: true,
      workspaceSettingsWritable: true,
      hasLiveSetup: false,
      hasModelManagement: false,
      commands: [],
      onOpenSettingTarget: vi.fn(),
      onRunCommand: vi.fn(),
      onNewSession: vi.fn(() => true),
      shortcutDisabled: false,
    };
    const onCustomSettings = vi.fn();
    const onOpenSettings = vi.fn();
    renderSidebar({
      commandPalette: appPalette,
      primaryNav: { items: ['newTask'] },
      footer: { items: ['settings'], onOpenSettings: onCustomSettings },
      onOpenSettings,
    });
    const search = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Search sessions"]',
    )!;
    await act(async () => search.click());
    expect(capturedPalette.onOpenSettings).toBe(onCustomSettings);
    capturedPalette.onOpenSettings?.();
    expect(onCustomSettings).toHaveBeenCalledTimes(1);
    expect(onOpenSettings).not.toHaveBeenCalled();

    renderSidebar({
      commandPalette: appPalette,
      primaryNav: { items: ['newTask'] },
      footer: { items: ['settings'] },
      onOpenSettings,
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(capturedPalette.onOpenSettings).toBe(onOpenSettings);
    capturedPalette.onOpenSettings?.();
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it('switches modes, persists the choice, and restores workspace sections', async () => {
    activity.entries = [activityEntry('alpha', '/tmp/project')];
    workspace.client.listWorkspaceSessionsPage.mockImplementation(
      async (cwd: string) => ({
        sessions: cwd === '/tmp/project' ? [activity.entries[0]!.session] : [],
      }),
    );
    const recent = () =>
      container.querySelector('[data-testid="recent-sessions"]');
    renderSidebar();
    await flushSidebar();
    expect(workspaceCwds()).toEqual(['/tmp/project', '/tmp/second']);
    expect(recent()?.textContent).toContain('alpha');
    expect(
      container.querySelector('span[aria-label="2 workspaces"]'),
    ).not.toBeNull();
    await selectGroupBy('Activity date');
    expect(workspaceCwds()).toEqual([]);
    expect(recent()).toBeNull();
    expect(
      container.querySelector('section[aria-label="Today"]')?.textContent,
    ).toContain('alpha');
    expect(activity.open).toBe(true);
    expect(container.textContent).toContain('Recent conversations');
    expect(
      Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent === 'Workspaces',
      ),
    ).toBeUndefined();
    expect(
      container.querySelector('span[aria-label="2 workspaces"]'),
    ).toBeNull();
    expect(
      localStorage.getItem(
        `web-shell:session-group-by:${window.location.origin}`,
      ),
    ).toBe('activityDate');
    await selectGroupBy('Workspace');
    expect(workspaceCwds()).toEqual(['/tmp/project', '/tmp/second']);
    expect(recent()?.textContent).toContain('alpha');
    expect(activity.open).toBe(false);
    expect(container.textContent).not.toContain('Recent conversations');
    expect(
      container.querySelector('span[aria-label="2 workspaces"]'),
    ).not.toBeNull();
  });

  it('offers grouping with one workspace and no other optional display features', async () => {
    connection.capabilities = {
      ...capabilities,
      workspaces: capabilities.workspaces.slice(0, 1),
    };
    workspace.capabilities = connection.capabilities;
    activity.entries = [activityEntry('alpha', '/tmp/project')];
    renderSidebar();
    await flushSidebar();
    await selectGroupBy('Activity date');
    expect(workspaceCwds()).toEqual([]);
    expect(container.textContent).toContain('alpha');
  });

  it('applies original and optimistic pin state before date filtering', async () => {
    const organizationWrites: Array<() => void> = [];
    workspaceActions.updateSessionOrganization.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          organizationWrites.push(resolve);
        }),
    );
    localStorage.setItem(
      `web-shell:session-group-by:${window.location.origin}`,
      'activityDate',
    );
    const candidate = activityEntry('candidate', '/tmp/project');
    const originalPinned = activityEntry('original-pinned', '/tmp/project', {
      isPinned: true,
    });
    activity.entries = [candidate, originalPinned];
    active.sessions = [candidate.session, originalPinned.session];
    active.data = active.sessions;
    const setCandidatePinned = (pinned: boolean) => {
      const update = (session: DaemonSessionSummary) =>
        session.sessionId === 'candidate'
          ? { ...session, isPinned: pinned }
          : session;
      activity.entries = activity.entries.map((entry) => ({
        ...entry,
        session: update(entry.session),
      }));
      active.sessions = active.sessions.map(update);
      active.data = active.sessions;
      renderSidebar();
    };
    renderSidebar();
    await flushSidebar();
    expect(
      container.querySelector('section[aria-label="Today"]')?.textContent,
    ).toContain('candidate');
    expect(
      container.querySelector('section[aria-label="Today"]')?.textContent,
    ).not.toContain('original-pinned');

    const pin = container.querySelector<HTMLButtonElement>(
      'section[aria-label="Today"] button[aria-label="Pin"]',
    )!;
    await act(async () => pin.click());
    await flushSidebar();
    expect(
      container.querySelector('section[aria-label="Today"]')?.textContent ?? '',
    ).not.toContain('candidate');
    expect(organizationWrites).toHaveLength(1);
    setCandidatePinned(true);
    organizationWrites[0]!();
    await flushSidebar();

    const unpin = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        'button[aria-label="Unpin"]',
      ),
    ).find((button) =>
      button
        .closest('[class*="sessionRow"]')
        ?.textContent?.includes('candidate'),
    )!;
    await act(async () => unpin.click());
    await flushSidebar();
    expect(
      container.querySelector('section[aria-label="Today"]')?.textContent,
    ).toContain('candidate');
    expect(organizationWrites).toHaveLength(2);
    setCandidatePinned(false);
    organizationWrites[1]!();
    await flushSidebar();
    expect(
      container.querySelector('section[aria-label="Today"]')?.textContent,
    ).toContain('candidate');
  });

  it('tracks completion only for sessions rendered in date mode', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'session_source_metadata'],
    };
    workspace.capabilities = connection.capabilities;
    localStorage.setItem(
      `web-shell:session-group-by:${window.location.origin}`,
      'activityDate',
    );
    const channel = activityEntry('channel', '/tmp/project', {
      sourceType: 'channel',
      hasActivePrompt: true,
    });
    activity.entries = [channel];
    renderSidebar({ collapsed: true, layout: 'rail' });
    await flushSidebar();
    activity.entries = [
      {
        ...channel,
        session: { ...channel.session, hasActivePrompt: false },
      },
    ];
    renderSidebar({ collapsed: true, layout: 'rail' });
    await flushSidebar();
    const homeTrigger = container.querySelector<HTMLElement>(
      '[data-web-shell-home-trigger]',
    )!;
    expect(homeTrigger.getAttribute('aria-label')).not.toContain('Finished');

    const ordinary = activityEntry('ordinary', '/tmp/project', {
      hasActivePrompt: true,
    });
    activity.entries = [ordinary];
    renderSidebar({ collapsed: true, layout: 'rail' });
    await flushSidebar();
    activity.entries = [
      {
        ...ordinary,
        session: { ...ordinary.session, hasActivePrompt: false },
      },
    ];
    renderSidebar({ collapsed: true, layout: 'rail' });
    await flushSidebar();
    expect(homeTrigger.getAttribute('aria-label')).toContain('Finished');
  });

  it('keeps date groups visible when the workspace section was collapsed', async () => {
    localStorage.setItem(
      'qwen.web-shell.sidebar.workspace-expanded:projects',
      'false',
    );
    localStorage.setItem(
      `web-shell:session-group-by:${window.location.origin}`,
      'activityDate',
    );
    activity.entries = [activityEntry('alpha', '/tmp/project')];
    renderSidebar();
    await flushSidebar();
    const today = container.querySelector<HTMLElement>(
      'section[aria-label="Today"]',
    );
    expect(today).not.toBeNull();
    expect(today!.closest('[hidden]')).toBeNull();
    expect(container.textContent).toContain('Recent conversations');
    expect(
      Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent === 'Workspaces',
      ),
    ).toBeUndefined();
  });

  it('falls back to Workspace when a visible workspace is untrusted', async () => {
    localStorage.setItem(
      `web-shell:session-group-by:${window.location.origin}`,
      'activityDate',
    );
    connection.capabilities = {
      ...capabilities,
      workspaces: capabilities.workspaces.map((entry, index) => ({
        ...entry,
        trusted: index === 0,
      })),
    };
    workspace.capabilities = connection.capabilities;
    renderSidebar();
    await flushSidebar();
    expect(activity.open).toBe(false);
    expect(workspaceCwds()).toEqual(['/tmp/project', '/tmp/second']);
    await openDisplayMenu();
    expect(
      Array.from(
        document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ).some((item) => item.textContent?.startsWith('Group by')),
    ).toBe(false);
  });

  it('falls back when organized sessions lack qualified REST support', async () => {
    connection.capabilities = {
      ...capabilities,
      features: capabilities.features.filter(
        (feature) => feature !== 'workspace_qualified_rest_core',
      ),
    };
    workspace.capabilities = connection.capabilities;
    localStorage.setItem(
      `web-shell:session-group-by:${window.location.origin}`,
      'activityDate',
    );
    renderSidebar();
    await flushSidebar();
    expect(activity.open).toBe(false);
    expect(workspaceCwds()).toEqual(['/tmp/project', '/tmp/second']);
    await openDisplayMenu();
    expect(
      Array.from(
        document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ).some((item) => item.textContent?.startsWith('Group by')),
    ).toBe(false);
  });

  it('falls back when the home source switch selects channels', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [
        ...capabilities.features,
        'session_source_metadata',
        'channel_management',
      ],
    };
    workspace.capabilities = connection.capabilities;
    localStorage.setItem(
      `web-shell:session-group-by:${window.location.origin}`,
      'activityDate',
    );
    activity.entries = [activityEntry('alpha', '/tmp/project')];
    renderSidebar();
    await flushSidebar();
    expect(activity.open).toBe(true);
    const channelTab = Array.from(
      container.querySelectorAll<HTMLElement>('[role="tab"]'),
    ).find((tab) => tab.textContent === 'Channels')!;
    await act(async () => {
      channelTab.focus();
      channelTab.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
      await Promise.resolve();
    });
    await flushSidebar();
    expect(channelTab.getAttribute('aria-selected')).toBe('true');
    expect(activity.open).toBe(false);
    expect(workspaceCwds()).toEqual(['/tmp/project', '/tmp/second']);
    await openDisplayMenu();
    expect(
      Array.from(
        document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ).some((item) => item.textContent?.startsWith('Group by')),
    ).toBe(false);
  });

  it('falls back for channel, managed, and empty project scopes', async () => {
    const scopedCapabilities = {
      ...capabilities,
      features: [
        ...capabilities.features,
        'session_source_metadata',
        'channel_management',
      ],
    };
    connection.capabilities = scopedCapabilities;
    workspace.capabilities = scopedCapabilities;
    localStorage.setItem(
      `web-shell:session-group-by:${window.location.origin}`,
      'activityDate',
    );
    renderSidebar({ activePage: 'channels', layout: 'rail' });
    await flushSidebar();
    expect(activity.open).toBe(false);
    expect(workspaceCwds()).toEqual(['/tmp/project', '/tmp/second']);

    renderSidebar({
      activePage: 'home',
      managedWorkspaces: <div>Managed sessions</div>,
    });
    await flushSidebar();
    expect(activity.open).toBe(false);
    expect(workspaceCwds()).toEqual(['/tmp/project', '/tmp/second']);

    connection.capabilities = scopedCapabilities;
    workspace.capabilities = scopedCapabilities;
    renderSidebar({ activePage: 'home', managedWorkspaces: undefined });
    await flushSidebar();
    await selectWorkspaceFilter('No workspace');
    expect(activity.open).toBe(false);
    expect(workspaceCwds()).toEqual([]);
    await openDisplayMenu();
    expect(
      Array.from(
        document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ).some((item) => item.textContent?.startsWith('Group by')),
    ).toBe(false);
  });

  it('mirrors selected sort and source in activity-date requests and falls back when opened', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [
        ...capabilities.features,
        'session_source_metadata',
        'session_recency_sort',
        'session_last_user_prompt_sort',
        'session_parent_activity_sort',
      ],
    };
    workspace.capabilities = connection.capabilities;
    localStorage.setItem(
      `web-shell:session-group-by:${window.location.origin}`,
      'activityDate',
    );
    localStorage.setItem(
      `web-shell:session-sort:${window.location.origin}`,
      'lastUserPromptAt',
    );
    activity.entries = [activityEntry('alpha', '/tmp/project')];
    renderSidebar();
    await flushSidebar();
    expect(activity.options).toMatchObject({
      open: true,
      sortBy: 'lastUserPromptAt',
      groupByParent: true,
      sourceType: 'default',
    });
    const openActivity = container.querySelector<HTMLButtonElement>(
      'button[aria-label="View activity"]',
    );
    expect(openActivity).not.toBeNull();
    await act(async () => {
      clickSidebarElement(openActivity!, true);
      await Promise.resolve();
    });
    await flushSidebar();
    expect(activity.options).toMatchObject({
      open: true,
      sortBy: 'recencyAt',
      groupByParent: false,
    });
    expect(activity.options?.sourceType).toBeUndefined();
  });
});
