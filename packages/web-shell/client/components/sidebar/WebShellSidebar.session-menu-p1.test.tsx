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
  sidebarSessionPage,
  useResolvedWebShellSessions,
  useSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';
import { TOUCH_SIDEBAR_MEDIA_QUERY } from './use-touch-sidebar-actions';

const mocks = createSidebarMocks({
  colorOptions: ['red', 'green', 'blue'],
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
  {
    active?: DaemonSessionSummary[];
    pinned?: DaemonSessionSummary[];
    archived?: DaemonSessionSummary[];
  }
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
            : (bucket?.active ?? []);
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
  ) => {
    const base = useSidebarSessionCatalogQuery(client, query, options);
    const bucket = secondaryCatalogByCwd.get(query.workspaceCwd);
    if (bucket && options.enabled !== false) {
      return {
        ...base,
        sessions: bucket.active ?? [],
        loading: false,
        error: undefined,
      };
    }
    return base;
  },
  useSessionCatalogQueries,
}));

vi.mock('../../live/live-presence', () => ({
  useLivePresence: () => null,
}));

const { I18nProvider } = await import('../../i18n');
const { WebShellPortalRootContext } = await import('../../portalRoot');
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
  'session_title_history',
];

let root: Root;
let container: HTMLDivElement;
let portalRoot: HTMLDivElement;
let originalMatchMedia: typeof window.matchMedia;
let startInSession: ReturnType<typeof vi.fn>;
let openWatch: ReturnType<typeof vi.fn>;
let listStandaloneSessionsPage: ReturnType<typeof vi.fn>;
let updateStandaloneSessionMetadata: ReturnType<typeof vi.fn>;
let unarchiveStandaloneSessions: ReturnType<typeof vi.fn>;

function setTouchMode(matches: boolean): void {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn((query: string) => ({
      matches: query === TOUCH_SIDEBAR_MEDIA_QUERY ? matches : false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
    })),
  });
}

function makeAutofixCtx() {
  const lists = new Map([['', { available: true, watches: [] }]]);
  return {
    watchIndex: indexAutofixPrWatches(lists, new Map([['', '/tmp/project']])),
    lists,
    error: null,
    loaded: true,
    reload: vi.fn().mockResolvedValue(undefined),
    canStartInWorkspace: () => true,
    startInNewSession: vi.fn().mockResolvedValue(undefined),
    startInSession,
    openWatch,
  };
}

function renderSidebar(
  props: Partial<React.ComponentProps<typeof WebShellSidebar>> = {},
  options: { autofix?: boolean } = {},
) {
  const sidebar = (
    <WebShellSidebar
      collapsed={false}
      onCollapsedChange={() => {}}
      onOpenSettings={() => {}}
      onOpenDaemonStatus={() => {}}
      onOpenScheduledTasks={() => {}}
      onOpenPrWatches={() => {}}
      onOpenGoals={() => {}}
      onOpenSessions={() => {}}
      onOpenSplitView={() => {}}
      onNewSession={() => false}
      onLoadSession={loadSession}
      onError={() => {}}
      onLoadStandaloneSession={async () => {}}
      onStandaloneNotice={() => {}}
      {...props}
    />
  );
  act(() => {
    root.render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portalRoot}>
          {options.autofix ? (
            <AutofixPrContext.Provider value={makeAutofixCtx()}>
              {sidebar}
            </AutofixPrContext.Provider>
          ) : (
            sidebar
          )}
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    );
  });
}

function findRow(title: string, scope: ParentNode = container): HTMLElement {
  const row = Array.from(
    scope.querySelectorAll<HTMLElement>('[role="button"]'),
  ).find((el) => el.textContent?.includes(title));
  if (!row) throw new Error(`Row not found: ${title}`);
  return row;
}

async function openDesktopMenu(
  title: string,
  scope: ParentNode = container,
): Promise<HTMLElement> {
  const trigger = findRow(title, scope).querySelector<HTMLButtonElement>(
    'button[aria-label="More actions"]',
  )!;
  expect(trigger).not.toBeNull();
  await act(async () => {
    trigger.focus();
    fireEvent.pointerDown(trigger, { button: 0, pointerType: 'mouse' });
    fireEvent.click(trigger);
    await flushSidebar();
  });
  const menu = portalRoot.querySelector<HTMLElement>('[role="menu"]');
  expect(menu).not.toBeNull();
  return menu!;
}

beforeEach(() => {
  window.localStorage.clear();
  originalMatchMedia = window.matchMedia;
  setTouchMode(false);
  container = document.createElement('div');
  portalRoot = document.createElement('div');
  document.body.append(container, portalRoot);
  root = createRoot(container);
  startInSession = vi.fn().mockResolvedValue(undefined);
  openWatch = vi.fn().mockResolvedValue(undefined);
  listStandaloneSessionsPage = vi.fn().mockResolvedValue({ sessions: [] });
  updateStandaloneSessionMetadata = vi.fn().mockResolvedValue(undefined);
  unarchiveStandaloneSessions = vi
    .fn()
    .mockResolvedValue({ unarchived: [], errors: [] });
  secondaryCatalogByCwd.clear();

  const caps = {
    qwenCodeVersion: '0.29.10',
    features: FULL_FEATURES,
    workspaces: [
      { id: 'ws-primary', cwd: '/tmp/project', primary: true, trusted: true },
      { id: 'ws-other', cwd: '/tmp/other', primary: false, trusted: true },
    ],
  };
  connection.sessionId = 'sess-current';
  connection.workspaceCwd = '/tmp/project';
  connection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
  connection.capabilities = caps;
  workspace.capabilities = caps;
  workspace.client.listStandaloneSessionsPage = listStandaloneSessionsPage;
  workspace.client.updateStandaloneSessionMetadata =
    updateStandaloneSessionMetadata;
  workspace.client.unarchiveStandaloneSessions = unarchiveStandaloneSessions;
  workspace.client.listWorkspaceSessionsPage = vi
    .fn()
    .mockResolvedValue({ sessions: [] });
  workspaceActions.listSessionGroups.mockResolvedValue({
    groups: [],
    colorOptions: ['red', 'green', 'blue'],
  });
  active.sessions = [];
  active.data = active.sessions;
  pinned.sessions = [];
  pinned.data = pinned.sessions;
  archived.sessions = [];
  archived.data = archived.sessions;
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  portalRoot.remove();
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: originalMatchMedia,
  });
});

describe('WebShellSidebar session menu P1', () => {
  it('collapses 2+ actionable PRs into a Pull requests submenu on desktop and keeps single-PR rows flat', async () => {
    active.sessions = [
      makeSession('multi-pr', {
        displayName: 'Multi PR session',
        workspaceCwd: '/tmp/project',
        prs: [
          {
            number: 101,
            url: 'https://github.com/o/r/pull/101',
            state: 'open',
          },
          {
            number: 102,
            url: 'https://github.com/o/r/pull/102',
            state: 'open',
          },
          {
            number: 103,
            url: 'https://github.com/o/r/pull/103',
            state: 'open',
          },
        ],
      }),
      makeSession('single-pr', {
        displayName: 'Single PR session',
        workspaceCwd: '/tmp/project',
        prs: [
          {
            number: 201,
            url: 'https://github.com/o/r/pull/201',
            state: 'open',
          },
        ],
      }),
    ];
    active.data = active.sessions;

    renderSidebar({}, { autofix: true });
    await act(async () => flushSidebar());

    // Single PR stays flat at top level (one click away).
    const singleMenu = await openDesktopMenu('Single PR session');
    const singleLabels = Array.from(
      singleMenu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      (n) => n.textContent?.trim(),
    );
    expect(singleLabels).toContain('Bind PR');
    expect(singleLabels).toContain('Watch and fix PR #201 in this session');
    expect(
      singleLabels.some((label) => label?.startsWith('Pull requests')),
    ).toBe(false);
    await act(async () => {
      fireEvent.keyDown(singleMenu, { key: 'Escape' });
      await flushSidebar();
    });

    // Multi PR collapses into a single Pull requests trigger with summary.
    const multiMenu = await openDesktopMenu('Multi PR session');
    const topLabels = Array.from(
      multiMenu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      (n) => n.textContent?.trim(),
    );
    expect(topLabels).not.toContain('Bind PR');
    expect(topLabels.some((l) => l?.includes('Watch and fix PR #'))).toBe(
      false,
    );
    const prTrigger = Array.from(
      multiMenu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((n) => n.textContent?.startsWith('Pull requests'))!;
    expect(prTrigger).toBeDefined();
    expect(prTrigger.textContent).toContain('#103 +2');

    // Expand submenu via ArrowRight, verify watch actions + separator + Bind PR.
    await act(async () => {
      prTrigger.focus();
      fireEvent.keyDown(prTrigger, { key: 'ArrowRight' });
      await flushSidebar();
    });
    const menus = Array.from(
      portalRoot.querySelectorAll<HTMLElement>('[role="menu"]'),
    );
    const subMenu = menus.find((m) => m !== multiMenu)!;
    expect(subMenu).toBeDefined();
    expect(
      Array.from(
        subMenu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
        (n) => n.textContent?.trim(),
      ),
    ).toEqual([
      'Watch and fix PR #103 in this session',
      'Watch and fix PR #102 in this session',
      'Watch and fix PR #101 in this session',
      'Bind PR',
    ]);
    expect(subMenu.querySelectorAll('[role="separator"]')).toHaveLength(1);

    // Selecting Bind PR from the submenu opens the Bind PR dialog.
    await act(async () => {
      click(
        Array.from(
          subMenu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
        ).find((n) => n.textContent?.trim() === 'Bind PR')!,
      );
      await flushSidebar();
    });
    expect(
      portalRoot.querySelector('input[aria-label="Bind PR"]'),
    ).not.toBeNull();
  });

  it('opens the Pull requests subpage on touch, returns via Back, and falls back if PR count drops below 2', async () => {
    setTouchMode(true);
    active.sessions = [
      makeSession('touch-multi-pr', {
        displayName: 'Touch multi PR',
        workspaceCwd: '/tmp/project',
        prs: [
          {
            number: 501,
            url: 'https://github.com/o/r/pull/501',
            state: 'open',
          },
          {
            number: 502,
            url: 'https://github.com/o/r/pull/502',
            state: 'open',
          },
        ],
      }),
    ];
    active.data = active.sessions;

    renderSidebar({}, { autofix: true });
    await act(async () => flushSidebar());

    const trigger = findRow('Touch multi PR').querySelector<HTMLButtonElement>(
      'button[aria-label="More actions"]',
    )!;
    await act(async () => {
      click(trigger);
      await flushSidebar();
    });
    const sheet = portalRoot.querySelector<HTMLElement>(
      '[data-web-shell-session-action-sheet]',
    )!;
    expect(sheet).not.toBeNull();
    // Touch sheet embeds details, so it must NOT duplicate the desktop-only Session details action.
    expect(
      Array.from(sheet.querySelectorAll('button'), (b) => b.textContent),
    ).not.toContain('Session details');

    const prBtn = Array.from(sheet.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Pull requests'),
    )!;
    expect(prBtn.textContent).toContain('#502 +1');

    await act(async () => {
      click(prBtn);
      await flushSidebar();
    });
    const subMenu = sheet.querySelector<HTMLElement>('[role="menu"]')!;
    expect(subMenu?.getAttribute('aria-label')).toBe('Pull requests');
    expect(
      Array.from(
        subMenu.querySelectorAll('[role="menuitem"]'),
        (n) => n.textContent,
      ),
    ).toEqual([
      'Watch and fix PR #502 in this session',
      'Watch and fix PR #501 in this session',
      'Bind PR',
    ]);

    // If a background refresh drops actionable PRs to 1 while the subpage is open,
    // SidebarActionSheet safely falls back to the main list instead of blanking out.
    active.sessions = [
      makeSession('touch-multi-pr', {
        displayName: 'Touch multi PR',
        workspaceCwd: '/tmp/project',
        prs: [
          {
            number: 502,
            url: 'https://github.com/o/r/pull/502',
            state: 'open',
          },
        ],
      }),
    ];
    active.data = active.sessions;
    renderSidebar({}, { autofix: true });
    await act(async () => flushSidebar());
    expect(sheet.querySelector('[role="menu"]')).toBeNull();
    expect(sheet.textContent).toContain(
      'Watch and fix PR #502 in this session',
    );

    // When a second PR re-appears later, the stale activeSubpageId must stay
    // cleared rather than popping the subpage back open unprompted.
    active.sessions = [
      makeSession('touch-multi-pr', {
        displayName: 'Touch multi PR',
        workspaceCwd: '/tmp/project',
        prs: [
          {
            number: 501,
            url: 'https://github.com/o/r/pull/501',
            state: 'open',
          },
          {
            number: 502,
            url: 'https://github.com/o/r/pull/502',
            state: 'open',
          },
        ],
      }),
    ];
    active.data = active.sessions;
    renderSidebar({}, { autofix: true });
    await act(async () => flushSidebar());
    expect(sheet.querySelector('[role="menu"]')).toBeNull();
  });

  it('carries the stack chain into the desktop Session details dialog', async () => {
    const member = (
      id: string,
      title: string,
      number: number,
      base: string,
    ): DaemonSessionSummary =>
      makeSession(id, {
        displayName: title,
        workspaceCwd: '/tmp/project',
        worktree: {
          slug: id,
          path: `/tmp/project/.qwen/worktrees/${id}`,
          branch: `feat/${id}`,
          baseBranch: base,
        },
        prs: [
          {
            number,
            url: `https://github.com/o/r/pull/${number}`,
            state: 'open',
            headRefName: `feat/${id}`,
            baseRefName: base,
          },
        ],
      });
    active.sessions = [
      member('stack-up', 'Stack upstream', 101, 'main'),
      member('stack-down', 'Stack child', 102, 'feat/stack-up'),
    ];
    active.data = active.sessions;
    secondaryCatalogByCwd.set('/tmp/other', {
      pinned: [
        makeSession('stack-up', {
          workspaceCwd: '/tmp/other',
          displayName: 'Unrelated pin',
          isPinned: true,
        }),
      ],
    });
    renderSidebar();
    await act(async () => flushSidebar());

    expect(findRow('Unrelated pin')).toBeDefined();
    const menu = await openDesktopMenu('Stack child');
    await act(async () => {
      click(
        Array.from(
          menu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
        ).find((el) => el.textContent?.trim() === 'Session details')!,
      );
      await flushSidebar();
    });

    // The hover card and the touch sheet already show the chain; the desktop
    // dialog is the same details surface.
    const row = portalRoot.querySelector(
      '[data-web-shell-session-details-dialog] [data-web-shell-session-details-stack]',
    );
    expect(row).not.toBeNull();
    expect(row?.textContent).toContain('Stack 2/2');
    const members = row!.querySelectorAll<HTMLButtonElement>(
      'button[data-web-shell-session-details-stack-member]',
    );
    expect(members).toHaveLength(1);
    expect(members[0]!.textContent).toContain('#101');
    active.sessions = [
      member('stack-up', 'Stack upstream', 103, 'main'),
      active.sessions[1]!,
    ];
    active.data = active.sessions;
    renderSidebar();
    await act(async () => flushSidebar());
    const updated = portalRoot.querySelector<HTMLButtonElement>(
      '[data-web-shell-session-details-dialog] button[data-web-shell-session-details-stack-member]',
    );
    expect(updated?.textContent).toContain('#103');
    loadSession.mockClear();
    await act(async () => {
      click(updated!);
      await flushSidebar();
    });
    expect(loadSession).toHaveBeenCalledWith('stack-up', '/tmp/project');
  });

  it('opens the secondary tree upstream when the primary has the same ID', async () => {
    active.sessions = [makeSession('up', { displayName: 'Primary upstream' })];
    active.data = active.sessions;
    const workspaceCwd = '/tmp/other';
    secondaryCatalogByCwd.set(workspaceCwd, {
      active: [
        makeSession('up', { workspaceCwd, displayName: 'Other upstream' }),
        makeSession('down', {
          workspaceCwd,
          displayName: 'Other child',
          dependsOnSessionIds: ['up'],
        }),
      ],
    });
    renderSidebar();
    await act(async () => flushSidebar());
    const menu = await openDesktopMenu('Other child');
    await act(async () => {
      click(
        Array.from(
          menu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
        ).find((el) => el.textContent?.trim() === 'Session details')!,
      );
      await flushSidebar();
    });
    const member = () =>
      portalRoot.querySelector<HTMLButtonElement>(
        '[data-web-shell-session-details-dialog] button[data-web-shell-session-details-stack-member]',
      );
    expect(member()?.textContent).toContain('Other upstream');
    const rows = secondaryCatalogByCwd.get(workspaceCwd)!.active!;
    secondaryCatalogByCwd.set(workspaceCwd, {
      active: [{ ...rows[0]!, displayName: 'Updated upstream' }, rows[1]!],
    });
    renderSidebar();
    await act(async () => flushSidebar());
    expect(member()?.textContent).toContain('Updated upstream');
    loadSession.mockClear();
    await act(async () => {
      click(member()!);
      await flushSidebar();
    });
    expect(loadSession).toHaveBeenCalledWith('up', workspaceCwd);
  });

  it('carries the stack chain for a pinned member in the desktop Session details dialog', async () => {
    const member = (
      id: string,
      title: string,
      number: number,
      base: string,
      pinned = false,
    ): DaemonSessionSummary =>
      makeSession(id, {
        displayName: title,
        workspaceCwd: '/tmp/project',
        ...(pinned ? { isPinned: true } : {}),
        worktree: {
          slug: id,
          path: `/tmp/project/.qwen/worktrees/${id}`,
          branch: `feat/${id}`,
          baseBranch: base,
        },
        prs: [
          {
            number,
            url: `https://github.com/o/r/pull/${number}`,
            state: 'open',
            headRefName: `feat/${id}`,
            baseRefName: base,
          },
        ],
      });
    active.sessions = [
      member('pinned-stack-up', 'Pinned stack upstream', 101, 'main'),
    ];
    active.data = active.sessions;
    pinned.sessions = [
      member(
        'pinned-stack-down',
        'Pinned stack child',
        102,
        'feat/pinned-stack-up',
        true,
      ),
    ];
    pinned.data = pinned.sessions;
    renderSidebar();
    await act(async () => flushSidebar());

    const menu = await openDesktopMenu('Pinned stack child');
    await act(async () => {
      click(
        Array.from(
          menu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
        ).find((el) => el.textContent?.trim() === 'Session details')!,
      );
      await flushSidebar();
    });

    const row = portalRoot.querySelector(
      '[data-web-shell-session-details-dialog] [data-web-shell-session-details-stack]',
    );
    expect(row).not.toBeNull();
    expect(row?.textContent).toContain('Stack 2/2');
    expect(
      row?.querySelectorAll(
        'button[data-web-shell-session-details-stack-member]',
      ),
    ).toHaveLength(1);
  });

  it('shows the stack chain for a pinned member in its hover card', async () => {
    const member = (
      id: string,
      title: string,
      number: number,
      base: string,
      pinned = false,
    ): DaemonSessionSummary =>
      makeSession(id, {
        displayName: title,
        workspaceCwd: '/tmp/project',
        ...(pinned ? { isPinned: true } : {}),
        worktree: {
          slug: id,
          path: `/tmp/project/.qwen/worktrees/${id}`,
          branch: `feat/${id}`,
          baseBranch: base,
        },
        prs: [
          {
            number,
            url: `https://github.com/o/r/pull/${number}`,
            state: 'open',
            headRefName: `feat/${id}`,
            baseRefName: base,
          },
        ],
      });
    active.sessions = [member('pinned-surf-up', 'Pinned surf up', 111, 'main')];
    active.data = active.sessions;
    pinned.sessions = [
      member(
        'pinned-surf-down',
        'Pinned surf child',
        112,
        'feat/pinned-surf-up',
        true,
      ),
    ];
    pinned.data = pinned.sessions;
    renderSidebar();
    await act(async () => flushSidebar());

    const row = findRow('Pinned surf child');
    await act(async () => {
      row.dispatchEvent(new Event('pointerover', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
    const hoverStack = portalRoot.querySelector(
      '[role="dialog"] [data-web-shell-session-details-stack]',
    );
    expect(hoverStack).not.toBeNull();
    expect(hoverStack?.textContent).toContain('Stack 2/2');
    expect(
      hoverStack?.querySelectorAll(
        'button[data-web-shell-session-details-stack-member]',
      ),
    ).toHaveLength(1);
  });

  it('shows the stack chain for a pinned member in its touch action sheet', async () => {
    setTouchMode(true);
    const member = (
      id: string,
      title: string,
      number: number,
      base: string,
      pinned = false,
    ): DaemonSessionSummary =>
      makeSession(id, {
        displayName: title,
        workspaceCwd: '/tmp/project',
        ...(pinned ? { isPinned: true } : {}),
        worktree: {
          slug: id,
          path: `/tmp/project/.qwen/worktrees/${id}`,
          branch: `feat/${id}`,
          baseBranch: base,
        },
        prs: [
          {
            number,
            url: `https://github.com/o/r/pull/${number}`,
            state: 'open',
            headRefName: `feat/${id}`,
            baseRefName: base,
          },
        ],
      });
    active.sessions = [
      member('pinned-touch-up', 'Pinned touch up', 113, 'main'),
    ];
    active.data = active.sessions;
    pinned.sessions = [
      member(
        'pinned-touch-down',
        'Pinned touch child',
        114,
        'feat/pinned-touch-up',
        true,
      ),
    ];
    pinned.data = pinned.sessions;
    renderSidebar();
    await act(async () => flushSidebar());

    const trigger = findRow(
      'Pinned touch child',
    ).querySelector<HTMLButtonElement>('button[aria-label="More actions"]')!;
    await act(async () => {
      click(trigger);
      await flushSidebar();
    });
    const sheet = portalRoot.querySelector(
      '[data-web-shell-session-action-sheet]',
    );
    expect(sheet).not.toBeNull();
    const sheetStack = sheet?.querySelector(
      '[data-web-shell-session-details-stack]',
    );
    expect(sheetStack?.textContent).toContain('Stack 2/2');
    expect(
      sheetStack?.querySelectorAll(
        'button[data-web-shell-session-details-stack-member]',
      ),
    ).toHaveLength(1);
  });

  it('labels a stack member reachable only through the pinned section', async () => {
    active.sessions = [
      makeSession('cross-up', {
        displayName: 'Cross upstream',
        workspaceCwd: '/tmp/project',
        prs: [
          {
            number: 301,
            url: 'https://github.com/o/r/pull/301',
            state: 'open',
            headRefName: 'feat/cross',
            baseRefName: 'main',
          },
        ],
      }),
    ];
    active.data = active.sessions;
    pinned.sessions = [];
    pinned.data = [];
    secondaryCatalogByCwd.set('/tmp/other', {
      active: [],
      pinned: [
        makeSession('cross-pin', {
          displayName: 'Cross pinned',
          workspaceCwd: '/tmp/other',
          isPinned: true,
          prs: [
            {
              number: 302,
              url: 'https://github.com/o/r/pull/302',
              state: 'open',
              headRefName: 'feat/cross-b',
              baseRefName: 'feat/cross',
            },
          ],
        }),
      ],
    });
    renderSidebar();
    await act(async () => flushSidebar());

    const menu = await openDesktopMenu('Cross upstream');
    await act(async () => {
      click(
        Array.from(
          menu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
        ).find((el) => el.textContent?.trim() === 'Session details')!,
      );
      await flushSidebar();
    });

    const row = portalRoot.querySelector(
      '[data-web-shell-session-details-dialog] [data-web-shell-session-details-stack]',
    );
    expect(row).not.toBeNull();
    expect(row?.textContent).toContain('Stack 1/2');
    expect(row?.textContent).toContain('#302');
    expect(
      row?.querySelectorAll(
        'button[data-web-shell-session-details-stack-member]',
      ),
    ).toHaveLength(1);
  });

  it('opens a desktop Session details dialog that tracks live updates and closes on workspace removal without adding a trigger for details-only rows', async () => {
    active.sessions = [
      makeSession('detail-primary', {
        displayName: 'Primary detail row',
        workspaceCwd: '/tmp/project',
        branch: { name: 'feat/details-dialog' },
        prs: [
          {
            number: 777,
            url: 'https://github.com/o/r/pull/777',
            state: 'open',
          },
        ],
      }),
    ];
    active.data = active.sessions;
    secondaryCatalogByCwd.set('/tmp/other', {
      active: [
        makeSession('detail-sec', {
          displayName: 'Secondary detail row',
          workspaceCwd: '/tmp/other',
          branch: { name: 'feat/sec-branch' },
        }),
      ],
    });

    // Contract check: details-only or all-inline rows must NOT sprout a More actions trigger.
    renderSidebar({
      sessionActions: { items: ['details', 'delete'], inlineItems: ['delete'] },
    });
    await act(async () => flushSidebar());
    expect(
      findRow('Primary detail row').querySelector(
        'button[aria-label="More actions"]',
      ),
    ).toBeNull();

    // Default config renders Session details in desktop menu and opens the dialog.
    renderSidebar();
    await act(async () => flushSidebar());
    const menu = await openDesktopMenu('Primary detail row');
    const detailsItem = Array.from(
      menu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((el) => el.textContent?.trim() === 'Session details')!;
    expect(detailsItem).toBeDefined();
    await act(async () => {
      click(detailsItem);
      await flushSidebar();
    });
    const dialog = portalRoot.querySelector<HTMLElement>(
      '[data-web-shell-session-details-dialog]',
    );
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toContain('/tmp/project');
    expect(dialog!.textContent).toContain('feat/details-dialog');
    expect(dialog!.textContent).toContain('Pull Request #777');
    expect(dialog!.textContent).toContain('detail-primary');

    // Close primary details dialog, then open secondary workspace row details.
    const closeBtn = portalRoot.querySelector<HTMLButtonElement>(
      'button[aria-label="close"]',
    )!;
    await act(async () => {
      click(closeBtn);
      await flushSidebar();
    });
    expect(
      portalRoot.querySelector('[data-web-shell-session-details-dialog]'),
    ).toBeNull();

    // Secondary workspace row in Pinned + secondaryActiveSessions: open its
    // details dialog, verify secondary catalog updates flow in, then remove the
    // workspace and confirm the dialog closes.
    secondaryCatalogByCwd.set('/tmp/other', {
      active: [
        makeSession('detail-sec', {
          displayName: 'Secondary detail row',
          workspaceCwd: '/tmp/other',
          branch: { name: 'feat/sec-branch' },
        }),
      ],
      pinned: [
        makeSession('detail-sec', {
          displayName: 'Secondary detail row',
          workspaceCwd: '/tmp/other',
          isPinned: true,
          branch: { name: 'feat/sec-branch' },
        }),
      ],
    });
    renderSidebar();
    await act(async () => flushSidebar());
    const secMenu = await openDesktopMenu('Secondary detail row');
    await act(async () => {
      click(
        Array.from(
          secMenu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
        ).find((el) => el.textContent?.trim() === 'Session details')!,
      );
      await flushSidebar();
    });
    expect(
      portalRoot.querySelector('[data-web-shell-session-details-dialog]')
        ?.textContent,
    ).toContain('feat/sec-branch');

    // Catalog update in secondary workspace flows into the open dialog.
    secondaryCatalogByCwd.set('/tmp/other', {
      active: [
        makeSession('detail-sec', {
          displayName: 'Secondary detail row',
          workspaceCwd: '/tmp/other',
          branch: { name: 'feat/sec-branch-updated' },
        }),
      ],
      pinned: [
        makeSession('detail-sec', {
          displayName: 'Secondary detail row',
          workspaceCwd: '/tmp/other',
          isPinned: true,
          branch: { name: 'feat/sec-branch-updated' },
        }),
      ],
    });
    renderSidebar();
    await act(async () => flushSidebar());
    expect(
      portalRoot.querySelector('[data-web-shell-session-details-dialog]')
        ?.textContent,
    ).toContain('feat/sec-branch-updated');

    // Removing the owning workspace closes the open details dialog.
    const remainingCaps = {
      ...connection.capabilities!,
      workspaces: [
        { id: 'ws-primary', cwd: '/tmp/project', primary: true, trusted: true },
      ],
    };
    connection.capabilities = remainingCaps;
    workspace.capabilities = remainingCaps;
    renderSidebar();
    await act(async () => flushSidebar());
    expect(
      portalRoot.querySelector('[data-web-shell-session-details-dialog]'),
    ).toBeNull();
  });

  it('returns focus to the row More-actions trigger when Escape closes the details dialog', async () => {
    active.sessions = [
      makeSession('esc-primary', {
        displayName: 'Escape detail row',
        workspaceCwd: '/tmp/project',
      }),
    ];
    active.data = active.sessions;
    renderSidebar();
    await act(async () => flushSidebar());
    const trigger = findRow(
      'Escape detail row',
    ).querySelector<HTMLButtonElement>('button[aria-label="More actions"]')!;
    expect(trigger).not.toBeNull();
    const menu = await openDesktopMenu('Escape detail row');
    const detailsItem = Array.from(
      menu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((el) => el.textContent?.trim() === 'Session details')!;
    expect(detailsItem).toBeDefined();
    // Open via keyboard so the menu item, not a pointer, owns focus at handoff.
    await act(async () => {
      detailsItem.focus();
      fireEvent.keyDown(detailsItem, { key: 'Enter' });
      await flushSidebar();
    });
    const dialog = portalRoot.querySelector<HTMLElement>(
      '[data-web-shell-session-details-dialog]',
    );
    expect(dialog).not.toBeNull();
    await act(async () => {
      fireEvent.keyDown(dialog!, { key: 'Escape' });
      await flushSidebar();
    });
    expect(
      portalRoot.querySelector('[data-web-shell-session-details-dialog]'),
    ).toBeNull();
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(trigger);
    });
  });

  it('pins P0 guard coverage: suppresses primary completedUnread on same-ID standalone rows and disables archived standalone buttons during an in-flight write', async () => {
    // 1. N4b: primary session transitions running -> idle, earning completedUnread.
    // A standalone session sharing bare ID 'shared-unread' must NOT inherit it.
    active.sessions = [
      makeSession('shared-unread', {
        displayName: 'Primary finishing row',
        workspaceCwd: '/tmp/project',
        hasActivePrompt: true,
      }),
    ];
    active.data = active.sessions;

    let finishUnarchive!: () => void;
    unarchiveStandaloneSessions.mockImplementation(
      () =>
        new Promise<{ unarchived: string[]; errors: [] }>((resolve) => {
          finishUnarchive = () =>
            resolve({ unarchived: ['st-arch-1'], errors: [] });
        }),
    );
    listStandaloneSessionsPage.mockImplementation(
      async (opts?: { archiveState?: string }) => ({
        sessions:
          opts?.archiveState === 'archived'
            ? [
                {
                  ...makeSession('st-arch-1', {
                    displayName: 'Archived standalone one',
                    isArchived: true,
                  }),
                  sourceType: 'standalone',
                  context: { kind: 'standalone' },
                },
                {
                  ...makeSession('st-arch-2', {
                    displayName: 'Archived standalone sibling',
                    isArchived: true,
                  }),
                  sourceType: 'standalone',
                  context: { kind: 'standalone' },
                },
              ]
            : [
                {
                  ...makeSession('shared-unread', {
                    displayName: 'Standalone same-id row',
                  }),
                  sourceType: 'standalone',
                  context: { kind: 'standalone' },
                },
              ],
      }),
    );

    const archivedHost = document.createElement('div');
    document.body.appendChild(archivedHost);
    try {
      renderSidebar({ archivedSessionsTarget: archivedHost });
      await act(async () => flushSidebar());

      // Finish the primary turn so 'shared-unread' enters completedUnreadIds.
      active.sessions = [
        makeSession('shared-unread', {
          displayName: 'Primary finishing row',
          workspaceCwd: '/tmp/project',
          hasActivePrompt: false,
        }),
      ];
      active.data = active.sessions;
      renderSidebar({ archivedSessionsTarget: archivedHost });
      await act(async () => flushSidebar());

      const primaryRow = findRow('Primary finishing row');
      const standaloneGroup = container.querySelector(
        '[data-testid="standalone-active-group"]',
      )!;
      const standaloneRow = findRow('Standalone same-id row', standaloneGroup);
      expect(
        primaryRow.querySelector('[data-web-shell-session-completed-unread]'),
      ).not.toBeNull();
      expect(
        standaloneRow.querySelector(
          '[data-web-shell-session-completed-unread]',
        ),
      ).toBeNull();

      // 2. M-R2-3: start an unarchive write on archived standalone row one and
      // check that the sibling archived standalone row's controls disable via
      // archivedActionsBusy (dropping standalone.actionsBusy would keep them enabled).
      await vi.waitFor(() =>
        expect(archivedHost.textContent).toContain('Archived standalone one'),
      );
      const findArchivedCard = (title: string): HTMLElement => {
        const titleEl = Array.from(
          archivedHost.querySelectorAll<HTMLElement>(
            '[data-web-shell-session-title]',
          ),
        ).find((el) => el.textContent?.includes(title));
        if (!titleEl?.parentElement) {
          throw new Error(`Archived card not found: ${title}`);
        }
        return titleEl.parentElement;
      };
      const archOne = findArchivedCard('Archived standalone one');
      const unarchiveBtn = archOne.querySelector<HTMLButtonElement>(
        'button[aria-label="Unarchive"], button[aria-label="Restore"]',
      )!;
      expect(unarchiveBtn).not.toBeNull();
      await act(async () => {
        click(unarchiveBtn);
        await flushSidebar();
      });

      const archSibling = findArchivedCard('Archived standalone sibling');
      const archExport = archSibling.querySelector<HTMLButtonElement>(
        'button[aria-label="Export conversation record"]',
      )!;
      const archRestore = archSibling.querySelector<HTMLButtonElement>(
        'button[aria-label="Unarchive"], button[aria-label="Restore"]',
      )!;
      expect(archExport?.disabled).toBe(true);
      expect(archRestore?.disabled).toBe(true);
      const archMore = archSibling.querySelector<HTMLButtonElement>(
        'button[aria-label="More actions"]',
      )!;
      await act(async () => {
        fireEvent.pointerDown(archMore, { button: 0, pointerType: 'mouse' });
        fireEvent.click(archMore);
        await flushSidebar();
      });
      const archMenu = portalRoot.querySelector<HTMLElement>('[role="menu"]')!;
      const archMenuItems = Array.from(
        archMenu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      );
      expect(archMenuItems.length).toBeGreaterThanOrEqual(2);
      for (const item of archMenuItems) {
        expect(item.getAttribute('data-disabled')).not.toBeNull();
      }

      await act(async () => {
        finishUnarchive();
        await flushSidebar();
      });
    } finally {
      archivedHost.remove();
    }
  });

  it('normalizes an empty cwd to primary through the real row details tooltip', async () => {
    const capabilities = {
      qwenCodeVersion: 'test',
      workspaceCwd: '/primary',
      features: FULL_FEATURES,
    };
    connection.capabilities = capabilities;
    connection.workspaceCwd = '/primary';
    connection.sessionContext = { kind: 'workspace', cwd: '/primary' };
    workspace.capabilities = capabilities;
    active.sessions = [
      makeSession('child-empty-cwd', {
        displayName: 'Child without cwd',
        workspaceCwd: '',
        parentSessionId: 'parent-not-cached',
      }),
    ];
    active.data = active.sessions;

    renderSidebar();
    await act(async () => flushSidebar());
    let details: Element | null = null;
    const row = findRow('Child without cwd');
    await act(async () => {
      fireEvent.pointerOver(row, { pointerType: 'mouse' });
      await new Promise<void>((resolve) => window.setTimeout(resolve, 350));
      await flushSidebar();
    });
    details = portalRoot.querySelector(
      '[data-web-shell-session-details-content]',
    );
    expect(details).not.toBeNull();
    expect(details!.querySelector('[title="/primary"]')).not.toBeNull();
    const parentButton = details!.querySelector(
      'button[data-web-shell-session-details-parent]',
    );
    expect(parentButton).not.toBeNull();
    expect(parentButton!.textContent).toContain('Parent session');
  });

  it('normalizes an empty cwd to primary through the real details navigation', async () => {
    const capabilities = {
      qwenCodeVersion: 'test',
      workspaceCwd: '/primary',
      features: FULL_FEATURES,
    };
    connection.capabilities = capabilities;
    connection.workspaceCwd = '/primary';
    connection.sessionContext = { kind: 'workspace', cwd: '/primary' };
    workspace.capabilities = capabilities;
    connection.sessionId = 'child-empty-cwd';
    loadSession.mockClear();
    active.sessions = [
      makeSession('child-empty-cwd', {
        displayName: 'Child without cwd',
        workspaceCwd: '',
        parentSessionId: 'parent-not-cached',
      }),
    ];
    active.data = active.sessions;

    renderSidebar();
    await act(async () => flushSidebar());
    const menu = await openDesktopMenu('Child without cwd');
    const detailsItem = Array.from(
      menu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((el) => el.textContent?.trim() === 'Session details')!;
    expect(detailsItem).toBeDefined();
    await act(async () => {
      click(detailsItem);
      await flushSidebar();
    });
    const parentButton = portalRoot.querySelector<HTMLButtonElement>(
      'button[data-web-shell-session-details-parent]',
    );
    expect(parentButton).not.toBeNull();
    expect(parentButton!.textContent).toContain('Parent session');
    loadSession.mockClear();
    await act(async () => {
      click(parentButton!);
      await flushSidebar();
    });
    expect(loadSession).toHaveBeenCalledTimes(1);
    expect(loadSession).toHaveBeenCalledWith('parent-not-cached', '/primary');
  });

  it('opens the rename dialog from the details dialog prior-title row', async () => {
    active.sessions = [
      makeSession('prior-details', {
        displayName: 'Current details title',
      }),
    ];
    active.data = active.sessions;
    workspace.client.getSessionTitleHistory.mockResolvedValueOnce({
      sessionId: 'prior-details',
      current: {
        displayName: 'Current details title',
        source: 'manual',
        updatedAt: '2027-01-01T04:00:00.000Z',
      },
      history: [
        {
          displayName: 'Original details prompt',
          source: 'prompt',
          updatedAt: '2026-12-31T12:00:00.000Z',
        },
      ],
    });

    renderSidebar();
    await act(async () => flushSidebar());
    const menu = await openDesktopMenu('Current details title');
    const detailsItem = Array.from(
      menu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((el) => el.textContent?.trim() === 'Session details')!;
    await act(async () => {
      click(detailsItem);
      await flushSidebar();
    });
    await act(async () => {
      await Promise.resolve();
      await flushSidebar();
    });

    const priorButton = portalRoot.querySelector<HTMLButtonElement>(
      '[data-web-shell-session-details-dialog] button[data-web-shell-session-details-prior-title]',
    );
    expect(priorButton).not.toBeNull();
    expect(priorButton!.textContent).toContain('Original details prompt');
    await act(async () => {
      click(priorButton!);
      await flushSidebar();
    });

    expect(
      portalRoot.querySelector('[data-web-shell-session-details-dialog]'),
    ).toBeNull();
    const input = portalRoot.querySelector<HTMLInputElement>(
      '[role="dialog"] input',
    );
    expect(input?.value).toBe('Current details title');
  });
});
