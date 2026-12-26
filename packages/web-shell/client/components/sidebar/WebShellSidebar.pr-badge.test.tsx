// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import badgeStyles from '../SessionPrBadge.module.css';
import {
  clickSidebarElement as click,
  createSidebarMocks,
  DAEMON_APPROVAL_MODES,
  flushSidebar,
  installSidebarDomShims,
  makeSidebarSession as makeSession,
  sidebarSessionPage,
  useResolvedWebShellSessions,
  useSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';
import { TOUCH_SIDEBAR_MEDIA_QUERY } from './use-touch-sidebar-actions';

const mocks = createSidebarMocks({
  colorOptions: ['red', 'orange', 'yellow', 'green', 'blue', 'purple'],
  searchWorkspaceSessions: true,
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
  useSessionCatalogQueries,
}));

vi.mock('../../live/live-presence', () => ({
  useLivePresence: () => null,
}));

const { I18nProvider } = await import('../../i18n');
const { WebShellPortalRootContext } = await import('../../portalRoot');
const { WebShellSidebar } = await import('./WebShellSidebar');

installSidebarDomShims();

const fullCapabilities = {
  qwenCodeVersion: '1.2.3',
  features: [
    'session_organization',
    'session_export',
    'session_archive',
    'workspace_session_metadata',
  ],
};

let root: Root | undefined;
let container: HTMLDivElement;
let portalRoot: HTMLDivElement;
let originalMatchMedia: typeof window.matchMedia;

function setTouchMedia(matches: boolean): void {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn((query: string) => ({
      matches: query === TOUCH_SIDEBAR_MEDIA_QUERY ? matches : false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
    })),
  });
}

function renderSidebar(
  props: Partial<React.ComponentProps<typeof WebShellSidebar>> = {},
): void {
  act(() => {
    root?.render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portalRoot}>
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
            onLoadSession={loadSession}
            onError={() => {}}
            {...props}
          />
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    );
  });
}

function actionSheet(): HTMLElement | null {
  return portalRoot.querySelector<HTMLElement>(
    '[data-web-shell-session-action-sheet]',
  );
}

beforeEach(() => {
  window.localStorage.clear();
  originalMatchMedia = window.matchMedia;
  setTouchMedia(false);
  connection.capabilities = fullCapabilities;
  connection.sessionId = 'other-current';
  connection.workspaceCwd = '/tmp/project';
  workspace.capabilities = {
    ...fullCapabilities,
    workspaceCwd: '/tmp/project',
  };
  workspace.client.workspaceByCwd.mockImplementation(() => ({
    listWorkspaceSessions: vi.fn().mockResolvedValue([]),
    listSessionGroups: workspaceActions.listSessionGroups,
    updateSessionMetadata: vi.fn().mockResolvedValue({}),
    updateSessionOrganization: workspaceActions.updateSessionOrganization,
    gitStatus: vi.fn().mockResolvedValue({ branch: 'main' }),
  }));
  active.sessions = [
    makeSession('alpha', {
      displayName: 'Alpha with PR',
      prs: [
        {
          number: 19802,
          url: 'https://github.com/o/r/pull/19802',
          state: 'open',
        },
      ],
    }),
  ];
  active.data = active.sessions;
  pinned.sessions = [];
  pinned.data = [];
  archived.sessions = [];
  archived.data = [];
  loadSession.mockClear();
  container = document.createElement('div');
  portalRoot = document.createElement('div');
  document.body.append(container, portalRoot);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = undefined;
  container?.remove();
  portalRoot?.remove();
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: originalMatchMedia,
  });
  vi.useRealTimers();
});

describe('WebShellSidebar PR badge touch routing', () => {
  it('opens SessionActionSheet when tapping a mobile sidebar PR badge without switching sessions', async () => {
    setTouchMedia(true);
    renderSidebar({
      mobileOpen: true,
      layout: 'rail',
      containerWidth: 390,
    });
    await flushSidebar();

    const badgeButton = container.querySelector<HTMLButtonElement>(
      'button[data-web-shell-pr-badge]',
    );
    expect(badgeButton).not.toBeNull();
    expect(container.querySelector('a[data-web-shell-pr-badge]')).toBeNull();

    act(() => {
      click(badgeButton!);
    });
    await flushSidebar();

    expect(loadSession).not.toHaveBeenCalled();
    const sheet = actionSheet();
    expect(sheet).not.toBeNull();
    expect(sheet?.textContent).toContain('#19802');
    // Inside the Action Sheet, the GitHub external link remains available.
    expect(
      sheet?.querySelector('a[href="https://github.com/o/r/pull/19802"]'),
    ).not.toBeNull();
  });

  it('keeps the PR badge an external anchor when the host config cannot show PR details in the sheet', async () => {
    // The sheet renders its PR card only under showDetails, so a host that
    // narrows sessionActions.items to pin/archive must not get a button that
    // opens a sheet with no way to reach the PR.
    setTouchMedia(true);
    renderSidebar({
      mobileOpen: true,
      layout: 'rail',
      containerWidth: 390,
      sessionActions: { items: ['pin', 'archive'] },
    });
    await flushSidebar();

    expect(
      container.querySelector('button[data-web-shell-pr-badge]'),
    ).toBeNull();
    const anchor = container.querySelector<HTMLAnchorElement>(
      'a[data-web-shell-pr-badge]',
    );
    expect(anchor).not.toBeNull();
    expect(anchor?.getAttribute('href')).toBe(
      'https://github.com/o/r/pull/19802',
    );

    // Positive control: the default item set includes details, so the same
    // fixture renders the in-app button instead.
    renderSidebar({
      mobileOpen: true,
      layout: 'rail',
      containerWidth: 390,
    });
    await flushSidebar();
    expect(
      container.querySelector('button[data-web-shell-pr-badge]'),
    ).not.toBeNull();
    expect(container.querySelector('a[data-web-shell-pr-badge]')).toBeNull();
  });

  it('opens the desktop PR badge in the in-app decision console', async () => {
    const onOpenPrConsole = vi.fn(() => true);
    renderSidebar({ onOpenPrConsole });
    await flushSidebar();

    const badgeButton = container.querySelector<HTMLButtonElement>(
      'button[data-web-shell-pr-open-console]',
    );
    expect(badgeButton).not.toBeNull();
    act(() => {
      click(badgeButton!);
    });
    expect(onOpenPrConsole).toHaveBeenCalledTimes(1);
    expect(onOpenPrConsole).toHaveBeenCalledWith(
      expect.objectContaining({
        number: 19802,
        url: 'https://github.com/o/r/pull/19802',
        workspaceCwd: '/tmp/project',
      }),
    );
    expect(loadSession).not.toHaveBeenCalled();
  });

  it('keeps the mobile ActionSheet route and opens the console from its PR row', async () => {
    setTouchMedia(true);
    const onOpenPrConsole = vi.fn(() => true);
    renderSidebar({
      mobileOpen: true,
      layout: 'rail',
      containerWidth: 390,
      onOpenPrConsole,
    });
    await flushSidebar();

    const badgeButton = container.querySelector<HTMLButtonElement>(
      'button[data-web-shell-pr-badge]',
    );
    expect(badgeButton).not.toBeNull();
    act(() => {
      click(badgeButton!);
    });
    await flushSidebar();
    expect(onOpenPrConsole).not.toHaveBeenCalled();
    const sheet = actionSheet();
    expect(sheet).not.toBeNull();
    const rowLink = sheet!.querySelector<HTMLAnchorElement>(
      '[data-web-shell-session-pr-open-console="19802"]',
    );
    expect(rowLink).not.toBeNull();
    act(() => {
      click(rowLink!);
    });
    expect(onOpenPrConsole).toHaveBeenCalledWith(
      expect.objectContaining({ number: 19802 }),
    );
  });

  it('omits worktree gitCwd when opening a PR from an offline worktree sidebar session', async () => {
    active.sessions = [
      makeSession('0c31e4e8-cace-49f5-824c-bc7c902597fd', {
        displayName: 'Offline worktree session',
        clientCount: 0,
        worktree: {
          path: '/tmp/project/.qwen/worktrees/bold-pine-e7c34d',
          branch: 'feat/pr-21553',
          baseBranch: 'main',
          createdAt: '2026-12-20T00:00:00.000Z',
        },
        prs: [
          {
            number: 21553,
            url: 'https://github.com/QwenLM/qwen-code/pull/21553',
            state: 'open',
          },
        ],
      }),
    ];
    active.data = active.sessions;
    const onOpenPrConsole = vi.fn(() => true);
    renderSidebar({ onOpenPrConsole });
    await flushSidebar();

    const badgeButton = container.querySelector<HTMLButtonElement>(
      'button[data-web-shell-pr-open-console]',
    );
    expect(badgeButton).not.toBeNull();
    act(() => {
      click(badgeButton!);
    });
    expect(onOpenPrConsole).toHaveBeenCalledWith({
      number: 21553,
      url: 'https://github.com/QwenLM/qwen-code/pull/21553',
      workspaceCwd: '/tmp/project',
    });
  });

  it('applies icon-only watch styling to both active and archived sidebar rows', async () => {
    archived.sessions = [
      makeSession('beta-archived', {
        displayName: 'Archived with PR',
        prs: [
          {
            number: 19803,
            url: 'https://github.com/o/r/pull/19803',
            state: 'open',
          },
        ],
      }),
    ];
    archived.data = archived.sessions;
    const archivedHost = document.createElement('div');
    document.body.appendChild(archivedHost);
    try {
      renderSidebar({ archivedSessionsTarget: archivedHost });
      await flushSidebar();

      const activeBadge = container.querySelector<HTMLElement>(
        '[data-web-shell-pr-badge]',
      );
      const archivedBadge = archivedHost.querySelector<HTMLElement>(
        '[data-web-shell-pr-badge]',
      );
      expect(activeBadge).not.toBeNull();
      expect(archivedBadge).not.toBeNull();
      expect(activeBadge?.className.split(/\s+/)).toContain(
        badgeStyles.sessionPrBadgeWatchIconOnly,
      );
      expect(archivedBadge?.className.split(/\s+/)).toContain(
        badgeStyles.sessionPrBadgeWatchIconOnly,
      );
    } finally {
      archivedHost.remove();
    }
  });

  it('sets data-has-meta on archived card rows only when metadata actually renders', async () => {
    archived.sessions = [
      makeSession('archived-no-meta', {
        displayName: 'Archived plain session',
        isArchived: true,
      }),
      makeSession('archived-unopenable-pr', {
        displayName: 'Archived unopenable PR',
        isArchived: true,
        prs: [
          {
            number: 19804,
            url: 'javascript:alert(1)',
            state: 'open',
          },
        ],
      }),
      makeSession('archived-openable-pr', {
        displayName: 'Archived openable PR',
        isArchived: true,
        prs: [
          {
            number: 19805,
            url: 'https://github.com/o/r/pull/19805',
            state: 'open',
          },
        ],
      }),
    ];
    archived.data = archived.sessions;
    const archivedHost = document.createElement('div');
    document.body.appendChild(archivedHost);
    try {
      renderSidebar({ archivedSessionsTarget: archivedHost });
      await flushSidebar();

      const rows = Array.from(
        archivedHost.querySelectorAll<HTMLElement>(
          '[class*="archivedCardRow"]',
        ),
      );
      expect(rows).toHaveLength(3);

      const byTitle = (title: string) =>
        rows.find((row) => row.textContent?.includes(title));

      const plainRow = byTitle('Archived plain session');
      expect(plainRow).toBeDefined();
      expect(plainRow?.getAttribute('data-has-meta')).toBeNull();
      expect(
        plainRow?.querySelector('[class*="archivedCardMeta"]')
          ?.childElementCount,
      ).toBe(0);

      const unopenableRow = byTitle('Archived unopenable PR');
      expect(unopenableRow).toBeDefined();
      expect(unopenableRow?.getAttribute('data-has-meta')).toBeNull();
      expect(
        unopenableRow?.querySelector('[class*="archivedCardMeta"]')
          ?.childElementCount,
      ).toBe(0);

      const openableRow = byTitle('Archived openable PR');
      expect(openableRow).toBeDefined();
      expect(openableRow?.getAttribute('data-has-meta')).toBe('true');
      expect(
        openableRow?.querySelector('[data-web-shell-pr-badge]'),
      ).not.toBeNull();
    } finally {
      archivedHost.remove();
    }
  });
});
