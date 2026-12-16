// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, useState } from 'react';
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
const { SidebarActionSheet } = await import(
  '../../sidebar-core/SidebarActionSheet'
);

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

async function openWorkspaceActions(
  workspaces: React.ComponentProps<typeof WebShellSidebar>['workspaces'],
  features: string[],
  props: Partial<React.ComponentProps<typeof WebShellSidebar>> = {},
): Promise<HTMLElement[]> {
  connection.capabilities = {
    ...fullCapabilities,
    features,
  } as typeof connection.capabilities;
  workspace.capabilities = {
    ...fullCapabilities,
    workspaceCwd: workspaces?.[0]?.cwd ?? '/work/repo',
    features,
  } as typeof workspace.capabilities;
  workspace.client.workspaceByCwd.mockImplementation(() => ({
    workspaceGit: vi.fn().mockResolvedValue({ branch: 'main' }),
    listWorkspaceSessions: vi.fn().mockResolvedValue([]),
    listSessionGroups: workspaceActions.listSessionGroups,
    updateSessionMetadata: updateSessionMetadataMock,
    updateSessionOrganization: workspaceActions.updateSessionOrganization,
    gitStatus: vi.fn().mockResolvedValue({ branch: 'main' }),
  }));
  renderSidebar({ workspaces, ...props });
  await flushSidebar();
  const trigger = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Workspace actions"]',
  );
  expect(trigger).not.toBeNull();
  await act(async () => {
    trigger!.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
    );
    trigger!.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
    trigger!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await Promise.resolve();
  });
  return Array.from(
    document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  );
}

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

  it('uses the host action list for branching on touch', async () => {
    setTouchMedia(true);
    workspace.capabilities = {
      ...fullCapabilities,
      workspaceCwd: '/tmp/project',
      features: [...fullCapabilities.features, 'session_branch'],
    };
    const onBranchSession = vi.fn(async () => undefined);
    const props = {
      onBranchSession,
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
      ],
    };
    renderSidebar({ ...props, sessionActions: { items: ['rename'] } });
    await flushSidebar();
    const moreActions = () =>
      sessionRow('Alpha touch session').querySelector<HTMLButtonElement>(
        'button[aria-label="More actions"]',
      )!;
    const branchAction = () =>
      Array.from(actionSheet().querySelectorAll('button')).find(
        (button) => button.textContent?.trim() === 'Branch chat',
      );
    act(() => click(moreActions()));
    expect(branchAction()).toBeUndefined();

    renderSidebar({ ...props, sessionActions: { items: ['branch'] } });
    expect(branchAction()).toBeDefined();
    await act(async () => click(branchAction()!));
    expect(onBranchSession).toHaveBeenCalledExactlyOnceWith(
      'alpha',
      '/tmp/project',
    );
    expect(loadSession).not.toHaveBeenCalled();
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

  it('offers Pull requests from the workspace menu for a trusted local row and closes mobile drawer on click', async () => {
    const onOpenGitPrs = vi.fn();
    const onMobileClose = vi.fn();
    const items = await openWorkspaceActions(
      [
        {
          id: 'ws-1',
          cwd: '/work/repo',
          primary: true,
          trusted: true,
          removable: false,
        },
      ],
      ['workspace_github_prs'],
      { onOpenGitPrs, onMobileClose, mobileOpen: true },
    );
    const prsItem = items.find((item) =>
      item.hasAttribute('data-web-shell-workspace-menu-prs'),
    );
    expect(prsItem?.textContent).toContain('Pull requests');
    await act(async () => {
      click(prsItem!, true);
      await Promise.resolve();
    });
    expect(onOpenGitPrs).toHaveBeenCalledWith('/work/repo');
    expect(onMobileClose).toHaveBeenCalledTimes(1);
  });

  it('hides Pull requests from the workspace menu for SSH, untrusted, and no-capability rows', async () => {
    const cases = [
      {
        workspace: {
          id: 'ws-ssh',
          cwd: '/work/repo',
          primary: true,
          trusted: true,
          ssh: { host: 'dev', directory: '/repo' },
        },
        features: ['workspace_github_prs'],
      },
      {
        workspace: {
          id: 'ws-untrusted',
          cwd: '/work/repo',
          primary: true,
          trusted: false,
          removable: true,
        },
        features: ['workspace_github_prs', 'workspace_trust_grant'],
      },
      {
        workspace: {
          id: 'ws-no-cap',
          cwd: '/work/repo',
          primary: true,
          trusted: true,
        },
        features: [],
      },
    ];
    for (const entry of cases) {
      const items = await openWorkspaceActions(
        [entry.workspace],
        entry.features,
        {
          onOpenGitPrs: vi.fn(),
        },
      );
      expect(items.length).toBeGreaterThan(0);
      expect(
        items.some((item) =>
          item.hasAttribute('data-web-shell-workspace-menu-prs'),
        ),
      ).toBe(false);
      await act(async () => {
        document.body.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
      });
      act(() => root?.unmount());
      root = undefined;
      container.remove();
      portalRoot.remove();
      container = document.createElement('div');
      portalRoot = document.createElement('div');
      document.body.append(container, portalRoot);
      root = createRoot(container);
    }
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
        b.textContent?.includes('#9501') &&
        b.textContent?.includes('Watch and fix'),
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

  it('hands off focus from a touch ActionSheet without loading single chat', async () => {
    vi.useFakeTimers();
    setTouchMedia(true);
    active.sessions = [
      makeSession('alpha', {
        displayName: 'Alpha pane',
        workspaceCwd: '/tmp/project',
      }),
      makeSession('beta', {
        displayName: 'Beta pane',
        workspaceCwd: '/tmp/project',
      }),
    ];
    const paneFocusTarget = document.createElement('button');
    paneFocusTarget.textContent = 'Target pane';
    document.body.appendChild(paneFocusTarget);
    const onFocusSplitPane = vi.fn(() => {
      paneFocusTarget.focus({ preventScroll: true });
    });
    const onAddSessionToSplitView = vi.fn();
    const portalRoot = document.createElement('div');
    document.body.appendChild(portalRoot);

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
              canOpenSplitView
              splitSessionIds={['alpha', 'beta']}
              splitPaneWorkspaceCwds={
                new Map([
                  ['alpha', '/tmp/project'],
                  ['beta', '/tmp/project'],
                ])
              }
              onAddSessionToSplitView={onAddSessionToSplitView}
              onFocusSplitPane={onFocusSplitPane}
              onNewSession={() => false}
              onLoadSession={loadSession}
              onError={() => {}}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
    await flushSidebar();

    const moreButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        'button[aria-label="More actions"]',
      ),
    );
    act(() => {
      click(moreButtons[1]!);
    });

    const sheet = portalRoot.querySelector<HTMLElement>(
      '[data-web-shell-session-action-sheet]',
    )!;
    expect(sheet).not.toBeNull();
    const focusAction = Array.from(sheet.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Focus pane 2'),
    );
    expect(focusAction).toBeDefined();
    await act(async () => {
      click(focusAction!);
      await Promise.resolve();
    });
    act(() => {
      vi.runAllTimers();
    });
    expect(onFocusSplitPane).toHaveBeenCalledExactlyOnceWith('beta');
    expect(document.activeElement).toBe(paneFocusTarget);
    expect(loadSession).not.toHaveBeenCalled();
    paneFocusTarget.remove();
    portalRoot.remove();
  });

  it.each([
    'workspace',
    'pane membership',
    'focus handler',
    'focus handler replacement',
  ] as const)(
    'revalidates deferred touch focus when the %s changes',
    async (change) => {
      vi.useFakeTimers();
      setTouchMedia(true);
      active.sessions = [
        makeSession('alpha', {
          displayName: 'Alpha pane',
          workspaceCwd: '/tmp/project',
        }),
        makeSession('beta', {
          displayName: 'Beta pane',
          workspaceCwd: '/tmp/project',
        }),
      ];
      const paneFocusTarget = document.createElement('button');
      paneFocusTarget.textContent = 'Target pane';
      document.body.appendChild(paneFocusTarget);
      const onFocusSplitPane = vi.fn(() => {
        paneFocusTarget.focus({ preventScroll: true });
      });
      const replacementPaneFocusTarget = document.createElement('button');
      replacementPaneFocusTarget.textContent = 'Replacement target pane';
      document.body.appendChild(replacementPaneFocusTarget);
      const replacementFocusHandler = vi.fn(() => {
        replacementPaneFocusTarget.focus({ preventScroll: true });
      });
      const portalRoot = document.createElement('div');
      document.body.appendChild(portalRoot);
      const renderForPaneOwner = (
        paneCwd: string,
        {
          paneIds = ['alpha', 'beta'],
          focusHandler = onFocusSplitPane,
        }: {
          paneIds?: readonly string[];
          focusHandler?: ((sessionId: string) => void) | null;
        } = {},
      ) => {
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
                  canOpenSplitView
                  splitSessionIds={paneIds}
                  splitPaneWorkspaceCwds={
                    new Map([
                      ['alpha', paneCwd],
                      ['beta', paneCwd],
                    ])
                  }
                  onAddSessionToSplitView={vi.fn()}
                  onFocusSplitPane={focusHandler ?? undefined}
                  onNewSession={() => false}
                  onLoadSession={loadSession}
                  onError={() => {}}
                />
              </WebShellPortalRootContext.Provider>
            </I18nProvider>,
          );
        });
      };
      try {
        renderForPaneOwner('/tmp/project');
        await flushSidebar();
        const moreButtons = Array.from(
          container.querySelectorAll<HTMLButtonElement>(
            'button[aria-label="More actions"]',
          ),
        );
        act(() => {
          click(moreButtons[1]!);
        });
        const sheet = portalRoot.querySelector<HTMLElement>(
          '[data-web-shell-session-action-sheet]',
        )!;
        const focusAction = Array.from(sheet.querySelectorAll('button')).find(
          (b) => b.textContent?.includes('Focus pane 2'),
        );
        expect(focusAction).toBeDefined();
        await act(async () => {
          click(focusAction!);
          await Promise.resolve();
        });

        switch (change) {
          case 'workspace':
            renderForPaneOwner('/tmp/other-workspace');
            break;
          case 'pane membership':
            renderForPaneOwner('/tmp/project', { paneIds: ['alpha'] });
            break;
          case 'focus handler':
            renderForPaneOwner('/tmp/project', { focusHandler: null });
            break;
          case 'focus handler replacement':
            renderForPaneOwner('/tmp/project', {
              focusHandler: replacementFocusHandler,
            });
            break;
        }
        expect(onFocusSplitPane).not.toHaveBeenCalled();
        act(() => {
          vi.runAllTimers();
        });
        expect(onFocusSplitPane).not.toHaveBeenCalled();
        expect(document.activeElement).not.toBe(paneFocusTarget);
        if (change === 'focus handler replacement') {
          expect(replacementFocusHandler).toHaveBeenCalledExactlyOnceWith(
            'beta',
          );
          expect(document.activeElement).toBe(replacementPaneFocusTarget);
        } else {
          expect(replacementFocusHandler).not.toHaveBeenCalled();
          expect(document.activeElement).toBe(moreButtons[1]);
        }
        expect(loadSession).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
        paneFocusTarget.remove();
        replacementPaneFocusTarget.remove();
        portalRoot.remove();
      }
    },
  );

  it.each([undefined, false] as const)(
    'consumes a deferred action on reopen without leaking it into the next close (result=%s)',
    (result) => {
      vi.useFakeTimers();
      const timeline: string[] = [];
      const anchorA = document.createElement('button');
      const anchorB = document.createElement('button');
      document.body.append(anchorA, anchorB);
      const focusA = anchorA.focus.bind(anchorA);
      const focusB = anchorB.focus.bind(anchorB);
      vi.spyOn(anchorA, 'focus').mockImplementation((options) => {
        timeline.push('focus:A');
        focusA(options);
      });
      vi.spyOn(anchorB, 'focus').mockImplementation((options) => {
        timeline.push('focus:B');
        focusB(options);
      });
      const actionA = vi.fn(() => {
        timeline.push('action:A');
        return result;
      });
      let reopenB!: () => void;
      let closeB!: () => void;

      function ControlledSheet() {
        const [state, setState] = useState({ open: true, target: 'A' });
        reopenB = () => {
          timeline.push('reopen:B');
          setState({ open: true, target: 'B' });
        };
        closeB = () => {
          timeline.push('close:B');
          setState((current) => ({ ...current, open: false }));
        };
        const targetA = state.target === 'A';
        return (
          <I18nProvider language="en">
            <WebShellPortalRootContext.Provider value={portalRoot}>
              <SidebarActionSheet
                open={state.open}
                onOpenChange={(open) =>
                  setState((current) => ({ ...current, open }))
                }
                targetId={state.target}
                label={state.target}
                returnFocusEl={targetA ? anchorA : anchorB}
                actions={[
                  {
                    id: targetA ? 'a' : 'b',
                    label: targetA ? 'Deferred A' : 'Deferred B',
                    icon: null,
                    opensDialog: true,
                    onSelect: targetA ? actionA : vi.fn(),
                  },
                ]}
              />
            </WebShellPortalRootContext.Provider>
          </I18nProvider>
        );
      }

      try {
        act(() => root?.render(<ControlledSheet />));
        const deferredA = Array.from(
          portalRoot.querySelectorAll<HTMLButtonElement>('button'),
        ).find((button) => button.textContent === 'Deferred A')!;
        act(() => click(deferredA));
        act(() => reopenB());
        expect(actionA).toHaveBeenCalledTimes(1);
        const reopenedTimeline =
          result === false
            ? ['reopen:B', 'action:A', 'focus:A']
            : ['reopen:B', 'action:A'];

        // A's FocusScope timer runs before B closes; it must not consume B's
        // focus anchor while B is open. B's own close still restores it once.
        expect(actionSheet().textContent).toContain('Deferred B');
        act(() => vi.advanceTimersToNextTimer());
        expect(actionSheet()).toHaveProperty('dataset.state', 'open');
        expect(timeline).toEqual(reopenedTimeline);

        act(() => closeB());
        act(() => vi.runAllTimers());

        expect(actionA).toHaveBeenCalledTimes(1);
        expect(timeline).toEqual([...reopenedTimeline, 'close:B', 'focus:B']);
      } finally {
        anchorA.remove();
        anchorB.remove();
      }
    },
  );
});
