// @vitest-environment jsdom
import { expect, it } from 'vitest';
import type { DaemonClient, DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { sessionSortStamp } from './SessionSortMenu';
import { orderSessionFamilies } from './session-family-time';
import { sortRecentSessions } from './RecentSessions';
import {
  getSessionCatalogQueryKey,
  SessionCatalogStore,
} from '../../session-catalog/session-catalog-store';

const old = '2026-01-01T00:00:00.000Z';
const middle = '2026-01-02T00:00:00.000Z';
const fresh = '2026-01-03T00:00:00.000Z';
function row(
  sessionId: string,
  patch: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId,
    workspaceCwd: '/a',
    createdAt: old,
    updatedAt: old,
    recencyAt: old,
    lastUserPromptAt: old,
    ...patch,
  };
}

it.each(['recencyAt', 'updatedAt', 'lastUserPromptAt'] as const)(
  'propagates only %s through a loaded chain without mutating it',
  (sortBy) => {
    const parent = row('parent');
    const child = row('child', { parentSessionId: 'parent' });
    const peer = row('peer', { [sortBy]: middle });
    const grandchild = row('grandchild', {
      parentSessionId: 'child',
      [sortBy]: fresh,
    });
    const page = [
      row('pin', { isPinned: true }),
      peer,
      parent,
      child,
      grandchild,
    ];
    const ordered = orderSessionFamilies(page, sortBy);
    expect(ordered.map((s) => s.sessionId)).toEqual([
      'pin',
      'parent',
      'child',
      'grandchild',
      'peer',
    ]);
    expect(ordered.slice(1, 4).map((s) => sessionSortStamp(s, sortBy))).toEqual(
      [fresh, fresh, fresh],
    );
    expect(parent).toEqual(row('parent'));
    expect(child.groupSortAt).toBeUndefined();
    expect(orderSessionFamilies(page, 'createdAt')).toBe(page);
  },
);

it('uses off-page family time unless filtered, and lets newer live updates win', () => {
  const peer = row('peer', { updatedAt: middle });
  const parent = row('parent', { groupSortAt: fresh });
  expect(orderSessionFamilies([peer, parent])[0]!.sessionId).toBe('parent');
  expect(orderSessionFamilies([peer, parent], 'updatedAt', true)[0]).toBe(peer);
  const live = row('live', { updatedAt: fresh, groupSortAt: middle });
  expect(sessionSortStamp(orderSessionFamilies([live])[0]!)).toBe(fresh);
  expect(sessionSortStamp(parent, 'createdAt')).toBe(old);
  expect(sessionSortStamp({ ...parent, isArchived: true })).toBe(old);
});

it('ignores archived, missing and foreign links and terminates on cycles', () => {
  const parent = row('parent');
  const rows = orderSessionFamilies([
    parent,
    row('archived', {
      isArchived: true,
      updatedAt: fresh,
      parentSessionId: 'parent',
    }),
    row('foreign', {
      workspaceCwd: '/b',
      updatedAt: fresh,
      parentSessionId: 'parent',
    }),
    row('standalone', {
      sourceType: 'standalone',
      updatedAt: fresh,
      parentSessionId: 'parent',
    }),
    row('orphan', { updatedAt: fresh, parentSessionId: 'missing' }),
    row('a', { parentSessionId: 'b' }),
    row('b', { parentSessionId: 'a', updatedAt: middle }),
  ]);
  expect(sessionSortStamp(rows.find((s) => s.sessionId === 'parent')!)).toBe(
    old,
  );
  expect(rows.find((s) => s.sessionId === 'a')!.groupSortAt).toBeUndefined();
  expect(rows.find((s) => s.sessionId === 'b')!.groupSortAt).toBeUndefined();
});

it('keeps an equal-time parent ahead of a peer with a smaller session id', () => {
  const entries = [
    { workspaceCwd: '/a', session: row('a-peer', { updatedAt: fresh }) },
    { workspaceCwd: '/a', session: row('z-parent') },
    {
      workspaceCwd: '/a',
      session: row('b-child', {
        updatedAt: fresh,
        parentSessionId: 'z-parent',
      }),
    },
  ];
  expect(
    sortRecentSessions(entries).map((entry) => entry.session.sessionId),
  ).toEqual(['z-parent', 'a-peer']);
  expect(
    orderSessionFamilies(
      entries.map((entry) => entry.session),
      'updatedAt',
    ).map((session) => session.sessionId),
  ).toEqual(['z-parent', 'a-peer', 'b-child']);
});

it('breaks equal time and height ties by session id regardless of arrival order', () => {
  const ordered = orderSessionFamilies(
    [
      row('z-last', { updatedAt: fresh }),
      row('m-parent'),
      row('a-first', { updatedAt: fresh }),
      row('z-child', {
        updatedAt: fresh,
        parentSessionId: 'm-parent',
      }),
    ],
    'updatedAt',
  );
  expect(ordered.map((session) => session.sessionId)).toEqual([
    'm-parent',
    'a-first',
    'z-child',
    'z-last',
  ]);
});

it('breaks recent cross-workspace equal-time ties by session id', () => {
  const sorted = sortRecentSessions(
    [
      { workspaceCwd: '/z', session: row('a', { updatedAt: fresh }) },
      { workspaceCwd: '/a', session: row('z', { updatedAt: fresh }) },
    ],
    'updatedAt',
  );
  expect(sorted.map((entry) => entry.session.sessionId)).toEqual(['a', 'z']);
});

it('breaks live equal time and height ties by session id', async () => {
  const sessions = [
    row('zz-peer', { updatedAt: fresh }),
    row('parent'),
    row('child', { parentSessionId: 'parent' }),
  ];
  const store = new SessionCatalogStore({
    listWorkspaceSessionsPage: async () => ({ sessions }),
  } as unknown as DaemonClient);
  const target = {
    routeKind: 'legacy' as const,
    workspaceCwd: '/a',
    options: {
      view: 'organized' as const,
      sortBy: 'updatedAt' as const,
      groupByParent: true,
    },
  };
  try {
    await store.loadOnce(target, { fresh: true });
    store.applyLiveState('/a', [
      {
        sessionId: 'child',
        clientCount: 1,
        hasActivePrompt: false,
        isWaitingForPermission: false,
        isWaitingForUserQuestion: false,
        updatedAt: fresh,
      },
    ]);
    expect(
      store
        .getSnapshot(target)
        .page!.sessions.map((session) => session.sessionId),
    ).toEqual(['parent', 'child', 'zz-peer']);
  } finally {
    store.dispose();
  }
});

it('does not let a pinned child promote its parent', () => {
  const parent = row('parent');
  const ordered = orderSessionFamilies(
    [
      parent,
      row('pinned-child', {
        isPinned: true,
        updatedAt: fresh,
        parentSessionId: 'parent',
      }),
      row('peer', { updatedAt: middle }),
    ],
    'updatedAt',
  );
  expect(sessionSortStamp(parent)).toBe(old);
  expect(ordered.find((s) => s.sessionId === 'parent')!.groupSortAt).toBe(
    undefined,
  );
});

it('merges recent families before hiding children and keeps workspace scopes distinct', () => {
  const entries = sortRecentSessions([
    { workspaceCwd: '/a', session: row('parent') },
    { workspaceCwd: '/b', session: row('parent') },
    { workspaceCwd: '/a', session: row('peer', { updatedAt: middle }) },
    {
      workspaceCwd: '/b',
      session: row('child', { updatedAt: fresh, parentSessionId: 'parent' }),
    },
  ]);
  expect(entries.map((e) => [e.workspaceCwd, e.session.sessionId])).toEqual([
    ['/b', 'parent'],
    ['/a', 'peer'],
    ['/a', 'parent'],
  ]);
  expect(sessionSortStamp(entries[0]!.session)).toBe(fresh);
});

it.each(['updatedAt', 'recencyAt'] as const)(
  'isolates grouped cache hits and rolls live %s up without overwriting parent activity',
  async (sortBy) => {
    const sessions = [
      row('pin', { isPinned: true }),
      row('peer', { [sortBy]: middle }),
      row('parent'),
      row('child', { parentSessionId: 'parent' }),
    ];
    const store = new SessionCatalogStore({
      listWorkspaceSessionsPage: async () => ({ sessions }),
    } as unknown as DaemonClient);
    const target = {
      routeKind: 'legacy' as const,
      workspaceCwd: '/a',
      options: { view: 'organized' as const, sortBy, groupByParent: true },
    };
    try {
      await store.loadOnce(target, { fresh: true });
      expect(
        store.getFreshWorkspacePage('/a', target.options, 10000),
      ).toBeDefined();
      expect(
        store.getFreshWorkspacePage('/a', { view: 'organized', sortBy }, 10000),
      ).toBeUndefined();
      store.applyLiveState('/a', [
        {
          sessionId: 'child',
          clientCount: 1,
          hasActivePrompt: false,
          isWaitingForPermission: false,
          isWaitingForUserQuestion: false,
          [sortBy]: fresh,
        },
      ]);
      const updated = store.getSnapshot(target).page!.sessions;
      expect(updated.map((s) => s.sessionId)).toEqual([
        'pin',
        'parent',
        'child',
        'peer',
      ]);
      expect(updated[1]).toMatchObject({ groupSortAt: fresh, [sortBy]: old });
      expect(sessions[2]!.groupSortAt).toBeUndefined();
    } finally {
      store.dispose();
    }
  },
);

it('isolates grouped and ungrouped catalog pages', () => {
  const query = {
    routeKind: 'qualified' as const,
    workspaceCwd: '/a',
    options: {},
  };
  expect(getSessionCatalogQueryKey(query)).not.toBe(
    getSessionCatalogQueryKey({ ...query, options: { groupByParent: true } }),
  );
});
