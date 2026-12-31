// @vitest-environment jsdom
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type {
  DaemonSessionLiveState,
  DaemonSessionPrInfo,
} from '@qwen-code/sdk/daemon';
import {
  DAEMON_APPROVAL_MODES,
  createSidebarMocks,
  installSidebarDomShims,
  makeSidebarSession,
  sidebarSessionPage,
  staticSidebarSessionCatalogQuery,
  useResolvedWebShellSessions,
} from '../../test/sidebarHarness';
import {
  acknowledgePrAttention,
  ensurePrAttentionBaseline,
  resetPrAttentionAckForTests,
} from '../../utils/prAttention';
import {
  sessionErrorInboxKey,
  writeInboxAckMap,
} from '../event-inbox/event-inbox-model';

const mocks = createSidebarMocks({
  workspaceBaseUrl: 'https://host.test',
  connectionCapabilities: {
    qwenCodeVersion: '1.2.3',
    features: ['workspace_qualified_rest_core', 'session_organization'],
  },
  workspaceCapabilities: {
    qwenCodeVersion: '1.2.3',
    features: ['standalone_sessions_v1'],
  },
});
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DAEMON_APPROVAL_MODES,
  useConnection: () => mocks.connection,
  useActions: () => mocks.actions,
  useWorkspace: () => mocks.workspace,
  useWorkspaceActions: () => mocks.workspaceActions,
  useChannels: () => mocks.channels,
  useStreamingState: () => streamingState,
  useSessions: (options?: { archiveState?: string; group?: string }) =>
    sidebarSessionPage(mocks, options),
}));
vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useWebShellSessions: (
    options?: Parameters<typeof useResolvedWebShellSessions>[1],
  ) => useResolvedWebShellSessions(mocks, options),
  useSessionCatalogController: () => ({
    refreshQueries: mocks.refreshSessionCatalogQueries,
    invalidateWorkspace: vi.fn(),
    refreshWorkspace: vi.fn(),
    renamed: vi.fn(),
  }),
  useSessionCatalogPolling: () => undefined,
  useSessionCatalogQuery: () => staticSidebarSessionCatalogQuery(),
  useSessionCatalogQueries: mocks.useSessionCatalogQueries,
}));
vi.mock('../../live/live-presence', () => ({ useLivePresence: () => null }));
const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');
installSidebarDomShims();
const { listStandaloneSessionsPage: standalone, workspaceByCwd } =
  mocks.workspace.client;
const list = vi.fn().mockResolvedValue({ sessions: [] });
const workspace = workspaceByCwd.getMockImplementation()!;
workspaceByCwd.mockImplementation((cwd: string) => ({
  ...workspace(cwd),
  listWorkspaceSessionsPage: list.bind(null, cwd),
}));
const workspaces = [
  { cwd: '/tmp/project', id: 'a', primary: true, trusted: true },
  { cwd: '/b', id: 'b', primary: false, trusted: true },
  { cwd: '/denied', id: 'c', primary: false, trusted: false },
];
let streamingState = 'idle';
let root: Root;
let host: HTMLDivElement;
async function mount(
  overrides: Partial<ComponentProps<typeof WebShellSidebar>> = {},
) {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await render(overrides);
}
async function render(
  overrides: Partial<ComponentProps<typeof WebShellSidebar>>,
) {
  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <WebShellSidebar
          layout="rail"
          activePage="home"
          collapsed={false}
          workspaces={workspaces}
          hideProjectHeader
          onOpenHome={vi.fn()}
          onCollapsedChange={vi.fn()}
          onOpenSettings={vi.fn()}
          onOpenPlugins={vi.fn()}
          onOpenChannels={vi.fn()}
          onOpenDaemonStatus={vi.fn()}
          onOpenScheduledTasks={vi.fn()}
          onOpenWorkflows={vi.fn()}
          onOpenGoals={vi.fn()}
          onOpenSessions={vi.fn()}
          onOpenSplitView={vi.fn()}
          onNewSession={() => false}
          onLoadSession={mocks.loadSession}
          onError={vi.fn()}
          theme="dark"
          onThemeChange={vi.fn()}
          {...overrides}
        />
      </I18nProvider>,
    );
  });
}
function queue() {
  return host.querySelector('section[aria-label="Needs me"]')!;
}
function todoButton() {
  return host.querySelector<HTMLButtonElement>(
    '[data-web-shell-session-action-queue] button:nth-of-type(2)',
  )!;
}
async function click(label: string) {
  const target =
    label === 'Needs me'
      ? todoButton()
      : [...host.querySelectorAll('button')].find(
          (button) => button.textContent === label,
        );
  expect(target).toBeDefined();
  await act(async () => target!.click());
}
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  resetPrAttentionAckForTests();
  writeInboxAckMap({});
  window.localStorage.clear();
  list.mockReset().mockResolvedValue({ sessions: [] });
  standalone.mockReset().mockResolvedValue({ sessions: [] });
  mocks.loadSession.mockClear();
});

it('scans authorized pages on demand, retains partial results and routes a child by owner', async () => {
  let offline = true;
  list.mockImplementation(
    async (cwd: string, { cursor }: { cursor?: string }) => {
      if (cwd !== '/b') {
        if (offline) throw new Error('offline');
        return { sessions: [] };
      }
      return cursor
        ? {
            sessions: [
              makeSidebarSession('child', {
                workspaceCwd: cwd,
                parentSessionId: 'parent',
                isWaitingForPermission: true,
                prs: [
                  {
                    url: 'https://github.com/a/b/pull/1',
                    number: 1,
                    state: 'open',
                    activity: {
                      headSha: 'a'.repeat(40),
                      observedAt: '2026-10-01',
                      checks: 'failing',
                    },
                  },
                ],
              }),
            ],
          }
        : { sessions: [], nextCursor: 'tail' };
    },
  );
  await mount();
  expect(list).not.toHaveBeenCalled();
  await click('Needs me');
  expect(list.mock.calls.map(([cwd]) => cwd).sort()).toEqual([
    '/b',
    '/b',
    '/tmp/project',
  ]);
  expect(queue().textContent).toContain('Only loaded');
  expect(todoButton().getAttribute('aria-description')).toBe('1+');
  expect(queue().querySelectorAll('li')).toHaveLength(1);
  expect(queue().textContent).toContain('Approval · CI failed');
  offline = false;
  await click('Retry');
  expect(queue().textContent).not.toContain('Only loaded');
  expect(todoButton().getAttribute('aria-description')).toBe('1');
  await act(async () =>
    queue().querySelector<HTMLButtonElement>('li button')!.click(),
  );
  expect(mocks.loadSession).toHaveBeenCalledWith('child', '/b');
  await click('All');
  expect(queue()).toBeNull();
});

it('counts loaded actions once, replaces the hint with the scan and drops superseded continuation', async () => {
  const saved = mocks.active;
  const interrupted = makeSidebarSession('same', {
    needsContinuation: true,
    prs: [
      {
        url: 'https://github.com/a/b/pull/1',
        number: 1,
        state: 'open',
        activity: {
          headSha: 'a'.repeat(40),
          observedAt: '2026-10-01',
          checks: 'failing',
        },
      },
    ],
  });
  const stale = makeSidebarSession('gone', { isWaitingForPermission: true });
  mocks.active = {
    ...saved,
    sessions: [interrupted, stale],
    data: [interrupted, stale],
  };
  list.mockImplementation(async (cwd: string) => ({
    sessions:
      cwd === '/b'
        ? [
            makeSidebarSession('same', {
              workspaceCwd: cwd,
              isWaitingForUserQuestion: true,
            }),
          ]
        : [interrupted],
  }));
  try {
    await mount();
    expect(list).not.toHaveBeenCalled();
    expect(todoButton().getAttribute('aria-description')).toBe('2+');
    await click('Needs me');
    expect(todoButton().getAttribute('aria-description')).toBe('2');
    expect(queue().querySelectorAll('li')).toHaveLength(2);
    expect(queue().textContent).not.toContain('gone');
    expect(queue().textContent).toContain('Continue · CI failed');
    expect(queue().textContent).toContain('Input');
    const { getSessionCatalogStore } = await import(
      '../../session-catalog/session-catalog-store'
    );
    const store = getSessionCatalogStore(
      mocks.workspace
        .client as unknown as import('@qwen-code/sdk/daemon').DaemonClient,
    );
    act(() => {
      store.applyLiveState('/tmp/project', [
        {
          sessionId: 'same',
          clientCount: 1,
          hasActivePrompt: false,
          isWaitingForPermission: false,
          isWaitingForUserQuestion: false,
          updatedAt: '2026-01-02',
        },
      ]);
    });
    expect(queue().textContent).not.toContain('Continue');
    expect(queue().textContent).toContain('CI failed');
    expect(list).toHaveBeenCalledTimes(2);
    act(() => store.markWorkspaceLiveStateUnavailable('/tmp/project'));
  } finally {
    mocks.active = saved;
  }
});

it.each([false, true])(
  'tracks secondary live waits and turn errors on Home without rescanning (summary error: %s)',
  async (summaryError) => {
    vi.useFakeTimers();
    const capabilities = mocks.connection.capabilities!;
    mocks.connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features!, 'workspace_session_live_state'],
      workspaces,
    };
    const client = mocks.workspace.client as typeof mocks.workspace.client & {
      getWorkspaceSessionLiveState?: ReturnType<typeof vi.fn>;
    };
    let live: Partial<DaemonSessionLiveState> | undefined;
    client.getWorkspaceSessionLiveState = vi.fn(async (cwd: string) => ({
      v: 1,
      catalogVersion: { generation: 'gen', revision: 1 },
      sessions:
        cwd === '/b' && live
          ? [
              {
                sessionId: 'same',
                clientCount: 1,
                hasActivePrompt: false,
                ...live,
              },
            ]
          : [],
    }));
    list.mockImplementation(async (cwd: string) => ({
      sessions: [
        makeSidebarSession('same', {
          workspaceCwd: cwd,
          displayName: cwd === '/b' ? 'Secondary' : 'Primary',
          hasTurnError: cwd === '/b' && summaryError,
          isWaitingForPermission: cwd === '/b' && !summaryError,
        }),
      ],
    }));
    async function tick(next?: typeof live) {
      live = next;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_000);
      });
    }
    try {
      await mount();
      await tick();
      expect(
        Array.from(
          new Set(
            client.getWorkspaceSessionLiveState.mock.calls.map(([cwd]) => cwd),
          ),
        ).sort(),
      ).toEqual(['/b', '/tmp/project']);
      expect(list).not.toHaveBeenCalled();
      await click('Needs me');
      const fallback = summaryError ? 'Secondary' : 'No matching sessions';
      expect(queue().textContent).toContain(fallback);
      const { getSessionCatalogStore } = await import(
        '../../session-catalog/session-catalog-store'
      );
      const store = getSessionCatalogStore(
        client as unknown as import('@qwen-code/sdk/daemon').DaemonClient,
      );
      act(() => store.markWorkspaceLiveStateUnavailable('/b'));
      expect(queue().textContent).toContain(fallback);
      await tick({});
      expect(queue().textContent).toContain(fallback);
      for (const reason of [
        'isWaitingForPermission',
        'isWaitingForUserQuestion',
      ]) {
        await tick({ hasActivePrompt: true, [reason]: true });
        expect(queue().textContent).toContain('Secondary');
        expect(queue().textContent).not.toContain('Primary');
        expect(queue().textContent).toContain(
          reason === 'isWaitingForPermission' ? 'Approval' : 'Input',
        );
        await tick();
        expect(queue().textContent).toContain(fallback);
        expect(queue().textContent).not.toContain('Approval');
        expect(queue().textContent).not.toContain('Input');
      }
      await tick({
        hasActivePrompt: true,
        isWaitingForPermission: true,
        isWaitingForUserQuestion: true,
      });
      expect(queue().textContent).toContain('Secondary');
      expect(queue().textContent).toContain('Approval · Input');
      await tick();
      expect(queue().textContent).toContain(fallback);
      expect(queue().textContent).not.toContain('Approval');
      expect(queue().textContent).not.toContain('Input');
      await tick({ hasTurnError: true });
      expect(queue().textContent).toContain('Secondary');
      expect(queue().textContent).not.toContain('Primary');
      await tick({ hasTurnError: true, hasActivePrompt: true });
      expect(queue().textContent).toContain('No matching sessions');
      await tick({ hasTurnError: true, activeWorkState: 'active' });
      expect(queue().textContent).toContain('No matching sessions');
      await tick({ hasTurnError: true });
      expect(queue().textContent).toContain('Secondary');
      const { id, fingerprint } = sessionErrorInboxKey(
        '/b\0same',
        undefined,
        '2026-01-01T00:00:00.000Z',
      );
      act(() =>
        writeInboxAckMap({ [id]: { fingerprint, ackedAt: Date.now() } }),
      );
      expect(queue().textContent).toContain('No matching sessions');
      await tick({ hasTurnError: true, updatedAt: '2025-12-31T00:00:00.000Z' });
      expect(queue().textContent).toContain('No matching sessions');
      await tick({ hasTurnError: true, updatedAt: '2026-01-02T00:00:00.000Z' });
      expect(queue().textContent).toContain('Secondary');
      await tick({
        hasTurnError: false,
        updatedAt: '2026-01-03T00:00:00.000Z',
      });
      expect(queue().textContent).toContain('No matching sessions');
      act(() => writeInboxAckMap({}));
      await tick();
      expect(queue().textContent).toContain('No matching sessions');
      act(() => store.markWorkspaceLiveStateUnavailable('/b'));
      expect(store.getWorkspaceLiveSessions('/b')).toBeUndefined();
      expect(queue().textContent).toContain('No matching sessions');
      await tick({ hasTurnError: true, updatedAt: '2026-01-04T00:00:00.000Z' });
      expect(queue().textContent).toContain('Secondary');
      await tick();
      expect(queue().textContent).toContain('Secondary');
      await click('All');
      await tick({ isWaitingForPermission: true });
      expect(list).toHaveBeenCalledTimes(2);
    } finally {
      mocks.connection.capabilities = capabilities;
      delete client.getWorkspaceSessionLiveState;
      vi.useRealTimers();
    }
  },
);

it('refreshes only standalone rows when a standalone turn ends in Needs me', async () => {
  const props = {
    onLoadStandaloneSession: vi.fn(),
    onStandaloneNotice: vi.fn(),
  };
  localStorage.setItem('qwen.sidebar.actionQueue:https://host.test', 'todo');
  const solo = makeSidebarSession('solo', {
    sourceType: 'standalone',
    workspaceCwd: '/private',
  });
  standalone
    .mockResolvedValueOnce({
      sessions: [{ ...solo, isWaitingForPermission: true }],
    })
    .mockResolvedValue({ sessions: [solo] });
  streamingState = 'waiting';
  mocks.connection.sessionContext = { kind: 'standalone' };
  mocks.connection.sessionId = 'solo';
  try {
    await mount(props);
    expect(queue().textContent).toContain('Approval');
    streamingState = 'idle';
    await render(props);
    expect(standalone).toHaveBeenCalledTimes(2);
    expect(queue().textContent).toContain('No matching sessions');
    expect(list).toHaveBeenCalledTimes(2);
  } finally {
    streamingState = 'idle';
    delete mocks.connection.sessionContext;
    mocks.connection.sessionId = null;
  }
});

it('honors a lock even with a persisted view and standalone navigation', async () => {
  localStorage.setItem('qwen.sidebar.actionQueue:https://host.test', 'todo');
  await mount({
    lockedWorkspaceCwd: '/b',
    onLoadStandaloneSession: vi.fn(),
    onStandaloneNotice: vi.fn(),
  });
  expect(list.mock.calls.map(([cwd]) => cwd)).toEqual(['/b']);
  expect(standalone).not.toHaveBeenCalled();
});

it('routes standalone sessions without a project and observes Inbox acknowledgement', async () => {
  localStorage.setItem('qwen.sidebar.actionQueue:https://host.test', 'todo');
  const session = makeSidebarSession('solo', {
    workspaceCwd: '/private',
    sourceType: 'standalone',
    hasTurnError: true,
  });
  standalone.mockResolvedValue({ sessions: [session] });
  const open = vi.fn();
  await mount({ onLoadStandaloneSession: open, onStandaloneNotice: vi.fn() });
  expect(queue().textContent).toContain('No-workspace sessions');
  expect(queue().textContent).not.toContain('/private');
  await act(async () =>
    queue().querySelector<HTMLButtonElement>('li button')!.click(),
  );
  expect(open).toHaveBeenCalledWith('solo', 'Session solo');
  expect(mocks.loadSession).not.toHaveBeenCalled();
  const { id, fingerprint } = sessionErrorInboxKey(
    '\0solo',
    undefined,
    session.updatedAt,
  );
  act(() => writeInboxAckMap({ [id]: { fingerprint, ackedAt: Date.now() } }));
  expect(queue().textContent).toContain('No matching sessions');
});

it('uses the owner watermark against the latest same-head comment, never first-sight backlog', async () => {
  const pr: DaemonSessionPrInfo = {
    number: 1,
    url: 'https://github.com/a/b/pull/1',
    state: 'open',
    activity: {
      observedAt: '2026-10-02',
      commentsObservedAt: '2026-10-02',
      headSha: 'a'.repeat(40),
      latestComment: {
        id: 'old',
        author: 'user',
        createdAt: '2026-10-01',
        excerpt: 'old',
      },
    },
  };
  const newer = {
    ...pr,
    activity: {
      ...pr.activity!,
      observedAt: '2026-10-01',
      commentsObservedAt: '2026-10-04',
      latestComment: {
        id: 'new',
        author: 'user',
        createdAt: '2026-10-03',
        excerpt: 'please check',
      },
    },
  };
  ensurePrAttentionBaseline('owner', pr);
  list.mockImplementation(async (cwd: string) => ({
    sessions:
      cwd === '/b'
        ? [makeSidebarSession('copy', { workspaceCwd: cwd, prs: [newer] })]
        : [
            makeSidebarSession('owner', { prs: [{ ...pr, role: 'fix' }] }),
            makeSidebarSession('history', {
              prs: [
                { ...newer, number: 2, url: 'https://github.com/a/b/pull/2' },
              ],
            }),
          ],
  }));
  await mount();
  await click('Needs me');
  expect(queue().querySelectorAll('li')).toHaveLength(1);
  expect(queue().textContent).toContain('Session owner');
  expect(queue().textContent).toContain('Review comments');
  act(() => acknowledgePrAttention('owner', newer));
  expect(queue().textContent).toContain('No matching sessions');
});

it('does not activate the saved view for managed content', async () => {
  localStorage.setItem('qwen.sidebar.actionQueue:https://host.test', 'todo');
  await mount({ sessionContent: <div>Managed</div> });
  expect(
    host.querySelector('[data-web-shell-session-action-queue]'),
  ).toBeNull();
  expect(list).not.toHaveBeenCalled();
});

it('hides the regular session tree while filtered, suppresses hidden compact drawer scans and preserves standalone Event Inbox attention (R1-16, R1-20..23, R1-44)', async () => {
  const savedActive = mocks.active;
  mocks.active = {
    ...mocks.active,
    sessions: [makeSidebarSession('tree-row', { displayName: 'Tree Row' })],
  };
  const solo = makeSidebarSession('solo', {
    sourceType: 'standalone',
    workspaceCwd: '/private',
    isWaitingForPermission: true,
  });
  standalone.mockResolvedValue({ sessions: [solo] });
  localStorage.setItem('qwen.sidebar.actionQueue:https://host.test', 'todo');
  try {
    // Hidden compact drawer must not scan until mobileOpen is true.
    await mount({
      containerWidth: 600,
      mobileOpen: false,
      onOpenEventInbox: vi.fn(),
      onLoadStandaloneSession: vi.fn(),
      onStandaloneNotice: vi.fn(),
    });
    expect(list).not.toHaveBeenCalled();
    expect(
      standalone.mock.calls.filter(([opts]) => opts?.pageSize === 100),
    ).toHaveLength(0);

    // Opening the compact drawer scans, hides tree rows and preserves Event Inbox standalone attention.
    await render({
      containerWidth: 600,
      mobileOpen: true,
      onOpenEventInbox: vi.fn(),
      onLoadStandaloneSession: vi.fn(),
      onStandaloneNotice: vi.fn(),
    });
    expect(list).toHaveBeenCalled();
    expect(host.textContent).not.toContain('Tree Row');
    expect(queue().textContent).toContain('Session solo');
    const inboxNav = host.querySelector<HTMLElement>(
      'button[aria-label*="Event Inbox"]',
    );
    expect(inboxNav?.getAttribute('aria-label')).toContain('1');

    // Clicking the current standalone session routes to onSelectCurrentSession.
    const onSelectCurrentSession = vi.fn();
    const onLoadStandaloneSession = vi.fn();
    mocks.connection.sessionContext = { kind: 'standalone' };
    mocks.connection.sessionId = 'solo';
    await render({
      containerWidth: 600,
      mobileOpen: true,
      onSelectCurrentSession,
      onLoadStandaloneSession,
      onStandaloneNotice: vi.fn(),
    });
    const currentBtn = queue().querySelector<HTMLButtonElement>('li button')!;
    expect(currentBtn.getAttribute('aria-current')).toBe('page');
    await act(async () => currentBtn.click());
    expect(onSelectCurrentSession).toHaveBeenCalledOnce();
    expect(onLoadStandaloneSession).not.toHaveBeenCalled();
    expect(mocks.loadSession).not.toHaveBeenCalled();

    // Switching back to All restores the regular tree.
    await click('All');
    expect(host.textContent).toContain('Tree Row');
  } finally {
    mocks.active = savedActive;
    delete mocks.connection.sessionContext;
    mocks.connection.sessionId = null;
  }
});

it('maps total source failure with zero entries to error coverage and skips excluded surfaces (R1-20, R1-44)', async () => {
  localStorage.setItem('qwen.sidebar.actionQueue:https://host.test', 'todo');
  const caps = mocks.connection.capabilities!;
  mocks.connection.capabilities = {
    ...caps,
    features: [...caps.features!, 'session_source_metadata'],
  };
  try {
    await mount({ activePage: 'channels', layout: 'rail' });
    expect(list).not.toHaveBeenCalled();

    list.mockRejectedValue(new Error('down'));
    standalone.mockRejectedValue(new Error('down'));
    await render({ activePage: 'home', layout: 'rail' });
    expect(queue().textContent).toContain('Could not load all');
    const callsBeforeRetry = list.mock.calls.length;
    await click('Retry');
    expect(list.mock.calls.length).toBeGreaterThan(callsBeforeRetry);
  } finally {
    mocks.connection.capabilities = caps;
  }
});

it('keeps the collapsed hover switcher and action-queue dropdown open on pointermove outside (R1-1)', async () => {
  vi.useFakeTimers();
  try {
    await mount({ layout: 'classic', collapsed: true });
    const trigger = host.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-trigger]',
    )!;
    expect(trigger).not.toBeNull();
    act(() => {
      trigger.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
    });
    const switcher = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    )!;
    expect(switcher).not.toBeNull();
    const filterBtn = switcher.querySelector<HTMLElement>(
      'button[aria-label="Filter sessions"]',
    )!;
    expect(filterBtn).not.toBeNull();
    act(() => {
      filterBtn.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    const menu = document.querySelector<HTMLElement>(
      '[data-slot="dropdown-menu-content"]',
    )!;
    expect(menu).not.toBeNull();
    act(() => {
      menu.focus();
      document.dispatchEvent(
        new PointerEvent('pointermove', { bubbles: true }),
      );
      vi.advanceTimersByTime(300);
    });
    expect(
      document.querySelector('[data-web-shell-collapsed-session-switcher]'),
    ).not.toBeNull();
    expect(
      document.querySelector('[data-slot="dropdown-menu-content"]'),
    ).not.toBeNull();
    expect(document.activeElement).not.toBe(document.body);
  } finally {
    vi.useRealTimers();
  }
});
