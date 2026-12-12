// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonSessionGroupCatalog,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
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
import { LONG_PRESS_DELAY_MS } from './use-long-press';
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

let mockLivePresence: {
  state: 'starting' | 'connected' | 'idle';
  coordinator?: { sessionId?: string };
  callId?: string;
} | null = null;

vi.mock('../../live/live-presence', () => ({
  useLivePresence: () => mockLivePresence,
}));

const { I18nProvider } = await import('../../i18n');
const { WebShellPortalRootContext } = await import('../../portalRoot');
const { AutofixPrContext } = await import('../autofixPr/AutofixPrContext');
const { indexAutofixPrWatches } = await import('../../utils/autofixPrWatches');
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
const updateSessionMetadataMock = vi.fn().mockResolvedValue({
  displayName: 'Renamed from dialog',
});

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
  init: {
    pointerType?: string;
    pointerId?: number;
    isPrimary?: boolean;
    clientX?: number;
    clientY?: number;
  } = {},
): Event {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: init.clientX ?? 20,
    clientY: init.clientY ?? 20,
  });
  Object.defineProperty(event, 'pointerType', {
    value: init.pointerType ?? 'touch',
  });
  Object.defineProperty(event, 'pointerId', { value: init.pointerId ?? 1 });
  Object.defineProperty(event, 'isPrimary', { value: init.isPrimary ?? true });
  return event;
}

const sessionAlpha: DaemonSessionSummary = makeSession('alpha', {
  displayName: 'Alpha touch session',
  workspaceCwd: '/tmp/project',
  branch: { name: 'feat/mobile-sheet' },
  updatedAt: '2026-11-28T10:00:00Z',
});
const sessionBeta: DaemonSessionSummary = makeSession('beta', {
  displayName: 'Beta touch session',
  workspaceCwd: '/tmp/project',
  updatedAt: '2026-11-28T10:01:00Z',
});

type DeferredGroupCatalog = {
  resolve: (catalog: DaemonSessionGroupCatalog) => void;
  reject: (reason: Error) => void;
};

async function settleInitialGroupCatalog(
  requests: DeferredGroupCatalog[],
): Promise<void> {
  for (const request of requests.splice(0)) {
    await act(async () => {
      request.resolve({ groups: [], colorOptions: ['red'] });
      await Promise.resolve();
    });
  }
}

function prepareDeferredGroupCatalogRequests(): DeferredGroupCatalog[] {
  active.sessions = [sessionAlpha, sessionBeta];
  active.data = active.sessions;
  const requests: DeferredGroupCatalog[] = [];
  workspaceActions.listSessionGroups.mockReset();
  workspaceActions.listSessionGroups.mockImplementation(
    () =>
      new Promise<DaemonSessionGroupCatalog>((resolve, reject) => {
        requests.push({ resolve, reject });
      }),
  );
  return requests;
}

function sessionRow(label: string): HTMLElement {
  return Array.from(
    container.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
  ).find((row) => row.textContent?.includes(label))!;
}

function actionSheet(): HTMLElement {
  return portalRoot.querySelector<HTMLElement>(
    '[data-web-shell-session-action-sheet]',
  )!;
}

function groupAction(sheet: HTMLElement): HTMLButtonElement {
  return Array.from(sheet.querySelectorAll<HTMLButtonElement>('button')).find(
    (button) => button.textContent?.includes('Group'),
  )!;
}

async function openDesktopGroupCatalog(
  label: string,
): Promise<HTMLButtonElement> {
  const more = sessionRow(label).querySelector<HTMLButtonElement>(
    'button[aria-label="More actions"]',
  )!;
  await act(async () => {
    more.dispatchEvent(
      makePointerEvent('pointerdown', { pointerType: 'mouse' }),
    );
    more.dispatchEvent(makePointerEvent('pointerup', { pointerType: 'mouse' }));
    click(more);
    await Promise.resolve();
  });
  const menuItems = Array.from(
    document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  );
  const item = menuItems.find((candidate) =>
    candidate.textContent?.includes('Group'),
  );
  expect(
    item,
    `Group action missing for ${label}; menu items: ${menuItems.map((entry) => entry.textContent).join(' | ')}`,
  ).toBeDefined();
  await act(async () => {
    click(item);
    await Promise.resolve();
  });
  return more;
}

async function openTouchGroupCatalog(label: string): Promise<void> {
  const more = sessionRow(label).querySelector<HTMLButtonElement>(
    'button[aria-label="More actions"]',
  )!;
  await act(async () => {
    click(more);
    await Promise.resolve();
  });
  await act(async () => {
    click(groupAction(actionSheet()));
    await Promise.resolve();
  });
}

async function reopenTouchGroupCatalog(label: string): Promise<void> {
  const close = actionSheet().querySelector<HTMLButtonElement>(
    'button[aria-label="close"]',
  )!;
  await act(async () => {
    click(close);
    await Promise.resolve();
  });
  await openTouchGroupCatalog(label);
}

async function assignActionSheetGroup(name: string): Promise<void> {
  const group = Array.from(
    actionSheet().querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
  ).find((button) => button.textContent?.includes(name))!;
  expect(group).toBeDefined();
  await act(async () => {
    click(group);
    await Promise.resolve();
  });
}

beforeEach(() => {
  mockLivePresence = null;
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
  updateSessionMetadataMock.mockClear();
  workspace.client.workspaceByCwd.mockImplementation(() => ({
    listWorkspaceSessions: vi.fn().mockResolvedValue([]),
    listSessionGroups: workspaceActions.listSessionGroups,
    updateSessionMetadata: updateSessionMetadataMock,
    updateSessionOrganization: workspaceActions.updateSessionOrganization,
    gitStatus: vi.fn().mockResolvedValue({ branch: 'main' }),
  }));
  active.sessions = [sessionAlpha];
  active.data = active.sessions;
  pinned.sessions = [];
  pinned.data = [];
  archived.sessions = [];
  archived.data = [];
  loadSession.mockClear();
  workspaceActions.updateSessionOrganization.mockClear();
  workspaceActions.updateSessionOrganization.mockResolvedValue(undefined);
  workspaceActions.listSessionGroups.mockResolvedValue({
    groups: [{ id: 'g-mobile', name: 'Mobile', color: 'blue' }],
    colorOptions: ['red', 'orange', 'yellow', 'green', 'blue', 'purple'],
  });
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

describe('WebShellSidebar touch actions (P0 + P1)', () => {
  it('collapses row actions to a single More button in touch mode and opens the bottom Action Sheet with details', async () => {
    setTouchMedia(true);
    renderSidebar();
    await flushSidebar();

    const row = Array.from(
      container.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
    ).find((el) => el.textContent?.includes('Alpha touch session'))!;
    expect(row).toBeDefined();

    // Only a single More actions trigger is rendered on touch (no inline Pin).
    const actionButtons = row.querySelectorAll(
      '[class*="sessionActions"] button',
    );
    expect(actionButtons).toHaveLength(1);
    expect(actionButtons[0]!.getAttribute('aria-label')).toBe('More actions');

    // Tapping More actions opens the Action Sheet without switching sessions.
    act(() => {
      click(actionButtons[0]!);
    });
    expect(loadSession).not.toHaveBeenCalled();

    const sheet = portalRoot.querySelector(
      '[data-web-shell-session-action-sheet]',
    );
    expect(sheet).not.toBeNull();
    expect(sheet?.textContent).toContain('Alpha touch session');
    expect(sheet?.textContent).toContain('/tmp/project');
    expect(sheet?.textContent).toContain('feat/mobile-sheet');
    expect(sheet?.textContent).toContain('alpha');
    expect(
      sheet?.querySelector('[data-web-shell-session-id-copy]'),
    ).not.toBeNull();
    expect(sheet?.textContent).toContain('Pin');
    expect(sheet?.textContent).toContain('Rename');
    expect(sheet?.textContent).toContain('Group');
    expect(sheet?.textContent).toContain('Archive');
    expect(sheet?.textContent).toContain('Delete');
  });

  it('routes touch rename through SessionRenameDialog and ignores double-click inline rename', async () => {
    vi.useFakeTimers();
    setTouchMedia(true);
    renderSidebar();
    await act(async () => {
      await Promise.resolve();
    });

    const row = Array.from(
      container.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
    ).find((el) => el.textContent?.includes('Alpha touch session'))!;

    // Double click does not enter inline rename on touch.
    act(() => {
      row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    expect(row.querySelector('input')).toBeNull();

    const moreButton = row.querySelector<HTMLButtonElement>(
      'button[aria-label="More actions"]',
    )!;
    act(() => {
      click(moreButton);
    });

    const sheet = portalRoot.querySelector(
      '[data-web-shell-session-action-sheet]',
    )!;
    const renameButton = Array.from(sheet.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Rename',
    )!;
    act(() => {
      click(renameButton);
    });
    act(() => {
      vi.runAllTimers();
    });

    // SessionRenameDialog opens instead of inline editor.
    const dialog = portalRoot.querySelector('[data-web-shell-dialog]');
    expect(dialog).not.toBeNull();
    const input = dialog!.querySelector('input') as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.value).toBe('Alpha touch session');

    const form = dialog!.querySelector('form')!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      setter?.call(input, 'Renamed from dialog');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
    });
    expect(updateSessionMetadataMock).toHaveBeenCalledWith('alpha', {
      displayName: 'Renamed from dialog',
    });
  });

  it('navigates to the in-sheet group picker and assigns a group on touch', async () => {
    setTouchMedia(true);
    renderSidebar();
    await flushSidebar();

    const moreButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="More actions"]',
    )!;
    act(() => {
      click(moreButton);
    });

    const sheet = portalRoot.querySelector(
      '[data-web-shell-session-action-sheet]',
    )!;
    const groupButton = Array.from(sheet.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Group'),
    )!;
    await act(async () => {
      click(groupButton);
      await Promise.resolve();
      await Promise.resolve();
    });

    const mobileGroup = Array.from(
      sheet.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
    ).find((b) => b.textContent?.includes('Mobile'))!;
    expect(mobileGroup).toBeDefined();

    await act(async () => {
      click(mobileGroup);
      await Promise.resolve();
    });
    expect(workspaceActions.updateSessionOrganization).toHaveBeenCalledWith(
      'alpha',
      { groupId: 'g-mobile', color: null },
    );
  });

  it('ignores an older touch catalog after a newer session wins', async () => {
    setTouchMedia(true);
    const requests = prepareDeferredGroupCatalogRequests();
    renderSidebar();
    await flushSidebar();
    await settleInitialGroupCatalog(requests);

    await openTouchGroupCatalog('Alpha touch session');
    expect(requests).toHaveLength(1);
    await reopenTouchGroupCatalog('Beta touch session');
    expect(requests).toHaveLength(2);

    await act(async () => {
      requests[1]!.resolve({
        groups: [{ id: 'b-touch', name: 'B touch', color: 'blue' }],
        colorOptions: ['blue'],
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(actionSheet().textContent).toContain('B touch');

    await act(async () => {
      requests[0]!.resolve({
        groups: [{ id: 'a-touch', name: 'A touch', color: 'red' }],
        colorOptions: ['red'],
      });
      await Promise.resolve();
    });
    expect(actionSheet().textContent).toContain('B touch');
    expect(actionSheet().textContent).not.toContain('A touch');

    await assignActionSheetGroup('B touch');
    expect(workspaceActions.updateSessionOrganization).toHaveBeenCalledWith(
      'beta',
      { groupId: 'b-touch', color: null },
    );
  });

  it('suppresses an older touch rejection after a newer picker starts', async () => {
    setTouchMedia(true);
    const requests = prepareDeferredGroupCatalogRequests();
    const onError = vi.fn();
    renderSidebar({ onError });
    await flushSidebar();
    await settleInitialGroupCatalog(requests);

    await openTouchGroupCatalog('Alpha touch session');
    await reopenTouchGroupCatalog('Beta touch session');
    expect(requests).toHaveLength(2);

    await act(async () => {
      requests[0]!.reject(new Error('late touch failure'));
      await Promise.resolve();
    });
    expect(onError).not.toHaveBeenCalled();

    await act(async () => {
      requests[1]!.resolve({
        groups: [{ id: 'b-touch', name: 'B touch', color: 'blue' }],
        colorOptions: ['blue'],
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onError).not.toHaveBeenCalled();
    expect(actionSheet().textContent).toContain('B touch');
    expect(actionSheet().textContent).not.toContain('A touch');
  });

  it('invalidates a pending catalog when the mobile drawer closes', async () => {
    setTouchMedia(true);
    const requests = prepareDeferredGroupCatalogRequests();
    const onError = vi.fn();
    renderSidebar({ mobileOpen: true, onError });
    await flushSidebar();
    await settleInitialGroupCatalog(requests);

    await openTouchGroupCatalog('Alpha touch session');
    expect(requests).toHaveLength(1);
    renderSidebar({ mobileOpen: false, onError });
    await flushSidebar();
    const sheet = portalRoot.querySelector<HTMLElement>(
      '[data-web-shell-session-action-sheet]',
    );
    expect(sheet === null || sheet.dataset.state === 'closed').toBe(true);

    await act(async () => {
      requests[0]!.reject(new Error('catalog arrived after drawer close'));
      await Promise.resolve();
    });
    expect(onError).not.toHaveBeenCalled();
  });

  it('suppresses a delayed desktop picker after hybrid long-press opens a sheet', async () => {
    setTouchMedia(false);
    const requests = prepareDeferredGroupCatalogRequests();
    renderSidebar();
    await flushSidebar();
    await settleInitialGroupCatalog(requests);

    const desktopTrigger = await openDesktopGroupCatalog('Alpha touch session');
    expect(requests).toHaveLength(1);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });

    vi.useFakeTimers();
    const betaTitle = sessionRow('Beta touch session').querySelector(
      '[data-web-shell-session-title]',
    )!;
    act(() => {
      betaTitle.dispatchEvent(makePointerEvent('pointerdown'));
      vi.advanceTimersByTime(LONG_PRESS_DELAY_MS);
    });
    expect(actionSheet().textContent).toContain('Beta touch session');
    act(() => {
      betaTitle.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      );
    });
    // The stable desktop More trigger remains mounted, reproducing the new
    // hybrid path that a detached temporary dropdown item alone cannot block.
    expect(desktopTrigger.isConnected).toBe(true);

    await act(async () => {
      requests[0]!.resolve({
        groups: [{ id: 'a-desktop', name: 'A desktop', color: 'red' }],
        colorOptions: ['red'],
      });
      await Promise.resolve();
    });
    expect(
      document.querySelector('[data-web-shell-session-group-menu]'),
    ).toBeNull();
    expect(actionSheet().textContent).not.toContain('A desktop');

    await act(async () => {
      click(groupAction(actionSheet()));
      await Promise.resolve();
    });
    expect(
      requests,
      `ActionSheet buttons: ${Array.from(
        actionSheet().querySelectorAll<HTMLButtonElement>('button'),
      )
        .map(
          (button) =>
            `${button.textContent} [aria=${button.getAttribute('aria-label')}; disabled=${button.disabled}]`,
        )
        .join(' | ')}`,
    ).toHaveLength(2);
    await act(async () => {
      requests[1]!.resolve({
        groups: [{ id: 'b-touch', name: 'B touch', color: 'blue' }],
        colorOptions: ['blue'],
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    await assignActionSheetGroup('B touch');
    expect(workspaceActions.updateSessionOrganization).toHaveBeenCalledWith(
      'beta',
      { groupId: 'b-touch', color: null },
    );
  });

  it('opens the Action Sheet on touch long-press without switching sessions', async () => {
    vi.useFakeTimers();
    setTouchMedia(true);
    renderSidebar();
    await act(async () => {
      await Promise.resolve();
    });

    const row = Array.from(
      container.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
    ).find((el) => el.textContent?.includes('Alpha touch session'))!;
    const title = row.querySelector('[data-web-shell-session-title]')!;

    act(() => {
      title.dispatchEvent(makePointerEvent('pointerdown'));
    });
    expect(row.dataset.pressing).toBe('true');

    act(() => {
      vi.advanceTimersByTime(LONG_PRESS_DELAY_MS);
    });
    expect(row.dataset.pressing).toBeUndefined();
    expect(
      portalRoot.querySelector('[data-web-shell-session-action-sheet]'),
    ).not.toBeNull();

    // Releasing the finger fires a trailing click which must be swallowed.
    act(() => {
      title.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      );
    });
    expect(loadSession).not.toHaveBeenCalled();
  });

  it('keeps workspace header actions unhidden and converged to WorkspaceMenu on mobileOpen', async () => {
    const onNewSession = vi.fn(() => true);
    renderSidebar({
      mobileOpen: true,
      onNewSession,
      workspaces: [
        {
          id: 'ws-primary',
          cwd: '/repo',
          primary: true,
          trusted: true,
          removable: false,
        },
        {
          id: 'ws-other',
          cwd: '/repo/other',
          primary: false,
          trusted: true,
          removable: true,
        },
      ],
    });
    await flushSidebar();

    const actionContainers = container.querySelectorAll<HTMLElement>(
      '[data-workspace-actions]',
    );
    expect(actionContainers.length).toBeGreaterThan(0);
    for (const box of actionContainers) {
      // No inline visibility: hidden lock on touch/mobile drawer.
      expect(box.style.visibility).not.toBe('hidden');
      const buttons = box.querySelectorAll('button');
      expect(buttons).toHaveLength(1);
      expect(buttons[0]!.getAttribute('aria-label')).toBe('Workspace actions');
    }
  });

  it('keeps desktop inline Pin + DropdownMenu unchanged when not touch and not mobileOpen', async () => {
    setTouchMedia(false);
    renderSidebar({
      mobileOpen: false,
      sessionActions: { inlineItems: ['pin'] },
    });
    await flushSidebar();

    const row = Array.from(
      container.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
    ).find((el) => el.textContent?.includes('Alpha touch session'))!;
    const actionButtons = row.querySelectorAll(
      '[class*="sessionActions"] button',
    );
    expect(actionButtons).toHaveLength(2);
    expect(actionButtons[0]!.getAttribute('aria-label')).toBe('Pin');
    expect(actionButtons[1]!.getAttribute('aria-label')).toBe('More actions');
  });

  it('supports touch long-press and finger taps on More in fine-pointer hybrid iPad layouts without opening a duplicate dropdown', async () => {
    vi.useFakeTimers();
    setTouchMedia(false);
    renderSidebar({
      mobileOpen: false,
      sessionActions: { inlineItems: ['pin'] },
    });
    await act(async () => {
      await Promise.resolve();
    });

    const row = Array.from(
      container.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
    ).find((el) => el.textContent?.includes('Alpha touch session'))!;
    const moreButton = row.querySelector<HTMLButtonElement>(
      'button[aria-label="More actions"]',
    )!;

    // Finger tap on the desktop More trigger opens Action Sheet, not DropdownMenu.
    act(() => {
      moreButton.dispatchEvent(
        makePointerEvent('pointerdown', { pointerType: 'touch' }),
      );
    });
    expect(
      portalRoot.querySelector('[data-web-shell-session-action-sheet]'),
    ).not.toBeNull();
    expect(
      portalRoot.querySelector('[data-slot="dropdown-menu-content"]'),
    ).toBeNull();

    // Dismiss sheet, then verify finger long-press on the row also opens it.
    const sheet = portalRoot.querySelector<HTMLElement>(
      '[data-web-shell-session-action-sheet]',
    )!;
    act(() => {
      sheet.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(
      portalRoot.querySelector('[data-web-shell-session-action-sheet]'),
    ).toBeNull();

    const title = row.querySelector('[data-web-shell-session-title]')!;
    act(() => {
      title.dispatchEvent(
        makePointerEvent('pointerdown', { pointerType: 'touch' }),
      );
      vi.advanceTimersByTime(500);
    });
    expect(
      portalRoot.querySelector('[data-web-shell-session-action-sheet]'),
    ).not.toBeNull();
    expect(loadSession).not.toHaveBeenCalled();
  });

  it('keeps Needs approval ahead of the live starting cue in Action Sheet details', async () => {
    setTouchMedia(true);
    mockLivePresence = {
      state: 'starting',
      coordinator: { sessionId: 'alpha' },
    };
    active.sessions = [
      makeSession('alpha', {
        displayName: 'Approval pending voice session',
        workspaceCwd: '/tmp/project',
        isWaitingForPermission: true,
      }),
    ];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();

    const moreButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="More actions"]',
    )!;
    act(() => {
      click(moreButton);
    });

    const sheet = portalRoot.querySelector(
      '[data-web-shell-session-action-sheet]',
    )!;
    expect(sheet.textContent).toContain('Needs approval');
    expect(sheet.textContent).not.toContain('Preparing voice chat');
  });

  it('keeps selection-mode standalone Action Sheet open with a translated workspace label', async () => {
    setTouchMedia(true);
    const standaloneCap = {
      ...fullCapabilities,
      features: [...fullCapabilities.features, 'standalone_sessions_v1'],
      workspaceCwd: '/tmp/project',
    };
    connection.capabilities = standaloneCap;
    workspace.capabilities = standaloneCap;
    (
      workspace.client as unknown as {
        listStandaloneSessionsPage?: ReturnType<typeof vi.fn>;
      }
    ).listStandaloneSessionsPage = vi.fn().mockResolvedValue({
      sessions: [
        {
          sessionId: 'standalone-1',
          displayName: 'Quick no-workspace note',
          workspaceCwd: '/private/standalone/standalone-1',
          updatedAt: '2026-11-28T10:00:00Z',
          context: { kind: 'standalone' },
        },
      ],
    });
    renderSidebar({
      onLoadStandaloneSession: vi.fn(),
      onStandaloneNotice: vi.fn(),
    });

    let standaloneRow: HTMLElement | undefined;
    await vi.waitFor(() => {
      standaloneRow = Array.from(
        container.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
      ).find((el) => el.textContent?.includes('Quick no-workspace note'));
      expect(standaloneRow).toBeDefined();
    });
    const selectSessions = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Select sessions"]',
    );
    expect(selectSessions).not.toBeNull();
    act(() => {
      click(selectSessions!);
    });
    expect(selectSessions?.getAttribute('aria-pressed')).toBe('true');
    await flushSidebar();
    let moreButton: HTMLButtonElement | null | undefined;
    await vi.waitFor(() => {
      standaloneRow = Array.from(
        container.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
      ).find((el) => el.textContent?.includes('Quick no-workspace note'));
      expect(standaloneRow).toBeDefined();
      moreButton = standaloneRow?.querySelector<HTMLButtonElement>(
        'button[aria-label="More actions"]',
      );
      expect(moreButton).not.toBeNull();
    });
    act(() => {
      click(moreButton!);
    });

    const sheet = portalRoot.querySelector(
      '[data-web-shell-session-action-sheet]',
    );
    expect(sheet).not.toBeNull();
    expect(sheet?.getAttribute('data-state')).toBe('open');
    expect(sheet?.textContent).toContain('No workspace');
    expect(sheet?.textContent).not.toContain(
      'sidebar.standaloneWorkspaceLabel',
    );
    expect(sheet?.textContent).not.toContain(
      '/private/standalone/standalone-1',
    );
  });

  it('swallows the long-press release click on a portaled sheet button and restores focus on Escape', async () => {
    vi.useFakeTimers();
    setTouchMedia(true);
    renderSidebar();
    await act(async () => {
      await Promise.resolve();
    });

    const row = Array.from(
      container.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
    ).find((el) => el.textContent?.includes('Alpha touch session'))!;
    const title = row.querySelector('[data-web-shell-session-title]')!;
    const moreBtn = row.querySelector<HTMLButtonElement>(
      'button[aria-label="More actions"]',
    )!;

    act(() => {
      title.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 11 }));
      vi.advanceTimersByTime(500);
    });

    const sheet = portalRoot.querySelector<HTMLElement>(
      '[data-web-shell-session-action-sheet]',
    )!;
    expect(sheet).not.toBeNull();

    // Release click hit-tested against Pin inside the freshly mounted sheet
    // must be swallowed rather than running Pin immediately.
    const pinButton = Array.from(sheet.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Pin'),
    )!;
    act(() => {
      window.dispatchEvent(makePointerEvent('pointerup', { pointerId: 11 }));
      pinButton.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      );
    });
    expect(workspaceActions.updateSessionOrganization).not.toHaveBeenCalled();

    // Dismissing the long-press sheet via Escape restores focus to the row's
    // More trigger rather than dropping focus to document.body.
    act(() => {
      sheet.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    act(() => {
      vi.runAllTimers();
    });
    expect(document.activeElement).toBe(moreBtn);
  });

  it('aligns --session-actions-width with the <=280px ultra-narrow host', async () => {
    setTouchMedia(true);
    renderSidebar({ containerWidth: 260 });
    await flushSidebar();

    const aside = container.querySelector('aside')!;
    // This is a docked embedded host, so `data-ultra-narrow` is what drives the
    // compact controls. `data-narrow` is drawer-scoped — every rule consuming it
    // sits under `.sidebar.mobileOpen` — so it is not the attribute to pin here.
    expect(aside.hasAttribute('data-ultra-narrow')).toBe(true);
    const metaSlot = container.querySelector<HTMLElement>(
      '[class*="sessionMetaSlot"]',
    )!;
    expect(metaSlot.style.getPropertyValue('--session-actions-width')).toBe(
      '26px',
    );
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

  it('surfaces and triggers /autofix-pr actions inside the touch Action Sheet for open PR rows', async () => {
    setTouchMedia(true);
    const startInNewSession = vi.fn().mockResolvedValue(undefined);
    const startInSession = vi.fn().mockResolvedValue(undefined);
    const lists = new Map([['', { available: true, watches: [] }]]);
    const autofixCtx = {
      watchIndex: indexAutofixPrWatches(lists, new Map([['', '/tmp/project']])),
      lists,
      error: null,
      loaded: true,
      reload: vi.fn().mockResolvedValue(undefined),
      canStartInWorkspace: () => true,
      startInNewSession,
      startInSession,
      openWatch: vi.fn().mockResolvedValue(undefined),
    };
    active.sessions = [
      makeSession('alpha', {
        displayName: 'Open PR touch session',
        workspaceCwd: '/tmp/project',
        prs: [
          {
            number: 9501,
            url: 'https://github.com/o/r/pull/9501',
            state: 'open',
          },
        ],
      }),
    ];
    active.data = active.sessions;

    act(() => {
      root?.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <AutofixPrContext.Provider value={autofixCtx}>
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
                onError={() => {}}
              />
            </AutofixPrContext.Provider>
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
    await flushSidebar();

    const moreBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="More actions"]',
    )!;
    act(() => {
      click(moreBtn);
    });

    const sheet = portalRoot.querySelector<HTMLElement>(
      '[data-web-shell-session-action-sheet]',
    )!;
    expect(sheet).not.toBeNull();
    // Both the embedded details PR row compact button and the sheet action item
    // are wired for touch parity with desktop.
    expect(
      sheet.querySelector('[data-testid="autofix-pr-action"]'),
    ).not.toBeNull();
    const autofixAction = Array.from(sheet.querySelectorAll('button')).find(
      (b) =>
        b.textContent?.includes('#9501') && b.textContent?.includes('Autofix'),
    );
    expect(autofixAction).toBeDefined();
    act(() => {
      click(autofixAction!);
    });
    expect(startInSession).toHaveBeenCalledTimes(1);
    expect(startInSession.mock.calls[0]?.[0]).toEqual({
      prompt: '/autofix-pr https://github.com/o/r/pull/9501 --in-place --watch',
      sessionId: 'alpha',
      workspaceCwd: '/tmp/project',
    });
    expect(startInNewSession).not.toHaveBeenCalled();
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

    const row = Array.from(
      container.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
    ).find((r) => r.textContent?.includes('Plain branch session'))!;
    expect(row).toBeDefined();
    expect(row.querySelector('[class*="sessionGitIcon"]')).not.toBeNull();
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
    const row = () =>
      Array.from(
        container.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
      ).find((r) => r.textContent?.includes('BG unread mobile'));

    active.sessions = [{ ...session, hasActivePrompt: true }];
    active.data = active.sessions;
    renderSidebar(props);
    await flushSidebar();
    // Hoist the lookup: `expect(row()?.querySelector(...)).not.toBeNull()` also
    // passes when no row matched at all, because undefined is not null.
    const runningRow = row();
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
    const promotedRow = row();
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
    const bgRow = row();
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
    const settledRow = row();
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
    const row = () =>
      Array.from(
        container.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
      ).find((r) => r.textContent?.includes('BG only mobile'));
    const unreadDot = () => {
      const found = row();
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
    const bgOnlyRow = row();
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
    const row = () =>
      Array.from(
        container.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
      ).find((r) => r.textContent?.includes('Work unread mobile'));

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
    const activeWorkRow = row();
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

    const unreadRow = row();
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

  it('activates data-narrow on 390px/320px rail drawers with 36px actions, merges running indicators, and puts PR/worktree in a second line', async () => {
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
      containerWidth: 390,
    });
    await flushSidebar();

    const aside = container.querySelector('aside')!;
    expect(aside.hasAttribute('data-narrow')).toBe(true);
    expect(aside.hasAttribute('data-ultra-narrow')).toBe(false);

    const rows = Array.from(
      container.querySelectorAll<HTMLElement>('[role="button"][tabindex="0"]'),
    );
    const prRow = rows.find((r) =>
      r.textContent?.includes('Multi PR running session'),
    )!;
    const wtRow = rows.find((r) =>
      r.textContent?.includes('Worktree session'),
    )!;
    const plainRow = rows.find((r) =>
      r.textContent?.includes('Plain idle session'),
    )!;

    // 390px drawer keeps 36px touch action slot (not ultra-narrow 26px).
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

  it('opens SessionActionSheet when tapping a mobile sidebar PR badge without switching sessions', async () => {
    setTouchMedia(true);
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
    const sheet = portalRoot.querySelector<HTMLElement>(
      '[data-web-shell-session-action-sheet]',
    );
    expect(sheet).not.toBeNull();
    expect(sheet?.textContent).toContain('#19802');
    // Inside the Action Sheet, the GitHub external link remains available.
    expect(
      sheet?.querySelector('a[href="https://github.com/o/r/pull/19802"]'),
    ).not.toBeNull();
  });

  it('suppresses rail Home tooltip and desktop SessionDetailsTooltip hover popovers in mobile/touch drawers', async () => {
    setTouchMedia(true);
    active.sessions = [makeSession('alpha', { displayName: 'Alpha session' })];
    active.data = active.sessions;
    renderSidebar({
      mobileOpen: true,
      layout: 'rail',
      containerWidth: 390,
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
    const pointerHover = new PointerEvent('pointerover', { bubbles: true });
    Object.defineProperty(pointerHover, 'pointerType', { value: 'mouse' });
    act(() => {
      homeButton.dispatchEvent(pointerHover);
    });
    await flushSidebar();
    expect(document.querySelector('[role="tooltip"]')).toBeNull();

    // Pointer-hovering a session row in mobileOpen/touch must not open the desktop details popover.
    const row = container.querySelector<HTMLElement>(
      '[role="button"][tabindex="0"]',
    )!;
    await act(async () => {
      const rowHover = new Event('pointerover', { bubbles: true });
      row.dispatchEvent(rowHover);
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    expect(
      document.querySelector('[data-web-shell-session-details-content]'),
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

  it('keeps the collapsed session surface open while the pointer is inside a nested submenu', async () => {
    // The hover-close guard runs on document pointermove, so a submenu portaled
    // outside the popover content must classify as inside. The slot name is
    // pinned against a real Radix submenu in SessionSortMenu.test.tsx; here the
    // call site itself is exercised, with the negative control proving the
    // guard is live rather than the surface simply never closing.
    setTouchMedia(false);
    renderSidebar({ collapsed: true, containerWidth: 1280 });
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
    const switcher = () =>
      document.querySelector<HTMLElement>(
        '[data-web-shell-collapsed-session-switcher]',
      );
    expect(switcher()?.dataset.state).toBe('open');

    const submenu = document.createElement('div');
    submenu.setAttribute('data-slot', 'dropdown-menu-sub-content');
    const item = document.createElement('button');
    submenu.appendChild(item);
    document.body.appendChild(submenu);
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

    const outside = document.createElement('div');
    document.body.appendChild(outside);
    await move(outside);
    const after = switcher();
    expect(after === null || after.dataset.state === 'closed').toBe(true);
  });

  it('requires :focus-visible for desktop rail navigation hints', async () => {
    setTouchMedia(false);
    active.sessions = [makeSession('alpha', { displayName: 'Alpha session' })];
    active.data = active.sessions;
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
    active.sessions = [makeSession('alpha', { displayName: 'Alpha session' })];
    active.data = active.sessions;
    renderSidebar({
      mobileOpen: false,
      layout: 'rail',
      containerWidth: 1280,
    });
    await flushSidebar();

    const row = container.querySelector<HTMLElement>(
      '[role="button"][tabindex="0"]',
    )!;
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
      containerWidth: 390,
    });
    await flushSidebar();
    const drawerRow = container.querySelector<HTMLElement>(
      '[role="button"][tabindex="0"]',
    )!;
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

  it('keeps the PR badge an external anchor when the host config cannot show PR details in the sheet', async () => {
    // The sheet renders its PR card only under showDetails, so a host that
    // narrows sessionActions.items to pin/archive must not get a button that
    // opens a sheet with no way to reach the PR.
    setTouchMedia(true);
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
});
