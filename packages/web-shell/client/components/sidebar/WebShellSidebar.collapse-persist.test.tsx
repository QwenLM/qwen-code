// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { WebShellLanguage } from '../../i18n';
import type { WebShellSidebarSessionActionsOptions } from './WebShellSidebar';
import { TOUCH_COMPOSER_QUERY } from '../../hooks/useIsTouchComposer';
import sidebarStyles from './WebShellSidebar.module.css';
import { setLivePresence } from '../../live/live-presence';
import {
  clickSidebarElement as click,
  createSidebarMocks,
  DAEMON_APPROVAL_MODES,
  flushSidebar,
  installSidebarDomShims,
  makeSidebarSession as makeSession,
  useResolvedWebShellSessions,
  sidebarSessionPage,
  useSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';

const mocks = createSidebarMocks({
  colorOptions: ['red', 'orange', 'yellow', 'green', 'blue', 'purple'],
  connection: { capabilities: undefined },
});
const {
  connection,
  workspace,
  workspaceActions,
  active,
  pinned,
  archived,
  refreshSessionCatalogQueries,
  useSessionCatalogQueries,
  loadSession,
} = mocks;
// Stable identity across renders: the sidebar's useLayoutEffect depends on
// the controller object, and a fresh literal per render re-runs the effect
// (extra refreshQueries) on each render.
const sessionCatalogController = {
  refreshQueries: refreshSessionCatalogQueries,
  invalidateWorkspace: vi.fn(),
  refreshWorkspace: vi.fn(),
  renamed: vi.fn(),
  toggleSessionPinned: vi.fn(),
};

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DAEMON_APPROVAL_MODES,
  useConnection: () => mocks.connection,
  useActions: () => mocks.actions,
  useWorkspace: () => mocks.workspace,
  useWorkspaceActions: () => mocks.workspaceActions,
  useChannels: () => mocks.channels,
  useSessions: (options?: { archiveState?: string; group?: string }) =>
    sidebarSessionPage(mocks, options),
  useStreamingState: () => 'idle',
}));

vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useWebShellSessions: (options?: {
    enabled?: boolean;
    archiveState?: string;
    group?: string;
  }) => useResolvedWebShellSessions(mocks, options),
  useSessionCatalogController: () => sessionCatalogController,
  useSessionCatalogPolling: () => undefined,
  useSessionCatalogQuery: (
    client: typeof mocks.workspace.client,
    query: { workspaceCwd: string; options?: Record<string, unknown> },
    options: { autoLoad?: boolean; enabled?: boolean },
  ) => useSidebarSessionCatalogQuery(client, query, options),
  useSessionCatalogQueries,
}));

const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');
const { COLLAPSED_SESSION_SECTIONS_STORAGE_KEY } = await import(
  './collapsedSessionSections'
);

installSidebarDomShims();

const organizationCapabilities = {
  qwenCodeVersion: '1.2.3',
  features: ['session_organization'],
};

const namedGroup = {
  id: 'group-1',
  name: 'Backend',
  color: 'green' as const,
  order: 0,
  createdAt: '2026-07-04T00:00:00.000Z',
  updatedAt: '2026-07-04T00:00:00.000Z',
};

let root: Root;
let container: HTMLDivElement;
let archivedSessionsTarget: HTMLDivElement;

function renderSidebar(
  collapsed = false,
  props: {
    archivedSessionsTarget?: HTMLElement | null;
    onNewSession?: () => Promise<boolean> | boolean;
    onError?: React.ComponentProps<typeof WebShellSidebar>['onError'];
    onSelectCurrentSession?: () => void;
    currentSessionActive?: boolean;
    onLoadStandaloneSession?: (sessionId: string) => void;
    onStandaloneNotice?: (message: string) => void;
    layout?: 'single' | 'rail';
    activePage?: string;
    containerWidth?: number;
    onOpenHome?: () => void;
    onCollapsedChange?: (collapsed: boolean) => void;
    mobileOpen?: boolean;
    onMobileClose?: () => void;
    footer?: false;
    sessionActions?: WebShellSidebarSessionActionsOptions;
    strict?: boolean;
    showLive?: boolean;
    onOpenLive?: () => void;
    language?: WebShellLanguage;
  } = {},
) {
  const sidebar = (
    <WebShellSidebar
      archivedSessionsTarget={props.archivedSessionsTarget}
      collapsed={collapsed}
      currentSessionActive={props.currentSessionActive}
      layout={props.layout}
      activePage={props.activePage}
      containerWidth={props.containerWidth}
      onOpenHome={props.onOpenHome}
      onOpenLive={props.onOpenLive}
      showLive={props.showLive}
      onCollapsedChange={props.onCollapsedChange ?? (() => {})}
      onOpenSettings={() => {}}
      onOpenDaemonStatus={() => {}}
      onOpenScheduledTasks={() => {}}
      onOpenWorkflows={() => {}}
      onOpenGoals={() => {}}
      onOpenSessions={() => {}}
      onOpenSplitView={() => {}}
      onNewSession={props.onNewSession ?? (() => false)}
      onLoadSession={loadSession}
      onLoadStandaloneSession={props.onLoadStandaloneSession}
      onStandaloneNotice={props.onStandaloneNotice}
      onSelectCurrentSession={props.onSelectCurrentSession}
      mobileOpen={props.mobileOpen}
      onMobileClose={props.onMobileClose}
      footer={props.footer}
      onError={props.onError ?? (() => {})}
      sessionActions={props.sessionActions}
    />
  );
  act(() => {
    root.render(
      <I18nProvider language={props.language ?? 'en'}>
        {props.strict ? <StrictMode>{sidebar}</StrictMode> : sidebar}
      </I18nProvider>,
    );
  });
}

async function openCollapsedGroupActions(
  props: Parameters<typeof renderSidebar>[1] = {},
): Promise<{
  switcher: HTMLElement;
  moreActions: HTMLButtonElement;
  groupItem: HTMLElement;
}> {
  renderSidebar(true, props);
  await flushSidebar();

  const trigger = container.querySelector<HTMLElement>(
    '[data-web-shell-collapsed-session-trigger]',
  );
  act(() => {
    trigger!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
  });
  await flushSidebar();

  const switcher = document.querySelector<HTMLElement>(
    '[data-web-shell-collapsed-session-switcher]',
  );
  const moreActions = switcher?.querySelector<HTMLButtonElement>(
    'button[aria-label="More actions"]',
  );
  expect(moreActions).not.toBeNull();
  act(() => {
    moreActions!.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
    );
  });
  await flushSidebar();

  const groupItem = Array.from(
    document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((item) => item.textContent?.includes('Group'));
  expect(groupItem).not.toBeNull();
  return {
    switcher: switcher!,
    moreActions: moreActions!,
    groupItem: groupItem!,
  };
}

function groupHeader(label: string): HTMLButtonElement {
  const section = container.querySelector<HTMLElement>(
    `section[aria-label="${label}"]`,
  );
  expect(section).not.toBeNull();
  const header = section!.querySelector<HTMLButtonElement>(
    'button[aria-expanded]',
  );
  expect(header).not.toBeNull();
  return header!;
}

beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container.appendChild(document.createElement('div')));
  archivedSessionsTarget = container.appendChild(document.createElement('div'));
  connection.status = 'connected';
  connection.loadingTranscript = false;
  connection.error = undefined;
  connection.sessionId = null;
  connection.sessionContext = undefined;
  workspace.client.listWorkspaceSessionsPage
    .mockReset()
    .mockResolvedValue({ sessions: [] });
  workspace.client.listStandaloneSessionsPage
    .mockReset()
    .mockResolvedValue({ sessions: [] });
  workspace.client.archiveStandaloneSessions.mockReset();
  workspaceActions.updateSessionOrganization.mockReset().mockResolvedValue({});
  active.archiveSession.mockClear();
  connection.workspaceCwd = '/tmp/project';
  connection.capabilities = organizationCapabilities;
  workspace.capabilities = organizationCapabilities;
  workspaceActions.listSessionGroups.mockReset();
  workspaceActions.listSessionGroups.mockResolvedValue({
    groups: [namedGroup],
    colorOptions: ['red', 'orange', 'yellow', 'green', 'blue', 'purple'],
  });
  active.sessions = [
    makeSession('session-a', {
      displayName: 'API review',
      groupId: 'group-1',
    }),
    makeSession('session-b', {
      displayName: 'Release notes',
      groupId: null,
    }),
  ];
  active.data = active.sessions;
  pinned.sessions = [];
  pinned.data = pinned.sessions;
  archived.sessions = [];
  archived.data = archived.sessions;
  refreshSessionCatalogQueries.mockReset();
  useSessionCatalogQueries.mockReset();
  useSessionCatalogQueries.mockReturnValue([]);
  loadSession.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe('WebShellSidebar collapsed session group persistence', () => {
  it.each([220, 260, 400])(
    'keeps at least 220px for the secondary column with saved total width %s',
    async (savedWidth) => {
      window.localStorage.setItem(
        'qwen-code-web-shell-sidebar-width',
        String(savedWidth),
      );
      renderSidebar(false, { layout: 'rail' });
      await flushSidebar();
      const sidebar = container.querySelector<HTMLElement>('aside')!;
      expect(sidebar.style.getPropertyValue('--web-shell-sidebar-width')).toBe(
        `${Math.max(savedWidth, 276)}px`,
      );
      expect(
        sidebar.style.getPropertyValue('--web-shell-sidebar-min-width'),
      ).toBe('276px');
      renderSidebar(false, { layout: 'single' });
      await flushSidebar();
      expect(sidebar.style.getPropertyValue('--web-shell-sidebar-width')).toBe(
        `${savedWidth}px`,
      );
    },
  );
  it('moves the session search to the right of the activity toggle', async () => {
    renderSidebar();
    await flushSidebar();

    const topRow = container.querySelector<HTMLElement>(
      `.${sidebarStyles.topRow}`,
    );
    expect(topRow).not.toBeNull();
    const search = topRow!.querySelector<HTMLButtonElement>(
      'button[aria-label="Search sessions"]',
    );
    const activity = topRow!.querySelector<HTMLButtonElement>(
      'button[aria-label="View activity"]',
    );
    expect(search).not.toBeNull();
    expect(activity).not.toBeNull();
    expect(search!.parentElement).toBe(activity!.parentElement);
    const controls = [...activity!.parentElement!.querySelectorAll('button')];
    expect(controls.indexOf(search!)).toBeGreaterThan(
      controls.indexOf(activity!),
    );

    const projectsHeader = container.querySelector<HTMLElement>(
      `.${sidebarStyles.projectsHeader}`,
    );
    expect(projectsHeader).not.toBeNull();
    expect(
      projectsHeader!.querySelector('button[aria-label="Search sessions"]'),
    ).toBeNull();

    click(search!);
    await flushSidebar();
    expect(
      topRow!.querySelector('input[aria-label="Search sessions"]'),
    ).toBeNull();
    expect(
      document.querySelector(
        '[role="dialog"] input[aria-label="Search sessions"]',
      ),
    ).not.toBeNull();
  });
  it('hides the session search while the activity view is open', async () => {
    renderSidebar();
    await flushSidebar();

    const activity = container.querySelector<HTMLButtonElement>(
      'button[aria-label="View activity"]',
    );
    expect(activity).not.toBeNull();
    act(() => click(activity!));
    await flushSidebar();

    expect(
      container.querySelector('button[aria-label="Search sessions"]'),
    ).toBeNull();
    const close = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Close activity view"]',
    );
    expect(close).not.toBeNull();
    act(() => click(close!));
    await flushSidebar();
    expect(
      container.querySelector('button[aria-label="Search sessions"]'),
    ).not.toBeNull();
  });
  it('opens search in a dialog without changing the mobile drawer header', async () => {
    renderSidebar(false, { mobileOpen: true });
    await flushSidebar();

    const topRow = container.querySelector<HTMLElement>(
      `.${sidebarStyles.topRow}`,
    );
    const search = topRow!.querySelector<HTMLButtonElement>(
      'button[aria-label="Search sessions"]',
    );
    expect(search).not.toBeNull();
    act(() => click(search!));
    await flushSidebar();

    expect(
      topRow!.querySelector('input[aria-label="Search sessions"]'),
    ).toBeNull();
    expect(
      document.querySelector(
        '[role="dialog"] input[aria-label="Search sessions"]',
      ),
    ).not.toBeNull();
  });
  it('opens search outside a narrow column while preserving its brand', async () => {
    window.localStorage.setItem('qwen-code-web-shell-sidebar-width', '276');
    renderSidebar(false, { layout: 'rail' });
    await flushSidebar();

    const topRow = container.querySelector<HTMLElement>(
      `.${sidebarStyles.topRow}`,
    );
    const search = topRow!.querySelector<HTMLButtonElement>(
      'button[aria-label="Search sessions"]',
    );
    expect(search).not.toBeNull();
    act(() => click(search!));
    await flushSidebar();

    expect(
      topRow!.querySelector('input[aria-label="Search sessions"]'),
    ).toBeNull();
    expect(topRow!.querySelector(`.${sidebarStyles.brandName}`)).not.toBeNull();
    expect(
      document.querySelector(
        '[role="dialog"] input[aria-label="Search sessions"]',
      ),
    ).not.toBeNull();
  });
  it('keeps the session search in the Channels section header', async () => {
    connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['session_source_metadata', 'session_organization'],
    };
    workspace.capabilities = connection.capabilities;
    renderSidebar(false, { layout: 'rail', activePage: 'channels' });
    await flushSidebar();

    const header = container.querySelector<HTMLElement>(
      `.${sidebarStyles.sectionHeader}`,
    );
    expect(header).not.toBeNull();
    expect(header!.textContent).toContain('Channels');
    const search = header!.querySelector<HTMLButtonElement>(
      'button[aria-label="Search sessions"]',
    );
    expect(search).not.toBeNull();
    act(() => click(search!));
    await flushSidebar();
    expect(
      header!.querySelector('input[aria-label="Search sessions"]'),
    ).toBeNull();
    expect(
      document.querySelector(
        '[role="dialog"] input[aria-label="Search sessions"]',
      ),
    ).not.toBeNull();
  });
  it('uses drawer constraints and closes mobile without persisting desktop collapse', async () => {
    const onCollapsedChange = vi.fn();
    const onMobileClose = vi.fn();
    renderSidebar(false, {
      mobileOpen: true,
      onMobileClose,
      onCollapsedChange,
      footer: false,
    });
    await flushSidebar();

    const sidebar = container.querySelector<HTMLElement>('aside');
    expect(sidebar?.className).toContain(sidebarStyles.mobileOpen);
    expect(
      sidebar?.style.getPropertyValue('--web-shell-sidebar-min-width'),
    ).toBe('220px');
    expect(
      sidebar?.style.getPropertyValue('--web-shell-sidebar-max-width'),
    ).toBe('512px');

    const resizeHandle =
      container.querySelector<HTMLElement>('[role="separator"]');
    expect(resizeHandle).not.toBeNull();
    act(() => {
      resizeHandle!.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          clientX: 300,
          pointerId: 1,
        }),
      );
      window.dispatchEvent(
        new PointerEvent('pointerup', { clientX: 100, pointerId: 1 }),
      );
    });
    expect(onCollapsedChange).not.toHaveBeenCalled();
    expect(
      window.localStorage.getItem('qwen-code-web-shell-sidebar-width'),
    ).toBeNull();

    const close = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Collapse"]',
    );
    expect(close).not.toBeNull();
    expect(
      container.querySelectorAll(`.${sidebarStyles.footer} button`),
    ).toHaveLength(1);
    click(close!);

    expect(onMobileClose).toHaveBeenCalledOnce();
    expect(onCollapsedChange).not.toHaveBeenCalled();
    expect(
      window.localStorage.getItem('qwen-code-web-shell-sidebar-collapsed'),
    ).toBeNull();
  });

  it('includes secondary workspace attention without querying the primary workspace', async () => {
    const multiWorkspaceCapabilities = {
      ...organizationCapabilities,
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/tmp/other',
          primary: false,
          trusted: true,
        },
      ],
    };
    connection.capabilities = multiWorkspaceCapabilities;
    workspace.capabilities = multiWorkspaceCapabilities;
    useSessionCatalogQueries.mockImplementation((_client, queries) => {
      const activeQueries = queries.filter(
        (query: { options: { group?: string } }) =>
          query.options.group === 'all',
      );
      if (activeQueries.length === 0) return [];
      return [
        {
          page: {
            sessions: [
              makeSession('secondary-approval', {
                workspaceCwd: '/tmp/other',
                isWaitingForPermission: true,
              }),
            ],
          },
        },
      ];
    });

    renderSidebar(true);
    await flushSidebar();

    const activeQueryCalls = useSessionCatalogQueries.mock.calls
      .map((call) => call[1])
      .filter((queries) =>
        queries.some(
          (query: { options: { group?: string; pageSize?: number } }) =>
            query.options.group === 'all' && query.options.pageSize !== 100,
        ),
      );
    expect(activeQueryCalls.length).toBeGreaterThan(0);
    for (const queries of activeQueryCalls) {
      expect(queries).toEqual([
        expect.objectContaining({
          routeKind: 'qualified',
          workspaceCwd: '/tmp/other',
        }),
      ]);
    }
    expect(
      container.querySelector(
        '[data-web-shell-collapsed-session-status="approval"]',
      ),
    ).not.toBeNull();
  });

  it('prioritizes the prompt spinner over the background icon and clears it on completion', async () => {
    const taskSession = makeSession('background-session', {
      hasActivePrompt: true,
      hasRunningBackgroundTasks: true,
      activeWorkState: 'active',
    });
    const update = async (
      hasActivePrompt: boolean,
      hasRunningBackgroundTasks?: boolean,
    ) => {
      active.sessions = [
        { ...taskSession, hasActivePrompt, hasRunningBackgroundTasks },
      ];
      active.data = active.sessions;
      renderSidebar(false);
      await flushSidebar();
    };
    const busyMarker = () =>
      container.querySelector(`.${sidebarStyles.sessionLoading}`);
    const isBackgroundBusy = () =>
      busyMarker()?.classList.contains(
        sidebarStyles.sessionLoadingBackground,
      ) === true;
    await update(true, true);
    expect(
      container.querySelector('[data-web-shell-session-running]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-session-background-running]'),
    ).toBeNull();
    // The dot is prompt-gated, so during a turn the busy marker is the only
    // surface left that can name the background work.
    expect(busyMarker()?.getAttribute('aria-label')).toBe('Running');
    expect(busyMarker()?.getAttribute('title')).toBe(
      'Running · Background tasks running',
    );
    expect(isBackgroundBusy()).toBe(true);
    await update(false, true);
    expect(
      container.querySelector('[data-web-shell-session-running]'),
    ).toBeNull();
    const icon = container.querySelector(
      '[data-web-shell-session-background-running]',
    );
    expect(icon?.getAttribute('aria-label')).toBe('Background tasks running');
    expect(icon?.querySelector('svg')).toBeNull();
    expect(container.querySelector('[aria-label="Active work"]')).toBeNull();
    expect(
      container.querySelector('[data-web-shell-session-active-work]'),
    ).toBeNull();
    // The dot is the named carrier in this shape, so the marker must stay
    // unnamed and carry no title: the row would otherwise announce the same
    // string twice, and the title only repeats it.
    expect(busyMarker()?.getAttribute('aria-label')).toBeNull();
    expect(busyMarker()?.getAttribute('title')).toBeNull();
    expect(
      container.querySelectorAll('[aria-label="Background tasks running"]')
        .length,
    ).toBe(1);
    expect(isBackgroundBusy()).toBe(true);
    await update(false, false);
    expect(
      container.querySelector('[data-web-shell-session-background-running]'),
    ).toBeNull();
    expect(isBackgroundBusy()).toBe(false);
    expect(busyMarker()?.getAttribute('title')).toBeNull();
    await update(false);
    expect(
      container.querySelector('[data-web-shell-session-background-running]'),
    ).toBeNull();
    expect(isBackgroundBusy()).toBe(false);
  });

  it('keeps the busy marker when background work is the only activity', async () => {
    // A monitor holds no active-work category, so the daemon grades the row
    // idle while background tasks are running. Reading only the turn and
    // active-work terms would drop the marker here and leave the row looking
    // finished — and would leave Archive enabled on a row that says it is busy.
    const capabilities = {
      qwenCodeVersion: '1.2.3',
      features: [
        'session_organization',
        'session_archive',
        'workspace_qualified_rest_core',
      ],
    };
    connection.capabilities = capabilities;
    workspace.capabilities = capabilities;
    active.sessions = [
      makeSession('monitor-only', {
        hasActivePrompt: false,
        hasRunningBackgroundTasks: true,
        activeWorkState: 'idle',
      }),
    ];
    active.data = active.sessions;
    renderSidebar(false);
    await flushSidebar();
    const marker = container.querySelector(`.${sidebarStyles.sessionLoading}`);
    expect(marker).not.toBeNull();
    expect(marker?.getAttribute('aria-label')).toBeNull();
    expect(
      marker?.classList.contains(sidebarStyles.sessionLoadingBackground),
    ).toBe(true);
    expect(
      container.querySelector('[data-web-shell-session-active-work]'),
    ).toBeNull();

    const row = [
      ...container.querySelectorAll<HTMLElement>(
        `div.${sidebarStyles.sessionRow}`,
      ),
    ].find((element) => element.textContent?.includes('monitor-only'))!;
    const trigger = row.querySelector<HTMLButtonElement>(
      'button[aria-label="More actions"]',
    );
    expect(trigger).not.toBeNull();
    act(() => {
      trigger!.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    await flushSidebar();
    const archiveItem = [
      ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].find((item) => item.textContent?.includes('Archive'));
    expect(archiveItem).toBeDefined();
    expect(archiveItem!.hasAttribute('data-disabled')).toBe(true);
  });

  it('names background work on the marker when a live-starting row hides the dot', async () => {
    // A live-starting row swaps the status dot for its own spinner, so the
    // marker becomes the only carrier and must take the name back.
    active.sessions = [
      makeSession('live-bg', {
        hasRunningBackgroundTasks: true,
        activeWorkState: 'idle',
      }),
    ];
    active.data = active.sessions;
    setLivePresence(workspace.client, {
      state: 'starting',
      coordinator: { workspaceCwd: '/tmp/project', sessionId: 'live-bg' },
    });
    try {
      renderSidebar(false);
      await flushSidebar();
      expect(
        container.querySelector('[data-web-shell-session-background-running]'),
      ).toBeNull();
      expect(
        container.querySelector('[data-live-starting-session]'),
      ).not.toBeNull();
      const marker = container.querySelector(
        `.${sidebarStyles.sessionLoading}`,
      );
      expect(marker?.getAttribute('aria-label')).toBe(
        'Background tasks running',
      );
    } finally {
      setLivePresence(workspace.client, undefined);
    }
  });

  it('shows completion from a secondary workspace on the collapsed icon', async () => {
    const multiWorkspaceCapabilities = {
      ...organizationCapabilities,
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/tmp/other',
          primary: false,
          trusted: true,
        },
      ],
    };
    connection.capabilities = multiWorkspaceCapabilities;
    workspace.capabilities = multiWorkspaceCapabilities;
    let running = true;
    useSessionCatalogQueries.mockImplementation(() => [
      {
        page: {
          sessions: [
            makeSession('secondary-session', {
              workspaceCwd: '/tmp/other',
              hasActivePrompt: running,
            }),
          ],
        },
        loading: false,
      },
    ]);

    renderSidebar(true);
    await flushSidebar();
    running = false;
    renderSidebar(true);
    await flushSidebar();

    expect(
      container.querySelector(
        '[data-web-shell-collapsed-session-status="completed"]',
      ),
    ).not.toBeNull();
  });

  it('includes secondary workspace attention on the rail Home button while a full page is open', async () => {
    const multiWorkspaceCapabilities = {
      ...organizationCapabilities,
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/tmp/other',
          primary: false,
          trusted: true,
        },
      ],
    };
    connection.capabilities = multiWorkspaceCapabilities;
    workspace.capabilities = multiWorkspaceCapabilities;
    useSessionCatalogQueries.mockImplementation((_client, queries) => {
      const activeQueries = queries.filter(
        (query: { options: { group?: string } }) =>
          query.options.group === 'all',
      );
      if (activeQueries.length === 0) return [];
      return [
        {
          page: {
            sessions: [
              makeSession('secondary-approval', {
                workspaceCwd: '/tmp/other',
                isWaitingForPermission: true,
              }),
            ],
          },
        },
      ];
    });

    renderSidebar(false, { layout: 'rail', activePage: 'plugins' });
    await flushSidebar();

    // The Home column is hidden behind the Plugins page, so the rail Home
    // button carries the attention dot and the secondary queries must load
    // even though the sidebar is not collapsed.
    const activeQueryCalls = useSessionCatalogQueries.mock.calls.filter(
      (call) =>
        call[1].some(
          (query: {
            options: {
              group?: string;
              archiveState?: string;
              pageSize?: number;
            };
          }) =>
            query.options.group === 'all' &&
            query.options.archiveState === 'active' &&
            query.options.pageSize !== 100,
        ),
    );
    expect(activeQueryCalls.length).toBeGreaterThan(0);
    for (const call of activeQueryCalls) {
      expect(call[2]).toMatchObject({ autoLoad: true });
    }
    // Nothing is running, so polling must idle instead of pinning every
    // secondary workspace to the active cadence.
    expect(activeQueryCalls[activeQueryCalls.length - 1]![2]).toMatchObject({
      pollIntervalMs: 30_000,
    });
    expect(
      container.querySelector(
        '[data-web-shell-collapsed-session-status="approval"]',
      ),
    ).not.toBeNull();
  });

  it('shows completion from a secondary workspace on the rail Home button while a full page is open', async () => {
    const multiWorkspaceCapabilities = {
      ...organizationCapabilities,
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/tmp/other',
          primary: false,
          trusted: true,
        },
      ],
    };
    connection.capabilities = multiWorkspaceCapabilities;
    workspace.capabilities = multiWorkspaceCapabilities;
    let running = true;
    useSessionCatalogQueries.mockImplementation(() => [
      {
        page: {
          sessions: [
            makeSession('secondary-session', {
              workspaceCwd: '/tmp/other',
              hasActivePrompt: running,
            }),
          ],
        },
        loading: false,
      },
    ]);

    renderSidebar(false, { layout: 'rail', activePage: 'plugins' });
    await flushSidebar();
    const lastActiveCall = () =>
      useSessionCatalogQueries.mock.calls
        .filter((call) =>
          call[1].some(
            (query: { options: { group?: string; archiveState?: string } }) =>
              query.options.group === 'all' &&
              query.options.archiveState === 'active',
          ),
        )
        .at(-1);
    expect(lastActiveCall()?.[2]).toMatchObject({ pollIntervalMs: 2_000 });
    running = false;
    renderSidebar(false, { layout: 'rail', activePage: 'plugins' });
    await flushSidebar();

    expect(
      container.querySelector(
        '[data-web-shell-collapsed-session-status="completed"]',
      ),
    ).not.toBeNull();
  });

  it('does not badge a completion the user watched while the Home column was visible', async () => {
    const multiWorkspaceCapabilities = {
      ...organizationCapabilities,
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/tmp/other',
          primary: false,
          trusted: true,
        },
      ],
    };
    connection.capabilities = multiWorkspaceCapabilities;
    workspace.capabilities = multiWorkspaceCapabilities;
    let pageState: 'freshRunning' | 'retainedRunning' | 'freshIdle' =
      'freshRunning';
    useSessionCatalogQueries.mockImplementation(() => [
      {
        page: {
          sessions: [
            makeSession('secondary-session', {
              workspaceCwd: '/tmp/other',
              hasActivePrompt: pageState !== 'freshIdle',
            }),
          ],
        },
        loading: false,
        ...(pageState !== 'retainedRunning' ? { updatedAt: Date.now() } : {}),
      },
    ]);

    // A full page records the secondary session as running in the
    // baseline.
    renderSidebar(false, { layout: 'rail', activePage: 'plugins' });
    await flushSidebar();
    expect(
      container.querySelector('[data-web-shell-collapsed-session-status]'),
    ).toBeNull();

    // Back Home the queries stop, and the session finishes while visible.
    renderSidebar(false, { layout: 'rail', activePage: 'home' });
    await flushSidebar();
    pageState = 'retainedRunning';

    // Returning to a full page re-subscribes against the store's retained
    // page: frozen at runnin during the visible window, with no stamp to
    // prove otherwise. Installing it as the baseline would make the next
    // poll diff against pre-visible rows.
    renderSidebar(false, { layout: 'rail', activePage: 'plugins' });
    await flushSidebar();
    expect(
      container.querySelector('[data-web-shell-collapsed-session-status]'),
    ).toBeNull();

    // The armed poll then lands the first truly fresh page (idle): the
    // completion happened on screen, so nothing unread may be painted —
    // not the badge, not the accessible name.
    pageState = 'freshIdle';
    renderSidebar(false, { layout: 'rail', activePage: 'plugins' });
    await flushSidebar();
    expect(
      container.querySelector('[data-web-shell-collapsed-session-status]'),
    ).toBeNull();
    const homeTrigger = container.querySelector<HTMLElement>(
      '[data-web-shell-home-trigger]',
    )!;
    expect(homeTrigger.getAttribute('aria-label')).not.toContain('Finished');
  });

  it('does not certify secondary workspace status while it is not being refreshed', async () => {
    const multiWorkspaceCapabilities = {
      ...organizationCapabilities,
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/tmp/other',
          primary: false,
          trusted: true,
        },
      ],
    };
    connection.capabilities = multiWorkspaceCapabilities;
    workspace.capabilities = multiWorkspaceCapabilities;
    useSessionCatalogQueries.mockImplementation(() => [
      {
        page: {
          sessions: [
            makeSession('secondary-approval', {
              workspaceCwd: '/tmp/other',
              isWaitingForPermission: true,
            }),
          ],
        },
        loading: false,
      },
    ]);
    const homeTrigger = () =>
      container.querySelector<HTMLElement>('[data-web-shell-home-trigger]')!;

    // While a full page hides the Home column, the secondary catalog is
    // refreshed and the dot plus accessible name carry the waiting state.
    renderSidebar(false, { layout: 'rail', activePage: 'plugins' });
    await flushSidebar();
    expect(
      homeTrigger().querySelector(
        '[data-web-shell-collapsed-session-status="approval"]',
      ),
    ).not.toBeNull();
    expect(homeTrigger().getAttribute('aria-label')).toContain(
      'Waiting for approval',
    );

    // With the Home column visible the secondary catalog is unloaded and
    // unpolled: the retained page may resolve elsewhere, so neither the dot
    // nor the accessible name may keep certifying it.
    renderSidebar(false, { layout: 'rail', activePage: 'home' });
    await flushSidebar();
    expect(
      homeTrigger().querySelector('[data-web-shell-collapsed-session-status]'),
    ).toBeNull();
    expect(homeTrigger().getAttribute('aria-label')).not.toContain(
      'Waiting for approval',
    );

    // Hiding the Home column re-arms the queries: the still-waiting
    // session must come back — supplementing it would over-gate.
    renderSidebar(false, { layout: 'rail', activePage: 'plugins' });
    await flushSidebar();
    expect(
      homeTrigger().querySelector(
        '[data-web-shell-collapsed-session-status="approval"]',
      ),
    ).not.toBeNull();
  });

  it('includes secondary workspace attention on the rail Home button while the Live section is open', async () => {
    const multiWorkspaceCapabilities = {
      ...organizationCapabilities,
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/tmp/other',
          primary: false,
          trusted: true,
        },
      ],
    };
    connection.capabilities = multiWorkspaceCapabilities;
    workspace.capabilities = multiWorkspaceCapabilities;
    useSessionCatalogQueries.mockImplementation((_client, queries) => {
      const activeQueries = queries.filter(
        (query: { options: { group?: string } }) =>
          query.options.group === 'all',
      );
      if (activeQueries.length === 0) return [];
      return [
        {
          page: {
            sessions: [
              makeSession('secondary-approval', {
                workspaceCwd: '/tmp/other',
                isWaitingForPermission: true,
              }),
            ],
          },
        },
      ];
    });

    renderSidebar(false, {
      layout: 'rail',
      activePage: 'live',
      showLive: true,
      onOpenLive: () => {},
    });
    await flushSidebar();

    // The Live section lists no project sessions, so the rail Home button
    // carries the attention dot and the secondary queries must load even
    // though the sidebar is neither collapsed nor behind a full page.
    const activeQueryCalls = useSessionCatalogQueries.mock.calls.filter(
      (call) =>
        call[1].some(
          (query: {
            options: {
              group?: string;
              archiveState?: string;
              pageSize?: number;
            };
          }) =>
            query.options.group === 'all' &&
            query.options.archiveState === 'active' &&
            query.options.pageSize !== 100,
        ),
    );
    expect(activeQueryCalls.length).toBeGreaterThan(0);
    for (const call of activeQueryCalls) {
      expect(call[2]).toMatchObject({ autoLoad: true });
    }
    // Nothing is running, so polling must idle instead of pinning the
    // section view to the active cadence.
    expect(activeQueryCalls[activeQueryCalls.length - 1]![2]).toMatchObject({
      pollIntervalMs: 30_000,
    });
    expect(
      container.querySelector(
        '[data-web-shell-collapsed-session-status="approval"]',
      ),
    ).not.toBeNull();
  });

  it('shows the highest-priority session status on the collapsed project icon', async () => {
    active.sessions = [
      makeSession('session-status', {
        displayName: 'Needs attention',
        hasActivePrompt: true,
        isWaitingForPermission: true,
      }),
    ];
    active.data = active.sessions;
    renderSidebar(true);
    await flushSidebar();

    const trigger = container.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-trigger]',
    );
    expect(trigger?.getAttribute('aria-label')).toContain(
      'Waiting for approval',
    );
    expect(
      trigger?.querySelector(
        '[data-web-shell-collapsed-session-status="approval"]',
      ),
    ).not.toBeNull();

    active.sessions = [
      makeSession('session-status', {
        displayName: 'Needs attention',
        isWaitingForUserQuestion: true,
      }),
    ];
    active.data = active.sessions;
    renderSidebar(true);
    await flushSidebar();

    expect(
      trigger
        ?.querySelector('[data-web-shell-collapsed-session-status="question"]')
        ?.classList.contains(sidebarStyles.collapsedSessionStatusQuestion),
    ).toBe(true);

    active.sessions = [makeSession('session-status')];
    active.data = active.sessions;
    renderSidebar(true);
    await flushSidebar();

    expect(
      trigger?.querySelector(
        '[data-web-shell-collapsed-session-status="completed"]',
      ),
    ).not.toBeNull();
  });

  it('shows the expanded attention pill short label with the full accessible name', async () => {
    active.sessions = [
      makeSession('attention-approval', {
        displayName: 'Needs approval',
        isWaitingForPermission: true,
      }),
    ];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();

    let pill = container.querySelector<HTMLElement>(
      `.${sidebarStyles.sessionAttention}`,
    );
    expect(pill?.textContent).toBe('Approval');
    expect(pill?.getAttribute('aria-label')).toBe('Waiting for approval');
    expect(
      pill?.classList.contains(sidebarStyles.sessionAttentionUserInput),
    ).toBe(false);

    active.sessions = [
      makeSession('attention-approval-and-input', {
        displayName: 'Needs approval and input',
        isWaitingForPermission: true,
        isWaitingForUserQuestion: true,
      }),
    ];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();

    pill = container.querySelector<HTMLElement>(
      `.${sidebarStyles.sessionAttention}`,
    );
    expect(pill?.textContent).toBe('Approval');
    expect(pill?.getAttribute('aria-label')).toBe('Waiting for approval');
    expect(
      pill?.classList.contains(sidebarStyles.sessionAttentionUserInput),
    ).toBe(false);

    active.sessions = [
      makeSession('attention-input', {
        displayName: 'Needs input',
        isWaitingForUserQuestion: true,
      }),
    ];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();

    pill = container.querySelector<HTMLElement>(
      `.${sidebarStyles.sessionAttention}`,
    );
    expect(pill?.textContent).toBe('Input');
    expect(pill?.getAttribute('aria-label')).toBe('User input needed');
    expect(
      pill?.classList.contains(sidebarStyles.sessionAttentionUserInput),
    ).toBe(true);
  });

  it('forwards the session artifact count to onLoadSession when the summary carries one', async () => {
    // The click-time hint path: a summary with artifactCount must reach
    // onLoadSession as a third argument; without one the call keeps its
    // two-argument shape (pinned by the collapsed-switcher tests below).
    active.sessions = [
      makeSession('session-a', {
        displayName: 'API review',
        groupId: 'group-1',
        artifactCount: 3,
      }),
    ];
    active.data = active.sessions;
    renderSidebar(false);
    await flushSidebar();

    const row = Array.from(
      container.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
    ).find((el) => el.textContent?.includes('API review'));
    expect(row).toBeDefined();
    await act(async () => click(row!));

    expect(loadSession).toHaveBeenCalledWith('session-a', '/tmp/project', 3);
  });

  it('keeps project sessions available from the collapsed sidebar', async () => {
    connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['session_organization', 'session_archive'],
    };
    workspace.capabilities = connection.capabilities;
    pinned.sessions = [
      makeSession('session-pinned', {
        displayName: 'Pinned task',
        isPinned: true,
      }),
    ];
    pinned.data = pinned.sessions;
    archived.sessions = [
      makeSession('session-archived', {
        displayName: 'Archived task',
      }),
    ];
    archived.data = archived.sessions;
    renderSidebar(true);
    await flushSidebar();

    const trigger = container.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-trigger]',
    );
    expect(trigger).not.toBeNull();

    act(() => {
      trigger?.dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true }),
      );
    });
    await flushSidebar();

    const switcher = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    expect(switcher?.textContent).toContain('API review');
    expect(switcher?.textContent).toContain('Pinned task');
    expect(switcher?.textContent).not.toContain('Archived');
    expect(
      switcher?.querySelector('button[aria-label="Search sessions"]'),
    ).not.toBeNull();

    act(() => click(trigger!));
    await flushSidebar();
    const clickedSwitcher = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    expect(clickedSwitcher).not.toBeNull();

    const session = Array.from(
      clickedSwitcher?.querySelectorAll<HTMLElement>('[role="button"]') ?? [],
    ).find((row) => row.textContent?.includes('API review'));
    expect(session).not.toBeNull();

    act(() => {
      session!.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
      );
      click(session!);
      const outsideInput = document.createElement('input');
      document.body.appendChild(outsideInput);
      outsideInput.focus();
      outsideInput.remove();
    });
    await flushSidebar();

    expect(loadSession).toHaveBeenCalledWith('session-a', '/tmp/project');
    let openSwitcher = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    expect(openSwitcher?.dataset.state).toBe('open');

    act(() => {
      openSwitcher?.dispatchEvent(
        new PointerEvent('pointerout', { bubbles: true }),
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
    openSwitcher = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    expect(
      openSwitcher === null || openSwitcher.dataset.state === 'closed',
    ).toBe(true);
  });

  it('keeps the switcher open without reloading the current session', async () => {
    connection.sessionId = 'session-a';
    const onSelectCurrentSession = vi.fn();
    renderSidebar(true, { onSelectCurrentSession });
    await flushSidebar();

    const trigger = container.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-trigger]',
    );
    expect(trigger).not.toBeNull();
    act(() => {
      trigger?.dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true }),
      );
    });
    await flushSidebar();

    const switcher = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    const session = Array.from(
      switcher?.querySelectorAll<HTMLElement>('[role="button"]') ?? [],
    ).find((row) => row.textContent?.includes('API review'));
    expect(session).not.toBeNull();

    act(() => click(session!));
    await flushSidebar();

    expect(onSelectCurrentSession).toHaveBeenCalledTimes(1);
    expect(loadSession).not.toHaveBeenCalled();
    const openSwitcher = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    expect(openSwitcher?.dataset.state).toBe('open');
  });

  it('keeps the collapsed session switcher open for session actions', async () => {
    renderSidebar(true);
    await flushSidebar();

    const trigger = container.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-trigger]',
    );
    act(() => {
      trigger?.dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true }),
      );
    });
    await flushSidebar();

    const switcher = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    const moreActions = switcher?.querySelector<HTMLButtonElement>(
      'button[aria-label="More actions"]',
    );
    expect(moreActions).not.toBeNull();

    act(() => {
      moreActions!.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    await flushSidebar();

    const menu = document.querySelector<HTMLElement>('[role="menu"]');
    expect(menu).not.toBeNull();
    expect(menu?.style.zIndex).toBe(
      'calc(var(--web-shell-popover-z-index, 1000) + 1)',
    );
    expect(switcher?.dataset.state).toBe('open');
  });

  it('keeps a coarse-pointer Recent menu inside the collapsed switcher', async () => {
    const previousMatchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query === TOUCH_COMPOSER_QUERY,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })) as unknown as typeof window.matchMedia;
    try {
      active.sessions = [
        makeSession('session-a', {
          displayName: 'Recent coarse row',
          isPinned: false,
        }),
      ];
      active.data = active.sessions;
      const capabilities = {
        qwenCodeVersion: '1.2.3',
        features: [
          'session_organization',
          'session_archive',
          'workspace_qualified_rest_core',
          'standalone_sessions_v1',
        ],
      };
      connection.capabilities = capabilities;
      workspace.capabilities = capabilities;
      workspace.client.listWorkspaceSessionsPage.mockResolvedValue({
        sessions: active.sessions,
      });
      renderSidebar(true, { layout: 'single' });
      await flushSidebar();

      const trigger = container.querySelector<HTMLElement>(
        '[data-web-shell-collapsed-session-trigger]',
      );
      act(() => {
        trigger?.dispatchEvent(
          new PointerEvent('pointerover', { bubbles: true }),
        );
      });
      await flushSidebar();

      const switcher = document.querySelector<HTMLElement>(
        '[data-web-shell-collapsed-session-switcher]',
      );
      const recent = switcher?.querySelector('[data-testid="recent-sessions"]');
      const more = recent?.querySelector<HTMLElement>(
        'button[aria-label="More actions"]',
      );
      expect(more).not.toBeNull();
      act(() => {
        more!.click();
      });
      await flushSidebar();
      const sheet = document.querySelector<HTMLElement>(
        '[data-web-shell-session-action-sheet]',
      );
      expect(sheet).not.toBeNull();

      await act(async () => {
        switcher?.dispatchEvent(
          new PointerEvent('pointerout', { bubbles: true }),
        );
        await new Promise((resolve) => setTimeout(resolve, 250));
      });
      expect(switcher?.dataset.state).toBe('open');
      expect(
        document.querySelector('[data-web-shell-session-action-sheet]'),
      ).not.toBeNull();
    } finally {
      window.matchMedia = previousMatchMedia;
    }
  });

  it('keeps the collapsed session switcher open when deleting a session', async () => {
    active.deleteSession.mockClear();
    active.deleteSession.mockResolvedValue(true);
    renderSidebar(true);
    await flushSidebar();

    const trigger = container.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-trigger]',
    );
    act(() => {
      trigger?.dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true }),
      );
    });
    await flushSidebar();

    const switcher = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    const moreActions = switcher?.querySelector<HTMLButtonElement>(
      'button[aria-label="More actions"]',
    );
    act(() => {
      moreActions?.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    await flushSidebar();

    const deleteItem = Array.from(
      document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.textContent?.trim() === 'Delete');
    expect(deleteItem).not.toBeUndefined();
    act(() => click(deleteItem!));
    await flushSidebar();
    expect(switcher?.dataset.state).toBe('open');

    const confirmDelete = Array.from(
      document.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.trim() === 'Delete');
    expect(confirmDelete).not.toBeUndefined();
    act(() => click(confirmDelete!));
    await flushSidebar();

    expect(active.deleteSession).toHaveBeenCalledWith('session-a');
    expect(switcher?.dataset.state).toBe('open');
  });

  it('renders the complete session name', async () => {
    renderSidebar();
    await flushSidebar();

    const sessionName = Array.from(container.querySelectorAll('span')).find(
      (element) => element.textContent === 'API review',
    );
    expect(sessionName?.textContent).toContain('API review');
  });

  it('renders the complete archived session name', async () => {
    connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['session_organization', 'session_archive'],
    };
    archived.sessions = [
      makeSession('session-archived', {
        displayName: 'Archived task',
        isArchived: true,
      }),
    ];
    archived.data = archived.sessions;

    renderSidebar(false, { archivedSessionsTarget });
    await flushSidebar();

    const sessionName = Array.from(container.querySelectorAll('span')).find(
      (element) => element.textContent === 'Archived task',
    );
    expect(sessionName?.textContent).toContain('Archived task');

    // The archived row has no keyboard interaction, so it must not be an
    // inert tab stop.
    const archivedRow = sessionName?.closest<HTMLElement>(
      '[class*="archivedRow"]',
    );
    expect(archivedRow).not.toBeNull();
    expect(archivedRow!.tabIndex).toBe(-1);
  });

  it('renders archived settings while the sidebar is collapsed', async () => {
    connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['session_organization', 'session_archive'],
    };
    archived.sessions = [
      makeSession('collapsed-archive', {
        displayName: 'Collapsed archive',
        isArchived: true,
      }),
    ];
    archived.data = archived.sessions;
    renderSidebar(true, { archivedSessionsTarget });
    await flushSidebar();
    expect(archivedSessionsTarget.textContent).toContain('Collapsed archive');
    expect(container.querySelector('aside')?.textContent).not.toContain(
      'Collapsed archive',
    );
  });

  it('does not refresh workspace archives without the archive capability', async () => {
    connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['session_organization'],
    };
    renderSidebar(false, { archivedSessionsTarget });
    await flushSidebar();
    expect(refreshSessionCatalogQueries).not.toHaveBeenCalled();
  });

  it('loads archived sessions only in settings and refreshes on re-entry', async () => {
    connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['session_organization', 'session_archive'],
    };

    renderSidebar();
    await flushSidebar();
    expect(refreshSessionCatalogQueries).not.toHaveBeenCalled();
    expect(container.querySelector('aside')?.textContent).not.toContain(
      'Archived',
    );

    renderSidebar(false, { archivedSessionsTarget });
    await flushSidebar();
    expect(refreshSessionCatalogQueries).toHaveBeenCalledTimes(1);
    expect(refreshSessionCatalogQueries).toHaveBeenLastCalledWith([
      expect.objectContaining({
        routeKind: 'legacy',
        workspaceCwd: '/tmp/project',
        options: expect.objectContaining({ archiveState: 'archived' }),
      }),
    ]);

    renderSidebar();
    await flushSidebar();
    expect(archivedSessionsTarget.textContent).toBe('');
    renderSidebar(false, { archivedSessionsTarget });
    await flushSidebar();
    expect(refreshSessionCatalogQueries).toHaveBeenCalledTimes(2);
  });

  it('writes collapsed section ids with the qwen-code-web-shell-* key', async () => {
    renderSidebar();
    await flushSidebar();

    const backend = container.querySelector<HTMLElement>(
      'section[aria-label="Backend"]',
    );
    expect(backend?.textContent).toContain('API review');
    act(() => click(groupHeader('Backend')));
    await flushSidebar();

    expect(groupHeader('Backend').getAttribute('aria-expanded')).toBe('false');
    expect(backend?.textContent).not.toContain('API review');
    expect(
      window.localStorage.getItem(COLLAPSED_SESSION_SECTIONS_STORAGE_KEY),
    ).toBe(JSON.stringify(['group:group-1']));
  });

  it('keeps a collapsed named group collapsed across remount', async () => {
    window.localStorage.setItem(
      COLLAPSED_SESSION_SECTIONS_STORAGE_KEY,
      JSON.stringify(['group:group-1']),
    );

    renderSidebar();
    await flushSidebar();

    expect(groupHeader('Backend').getAttribute('aria-expanded')).toBe('false');
    const backend = container.querySelector<HTMLElement>(
      'section[aria-label="Backend"]',
    );
    expect(backend?.textContent).not.toContain('API review');
    expect(container.textContent).toContain('Release notes');
  });

  it('keeps an expanded group expanded across remount after clearing collapse', async () => {
    window.localStorage.setItem(
      COLLAPSED_SESSION_SECTIONS_STORAGE_KEY,
      JSON.stringify(['group:group-1']),
    );

    renderSidebar();
    await flushSidebar();
    act(() => click(groupHeader('Backend')));
    await flushSidebar();
    expect(container.textContent).toContain('API review');
    expect(
      window.localStorage.getItem(COLLAPSED_SESSION_SECTIONS_STORAGE_KEY),
    ).toBe(JSON.stringify([]));

    act(() => root.unmount());
    container.remove();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container.appendChild(document.createElement('div')));
    archivedSessionsTarget = container.appendChild(
      document.createElement('div'),
    );
    renderSidebar();
    await flushSidebar();

    expect(groupHeader('Backend').getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('API review');
  });

  it('tolerates corrupt localStorage data', async () => {
    window.localStorage.setItem(
      COLLAPSED_SESSION_SECTIONS_STORAGE_KEY,
      'not valid json',
    );

    renderSidebar();
    await flushSidebar();

    expect(groupHeader('Backend').getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('API review');
  });

  it('ignores non-array localStorage payloads', async () => {
    window.localStorage.setItem(
      COLLAPSED_SESSION_SECTIONS_STORAGE_KEY,
      JSON.stringify({ group: 'group-1' }),
    );

    renderSidebar();
    await flushSidebar();

    expect(groupHeader('Backend').getAttribute('aria-expanded')).toBe('true');
  });

  it('does not crash when localStorage.setItem throws', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota exceeded');
    });

    renderSidebar();
    await flushSidebar();
    act(() => click(groupHeader('Backend')));
    await flushSidebar();

    expect(groupHeader('Backend').getAttribute('aria-expanded')).toBe('false');
  });

  it('auto-collapses a brand-new section that appears mid-session', async () => {
    renderSidebar();
    await flushSidebar();
    expect(groupHeader('Backend').getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('section[aria-label="Red"]')).toBeNull();

    // Keep the same React root so the first-catalog latch stays flipped.
    // Color sections are derived from the session list, so tagging a session
    // mid-session invents a new `color:red` section id.
    active.sessions = [
      makeSession('session-a', {
        displayName: 'API review',
        groupId: 'group-1',
      }),
      makeSession('session-b', {
        displayName: 'Release notes',
        groupId: null,
        color: 'red',
      }),
    ];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();

    const redHeader = groupHeader('Red');
    expect(redHeader.getAttribute('aria-expanded')).toBe('false');
    expect(
      container.querySelector('section[aria-label="Red"]')?.textContent,
    ).not.toContain('Release notes');
    expect(groupHeader('Backend').getAttribute('aria-expanded')).toBe('true');
  });

  it('restores multiple section kinds and keeps sibling ids when one is removed', async () => {
    active.sessions = [
      makeSession('session-a', {
        displayName: 'API review',
        groupId: 'group-1',
      }),
      makeSession('session-b', {
        displayName: 'Release notes',
        groupId: null,
      }),
      makeSession('session-c', {
        displayName: 'Hotfix',
        groupId: null,
        color: 'red',
      }),
    ];
    active.data = active.sessions;
    window.localStorage.setItem(
      COLLAPSED_SESSION_SECTIONS_STORAGE_KEY,
      JSON.stringify(['color:red', 'group:group-1', 'recent']),
    );

    renderSidebar();
    await flushSidebar();

    expect(groupHeader('Backend').getAttribute('aria-expanded')).toBe('false');
    expect(groupHeader('Ungrouped').getAttribute('aria-expanded')).toBe(
      'false',
    );
    expect(groupHeader('Red').getAttribute('aria-expanded')).toBe('false');

    act(() => click(groupHeader('Backend')));
    await flushSidebar();

    expect(groupHeader('Backend').getAttribute('aria-expanded')).toBe('true');
    expect(groupHeader('Ungrouped').getAttribute('aria-expanded')).toBe(
      'false',
    );
    expect(groupHeader('Red').getAttribute('aria-expanded')).toBe('false');
    expect(
      JSON.parse(
        window.localStorage.getItem(COLLAPSED_SESSION_SECTIONS_STORAGE_KEY) ??
          '[]',
      ),
    ).toEqual(['color:red', 'recent']);
  });

  it('does not clobber workspace-scoped collapse ids when primary toggles', async () => {
    window.localStorage.setItem(
      COLLAPSED_SESSION_SECTIONS_STORAGE_KEY,
      JSON.stringify([
        'group:group-1',
        'ws:other|group:g2',
        'ws:other|ungrouped',
      ]),
    );

    renderSidebar();
    await flushSidebar();
    act(() => click(groupHeader('Backend')));
    await flushSidebar();

    expect(
      JSON.parse(
        window.localStorage.getItem(COLLAPSED_SESSION_SECTIONS_STORAGE_KEY) ??
          '[]',
      ),
    ).toEqual(['ws:other|group:g2', 'ws:other|ungrouped']);
  });

  it('does not let a stale hover-close timer close a reopened switcher', async () => {
    renderSidebar(true);
    await flushSidebar();

    const trigger = container.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-trigger]',
    );
    expect(trigger).not.toBeNull();
    act(() => {
      trigger!.dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true }),
      );
    });
    await flushSidebar();
    expect(
      document.querySelector('[data-web-shell-collapsed-session-switcher]'),
    ).not.toBeNull();

    // Pointer leave arms the 150ms close timer; a reopen (tap on touch,
    // Enter on the keyboard) inside that window must cancel it.
    act(() => {
      trigger!.dispatchEvent(new PointerEvent('pointerout', { bubbles: true }));
    });
    act(() => {
      trigger!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushSidebar();

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
    });

    const switcher = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    expect(switcher).not.toBeNull();
    expect(switcher?.dataset.state).toBe('open');
  });

  it('lets the switcher close after a tracked menu unmounts', async () => {
    renderSidebar(true);
    await flushSidebar();

    const trigger = container.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-trigger]',
    );
    act(() => {
      trigger!.dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true }),
      );
    });
    await flushSidebar();

    const switcher = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    const moreActions = switcher?.querySelector<HTMLButtonElement>(
      'button[aria-label="More actions"]',
    );
    expect(moreActions).not.toBeNull();
    act(() => {
      moreActions!.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    await flushSidebar();
    expect(document.querySelector('[role="menu"]')).not.toBeNull();

    // A poll removes the row, unmounting the row's open menu without Radix
    // ever emitting a close event.
    active.sessions = active.sessions.filter(
      (session) => session.sessionId !== 'session-a',
    );
    active.data = active.sessions;
    renderSidebar(true);
    await flushSidebar();

    const reopened = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    expect(reopened).not.toBeNull();
    act(() => {
      reopened!.dispatchEvent(
        new PointerEvent('pointerout', { bubbles: true }),
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
    });

    const after = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    expect(after === null || after.dataset.state === 'closed').toBe(true);
  });

  it('keeps the switcher open while the group catalog is pending', async () => {
    const { switcher, moreActions, groupItem } =
      await openCollapsedGroupActions();
    let resolveGroups!: (catalog: {
      groups: never[];
      colorOptions: string[];
    }) => void;
    workspaceActions.listSessionGroups.mockImplementationOnce(
      () =>
        new Promise<{ groups: never[]; colorOptions: string[] }>((resolve) => {
          resolveGroups = resolve;
        }),
    );
    await act(async () => {
      click(groupItem!, true);
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    expect(groupItem!.isConnected).toBe(false);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(document.activeElement).toBe(moreActions);

    expect(
      document.querySelector('[data-web-shell-session-group-menu]'),
    ).toBeNull();
    moreActions!.blur();
    expect(switcher?.contains(document.activeElement)).toBe(false);
    act(() => {
      switcher!.dispatchEvent(
        new PointerEvent('pointerout', { bubbles: true }),
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
    expect(switcher?.dataset.state).toBe('open');

    await act(async () => {
      resolveGroups({ groups: [], colorOptions: ['red'] });
      await Promise.resolve();
    });
    expect(
      document.querySelector('[data-web-shell-session-group-menu]'),
    ).not.toBeNull();
    expect(switcher?.dataset.state).toBe('open');
  });

  it.each(['escape', 'outside'] as const)(
    'allows explicit %s dismissal while the group catalog is pending',
    async (kind) => {
      const onError = vi.fn();
      const { moreActions, groupItem } = await openCollapsedGroupActions({
        onError,
      });
      let rejectGroups!: (reason: Error) => void;
      workspaceActions.listSessionGroups.mockImplementationOnce(
        () =>
          new Promise<{ groups: never[]; colorOptions: string[] }>(
            (_resolve, reject) => {
              rejectGroups = reject;
            },
          ),
      );
      await act(async () => {
        click(groupItem!, true);
        await Promise.resolve();
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 200));
      });

      act(() => {
        if (kind === 'escape') {
          moreActions.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
          );
        } else {
          click(document.body, true);
        }
      });
      await flushSidebar();
      const closed = document.querySelector<HTMLElement>(
        '[data-web-shell-collapsed-session-switcher]',
      );
      expect(closed === null || closed.dataset.state === 'closed').toBe(true);

      await act(async () => {
        rejectGroups(new Error('catalog arrived after explicit dismissal'));
        await Promise.resolve();
      });
      expect(onError).not.toHaveBeenCalled();
      expect(
        document.querySelector('[data-web-shell-session-group-menu]'),
      ).toBeNull();
    },
  );

  it('releases the pending close guard after a catalog rejection', async () => {
    const { switcher, moreActions, groupItem } =
      await openCollapsedGroupActions();
    let rejectGroups!: (reason: Error) => void;
    workspaceActions.listSessionGroups.mockImplementationOnce(
      () =>
        new Promise<{ groups: never[]; colorOptions: string[] }>(
          (_resolve, reject) => {
            rejectGroups = reject;
          },
        ),
    );
    await act(async () => {
      click(groupItem!, true);
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    moreActions.blur();
    await act(async () => {
      rejectGroups(new Error('catalog failed'));
      await Promise.resolve();
    });

    act(() => {
      switcher.dispatchEvent(new PointerEvent('pointerout', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
    const closed = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    expect(closed === null || closed.dataset.state === 'closed').toBe(true);
  });

  it('keeps the switcher open while the group picker is open', async () => {
    const { switcher, groupItem } = await openCollapsedGroupActions();
    act(() => {
      click(groupItem!, true);
    });
    await flushSidebar();

    // The bespoke group picker (plain role="menu", no Radix data-slot) must
    // keep the switcher underneath it open.
    expect(switcher?.dataset.state).toBe('open');
    act(() => {
      switcher!.dispatchEvent(
        new PointerEvent('pointerout', { bubbles: true }),
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
    expect(
      document
        .querySelector('[data-web-shell-collapsed-session-switcher]')
        ?.getAttribute('data-state'),
    ).toBe('open');
  });

  it('keeps the switcher open while search owns keyboard focus', async () => {
    renderSidebar(true);
    await flushSidebar();

    const trigger = container.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-trigger]',
    );
    act(() => {
      trigger!.dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true }),
      );
    });
    await flushSidebar();

    const switcher = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    const search = switcher?.querySelector<HTMLButtonElement>(
      'button[aria-label="Search sessions"]',
    );
    expect(search).not.toBeNull();
    act(() => {
      search!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushSidebar();

    const input = document.querySelector<HTMLInputElement>(
      '[role="dialog"] input',
    );
    expect(input).not.toBeNull();
    act(() => {
      input!.focus();
    });
    expect(document.activeElement).toBe(input);

    act(() => {
      switcher!.dispatchEvent(
        new PointerEvent('pointerout', { bubbles: true }),
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
    });

    const after = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    expect(after).not.toBeNull();
    expect(after?.dataset.state).toBe('open');
    act(() => {
      input!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    await flushSidebar();
    expect(document.querySelector('[data-slot="dialog-content"]')).toBeNull();
    expect(after?.dataset.state).toBe('open');
  });

  it('closes search when selecting a session from the collapsed switcher', async () => {
    renderSidebar(true);
    await flushSidebar();

    const trigger = container.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-trigger]',
    );
    expect(trigger).not.toBeNull();
    act(() => {
      trigger!.dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true }),
      );
    });
    await flushSidebar();

    const switcher = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    expect(switcher).not.toBeNull();
    const searchButton = switcher!.querySelector<HTMLButtonElement>(
      'button[aria-label="Search sessions"]',
    );
    expect(searchButton).not.toBeNull();
    act(() => {
      searchButton!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushSidebar();
    expect(document.querySelector('[role="dialog"] input')).not.toBeNull();

    const row = Array.from(
      document.querySelectorAll<HTMLElement>('[role="dialog"] [role="option"]'),
    ).find((element) => element.textContent?.includes('API review'));
    expect(row).not.toBeUndefined();
    act(() => {
      row!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushSidebar();
    expect(loadSession).toHaveBeenCalledWith('session-a', '/tmp/project');
    expect(document.querySelector('[data-slot="dialog-content"]')).toBeNull();
  });

  it('forwards the artifact count when search selects a counted session', async () => {
    active.sessions = [
      makeSession('session-a', {
        displayName: 'API review',
        groupId: 'group-1',
        artifactCount: 3,
      }),
    ];
    active.data = active.sessions;
    renderSidebar(true);
    await flushSidebar();

    const trigger = container.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-trigger]',
    );
    act(() => {
      trigger!.dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true }),
      );
    });
    await flushSidebar();

    const switcher = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    const searchButton = switcher!.querySelector<HTMLButtonElement>(
      'button[aria-label="Search sessions"]',
    );
    act(() => {
      searchButton!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushSidebar();

    const row = Array.from(
      document.querySelectorAll<HTMLElement>('[role="dialog"] [role="option"]'),
    ).find((element) => element.textContent?.includes('API review'));
    expect(row).not.toBeUndefined();
    act(() => {
      row!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushSidebar();
    expect(loadSession).toHaveBeenCalledWith('session-a', '/tmp/project', 3);
  });

  it('resets collapsed search state when the sidebar expands', async () => {
    renderSidebar(true);
    await flushSidebar();
    const trigger = container.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-trigger]',
    );
    act(() => {
      trigger!.dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true }),
      );
    });
    await flushSidebar();
    const switcher = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    const search = switcher!.querySelector<HTMLButtonElement>(
      'button[aria-label="Search sessions"]',
    );
    act(() =>
      search!.dispatchEvent(new MouseEvent('click', { bubbles: true })),
    );
    await flushSidebar();
    const input = document.querySelector<HTMLInputElement>(
      '[role="dialog"] input',
    );
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(input, 'no-match');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });

    expect(switcher!.textContent).toContain('API review');
    expect(switcher!.textContent).toContain('Release notes');
    renderSidebar(false);
    await flushSidebar();

    expect(container.querySelector('[class*="projectSearch"]')).toBeNull();
    expect(document.querySelector('[data-slot="dialog-content"]')).toBeNull();
    expect(container.textContent).toContain('API review');
    expect(container.textContent).not.toContain('No matching sessions.');
  });

  it('keeps keyboard semantics when a pointer grazes the open switcher', async () => {
    renderSidebar(true);
    await flushSidebar();

    const trigger = container.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-trigger]',
    );
    expect(trigger).not.toBeNull();

    // Keyboard open: Enter activates the focused trigger; the keydown marks
    // the open as keyboard-initiated before the click opens the popover.
    act(() => {
      trigger!.focus();
    });
    act(() => {
      trigger!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    act(() => {
      trigger!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushSidebar();

    const switcher = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    expect(switcher?.dataset.state).toBe('open');

    // A mouse graze over the content must not convert the keyboard-opened
    // switcher to pointer semantics.
    act(() => {
      switcher!.dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true }),
      );
    });

    const searchButton = switcher!.querySelector<HTMLButtonElement>(
      'button[aria-label="Search sessions"]',
    );
    expect(searchButton).not.toBeNull();
    act(() => {
      searchButton!.focus();
    });
    expect(document.activeElement).toBe(searchButton);

    act(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    await flushSidebar();
    // Radix dispatches the close-time focus restoration from a 0ms timer.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    const after = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    expect(after === null || after.dataset.state === 'closed').toBe(true);
    // Focus must return to the trigger, not drop to the body.
    expect(document.activeElement).toBe(trigger);
  });

  it('restores focus to the trigger when a pointer-opened switcher closes with focus inside', async () => {
    renderSidebar(true);
    await flushSidebar();

    const trigger = container.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-trigger]',
    );
    expect(trigger).not.toBeNull();
    act(() => {
      trigger!.dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true }),
      );
    });
    await flushSidebar();

    const switcher = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    expect(switcher?.dataset.state).toBe('open');
    const searchButton = switcher!.querySelector<HTMLButtonElement>(
      'button[aria-label="Search sessions"]',
    );
    expect(searchButton).not.toBeNull();
    act(() => {
      searchButton!.focus();
    });
    expect(document.activeElement).toBe(searchButton);

    act(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    await flushSidebar();
    // Radix dispatches the close-time focus restoration from a 0ms timer.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    const closed = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    expect(closed === null || closed.dataset.state === 'closed').toBe(true);
    expect(document.activeElement).toBe(trigger);
  });

  it('cancels an in-flight rename when the collapsed switcher is dismissed', async () => {
    connection.sessionId = 'session-a';
    renderSidebar(true);
    await flushSidebar();

    const trigger = container.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-trigger]',
    );
    expect(trigger).not.toBeNull();
    act(() => {
      trigger!.dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true }),
      );
    });
    await flushSidebar();

    const switcher = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    expect(switcher).not.toBeNull();
    const moreActions = Array.from(
      switcher!.querySelectorAll<HTMLButtonElement>(
        'button[aria-label="More actions"]',
      ),
    ).find((button) =>
      button
        .closest<HTMLElement>('[role="button"]')
        ?.textContent?.includes('API review'),
    );
    expect(moreActions).not.toBeNull();
    act(() => {
      moreActions!.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    await flushSidebar();

    const renameItem = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.textContent?.includes('Rename'));
    expect(renameItem).toBeDefined();
    act(() => {
      click(renameItem!, true);
    });
    await flushSidebar();

    const input = switcher!.querySelector<HTMLInputElement>('input');
    expect(input).not.toBeNull();
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(input, 'xy');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // An outside pointer press dismisses the popover; the focused input
    // unmounts without a blur event, so the dismissal itself must cancel
    // the rename.
    // Radix re-registers its document pointerdown listener through a 0ms
    // timer whenever the dismissable-layer stack changes (the session menu
    // above just unmounted); let it settle before the outside interaction.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    act(() => {
      click(document.body, true);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flushSidebar();
    expect(
      document.querySelector('[data-web-shell-collapsed-session-switcher]'),
    ).toBeNull();

    act(() => {
      trigger!.dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true }),
      );
    });
    await flushSidebar();
    const reopened = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    expect(reopened).not.toBeNull();
    expect(reopened!.querySelector('input')).toBeNull();
  });

  it('does not render the actions overlay when a row has no available actions', async () => {
    renderSidebar(false, { sessionActions: { items: ['details'] } });
    await flushSidebar();

    const row = Array.from(
      container.querySelectorAll<HTMLElement>('[role="button"]'),
    ).find((element) => element.textContent?.includes('API review'));
    expect(row).not.toBeUndefined();
    expect(row!.querySelector(`.${sidebarStyles.sessionActions}`)).toBeNull();
  });

  it('opens the rename editor on double-click', async () => {
    connection.sessionId = 'session-a';
    renderSidebar(false);
    await flushSidebar();

    const row = Array.from(
      container.querySelectorAll<HTMLElement>('[role="button"]'),
    ).find((element) => element.textContent?.includes('API review'));
    expect(row).not.toBeUndefined();
    act(() => {
      row!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    await flushSidebar();

    expect(
      container.querySelector<HTMLInputElement>(
        'input[aria-label="Rename: API review"]',
      ),
    ).not.toBeNull();
  });

  it('keeps the rename editor mounted under the StrictMode effect replay', async () => {
    connection.sessionId = 'session-a';
    renderSidebar(false, { strict: true });
    await flushSidebar();

    const row = Array.from(
      container.querySelectorAll<HTMLElement>('[role="button"]'),
    ).find((element) => element.textContent?.includes('API review'));
    expect(row).not.toBeUndefined();
    act(() => {
      row!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    expect(
      container.querySelector<HTMLInputElement>(
        'input[aria-label="Rename: API review"]',
      ),
    ).not.toBeNull();
  });
  it('previews the complete Home column without expanding or navigating', async () => {
    const onCollapsedChange = vi.fn();
    const onOpenHome = vi.fn();
    renderSidebar(false, { layout: 'rail' });
    await flushSidebar();
    const column = container.querySelector<HTMLElement>(
      '[data-web-shell-home-column]',
    )!;
    const section = groupHeader('Backend');
    act(() => click(section));
    expect(section.getAttribute('aria-expanded')).toBe('false');
    renderSidebar(true, { layout: 'rail', onCollapsedChange, onOpenHome });
    await flushSidebar();
    expect(column.hidden).toBe(true);
    expect(groupHeader('Backend')).toBe(section);
    const home = container.querySelector<HTMLElement>(
      '[data-web-shell-home-trigger]',
    )!;
    const hover = new PointerEvent('pointerover', { bubbles: true });
    Object.defineProperty(hover, 'pointerType', { value: 'mouse' });
    act(() => home.dispatchEvent(hover));
    await flushSidebar();
    const preview = document.querySelector('[data-web-shell-home-popover]');
    expect(preview).not.toBeNull();
    expect(preview!.textContent).toContain('Qwen Code');
    expect(preview!.textContent).toContain('New session');
    expect(preview!.textContent).toContain('Release notes');
    expect(
      document.querySelectorAll('[data-web-shell-home-column]'),
    ).toHaveLength(1);
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    expect(onOpenHome).not.toHaveBeenCalled();
    expect(onCollapsedChange).not.toHaveBeenCalled();
    act(() => click(home));
    expect(onCollapsedChange).toHaveBeenCalledWith(false);
    expect(onOpenHome).toHaveBeenCalledOnce();
    renderSidebar(false, { layout: 'rail' });
    await flushSidebar();
    expect(
      container.querySelector<HTMLElement>('[data-web-shell-home-column]')!
        .hidden,
    ).toBe(false);
    expect(document.querySelector('[data-web-shell-home-popover]')).toBeNull();
    expect(groupHeader('Backend').getAttribute('aria-expanded')).toBe('false');
  });

  it.each(['channels', 'live'])(
    'previews Home while %s stays selected',
    async (activePage) => {
      const onOpenHome = vi.fn();
      const capabilities = {
        ...organizationCapabilities,
        features: [
          ...organizationCapabilities.features,
          'session_source_metadata',
        ],
      };
      connection.capabilities = capabilities;
      workspace.capabilities = capabilities;
      renderSidebar(true, {
        layout: 'rail',
        activePage,
        showLive: true,
        onOpenLive: vi.fn(),
        onOpenHome,
      });
      await flushSidebar();
      expect(
        container
          .querySelector('[data-web-shell-sidebar-section]')
          ?.getAttribute('data-web-shell-sidebar-section'),
      ).toBe(activePage);
      const home = container.querySelector('[data-web-shell-home-trigger]')!;
      const hover = new PointerEvent('pointerover', { bubbles: true });
      Object.defineProperty(hover, 'pointerType', { value: 'mouse' });
      act(() => home.dispatchEvent(hover));
      await flushSidebar();
      expect(
        document.querySelector(
          '[data-web-shell-home-popover] [data-web-shell-sidebar-section="home"]',
        ),
      ).not.toBeNull();
      expect(
        document.querySelector('[data-web-shell-home-popover]')!.textContent,
      ).toContain('New session');
      expect(
        container
          .querySelector('button[aria-current="page"]')
          ?.getAttribute('aria-label'),
      ).toBe(activePage === 'live' ? 'Live' : 'Channels');
      expect(onOpenHome).not.toHaveBeenCalled();
      renderSidebar(false, { layout: 'single' });
      await flushSidebar();
      expect(
        document.querySelector('[data-web-shell-home-popover]'),
      ).toBeNull();
    },
  );

  it('keeps functional navigation selected while Home is hidden', async () => {
    const onCollapsedChange = vi.fn();
    renderSidebar(true, {
      layout: 'rail',
      activePage: 'settings',
      onCollapsedChange,
    });
    await flushSidebar();
    expect(
      container.querySelector<HTMLElement>('[data-web-shell-home-column]')!
        .hidden,
    ).toBe(true);
    act(() =>
      click(
        container.querySelector<HTMLButtonElement>(
          'button[aria-label="More"]',
        )!,
      ),
    );
    await flushSidebar();
    expect(
      document
        .querySelector('button[aria-label="Settings"]')
        ?.getAttribute('aria-current'),
    ).toBe('page');
    click(
      container.querySelector<HTMLButtonElement>(
        'button[aria-label="Expand"]',
      )!,
    );
    expect(onCollapsedChange).toHaveBeenCalledWith(false);
  });
});

describe('WebShellSidebar rail navigation', () => {
  it('keeps the persisted collapse when opening a functional page from the rail', async () => {
    const onCollapsedChange = vi.fn();
    renderSidebar(true, { layout: 'rail', onCollapsedChange });
    await flushSidebar();

    act(() =>
      click(
        container.querySelector<HTMLButtonElement>(
          'button[aria-label="More"]',
        )!,
      ),
    );
    await flushSidebar();
    const settings = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Settings"]',
    );
    expect(settings).not.toBeNull();
    act(() => click(settings!));
    await flushSidebar();

    // A functional page keeps the column hidden regardless, so the user's
    // persisted collapse preference must survive the navigation.
    expect(onCollapsedChange).not.toHaveBeenCalled();
  });

  it('closes session search when switching to Live without reopening it on Home', async () => {
    renderSidebar(false, {
      layout: 'rail',
      activePage: 'home',
      showLive: true,
      onOpenLive: () => {},
    });
    await flushSidebar();

    const searchToggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Search sessions"]',
    );
    expect(searchToggle).not.toBeNull();
    act(() => click(searchToggle!));
    await flushSidebar();
    const input = document.querySelector<HTMLInputElement>(
      'input[aria-label="Search sessions"]',
    );
    expect(input).not.toBeNull();

    renderSidebar(false, {
      layout: 'rail',
      activePage: 'live',
      showLive: true,
      onOpenLive: () => {},
    });
    await flushSidebar();
    expect(
      document.querySelector('input[aria-label="Search sessions"]'),
    ).toBeNull();

    renderSidebar(false, {
      layout: 'rail',
      activePage: 'home',
      showLive: true,
      onOpenLive: () => {},
    });
    await flushSidebar();
    expect(
      document.querySelector('input[aria-label="Search sessions"]'),
    ).toBeNull();
    expect(document.activeElement).not.toBe(input);
  });

  it('restores the column from the Channels rail entry', async () => {
    connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['session_organization', 'session_source_metadata'],
    };
    const onCollapsedChange = vi.fn();
    renderSidebar(true, { layout: 'rail', onCollapsedChange });
    await flushSidebar();

    act(() =>
      click(
        container.querySelector<HTMLButtonElement>(
          'button[aria-label="Channels"]',
        )!,
      ),
    );
    expect(onCollapsedChange).toHaveBeenCalledWith(false);
  });

  it('keeps the persisted collapse when Channels has no column to restore', async () => {
    // Without the session_source_metadata capability the Channels rail entry
    // opens a full page, not a column, so its click must leave the persisted
    // collapse preference untouched.
    const onCollapsedChange = vi.fn();
    renderSidebar(true, { layout: 'rail', onCollapsedChange });
    await flushSidebar();

    act(() =>
      click(
        container.querySelector<HTMLButtonElement>(
          'button[aria-label="Channels"]',
        )!,
      ),
    );
    expect(onCollapsedChange).not.toHaveBeenCalled();
  });

  it('does not persist the expansion when the rail entry is tapped in the mobile drawer', async () => {
    // The drawer forces the effective collapsed state false, so a tap that
    // only navigates must not write the desktop collapse preference.
    connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['session_organization', 'session_source_metadata'],
    };
    const onCollapsedChange = vi.fn();
    renderSidebar(false, {
      layout: 'rail',
      mobileOpen: true,
      onCollapsedChange,
    });
    await flushSidebar();

    act(() =>
      click(
        container.querySelector<HTMLButtonElement>(
          'button[aria-label="Channels"]',
        )!,
      ),
    );
    expect(onCollapsedChange).not.toHaveBeenCalled();
  });

  it('closes the rail More popover when the rail unmounts under it', async () => {
    renderSidebar(false, { layout: 'rail' });
    await flushSidebar();
    act(() =>
      click(
        container.querySelector<HTMLButtonElement>(
          'button[aria-label="More"]',
        )!,
      ),
    );
    await flushSidebar();
    expect(
      document.querySelector('[data-web-shell-sidebar-more]'),
    ).not.toBeNull();

    // The rail subtree owns the popover; a layout change unmounts its
    // owner, so the round trip must not leave a phantom menu behind.
    renderSidebar(false, { layout: 'single' });
    await flushSidebar();
    renderSidebar(false, { layout: 'rail' });
    await flushSidebar();
    expect(document.querySelector('[data-web-shell-sidebar-more]')).toBeNull();
  });

  it('restores the persisted width from state when a drag collapses the sidebar', async () => {
    window.localStorage.setItem('qwen-code-web-shell-sidebar-width', '420');
    const onCollapsedChange = vi.fn();
    renderSidebar(false, { layout: 'rail', onCollapsedChange });
    await flushSidebar();
    const sidebar = container.querySelector<HTMLElement>('aside')!;
    // A mid-animation or container-capped measurement: the rect is narrower
    // than the stored preference.
    vi.spyOn(sidebar, 'getBoundingClientRect').mockReturnValue({
      width: 350,
    } as DOMRect);
    const handle = container.querySelector<HTMLElement>('[role="separator"]')!;
    act(() => {
      handle.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          clientX: 300,
          pointerId: 1,
        }),
      );
      window.dispatchEvent(
        new PointerEvent('pointermove', { clientX: 50, pointerId: 1 }),
      );
    });

    expect(onCollapsedChange).toHaveBeenCalledWith(true);
    expect(
      window.localStorage.getItem('qwen-code-web-shell-sidebar-width'),
    ).toBe('420');
  });

  it('never persists a drag width beyond half the container', async () => {
    renderSidebar(false, { layout: 'rail', containerWidth: 800 });
    await flushSidebar();
    const handle = container.querySelector<HTMLElement>('[role="separator"]')!;
    act(() => {
      handle.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          clientX: 300,
          pointerId: 1,
        }),
      );
      window.dispatchEvent(
        new PointerEvent('pointerup', { clientX: 700, pointerId: 1 }),
      );
    });

    // At containerWidth=800 (docked tablet band 761-1024px), the rendered
    // sidebar is capped at max(310, floor(800 * 0.38)) = 310px, which is
    // below the default 356px preference — so a drag that cannot move the
    // visible edge preserves the stored/default 356px preference instead of
    // shrinking it or persisting an unseen width.
    expect(
      window.localStorage.getItem('qwen-code-web-shell-sidebar-width'),
    ).toBe('356');
  });

  it('never persists a drag width beyond half the container outside the docked tablet band', async () => {
    window.localStorage.setItem('qwen-code-web-shell-sidebar-width', '300');
    renderSidebar(false, { layout: 'rail', containerWidth: 700 });
    await flushSidebar();
    const sidebar = container.querySelector<HTMLElement>('aside')!;
    vi.spyOn(sidebar, 'getBoundingClientRect').mockReturnValue({
      width: 300,
    } as DOMRect);
    const handle = container.querySelector<HTMLElement>('[role="separator"]')!;
    act(() => {
      handle.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          clientX: 300,
          pointerId: 1,
        }),
      );
      window.dispatchEvent(
        new PointerEvent('pointerup', { clientX: 700, pointerId: 1 }),
      );
    });

    // Outside the docked tablet band (containerWidth=700 <= 760), the CSS cap
    // is container/2 = 350px, so dragging past it must not record a width
    // beyond 350px.
    expect(
      window.localStorage.getItem('qwen-code-web-shell-sidebar-width'),
    ).toBe('350');
  });

  it('keeps the wider stored width when a capped drag cannot move the edge', async () => {
    window.localStorage.setItem('qwen-code-web-shell-sidebar-width', '420');
    renderSidebar(false, { layout: 'rail', containerWidth: 600 });
    await flushSidebar();
    const sidebar = container.querySelector<HTMLElement>('aside')!;
    // The CSS caps the rendered width at half the container, so the measured
    // rect is narrower than the stored preference.
    vi.spyOn(sidebar, 'getBoundingClientRect').mockReturnValue({
      width: 300,
    } as DOMRect);
    const handle = container.querySelector<HTMLElement>('[role="separator"]')!;
    act(() => {
      handle.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          clientX: 300,
          pointerId: 1,
        }),
      );
      window.dispatchEvent(
        new PointerEvent('pointerup', { clientX: 302, pointerId: 1 }),
      );
    });

    // The 2px displacement lands past the container cap, so the edge never
    // moved: persisting the capped width here would let a temporarily narrow
    // host shrink the user's wider preference.
    expect(
      window.localStorage.getItem('qwen-code-web-shell-sidebar-width'),
    ).toBe('420');
    expect(sidebar.style.getPropertyValue('--web-shell-sidebar-width')).toBe(
      '420px',
    );
  });

  it('maps a capped leftward jitter onto the stored width', async () => {
    window.localStorage.setItem('qwen-code-web-shell-sidebar-width', '420');
    renderSidebar(false, { layout: 'rail', containerWidth: 600 });
    await flushSidebar();
    const sidebar = container.querySelector<HTMLElement>('aside')!;
    vi.spyOn(sidebar, 'getBoundingClientRect').mockReturnValue({
      width: 300,
    } as DOMRect);
    const handle = container.querySelector<HTMLElement>('[role="separator"]')!;
    act(() => {
      handle.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          clientX: 300,
          pointerId: 1,
        }),
      );
      window.dispatchEvent(
        new PointerEvent('pointerup', { clientX: 298, pointerId: 1 }),
      );
    });

    // The cap binds at drag start, so the rendered edge cannot follow the
    // pointer and a rect-based delta is container-scoped: a 2px leftward
    // jitter must store 420 - 2, not the capped 298.
    expect(
      window.localStorage.getItem('qwen-code-web-shell-sidebar-width'),
    ).toBe('418');
  });

  it('keeps the rail tooltip hidden on non-focus-visible programmatic focus and clears it on Escape', async () => {
    renderSidebar(false, { layout: 'rail' });
    await flushSidebar();
    const home = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-home-trigger]',
    )!;
    const matchesSpy = vi.spyOn(home, 'matches').mockReturnValue(false);
    try {
      act(() => {
        home.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      });
      await flushSidebar();
      expect(matchesSpy).toHaveBeenCalledWith(':focus-visible');
      expect(document.querySelector('[role="tooltip"]')).toBeNull();

      matchesSpy.mockClear();
      matchesSpy.mockReturnValue(true);
      act(() => {
        home.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      });
      await flushSidebar();
      expect(matchesSpy).toHaveBeenCalledWith(':focus-visible');
      expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
        'Home',
      );

      act(() => {
        home.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
      });
      await flushSidebar();
      expect(document.querySelector('[role="tooltip"]')).toBeNull();
    } finally {
      matchesSpy.mockRestore();
    }
  });

  it('suppresses synthetic rail hover tooltips right after mobileOpen transitions false to true until the pointer moves', async () => {
    renderSidebar(false, { layout: 'rail', mobileOpen: false });
    await flushSidebar();
    renderSidebar(false, { layout: 'rail', mobileOpen: true });
    await flushSidebar();
    const home = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-home-trigger]',
    )!;
    const hover = new PointerEvent('pointerover', { bubbles: true });
    Object.defineProperty(hover, 'pointerType', { value: 'mouse' });
    act(() => {
      home.dispatchEvent(hover);
    });
    await flushSidebar();
    expect(document.querySelector('[role="tooltip"]')).toBeNull();

    const move = new PointerEvent('pointermove', { bubbles: true });
    Object.defineProperty(move, 'pointerType', { value: 'mouse' });
    act(() => {
      home.dispatchEvent(move);
    });
    await flushSidebar();
    expect(document.querySelector('[role="tooltip"]')?.textContent).toContain(
      'Home',
    );
  });

  it('toggles data-web-shell-sidebar-selection-mode and leaves external Escape consumers intact when docked', async () => {
    renderSidebar(false, { layout: 'rail' });
    await flushSidebar();
    const sidebar = container.querySelector<HTMLElement>('aside')!;
    expect(sidebar.hasAttribute('data-web-shell-sidebar-selection-mode')).toBe(
      false,
    );

    const selectButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Select sessions"]',
    )!;
    act(() => {
      click(selectButton);
    });
    await flushSidebar();
    expect(sidebar.hasAttribute('data-web-shell-sidebar-selection-mode')).toBe(
      true,
    );

    // An Escape dispatched from an input outside the sidebar (e.g. composer or
    // terminal) must reach document/window listeners without defaultPrevented
    // and must leave selection mode active.
    const externalInput = document.createElement('textarea');
    document.body.appendChild(externalInput);
    const seenByDocument = vi.fn();
    const seenByWindow = vi.fn();
    document.addEventListener('keydown', seenByDocument, true);
    window.addEventListener('keydown', seenByWindow);
    try {
      const externalEscape = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        externalInput.dispatchEvent(externalEscape);
      });
      await flushSidebar();
      expect(seenByDocument).toHaveBeenCalledOnce();
      expect(seenByWindow).toHaveBeenCalledOnce();
      expect(externalEscape.defaultPrevented).toBe(false);
      expect(
        sidebar.hasAttribute('data-web-shell-sidebar-selection-mode'),
      ).toBe(true);

      // Escape dispatched inside the sidebar exits selection without calling
      // preventDefault or blocking other listeners.
      const sidebarEscape = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        sidebar.dispatchEvent(sidebarEscape);
      });
      await flushSidebar();
      expect(sidebarEscape.defaultPrevented).toBe(false);
      expect(
        sidebar.hasAttribute('data-web-shell-sidebar-selection-mode'),
      ).toBe(false);
    } finally {
      document.removeEventListener('keydown', seenByDocument, true);
      window.removeEventListener('keydown', seenByWindow);
      externalInput.remove();
    }
  });

  it('marks docked tablet containers (761-1024px) and aligns drag-resize clamp with the tablet width cap', async () => {
    window.localStorage.setItem('qwen-code-web-shell-sidebar-width', '310');
    renderSidebar(false, { layout: 'rail', containerWidth: 900 });
    await flushSidebar();
    const sidebar = container.querySelector<HTMLElement>('aside')!;
    expect(sidebar.hasAttribute('data-docked-tablet')).toBe(true);

    // At containerWidth=900, the docked tablet cap is max(310, floor(900 * 0.38)) = 342px.
    // Dragging rightward from a 310px preference past the cap must clamp to 342px
    // so localStorage never stores an unseen width.
    vi.spyOn(sidebar, 'getBoundingClientRect').mockReturnValue({
      width: 310,
    } as DOMRect);
    const handle = container.querySelector<HTMLElement>('[role="separator"]')!;
    act(() => {
      handle.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          clientX: 310,
          pointerId: 1,
        }),
      );
      window.dispatchEvent(
        new PointerEvent('pointermove', { clientX: 460, pointerId: 1 }),
      );
      window.dispatchEvent(
        new PointerEvent('pointerup', { clientX: 460, pointerId: 1 }),
      );
    });
    expect(
      window.localStorage.getItem('qwen-code-web-shell-sidebar-width'),
    ).toBe('342');
    expect(sidebar.style.getPropertyValue('--web-shell-sidebar-width')).toBe(
      '342px',
    );

    // Desktop (>1024px) and compact drawer (<=760px) containers must not carry the marker.
    renderSidebar(false, { layout: 'rail', containerWidth: 1280 });
    await flushSidebar();
    expect(sidebar.hasAttribute('data-docked-tablet')).toBe(false);

    renderSidebar(false, { layout: 'rail', containerWidth: 760 });
    await flushSidebar();
    expect(sidebar.hasAttribute('data-docked-tablet')).toBe(false);
  });

  it('persists the visible dragged width when intentionally dragging below the docked tablet cap', async () => {
    window.localStorage.removeItem('qwen-code-web-shell-sidebar-width');
    renderSidebar(false, { layout: 'rail', containerWidth: 800 });
    await flushSidebar();
    const sidebar = container.querySelector<HTMLElement>('aside')!;
    // At containerWidth=800, default stored/state width is 356px while the
    // docked tablet CSS cap renders 310px (max(310, floor(800 * 0.38))).
    vi.spyOn(sidebar, 'getBoundingClientRect').mockReturnValue({
      width: 310,
    } as DOMRect);
    const handle = container.querySelector<HTMLElement>('[role="separator"]')!;
    act(() => {
      handle.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          clientX: 310,
          pointerId: 1,
        }),
      );
      window.dispatchEvent(
        new PointerEvent('pointermove', { clientX: 276, pointerId: 1 }),
      );
      window.dispatchEvent(
        new PointerEvent('pointerup', { clientX: 276, pointerId: 1 }),
      );
    });
    // Dragging left to 276px (below the 310px cap) must persist the 276px width
    // the user saw rather than snapping back to 356 + (276 - 310) = 322px.
    expect(
      window.localStorage.getItem('qwen-code-web-shell-sidebar-width'),
    ).toBe('276');
    expect(sidebar.style.getPropertyValue('--web-shell-sidebar-width')).toBe(
      '276px',
    );
  });

  it('drops data-web-shell-sidebar-selection-mode while bulk deletion confirmation is open or bulk work is running', async () => {
    connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['session_organization', 'session_delete_idle_guard'],
    };
    workspace.capabilities = connection.capabilities;
    const first = makeSession('session-idle', {
      displayName: 'Idle session',
      activeWorkState: 'idle',
    });
    active.sessions = [first];
    active.data = active.sessions;
    let resolvePin: ((value: unknown) => void) | undefined;
    workspaceActions.updateSessionOrganization.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePin = resolve;
        }),
    );

    renderSidebar(false, { layout: 'rail' });
    await flushSidebar();
    const sidebar = container.querySelector<HTMLElement>('aside')!;
    const selectButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Select sessions"]',
    )!;
    act(() => {
      click(selectButton);
    });
    await flushSidebar();
    expect(sidebar.hasAttribute('data-web-shell-sidebar-selection-mode')).toBe(
      true,
    );

    const checkbox = container.querySelector<HTMLElement>('[role="checkbox"]')!;
    expect(checkbox).not.toBeNull();
    act(() => {
      click(checkbox);
    });
    await flushSidebar();

    // Opening the bulk-delete confirmation dialog drops the selection-mode
    // marker so App's drawer Escape handler does not see a stale marker while
    // the dialog owns Escape.
    const deleteButton = container.querySelector<HTMLButtonElement>(
      'button[title="Delete"]',
    )!;
    expect(deleteButton).not.toBeNull();
    expect(deleteButton.disabled).toBe(false);
    act(() => {
      click(deleteButton);
    });
    await flushSidebar();
    expect(sidebar.hasAttribute('data-web-shell-sidebar-selection-mode')).toBe(
      false,
    );

    // Cancelling the confirmation dialog restores the marker.
    const cancelButton = document.querySelector<HTMLButtonElement>(
      '[role="dialog"] button[class*="secondaryButton"]',
    )!;
    expect(cancelButton).not.toBeNull();
    act(() => {
      click(cancelButton);
    });
    await flushSidebar();
    expect(sidebar.hasAttribute('data-web-shell-sidebar-selection-mode')).toBe(
      true,
    );

    // While a bulk mutation (e.g. Pin) is in flight, bulkWorking is true so
    // the selection Escape listener is unregistered and the marker drops too.
    const pinButton = container.querySelector<HTMLButtonElement>(
      'button[title="Pin"]',
    )!;
    expect(pinButton).not.toBeNull();
    expect(pinButton.disabled).toBe(false);
    act(() => {
      click(pinButton);
    });
    await flushSidebar();
    expect(sidebar.hasAttribute('data-web-shell-sidebar-selection-mode')).toBe(
      false,
    );

    await act(async () => {
      resolvePin?.({});
      await Promise.resolve();
    });
    await flushSidebar();
  });

  it('drops the rail tooltip when the rail unmounts under it', async () => {
    renderSidebar(false, { layout: 'rail' });
    await flushSidebar();
    const home = container.querySelector<HTMLElement>(
      '[data-web-shell-home-trigger]',
    )!;
    // The nav's hover handler ignores synthetic mouse events, so this must
    // carry pointerType 'mouse' or the hint is never set — and the harness
    // aliases PointerEvent to MouseEvent, which drops that property.
    const hover = new PointerEvent('pointerover', { bubbles: true });
    Object.defineProperty(hover, 'pointerType', { value: 'mouse' });
    act(() => {
      home.dispatchEvent(hover);
    });
    await flushSidebar();
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
      'Home',
    );
    expect(document.querySelector('[data-web-shell-home-popover]')).toBeNull();

    renderSidebar(false, { layout: 'single' });
    await flushSidebar();
    expect(
      container.querySelector('[data-web-shell-navigation-rail]'),
    ).toBeNull();

    renderSidebar(false, { layout: 'rail' });
    await flushSidebar();
    // A removed element fires neither pointerout nor blur, so without an
    // explicit clear the Popover remounts already-open against the detached
    // button and paints the previous icon's label at the viewport origin.
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
  });

  it('restores the state width when a drag returns to its start', async () => {
    window.localStorage.setItem('qwen-code-web-shell-sidebar-width', '420');
    renderSidebar(false, { layout: 'rail', containerWidth: 600 });
    await flushSidebar();
    const sidebar = container.querySelector<HTMLElement>('aside')!;
    vi.spyOn(sidebar, 'getBoundingClientRect').mockReturnValue({
      width: 300,
    } as DOMRect);
    const handle = container.querySelector<HTMLElement>('[role="separator"]')!;
    act(() => {
      handle.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          clientX: 300,
          pointerId: 1,
        }),
      );
      window.dispatchEvent(
        new PointerEvent('pointermove', { clientX: 400, pointerId: 1 }),
      );
      window.dispatchEvent(
        new PointerEvent('pointermove', { clientX: 300, pointerId: 1 }),
      );
      window.dispatchEvent(
        new PointerEvent('pointerup', { clientX: 300, pointerId: 1 }),
      );
    });

    // Starting a drag and letting go where it began changes nothing: the
    // state width returns to the stored preference, which stays untouched.
    expect(
      window.localStorage.getItem('qwen-code-web-shell-sidebar-width'),
    ).toBe('420');
    expect(sidebar.style.getPropertyValue('--web-shell-sidebar-width')).toBe(
      '420px',
    );
  });

  it('keeps the rendered width at the rail minimum while dragging below it', async () => {
    renderSidebar(false, { layout: 'rail' });
    await flushSidebar();
    const sidebar = container.querySelector<HTMLElement>('aside')!;
    expect(sidebar.style.getPropertyValue('--web-shell-sidebar-width')).toBe(
      '356px',
    );
    const handle = container.querySelector<HTMLElement>('[role="separator"]')!;
    act(() => {
      handle.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          clientX: 300,
          pointerId: 1,
        }),
      );
      window.dispatchEvent(
        new PointerEvent('pointermove', { clientX: 200, pointerId: 1 }),
      );
    });
    expect(sidebar.style.getPropertyValue('--web-shell-sidebar-width')).toBe(
      '276px',
    );
    act(() => {
      window.dispatchEvent(
        new PointerEvent('pointerup', { clientX: 200, pointerId: 1 }),
      );
    });
    expect(
      window.localStorage.getItem('qwen-code-web-shell-sidebar-width'),
    ).toBe('276');
  });

  it('keeps the stored width when the resize handle is only clicked', async () => {
    window.localStorage.setItem('qwen-code-web-shell-sidebar-width', '420');
    renderSidebar(false, { layout: 'rail', containerWidth: 600 });
    await flushSidebar();
    const sidebar = container.querySelector<HTMLElement>('aside')!;
    expect(sidebar.style.getPropertyValue('--web-shell-sidebar-width')).toBe(
      '420px',
    );
    // The CSS caps the rendered width at half the container, so the measured
    // rect is narrower than the stored preference.
    vi.spyOn(sidebar, 'getBoundingClientRect').mockReturnValue({
      width: 300,
    } as DOMRect);
    const handle = container.querySelector<HTMLElement>('[role="separator"]')!;
    act(() => {
      handle.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          clientX: 300,
          pointerId: 1,
        }),
      );
      window.dispatchEvent(
        new PointerEvent('pointerup', { clientX: 300, pointerId: 1 }),
      );
    });

    // A zero-displacement press is a click, not a drag: nothing persists.
    expect(
      window.localStorage.getItem('qwen-code-web-shell-sidebar-width'),
    ).toBe('420');
    expect(sidebar.style.getPropertyValue('--web-shell-sidebar-width')).toBe(
      '420px',
    );
  });

  it('mirrors pointer drag resize deltas in Arabic RTL mode', async () => {
    renderSidebar(false, { layout: 'rail', language: 'ar' });
    await flushSidebar();
    const sidebar = container.querySelector<HTMLElement>('aside')!;
    expect(sidebar.style.getPropertyValue('--web-shell-sidebar-width')).toBe(
      '356px',
    );
    const handle = container.querySelector<HTMLElement>('[role="separator"]')!;
    act(() => {
      handle.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          clientX: 400,
          pointerId: 1,
        }),
      );
      window.dispatchEvent(
        new PointerEvent('pointermove', { clientX: 350, pointerId: 1 }),
      );
    });
    expect(sidebar.style.getPropertyValue('--web-shell-sidebar-width')).toBe(
      '406px',
    );
    act(() => {
      window.dispatchEvent(
        new PointerEvent('pointermove', { clientX: 460, pointerId: 1 }),
      );
      window.dispatchEvent(
        new PointerEvent('pointerup', { clientX: 460, pointerId: 1 }),
      );
    });
    expect(sidebar.style.getPropertyValue('--web-shell-sidebar-width')).toBe(
      '296px',
    );
    expect(
      window.localStorage.getItem('qwen-code-web-shell-sidebar-width'),
    ).toBe('296');
  });
});

describe('Recent sessions shared rows', () => {
  function enableRecentSessions() {
    const capabilities = {
      qwenCodeVersion: '1.2.3',
      features: [
        'session_organization',
        'session_archive',
        'workspace_qualified_rest_core',
        'standalone_sessions_v1',
      ],
    };
    connection.capabilities = capabilities;
    workspace.capabilities = capabilities;
  }

  it('renders after Project using the same row structure, with pin and archive only', async () => {
    enableRecentSessions();
    workspace.client.listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [active.sessions[0]],
    });
    renderSidebar();
    await flushSidebar();
    const recent = container.querySelector('[data-testid="recent-sessions"]')!;
    const originalRow = [
      ...container.querySelectorAll<HTMLElement>(
        `div.${sidebarStyles.sessionRow}`,
      ),
    ].find(
      (row) => !recent.contains(row) && row.textContent?.includes('API review'),
    )!;
    const row = recent.querySelector<HTMLElement>(
      `div.${sidebarStyles.sessionRow}`,
    )!;
    expect(originalRow).toBeDefined();
    expect(
      row.querySelector(`.${sidebarStyles.sessionTextInner}`)?.textContent,
    ).toBe('API review');
    expect(
      row.querySelector(`.${sidebarStyles.sessionMetaSlot}`),
    ).not.toBeNull();
    expect(
      [...row.querySelectorAll('button')].map((button) =>
        button.getAttribute('aria-label'),
      ),
    ).toEqual(['Pin', 'Archive']);
    expect(row.textContent).not.toContain('project');
    expect(
      originalRow.compareDocumentPosition(recent) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    click(row.querySelector<HTMLButtonElement>('[aria-label="Archive"]')!);
    await flushSidebar();
    expect(active.archiveSession).toHaveBeenCalledWith('session-a');
    workspaceActions.updateSessionOrganization.mockImplementationOnce(
      async () => {
        workspace.client.listWorkspaceSessionsPage.mockResolvedValue({
          sessions: [{ ...active.sessions[0], isPinned: true }],
        });
      },
    );
    click(recent.querySelector<HTMLButtonElement>('[aria-label="Pin"]')!);
    await flushSidebar();
    expect(workspaceActions.updateSessionOrganization).toHaveBeenCalledWith(
      'session-a',
      { isPinned: true },
    );
    expect(loadSession).not.toHaveBeenCalled();
    expect(recent.textContent).not.toContain('API review');
  });

  it('forwards the artifact count when opening a counted recent session', async () => {
    enableRecentSessions();
    active.sessions = [
      makeSession('session-a', {
        displayName: 'API review',
        artifactCount: 3,
      }),
    ];
    active.data = active.sessions;
    workspace.client.listWorkspaceSessionsPage.mockResolvedValue({
      sessions: active.sessions,
    });
    renderSidebar();
    await flushSidebar();
    const recent = container.querySelector('[data-testid="recent-sessions"]')!;
    const row = recent.querySelector<HTMLElement>(
      `div.${sidebarStyles.sessionRow}`,
    )!;
    await act(async () => click(row));
    expect(loadSession).toHaveBeenCalledWith('session-a', '/tmp/project', 3);
  });

  it('hides a stale recent row when the pinned catalog already contains it', async () => {
    enableRecentSessions();
    pinned.sessions = [{ ...active.sessions[0], isPinned: true }];
    pinned.data = pinned.sessions;
    workspace.client.listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [active.sessions[0]],
    });
    renderSidebar();
    await flushSidebar();
    expect(
      container.querySelector('[data-testid="recent-sessions"]')?.textContent,
    ).not.toContain('API review');
  });

  it('refreshes Recent immediately after unpinning without waiting for polling', async () => {
    enableRecentSessions();
    active.sessions = [
      makeSession('session-a', { displayName: 'Pinned chat', isPinned: true }),
    ];
    active.data = active.sessions;
    workspace.client.listWorkspaceSessionsPage.mockResolvedValue({
      sessions: active.sessions,
    });
    renderSidebar(false, { sessionActions: { inlineItems: ['pin'] } });
    await flushSidebar();
    const recent = container.querySelector('[data-testid="recent-sessions"]')!;
    expect(recent.textContent).not.toContain('Pinned chat');
    workspaceActions.updateSessionOrganization.mockImplementationOnce(
      async () => {
        active.sessions = [{ ...active.sessions[0], isPinned: false }];
        active.data = active.sessions;
        workspace.client.listWorkspaceSessionsPage.mockResolvedValue({
          sessions: active.sessions,
        });
      },
    );
    click(container.querySelector<HTMLButtonElement>('[aria-label="Unpin"]')!);
    await flushSidebar();
    expect(workspaceActions.updateSessionOrganization).toHaveBeenCalledWith(
      'session-a',
      { isPinned: false },
    );
    expect(recent.textContent).toContain('Pinned chat');
  });

  it.each(['/tmp/project', undefined])(
    'highlights only the clicked list copy with workspace %s while protecting the actual current session',
    async (workspaceCwd) => {
      enableRecentSessions();
      active.sessions = [{ ...active.sessions[0], workspaceCwd }];
      active.data = active.sessions;
      connection.sessionId = 'session-a';
      workspace.client.listWorkspaceSessionsPage.mockResolvedValue({
        sessions: [active.sessions[0]],
      });
      renderSidebar();
      await flushSidebar();
      const recent = container.querySelector(
        '[data-testid="recent-sessions"]',
      )!;
      const rows = [
        ...container.querySelectorAll<HTMLElement>(
          `div.${sidebarStyles.sessionRow}`,
        ),
      ];
      const original = rows.find(
        (row) =>
          !recent.contains(row) && row.textContent?.includes('API review'),
      )!;
      const copy = recent.querySelector<HTMLElement>(
        `div.${sidebarStyles.sessionRow}`,
      )!;
      click(copy);
      await flushSidebar();
      expect(copy.getAttribute('aria-current')).toBe('page');
      expect(original.hasAttribute('aria-current')).toBe(false);
      renderSidebar(false, { currentSessionActive: false });
      await flushSidebar();
      expect(copy.hasAttribute('aria-current')).toBe(false);
      expect(original.hasAttribute('aria-current')).toBe(false);
      expect(
        copy.querySelector<HTMLButtonElement>('[aria-label="Archive"]')!
          .disabled,
      ).toBe(true);
      renderSidebar(false, { currentSessionActive: true });
      await flushSidebar();
      expect(copy.getAttribute('aria-current')).toBe('page');
      expect(original.hasAttribute('aria-current')).toBe(false);
      click(original);
      await flushSidebar();
      expect(original.getAttribute('aria-current')).toBe('page');
      expect(copy.hasAttribute('aria-current')).toBe(false);
      expect(
        copy.querySelector<HTMLButtonElement>('[aria-label="Archive"]')!
          .disabled,
      ).toBe(true);
      expect(loadSession).not.toHaveBeenCalled();
    },
  );

  it('moves standalone selection across copies without restoring the current session again', async () => {
    enableRecentSessions();
    connection.sessionId = 'standalone-chat';
    connection.sessionContext = { kind: 'standalone' };
    const summary = makeSession('standalone-chat', {
      workspaceCwd: '/conversations',
      sourceType: 'standalone',
      displayName: 'Standalone title',
    });
    workspace.client.listStandaloneSessionsPage.mockResolvedValue({
      sessions: [summary],
    });
    const onLoadStandaloneSession = vi.fn();
    const onSelectCurrentSession = vi.fn();
    renderSidebar(false, {
      onLoadStandaloneSession,
      onSelectCurrentSession,
      onStandaloneNotice: vi.fn(),
    });
    await flushSidebar();
    const recent = container.querySelector('[data-testid="recent-sessions"]')!;
    const copy = recent.querySelector<HTMLElement>(
      `div.${sidebarStyles.sessionRow}`,
    )!;
    click(copy);
    await flushSidebar();
    expect(copy.getAttribute('aria-current')).toBe('page');
    const original = container
      .querySelector('[data-testid="standalone-active-group"]')!
      .querySelector<HTMLElement>(`div.${sidebarStyles.sessionRow}`)!;
    click(original);
    await flushSidebar();
    expect(original.getAttribute('aria-current')).toBe('page');
    expect(copy.hasAttribute('aria-current')).toBe(false);
    expect(onLoadStandaloneSession).not.toHaveBeenCalled();
    expect(onSelectCurrentSession).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])(
    'selects the newly created Recent row (standalone=%s)',
    async (standalone) => {
      enableRecentSessions();
      connection.sessionId = 'session-a';
      connection.sessionContext = standalone
        ? { kind: 'standalone' }
        : undefined;
      const createdSession = makeSession('created-chat', {
        displayName: 'Created chat',
        workspaceCwd: standalone ? '/conversations' : '/tmp/project',
        sourceType: standalone ? 'standalone' : 'default',
      });
      const onNewSession = vi.fn(() => {
        connection.sessionId = null;
        return true;
      });
      renderSidebar(false, {
        onNewSession,
        onLoadStandaloneSession: vi.fn(),
        onStandaloneNotice: vi.fn(),
      });
      await flushSidebar();
      const recent = container.querySelector(
        '[data-testid="recent-sessions"]',
      )!;
      const create = recent.querySelector<HTMLButtonElement>(
        '[aria-label="New session"]',
      )!;
      click(create);
      await flushSidebar();
      expect(onNewSession).toHaveBeenCalledWith(undefined);
      connection.sessionId = 'created-chat';
      (standalone
        ? workspace.client.listStandaloneSessionsPage
        : workspace.client.listWorkspaceSessionsPage
      ).mockResolvedValue({
        sessions: [createdSession],
      });
      renderSidebar(false, {
        onNewSession,
        onLoadStandaloneSession: vi.fn(),
        onStandaloneNotice: vi.fn(),
      });
      await flushSidebar();
      const row = recent.querySelector('[aria-current="page"]');
      expect(row?.textContent).toContain('Created chat');
    },
  );

  it('resumes the catalog when session loading fails while still connecting', async () => {
    enableRecentSessions();
    connection.status = 'connecting';
    connection.sessionId = 'session-a';
    workspace.client.listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [active.sessions[0]],
    });
    renderSidebar();
    await flushSidebar();
    expect(workspace.client.listWorkspaceSessionsPage).not.toHaveBeenCalled();
    connection.error = new Error('restore failed');
    renderSidebar();
    await flushSidebar();
    expect(workspace.client.listWorkspaceSessionsPage).toHaveBeenCalled();
    expect(
      container.querySelector('[data-testid="recent-sessions"]')?.textContent,
    ).toContain('API review');
  });

  it.each(['restore', 'managed'])(
    'clears pending Recent creation when leaving the draft through %s',
    async (navigation) => {
      enableRecentSessions();
      connection.sessionId = 'session-a';
      const onNewSession = vi.fn(() => {
        connection.sessionId = null;
        return true;
      });
      renderSidebar(false, { onNewSession });
      await flushSidebar();
      const recent = container.querySelector(
        '[data-testid="recent-sessions"]',
      )!;
      click(
        recent.querySelector<HTMLButtonElement>('[aria-label="New session"]')!,
      );
      await flushSidebar();
      renderSidebar(false, { onNewSession });
      await flushSidebar();
      if (navigation === 'restore') {
        connection.sessionId = 'session-b';
        connection.loadingTranscript = true;
      }
      renderSidebar(false, {
        onNewSession,
        currentSessionActive: navigation !== 'managed',
      });
      await flushSidebar();
      connection.sessionId = 'session-b';
      connection.loadingTranscript = false;
      workspace.client.listWorkspaceSessionsPage.mockResolvedValue({
        sessions: [makeSession('session-b', { displayName: 'Restored chat' })],
      });
      renderSidebar(false, { onNewSession });
      await flushSidebar();
      expect(recent.textContent).toContain('Restored chat');
      expect(recent.querySelector('[aria-current="page"]')).toBeNull();
    },
  );

  it.each(['collapse', 'pin'])(
    'restores a visible selection after Recent %s',
    async (action) => {
      enableRecentSessions();
      connection.sessionId = 'session-a';
      workspace.client.listWorkspaceSessionsPage.mockResolvedValue({
        sessions: [active.sessions[0]],
      });
      renderSidebar();
      await flushSidebar();
      const recent = container.querySelector(
        '[data-testid="recent-sessions"]',
      )!;
      const copy = recent.querySelector<HTMLElement>(
        `div.${sidebarStyles.sessionRow}`,
      )!;
      click(copy);
      await flushSidebar();
      expect(copy.getAttribute('aria-current')).toBe('page');
      if (action === 'collapse') {
        click(
          recent.querySelector<HTMLButtonElement>('button[aria-expanded]')!,
        );
      } else {
        pinned.sessions = [{ ...active.sessions[0], isPinned: true }];
        pinned.data = pinned.sessions;
        renderSidebar();
      }
      await flushSidebar();
      expect(
        recent.querySelector(`div.${sidebarStyles.sessionRow}`),
      ).toBeNull();
      const originals = [
        ...container.querySelectorAll<HTMLElement>(
          `div.${sidebarStyles.sessionRow}`,
        ),
      ].filter(
        (row) =>
          !recent.contains(row) && row.textContent?.includes('API review'),
      );
      expect(originals.length).toBeGreaterThan(0);
      expect(
        originals.some((row) => row.getAttribute('aria-current') === 'page'),
      ).toBe(true);
    },
  );

  it('prevents standalone Recent archive when items excludes archive', async () => {
    enableRecentSessions();
    workspace.client.listStandaloneSessionsPage.mockResolvedValue({
      sessions: [
        makeSession('standalone-chat', {
          sourceType: 'standalone',
          displayName: 'Independent chat',
        }),
      ],
    });
    workspace.client.archiveStandaloneSessions.mockResolvedValue({
      archived: ['standalone-chat'],
      alreadyArchived: [],
      errors: [],
    });
    renderSidebar(false, {
      onLoadStandaloneSession: vi.fn(),
      onStandaloneNotice: vi.fn(),
      sessionActions: { items: ['details'] },
    });
    await flushSidebar();
    const recent = container.querySelector('[data-testid="recent-sessions"]')!;
    expect(recent.textContent).toContain('Independent chat');
    const archive = recent.querySelector<HTMLButtonElement>(
      '[aria-label="Archive"]',
    );
    if (archive && !archive.disabled) click(archive);
    await flushSidebar();
    expect(workspace.client.archiveStandaloneSessions).not.toHaveBeenCalled();
  });
  it('does not leave a pending Recent selection when creation is cancelled', async () => {
    enableRecentSessions();
    connection.sessionId = 'session-a';
    const onNewSession = vi.fn(() => false);
    renderSidebar(false, { onNewSession });
    await flushSidebar();
    const recent = container.querySelector('[data-testid="recent-sessions"]')!;
    click(
      recent.querySelector<HTMLButtonElement>('[aria-label="New session"]')!,
    );
    await flushSidebar();
    connection.sessionId = 'session-b';
    workspace.client.listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [makeSession('session-b')],
    });
    renderSidebar(false, { onNewSession });
    await flushSidebar();
    expect(recent.querySelector('[aria-current="page"]')).toBeNull();
  });

  it('archives no-workspace sessions through their own endpoint and refreshes both lists', async () => {
    enableRecentSessions();
    const standalone = makeSession('standalone-chat', {
      sourceType: 'standalone',
      displayName: 'Independent chat',
    });
    workspace.client.listStandaloneSessionsPage.mockResolvedValue({
      sessions: [standalone],
    });
    workspace.client.archiveStandaloneSessions.mockImplementation(async () => {
      workspace.client.listStandaloneSessionsPage.mockResolvedValue({
        sessions: [],
      });
      return { archived: ['standalone-chat'], alreadyArchived: [], errors: [] };
    });
    renderSidebar(false, {
      onLoadStandaloneSession: vi.fn(),
      onStandaloneNotice: vi.fn(),
    });
    await flushSidebar();
    const recent = container.querySelector('[data-testid="recent-sessions"]')!;
    const pin = recent.querySelector<HTMLButtonElement>('[aria-label="Pin"]')!;
    expect(pin.disabled).toBe(true);
    expect(pin.title).toContain('not supported');
    click(recent.querySelector<HTMLButtonElement>('[aria-label="Archive"]')!);
    await flushSidebar();
    expect(workspace.client.archiveStandaloneSessions).toHaveBeenCalledWith([
      'standalone-chat',
    ]);
    expect(recent.textContent).not.toContain('Independent chat');
    expect(
      container.querySelector('[data-testid="standalone-active-group"]'),
    ).toBeNull();
    expect(active.archiveSession).not.toHaveBeenCalled();
  });

  it.each(['session', 'group'] as const)(
    'suppresses hover details while the %s menu is open',
    async (kind) => {
      if (kind === 'session') {
        vi.spyOn(window, 'matchMedia').mockImplementation(
          (query) =>
            ({
              matches: query === TOUCH_COMPOSER_QUERY,
              addEventListener: () => {},
              removeEventListener: () => {},
            }) as unknown as MediaQueryList,
        );
      }
      enableRecentSessions();
      if (kind === 'group') {
        connection.capabilities = {
          ...organizationCapabilities,
          features: [
            ...organizationCapabilities.features,
            'workspace_qualified_rest_core',
          ],
          workspaces: [
            {
              id: 'primary',
              cwd: '/tmp/project',
              primary: true,
              trusted: true,
            },
            {
              id: 'untrusted-secondary',
              cwd: '/tmp/second',
              primary: false,
              trusted: false,
            },
          ],
        };
        workspace.capabilities = connection.capabilities;
        const baseWorkspaceClient =
          workspace.client.workspaceByCwd('/tmp/project');
        workspace.client.workspaceByCwd.mockImplementation((cwd) => {
          const client = {
            ...baseWorkspaceClient,
            workspaceGit: vi.fn().mockResolvedValue({
              v: 2,
              workspaceCwd: cwd,
              branch: 'main',
            }),
          };
          if (cwd !== '/tmp/second') return client;
          return {
            ...client,
            listWorkspaceSessions: vi.fn().mockResolvedValue([
              makeSession('readonly-hover', {
                displayName: 'Read-only hover',
                workspaceCwd: '/tmp/second',
              }),
            ]),
          };
        });
      }
      workspace.client.listWorkspaceSessionsPage.mockResolvedValue({
        sessions: [active.sessions[0]],
      });
      renderSidebar();
      await flushSidebar();
      const recent = container.querySelector(
        '[data-testid="recent-sessions"]',
      )!;
      const hover = async (element: HTMLElement) => {
        await act(async () => {
          element.dispatchEvent(new Event('pointerover', { bubbles: true }));
          await new Promise((resolve) => setTimeout(resolve, 350));
        });
      };
      // Coarse Recent offers Pin/Archive; Group lives on the canonical row.
      const row =
        kind === 'session'
          ? recent.querySelector<HTMLElement>(
              `div.${sidebarStyles.sessionRow}`,
            )!
          : [
              ...container.querySelectorAll<HTMLElement>(
                `div.${sidebarStyles.sessionRow}`,
              ),
            ].find(
              (candidate) =>
                !recent.contains(candidate) &&
                candidate.textContent?.includes('API review'),
            )!;
      const otherHoverTargets =
        kind === 'group'
          ? [
              container.querySelector<HTMLElement>('[role="note"]')!,
              container.querySelector<HTMLElement>(
                '[data-sidebar-workspace="/tmp/project"] button[aria-expanded]',
              )!,
            ]
          : [];
      const more = row.querySelector<HTMLButtonElement>(
        '[aria-label="More actions"]',
      )!;
      await hover(row);
      expect(document.querySelector('[role="dialog"]')).not.toBeNull();
      for (const target of otherHoverTargets) {
        await hover(target);
        expect(document.querySelector('[role="dialog"]')).not.toBeNull();
      }
      await act(async () => {
        click(more, true);
        await flushSidebar();
      });
      if (kind === 'group') {
        const groupItem = [
          ...document.body.querySelectorAll<HTMLElement>(
            '[data-slot="dropdown-menu-content"] [role="menuitem"]',
          ),
        ].find((item) => item.textContent === 'Group')!;
        await act(async () => {
          click(groupItem, true);
          await flushSidebar();
        });
      }
      const menu =
        kind === 'group'
          ? document.body.querySelector<HTMLElement>(
              '[data-web-shell-session-group-menu]',
            )
          : document.body.querySelector<HTMLElement>(
              '[data-web-shell-session-action-sheet]',
            );
      expect(menu).not.toBeNull();
      if (kind === 'group') {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
        expect(menu!.contains(document.activeElement)).toBe(true);
      }
      await act(async () => {
        row.dispatchEvent(new Event('pointerover', { bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 350));
      });
      expect(
        document.querySelector('[data-web-shell-session-details-content]'),
      ).toBeNull();
      if (kind === 'group') {
        expect(menu!.contains(document.activeElement)).toBe(true);
      }
      for (const target of otherHoverTargets) {
        await hover(target);
        expect(
          document.querySelector('[data-web-shell-session-details-content]'),
        ).toBeNull();
        expect(menu!.contains(document.activeElement)).toBe(true);
      }
      await act(async () => {
        const escapeTarget = kind === 'group' ? document.activeElement : menu!;
        escapeTarget?.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
        await flushSidebar();
      });
      expect(document.body.contains(menu!)).toBe(false);
      await hover(row);
      expect(
        document.querySelector('[data-web-shell-session-details-content]'),
      ).not.toBeNull();
    },
  );

  it('disables archive for current and running sessions and provides the standard hover details', async () => {
    enableRecentSessions();
    connection.sessionId = 'session-a';
    workspace.client.listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [
        active.sessions[0],
        makeSession('running-chat', { hasActivePrompt: true }),
      ],
    });
    renderSidebar();
    await flushSidebar();
    const recent = container.querySelector('[data-testid="recent-sessions"]')!;
    const archiveButtons = [
      ...recent.querySelectorAll<HTMLButtonElement>('[aria-label="Archive"]'),
    ];
    expect(archiveButtons).toHaveLength(2);
    expect(archiveButtons.every((button) => button.disabled)).toBe(true);
    const row = [
      ...recent.querySelectorAll<HTMLElement>(
        `div.${sidebarStyles.sessionRow}`,
      ),
    ].find((element) => element.textContent?.includes('API review'))!;
    await act(async () => {
      row.dispatchEvent(new Event('pointerover', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      'session-a',
    );
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      'API review',
    );
  });

  it('disables archive for a background-only recent row but not for an idle one', async () => {
    enableRecentSessions();
    connection.sessionId = 'some-other-session';
    workspace.client.listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [
        makeSession('idle-recent', { displayName: 'Idle recent' }),
        makeSession('background-recent', {
          displayName: 'Background recent',
          hasRunningBackgroundTasks: true,
          activeWorkState: 'idle',
        }),
      ],
    });
    renderSidebar();
    await flushSidebar();
    const recent = container.querySelector('[data-testid="recent-sessions"]')!;
    const archiveFor = (label: string) =>
      [
        ...recent.querySelectorAll<HTMLElement>(
          `div.${sidebarStyles.sessionRow}`,
        ),
      ]
        .find((row) => row.textContent?.includes(label))!
        .querySelector<HTMLButtonElement>('[aria-label="Archive"]')!;
    // The idle control keeps this from passing merely because every archive
    // button in the list happens to be disabled.
    expect(archiveFor('Idle recent').disabled).toBe(false);
    expect(archiveFor('Background recent').disabled).toBe(true);
  });

  it('wires session_catalog_batch and live-state catalogVersion updates into RecentSessions', async () => {
    vi.useFakeTimers();
    try {
      enableRecentSessions();
      const features = [
        'session_organization',
        'session_archive',
        'workspace_qualified_rest_core',
        'session_catalog_batch',
        'workspace_session_live_state',
      ];
      const workspaces = [
        { id: 'ws-a', cwd: '/tmp/project', primary: true, trusted: true },
        { id: 'ws-b', cwd: '/tmp/other', primary: false, trusted: true },
      ];
      connection.capabilities = { v: 1, features, workspaces };
      workspace.capabilities = { v: 1, features, workspaces };

      let revision = 1;
      const listSessionsCatalog = vi.fn().mockImplementation(async () => ({
        v: 1,
        workspaces: [
          {
            workspace: '/tmp/project',
            cwd: '/tmp/project',
            sessions: [
              makeSession(revision === 1 ? 'rev1-session' : 'rev2-session', {
                displayName: revision === 1 ? 'Rev 1 session' : 'Rev 2 session',
              }),
            ],
          },
          {
            workspace: '/tmp/other',
            cwd: '/tmp/other',
            sessions: [],
          },
        ],
      }));
      const getWorkspaceSessionLiveState = vi
        .fn()
        .mockImplementation(async () => ({
          v: 1,
          catalogVersion: { generation: 'gen-1', revision },
          sessions: [],
        }));
      (workspace.client as unknown as Record<string, unknown>)[
        'listSessionsCatalog'
      ] = listSessionsCatalog;
      (workspace.client as unknown as Record<string, unknown>)[
        'getWorkspaceSessionLiveState'
      ] = getWorkspaceSessionLiveState;
      workspace.client.listWorkspaceSessionsPage.mockClear();

      renderSidebar();
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(listSessionsCatalog).toHaveBeenCalledTimes(1);
      expect(workspace.client.listWorkspaceSessionsPage).not.toHaveBeenCalled();
      expect(
        container.querySelector('[data-testid="recent-sessions"]')?.textContent,
      ).toContain('Rev 1 session');

      // Idle 15s tick must NOT re-poll RecentSessions (60s idle cadence when live-state covers workspaces).
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expect(listSessionsCatalog).toHaveBeenCalledTimes(1);

      // Bumping catalogVersion triggers an immediate RecentSessions refresh without waiting 60s.
      revision = 2;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(12_000);
      });
      expect(listSessionsCatalog).toHaveBeenCalledTimes(2);
      expect(
        container.querySelector('[data-testid="recent-sessions"]')?.textContent,
      ).toContain('Rev 2 session');
      const archiveButton = () =>
        container.querySelector<HTMLButtonElement>(
          '[data-testid="recent-sessions"] [aria-label="Archive"]',
        );
      // Idle control: archive button is enabled while Rev 2 session is idle.
      expect(archiveButton()?.disabled).toBe(false);

      // Volatile live-state change on an existing session with UNCHANGED
      // catalogVersion (e.g. a prompt starting) must also refresh RecentSessions
      // promptly without waiting 60s so status/archive guards stay in sync.
      let runningActive = false;
      listSessionsCatalog.mockImplementation(async () => ({
        v: 1,
        workspaces: [
          {
            workspace: '/tmp/project',
            cwd: '/tmp/project',
            sessions: [
              makeSession('rev2-session', {
                displayName: 'Rev 2 session',
                hasActivePrompt: runningActive,
              }),
            ],
          },
          {
            workspace: '/tmp/other',
            cwd: '/tmp/other',
            sessions: [],
          },
        ],
      }));
      getWorkspaceSessionLiveState.mockImplementation(async () => ({
        v: 1,
        catalogVersion: { generation: 'gen-1', revision: 2 },
        sessions: runningActive
          ? [
              {
                sessionId: 'rev2-session',
                clientCount: 1,
                hasActivePrompt: true,
                isWaitingForPermission: false,
                isWaitingForUserQuestion: false,
                updatedAt: '2026-10-20T12:00:00Z',
              },
            ]
          : [],
      }));
      runningActive = true;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_000);
      });
      expect(listSessionsCatalog).toHaveBeenCalledTimes(3);
      expect(archiveButton()?.disabled).toBe(true);
    } finally {
      delete (workspace.client as unknown as Record<string, unknown>)[
        'listSessionsCatalog'
      ];
      delete (workspace.client as unknown as Record<string, unknown>)[
        'getWorkspaceSessionLiveState'
      ];
      vi.useRealTimers();
    }
  });

  it('lets a slow Recent reload commit while volatile live-state wakes keep arriving', async () => {
    vi.useFakeTimers();
    try {
      enableRecentSessions();
      const features = [
        'session_organization',
        'session_archive',
        'workspace_qualified_rest_core',
        'session_catalog_batch',
        'workspace_session_live_state',
      ];
      const workspaces = [
        { id: 'ws-a', cwd: '/tmp/project', primary: true, trusted: true },
        { id: 'ws-b', cwd: '/tmp/other', primary: false, trusted: true },
      ];
      connection.capabilities = { v: 1, features, workspaces };
      workspace.capabilities = { v: 1, features, workspaces };

      const page = (displayName: string) => ({
        v: 1,
        workspaces: [
          {
            workspace: '/tmp/project',
            cwd: '/tmp/project',
            sessions: [makeSession('slow-session', { displayName })],
          },
          { workspace: '/tmp/other', cwd: '/tmp/other', sessions: [] },
        ],
      });
      const resolvers: Array<() => void> = [];
      const listSessionsCatalog = vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolvers.push(() => resolve(page('Slow first read')));
            }),
        )
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolvers.push(() => resolve(page('Coalesced follow-up')));
            }),
        )
        .mockImplementation(async () => page('Later read'));

      // `updatedAt` advances on every live-state tick while catalogVersion is
      // pinned, so each tick is a volatile wake with no catalog change.
      let tick = 0;
      const getWorkspaceSessionLiveState = vi
        .fn()
        .mockImplementation(async () => ({
          v: 1,
          catalogVersion: { generation: 'gen-1', revision: 1 },
          sessions: [
            {
              sessionId: 'slow-session',
              clientCount: 1,
              hasActivePrompt: true,
              isWaitingForPermission: false,
              isWaitingForUserQuestion: false,
              updatedAt: `2026-10-20T12:00:${String(tick).padStart(2, '0')}Z`,
            },
          ],
        }));
      (workspace.client as unknown as Record<string, unknown>)[
        'listSessionsCatalog'
      ] = listSessionsCatalog;
      (workspace.client as unknown as Record<string, unknown>)[
        'getWorkspaceSessionLiveState'
      ] = getWorkspaceSessionLiveState;

      renderSidebar();
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(listSessionsCatalog).toHaveBeenCalledTimes(1);

      // Three volatile wakes arrive while the first read is still in flight.
      // Summing the wake counter into refreshKey would restart the load effect
      // here and discard this read, so the list would never render a row.
      for (let i = 0; i < 3; i++) {
        tick += 1;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(6_000);
        });
      }
      expect(listSessionsCatalog).toHaveBeenCalledTimes(1);

      await act(async () => {
        resolvers[0]?.();
      });
      expect(
        container.querySelector('[data-testid="recent-sessions"]')?.textContent,
      ).toContain('Slow first read');
      // One coalesced follow-up, not one per wake.
      expect(listSessionsCatalog).toHaveBeenCalledTimes(2);

      await act(async () => {
        resolvers[1]?.();
      });
      expect(
        container.querySelector('[data-testid="recent-sessions"]')?.textContent,
      ).toContain('Coalesced follow-up');
      expect(listSessionsCatalog).toHaveBeenCalledTimes(2);
    } finally {
      delete (workspace.client as unknown as Record<string, unknown>)[
        'listSessionsCatalog'
      ];
      delete (workspace.client as unknown as Record<string, unknown>)[
        'getWorkspaceSessionLiveState'
      ];
      vi.useRealTimers();
    }
  });
});
