// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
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
import styles from './WebShellSidebar.module.css';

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

function sessionRow(label: string): HTMLElement | undefined {
  return Array.from(
    container.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
  ).find((row) => row.textContent?.includes(label));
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
      displayName: 'Alpha mobile task',
      workspaceCwd: '/tmp/project',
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

describe('WebShellSidebar mobile readability and narrow layout', () => {
  it('moves enabled controls into the phone header and settings row only once', async () => {
    const onThemeChange = vi.fn();
    const onOpenSessions = vi.fn();
    renderSidebar({
      layout: 'rail',
      mobileOpen: true,
      containerWidth: 390,
      footer: { items: ['version', 'settings', 'theme', 'sessionsOverview'] },
      canOpenSessionsOverview: true,
      canOpenSettings: true,
      onThemeChange,
      onOpenSessions,
    });
    await flushSidebar();
    const open = () =>
      act(() =>
        container
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-navigation-trigger]',
          )!
          .click(),
      );
    open();
    const sheet = portalRoot.querySelector('[data-web-shell-sidebar-more]')!;
    expect(
      sheet.querySelector('button[aria-label="Settings"]')?.textContent,
    ).toContain('v1.2.3');
    expect(sheet.textContent?.match(/v1\.2\.3/g)).toHaveLength(1);
    const theme = sheet.querySelectorAll<HTMLButtonElement>(
      'button[aria-label="Switch to dark theme"]',
    );
    expect(theme).toHaveLength(1);
    expect(theme[0]!.closest('nav')).toBeNull();
    act(() => theme[0]!.click());
    expect(onThemeChange).toHaveBeenCalledExactlyOnceWith('dark');
    open();
    const overview = portalRoot.querySelectorAll<HTMLButtonElement>(
      'button[aria-label="Session Overview"]',
    );
    expect(overview).toHaveLength(1);
    act(() => overview[0]!.click());
    expect(onOpenSessions).toHaveBeenCalledOnce();
  });

  it('keeps the language picker in phone navigation without a theme control', async () => {
    const onLanguageChange = vi.fn();
    renderSidebar({
      layout: 'rail',
      mobileOpen: true,
      containerWidth: 390,
      footer: { items: ['settings'] },
      commandPalette: {
        languageAction: { label: 'Set UI language', change: onLanguageChange },
      },
    });
    await flushSidebar();
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-navigation-trigger]',
        )!
        .click(),
    );
    const sheet = portalRoot.querySelector('[data-web-shell-sidebar-more]')!;
    const picker = sheet.querySelector<HTMLSelectElement>(
      'select[aria-label="Set UI language"]',
    )!;
    expect(picker).not.toBeNull();
    expect(document.activeElement === sheet).toBe(true);
    expect(onLanguageChange).not.toHaveBeenCalled();
    expect(
      sheet.querySelector('button[aria-label="Switch to dark theme"]'),
    ).toBeNull();
    act(() => {
      picker.value = 'ja';
      picker.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(onLanguageChange).toHaveBeenCalledExactlyOnceWith('ja');
  });

  it('keeps the standalone version when the host hides Settings and theme', async () => {
    renderSidebar({
      layout: 'rail',
      mobileOpen: true,
      containerWidth: 390,
      footer: { items: ['version'] },
    });
    await flushSidebar();
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-navigation-trigger]',
        )!
        .click(),
    );
    const sheet = portalRoot.querySelector('[data-web-shell-sidebar-more]')!;
    expect(sheet.textContent).toContain('v1.2.3');
    expect(
      sheet.querySelector(
        '[aria-label="Settings"], [aria-label="Switch to dark theme"]',
      ),
    ).toBeNull();
  });

  it.each([true, false])(
    'prioritizes attention over concurrent work (approval=%s)',
    async (approval) => {
      setTouchMedia(true);
      active.sessions = [
        makeSession('waiting', {
          displayName: 'Waiting row',
          hasActivePrompt: true,
          hasRunningBackgroundTasks: true,
          isWaitingForPermission: approval,
          isWaitingForUserQuestion: true,
        }),
      ];
      active.data = active.sessions;
      renderSidebar({ mobileOpen: true, layout: 'rail', containerWidth: 390 });
      await flushSidebar();
      const row = sessionRow('Waiting row')!;
      const dots = row.querySelectorAll(`.${styles.sessionStatusDot}`);
      expect(dots).toHaveLength(1);
      expect(
        dots[0]?.classList.contains(
          approval ? styles.sessionApprovalDot : styles.sessionQuestionDot,
        ),
      ).toBe(true);
      expect(dots[0]?.getAttribute('data-web-shell-session-status-icon')).toBe(
        approval ? 'approval' : 'question',
      );
      expect(dots[0]?.querySelector('svg')).not.toBeNull();
      expect(
        row
          .querySelector(`.${styles.sessionAttention}`)
          ?.getAttribute('aria-label'),
      ).toBe(dots[0]?.getAttribute('title'));
      expect(row.querySelector(`.${styles.sessionLoading}`)).toBeNull();
    },
  );

  it('keeps attention ahead of an unread cue and leaves the attention-only dot decorative', async () => {
    setTouchMedia(true);
    const session = {
      sessionId: 'attention-unread',
      workspaceCwd: '/tmp/project',
      displayName: 'Attention unread mobile',
    };
    const props = {
      mobileOpen: true,
      layout: 'rail' as const,
      containerWidth: 390,
    };

    active.sessions = [{ ...session, hasActivePrompt: true }];
    active.data = active.sessions;
    renderSidebar(props);
    await flushSidebar();

    active.sessions = [{ ...session, hasActivePrompt: false }];
    active.data = active.sessions;
    renderSidebar(props);
    await flushSidebar();
    expect(
      sessionRow('Attention unread mobile')!.querySelector(
        '[data-web-shell-session-completed-unread]',
      ),
    ).not.toBeNull();

    active.sessions = [
      { ...session, hasActivePrompt: true, isWaitingForPermission: true },
    ];
    active.data = active.sessions;
    renderSidebar(props);
    await flushSidebar();
    const row = sessionRow('Attention unread mobile')!;
    const dots = row.querySelectorAll(`.${styles.sessionStatusDot}`);
    expect(dots).toHaveLength(1);
    expect(dots[0]?.classList.contains(styles.sessionApprovalDot)).toBe(true);
    expect(
      row.querySelector('[data-web-shell-session-completed-unread]'),
    ).toBeNull();
    expect(row.querySelector(`.${styles.sessionLoading}`)).toBeNull();
    expect(
      row
        .querySelector(`.${styles.sessionAttention}`)
        ?.getAttribute('aria-label'),
    ).toBe(dots[0]?.getAttribute('title'));

    active.sessions = [
      { ...session, hasActivePrompt: false, isWaitingForPermission: true },
    ];
    active.data = active.sessions;
    renderSidebar(props);
    await flushSidebar();
    const decorative = sessionRow('Attention unread mobile')!.querySelector(
      `.${styles.sessionStatusDot}`,
    );
    expect(decorative?.classList.contains(styles.sessionApprovalDot)).toBe(
      true,
    );
    expect(decorative?.getAttribute('aria-hidden')).toBe('true');
    expect(decorative?.hasAttribute('aria-label')).toBe(false);
    expect(
      sessionRow('Attention unread mobile')
        ?.querySelector(`.${styles.sessionAttention}`)
        ?.getAttribute('aria-label'),
    ).toBeTruthy();
  });

  it('switches navigation at the host boundary without losing status or custom actions', async () => {
    active.sessions[0]!.isWaitingForPermission = true;
    const onClick = vi.fn();
    const render = (containerWidth: number) =>
      renderSidebar({
        layout: 'rail',
        mobileOpen: true,
        containerWidth,
        primaryNav: {
          customItems: [
            { id: 'custom', label: 'Custom', icon: <i />, onClick },
            {
              id: 'disabled',
              label: 'Disabled',
              icon: <i />,
              disabled: true,
              onClick,
            },
          ],
        },
      });
    const trigger = () =>
      container.querySelector<HTMLButtonElement>(
        '[data-web-shell-navigation-trigger]',
      );
    const menu = () =>
      portalRoot.querySelector('[data-web-shell-sidebar-more]');
    render(480);
    await flushSidebar();
    expect(
      trigger()?.querySelector(
        '[data-web-shell-collapsed-session-status="approval"]',
      ),
    ).not.toBeNull();
    act(() => trigger()!.click());
    expect(menu()!.querySelector('nav')?.getAttribute('aria-label')).toBe(
      'Main navigation',
    );
    const custom = (id: string) =>
      menu()!.querySelector<HTMLButtonElement>(
        `[data-web-shell-sidebar-custom-item="${id}"]`,
      )!;
    expect(
      menu()!.querySelectorAll('[data-web-shell-sidebar-custom-item]'),
    ).toHaveLength(2);
    expect(custom('disabled').disabled).toBe(true);
    act(() => custom('custom').click());
    expect(onClick).toHaveBeenCalledOnce();
    expect(trigger()?.getAttribute('aria-expanded')).toBe('false');
    act(() => trigger()!.click());
    expect(menu()).not.toBeNull();
    render(481);
    await flushSidebar();
    expect(trigger()).toBeNull();
    expect(menu()).toBeNull();
    expect(
      container.querySelector('[data-web-shell-navigation-rail]'),
    ).not.toBeNull();
    render(480);
    await flushSidebar();
    expect(trigger()!.getAttribute('aria-expanded')).toBe('false');
  });

  it('reclassifies the open drawer on window resize when no container width is measured', async () => {
    setTouchMedia(true);
    const innerWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth')!;
    const setInnerWidth = (value: number) =>
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        writable: true,
        value,
      });
    try {
      // Without a measured container width the viewport is the only host
      // measurement, and the resize listener is the only thing that refreshes
      // it. A purely functional helper test cannot see a missing subscription.
      setInnerWidth(1280);
      renderSidebar({ mobileOpen: true, layout: 'rail' });
      await flushSidebar();
      const aside = container.querySelector('aside')!;
      expect(aside.hasAttribute('data-narrow')).toBe(false);

      setInnerWidth(390);
      act(() => {
        window.dispatchEvent(new Event('resize'));
      });
      expect(aside.hasAttribute('data-narrow')).toBe(false);
      expect(
        aside.querySelector('[data-web-shell-navigation-trigger]'),
      ).not.toBeNull();

      setInnerWidth(320);
      act(() => {
        window.dispatchEvent(new Event('resize'));
      });
      expect(aside.hasAttribute('data-narrow')).toBe(true);

      setInnerWidth(1280);
      act(() => {
        window.dispatchEvent(new Event('resize'));
      });
      expect(aside.hasAttribute('data-narrow')).toBe(false);
    } finally {
      Object.defineProperty(window, 'innerWidth', innerWidth);
    }
  });

  it('keeps the branch glyph on plain touch rows that have no other metadata', async () => {
    setTouchMedia(true);
    active.sessions = [
      makeSession('plain-branch', {
        displayName: 'Plain branch session',
        branch: { name: 'feat/plain-branch', baseBranch: 'main' },
      }),
    ];
    active.data = active.sessions;
    renderSidebar({
      mobileOpen: true,
      layout: 'rail',
      containerWidth: 430,
    });
    await flushSidebar();

    const row = sessionRow('Plain branch session');
    expect(row).toBeDefined();
    expect(row!.querySelector('[class*="sessionGitIcon"]')).not.toBeNull();
  });

  it('keeps a single indicator when an unread row still runs background work', async () => {
    setTouchMedia(true);
    const session = {
      sessionId: 'bg-unread',
      workspaceCwd: '/tmp/project',
      displayName: 'BG unread mobile',
      hasRunningBackgroundTasks: true,
    };
    const props = {
      mobileOpen: true,
      layout: 'rail' as const,
      containerWidth: 390,
    };

    active.sessions = [{ ...session, hasActivePrompt: true }];
    active.data = active.sessions;
    renderSidebar(props);
    await flushSidebar();
    // Hoist the lookup: `expect(row()?.querySelector(...)).not.toBeNull()` also
    // passes when no row matched at all, because undefined is not null.
    const runningRow = sessionRow('BG unread mobile');
    expect(runningRow).toBeDefined();
    expect(
      runningRow!.querySelector('[data-web-shell-session-running]'),
    ).not.toBeNull();

    // Control phase: with background work cleared, the running->idle promotion
    // must actually mark the row unread, so the state below is real.
    active.sessions = [
      { ...session, hasActivePrompt: false, hasRunningBackgroundTasks: false },
    ];
    active.data = active.sessions;
    renderSidebar(props);
    await flushSidebar();
    const promotedRow = sessionRow('BG unread mobile');
    expect(promotedRow).toBeDefined();
    expect(
      promotedRow!.querySelector('[data-web-shell-session-completed-unread]'),
    ).not.toBeNull();

    // Unread + background work: the left background dot carries the state, so
    // the right spinner must stay absent rather than duplicating it.
    active.sessions = [{ ...session, hasActivePrompt: false }];
    active.data = active.sessions;
    renderSidebar(props);
    await flushSidebar();
    const bgRow = sessionRow('BG unread mobile');
    expect(bgRow).toBeDefined();
    expect(
      bgRow!.querySelector('[data-web-shell-session-background-running]'),
    ).not.toBeNull();
    expect(bgRow!.querySelector('[class*="sessionLoading"]')).toBeNull();
    // The either/or guard must actually displace the unread dot: without this,
    // dropping `&& !backgroundRunning` stacks both dots in the same left slot
    // and every assertion above still holds.
    expect(
      bgRow!.querySelector('[data-web-shell-session-completed-unread]'),
    ).toBeNull();

    // The displacement is temporary, not a lost unread state: once background
    // work clears, the same row must show the unread cue again.
    active.sessions = [
      { ...session, hasActivePrompt: false, hasRunningBackgroundTasks: false },
    ];
    active.data = active.sessions;
    renderSidebar(props);
    await flushSidebar();
    const settledRow = sessionRow('BG unread mobile');
    expect(settledRow).toBeDefined();
    expect(
      settledRow!.querySelector('[data-web-shell-session-completed-unread]'),
    ).not.toBeNull();
    expect(
      settledRow!.querySelector('[data-web-shell-session-background-running]'),
    ).toBeNull();
  });

  it('does not manufacture an unread cue when only background work starts and finishes', async () => {
    setTouchMedia(true);
    const session = {
      sessionId: 'bg-only',
      workspaceCwd: '/tmp/project',
      displayName: 'BG only mobile',
      hasActivePrompt: false,
    };
    const props = {
      mobileOpen: true,
      layout: 'rail' as const,
      containerWidth: 390,
    };
    const unreadDot = () => {
      const found = sessionRow('BG only mobile');
      expect(found).toBeDefined();
      return found!.querySelector('[data-web-shell-session-completed-unread]');
    };

    // The row never ran a turn, so it is read throughout. Only the background
    // flag moves: counting background work as "running" in the promotion
    // tracker would delete the id on start and re-add it on finish, inventing
    // an unread cue for a row the user never left unread.
    active.sessions = [{ ...session, hasRunningBackgroundTasks: false }];
    active.data = active.sessions;
    renderSidebar(props);
    await flushSidebar();
    expect(unreadDot()).toBeNull();

    active.sessions = [{ ...session, hasRunningBackgroundTasks: true }];
    active.data = active.sessions;
    renderSidebar(props);
    await flushSidebar();
    const bgOnlyRow = sessionRow('BG only mobile');
    expect(bgOnlyRow).toBeDefined();
    expect(
      bgOnlyRow!.querySelector('[data-web-shell-session-background-running]'),
    ).not.toBeNull();
    expect(unreadDot()).toBeNull();

    active.sessions = [{ ...session, hasRunningBackgroundTasks: false }];
    active.data = active.sessions;
    renderSidebar(props);
    await flushSidebar();
    expect(unreadDot()).toBeNull();
  });

  it('keeps the right spinner when an unread row resumes active work, because the unread dot owns the left slot', async () => {
    setTouchMedia(true);
    const session = {
      sessionId: 'work-unread',
      workspaceCwd: '/tmp/project',
      displayName: 'Work unread mobile',
    };
    const props = {
      mobileOpen: true,
      layout: 'rail' as const,
      containerWidth: 390,
    };

    // Negative control first: active work without an unread marker keeps the
    // left dot as the carrier and renders no right spinner.
    active.sessions = [
      {
        ...session,
        hasActivePrompt: false,
        activeWorkState: 'active' as const,
      },
    ];
    active.data = active.sessions;
    renderSidebar(props);
    await flushSidebar();
    const activeWorkRow = sessionRow('Work unread mobile');
    expect(activeWorkRow).toBeDefined();
    expect(
      activeWorkRow!.querySelector('[data-web-shell-session-active-work]'),
    ).not.toBeNull();
    expect(
      activeWorkRow!.querySelector('[class*="sessionLoading"]'),
    ).toBeNull();

    // Promote the row to unread through a real running->idle transition.
    active.sessions = [{ ...session, hasActivePrompt: true }];
    active.data = active.sessions;
    renderSidebar(props);
    await flushSidebar();
    active.sessions = [
      {
        ...session,
        hasActivePrompt: false,
        activeWorkState: 'active' as const,
      },
    ];
    active.data = active.sessions;
    renderSidebar(props);
    await flushSidebar();

    const unreadRow = sessionRow('Work unread mobile');
    expect(unreadRow).toBeDefined();
    expect(
      unreadRow!.querySelector('[data-web-shell-session-completed-unread]'),
    ).not.toBeNull();
    // The unread dot displaced the active-work dot, so the row would carry no
    // running cue at all if the right spinner were suppressed too.
    expect(
      unreadRow!.querySelector('[data-web-shell-session-active-work]'),
    ).toBeNull();
    expect(
      unreadRow!.querySelector('[class*="sessionLoading"]'),
    ).not.toBeNull();
  });

  it('activates data-narrow on 320px drawers with 36px actions, merges running indicators, and puts PR/worktree in a second line', async () => {
    setTouchMedia(true);
    active.sessions = [
      makeSession('pr-running', {
        displayName: 'Multi PR running session',
        hasActivePrompt: true,
        prs: [
          {
            number: 19867,
            url: 'https://github.com/o/r/pull/19867',
            state: 'open',
          },
        ],
      }),
      makeSession('wt-idle', {
        displayName: 'Worktree session',
        worktree: {
          slug: 'wt-1',
          branch: 'feat/mobile-fix',
          path: '/tmp/project/.qwen/worktrees/wt-1',
        },
      }),
      makeSession('plain-idle', {
        displayName: 'Plain idle session',
      }),
    ];
    active.data = active.sessions;
    renderSidebar({
      mobileOpen: true,
      layout: 'rail',
      containerWidth: 320,
    });
    await flushSidebar();

    const aside = container.querySelector('aside')!;
    expect(aside.hasAttribute('data-narrow')).toBe(true);
    expect(aside.hasAttribute('data-ultra-narrow')).toBe(false);

    const prRow = sessionRow('Multi PR running session')!;
    const wtRow = sessionRow('Worktree session')!;
    const plainRow = sessionRow('Plain idle session')!;
    expect(prRow).toBeDefined();
    expect(wtRow).toBeDefined();
    expect(plainRow).toBeDefined();

    // 320px drawer keeps 36px touch action slot (not ultra-narrow 26px).
    const metaSlot = prRow.querySelector<HTMLElement>(
      '[class*="sessionMetaSlot"]',
    )!;
    expect(metaSlot.style.getPropertyValue('--session-actions-width')).toBe(
      '36px',
    );

    // Running state is merged onto the left pulsing dot with aria-label, omitting duplicate right spinner.
    const runningDot = prRow.querySelector<HTMLElement>(
      '[data-web-shell-session-running]',
    )!;
    expect(runningDot).not.toBeNull();
    expect(runningDot.getAttribute('role')).toBe('img');
    expect(runningDot.getAttribute('aria-label')).toBe('Running');
    expect(prRow.querySelector('[class*="sessionLoading"]')).toBeNull();

    // PR and worktree rows render the secondary metadata row; plain rows stay single-line.
    expect(
      prRow.querySelector('[data-web-shell-session-secondary-meta]'),
    ).not.toBeNull();
    expect(
      wtRow.querySelector(
        '[data-web-shell-session-secondary-meta] [data-web-shell-session-worktree]',
      )?.textContent,
    ).toContain('feat/mobile-fix');
    expect(
      plainRow.querySelector('[data-web-shell-session-secondary-meta]'),
    ).toBeNull();
  });

  it('marks an open drawer as an action sheet on a fine-pointer host too', async () => {
    // Every device-emulated drawer e2e run is coarse, so the drawer arm of the
    // drawer-OR-coarse union needs a fine-pointer witness: a desktop user who
    // narrows the window gets the two-line DOM and must get the touch layout
    // with it, not base absolute positioning over the title.
    setTouchMedia(false);
    active.sessions = [makeSession('alpha', { displayName: 'Alpha session' })];
    active.data = active.sessions;
    renderSidebar({ mobileOpen: true, layout: 'rail', containerWidth: 390 });
    await flushSidebar();
    expect(
      container.querySelector('aside')!.hasAttribute('data-action-sheet'),
    ).toBe(true);

    renderSidebar({ mobileOpen: false, layout: 'rail', containerWidth: 1280 });
    await flushSidebar();
    expect(
      container.querySelector('aside')!.hasAttribute('data-action-sheet'),
    ).toBe(false);
  });

  // The preview renders the whole session surface with its own `.sidebar` root,
  // so the component-level two-line DOM inside it needs the attribute on that
  // root as well — otherwise its More button falls back to 26px and the 40px row
  // / 36px slot sizing stops matching the DOM it contains. Each arm mounts
  // fresh: the touch media state is read once on mount, so re-rendering the same
  // root would keep the previous arm's answer.
  it.each([
    ['coarse', true],
    ['fine', false],
  ] as const)(
    'carries the action-sheet attribute into the rail Home preview on a %s pointer',
    async (_label, coarse) => {
      setTouchMedia(coarse);
      active.sessions = [
        makeSession('alpha', { displayName: 'Alpha session' }),
      ];
      active.data = active.sessions;
      renderSidebar({ collapsed: true, layout: 'rail', containerWidth: 1280 });
      await flushSidebar();
      expect(
        container.querySelector('aside')!.hasAttribute('data-action-sheet'),
      ).toBe(coarse);

      const home = container.querySelector<HTMLButtonElement>(
        '[data-web-shell-home-trigger]',
      );
      expect(home).not.toBeNull();
      const hover = new PointerEvent('pointerover', { bubbles: true });
      Object.defineProperty(hover, 'pointerType', { value: 'mouse' });
      act(() => home!.dispatchEvent(hover));
      await flushSidebar();
      const preview = document.querySelector('[data-web-shell-home-popover]');
      expect(preview).not.toBeNull();
      expect(preview!.querySelector('[class*="sessionRow"]')).not.toBeNull();
      expect(preview!.hasAttribute('data-action-sheet')).toBe(coarse);
    },
  );

  it('promotes Live in the phone navigation sheet only when realtime voice is enabled in capabilities', async () => {
    const navLabels = () => {
      const sheet = portalRoot.querySelector('[data-web-shell-sidebar-more]')!;
      return Array.from(sheet.querySelectorAll('nav button')).map((b) =>
        b.getAttribute('aria-label'),
      );
    };
    const openSheet = () =>
      act(() =>
        container
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-navigation-trigger]',
          )!
          .click(),
      );

    // Disabled baseline: Live stays in the tools section after Channels.
    renderSidebar({
      layout: 'rail',
      mobileOpen: true,
      containerWidth: 390,
      showLive: true,
      onOpenLive: () => {},
      onOpenEventInbox: () => {},
      canOpenSessionsOverview: true,
      footer: { items: ['sessionsOverview'] },
      primaryNav: {
        items: ['eventInbox', 'channels', 'live', 'goals', 'plugins'],
      },
    });
    await flushSidebar();
    openSheet();
    const disabledLabels = navLabels();
    expect(disabledLabels.indexOf('Live monitor')).toBe(-1);
    expect(disabledLabels.indexOf('Live')).toBeGreaterThan(
      disabledLabels.indexOf('Channels'),
    );

    // Enabled via realtime_voice_web: Live moves right below Home / Session Overview.
    workspace.capabilities = {
      ...fullCapabilities,
      features: [...fullCapabilities.features, 'realtime_voice_web'],
      workspaceCwd: '/tmp/project',
    };
    renderSidebar({
      layout: 'rail',
      mobileOpen: true,
      containerWidth: 390,
      showLive: true,
      onOpenLive: () => {},
      onOpenEventInbox: () => {},
      canOpenSessionsOverview: true,
      footer: { items: ['sessionsOverview'] },
      primaryNav: {
        items: ['eventInbox', 'channels', 'live', 'goals', 'plugins'],
      },
    });
    await flushSidebar();
    const enabledLabels = navLabels();
    expect(enabledLabels.indexOf('Live monitor')).toBe(-1);
    expect(enabledLabels.indexOf('Live')).toBeLessThan(
      enabledLabels.indexOf('Event Inbox'),
    );
    expect(enabledLabels.indexOf('Live')).toBeLessThan(
      enabledLabels.indexOf('Channels'),
    );

    // Multi-workspace fallback: when workspace-scoped capabilities omit
    // daemon-global Live features, connection.capabilities still promotes Live.
    workspace.capabilities = {
      ...fullCapabilities,
      features: [...fullCapabilities.features],
      workspaceCwd: '/tmp/project',
    };
    connection.capabilities = {
      ...fullCapabilities,
      features: [...fullCapabilities.features, 'realtime_voice_web'],
      workspaceCwd: '/tmp/primary',
    };
    try {
      renderSidebar({
        layout: 'rail',
        mobileOpen: true,
        containerWidth: 390,
        showLive: true,
        onOpenLive: () => {},
        onOpenEventInbox: () => {},
        canOpenSessionsOverview: true,
        footer: { items: ['sessionsOverview'] },
        primaryNav: {
          items: ['eventInbox', 'channels', 'live', 'goals', 'plugins'],
        },
      });
      await flushSidebar();
      const connectionFallbackLabels = navLabels();
      expect(connectionFallbackLabels.indexOf('Live monitor')).toBe(-1);
      expect(connectionFallbackLabels.indexOf('Live')).toBeLessThan(
        connectionFallbackLabels.indexOf('Event Inbox'),
      );
      expect(connectionFallbackLabels.indexOf('Live')).toBeLessThan(
        connectionFallbackLabels.indexOf('Channels'),
      );
    } finally {
      connection.capabilities = undefined;
    }
  });
});
