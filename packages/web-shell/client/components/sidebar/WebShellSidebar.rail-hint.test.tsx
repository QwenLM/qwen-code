// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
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

function makePointerEvent(
  type: string,
  init: { pointerType?: string; pointerId?: number } = {},
): PointerEvent {
  const event = new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
  });
  Object.defineProperty(event, 'pointerType', {
    value: init.pointerType ?? 'touch',
  });
  Object.defineProperty(event, 'pointerId', {
    value: init.pointerId ?? 1,
  });
  return event;
}

function sessionRow(label: string): HTMLElement {
  return Array.from(
    container.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
  ).find((row) => row.textContent?.includes(label))!;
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
  active.sessions = [makeSession('alpha', { displayName: 'Alpha session' })];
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

describe('WebShellSidebar rail hints, hover suppression, and nested overlays', () => {
  it('suppresses rail Home tooltip and desktop SessionDetailsTooltip hover popovers in mobile/touch drawers', async () => {
    setTouchMedia(true);
    renderSidebar({
      mobileOpen: true,
      layout: 'rail',
      containerWidth: 481,
    });
    await flushSidebar();

    // Focusing or hovering the Home rail button in mobileOpen must never show the tooltip.
    const homeButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-home-trigger]',
    )!;
    expect(homeButton).not.toBeNull();
    act(() => {
      homeButton.focus();
    });
    act(() => {
      homeButton.dispatchEvent(
        makePointerEvent('pointerover', { pointerType: 'mouse' }),
      );
    });
    await flushSidebar();
    expect(document.querySelector('[role="tooltip"]')).toBeNull();

    // Pointer-hovering a session row in mobileOpen/touch must not open the desktop details popover.
    const row = sessionRow('Alpha session');
    expect(row).toBeDefined();
    await act(async () => {
      row.dispatchEvent(new Event('pointerover', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    expect(
      document.querySelector('[data-web-shell-session-details-content]'),
    ).toBeNull();
  });

  it('requires :focus-visible for desktop rail navigation hints', async () => {
    setTouchMedia(false);
    renderSidebar({
      mobileOpen: false,
      layout: 'rail',
      containerWidth: 1280,
    });
    await flushSidebar();

    const homeButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-home-trigger]',
    )!;
    const matchesSpy = vi.spyOn(homeButton, 'matches').mockReturnValue(false);
    try {
      act(() => {
        homeButton.focus();
      });
      await flushSidebar();
      expect(document.querySelector('[role="tooltip"]')).toBeNull();

      act(() => {
        homeButton.blur();
      });
      matchesSpy.mockReturnValue(true);
      act(() => {
        homeButton.focus();
      });
      await flushSidebar();
      expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
        'Home',
      );
    } finally {
      matchesSpy.mockRestore();
    }
  });

  it('keeps mouse hover details and the rail-hint gate open on a coarse-pointer docked sidebar', async () => {
    // Pointer capability alone must not suppress hover surfaces: an iPad with a
    // trackpad or a Surface in tablet mode reports a coarse primary pointer, and
    // WorkspaceDetailsTooltip / SessionDetailsTooltip have no sheet equivalent.
    // The rail arm below witnesses the component gate with :focus-visible
    // stubbed; on a real daemon Chromium does not render that label on keyboard
    // focus while WebKit does, a pre-existing engine gap recorded in the design
    // doc rather than claimed here.
    setTouchMedia(true);
    renderSidebar({
      mobileOpen: false,
      layout: 'rail',
      containerWidth: 1280,
    });
    await flushSidebar();

    const row = sessionRow('Alpha session');
    expect(row).toBeDefined();
    await act(async () => {
      row.dispatchEvent(
        makePointerEvent('pointerover', { pointerType: 'mouse' }),
      );
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
    expect(
      document.querySelector('[data-web-shell-session-details-content]'),
    ).not.toBeNull();

    const homeButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-home-trigger]',
    )!;
    const matchesSpy = vi.spyOn(homeButton, 'matches').mockReturnValue(true);
    try {
      act(() => {
        homeButton.focus();
      });
      await flushSidebar();
      expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
        'Home',
      );
    } finally {
      matchesSpy.mockRestore();
    }

    // Negative control: opening the drawer on the same coarse host suppresses
    // both again, so the two survivals above are caused by the drawer-only gate.
    renderSidebar({
      mobileOpen: true,
      layout: 'rail',
      containerWidth: 481,
    });
    await flushSidebar();
    const drawerRow = sessionRow('Alpha session');
    await act(async () => {
      drawerRow.dispatchEvent(
        makePointerEvent('pointerover', { pointerType: 'mouse' }),
      );
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
    expect(
      document.querySelector('[data-web-shell-session-details-content]'),
    ).toBeNull();
    const drawerHome = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-home-trigger]',
    )!;
    const drawerMatches = vi.spyOn(drawerHome, 'matches').mockReturnValue(true);
    try {
      act(() => {
        drawerHome.focus();
      });
      await flushSidebar();
      expect(document.querySelector('[role="tooltip"]')).toBeNull();
    } finally {
      drawerMatches.mockRestore();
    }
  });

  it('suppresses hover details while the touch action sheet is open on a coarse-pointer docked sidebar', async () => {
    // On a coarse-pointer docked sidebar `mobileOpen` is false, so the
    // `actionSheetTarget !== null` operand in SidebarHoverSuppressionContext is
    // the only thing keeping a hover popover from painting over or behind an
    // open action sheet.
    setTouchMedia(true);
    renderSidebar({
      mobileOpen: false,
      layout: 'rail',
      containerWidth: 1280,
    });
    await flushSidebar();

    const row = sessionRow('Alpha session');
    expect(row).toBeDefined();
    const hoverRow = async () => {
      await act(async () => {
        row.dispatchEvent(
          makePointerEvent('pointerover', { pointerType: 'mouse' }),
        );
        await new Promise((resolve) => setTimeout(resolve, 400));
      });
    };

    // Positive control before opening the sheet: hover details work here.
    await hoverRow();
    expect(
      document.querySelector('[data-web-shell-session-details-content]'),
    ).not.toBeNull();

    const more = row.querySelector<HTMLButtonElement>(
      'button[aria-label="More actions"]',
    )!;
    expect(more).not.toBeNull();
    act(() => {
      click(more);
    });
    await flushSidebar();
    const sheet = actionSheet();
    expect(sheet).not.toBeNull();

    // While the sheet is open, hovering the row must not mount hover details.
    await hoverRow();
    expect(
      document.querySelector('[data-web-shell-session-details-content]'),
    ).toBeNull();

    // Closing the sheet restores hover details on the same docked coarse row.
    act(() => {
      sheet!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    await flushSidebar();
    expect(actionSheet()).toBeNull();

    await hoverRow();
    expect(
      document.querySelector('[data-web-shell-session-details-content]'),
    ).not.toBeNull();
  });

  it('lets the rail-hint helper decide the pointer kind, so a pen hover keeps its label', async () => {
    // The caller used to return early for every non-mouse pointer, which made
    // the helper's `pointerType !== 'touch'` arm unreachable for pen even though
    // the design calls the helper the single owner of the decision.
    setTouchMedia(true);
    renderSidebar({ mobileOpen: false, layout: 'rail', containerWidth: 1280 });
    await flushSidebar();
    const rail = container.querySelector<HTMLElement>(
      '[data-web-shell-navigation-rail]',
    )!;
    const home = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-home-trigger]',
    )!;

    await act(async () => {
      home.dispatchEvent(
        makePointerEvent('pointerover', { pointerType: 'pen' }),
      );
    });
    await flushSidebar();
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
      'Home',
    );

    // Touch is still rejected by the helper, not by a caller-side guard.
    await act(async () => {
      rail.dispatchEvent(
        makePointerEvent('pointerout', { pointerType: 'pen' }),
      );
      home.dispatchEvent(
        makePointerEvent('pointerover', { pointerType: 'touch' }),
      );
    });
    await flushSidebar();
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
  });

  it('keeps the collapsed session surface open across pointermove and interact-outside inside a nested submenu', async () => {
    // Both SidebarSessionSurface guards — document pointermove hover-close and
    // PopoverContent onInteractOutside — must classify a portaled submenu
    // (`[data-slot="dropdown-menu-sub-content"]`) as inside the surface. The
    // slot name itself is pinned against a real Radix submenu in
    // SessionSortMenu.test.tsx.
    setTouchMedia(false);
    renderSidebar({ collapsed: true, containerWidth: 1280 });
    await flushSidebar();
    const trigger = container.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-trigger]',
    );
    expect(trigger).not.toBeNull();
    const openSwitcher = async () => {
      act(() => {
        trigger!.dispatchEvent(
          new PointerEvent('pointerover', { bubbles: true }),
        );
      });
      await flushSidebar();
    };
    const switcher = () =>
      document.querySelector<HTMLElement>(
        '[data-web-shell-collapsed-session-switcher]',
      );

    await openSwitcher();
    expect(switcher()?.dataset.state).toBe('open');

    const submenu = document.createElement('div');
    submenu.setAttribute('data-slot', 'dropdown-menu-sub-content');
    const item = document.createElement('button');
    submenu.appendChild(item);
    document.body.appendChild(submenu);

    const outside = document.createElement('div');
    document.body.appendChild(outside);

    // Arm 1: pointermove inside the submenu cancels the 150ms hover-close timer.
    const move = async (node: HTMLElement) => {
      act(() => {
        node.dispatchEvent(new PointerEvent('pointermove', { bubbles: true }));
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 250));
      });
    };
    await move(item);
    expect(switcher()?.dataset.state).toBe('open');

    // Arm 2: clicking inside the submenu triggers Radix onInteractOutside
    // (DismissableLayer defers button-0 pointerdown until the matching click)
    // and must be prevented from dismissing the surface.
    const press = async (node: HTMLElement) => {
      act(() => {
        node.dispatchEvent(
          new PointerEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            button: 0,
          }),
        );
        node.dispatchEvent(
          new PointerEvent('pointerup', {
            bubbles: true,
            cancelable: true,
            button: 0,
          }),
        );
        node.click();
      });
      await flushSidebar();
    };
    await press(item);
    expect(switcher()?.dataset.state).toBe('open');

    // Negative control for Arm 2: pressing outside dismisses the surface.
    await press(outside);
    const afterOutsidePress = switcher();
    expect(
      afterOutsidePress === null ||
        afterOutsidePress.dataset.state === 'closed',
    ).toBe(true);

    // Radix defers onCloseAutoFocus, which resets the pointer-open flag.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // Negative control for Arm 1: reopening and moving outside closes after the
    // hover delay, proving pointermove's guard was live rather than inert.
    await openSwitcher();
    expect(switcher()?.dataset.state).toBe('open');
    await move(outside);
    const afterOutsideMove = switcher();
    expect(
      afterOutsideMove === null || afterOutsideMove.dataset.state === 'closed',
    ).toBe(true);
  });
});
