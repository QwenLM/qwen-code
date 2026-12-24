// @vitest-environment jsdom
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { DaemonSessionPrInfo } from '@qwen-code/sdk/daemon';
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
  useStreamingState: () => 'idle',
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
const {
  listWorkspaceSessionsPage: list,
  listStandaloneSessionsPage: standalone,
} = mocks.workspace.client;
const workspaces = [
  { cwd: '/tmp/project', id: 'a', primary: true, trusted: true },
  { cwd: '/b', id: 'b', primary: false, trusted: true },
  { cwd: '/denied', id: 'c', primary: false, trusted: false },
];
let root: Root;
let host: HTMLDivElement;
async function mount(
  overrides: Partial<ComponentProps<typeof WebShellSidebar>> = {},
) {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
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
async function click(label: string) {
  const target = [...host.querySelectorAll('button')].find(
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
  expect(queue().querySelectorAll('li')).toHaveLength(1);
  expect(queue().textContent).toContain('Human input needed · CI failed');
  offline = false;
  await click('Retry');
  expect(queue().textContent).not.toContain('Only loaded');
  await act(async () =>
    queue().querySelector<HTMLButtonElement>('li button')!.click(),
  );
  expect(mocks.loadSession).toHaveBeenCalledWith('child', '/b');
  await click('All');
  expect(queue()).toBeNull();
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
