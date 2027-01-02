// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { fireEvent } from '@testing-library/react';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import {
  clickSidebarElement as click,
  createSidebarMocks,
  DAEMON_APPROVAL_MODES,
  flushSidebar,
  installSidebarDomShims,
  makeSidebarSession as makeSession,
  selectSidebarView,
  sidebarSessionPage,
  useResolvedWebShellSessions,
  useSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';
import { TOUCH_SIDEBAR_MEDIA_QUERY } from './use-touch-sidebar-actions';

const writeClipboardTextMock = vi.fn<(_text: string) => Promise<void>>();
const requestToastMock = vi.fn();

vi.mock('../../utils/clipboard', () => ({
  writeClipboardText: (text: string) => writeClipboardTextMock(text),
}));

vi.mock('../ToastHost', async () => {
  const actual =
    await vi.importActual<typeof import('../ToastHost')>('../ToastHost');
  return {
    ...actual,
    requestToast: (...args: unknown[]) => requestToastMock(...args),
  };
});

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
  loadSession,
} = mocks;

const sessionCatalogController = {
  refreshQueries: refreshSessionCatalogQueries,
  invalidateWorkspace: vi.fn(),
  refreshWorkspace: vi.fn(),
  renamed: vi.fn(),
  toggleSessionPinned: vi.fn(),
};

const secondaryCatalogByCwd = new Map<
  string,
  { pinned?: DaemonSessionSummary[]; archived?: DaemonSessionSummary[] }
>();

const useSessionCatalogQueries = vi.fn(
  (
    _client: unknown,
    queries: Array<{
      workspaceCwd: string;
      options?: { archiveState?: string; group?: string };
    }>,
  ) =>
    queries.map((query) => {
      const bucket = secondaryCatalogByCwd.get(query.workspaceCwd);
      const list =
        query.options?.archiveState === 'archived'
          ? (bucket?.archived ?? [])
          : query.options?.group === 'pinned'
            ? (bucket?.pinned ?? [])
            : [];
      return {
        page: { sessions: list },
        sessions: list,
        loading: false,
        error: undefined,
      };
    }),
);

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
  useSessionCatalogController: () => sessionCatalogController,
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
const { WebShellNavigationBoundary } = await import('../../navigation');
const { AutofixPrContext } = await import('../autofixPr/AutofixPrContext');
const { indexAutofixPrWatches } = await import('../../utils/autofixPrWatches');
const { WebShellSidebar } = await import('./WebShellSidebar');

installSidebarDomShims();

const FULL_FEATURES = [
  'session_organization',
  'session_export',
  'session_archive',
  'session_move_v1',
  'workspace_session_metadata',
  'workspace_qualified_rest_core',
  'standalone_sessions_v1',
];

const WORKSPACES = [
  { id: 'ws-primary', cwd: '/tmp/project', primary: true, trusted: true },
  { id: 'ws-other', cwd: '/tmp/other', primary: false, trusted: true },
  { id: 'ws-untrusted', cwd: '/tmp/untrusted', primary: false, trusted: false },
];

let root: Root | undefined;
let container: HTMLDivElement;
let portalRoot: HTMLDivElement;
let originalMatchMedia: typeof window.matchMedia;
const workspaceUpdateMeta = vi.fn();
const deleteStandaloneSessions = vi.fn();
const archiveStandaloneSessions = vi.fn();
const listWorkspaceSessionsPage = vi.fn();
const listStandaloneSessionsPage = vi.fn();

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

function makePointerEvent(type: string, pointerType: string): Event {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'pointerType', { value: pointerType });
  Object.defineProperty(event, 'pointerId', { value: 1 });
  Object.defineProperty(event, 'isPrimary', { value: true });
  return event;
}

function renderSidebar(
  props: Partial<React.ComponentProps<typeof WebShellSidebar>> = {},
  {
    navBasePath = '',
    enableNav = true,
    autofix = false,
  }: { navBasePath?: string; enableNav?: boolean; autofix?: boolean } = {},
): void {
  const sidebar = (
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
      onLoadSession={loadSession}
      onLoadStandaloneSession={vi.fn()}
      onStandaloneNotice={vi.fn()}
      onError={() => {}}
      {...props}
    />
  );
  const autofixLists = new Map([['', { available: true, watches: [] }]]);
  const withAutofix = autofix ? (
    <AutofixPrContext.Provider
      value={{
        watchIndex: indexAutofixPrWatches(
          autofixLists,
          new Map([['', '/tmp/project']]),
        ),
        lists: autofixLists,
        error: null,
        loaded: true,
        reload: vi.fn().mockResolvedValue(undefined),
        canStartInWorkspace: () => true,
        startInNewSession: vi.fn().mockResolvedValue(undefined),
        startInSession: vi.fn().mockResolvedValue(undefined),
        openWatch: vi.fn().mockResolvedValue(undefined),
      }}
    >
      {sidebar}
    </AutofixPrContext.Provider>
  ) : (
    sidebar
  );
  act(() => {
    root?.render(
      <div data-web-shell-root="">
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portalRoot}>
            {enableNav ? (
              <WebShellNavigationBoundary
                options={{ basePath: navBasePath }}
                externalTarget={{}}
              >
                {() => withAutofix}
              </WebShellNavigationBoundary>
            ) : (
              withAutofix
            )}
          </WebShellPortalRootContext.Provider>
        </I18nProvider>
      </div>,
    );
  });
}

function findRow(label: string, scope: ParentNode = container): HTMLElement {
  const row = Array.from(
    scope.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
  ).find((el) => el.textContent?.includes(label));
  if (!row) throw new Error(`Row "${label}" not found`);
  return row;
}

async function openDesktopMenu(
  label: string,
  scope: ParentNode = container,
): Promise<HTMLElement> {
  const existingMenu = portalRoot.querySelector<HTMLElement>('[role="menu"]');
  if (existingMenu) {
    await act(async () => {
      fireEvent.keyDown(existingMenu, { key: 'Escape' });
      await flushSidebar();
    });
  }
  const row = findRow(label, scope);
  const trigger = row.querySelector<HTMLButtonElement>(
    'button[aria-label="More actions"]',
  );
  if (!trigger) throw new Error(`More button missing for "${label}"`);
  await act(async () => {
    trigger.dispatchEvent(makePointerEvent('pointerdown', 'mouse'));
    trigger.dispatchEvent(makePointerEvent('pointerup', 'mouse'));
    click(trigger);
    await flushSidebar();
  });
  const menu = portalRoot.querySelector<HTMLElement>('[role="menu"]');
  if (!menu) throw new Error(`Desktop menu did not open for "${label}"`);
  return menu;
}

function readGroupOrder(rootEl: ParentNode, itemSelector: string): string[][] {
  return Array.from(rootEl.querySelectorAll('[role="group"]')).map((group) =>
    Array.from(group.querySelectorAll<HTMLElement>(itemSelector)).map(
      (item) => {
        const label = item.querySelector('span > span:first-child');
        return (label?.textContent ?? item.textContent ?? '').trim();
      },
    ),
  );
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  window.localStorage.clear();
  originalMatchMedia = window.matchMedia;
  setTouchMedia(false);
  window.history.replaceState(
    {},
    '',
    '/app/session/old?workspace=old&token=secret&extra=1#frag',
  );
  writeClipboardTextMock.mockReset().mockResolvedValue(undefined);
  requestToastMock.mockReset();
  workspaceUpdateMeta.mockReset().mockResolvedValue({ displayName: 'Renamed' });
  deleteStandaloneSessions.mockReset().mockResolvedValue({
    removed: ['twin'],
    notFound: [],
    errors: [],
    fileCleanupPending: [],
  });
  archiveStandaloneSessions.mockReset().mockResolvedValue({
    archived: ['twin'],
    alreadyArchived: [],
    notFound: [],
    errors: [],
  });
  listWorkspaceSessionsPage.mockReset().mockResolvedValue({ sessions: [] });
  listStandaloneSessionsPage.mockReset().mockResolvedValue({ sessions: [] });

  connection.sessionId = 'other-current';
  connection.workspaceCwd = '/tmp/project';
  connection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
  connection.capabilities = {
    qwenCodeVersion: '1.2.3',
    workspaceCwd: '/tmp/project',
    features: FULL_FEATURES,
    workspaces: WORKSPACES,
  } as typeof connection.capabilities;
  workspace.baseUrl = window.location.origin;
  workspace.capabilities = connection.capabilities;
  active.sessions = [];
  active.data = [];
  pinned.sessions = [];
  pinned.data = [];
  archived.sessions = [];
  archived.data = [];
  secondaryCatalogByCwd.clear();
  workspaceActions.listSessionGroups.mockResolvedValue({
    groups: [{ id: 'g-work', name: 'Work', color: 'green' }],
    colorOptions: ['red', 'orange', 'yellow', 'green', 'blue', 'purple'],
  });
  workspace.client = {
    ...workspace.client,
    listWorkspaceSessionsPage,
    listStandaloneSessionsPage,
    deleteStandaloneSessions,
    archiveStandaloneSessions,
    workspaceByCwd: (cwd: string) => ({
      listWorkspaceSessions: vi.fn().mockResolvedValue([]),
      updateSessionMetadata: (id: string, body: unknown) =>
        workspaceUpdateMeta(cwd, id, body),
      listSessionGroups: vi.fn().mockResolvedValue(
        cwd === '/tmp/other'
          ? {
              groups: [{ id: 'g-sec', name: 'SecGroup', color: 'blue' }],
              colorOptions: ['red', 'blue'],
            }
          : {
              groups: [
                {
                  id: 'g-other',
                  name: 'OtherWorkspaceGroup',
                  color: 'purple',
                },
              ],
              colorOptions: ['red', 'purple'],
            },
      ),
      updateSessionOrganization: vi.fn().mockResolvedValue({}),
      archiveSessions: vi.fn().mockResolvedValue({
        archived: [],
        alreadyArchived: [],
        notFound: [],
        errors: [],
      }),
      deleteSessions: vi.fn().mockResolvedValue({
        deleted: [],
        notFound: [],
        errors: [],
      }),
      gitStatus: vi.fn().mockResolvedValue({ branch: 'main' }),
    }),
  } as unknown as typeof workspace.client;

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
  vi.restoreAllMocks();
});

describe('WebShellSidebar session menu P0', () => {
  it('shares the exact 5-group ordering, group color indicator, disabled reasons and destructive variant across desktop and touch', async () => {
    const runningSession: DaemonSessionSummary = makeSession('s-full', {
      displayName: 'Full row',
      workspaceCwd: '/tmp/project',
      groupId: 'g-work',
      hasActivePrompt: true,
      hasRunningBackgroundTasks: true,
      prs: [
        {
          number: 42,
          url: 'https://github.com/QwenLM/qwen-code/pull/42',
          state: 'open',
        },
      ],
    });
    active.sessions = [runningSession];
    active.data = active.sessions;

    const touchListeners = new Set<(event: MediaQueryListEvent) => void>();
    const setTouchAndNotify = (matches: boolean) => {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: vi.fn((query: string) => ({
          matches: query === TOUCH_SIDEBAR_MEDIA_QUERY ? matches : false,
          media: query,
          addEventListener: (
            _: string,
            cb: (e: MediaQueryListEvent) => void,
          ) => {
            if (query === TOUCH_SIDEBAR_MEDIA_QUERY) touchListeners.add(cb);
          },
          removeEventListener: (
            _: string,
            cb: (e: MediaQueryListEvent) => void,
          ) => {
            touchListeners.delete(cb);
          },
          addListener: vi.fn(),
          removeListener: vi.fn(),
        })),
      });
      for (const cb of touchListeners) {
        cb({ matches } as MediaQueryListEvent);
      }
    };
    setTouchAndNotify(false);
    renderSidebar(
      { canOpenSplitView: true, onAddSessionToSplitView: vi.fn() },
      { navBasePath: '/app', autofix: true },
    );
    await act(async () => flushSidebar());

    const menu = await openDesktopMenu('Full row');
    const desktopGroups = readGroupOrder(menu, '[role="menuitem"]');
    expect(desktopGroups).toEqual([
      ['Copy session link', 'Add to Split View'],
      ['Rename', 'Pin', 'Group', 'Move to workspace…'],
      ['Bind PR', 'Watch and fix PR #42 in this session'],
      ['Session details', 'Export conversation record'],
      ['Archive', 'Delete'],
    ]);
    expect(menu.querySelectorAll('[role="separator"]')).toHaveLength(4);
    expect(
      menu.querySelector('[data-web-shell-action-trailing-color="green"]'),
    ).not.toBeNull();
    expect(menu.textContent).toContain('Work');
    expect(
      menu.querySelectorAll('[data-web-shell-action-disabled-reason]').length,
    ).toBeGreaterThanOrEqual(3);
    const deleteItem = Array.from(
      menu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((el) => el.textContent?.startsWith('Delete'));
    expect(deleteItem?.getAttribute('data-variant')).toBe('destructive');

    await act(async () => {
      fireEvent.keyDown(menu, { key: 'Escape' });
      setTouchAndNotify(true);
      await flushSidebar();
    });
    const touchTrigger = findRow('Full row').querySelector<HTMLButtonElement>(
      'button[aria-label="More actions"]',
    )!;
    await act(async () => {
      click(touchTrigger);
      await flushSidebar();
    });
    const sheet = portalRoot.querySelector(
      '[data-web-shell-session-action-sheet]',
    )!;
    // Touch embeds SessionDetailsContent above the list, so it omits the
    // desktop-only "Session details" menu item while keeping identical order.
    expect(readGroupOrder(sheet, 'button')).toEqual(
      desktopGroups.map((group) =>
        group.filter((label) => label !== 'Session details'),
      ),
    );
    expect(
      sheet.querySelector('[data-web-shell-action-trailing-color="green"]'),
    ).not.toBeNull();
    expect(
      sheet.querySelectorAll('[data-web-shell-action-disabled-reason]').length,
    ).toBeGreaterThanOrEqual(3);
  });

  it('respects inlineItems without duplicating menu entries and keeps hybrid touch trigger', async () => {
    active.sessions = [
      makeSession('s-1', {
        displayName: 'Inline row',
        workspaceCwd: '/tmp/project',
      }),
    ];
    active.data = active.sessions;
    renderSidebar({
      sessionActions: { inlineItems: ['pin', 'delete'] },
    });
    await act(async () => flushSidebar());
    const row = findRow('Inline row');
    expect(row.querySelector('button[aria-label="Pin"]')).not.toBeNull();
    expect(row.querySelector('button[aria-label="Delete"]')).not.toBeNull();

    const menu = await openDesktopMenu('Inline row');
    const labels = readGroupOrder(menu, '[role="menuitem"]').flat();
    expect(labels).not.toContain('Pin');
    expect(labels).not.toContain('Delete');
    expect(labels).toContain('Rename');

    const trigger = row.querySelector<HTMLButtonElement>(
      'button[aria-label="More actions"]',
    )!;
    await act(async () => {
      trigger.dispatchEvent(makePointerEvent('pointerdown', 'touch'));
      await flushSidebar();
    });
    expect(
      portalRoot.querySelector('[data-web-shell-session-action-sheet]'),
    ).not.toBeNull();
  });

  it('copies a clean deep link with success/error toast and hides copyLink when unreliable', async () => {
    active.sessions = [
      makeSession('a/b', {
        displayName: 'Copy target',
        workspaceCwd: '/tmp/project',
      }),
    ];
    active.data = active.sessions;
    renderSidebar({}, { navBasePath: '/app', enableNav: true });
    await act(async () => flushSidebar());

    const menu = await openDesktopMenu('Copy target');
    const copyItem = Array.from(
      menu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((el) => el.textContent?.includes('Copy session link'))!;
    await act(async () => {
      click(copyItem);
      await flushSidebar();
    });
    expect(writeClipboardTextMock).toHaveBeenCalledWith(
      `${window.location.origin}/app/session/a%2Fb?workspace=ws-primary`,
    );
    expect(requestToastMock).toHaveBeenCalledWith(
      'success',
      'Session link copied',
      expect.any(HTMLElement),
    );

    writeClipboardTextMock.mockRejectedValueOnce(new Error('denied'));
    const menu2 = await openDesktopMenu('Copy target');
    const copyItem2 = Array.from(
      menu2.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((el) => el.textContent?.includes('Copy session link'))!;
    await act(async () => {
      click(copyItem2);
      await flushSidebar();
    });
    expect(requestToastMock).toHaveBeenCalledWith(
      'error',
      'Failed to copy session link',
      expect.any(HTMLElement),
    );

    renderSidebar({}, { enableNav: false });
    await act(async () => flushSidebar());
    const noNavMenu = await openDesktopMenu('Copy target');
    expect(readGroupOrder(noNavMenu, '[role="menuitem"]').flat()).not.toContain(
      'Copy session link',
    );

    workspace.baseUrl = 'https://remote.example.com:4170';
    renderSidebar({}, { navBasePath: '/app', enableNav: true });
    await act(async () => flushSidebar());
    const remoteMenu = await openDesktopMenu('Copy target');
    expect(
      readGroupOrder(remoteMenu, '[role="menuitem"]').flat(),
    ).not.toContain('Copy session link');
  });

  it('keeps copyLink scoped to the locked workspace and uses unscoped links without a workspace catalog', async () => {
    // Locked workspace rejects cross-context live and other-workspace copyLink
    // while keeping locked-workspace copyLink; unlocked allows both.
    const lockedTestCaps = {
      qwenCodeVersion: '1.2.3',
      workspaceCwd: '/tmp/project',
      features: FULL_FEATURES,
      workspaces: [
        ...WORKSPACES,
        {
          id: 'ws-live',
          cwd: '/tmp/live',
          primary: false,
          trusted: true,
          kind: 'live' as const,
        },
      ],
    };
    connection.capabilities = lockedTestCaps as typeof connection.capabilities;
    workspace.capabilities = connection.capabilities;
    active.sessions = [
      makeSession('a/b', {
        displayName: 'Copy target',
        workspaceCwd: '/tmp/project',
      }),
      makeSession('live-1', {
        displayName: 'Live locked row',
        workspaceCwd: '/tmp/live',
        sourceType: 'qwen-live',
      }),
      makeSession('other-1', {
        displayName: 'Other workspace row',
        workspaceCwd: '/tmp/other',
      }),
    ];
    active.data = active.sessions;
    renderSidebar({}, { navBasePath: '/app', enableNav: true });
    await act(async () => flushSidebar());
    const unlockedLiveMenu = await openDesktopMenu('Live locked row');
    expect(
      readGroupOrder(unlockedLiveMenu, '[role="menuitem"]').flat(),
    ).toContain('Copy session link');
    const unlockedOtherMenu = await openDesktopMenu('Other workspace row');
    expect(
      readGroupOrder(unlockedOtherMenu, '[role="menuitem"]').flat(),
    ).toContain('Copy session link');

    renderSidebar(
      { lockedWorkspaceCwd: '/tmp/project' },
      { navBasePath: '/app', enableNav: true },
    );
    await act(async () => flushSidebar());
    const lockedPrimaryMenu = await openDesktopMenu('Copy target');
    expect(
      readGroupOrder(lockedPrimaryMenu, '[role="menuitem"]').flat(),
    ).toContain('Copy session link');
    const lockedLiveMenu = await openDesktopMenu('Live locked row');
    expect(
      readGroupOrder(lockedLiveMenu, '[role="menuitem"]').flat(),
    ).not.toContain('Copy session link');
    const lockedOtherMenu = await openDesktopMenu('Other workspace row');
    expect(
      readGroupOrder(lockedOtherMenu, '[role="menuitem"]').flat(),
    ).not.toContain('Copy session link');
    active.sessions = [active.sessions[0]!];
    active.data = active.sessions;

    // Single-workspace daemon without workspace catalog uses unscoped primary link.
    workspace.capabilities = {
      qwenCodeVersion: '1.2.3',
      workspaceCwd: '/tmp/project',
      features: FULL_FEATURES,
    } as typeof workspace.capabilities;
    connection.capabilities = workspace.capabilities;
    renderSidebar({}, { navBasePath: '/app', enableNav: true });
    await act(async () => flushSidebar());
    const singleMenu = await openDesktopMenu('Copy target');
    const singleCopy = Array.from(
      singleMenu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((el) => el.textContent?.includes('Copy session link'))!;
    await act(async () => {
      click(singleCopy);
      await flushSidebar();
    });
    expect(writeClipboardTextMock).toHaveBeenLastCalledWith(
      `${window.location.origin}/app/session/a%2Fb`,
    );
  });

  function setupRecentTwins() {
    connection.sessionId = 'twin';
    connection.workspaceCwd = '/tmp/project';
    connection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
    const primarySolo = makeSession('primary-solo', {
      displayName: 'Primary recent solo',
      workspaceCwd: '/tmp/project',
    });
    const primaryTreeStTwin = makeSession('st-tree-twin', {
      displayName: 'Primary active twin',
      workspaceCwd: '/tmp/project',
    });
    const primaryRecentCrossTwin = makeSession('cross-recent-twin', {
      displayName: 'Primary recent ambiguous',
      workspaceCwd: '/tmp/project',
    });
    const otherRecentCrossTwin = makeSession('cross-recent-twin', {
      displayName: 'Other recent ambiguous',
      workspaceCwd: '/tmp/other',
    });
    active.sessions = [primaryTreeStTwin, primarySolo];
    active.data = active.sessions;
    pinned.sessions = [
      makeSession('twin', {
        displayName: 'Primary pinned twin',
        workspaceCwd: '/tmp/project',
        isPinned: true,
      }),
    ];
    pinned.data = pinned.sessions;
    listWorkspaceSessionsPage.mockImplementation(async (cwd: string) => {
      if (cwd === '/tmp/other') {
        return {
          sessions: [
            makeSession('twin', {
              displayName: 'Secondary recent twin',
              workspaceCwd: '/tmp/other',
            }),
            otherRecentCrossTwin,
          ],
        };
      }
      return { sessions: [primarySolo, primaryRecentCrossTwin] };
    });
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: [
        {
          ...makeSession('twin', { displayName: 'Standalone twin' }),
          sourceType: 'standalone',
          context: { kind: 'standalone' },
        },
        {
          ...makeSession('st-tree-twin', {
            displayName: 'Standalone tree twin',
            updatedAt: '2020-01-01T00:00:00Z',
            createdAt: '2020-01-01T00:00:00Z',
            lastUserPromptAt: '2020-01-01T00:00:00Z',
          }),
          sourceType: 'standalone',
          context: { kind: 'standalone' },
        },
      ],
    });

    const renderWithSplit = () =>
      renderSidebar(
        { canOpenSplitView: true, onAddSessionToSplitView: vi.fn() },
        { navBasePath: '/app', enableNav: true },
      );
    return renderWithSplit;
  }

  const recentSelector = '[data-testid="recent-sessions"]';

  it('keeps Recent shortcuts and routes secondary links and rename to their workspace', async () => {
    const renderWithSplit = setupRecentTwins();
    connection.sessionId = 'primary-solo';
    renderWithSplit();
    await flushSidebar();
    const supplemental = container.querySelector(recentSelector)!;
    expect(supplemental.textContent).toContain('Secondary recent twin');
    expect(supplemental.textContent).not.toContain('Primary recent solo');
    expect(supplemental.textContent).not.toContain('Standalone twin');
    await selectSidebarView(container, 'Recent activity');
    connection.sessionId = 'twin';
    renderWithSplit();
    await vi.waitFor(() => {
      const text = container.querySelector(recentSelector)?.textContent ?? '';
      expect(text).toContain('Secondary recent twin');
      expect(text).toContain('Standalone twin');
    });
    const recentSection = container.querySelector(recentSelector)!;
    expect(container.querySelector('[data-sidebar-workspace]')).toBeNull();
    expect(
      container.querySelector('[data-testid="standalone-active-group"]'),
    ).toBeNull();

    // 1. Secondary twin in Recent: keeps shortcuts, omits ID-only split, copies ws-other link, renames inline in /tmp/other.
    const secondaryRow = findRow('Secondary recent twin', recentSection);
    expect(
      secondaryRow.querySelector('button[aria-label="Pin"]'),
    ).not.toBeNull();
    expect(
      secondaryRow.querySelector('button[aria-label="Archive"]'),
    ).not.toBeNull();
    const secMenu = await openDesktopMenu(
      'Secondary recent twin',
      recentSection,
    );
    const secLabels = readGroupOrder(secMenu, '[role="menuitem"]').flat();
    expect(secLabels).not.toContain('Add to Split View');
    expect(secLabels).not.toContain('Export conversation record');
    expect(secLabels).toEqual([
      'Copy session link',
      'Rename',
      'Pin',
      'Group',
      'Move to workspace…',
      'Bind PR',
      'Session details',
      'Archive',
      'Delete',
    ]);
    await act(async () => {
      click(
        Array.from(
          secMenu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
        ).find((el) => el.textContent?.includes('Copy session link'))!,
      );
      await flushSidebar();
    });
    expect(writeClipboardTextMock).toHaveBeenLastCalledWith(
      `${window.location.origin}/app/session/twin?workspace=ws-other`,
    );

    const secMenuForRename = await openDesktopMenu(
      'Secondary recent twin',
      recentSection,
    );
    await act(async () => {
      click(
        Array.from(
          secMenuForRename.querySelectorAll<HTMLElement>('[role="menuitem"]'),
        ).find((el) => el.textContent?.includes('Rename'))!,
      );
      await flushSidebar();
    });
    const renameInput = recentSection.querySelector<HTMLInputElement>('input');
    expect(renameInput).not.toBeNull();
    await act(async () => {
      fireEvent.change(renameInput!, {
        target: { value: 'Renamed secondary' },
      });
      fireEvent.submit(renameInput!.closest('form')!);
      await flushSidebar();
    });
    expect(workspaceUpdateMeta).toHaveBeenCalledWith('/tmp/other', 'twin', {
      displayName: 'Renamed secondary',
    });
  });

  it('offers Split View only for unambiguous primary rows and mounts one Recent rename input', async () => {
    const renderWithSplit = setupRecentTwins();
    renderWithSplit();
    await flushSidebar();
    await selectSidebarView(container, 'Recent activity');
    const recentSection = container.querySelector(recentSelector)!;
    const primaryRecentMenu = await openDesktopMenu(
      'Primary recent solo',
      recentSection,
    );
    expect(
      readGroupOrder(primaryRecentMenu, '[role="menuitem"]').flat(),
    ).toContain('Add to Split View');
    const primaryAmbiguousMenu = await openDesktopMenu(
      'Primary recent ambiguous',
      recentSection,
    );
    expect(
      readGroupOrder(primaryAmbiguousMenu, '[role="menuitem"]').flat(),
    ).not.toContain('Add to Split View');

    // Starting inline rename from Recent mounts exactly one input inside Recent.
    const primaryRecentRenameMenu = await openDesktopMenu(
      'Primary recent solo',
      recentSection,
    );
    await act(async () => {
      click(
        Array.from(
          primaryRecentRenameMenu.querySelectorAll<HTMLElement>(
            '[role="menuitem"]',
          ),
        ).find((el) => el.textContent?.includes('Rename'))!,
      );
      await flushSidebar();
    });
    expect(container.querySelectorAll('input')).toHaveLength(1);
    expect(recentSection.querySelectorAll('input')).toHaveLength(1);
    await act(async () => {
      fireEvent.keyDown(recentSection.querySelector('input')!, {
        key: 'Escape',
      });
      await flushSidebar();
    });

    await selectSidebarView(container, 'Workspace');
    // Primary Project tree row colliding with standalone 'twin' must also hide Split View (R1-3).
    const projectTreeTwinMenu = await openDesktopMenu('Primary active twin');
    expect(
      readGroupOrder(projectTreeTwinMenu, '[role="menuitem"]').flat(),
    ).not.toContain('Add to Split View');
    const projectTreeSoloMenu = await openDesktopMenu('Primary recent solo');
    expect(
      readGroupOrder(projectTreeSoloMenu, '[role="menuitem"]').flat(),
    ).toContain('Add to Split View');
  });

  it('isolates standalone current status and archive availability across contexts', async () => {
    const renderWithSplit = setupRecentTwins();
    renderWithSplit();
    await flushSidebar();
    const standaloneGroup = container.querySelector(
      '[data-testid="standalone-active-group"]',
    )!;
    expect(
      findRow('Standalone twin', standaloneGroup).getAttribute('aria-current'),
    ).toBeNull();
    const stGroupMenuWhileWs = await openDesktopMenu(
      'Standalone twin',
      standaloneGroup,
    );
    const stGroupArchiveWhileWs = Array.from(
      stGroupMenuWhileWs.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((el) => el.textContent?.startsWith('Archive'))!;
    expect(stGroupArchiveWhileWs.getAttribute('data-disabled')).toBeNull();

    connection.sessionContext = { kind: 'standalone' };
    renderWithSplit();
    await flushSidebar();
    const standaloneGroupNow = container.querySelector(
      '[data-testid="standalone-active-group"]',
    )!;
    expect(
      findRow('Standalone twin', standaloneGroupNow).getAttribute(
        'aria-current',
      ),
    ).toBe('page');
    const stGroupMenuWhileSt = await openDesktopMenu(
      'Standalone twin',
      standaloneGroupNow,
    );
    const stGroupArchiveWhileSt = Array.from(
      stGroupMenuWhileSt.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((el) => el.textContent?.startsWith('Archive'))!;
    expect(stGroupArchiveWhileSt.getAttribute('data-disabled')).not.toBeNull();
    await act(async () => {
      fireEvent.keyDown(stGroupMenuWhileSt, { key: 'Escape' });
    });
    await selectSidebarView(container, 'Recent activity');
    expect(
      findRow(
        'Standalone twin',
        container.querySelector(recentSelector)!,
      ).getAttribute('aria-current'),
    ).toBe('page');

    connection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
    renderWithSplit();
    await flushSidebar();

    const recentSectionAfter = container.querySelector(recentSelector)!;
    const standaloneRow = findRow('Standalone twin', recentSectionAfter);
    expect(standaloneRow.getAttribute('aria-current')).toBeNull();
    const stMenu = await openDesktopMenu('Standalone twin', recentSectionAfter);
    const stLabels = readGroupOrder(stMenu, '[role="menuitem"]').flat();
    expect(stLabels).toEqual([
      'Copy session link',
      'Rename',
      'Session details',
      'Export conversation record',
      'Archive',
      'Delete',
    ]);
    await act(async () => {
      click(
        Array.from(
          stMenu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
        ).find((el) => el.textContent?.includes('Copy session link'))!,
      );
      await flushSidebar();
    });
    expect(writeClipboardTextMock).toHaveBeenLastCalledWith(
      `${window.location.origin}/app/session/twin?context=standalone`,
    );
  });

  it('keeps the other Split View collision after deletion until standalone unmounts', async () => {
    const renderWithSplit = setupRecentTwins();
    renderWithSplit();
    await flushSidebar();
    await selectSidebarView(container, 'Recent activity');
    const stMenuDel = await openDesktopMenu(
      'Standalone twin',
      container.querySelector(recentSelector)!,
    );
    await act(async () => {
      click(
        Array.from(
          stMenuDel.querySelectorAll<HTMLElement>('[role="menuitem"]'),
        ).find((el) => el.textContent?.startsWith('Delete'))!,
      );
      await flushSidebar();
    });
    const confirmDelete = Array.from(
      portalRoot.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) => btn.textContent?.trim() === 'Delete');
    expect(confirmDelete).toBeDefined();
    await act(async () => {
      click(confirmDelete!);
      await flushSidebar();
    });
    expect(deleteStandaloneSessions).toHaveBeenCalledWith(['twin']);

    // R2-1: the collision latch must release when the standalone section
    // unmounts — clearing standaloneSessionIds lets the primary tree row regain
    // Split View. Deleting the unmount cleanup would keep the twin colliding.
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: [
        {
          ...makeSession('st-tree-twin', {
            displayName: 'Standalone tree twin',
            updatedAt: '2020-01-01T00:00:00Z',
            createdAt: '2020-01-01T00:00:00Z',
            lastUserPromptAt: '2020-01-01T00:00:00Z',
          }),
          sourceType: 'standalone',
          context: { kind: 'standalone' },
        },
      ],
    });
    await selectSidebarView(container, 'Workspace');
    const collidedTwinMenu = await openDesktopMenu('Primary active twin');
    expect(
      readGroupOrder(collidedTwinMenu, '[role="menuitem"]').flat(),
    ).not.toContain('Add to Split View');
    renderSidebar(
      {
        canOpenSplitView: true,
        onAddSessionToSplitView: vi.fn(),
        onLoadStandaloneSession: undefined,
      },
      { navBasePath: '/app', enableNav: true },
    );
    await act(async () => flushSidebar());
    const releasedTwinMenu = await openDesktopMenu('Primary active twin');
    expect(
      readGroupOrder(releasedTwinMenu, '[role="menuitem"]').flat(),
    ).toContain('Add to Split View');
  }, 15_000);

  it('hides ID-only split on non-Recent secondary rows colliding with primary and emits context=live for live workspaces', async () => {
    const liveCapabilities = {
      qwenCodeVersion: '1.2.3',
      workspaceCwd: '/tmp/project',
      features: FULL_FEATURES,
      workspaces: [
        ...WORKSPACES,
        {
          id: 'ws-live',
          cwd: '/tmp/live',
          primary: false,
          trusted: true,
          kind: 'live' as const,
        },
      ],
    };
    connection.capabilities =
      liveCapabilities as typeof connection.capabilities;
    workspace.capabilities = connection.capabilities;
    active.sessions = [
      makeSession('shared-id', {
        displayName: 'Primary shared',
        workspaceCwd: '/tmp/project',
      }),
      makeSession('live-chat', {
        displayName: 'Live workspace chat',
        workspaceCwd: '/tmp/live',
      }),
      makeSession('live-stray', {
        displayName: 'Live stray in primary',
        workspaceCwd: '/tmp/project',
        sourceType: 'qwen-live',
      }),
    ];
    active.data = active.sessions;
    workspace.client = {
      ...workspace.client,
      workspaceByCwd: (cwd: string) => ({
        listWorkspaceSessions: vi.fn().mockResolvedValue(
          cwd === '/tmp/other'
            ? [
                makeSession('shared-id', {
                  displayName: 'Secondary shared',
                  workspaceCwd: '/tmp/other',
                }),
                makeSession('sec-unique', {
                  displayName: 'Secondary unique',
                  workspaceCwd: '/tmp/other',
                }),
              ]
            : cwd === '/tmp/untrusted'
              ? [
                  makeSession('u-1', {
                    displayName: 'Untrusted row',
                    workspaceCwd: '/tmp/untrusted',
                  }),
                ]
              : [],
        ),
        listSessionGroups: vi
          .fn()
          .mockResolvedValue({ groups: [], colorOptions: [] }),
        updateSessionMetadata: workspaceUpdateMeta,
        updateSessionOrganization: vi.fn().mockResolvedValue({}),
        archiveSessions: vi.fn().mockResolvedValue({
          archived: [],
          alreadyArchived: [],
          notFound: [],
          errors: [],
        }),
        deleteSessions: vi.fn().mockResolvedValue({
          deleted: [],
          notFound: [],
          errors: [],
        }),
        gitStatus: vi.fn().mockResolvedValue({ branch: 'main' }),
      }),
    } as unknown as typeof workspace.client;

    renderSidebar(
      { canOpenSplitView: true, onAddSessionToSplitView: vi.fn() },
      { navBasePath: '/app', enableNav: true },
    );
    await vi.waitFor(() => {
      expect(container.textContent).toContain('Secondary shared');
      expect(container.textContent).toContain('Secondary unique');
      expect(container.textContent).toContain('Live workspace chat');
      expect(container.textContent).toContain('Untrusted row');
    });

    const untrustedLabel = Array.from(
      container.querySelectorAll<HTMLElement>('[data-web-shell-session-title]'),
    ).find((el) => el.textContent?.includes('Untrusted row'));
    expect(untrustedLabel).toBeDefined();
    expect(
      untrustedLabel?.parentElement?.querySelector(
        'button[aria-label="More actions"]',
      ),
    ).toBeNull();

    const collidingMenu = await openDesktopMenu('Secondary shared');
    expect(
      readGroupOrder(collidingMenu, '[role="menuitem"]').flat(),
    ).not.toContain('Add to Split View');

    const uniqueMenu = await openDesktopMenu('Secondary unique');
    expect(readGroupOrder(uniqueMenu, '[role="menuitem"]').flat()).toContain(
      'Add to Split View',
    );

    const liveMenu = await openDesktopMenu('Live workspace chat');
    await act(async () => {
      click(
        Array.from(
          liveMenu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
        ).find((el) => el.textContent?.includes('Copy session link'))!,
      );
      await flushSidebar();
    });
    expect(writeClipboardTextMock).toHaveBeenLastCalledWith(
      `${window.location.origin}/app/session/live-chat?context=live`,
    );

    // A qwen-live session outside the resolved live workspace must not emit
    // ?context=live (opening it would route to /tmp/live instead of /tmp/project).
    const strayLiveMenu = await openDesktopMenu('Live stray in primary');
    expect(
      readGroupOrder(strayLiveMenu, '[role="menuitem"]').flat(),
    ).not.toContain('Copy session link');

    // Ambiguous live runtimes (>1 kind:'live' workspaces) must also hide copyLink
    // because resolveLiveSessionWorkspaceCwd rejects opening ?context=live.
    const multiLiveCapabilities = {
      ...liveCapabilities,
      workspaces: [
        ...liveCapabilities.workspaces,
        {
          id: 'ws-live-2',
          cwd: '/tmp/live-2',
          primary: false,
          trusted: true,
          kind: 'live' as const,
        },
      ],
    };
    connection.capabilities =
      multiLiveCapabilities as typeof connection.capabilities;
    workspace.capabilities = connection.capabilities;
    renderSidebar(
      { canOpenSplitView: true, onAddSessionToSplitView: vi.fn() },
      { navBasePath: '/app', enableNav: true },
    );
    await act(async () => flushSidebar());
    const multiLiveMenu = await openDesktopMenu('Live workspace chat');
    expect(
      readGroupOrder(multiLiveMenu, '[role="menuitem"]').flat(),
    ).not.toContain('Copy session link');
  });

  it('isolates standalone row busy state from primary workspace and scopes touch group picker to target workspace', async () => {
    let resolveArchive!: (value: boolean) => void;
    active.archiveSession.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          resolveArchive = resolve;
        }),
    );
    active.sessions = [
      makeSession('twin-busy', {
        displayName: 'Primary twin busy',
        workspaceCwd: '/tmp/project',
      }),
    ];
    active.data = active.sessions;
    listWorkspaceSessionsPage.mockImplementation(async (cwd: string) =>
      cwd === '/tmp/other'
        ? {
            sessions: [
              makeSession('sec-group-row', {
                displayName: 'Secondary touch group',
                workspaceCwd: '/tmp/other',
                groupId: 'g-sec',
              }),
            ],
          }
        : { sessions: [] },
    );
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: [
        {
          ...makeSession('twin-busy', { displayName: 'Standalone twin idle' }),
          sourceType: 'standalone',
          context: { kind: 'standalone' },
        },
      ],
    });

    renderSidebar({}, { navBasePath: '/app', enableNav: true });
    await vi.waitFor(() => {
      expect(container.textContent).toContain('Standalone twin idle');
    });

    // Make primary 'twin-busy' busy by starting an archive that stays pending.
    const primaryMenu = await openDesktopMenu('Primary twin busy');
    await act(async () => {
      click(
        Array.from(
          primaryMenu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
        ).find((el) => el.textContent?.startsWith('Archive'))!,
      );
      await flushSidebar();
    });
    expect(findRow('Primary twin busy').className).toContain('busySession');
    expect(findRow('Standalone twin idle').className).not.toContain(
      'busySession',
    );
    // Standalone menu items must stay enabled during an unrelated primary-workspace archive (R1-8 4/6).
    const stGroup = container.querySelector(
      '[data-testid="standalone-active-group"]',
    )!;
    const stIdleMenu = await openDesktopMenu('Standalone twin idle', stGroup);
    for (const label of ['Rename', 'Archive', 'Delete']) {
      const item = Array.from(
        stIdleMenu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ).find((el) => el.textContent?.startsWith(label))!;
      expect(item.getAttribute('data-disabled')).toBeNull();
    }
    await act(async () => {
      resolveArchive(true);
      await flushSidebar();
    });

    // Single-flight standalone mutation disables sibling standalone row actions without marking sibling row busy (R1-4).
    let resolveStArchive!: (value: {
      archived: string[];
      alreadyArchived: string[];
      notFound: string[];
      errors: [];
    }) => void;
    archiveStandaloneSessions.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStArchive = resolve;
        }),
    );
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: [
        {
          ...makeSession('st-a', { displayName: 'Standalone A' }),
          sourceType: 'standalone',
          context: { kind: 'standalone' },
        },
        {
          ...makeSession('st-b', { displayName: 'Standalone B' }),
          sourceType: 'standalone',
          context: { kind: 'standalone' },
        },
      ],
    });
    act(() => {
      root?.unmount();
    });
    root = createRoot(container);
    renderSidebar({}, { navBasePath: '/app', enableNav: true });
    await vi.waitFor(() => {
      expect(container.textContent).toContain('Standalone B');
    });
    const stGroupTwo = container.querySelector(
      '[data-testid="standalone-active-group"]',
    )!;
    const stAMenu = await openDesktopMenu('Standalone A', stGroupTwo);
    await act(async () => {
      click(
        Array.from(
          stAMenu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
        ).find((el) => el.textContent?.startsWith('Archive'))!,
      );
      await flushSidebar();
    });
    expect(findRow('Standalone A', stGroupTwo).className).toContain(
      'busySession',
    );
    expect(findRow('Standalone B', stGroupTwo).className).not.toContain(
      'busySession',
    );
    const stBMenu = await openDesktopMenu('Standalone B', stGroupTwo);
    for (const label of ['Rename', 'Export', 'Archive', 'Delete']) {
      const item = Array.from(
        stBMenu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ).find((el) => el.textContent?.startsWith(label))!;
      expect(item.getAttribute('data-disabled')).not.toBeNull();
      expect(item.textContent).toContain('Action in progress');
    }
    await act(async () => {
      resolveStArchive({
        archived: ['st-a'],
        alreadyArchived: [],
        notFound: [],
        errors: [],
      });
      await flushSidebar();
    });

    // Pinned secondary session that does NOT collide with primary keeps Add to Split View;
    // colliding pinned secondary session hides it (R1-1 + R1-9 3/3).
    pinned.sessions = [
      makeSession('prim-pin-twin', {
        displayName: 'Primary pinned twin',
        workspaceCwd: '/tmp/project',
        isPinned: true,
      }),
    ];
    pinned.data = pinned.sessions;
    secondaryCatalogByCwd.set('/tmp/other', {
      pinned: [
        makeSession('sec-pin-solo', {
          displayName: 'Secondary pinned solo',
          workspaceCwd: '/tmp/other',
          isPinned: true,
        }),
        makeSession('prim-pin-twin', {
          displayName: 'Secondary pinned colliding',
          workspaceCwd: '/tmp/other',
          isPinned: true,
        }),
      ],
    });
    renderSidebar(
      { canOpenSplitView: true, onAddSessionToSplitView: vi.fn() },
      { navBasePath: '/app', enableNav: true },
    );
    await act(async () => flushSidebar());
    const secPinnedSoloMenu = await openDesktopMenu('Secondary pinned solo');
    expect(
      readGroupOrder(secPinnedSoloMenu, '[role="menuitem"]').flat(),
    ).toContain('Add to Split View');
    const secPinnedCollidingMenu = await openDesktopMenu(
      'Secondary pinned colliding',
    );
    expect(
      readGroupOrder(secPinnedCollidingMenu, '[role="menuitem"]').flat(),
    ).not.toContain('Add to Split View');
    pinned.sessions = [];
    pinned.data = [];
    secondaryCatalogByCwd.clear();

    // On touch, a delayed primary group reload settling while the secondary
    // action sheet is open must not clobber the secondary workspace's groups.
    let resolvePrimaryGroups!: (value: {
      groups: Array<{ id: string; name: string; color: string }>;
      colorOptions: string[];
    }) => void;
    workspaceActions.listSessionGroups.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePrimaryGroups = resolve;
        }),
    );
    act(() => {
      root?.unmount();
    });
    root = createRoot(container);
    setTouchMedia(true);
    renderSidebar({}, { navBasePath: '/app', enableNav: true });
    await vi.waitFor(() => {
      expect(container.textContent).toContain('Secondary touch group');
    });
    const recentSection = container.querySelector(
      '[data-testid="recent-sessions"]',
    )!;
    const touchTrigger = findRow(
      'Secondary touch group',
      recentSection,
    ).querySelector<HTMLButtonElement>('button[aria-label="More actions"]')!;
    await act(async () => {
      click(touchTrigger);
      await flushSidebar();
    });
    const sheet = portalRoot.querySelector(
      '[data-web-shell-session-action-sheet]',
    )!;
    const groupBtn = Array.from(
      sheet.querySelectorAll<HTMLButtonElement>('button'),
    ).find((el) => el.textContent?.includes('Group'))!;
    await act(async () => {
      click(groupBtn);
      await flushSidebar();
    });
    expect(sheet.textContent).toContain('SecGroup');
    await act(async () => {
      resolvePrimaryGroups({
        groups: [{ id: 'g-work', name: 'Work', color: 'green' }],
        colorOptions: ['red', 'green'],
      });
      await flushSidebar();
    });
    expect(sheet.textContent).toContain('SecGroup');
    expect(sheet.textContent).not.toContain('Work');

    // R2-2: closing the sheet must release the latch so a later primary group
    // reload commits menuGroups (moving it off the secondary workspace). A
    // sticky ref would keep skipping every reload, leaving the secondary
    // catalog pinned and the primary picker stale for the sidebar's lifetime.
    const closeSheet = sheet.querySelector<HTMLButtonElement>(
      'button[aria-label="close"]',
    )!;
    await act(async () => {
      click(closeSheet);
      await flushSidebar();
    });
    workspaceActions.listSessionGroups.mockResolvedValue({
      groups: [
        { id: 'g-updated', name: 'UpdatedPrimaryGroup', color: 'green' },
      ],
      colorOptions: ['red', 'green'],
    });
    renderSidebar({}, { navBasePath: '/app', enableNav: true });
    await act(async () => flushSidebar());
    const recentAfterReload = container.querySelector(
      '[data-testid="recent-sessions"]',
    )!;
    const reopenTrigger = findRow(
      'Secondary touch group',
      recentAfterReload,
    ).querySelector<HTMLButtonElement>('button[aria-label="More actions"]')!;
    await act(async () => {
      click(reopenTrigger);
      await flushSidebar();
    });
    const reopenedSheet = portalRoot.querySelector(
      '[data-web-shell-session-action-sheet]',
    )!;
    const reopenedGroupItem = Array.from(
      reopenedSheet.querySelectorAll<HTMLButtonElement>('button'),
    ).find((el) => el.textContent?.includes('Group'))!;
    expect(reopenedGroupItem.textContent).not.toContain('SecGroup');
  });

  it('offers Split View for scheduled task rows on desktop and touch while keeping ID-collision guards', async () => {
    // A bound task row is only reachable with source metadata off: the sidebar's
    // own catalog read is the `default` source, which excludes scheduled_task.
    const taskCapabilities = {
      qwenCodeVersion: '1.2.3',
      workspaceCwd: '/tmp/project',
      features: FULL_FEATURES.filter(
        (feature) => feature !== 'session_source_metadata',
      ),
      workspaces: WORKSPACES,
    };
    connection.capabilities =
      taskCapabilities as typeof connection.capabilities;
    workspace.capabilities = connection.capabilities;
    active.sessions = [
      makeSession('task-primary', {
        displayName: 'Task primary',
        workspaceCwd: '/tmp/project',
        sourceType: 'scheduled_task',
      }),
      makeSession('shared-task', {
        displayName: 'Task shared primary',
        workspaceCwd: '/tmp/project',
        sourceType: 'scheduled_task',
      }),
      makeSession('side-1', {
        displayName: 'Side task row',
        workspaceCwd: '/tmp/project',
        sourceType: 'side_task',
      }),
    ];
    active.data = active.sessions;
    workspace.client = {
      ...workspace.client,
      workspaceByCwd: (cwd: string) => ({
        listWorkspaceSessions: vi.fn().mockResolvedValue(
          cwd === '/tmp/other'
            ? [
                makeSession('shared-task', {
                  displayName: 'Task shared secondary',
                  workspaceCwd: '/tmp/other',
                  sourceType: 'scheduled_task',
                }),
                makeSession('task-sec', {
                  displayName: 'Task secondary unique',
                  workspaceCwd: '/tmp/other',
                  sourceType: 'scheduled_task',
                }),
              ]
            : [],
        ),
        listSessionGroups: vi
          .fn()
          .mockResolvedValue({ groups: [], colorOptions: [] }),
        updateSessionMetadata: workspaceUpdateMeta,
        updateSessionOrganization: vi.fn().mockResolvedValue({}),
        archiveSessions: vi.fn().mockResolvedValue({
          archived: [],
          alreadyArchived: [],
          notFound: [],
          errors: [],
        }),
        deleteSessions: vi.fn().mockResolvedValue({
          deleted: [],
          notFound: [],
          errors: [],
        }),
        gitStatus: vi.fn().mockResolvedValue({ branch: 'main' }),
      }),
    } as unknown as typeof workspace.client;

    const onAddSessionToSplitView = vi.fn();
    renderSidebar(
      { canOpenSplitView: true, onAddSessionToSplitView },
      { navBasePath: '/app', enableNav: true },
    );
    await vi.waitFor(() => {
      expect(container.textContent).toContain('Task primary');
      expect(container.textContent).toContain('Side task row');
      expect(container.textContent).toContain('Task shared secondary');
      expect(container.textContent).toContain('Task secondary unique');
    });

    const taskMenu = await openDesktopMenu('Task primary');
    expect(readGroupOrder(taskMenu, '[role="menuitem"]').flat()).toContain(
      'Add to Split View',
    );
    await act(async () => {
      click(
        Array.from(
          taskMenu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
        ).find((el) => el.textContent?.includes('Add to Split View'))!,
      );
      await flushSidebar();
    });
    expect(onAddSessionToSplitView).toHaveBeenCalledExactlyOnceWith(
      'task-primary',
    );

    // Widening the predicate must not admit other non-default sources.
    const sideMenu = await openDesktopMenu('Side task row');
    expect(readGroupOrder(sideMenu, '[role="menuitem"]').flat()).not.toContain(
      'Add to Split View',
    );

    const collidingTaskMenu = await openDesktopMenu('Task shared secondary');
    expect(
      readGroupOrder(collidingTaskMenu, '[role="menuitem"]').flat(),
    ).not.toContain('Add to Split View');

    const uniqueTaskMenu = await openDesktopMenu('Task secondary unique');
    expect(
      readGroupOrder(uniqueTaskMenu, '[role="menuitem"]').flat(),
    ).toContain('Add to Split View');

    // The touch hook samples matchMedia once on mount, so a touch device is a
    // fresh mount — the same split the WebKit probe uses per pointer mode.
    act(() => {
      root?.unmount();
    });
    root = createRoot(container);
    setTouchMedia(true);
    renderSidebar(
      { canOpenSplitView: true, onAddSessionToSplitView },
      { navBasePath: '/app', enableNav: true },
    );
    await act(async () => flushSidebar());
    const touchTrigger = findRow(
      'Task primary',
    ).querySelector<HTMLButtonElement>('button[aria-label="More actions"]')!;
    await act(async () => {
      click(touchTrigger);
      await flushSidebar();
    });
    const sheet = portalRoot.querySelector(
      '[data-web-shell-session-action-sheet]',
    )!;
    expect(readGroupOrder(sheet, 'button').flat()).toContain(
      'Add to Split View',
    );
    await act(async () => {
      click(
        Array.from(sheet.querySelectorAll<HTMLButtonElement>('button')).find(
          (el) => el.textContent?.includes('Add to Split View'),
        )!,
      );
      await flushSidebar();
    });
    expect(onAddSessionToSplitView).toHaveBeenLastCalledWith('task-primary');

    const touchSideTrigger = findRow(
      'Side task row',
    ).querySelector<HTMLButtonElement>('button[aria-label="More actions"]')!;
    await act(async () => {
      click(touchSideTrigger);
      await flushSidebar();
    });
    const sideSheet = portalRoot.querySelector(
      '[data-web-shell-session-action-sheet]',
    )!;
    expect(readGroupOrder(sideSheet, 'button').flat()).not.toContain(
      'Add to Split View',
    );
  });
});
