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
let mockEntries: Array<{
  workspaceCwd?: string;
  session: Record<string, unknown>;
}> = [1, 2, 3, 4, 5].map((number) => ({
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
  useSessionActionCatalog: () => ({ entries: mockEntries }),
}));
vi.mock('./WorkspaceSection', () => ({ isAbsolutePath: () => true }));

function watch(
  pr: number,
  health: DaemonAutofixPrWatch['health'],
  needsHuman: DaemonAutofixPrWatch['needsHuman'] = [],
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
    needsHuman,
    worktreeExists: true,
    fix: null,
  };
}

it('excludes failed workspaces before selecting the watch for a shared PR and maps fixing reason (R1-40, R1-41)', () => {
  const lists = new Map([
    [
      '',
      {
        available: true,
        watches: [
          watch(1, 'needs_human'),
          watch(2, 'fixing'),
          watch(5, 'fixing'),
        ],
      },
    ],
    [
      'b',
      {
        available: true,
        watches: [
          watch(2, 'needs_human', [
            {
              id: 'nh-1',
              reason: 'manual',
              summary: 'blocked',
              sha: headSha,
              createdAt: '2026-12-24T01:00:00Z',
            } as unknown as DaemonAutofixPrWatch['needsHuman'][number],
          ]),
          watch(3, 'needs_human'),
        ],
      },
    ],
  ]);
  const client = {} as DaemonClient;
  let queue: ReturnType<typeof useSidebarActionQueue>;
  function Harness() {
    queue = useSidebarActionQueue({
      visible: true,
      attentionReady: true,
      liveStateCwds: ['/a', '/b'],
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
      { sessionId: '2', state: 'running', reasons: ['ci'] },
      { sessionId: '4', state: 'waiting', reasons: ['pendingCi'] },
      { sessionId: '5', state: 'running', reasons: ['fixing'] },
    ]);
  } finally {
    act(() => root.unmount());
  }
});

it('stays available for standalone-only daemons and keeps winning-state-only reasons and PRs (R1-42, R1-43)', () => {
  const saved = mockEntries;
  const lists = new Map([
    ['', { available: true, watches: [watch(2, 'fixing')] }],
  ]);
  const onStandaloneSessions = vi.fn();
  mockEntries = [
    {
      workspaceCwd: undefined,
      session: {
        sessionId: 'solo',
        sourceType: 'standalone',
        isWaitingForPermission: true,
      },
    },
    {
      workspaceCwd: '/a',
      session: {
        sessionId: '2',
        workspaceCwd: '/a',
        isWaitingForPermission: true,
        prs: [
          {
            number: 2,
            url: url(2),
            state: 'open',
            activity: {
              headSha,
              observedAt: '2026-12-24T01:00:00Z',
              checks: 'failing',
            },
          },
        ],
      },
    },
  ];
  const client = {} as DaemonClient;
  let standaloneQueue: ReturnType<typeof useSidebarActionQueue>;
  let mixedQueue: ReturnType<typeof useSidebarActionQueue>;
  function StandaloneOnly() {
    standaloneQueue = useSidebarActionQueue({
      visible: true,
      attentionReady: true,
      liveStateCwds: ['/a', '/b'],
      daemonScope: 'solo-only',
      includeStandalone: true,
      client,
      workspaces: [],
      currentIdentity: null,
      onSelect: vi.fn(),
      onStandaloneSessions,
      autofix: null,
    });
    return null;
  }
  function Mixed() {
    mixedQueue = useSidebarActionQueue({
      visible: true,
      attentionReady: true,
      liveStateCwds: ['/a', '/b'],
      daemonScope: 'mixed',
      includeStandalone: false,
      client,
      workspaces: [{ cwd: '/a', id: 'a', primary: true, trusted: true }],
      currentIdentity: null,
      onSelect: vi.fn(),
      autofix: {
        lists,
        watchIndex: indexAutofixPrWatches(lists, new Map([['', '/a']])),
        loaded: true,
        error: null,
        isWatchStateReady: () => true,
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
          <StandaloneOnly />
          <Mixed />
        </I18nProvider>,
      ),
    );
    expect(standaloneQueue).toBeDefined();
    act(() => {
      standaloneQueue!.view.setOpen(true);
      mixedQueue!.view.setOpen(true);
    });
    expect(
      standaloneQueue!.rows.find((r) => r.sessionId === 'solo'),
    ).toMatchObject({ state: 'todo', reasons: ['manual'], workspaceCwd: '' });
    expect(onStandaloneSessions).toHaveBeenCalledWith([
      expect.objectContaining({ sessionId: 'solo' }),
    ]);
    expect(mixedQueue!.rows.find((r) => r.sessionId === '2')).toMatchObject({
      state: 'todo',
      reasons: ['manual'],
      primaryPriority: 0,
      pullRequests: [],
    });
  } finally {
    mockEntries = saved;
    act(() => root.unmount());
  }
});

it('never reports complete coverage while attention data is withheld', () => {
  const client = {} as DaemonClient;
  let queue: ReturnType<typeof useSidebarActionQueue>;
  function Harness({ attentionReady }: { attentionReady: boolean }) {
    queue = useSidebarActionQueue({
      visible: true,
      attentionReady,
      liveStateCwds: ['/a'],
      daemonScope: 'coverage-readiness',
      includeStandalone: false,
      client,
      workspaces: [{ cwd: '/a', id: 'a', primary: true, trusted: true }],
      currentIdentity: null,
      onSelect: vi.fn(),
      autofix: null,
    });
    return null;
  }
  const root = createRoot(document.createElement('div'));
  try {
    act(() =>
      root.render(
        <I18nProvider language="en">
          <Harness attentionReady={false} />
        </I18nProvider>,
      ),
    );
    act(() => queue!.view.setOpen(true));
    expect(queue!.coverage).toBe('partial');
    act(() =>
      root.render(
        <I18nProvider language="en">
          <Harness attentionReady />
        </I18nProvider>,
      ),
    );
    expect(queue!.coverage).toBe('complete');
  } finally {
    act(() => root.unmount());
  }
});
