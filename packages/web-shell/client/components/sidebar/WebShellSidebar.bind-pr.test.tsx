// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { STANDALONE_SESSIONS_CAPABILITY } from '@qwen-code/sdk/daemon';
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
  connection: { capabilities: undefined },
});
const {
  connection,
  workspace,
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

const { refreshWorkspace } = vi.hoisted(() => ({
  refreshWorkspace: vi.fn(),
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
    refreshWorkspace,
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

import type { AutofixPrContextValue } from '../autofixPr/AutofixPrContext';

const { I18nProvider } = await import('../../i18n');
const { indexAutofixPrWatches } = await import('../../utils/autofixPrWatches');
const { AutofixPrContext } = await import('../autofixPr/AutofixPrContext');
const { WebShellSidebar } = await import('./WebShellSidebar');

installSidebarDomShims();

const metadataCapabilities = {
  qwenCodeVersion: '1.2.3',
  features: ['workspace_session_metadata', 'workspace_qualified_rest_core'],
};

let root: Root;
let container: HTMLDivElement;

function renderSidebar(
  props: {
    sessionActions?: React.ComponentProps<
      typeof WebShellSidebar
    >['sessionActions'];
    standalone?: boolean;
    collapsed?: boolean;
    onOpenPrWatches?: () => void;
    autofixCtx?: AutofixPrContextValue;
    archivedSessionsTarget?: HTMLElement | null;
  } = {},
): void {
  const sidebar = (
    <WebShellSidebar
      collapsed={props.collapsed ?? false}
      onCollapsedChange={() => {}}
      onOpenSettings={() => {}}
      onOpenDaemonStatus={() => {}}
      onOpenScheduledTasks={() => {}}
      onOpenPrWatches={props.onOpenPrWatches}
      onOpenGoals={() => {}}
      onOpenSessions={() => {}}
      onOpenSplitView={() => {}}
      onNewSession={() => false}
      onLoadSession={loadSession}
      onError={() => {}}
      sessionActions={props.sessionActions}
      archivedSessionsTarget={props.archivedSessionsTarget}
      onLoadStandaloneSession={props.standalone ? async () => {} : undefined}
      onStandaloneNotice={props.standalone ? () => {} : undefined}
    />
  );
  act(() => {
    root.render(
      <I18nProvider language="en">
        {props.autofixCtx ? (
          <AutofixPrContext.Provider value={props.autofixCtx}>
            {sidebar}
          </AutofixPrContext.Provider>
        ) : (
          sidebar
        )}
      </I18nProvider>,
    );
  });
}

beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  connection.sessionId = null;
  connection.workspaceCwd = '/tmp/project';
  connection.capabilities = metadataCapabilities;
  workspace.capabilities = metadataCapabilities;
  active.sessions = [];
  active.data = active.sessions;
  pinned.sessions = [];
  pinned.data = pinned.sessions;
  archived.sessions = [];
  archived.data = archived.sessions;
  refreshSessionCatalogQueries.mockReset();
  useSessionCatalogQueries.mockReset();
  useSessionCatalogQueries.mockReturnValue([]);
  loadSession.mockReset();
  mocks.actions.bindSessionPr.mockClear();
  mocks.actions.bindSessionPr.mockResolvedValue({ prs: [] });
  workspace.client.updateSessionMetadata.mockClear();
  workspace.client.workspaceByCwd.mockClear();
  refreshWorkspace.mockClear();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.localStorage.clear();
});

async function openSessionMenu(): Promise<HTMLElement> {
  const trigger = container.querySelector<HTMLButtonElement>(
    'button[aria-label="More actions"]',
  );
  expect(trigger).not.toBeNull();
  act(() => {
    trigger!.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
    );
  });
  await flushSidebar();
  const menu = document.querySelector<HTMLElement>('[role="menu"]');
  expect(menu).not.toBeNull();
  return menu!;
}

async function dismissMenu(): Promise<void> {
  const menu = document.querySelector<HTMLElement>('[role="menu"]');
  if (!menu) return;
  act(() => {
    menu.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
  });
  await flushSidebar();
}

function menuItem(menu: HTMLElement, label: string): HTMLElement | undefined {
  return Array.from(
    menu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((item) => item.textContent?.trim() === label);
}

async function openPrSubmenu(menu: HTMLElement): Promise<HTMLElement> {
  const trigger = Array.from(
    menu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((item) => item.textContent?.startsWith('Pull requests'));
  expect(trigger).not.toBeUndefined();
  act(() => {
    trigger!.focus();
    trigger!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
    );
  });
  await flushSidebar();
  const menus = Array.from(
    document.querySelectorAll<HTMLElement>('[role="menu"]'),
  );
  const sub = menus.find((candidate) => candidate !== menu);
  expect(sub).not.toBeUndefined();
  return sub!;
}

function bindPrInput(): HTMLInputElement {
  return document.querySelector<HTMLInputElement>(
    'input[aria-label="Bind PR"]',
  )!;
}

async function typeAndSubmit(value: string): Promise<void> {
  const input = bindPrInput();
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => {
    input.form!.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
  });
  await flushSidebar();
}

const PR_URL = 'https://github.com/QwenLM/qwen-code/pull/16865';

describe('WebShellSidebar bind PR', () => {
  it('shows Bind PR in the session menu and binds the current session through session actions', async () => {
    connection.sessionId = 's1';
    active.sessions = [makeSession('s1')];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();

    const menu = await openSessionMenu();
    const item = menuItem(menu, 'Bind PR');
    expect(item).not.toBeUndefined();
    act(() => click(item!));
    await flushSidebar();

    expect(bindPrInput()).not.toBeNull();
    await typeAndSubmit(PR_URL);
    expect(mocks.actions.bindSessionPr).toHaveBeenCalledWith({
      number: 16865,
      url: PR_URL,
    });
    expect(refreshWorkspace).toHaveBeenCalledWith('/tmp/project');
    expect(document.querySelector('input[aria-label="Bind PR"]')).toBeNull();
  });

  it('binds another session through the workspace metadata route, not the global or current-session route', async () => {
    connection.sessionId = 'current';
    active.sessions = [makeSession('s1')];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();

    const menu = await openSessionMenu();
    act(() => click(menuItem(menu, 'Bind PR')!));
    await flushSidebar();
    await typeAndSubmit(PR_URL);

    // The bind must go through the session's workspace-scoped client: not
    // the current-session action and not the global (unscoped) route.
    expect(workspace.client.workspaceByCwd).toHaveBeenCalledWith(
      '/tmp/project',
    );
    const scoped = workspace.client.workspaceByCwd.mock.results.at(-1)!.value;
    expect(scoped.updateSessionMetadata).toHaveBeenCalledWith('s1', {
      pr: { number: 16865, url: PR_URL },
    });
    expect(mocks.actions.bindSessionPr).not.toHaveBeenCalled();
    expect(workspace.client.updateSessionMetadata).not.toHaveBeenCalled();
    expect(refreshWorkspace).toHaveBeenCalledWith('/tmp/project');
  });

  it('shows Bind PR when the host enables it without rename', async () => {
    connection.sessionId = 's1';
    active.sessions = [makeSession('s1')];
    active.data = active.sessions;
    renderSidebar({ sessionActions: { items: ['bindPr', 'delete', 'pin'] } });
    await flushSidebar();

    const menu = await openSessionMenu();
    expect(menuItem(menu, 'Bind PR')).not.toBeUndefined();
    expect(menuItem(menu, 'Rename')).toBeUndefined();
  });

  it('keeps the dialog open with an error when the bind fails', async () => {
    connection.sessionId = 's1';
    active.sessions = [makeSession('s1')];
    active.data = active.sessions;
    mocks.actions.bindSessionPr.mockRejectedValueOnce(new Error('locked'));
    renderSidebar();
    await flushSidebar();

    const menu = await openSessionMenu();
    act(() => click(menuItem(menu, 'Bind PR')!));
    await flushSidebar();
    await typeAndSubmit(PR_URL);

    expect(
      document.querySelector('input[aria-label="Bind PR"]'),
    ).not.toBeNull();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'Bind PR failed',
    );
    // The submitting flag must reset so the dialog can still be dismissed.
    const cancel = Array.from(
      document.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.trim() === 'cancel');
    expect(cancel).not.toBeUndefined();
    act(() => click(cancel!));
    await flushSidebar();
    expect(document.querySelector('input[aria-label="Bind PR"]')).toBeNull();
  });

  it('hides Bind PR when the host items exclude it', async () => {
    connection.sessionId = 's1';
    active.sessions = [makeSession('s1')];
    active.data = active.sessions;
    renderSidebar({ sessionActions: { items: ['rename', 'delete', 'pin'] } });
    await flushSidebar();

    const menu = await openSessionMenu();
    expect(menuItem(menu, 'Rename')).not.toBeUndefined();
    expect(menuItem(menu, 'Bind PR')).toBeUndefined();
  });

  it('hides Bind PR when the session cannot be renamed', async () => {
    connection.sessionId = 'current';
    connection.capabilities = { qwenCodeVersion: '1.2.3', features: [] };
    workspace.capabilities = { qwenCodeVersion: '1.2.3', features: [] };
    active.sessions = [makeSession('s1')];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();

    // Open the menu so the assertion reads rendered items, not the empty
    // DOM Radix leaves behind while the menu is closed.
    const menu = await openSessionMenu();
    expect(menuItem(menu, 'Delete')).not.toBeUndefined();
    expect(menuItem(menu, 'Bind PR')).toBeUndefined();
  });

  it('shows Bind PR for the current session in a mutable scope even without capabilities', async () => {
    // The first arm of canMutateSessionMetadata (isCurrentSession &&
    // isMutableSessionScope) short-circuits before any capability check, so the
    // attached session in the primary workspace shows Bind PR with no
    // capabilities at all — the contrast to the non-current row above. Adding
    // a capability requirement to that arm reds this test.
    connection.sessionId = 's1';
    connection.capabilities = { qwenCodeVersion: '1.2.3', features: [] };
    workspace.capabilities = { qwenCodeVersion: '1.2.3', features: [] };
    active.sessions = [makeSession('s1')];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();

    const menu = await openSessionMenu();
    expect(menuItem(menu, 'Bind PR')).not.toBeUndefined();
  });

  it('reopening Bind PR after cancelling a pending write is not a dead form', async () => {
    connection.sessionId = 's1';
    active.sessions = [makeSession('s1')];
    active.data = active.sessions;
    let resolveBind!: (value: { prs: never[] }) => void;
    mocks.actions.bindSessionPr.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveBind = resolve;
        }),
    );
    renderSidebar();
    await flushSidebar();

    let menu = await openSessionMenu();
    act(() => click(menuItem(menu, 'Bind PR')!));
    await flushSidebar();
    await typeAndSubmit(PR_URL);
    // Cancel while the write is still in flight.
    const cancel = Array.from(
      document.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.trim() === 'cancel');
    act(() => click(cancel!));
    await flushSidebar();
    expect(document.querySelector('input[aria-label="Bind PR"]')).toBeNull();

    // Reopen: the submitting flag must not outlive the dismissed dialog.
    menu = await openSessionMenu();
    const reopenItem = menuItem(menu, 'Bind PR');
    expect(reopenItem).not.toBeUndefined();
    act(() => click(reopenItem!));
    await flushSidebar();
    expect(bindPrInput()).not.toBeNull();
    expect(bindPrInput().disabled).toBe(false);
    // The abandoned write settling must not touch the reopened dialog.
    await act(async () => {
      resolveBind({ prs: [] });
    });
    await flushSidebar();
    expect(bindPrInput().disabled).toBe(false);
  });

  it('a late failure from an abandoned write does not error a reopened form', async () => {
    connection.sessionId = 's1';
    active.sessions = [makeSession('s1')];
    active.data = active.sessions;
    let rejectBind!: (err: Error) => void;
    mocks.actions.bindSessionPr.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectBind = reject;
        }),
    );
    renderSidebar();
    await flushSidebar();

    let menu = await openSessionMenu();
    act(() => click(menuItem(menu, 'Bind PR')!));
    await flushSidebar();
    await typeAndSubmit(PR_URL);
    // Cancel while the write is in flight, then reopen.
    const cancel = Array.from(
      document.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.trim() === 'cancel');
    act(() => click(cancel!));
    await flushSidebar();
    menu = await openSessionMenu();
    act(() => click(menuItem(menu, 'Bind PR')!));
    await flushSidebar();
    expect(bindPrInput().disabled).toBe(false);
    // The abandoned write now fails; the catch token guard must keep the
    // error off the reopened dialog (no alert, form still usable).
    await act(async () => {
      rejectBind(new Error('late failure'));
    });
    await flushSidebar();
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(bindPrInput().disabled).toBe(false);
  });

  it('binds a cwd-less session through the top-level client', async () => {
    connection.sessionId = 'current';
    connection.workspaceCwd = '';
    connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['workspace_session_metadata'],
    };
    workspace.capabilities = connection.capabilities;
    active.sessions = [makeSession('s1', { workspaceCwd: '' })];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();

    const menu = await openSessionMenu();
    act(() => click(menuItem(menu, 'Bind PR')!));
    await flushSidebar();
    await typeAndSubmit(PR_URL);
    expect(workspace.client.updateSessionMetadata).toHaveBeenCalledWith('s1', {
      pr: { number: 16865, url: PR_URL },
    });
    expect(mocks.actions.bindSessionPr).not.toHaveBeenCalled();
  });

  it('routes a second-workspace bind through that workspace, not the connection’s', async () => {
    connection.sessionId = 'current';
    connection.workspaceCwd = '/tmp/project';
    const caps = {
      qwenCodeVersion: '1.2.3',
      features: ['workspace_session_metadata', 'workspace_qualified_rest_core'],
      workspaces: [
        { id: 'w0', cwd: '/tmp/project', primary: true, trusted: true },
        { id: 'w1', cwd: '/tmp/other-ws', primary: false, trusted: true },
      ],
    };
    connection.capabilities = caps;
    workspace.capabilities = caps;
    active.sessions = [makeSession('s1', { workspaceCwd: '/tmp/other-ws' })];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();

    const menu = await openSessionMenu();
    act(() => click(menuItem(menu, 'Bind PR')!));
    await flushSidebar();
    await typeAndSubmit(PR_URL);
    expect(workspace.client.workspaceByCwd).toHaveBeenCalledWith(
      '/tmp/other-ws',
    );
    const scoped = workspace.client.workspaceByCwd.mock.results.at(-1)!.value;
    expect(scoped.updateSessionMetadata).toHaveBeenCalledWith('s1', {
      pr: { number: 16865, url: PR_URL },
    });
    expect(workspace.client.updateSessionMetadata).not.toHaveBeenCalled();
    expect(mocks.actions.bindSessionPr).not.toHaveBeenCalled();
  });

  it('hides Bind PR on a secondary-workspace session lacking workspace_qualified_rest_core', async () => {
    // The second capability gate the sidebar-customization doc names: a
    // locked/restricted secondary workspace needs workspace_qualified_rest_core
    // on top of workspace_session_metadata. With only the metadata capability
    // canMutateSessionMetadata falls through to canUseWorkspaceQualifiedActions,
    // which is false here, so Bind PR must not be offered. Verified
    // load-bearing: dropping the qualified-rest requirement from that
    // predicate makes the row render a menu WITH Bind PR, reddening this test.
    connection.sessionId = 'current';
    connection.workspaceCwd = '/tmp/project';
    const caps = {
      qwenCodeVersion: '1.2.3',
      features: ['workspace_session_metadata'],
      workspaces: [
        { id: 'w0', cwd: '/tmp/project', primary: true, trusted: true },
        { id: 'w1', cwd: '/tmp/other-ws', primary: false, trusted: true },
      ],
    };
    connection.capabilities = caps;
    workspace.capabilities = caps;
    active.sessions = [makeSession('s1', { workspaceCwd: '/tmp/other-ws' })];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();

    // Without the qualified-rest capability the secondary workspace's whole
    // action menu collapses, so there may be no trigger; open it only if the
    // row offers one. Either way Bind PR must not appear among the items.
    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="More actions"]',
    );
    if (trigger) {
      act(() => {
        trigger.dispatchEvent(
          new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
        );
      });
      await flushSidebar();
    }
    const menu = document.querySelector<HTMLElement>('[role="menu"]');
    expect(menu ? menuItem(menu, 'Bind PR') : undefined).toBeUndefined();
  });

  it('hides Bind PR on a standalone row even with metadata mutation enabled', async () => {
    connection.sessionId = null;
    // Register the standalone cwd as a trusted workspace and advertise the
    // metadata + qualified-rest capabilities so canMutateSessionMetadata is
    // TRUE for the row. Then the only thing hiding Bind PR is the standalone
    // conjunct — deleting !standalone would offer Bind PR here (a route that
    // only accepts displayName). Verified load-bearing: removing !standalone
    // reds this test.
    const caps = {
      qwenCodeVersion: '1.2.3',
      features: [
        STANDALONE_SESSIONS_CAPABILITY,
        'workspace_session_metadata',
        'workspace_qualified_rest_core',
      ],
      workspaces: [
        {
          id: 'ws-solo',
          cwd: '/private/standalone/solo1',
          primary: false,
          trusted: true,
        },
      ],
    };
    connection.capabilities = caps;
    workspace.capabilities = caps;
    workspace.client.listStandaloneSessionsPage.mockResolvedValue({
      sessions: [
        {
          sessionId: 'solo1',
          displayName: 'Solo',
          workspaceCwd: '/private/standalone/solo1',
          sourceType: 'standalone',
          context: { kind: 'standalone' },
          createdAt: '2026-11-11T00:00:00.000Z',
          updatedAt: '2026-11-11T00:00:00.000Z',
        },
      ],
    });
    renderSidebar({ standalone: true });
    await flushSidebar();

    const menu = await openSessionMenu();
    // The menu renders and Rename is available (metadata mutation is on), so
    // the absence of Bind PR is attributable to the standalone exclusion.
    expect(menuItem(menu, 'Rename')).not.toBeUndefined();
    expect(menuItem(menu, 'Bind PR')).toBeUndefined();
  });

  it('offers state-aware autofix-pr items in the session overflow menu for open PRs only', async () => {
    const startInNewSession = vi.fn().mockResolvedValue(undefined);
    const startInSession = vi.fn().mockResolvedValue(undefined);
    const openWatch = vi.fn().mockResolvedValue(undefined);
    const lists = new Map([
      [
        '',
        {
          available: true,
          watches: [
            {
              pr: 102,
              repo: 'o/r',
              host: 'github.com',
              url: 'https://github.com/o/r/pull/102',
              headRefName: 'feat/watched',
              headSha: 'a'.repeat(40),
              pushes: 0,
              maxPushes: 10,
              session: 'watch-sess',
              preparedAt: null,
              lastCheck: null,
              checkedRecently: true,
              lastRound: null,
              stopped: null,
              watch: {
                every: 2,
                reply: true,
                instructions: '',
                task: 'feedc0ffee12',
              },
              ended: null,
              needsHuman: [],
              worktreeExists: true,
              fix: null,
            },
            {
              pr: 103,
              repo: 'o/r',
              host: 'github.com',
              url: 'https://github.com/o/r/pull/103',
              headRefName: 'feat/idle',
              headSha: 'a'.repeat(40),
              pushes: 1,
              maxPushes: 10,
              session: 's1',
              preparedAt: null,
              lastCheck: null,
              checkedRecently: false,
              lastRound: null,
              stopped: null,
              watch: {
                every: 2,
                reply: true,
                instructions: '',
                task: 'feedc0ffee13',
              },
              ended: null,
              needsHuman: [],
              worktreeExists: true,
              fix: null,
            },
          ],
        },
      ],
    ]);
    const autofixCtx: AutofixPrContextValue = {
      watchIndex: indexAutofixPrWatches(lists, new Map([['', '/tmp/project']])),
      lists,
      error: null,
      loaded: true,
      reload: vi.fn().mockResolvedValue(undefined),
      canStartInWorkspace: () => true,
      startInNewSession,
      startInSession,
      openWatch,
    };

    active.sessions = [
      makeSession('s1', {
        prs: [
          {
            number: 100,
            url: 'https://github.com/o/r/pull/100',
            state: 'merged',
          },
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
    ];
    active.data = active.sessions;
    renderSidebar({ autofixCtx });
    await flushSidebar();

    let menu = await openSessionMenu();
    let prMenu = await openPrSubmenu(menu);
    expect(
      menuItem(prMenu, 'Watch and fix PR #100 in this session'),
    ).toBeUndefined();
    const startItem = menuItem(prMenu, 'Watch and fix PR #101 in this session');
    const watchItem = menuItem(prMenu, 'PR #102 watch (Watching)');
    const resumeItem = menuItem(prMenu, 'Resume watch on PR #103');
    expect(startItem).not.toBeUndefined();
    expect(watchItem).not.toBeUndefined();
    expect(resumeItem).not.toBeUndefined();

    act(() => click(startItem!));
    await flushSidebar();
    expect(startInSession).toHaveBeenCalledWith({
      prompt: '/autofix-pr https://github.com/o/r/pull/101 --in-place --watch',
      sessionId: 's1',
      workspaceCwd: '/tmp/project',
    });

    menu = await openSessionMenu();
    prMenu = await openPrSubmenu(menu);
    act(() => click(menuItem(prMenu, 'PR #102 watch (Watching)')!));
    await flushSidebar();
    expect(openWatch).toHaveBeenCalledWith(
      expect.objectContaining({ phase: 'watching' }),
    );

    menu = await openSessionMenu();
    prMenu = await openPrSubmenu(menu);
    act(() => click(menuItem(prMenu, 'Resume watch on PR #103')!));
    await flushSidebar();
    // Resume carries its own copy: a refused resume must not read as "start failed".
    expect(startInSession).toHaveBeenLastCalledWith({
      prompt: '/autofix-pr resume 103',
      sessionId: 's1',
      workspaceCwd: '/tmp/project',
      failureFallback: 'Could not resume the watch',
    });

    // The session menu never spawns a dedicated autofix session.
    expect(startInNewSession).not.toHaveBeenCalled();
  });

  it('shows active and needsHuman indicators on the PR watches navigation item in expanded and collapsed states', async () => {
    const activeLists = new Map([
      [
        '',
        {
          available: true,
          watches: [
            {
              pr: 10,
              repo: 'o/r',
              host: 'github.com',
              url: 'https://github.com/o/r/pull/10',
              headRefName: 'feat',
              headSha: 'a'.repeat(40),
              pushes: 0,
              maxPushes: 10,
              session: 's1',
              preparedAt: null,
              lastCheck: null,
              checkedRecently: true,
              lastRound: null,
              stopped: null,
              watch: {
                every: 2,
                reply: true,
                instructions: '',
                task: 'feedc0ffee12',
              },
              ended: null,
              needsHuman: [],
              worktreeExists: true,
              fix: null,
            },
          ],
        },
      ],
    ]);
    const activeCtx: AutofixPrContextValue = {
      watchIndex: indexAutofixPrWatches(activeLists),
      lists: activeLists,
      error: null,
      loaded: true,
      reload: vi.fn().mockResolvedValue(undefined),
      canStartInWorkspace: () => true,
      startInNewSession: vi.fn().mockResolvedValue(undefined),
      startInSession: vi.fn().mockResolvedValue(undefined),
      openWatch: vi.fn().mockResolvedValue(undefined),
    };

    renderSidebar({ onOpenPrWatches: vi.fn(), autofixCtx: activeCtx });
    await flushSidebar();
    const activeBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="PR watches · 1 active"]',
    );
    expect(activeBtn).not.toBeNull();
    expect(
      activeBtn?.querySelector('[data-pr-watches-active]')?.textContent,
    ).toBe('1');

    const attentionLists = new Map([
      [
        '',
        {
          available: true,
          watches: [
            {
              ...activeLists.get('')!.watches[0]!,
              needsHuman: [
                {
                  sha: 'a'.repeat(40),
                  at: '2026-11-28T00:00:00Z',
                  text: 'Decision A',
                },
                {
                  sha: 'a'.repeat(40),
                  at: '2026-11-28T00:01:00Z',
                  text: 'Decision B',
                },
              ],
            },
          ],
        },
      ],
    ]);
    const attentionCtx: AutofixPrContextValue = {
      ...activeCtx,
      watchIndex: indexAutofixPrWatches(attentionLists),
      lists: attentionLists,
    };

    renderSidebar({ onOpenPrWatches: vi.fn(), autofixCtx: attentionCtx });
    await flushSidebar();
    const attentionBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="PR watches · 2 waiting for you"]',
    );
    expect(attentionBtn).not.toBeNull();
    expect(
      attentionBtn?.querySelector('[data-pr-watches-attention]')?.textContent,
    ).toBe('2');

    // Collapsed sidebar renders the icon-corner dot instead of a text count.
    renderSidebar({
      collapsed: true,
      onOpenPrWatches: vi.fn(),
      autofixCtx: attentionCtx,
    });
    await flushSidebar();
    const collapsedBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="PR watches · 2 waiting for you"]',
    );
    expect(collapsedBtn).not.toBeNull();
    expect(
      collapsedBtn?.querySelector('[data-pr-watches-attention]')?.textContent,
    ).toBe('');
  });

  it("runs autofix in the session's own workspace, keeps --in-place --watch, suppresses merged watches, and gates on loaded state in the session menu", async () => {
    const startInNewSession = vi.fn().mockResolvedValue(undefined);
    const startInSession = vi.fn().mockResolvedValue(undefined);
    const lists = new Map([
      ['', { available: true, watches: [] }],
      [
        'second',
        {
          available: true,
          watches: [
            {
              pr: 201,
              repo: 'o/r',
              host: 'github.com',
              url: 'https://github.com/o/r/pull/201',
              headRefName: 'feat/idle-other',
              headSha: 'a'.repeat(40),
              pushes: 1,
              maxPushes: 10,
              session: 'idle-sess',
              preparedAt: null,
              lastCheck: null,
              checkedRecently: false,
              lastRound: null,
              stopped: null,
              watch: {
                every: 2,
                reply: true,
                instructions: '',
                task: 'feedc0ffee21',
              },
              ended: null,
              needsHuman: [],
              worktreeExists: true,
              fix: null,
            },
            {
              pr: 202,
              repo: 'o/r',
              host: 'github.com',
              url: 'https://github.com/o/r/pull/202',
              headRefName: 'feat/in-place',
              headSha: 'a'.repeat(40),
              pushes: 0,
              maxPushes: 10,
              session: 'inplace-sess',
              preparedAt: null,
              lastCheck: null,
              checkedRecently: false,
              lastRound: null,
              stopped: null,
              watch: null,
              inPlace: true,
              ended: null,
              needsHuman: [],
              worktreeExists: true,
              fix: null,
            },
            {
              pr: 203,
              repo: 'o/r',
              host: 'github.com',
              url: 'https://github.com/o/r/pull/203',
              headRefName: 'feat/merged',
              headSha: 'a'.repeat(40),
              pushes: 1,
              maxPushes: 10,
              session: 'merged-sess',
              preparedAt: null,
              lastCheck: null,
              checkedRecently: false,
              lastRound: null,
              stopped: 'merged' as const,
              watch: null,
              ended: null,
              needsHuman: [],
              worktreeExists: false,
              fix: null,
            },
          ],
        },
      ],
    ]);
    const ctx: AutofixPrContextValue = {
      watchIndex: indexAutofixPrWatches(
        lists,
        new Map([
          ['', '/tmp/project'],
          ['second', '/tmp/second'],
        ]),
      ),
      lists,
      error: null,
      loaded: true,
      reload: vi.fn().mockResolvedValue(undefined),
      canStartInWorkspace: (cwd) => cwd === '/tmp/project',
      startInNewSession,
      startInSession,
      openWatch: vi.fn().mockResolvedValue(undefined),
    };

    active.sessions = [
      makeSession('s-cross', {
        prs: [
          {
            number: 201,
            url: 'https://github.com/o/r/pull/201',
            state: 'open',
          },
          {
            number: 202,
            url: 'https://github.com/o/r/pull/202',
            state: 'open',
          },
          {
            number: 203,
            url: 'https://github.com/o/r/pull/203',
            state: 'open',
          },
        ],
      }),
    ];
    active.data = active.sessions;
    renderSidebar({ autofixCtx: ctx });
    await flushSidebar();

    const menu = await openSessionMenu();
    // Watch state is clone-scoped. These watches live in /tmp/second while the
    // session sits in /tmp/project, so resuming or restarting them here would
    // silently no-op; the items are withheld instead.
    expect(menuItem(menu, 'Resume watch on PR #201')).toBeUndefined();
    expect(
      menuItem(menu, 'Watch and fix PR #202 in this session'),
    ).toBeUndefined();
    // Merged watch suppresses the item even when session PR state is still 'open'.
    expect(
      menuItem(menu, 'Watch and fix PR #203 in this session'),
    ).toBeUndefined();
    expect(startInSession).not.toHaveBeenCalled();
    expect(startInNewSession).not.toHaveBeenCalled();
    await dismissMenu();

    // While watch state is still loading (!loaded), unwatched PRs do not show Autofix.
    renderSidebar({
      autofixCtx: {
        ...ctx,
        watchIndex: new Map(),
        loaded: false,
        canStartInWorkspace: () => true,
      },
    });
    await flushSidebar();
    const loadingMenu = await openSessionMenu();
    expect(
      menuItem(loadingMenu, 'Watch and fix PR #201 in this session'),
    ).toBeUndefined();
  });

  it('restarts an ended worktree watch in its recorded worktree mode, keeping its interval, reply opt-out and instructions', async () => {
    const startInNewSession = vi.fn().mockResolvedValue(undefined);
    const startInSession = vi.fn().mockResolvedValue(undefined);
    const lists = new Map([
      [
        '',
        {
          available: true,
          watches: [
            {
              pr: 204,
              repo: 'o/r',
              host: 'github.com',
              url: 'https://github.com/o/r/pull/204',
              headRefName: 'feat/ended-worktree',
              headSha: 'a'.repeat(40),
              pushes: 1,
              maxPushes: 10,
              session: 's-ended',
              preparedAt: null,
              lastCheck: null,
              checkedRecently: false,
              lastRound: null,
              stopped: null,
              watch: {
                every: 5,
                reply: false,
                instructions: 'keep the API',
                task: 'feedc0ffee24',
              },
              ended: {
                at: '2026-01-01T00:00:00.000Z',
                reason: 'stopped by the user',
              },
              needsHuman: [],
              worktreeExists: true,
              fix: null,
            },
          ],
        },
      ],
    ]);
    const ctx: AutofixPrContextValue = {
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
      makeSession('s-ended', {
        prs: [
          {
            number: 204,
            url: 'https://github.com/o/r/pull/204',
            state: 'open',
          },
        ],
      }),
    ];
    active.data = active.sessions;
    renderSidebar({ autofixCtx: ctx });
    await flushSidebar();

    const menu = await openSessionMenu();
    act(() => click(menuItem(menu, 'Watch and fix PR #204 in this session')!));
    await flushSidebar();
    // No --in-place: an in-place prepare refuses to convert a worktree watch,
    // so forcing it here would dead-end on "run cleanup first".
    expect(startInSession).toHaveBeenCalledWith({
      prompt:
        '/autofix-pr https://github.com/o/r/pull/204 --every 5 --no-reply keep the API',
      sessionId: 's-ended',
      workspaceCwd: '/tmp/project',
    });
    expect(startInNewSession).not.toHaveBeenCalled();
  });

  it('restarts an ended in-place watch with --in-place --watch, so the recorded mode is honoured both ways', async () => {
    const startInNewSession = vi.fn().mockResolvedValue(undefined);
    const startInSession = vi.fn().mockResolvedValue(undefined);
    const lists = new Map([
      [
        '',
        {
          available: true,
          watches: [
            {
              pr: 205,
              repo: 'o/r',
              host: 'github.com',
              url: 'https://github.com/o/r/pull/205',
              headRefName: 'feat/ended-in-place',
              headSha: 'b'.repeat(40),
              pushes: 1,
              maxPushes: 10,
              session: 's-ended-in-place',
              preparedAt: null,
              lastCheck: null,
              checkedRecently: false,
              lastRound: null,
              stopped: null,
              inPlace: true,
              watch: {
                every: 2,
                reply: true,
                instructions: '',
                task: 'feedc0ffee25',
              },
              ended: {
                at: '2026-01-01T00:00:00.000Z',
                reason: 'stopped by the user',
              },
              needsHuman: [],
              worktreeExists: false,
              fix: null,
            },
          ],
        },
      ],
    ]);
    const ctx: AutofixPrContextValue = {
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
      makeSession('s-ended-in-place', {
        prs: [
          {
            number: 205,
            url: 'https://github.com/o/r/pull/205',
            state: 'open',
          },
        ],
      }),
    ];
    active.data = active.sessions;
    renderSidebar({ autofixCtx: ctx });
    await flushSidebar();

    const menu = await openSessionMenu();
    act(() => click(menuItem(menu, 'Watch and fix PR #205 in this session')!));
    await flushSidebar();
    expect(startInSession).toHaveBeenCalledWith({
      prompt: '/autofix-pr https://github.com/o/r/pull/205 --in-place --watch',
      sessionId: 's-ended-in-place',
      workspaceCwd: '/tmp/project',
    });
    expect(startInNewSession).not.toHaveBeenCalled();
  });

  it('withholds the action items in a sibling checkout of the watch clone, where prepare refuses them', async () => {
    const startInSession = vi.fn().mockResolvedValue(undefined);
    // One clone, two registered workspaces. The index dedupes on `root` and
    // keeps only the first-seen cwd, so the session sits in the non-representative
    // checkout while the watch is still reachable from it.
    const watch = {
      pr: 208,
      repo: 'o/r',
      host: 'github.com',
      url: 'https://github.com/o/r/pull/208',
      headRefName: 'feat/sibling',
      headSha: 'c'.repeat(40),
      pushes: 1,
      maxPushes: 10,
      session: 'sibling-owner',
      preparedAt: null,
      lastCheck: null,
      checkedRecently: false,
      lastRound: null,
      stopped: null,
      inPlace: true,
      watch: null,
      ended: { at: '2026-01-01T00:00:00.000Z', reason: 'stopped' },
      needsHuman: [],
      worktreeExists: false,
      fix: null,
    };
    const lists = new Map([
      ['main', { available: true, root: '/repo', watches: [watch] }],
      ['feature', { available: true, root: '/repo', watches: [watch] }],
    ]);
    const cwdByKey = new Map([
      ['main', '/tmp/other-checkout'],
      ['feature', '/tmp/project'],
    ]);
    const ctx: AutofixPrContextValue = {
      watchIndex: indexAutofixPrWatches(lists, cwdByKey),
      lists,
      error: null,
      loaded: true,
      reload: vi.fn().mockResolvedValue(undefined),
      canStartInWorkspace: () => true,
      startInNewSession: vi.fn().mockResolvedValue(undefined),
      startInSession,
      openWatch: vi.fn().mockResolvedValue(undefined),
    };

    active.sessions = [
      makeSession('s-sibling', {
        workspaceCwd: '/tmp/project',
        prs: [
          {
            number: 208,
            url: 'https://github.com/o/r/pull/208',
            state: 'open',
          },
        ],
      }),
    ];
    active.data = active.sessions;
    renderSidebar({ autofixCtx: ctx });
    await flushSidebar();

    // The watch is visible from here but pinned to /repo: an in-place prepare
    // refuses another checkout and the daemon confines commands to the session
    // directory, so offering the item would be a guaranteed dead end.
    const menu = await openSessionMenu();
    expect(
      menuItem(menu, 'Watch and fix PR #208 in this session'),
    ).toBeUndefined();
    expect(menuItem(menu, 'Resume watch on PR #208')).toBeUndefined();
    expect(startInSession).not.toHaveBeenCalled();

    // Positive control lives in the owner cases above (the ended-watch restarts
    // and the fresh start), which render the item with the identical ctx shape;
    // only the watch owner differs here, not the representative checkout.
  });

  it('resolves the resume item from this session own watch when the index elected another clone', async () => {
    const startInSession = vi.fn().mockResolvedValue(undefined);
    // Election shape: clone-b is enumerated first and owns the entry the index
    // keeps; this session's own clone-a watch is never elected. Reading the
    // entry's owner would therefore hide the item on every clone at once.
    const ownWatch = {
      pr: 211,
      repo: 'o/r',
      host: 'github.com',
      url: 'https://github.com/o/r/pull/211',
      headRefName: 'feat/own',
      headSha: 'a'.repeat(40),
      pushes: 1,
      maxPushes: 10,
      session: 's-own',
      preparedAt: null,
      lastCheck: null,
      checkedRecently: false,
      lastRound: null,
      stopped: null,
      inPlace: true,
      watch: null,
      ended: { at: '2026-01-01T00:00:00.000Z', reason: 'stopped' },
      needsHuman: [],
      worktreeExists: false,
      fix: null,
    };
    const otherWatch = {
      ...ownWatch,
      session: 'other-owner',
      headRefName: 'feat/other',
    };
    workspace.capabilities = {
      ...metadataCapabilities,
      workspaceCwd: '/tmp/project',
      workspaces: [
        { id: 'clone-b', cwd: '/clone-b', primary: false, trusted: true },
        { id: 'clone-a', cwd: '/tmp/project', primary: true, trusted: true },
      ],
    };
    const lists = new Map([
      ['clone-b', { available: true, root: '/clone-b', watches: [otherWatch] }],
      ['', { available: true, root: '/clone-a', watches: [ownWatch] }],
    ]);
    const ctx: AutofixPrContextValue = {
      watchIndex: indexAutofixPrWatches(lists),
      lists,
      error: null,
      loaded: true,
      reload: vi.fn().mockResolvedValue(undefined),
      canStartInWorkspace: () => true,
      startInNewSession: vi.fn().mockResolvedValue(undefined),
      startInSession,
      openWatch: vi.fn().mockResolvedValue(undefined),
    };
    // Prove the fixture really elected somebody else's watch, so the assertion
    // below is a witness about own-watch resolution, not an accident of shape.
    expect([...ctx.watchIndex.values()][0]?.watch.session).toBe('other-owner');

    active.sessions = [
      makeSession('s-own', {
        prs: [
          {
            number: 211,
            url: 'https://github.com/o/r/pull/211',
            state: 'open',
          },
        ],
      }),
    ];
    active.data = active.sessions;
    renderSidebar({ autofixCtx: ctx });
    await flushSidebar();

    const menu = await openSessionMenu();
    const item = menuItem(menu, 'Watch and fix PR #211 in this session');
    expect(item).not.toBeUndefined();
    act(() => click(item!));
    await flushSidebar();
    expect(startInSession).toHaveBeenCalledWith({
      prompt: '/autofix-pr https://github.com/o/r/pull/211 --in-place --watch',
      sessionId: 's-own',
      workspaceCwd: '/tmp/project',
    });

    // Mirror direction: reverse list order so the primary watch wins the index,
    // and verify the non-primary workspace owner resolves its watch via ws.id.
    const reversedLists = new Map([
      ['', { available: true, root: '/clone-a', watches: [ownWatch] }],
      ['clone-b', { available: true, root: '/clone-b', watches: [otherWatch] }],
    ]);
    const reversedCtx: AutofixPrContextValue = {
      ...ctx,
      lists: reversedLists,
      watchIndex: indexAutofixPrWatches(reversedLists),
    };
    expect([...reversedCtx.watchIndex.values()][0]?.watch.session).toBe(
      's-own',
    );
    active.sessions = [
      makeSession('other-owner', {
        workspaceCwd: '/clone-b',
        prs: [
          {
            number: 211,
            url: 'https://github.com/o/r/pull/211',
            state: 'open',
          },
        ],
      }),
    ];
    active.data = active.sessions;
    await dismissMenu();
    renderSidebar({ autofixCtx: reversedCtx });
    await flushSidebar();
    const secondaryMenu = await openSessionMenu();
    const secondaryItem = menuItem(
      secondaryMenu,
      'Watch and fix PR #211 in this session',
    );
    expect(secondaryItem).not.toBeUndefined();
    act(() => click(secondaryItem!));
    await flushSidebar();
    expect(startInSession).toHaveBeenLastCalledWith({
      prompt: '/autofix-pr https://github.com/o/r/pull/211 --in-place --watch',
      sessionId: 'other-owner',
      workspaceCwd: '/clone-b',
    });
  });

  it('withholds both worktree and in-place actions when the owning session sits in another workspace', async () => {
    const startInSession = vi.fn().mockResolvedValue(undefined);
    // Moved-session shape (V10/V13): `s-moved` prepared both watches in /repo,
    // then sits in /tmp/project whose own watch list does not contain them.
    // The CLI refuses resuming either mode from another workspace.
    const worktreeWatch = {
      pr: 212,
      repo: 'o/r',
      host: 'github.com',
      url: 'https://github.com/o/r/pull/212',
      headRefName: 'feat/moved-wt',
      headSha: '1'.repeat(40),
      pushes: 1,
      maxPushes: 10,
      session: 's-moved',
      preparedAt: null,
      lastCheck: null,
      checkedRecently: false,
      lastRound: null,
      stopped: null,
      watch: null,
      ended: { at: '2026-01-01T00:00:00.000Z', reason: 'stopped' },
      needsHuman: [],
      worktreeExists: true,
      fix: null,
    };
    const inPlaceWatch = {
      ...worktreeWatch,
      pr: 213,
      url: 'https://github.com/o/r/pull/213',
      headRefName: 'feat/moved-ip',
      inPlace: true,
      worktreeExists: false,
    };
    workspace.capabilities = {
      ...metadataCapabilities,
      workspaceCwd: '/tmp/project',
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
        { id: 'repo', cwd: '/repo', primary: false, trusted: true },
      ],
    };
    const lists = new Map([
      ['', { available: true, root: '/tmp/project', watches: [] }],
      [
        'repo',
        {
          available: true,
          root: '/repo',
          watches: [worktreeWatch, inPlaceWatch],
        },
      ],
    ]);
    const ctx: AutofixPrContextValue = {
      watchIndex: indexAutofixPrWatches(
        lists,
        new Map([
          ['', '/tmp/project'],
          ['repo', '/repo'],
        ]),
      ),
      lists,
      error: null,
      loaded: true,
      reload: vi.fn().mockResolvedValue(undefined),
      canStartInWorkspace: () => true,
      startInNewSession: vi.fn().mockResolvedValue(undefined),
      startInSession,
      openWatch: vi.fn().mockResolvedValue(undefined),
    };

    active.sessions = [
      makeSession('s-moved', {
        workspaceCwd: '/tmp/project',
        prs: [
          {
            number: 212,
            url: 'https://github.com/o/r/pull/212',
            state: 'open',
          },
          {
            number: 213,
            url: 'https://github.com/o/r/pull/213',
            state: 'open',
          },
        ],
      }),
    ];
    active.data = active.sessions;
    renderSidebar({ autofixCtx: ctx });
    await flushSidebar();

    const menu = await openSessionMenu();
    expect(
      menuItem(menu, 'Watch and fix PR #212 in this session'),
    ).toBeUndefined();
    expect(
      menuItem(menu, 'Watch and fix PR #213 in this session'),
    ).toBeUndefined();
    expect(menuItem(menu, 'Resume watch on PR #212')).toBeUndefined();
    expect(menuItem(menu, 'Resume watch on PR #213')).toBeUndefined();
    expect(startInSession).not.toHaveBeenCalled();
  });

  it('offers no autofix item on an archived session row, whose load the daemon refuses', async () => {
    const startInSession = vi.fn().mockResolvedValue(undefined);
    const lists = new Map([['', { available: true, watches: [] }]]);
    const ctx: AutofixPrContextValue = {
      watchIndex: indexAutofixPrWatches(lists, new Map([['', '/tmp/project']])),
      lists,
      error: null,
      loaded: true,
      reload: vi.fn().mockResolvedValue(undefined),
      canStartInWorkspace: () => true,
      startInNewSession: vi.fn().mockResolvedValue(undefined),
      startInSession,
      openWatch: vi.fn().mockResolvedValue(undefined),
    };
    const prs = [
      { number: 206, url: 'https://github.com/o/r/pull/206', state: 'open' },
    ];

    active.sessions = [makeSession('s-archived', { prs, isArchived: true })];
    active.data = active.sessions;
    renderSidebar({ autofixCtx: ctx });
    await flushSidebar();
    const archivedMenu = await openSessionMenu();
    expect(
      menuItem(archivedMenu, 'Watch and fix PR #206 in this session'),
    ).toBeUndefined();

    // Control: the same row without the archived flag does offer the item, so
    // the assertion above is not vacuous.
    active.sessions = [makeSession('s-live', { prs })];
    active.data = active.sessions;
    await dismissMenu();
    renderSidebar({ autofixCtx: ctx });
    await flushSidebar();
    const liveMenu = await openSessionMenu();
    expect(
      menuItem(liveMenu, 'Watch and fix PR #206 in this session'),
    ).not.toBeUndefined();
    expect(startInSession).not.toHaveBeenCalled();
  });

  it('lets the owning session act on its in-place watch even when the index representative is a sibling checkout', async () => {
    const startInSession = vi.fn().mockResolvedValue(undefined);
    // Same shape as the sibling case: the index keeps the OTHER checkout's cwd,
    // so cwd equality alone would hide the item on the only session that can run
    // it. Ownership is resolved from this session's own watch, never from the
    // clone the index happened to keep.
    const watch = {
      pr: 210,
      repo: 'o/r',
      host: 'github.com',
      url: 'https://github.com/o/r/pull/210',
      headRefName: 'feat/owned',
      headSha: 'e'.repeat(40),
      pushes: 1,
      maxPushes: 10,
      session: 's-owner',
      preparedAt: null,
      lastCheck: null,
      checkedRecently: false,
      lastRound: null,
      stopped: null,
      inPlace: true,
      watch: null,
      ended: { at: '2026-01-01T00:00:00.000Z', reason: 'stopped' },
      needsHuman: [],
      worktreeExists: false,
      fix: null,
    };
    workspace.capabilities = {
      ...metadataCapabilities,
      workspaceCwd: '/tmp/project',
      workspaces: [
        {
          id: 'main',
          cwd: '/tmp/other-checkout',
          primary: false,
          trusted: true,
        },
        { id: 'feature', cwd: '/tmp/project', primary: true, trusted: true },
      ],
    };
    const lists = new Map([
      ['main', { available: true, root: '/repo', watches: [watch] }],
      ['', { available: true, root: '/repo', watches: [watch] }],
    ]);
    const ctx: AutofixPrContextValue = {
      watchIndex: indexAutofixPrWatches(
        lists,
        new Map([
          ['main', '/tmp/other-checkout'],
          ['', '/tmp/project'],
        ]),
      ),
      lists,
      error: null,
      loaded: true,
      reload: vi.fn().mockResolvedValue(undefined),
      canStartInWorkspace: () => true,
      startInNewSession: vi.fn().mockResolvedValue(undefined),
      startInSession,
      openWatch: vi.fn().mockResolvedValue(undefined),
    };

    active.sessions = [
      makeSession('s-owner', {
        workspaceCwd: '/tmp/project',
        prs: [
          {
            number: 210,
            url: 'https://github.com/o/r/pull/210',
            state: 'open',
          },
        ],
      }),
    ];
    active.data = active.sessions;
    renderSidebar({ autofixCtx: ctx });
    await flushSidebar();

    const menu = await openSessionMenu();
    const item = menuItem(menu, 'Watch and fix PR #210 in this session');
    expect(item).not.toBeUndefined();
    act(() => click(item!));
    await flushSidebar();
    expect(startInSession).toHaveBeenCalledWith({
      prompt: '/autofix-pr https://github.com/o/r/pull/210 --in-place --watch',
      sessionId: 's-owner',
      workspaceCwd: '/tmp/project',
    });
  });

  it('keeps the read-only watch status item on an archived row unless that row owns the watch', async () => {
    const openWatch = vi.fn().mockResolvedValue(undefined);
    const watching = (owner: string) => ({
      pr: 209,
      repo: 'o/r',
      host: 'github.com',
      url: 'https://github.com/o/r/pull/209',
      headRefName: 'feat/archived-status',
      headSha: 'd'.repeat(40),
      pushes: 1,
      maxPushes: 10,
      session: owner,
      preparedAt: null,
      lastCheck: new Date().toISOString(),
      checkedRecently: true,
      lastRound: null,
      stopped: null,
      watch: { every: 2, reply: true, instructions: '', task: 'feedc0ffee29' },
      ended: null,
      needsHuman: [],
      worktreeExists: false,
      fix: null,
    });
    const prs = [
      { number: 209, url: 'https://github.com/o/r/pull/209', state: 'open' },
    ];
    const ctxFor = (owner: string): AutofixPrContextValue => {
      const lists = new Map([
        ['', { available: true, watches: [watching(owner)] }],
      ]);
      return {
        watchIndex: indexAutofixPrWatches(
          lists,
          new Map([['', '/tmp/project']]),
        ),
        lists,
        error: null,
        loaded: true,
        reload: vi.fn().mockResolvedValue(undefined),
        canStartInWorkspace: () => true,
        startInNewSession: vi.fn().mockResolvedValue(undefined),
        startInSession: vi.fn().mockResolvedValue(undefined),
        openWatch,
      };
    };

    // Owner is a different live session: openWatch loads that one, never the
    // archived row, so the jump stays available.
    active.sessions = [
      makeSession('s-archived-watched', { prs, isArchived: true }),
    ];
    active.data = active.sessions;
    renderSidebar({ autofixCtx: ctxFor('other-live-owner') });
    await flushSidebar();
    const menu = await openSessionMenu();
    const status = menuItem(menu, 'PR #209 watch (Watching)');
    expect(status).not.toBeUndefined();
    act(() => click(status!));
    await flushSidebar();
    expect(openWatch).toHaveBeenCalledTimes(1);

    // The archived row IS the owner: opening it would answer 409, so withhold.
    active.sessions = [
      makeSession('s-archived-owner', { prs, isArchived: true }),
    ];
    active.data = active.sessions;
    await dismissMenu();
    renderSidebar({ autofixCtx: ctxFor('s-archived-owner') });
    await flushSidebar();
    const ownerMenu = await openSessionMenu();
    expect(menuItem(ownerMenu, 'PR #209 watch (Watching)')).toBeUndefined();
  });

  it('withholds the autofix start when the workspace cannot host it', async () => {
    const lists = new Map([['', { available: true, watches: [] }]]);
    const base: AutofixPrContextValue = {
      watchIndex: indexAutofixPrWatches(lists, new Map([['', '/tmp/project']])),
      lists,
      error: null,
      loaded: true,
      reload: vi.fn().mockResolvedValue(undefined),
      canStartInWorkspace: () => false,
      startInNewSession: vi.fn().mockResolvedValue(undefined),
      startInSession: vi.fn().mockResolvedValue(undefined),
      openWatch: vi.fn().mockResolvedValue(undefined),
    };
    const prs = [
      { number: 207, url: 'https://github.com/o/r/pull/207', state: 'open' },
    ];
    active.sessions = [makeSession('s-gated', { prs })];
    active.data = active.sessions;

    renderSidebar({ autofixCtx: base });
    await flushSidebar();
    const gatedMenu = await openSessionMenu();
    expect(
      menuItem(gatedMenu, 'Watch and fix PR #207 in this session'),
    ).toBeUndefined();
    await dismissMenu();

    renderSidebar({
      autofixCtx: { ...base, canStartInWorkspace: () => true },
    });
    await flushSidebar();
    const openMenu = await openSessionMenu();
    expect(
      menuItem(openMenu, 'Watch and fix PR #207 in this session'),
    ).not.toBeUndefined();

    // The gate also applies on the entry-present restart branch, not only to a
    // fresh start: with a restartable watch present, false still withholds.
    const watchedLists = new Map([
      [
        '',
        {
          available: true,
          watches: [
            {
              pr: 207,
              repo: 'o/r',
              host: 'github.com',
              url: 'https://github.com/o/r/pull/207',
              headRefName: 'feat/gated',
              headSha: 'f'.repeat(40),
              pushes: 1,
              maxPushes: 10,
              session: 'ended-owner',
              preparedAt: null,
              lastCheck: null,
              checkedRecently: false,
              lastRound: null,
              stopped: null,
              inPlace: true,
              watch: null,
              ended: { at: '2026-01-01T00:00:00.000Z', reason: 'stopped' },
              needsHuman: [],
              worktreeExists: false,
              fix: null,
            },
          ],
        },
      ],
    ]);
    await dismissMenu();
    renderSidebar({
      autofixCtx: {
        ...base,
        lists: watchedLists,
        watchIndex: indexAutofixPrWatches(
          watchedLists,
          new Map([['', '/tmp/project']]),
        ),
      },
    });
    await flushSidebar();
    const restartMenu = await openSessionMenu();
    expect(
      menuItem(restartMenu, 'Watch and fix PR #207 in this session'),
    ).toBeUndefined();
  });

  it('distinguishes Needs you, Fixing, and Retrying active watch statuses in the session overflow menu', async () => {
    const lists = new Map([
      [
        '',
        {
          available: true,
          watches: [
            {
              pr: 301,
              repo: 'o/r',
              host: 'github.com',
              url: 'https://github.com/o/r/pull/301',
              headRefName: 'feat/needs',
              headSha: 'a'.repeat(40),
              pushes: 1,
              maxPushes: 10,
              session: 's-needs',
              preparedAt: null,
              lastCheck: null,
              checkedRecently: true,
              lastRound: null,
              stopped: null,
              watch: {
                every: 2,
                reply: true,
                instructions: '',
                task: 'feedc0ffee31',
              },
              ended: null,
              needsHuman: [
                {
                  sha: 'a'.repeat(40),
                  at: '2026-11-28T00:00:00Z',
                  text: 'Need A',
                },
                {
                  sha: 'a'.repeat(40),
                  at: '2026-11-28T00:01:00Z',
                  text: 'Need B',
                },
              ],
              worktreeExists: true,
              fix: null,
            },
            {
              pr: 302,
              repo: 'o/r',
              host: 'github.com',
              url: 'https://github.com/o/r/pull/302',
              headRefName: 'feat/fix',
              headSha: 'a'.repeat(40),
              pushes: 1,
              maxPushes: 10,
              session: 's-fix',
              preparedAt: null,
              lastCheck: null,
              checkedRecently: true,
              lastRound: null,
              stopped: null,
              watch: {
                every: 2,
                reply: true,
                instructions: '',
                task: 'feedc0ffee32',
              },
              ended: null,
              needsHuman: [],
              worktreeExists: true,
              fix: { attempt: '0123456789ab', startedAt: null, fresh: true },
            },
            {
              pr: 303,
              repo: 'o/r',
              host: 'github.com',
              url: 'https://github.com/o/r/pull/303',
              headRefName: 'feat/retry',
              headSha: 'a'.repeat(40),
              pushes: 1,
              maxPushes: 10,
              session: 's-retry',
              preparedAt: null,
              lastCheck: null,
              checkedRecently: true,
              lastRound: null,
              stopped: null,
              watch: {
                every: 2,
                reply: true,
                instructions: '',
                task: 'feedc0ffee33',
              },
              ended: null,
              needsHuman: [],
              worktreeExists: true,
              fix: { attempt: '0123456789ab', startedAt: null, fresh: false },
            },
          ],
        },
      ],
    ]);
    const ctx: AutofixPrContextValue = {
      watchIndex: indexAutofixPrWatches(lists, new Map([['', '/tmp/project']])),
      lists,
      error: null,
      loaded: true,
      reload: vi.fn().mockResolvedValue(undefined),
      canStartInWorkspace: () => true,
      startInNewSession: vi.fn().mockResolvedValue(undefined),
      startInSession: vi.fn().mockResolvedValue(undefined),
      openWatch: vi.fn().mockResolvedValue(undefined),
    };
    active.sessions = [
      makeSession('s-statuses', {
        prs: [
          {
            number: 301,
            url: 'https://github.com/o/r/pull/301',
            state: 'open',
          },
          {
            number: 302,
            url: 'https://github.com/o/r/pull/302',
            state: 'open',
          },
          {
            number: 303,
            url: 'https://github.com/o/r/pull/303',
            state: 'open',
          },
        ],
      }),
    ];
    active.data = active.sessions;
    renderSidebar({ autofixCtx: ctx });
    await flushSidebar();

    const menu = await openSessionMenu();
    const prMenu = await openPrSubmenu(menu);
    expect(
      menuItem(prMenu, 'PR #301 watch (Needs you (2))'),
    ).not.toBeUndefined();
    expect(menuItem(prMenu, 'PR #302 watch (Fixing)')).not.toBeUndefined();
    expect(menuItem(prMenu, 'PR #303 watch (Retrying)')).not.toBeUndefined();
  });

  it('offers autofix once per PR when a binding repeats, keeping its newest state', async () => {
    const startInSession = vi.fn().mockResolvedValue(undefined);
    const lists = new Map([['', { available: true, watches: [] }]]);
    const ctx: AutofixPrContextValue = {
      watchIndex: indexAutofixPrWatches(lists, new Map([['', '/tmp/project']])),
      lists,
      error: null,
      loaded: true,
      reload: vi.fn().mockResolvedValue(undefined),
      canStartInWorkspace: () => true,
      startInNewSession: vi.fn().mockResolvedValue(undefined),
      startInSession,
      openWatch: vi.fn().mockResolvedValue(undefined),
    };
    active.sessions = [
      makeSession('s-repeated', {
        prs: [
          {
            number: 401,
            url: 'https://github.com/o/r/pull/401',
            state: 'open',
          },
          {
            number: 402,
            url: 'https://github.com/o/r/pull/402',
            state: 'merged',
          },
          {
            number: 404,
            url: 'https://github.com/o/r/pull/404',
            state: 'open',
          },
          // A later entry repeats #401 with its newest state.
          {
            number: 401,
            url: 'https://GITHUB.com/o/r/pull/401/',
            state: 'merged',
          },
          {
            number: 403,
            url: 'https://github.com/o/r/pull/403',
            state: 'open',
          },
        ],
      }),
    ];
    active.data = active.sessions;
    renderSidebar({ autofixCtx: ctx });
    await flushSidebar();

    const menu = await openSessionMenu();
    const prMenu = await openPrSubmenu(menu);
    const prItems = Array.from(
      prMenu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    )
      .map((item) => item.textContent?.trim() ?? '')
      .filter((label) => /PR #\d+/.test(label));
    // The newest copy of #401 is merged, so no autofix is offered for it at
    // all; each active PR is offered once, newest binding first.
    expect(prItems).toEqual([
      'Watch and fix PR #403 in this session',
      'Watch and fix PR #404 in this session',
    ]);

    act(() =>
      click(menuItem(prMenu, 'Watch and fix PR #403 in this session')!),
    );
    await flushSidebar();
    expect(startInSession).toHaveBeenCalledWith({
      prompt: '/autofix-pr https://github.com/o/r/pull/403 --in-place --watch',
      sessionId: 's-repeated',
      workspaceCwd: '/tmp/project',
    });
  });

  it('dispatches hover SessionDetailsTooltip Autofix in the hovered session in place, and withholds it on archived and removed-worktree rows', async () => {
    vi.useFakeTimers();
    try {
      const startInSession = vi.fn().mockResolvedValue(undefined);
      const startInNewSession = vi.fn().mockResolvedValue(undefined);
      const lists = new Map([['', { available: true, watches: [] }]]);
      const ctx: AutofixPrContextValue = {
        watchIndex: indexAutofixPrWatches(
          lists,
          new Map([['', '/tmp/project']]),
        ),
        lists,
        error: null,
        loaded: true,
        reload: vi.fn().mockResolvedValue(undefined),
        canStartInWorkspace: () => true,
        startInNewSession,
        startInSession,
        openWatch: vi.fn().mockResolvedValue(undefined),
      };
      const pr = {
        number: 309,
        url: 'https://github.com/o/r/pull/309',
        state: 'open',
      };
      active.sessions = [
        makeSession('s-hover', { displayName: 'Hover target', prs: [pr] }),
      ];
      active.data = active.sessions;
      renderSidebar({ autofixCtx: ctx });
      await act(async () => {
        await Promise.resolve();
      });

      const hoverAnchor = Array.from(
        document.querySelectorAll<HTMLElement>('[data-slot="popover-anchor"]'),
      ).find((el) => el.textContent?.includes('Hover target'))!;
      expect(hoverAnchor).toBeDefined();
      act(() => {
        hoverAnchor.dispatchEvent(new Event('pointerover', { bubbles: true }));
        vi.advanceTimersByTime(300);
      });
      const btn = document.querySelector<HTMLButtonElement>(
        '[data-testid="autofix-pr-action"]',
      );
      expect(btn?.textContent).toBe('Watch and fix');
      expect(btn?.title).toContain('Watch PR #309 in this session');
      await act(async () => {
        btn!.click();
        await Promise.resolve();
      });
      expect(startInSession).toHaveBeenCalledWith({
        prompt:
          '/autofix-pr https://github.com/o/r/pull/309 --in-place --watch',
        sessionId: 's-hover',
        workspaceCwd: '/tmp/project',
        failureFallback: 'Could not start /autofix-pr',
        surfaceFailure: true,
      });
      expect(startInNewSession).not.toHaveBeenCalled();

      // Archived row rendered via renderSessionRow(..., { isArchived: true })
      // hides Autofix in its hover tooltip even if the raw summary omitted
      // `isArchived: true`.
      const archivedHost = document.createElement('div');
      document.body.appendChild(archivedHost);
      try {
        connection.capabilities = {
          ...metadataCapabilities,
          features: [...metadataCapabilities.features, 'session_archive'],
        };
        workspace.capabilities = connection.capabilities;
        active.sessions = [];
        active.data = [];
        archived.sessions = [
          makeSession('s-archived-hover', {
            displayName: 'Archived hover',
            prs: [pr],
          }),
        ];
        archived.data = archived.sessions;
        renderSidebar({
          autofixCtx: ctx,
          archivedSessionsTarget: archivedHost,
        });
        await act(async () => {
          await Promise.resolve();
        });
        const archivedAnchor = Array.from(
          archivedHost.querySelectorAll<HTMLElement>(
            '[data-slot="popover-anchor"]',
          ),
        ).find((el) => el.textContent?.includes('Archived hover'))!;
        expect(archivedAnchor).toBeDefined();
        act(() => {
          archivedAnchor.dispatchEvent(
            new Event('pointerover', { bubbles: true }),
          );
          vi.advanceTimersByTime(300);
        });
        expect(
          document.querySelector('[role="dialog"]')?.textContent,
        ).toContain('Pull Request #309');
        expect(
          document.querySelector('[data-testid="autofix-pr-action"]'),
        ).toBeNull();
      } finally {
        archivedHost.remove();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('offers no autofix menu item on a session whose worktree was removed', async () => {
    const startInSession = vi.fn().mockResolvedValue(undefined);
    const lists = new Map([['', { available: true, watches: [] }]]);
    const ctx: AutofixPrContextValue = {
      watchIndex: indexAutofixPrWatches(lists, new Map([['', '/tmp/project']])),
      lists,
      error: null,
      loaded: true,
      reload: vi.fn().mockResolvedValue(undefined),
      canStartInWorkspace: () => true,
      startInNewSession: vi.fn().mockResolvedValue(undefined),
      startInSession,
      openWatch: vi.fn().mockResolvedValue(undefined),
    };
    active.sessions = [
      makeSession('s-reclaimed-wt', {
        prs: [
          {
            number: 310,
            url: 'https://github.com/o/r/pull/310',
            state: 'open',
          },
        ],
        worktree: {
          slug: 'reclaimed',
          path: '/tmp/project/.qwen/worktrees/reclaimed',
          branch: '',
          worktreeRemoved: { archiveKey: 'snap.tar.gz' },
        },
      }),
    ];
    active.data = active.sessions;
    renderSidebar({ autofixCtx: ctx });
    await flushSidebar();

    const menu = await openSessionMenu();
    expect(
      menuItem(menu, 'Watch and fix PR #310 in this session'),
    ).toBeUndefined();
    expect(startInSession).not.toHaveBeenCalled();
  });

  it('hover tooltip resolves owner identity from the hovered session cwd, not the active workspace, across two root-less workspaces', async () => {
    vi.useFakeTimers();
    try {
      const pr = {
        number: 311,
        url: 'https://github.com/o/r/pull/311',
        state: 'open',
      };
      const activeWatch = {
        pr: 311,
        repo: 'o/r',
        host: 'github.com',
        url: pr.url,
        headRefName: 'feat/311',
        headSha: 'a'.repeat(40),
        pushes: 1,
        maxPushes: 10,
        session: 'shared-id',
        preparedAt: null,
        lastCheck: null,
        checkedRecently: true,
        lastRound: null,
        stopped: null,
        inPlace: false,
        watch: {
          every: 2,
          reply: true,
          instructions: '',
          task: 'feedc0ffee12',
        },
        ended: null,
        needsHuman: [],
        worktreeExists: true,
        fix: null,
      };
      // Active workspace is clone-a (/tmp/project); the hovered archived rows
      // sit in clone-b (/clone-b) and clone-a. Root-less lists force the cwd
      // fallback, so the asserted behavior depends on the hovered session's own
      // cwd reaching the resolver — not the active connection cwd.
      connection.capabilities = {
        ...metadataCapabilities,
        workspaceCwd: '/tmp/project',
        features: [...metadataCapabilities.features, 'session_archive'],
        workspaces: [
          { id: 'clone-b', cwd: '/clone-b', primary: false, trusted: true },
          { id: 'clone-a', cwd: '/tmp/project', primary: true, trusted: true },
        ],
      };
      workspace.capabilities = connection.capabilities;
      const lists = new Map([
        ['', { available: true, watches: [activeWatch] }],
        ['clone-b', { available: true, watches: [{ ...activeWatch }] }],
      ]);
      const ctx: AutofixPrContextValue = {
        watchIndex: indexAutofixPrWatches(
          lists,
          new Map([
            ['', '/tmp/project'],
            ['clone-b', '/clone-b'],
          ]),
        ),
        lists,
        error: null,
        loaded: true,
        reload: vi.fn().mockResolvedValue(undefined),
        getWatchListForWorkspace: (cwd) =>
          cwd === '/clone-b'
            ? lists.get('clone-b')
            : cwd === '/tmp/project'
              ? lists.get('')
              : undefined,
        canStartInWorkspace: () => true,
        startInNewSession: vi.fn().mockResolvedValue(undefined),
        startInSession: vi.fn().mockResolvedValue(undefined),
        openWatch: vi.fn().mockResolvedValue(undefined),
      };
      // The index elects clone-a's active watch (cwd /tmp/project, no root).
      expect([...ctx.watchIndex.values()][0]?.workspaceCwd).toBe(
        '/tmp/project',
      );

      const archivedHost = document.createElement('div');
      document.body.appendChild(archivedHost);
      const hoverArchived = async (
        displayName: string,
        workspaceCwd: string,
      ) => {
        active.sessions = [];
        active.data = [];
        archived.sessions = [
          makeSession('shared-id', {
            displayName,
            workspaceCwd,
            prs: [pr],
          }),
        ];
        archived.data = archived.sessions;
        renderSidebar({
          autofixCtx: ctx,
          archivedSessionsTarget: archivedHost,
        });
        await act(async () => {
          await Promise.resolve();
        });
        const anchor = Array.from(
          archivedHost.querySelectorAll<HTMLElement>(
            '[data-slot="popover-anchor"]',
          ),
        ).find((el) => el.textContent?.includes(displayName))!;
        expect(anchor).toBeDefined();
        act(() => {
          anchor.dispatchEvent(new Event('pointerover', { bubbles: true }));
          vi.advanceTimersByTime(300);
        });
        return document.querySelector<HTMLButtonElement>(
          '[data-testid="autofix-pr-action"]',
        );
      };

      try {
        // Hovered archived session in clone-b (cwd != active /tmp/project): the
        // elected owner lives in clone-a, so the read-only Watching jump stays.
        // Forwarding the active cwd or dropping the session cwd would hide it.
        const cloneBBtn = await hoverArchived(
          'CloneB archived same id',
          '/clone-b',
        );
        expect(cloneBBtn?.getAttribute('data-autofix-pr-state')).toBe(
          'watching',
        );

        // Hovered archived session in clone-a IS the elected owner: no action.
        const cloneABtn = await hoverArchived(
          'CloneA archived owner',
          '/tmp/project',
        );
        expect(cloneABtn).toBeNull();
      } finally {
        archivedHost.remove();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('renders archived rows with default action items without hitting a rename binding error', async () => {
    const archivedHost = document.createElement('div');
    document.body.appendChild(archivedHost);
    connection.capabilities = {
      ...metadataCapabilities,
      features: [...metadataCapabilities.features, 'session_archive'],
    };
    workspace.capabilities = connection.capabilities;
    archived.sessions = [
      makeSession('s-archived-default', {
        displayName: 'Archived default row',
        isArchived: true,
      }),
    ];
    archived.data = archived.sessions;
    try {
      renderSidebar({ archivedSessionsTarget: archivedHost });
      await act(async () => {
        await Promise.resolve();
        await flushSidebar();
      });
      expect(archivedHost.textContent).toContain('Archived default row');
    } finally {
      archivedHost.remove();
    }
  });
});
