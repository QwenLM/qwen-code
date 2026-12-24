// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import type { DaemonAutofixPrWatch } from '../../daemon/workspace/types';
import { I18nProvider } from '../../i18n';
import { indexAutofixPrWatches } from '../../utils/autofixPrWatches';
import { useSidebarActionQueue } from './use-sidebar-action-queue';

const headSha = 'a'.repeat(40);
const url = (pr: number) => `https://github.com/Team/Repo/pull/${pr}`;
const entries = [1, 2, 3, 4].map((number) => ({
  workspaceCwd: '/a',
  session: {
    sessionId: String(number),
    workspaceCwd: '/a',
    prs: [
      {
        number,
        url: url(number),
        state: 'open',
        activity: {
          headSha,
          observedAt: '2026-12-24T01:00:00Z',
          checks:
            number === 2 ? 'failing' : number === 4 ? 'pending' : 'passing',
        },
      },
    ],
  },
}));
vi.mock('./use-session-action-catalog', () => ({
  useSessionActionCatalog: () => ({ entries }),
}));
vi.mock('./WorkspaceSection', () => ({ isAbsolutePath: () => true }));

function watch(
  pr: number,
  health: DaemonAutofixPrWatch['health'],
): DaemonAutofixPrWatch {
  return {
    pr,
    repo: 'Team/Repo',
    host: 'github.com',
    url: url(pr),
    session: String(pr),
    headSha,
    headRefName: 'topic',
    health,
    pushes: 0,
    maxPushes: 2,
    preparedAt: null,
    lastCheck: null,
    checkedRecently: true,
    lastRound: null,
    stopped: null,
    watch: null,
    ended: null,
    needsHuman: [],
    worktreeExists: true,
    fix: null,
  };
}

it('excludes failed workspaces before selecting the watch for a shared PR', () => {
  const lists = new Map([
    [
      '',
      {
        available: true,
        watches: [watch(1, 'needs_human'), watch(2, 'fixing')],
      },
    ],
    [
      'b',
      {
        available: true,
        watches: [watch(2, 'needs_human'), watch(3, 'needs_human')],
      },
    ],
  ]);
  const client = {} as DaemonClient;
  let queue: ReturnType<typeof useSidebarActionQueue>;
  function Harness() {
    queue = useSidebarActionQueue({
      visible: true,
      daemonScope: 'watch',
      includeStandalone: false,
      client,
      workspaces: [
        { cwd: '/a', id: 'a', primary: true, trusted: true },
        { cwd: '/b', id: 'b', primary: false, trusted: true },
      ],
      currentIdentity: null,
      onSelect: vi.fn(),
      autofix: {
        lists,
        watchIndex: indexAutofixPrWatches(
          lists,
          new Map([
            ['', '/a'],
            ['b', '/b'],
          ]),
        ),
        loaded: true,
        error: '503',
        isWatchStateReady: (cwd) => cwd === '/a',
        reload: vi.fn(),
        canStartInWorkspace: vi.fn(),
        startInNewSession: vi.fn(),
        startInSession: vi.fn(),
        openWatch: vi.fn(),
      },
    });
    return null;
  }
  const root = createRoot(document.createElement('div'));
  try {
    act(() =>
      root.render(
        <I18nProvider language="en">
          <Harness />
        </I18nProvider>,
      ),
    );
    act(() => queue!.view.setOpen(true));
    expect(queue!.rows).toMatchObject([
      { sessionId: '1', state: 'todo', reasons: ['manual'] },
      { sessionId: '2', state: 'running' },
      { sessionId: '4', state: 'waiting', reasons: ['pendingCi'] },
    ]);
  } finally {
    act(() => root.unmount());
  }
});
