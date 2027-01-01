// @vitest-environment jsdom

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonSessionListPage,
  DaemonSessionListPageOptions,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { getSessionCatalogStore } from '../../session-catalog/session-catalog-store';
import {
  useSessionActionCatalog,
  type SessionActionCatalogOptions,
} from './use-session-action-catalog';

vi.mock('../../daemon/availability.js', () => ({
  DaemonUnavailableError: class extends Error {},
  isDaemonUnavailableError: () => false,
}));

function row(sessionId: string, workspaceCwd = '/a'): DaemonSessionSummary {
  return { sessionId, workspaceCwd };
}

function standalone(sessionId: string) {
  return { ...row(sessionId, '/private'), sourceType: 'standalone' };
}

function fixture(...cwds: string[]) {
  const list = vi
    .fn<
      (
        cwd: string,
        options: DaemonSessionListPageOptions,
        request: { signal: AbortSignal },
      ) => Promise<DaemonSessionListPage>
    >()
    .mockResolvedValue({ sessions: [] });
  const independent = vi
    .fn<
      (
        options: DaemonSessionListPageOptions,
        request: { signal: AbortSignal },
      ) => Promise<DaemonSessionListPage>
    >()
    .mockResolvedValue({ sessions: [] });
  const options: SessionActionCatalogOptions = {
    client: {
      workspaceByCwd: (cwd: string) => ({
        listWorkspaceSessionsPage: list.bind(null, cwd),
      }),
      listStandaloneSessionsPage: independent,
    } as unknown as DaemonClient,
    enabled: true,
    scopeKey: 'daemon',
    workspaces: cwds.map((cwd) => ({ cwd, trusted: true })),
    includeStandalone: false,
  };
  return { options, list, independent };
}

let root: Root;
let result: ReturnType<typeof useSessionActionCatalog>;
function Probe(options: SessionActionCatalogOptions) {
  result = useSessionActionCatalog(options);
  return null;
}
async function render(options: SessionActionCatalogOptions) {
  await act(async () => {
    root.render(createElement(Probe, options));
  });
}

beforeEach(() => {
  root = createRoot(document.createElement('div'));
});
afterEach(() => {
  act(() => root.unmount());
});

describe('useSessionActionCatalog', () => {
  it('walks only the owner of a new live ID, not known rows or repeat heartbeats', async () => {
    const { options, list, independent } = fixture('/a', '/b');
    options.includeStandalone = true;
    list.mockImplementation(async (cwd) => ({ sessions: [row('known', cwd)] }));
    await render(options);
    const store = getSessionCatalogStore(options.client);
    const live = {
      sessionId: 'new',
      clientCount: 1,
      hasActivePrompt: true,
      isWaitingForPermission: true,
    };
    const original = result.entries;
    const tail = Promise.withResolvers<DaemonSessionListPage>();
    list
      .mockResolvedValueOnce({
        sessions: [row('known', '/b')],
        nextCursor: 'more',
      })
      .mockReturnValueOnce(tail.promise);
    for (const sessionId of ['known', 'new', 'new']) {
      await act(async () => {
        store.applyLiveState('/b', [{ ...live, sessionId }]);
      });
      expect(result.loading).toBe(sessionId === 'new');
      expect(result.entries).toEqual(original);
    }
    await act(async () => tail.resolve({ sessions: [row('new', '/b')] }));
    expect(result.loading).toBe(false);
    expect(result.entries.map(({ session }) => session.sessionId)).toEqual([
      'known',
      'known',
      'new',
    ]);
    expect(list.mock.calls.map(([cwd]) => cwd)).toEqual([
      '/a',
      '/b',
      '/b',
      '/b',
    ]);
    expect(independent).toHaveBeenCalledOnce();
  });

  function linked(
    checks: 'passing' | 'failing',
    workspaceCwd = '/a',
  ): DaemonSessionSummary {
    return {
      ...row('known', workspaceCwd),
      updatedAt: '2026-01-01',
      prs: [
        {
          number: 43,
          url: 'https://github.com/ex/am/pull/43',
          state: 'open',
          activity: {
            checks,
            observedAt: checks === 'failing' ? '2026-01-02' : '2026-01-03',
          },
        },
      ],
    };
  }

  it('consumes changed CI and a complete empty secondary head without a rescan', async () => {
    const { options, list } = fixture('/a', '/b');
    options.organizationEnabled = true;
    const initial = linked('passing', '/b');
    initial.prs![0].activity!.observedAt = '2026-01-01';
    list
      .mockResolvedValueOnce({ sessions: [row('keep')] })
      .mockResolvedValueOnce({ sessions: [initial] });
    await render(options);
    const store = getSessionCatalogStore(options.client);
    for (const checks of ['failing', 'passing', undefined] as const) {
      list.mockResolvedValueOnce({
        sessions: checks ? [linked(checks, '/b')] : [],
      });
      await act(async () => {
        await store.loadOnce(
          {
            workspaceCwd: '/b',
            routeKind: 'qualified',
            options: {
              pageSize: 1000,
              archiveState: 'active',
              view: 'organized',
              group: 'all',
            },
          },
          { fresh: true },
        );
      });
      expect(result.entries[1]?.session.prs?.[0].activity?.checks).toBe(checks);
    }
    expect(result.entries.map((e) => e.workspaceCwd)).toEqual(['/a']);
    expect(list).toHaveBeenCalledTimes(5);
  });

  it.each([{ groupByParent: true }, { sortBy: 'createdAt' as const }])(
    'rescans the workspace for a committed sidebar head %o the queue cannot reuse',
    async (mismatch) => {
      const { options, list } = fixture('/a', '/b');
      options.organizationEnabled = true;
      options.sortBy = 'recencyAt';
      const initial = linked('passing', '/b');
      initial.prs![0].activity!.observedAt = '2026-01-01';
      let changed = false;
      list.mockImplementation(async (cwd, page) => {
        if (cwd === '/a') return { sessions: [row('keep')] };
        if (page.pageSize === 1000)
          return { sessions: [linked('failing', '/b')] };
        return {
          sessions: [changed ? linked('failing', '/b') : initial],
        };
      });
      await render(options);
      expect(result.entries[1]?.session.prs?.[0].activity?.checks).toBe(
        'passing',
      );
      changed = true;
      list.mockClear();
      await act(async () => {
        await getSessionCatalogStore(options.client).loadOnce(
          {
            workspaceCwd: '/b',
            routeKind: 'qualified',
            options: {
              pageSize: 1000,
              archiveState: 'active',
              view: 'organized',
              group: 'all',
              sortBy: 'recencyAt',
              ...mismatch,
            },
          },
          { fresh: true },
        );
      });
      expect(
        list.mock.calls.some(
          ([cwd, page]) =>
            cwd === '/b' &&
            page.pageSize === 100 &&
            page.sortBy === 'recencyAt' &&
            page.groupByParent === undefined,
        ),
      ).toBe(true);
      expect(result.entries[1]?.session.prs?.[0].activity?.checks).toBe(
        'failing',
      );
    },
  );

  it('rescans only the filtered head owner, coalescing pending signals without losing channels', async () => {
    const { options, list } = fixture('/a', '/b');
    options.organizationEnabled = true;
    const channel = { ...row('channel', '/b'), sourceType: 'channel' };
    const initial = linked('passing', '/b');
    initial.prs![0].activity!.observedAt = '2026-01-01';
    const pending = Promise.withResolvers<DaemonSessionListPage>();
    options.sessions = [initial];
    const scans: string[] = [];
    list.mockImplementation(async (cwd, page) => {
      if (page.sourceType) return { sessions: [] };
      scans.push(cwd);
      if (cwd === '/a') return { sessions: [row('keep')] };
      if (scans.length === 5) return pending.promise;
      if (scans.length === 6) return { sessions: [channel] };
      const known =
        scans.length === 2
          ? initial
          : linked(scans.length === 3 ? 'failing' : 'passing', '/b');
      return { sessions: [known, channel] };
    });
    await render(options);
    const store = getSessionCatalogStore(options.client);
    async function notify() {
      await act(async () => {
        await store.loadOnce(
          {
            workspaceCwd: '/b',
            routeKind: 'qualified',
            options: {
              pageSize: 1000,
              view: 'organized',
              group: 'all',
              sourceType: 'default',
            },
          },
          { fresh: true },
        );
      });
    }
    await notify();
    expect(result.entries.map((e) => e.session)).toEqual([
      row('keep'),
      linked('failing', '/b'),
      channel,
    ]);
    await notify();
    expect(result.entries[1].session).toEqual(linked('passing', '/b'));
    await notify();
    await notify();
    await notify();
    expect(scans).toEqual(['/a', '/b', '/b', '/b', '/b']);
    await act(async () =>
      pending.resolve({ sessions: [linked('passing', '/b'), channel] }),
    );
    expect(scans).toEqual(['/a', '/b', '/b', '/b', '/b', '/b']);
    expect(result.entries.map((e) => e.session)).toEqual([
      row('keep'),
      channel,
    ]);
  });

  it('accepts a qualified reopen over a closed scan and its stale sidebar baseline', async () => {
    const { options, list } = fixture('/a');
    const closed = linked('failing');
    closed.prs![0].state = 'closed';
    options.sessions = [closed];
    list
      .mockResolvedValueOnce({ sessions: [closed] })
      .mockResolvedValueOnce({ sessions: [linked('failing')] });
    await render(options);
    expect(result.entries[0].session.prs?.[0].state).toBe('closed');
    await act(async () => {
      await getSessionCatalogStore(options.client).loadOnce({
        workspaceCwd: '/a',
        routeKind: 'qualified',
        options: { pageSize: 100 },
      });
    });
    expect(result.entries[0].session.prs?.[0].state).toBe('open');
  });

  it.each([{ nextCursor: 'more' }, { truncated: true }])(
    'keeps uncovered rows on a partial head %o',
    async (partial) => {
      const { options, list } = fixture('/a');
      list
        .mockResolvedValueOnce({ sessions: [row('known'), row('tail')] })
        .mockResolvedValueOnce({ sessions: [linked('failing')], ...partial });
      await render(options);
      await act(async () => {
        await getSessionCatalogStore(options.client).loadOnce({
          workspaceCwd: '/a',
          routeKind: 'qualified',
          options: { pageSize: 1000 },
        });
      });
      expect(result.entries.map((e) => e.session)).toEqual([
        linked('failing'),
        row('tail'),
      ]);
      expect(list).toHaveBeenCalledTimes(2);
    },
  );

  it.each([true, false])(
    'prefers newer explicit bindings (linked: %s), then accepts later sidebar changes',
    async (bound) => {
      const { options, list } = fixture('/a');
      const linkedRow = linked('failing');
      const unlinked = { ...linkedRow, prs: [] };
      const [sidebar, scan] = bound
        ? [unlinked, linkedRow]
        : [linkedRow, unlinked];
      options.sessions = [sidebar];
      list.mockResolvedValueOnce({ sessions: [scan] });
      await render(options);
      expect(result.entries[0].session.prs).toEqual(scan.prs);
      await render({
        ...options,
        sessions: [{ ...sidebar, isWaitingForPermission: true }],
      });
      expect(result.entries[0].session).toMatchObject({
        prs: scan.prs,
        isWaitingForPermission: true,
      });
      await render({
        ...options,
        sessions: [{ ...sidebar, prs: [...sidebar.prs!] }],
      });
      expect(result.entries[0].session.prs).toEqual(sidebar.prs);
    },
  );

  it('follows new qualified head members during a walk and keeps unrelated failures', async () => {
    const { options, list } = fixture('/a', '/b');
    const pending = Promise.withResolvers<DaemonSessionListPage>();
    list
      .mockRejectedValueOnce(new Error('offline'))
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue({ sessions: [row('new', '/b')] });
    await render(options);
    const store = getSessionCatalogStore(options.client);
    await act(async () => {
      await store.loadOnce({
        workspaceCwd: '/b',
        routeKind: 'qualified',
        options: { pageSize: 100 },
      });
      pending.resolve({ sessions: [] });
    });
    expect(result.entries.map(({ session }) => session.sessionId)).toEqual([
      'new',
    ]);
    expect(result.partial).toBe(true);
    expect(list.mock.calls.map(([cwd]) => cwd)).toEqual(['/a', '/b', '/b']);
  });

  it('does not replay older qualified reads after a retry or incidental metadata notification', async () => {
    const { options, list } = fixture('/a');
    const pending = Promise.withResolvers<DaemonSessionListPage>();
    list
      .mockResolvedValueOnce({ sessions: [row('known')] })
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ sessions: [linked('failing')] });
    await render(options);
    const store = getSessionCatalogStore(options.client);
    const loading = store.loadOnce({
      workspaceCwd: '/a',
      routeKind: 'qualified',
      options: { pageSize: 1000 },
    });
    await render({ ...options, refreshKey: 1 });
    await act(async () => {
      pending.resolve({ sessions: [row('old')] });
      await loading;
      store.patchSession('/a', 'old', { displayName: 'rename' });
    });
    expect(result.entries.map((e) => e.session)).toEqual([linked('failing')]);
    expect(list).toHaveBeenCalledTimes(3);
  });

  it('guards updated bindings while an old tail resolves and removes stale sidebar rows only on a complete head', async () => {
    const { options, list } = fixture('/a');
    const stale = linked('failing');
    options.sessions = [stale];
    const tail = Promise.withResolvers<DaemonSessionListPage>();
    list
      .mockResolvedValueOnce({ sessions: [stale], nextCursor: 'tail' })
      .mockReturnValueOnce(tail.promise)
      .mockResolvedValueOnce({
        sessions: [{ ...stale, prs: [] }],
        nextCursor: 'new-tail',
      })
      .mockResolvedValueOnce({ sessions: [] });
    await render(options);
    const store = getSessionCatalogStore(options.client);
    const query = {
      workspaceCwd: '/a',
      routeKind: 'qualified' as const,
      options: { pageSize: 1000 },
    };
    await act(async () => {
      await store.loadOnce(query);
    });
    expect(result.entries[0].session.prs).toEqual([]);
    await act(async () => tail.resolve({ sessions: [row('tail')] }));
    expect(result.entries.map((e) => e.session)).toEqual([
      { ...stale, prs: [] },
      row('tail'),
    ]);
    await act(async () => {
      await store.loadOnce(query, { fresh: true });
    });
    expect(result.entries).toEqual([]);
    await render({
      ...options,
      sessions: [{ ...stale, displayName: 'Renamed' }],
    });
    expect(result.entries).toEqual([]);
    expect(list).toHaveBeenCalledTimes(4);
    await render({ ...options, refreshKey: 1 });
    expect(result.entries).toEqual([]);
    expect(list).toHaveBeenCalledTimes(5);
  });

  it('keeps only uncovered cached rows for incomplete owners until a successful retry', async () => {
    const { options, list } = fixture('/a', '/b');
    const cached = { ...row('known', '/b'), needsContinuation: true };
    options.loaded = [
      { workspaceCwd: '/a', session: row('gone') },
      { workspaceCwd: '/b', session: cached },
      { workspaceCwd: '/b', session: row('covered', '/b') },
    ];
    const covered = { ...row('covered', '/b'), isWaitingForPermission: true };
    list.mockResolvedValueOnce({ sessions: [] }).mockResolvedValueOnce({
      sessions: [covered],
      truncated: true,
    });
    await render(options);
    expect(result.partial).toBe(true);
    expect(result.entries.map(({ session }) => session)).toEqual([
      covered,
      cached,
    ]);
    const store = getSessionCatalogStore(options.client);
    act(() => store.markSessionsArchived(['covered'], '/b'));
    expect(result.entries.map(({ session }) => session)).toEqual([cached]);
    act(() => store.markSessionsArchived(['known'], '/b'));
    expect(result.entries).toEqual([]);
    act(() => store.unmarkSessionsArchived(['known'], '/b'));
    expect(result.entries.map(({ session }) => session)).toEqual([cached]);
    await render({ ...options, refreshKey: 1 });
    expect(result.entries).toEqual([]);
    expect(result.partial).toBe(false);
  });

  it('includes newly cached actions when a later walk fails', async () => {
    const { options, list } = fixture('/a');
    const old = { workspaceCwd: '/a', session: row('old') };
    await render({ ...options, loaded: [old] });
    expect(result.partial).toBe(false);
    const fresh = { workspaceCwd: '/a', session: row('new') };
    const loaded = [old, fresh];
    list.mockRejectedValueOnce(new Error('offline'));
    await render({ ...options, loaded, refreshKey: 1 });
    expect(result.partial).toBe(true);
    expect(result.entries).toEqual([fresh]);
    await render({ ...options, loaded, refreshKey: 2 });
    expect(result.entries).toEqual([]);
  });

  it('recognizes an external restore on a later page but preserves concurrent archives', async () => {
    const { options, list } = fixture('/a');
    const store = getSessionCatalogStore(options.client);
    store.markSessionsArchived(['older', 'during'], '/a');
    store.markSessionsArchived(['older'], '/b');
    list
      .mockResolvedValueOnce({ sessions: [], nextCursor: 'next' })
      .mockImplementationOnce(async () => {
        store.markSessionsArchived(['during'], '/a');
        return { sessions: [row('older'), row('during')] };
      });
    await render(options);
    expect(result.entries.map(({ session }) => session.sessionId)).toEqual([
      'older',
    ]);
    expect(store.isSessionArchived('older', '/b')).toBe(true);
  });

  it('does not treat a cache addition during another workspace read as previously excluded', async () => {
    const { options, list } = fixture('/a', '/b');
    const slow = Promise.withResolvers<DaemonSessionListPage>();
    list
      .mockResolvedValueOnce({ sessions: [] })
      .mockReturnValueOnce(slow.promise);
    await render(options);
    const loaded = [{ workspaceCwd: '/a', session: row('new') }];
    await render({ ...options, loaded });
    await act(async () => slow.resolve({ sessions: [] }));
    list.mockRejectedValueOnce(new Error('offline'));
    await render({ ...options, loaded, refreshKey: 1 });
    expect(result.entries).toEqual(loaded);
  });

  it('drops confirmed deletions without rescanning or hiding other owners', async () => {
    const { options, list } = fixture('/a', '/b');
    list.mockImplementation(async (cwd) => ({ sessions: [row('same', cwd)] }));
    await render(options);
    expect(result.entries).toHaveLength(2);
    const store = getSessionCatalogStore(options.client);
    act(() => store.markSessionsDeleted(['same'], '/b'));
    expect(result.entries.map((entry) => entry.workspaceCwd)).toEqual(['/a']);
    act(() => store.markSessionsDeleted(['same']));
    expect(result.entries).toEqual([]);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('does no work while disabled and applies authorization to inputs and reads', async () => {
    const { options, list, independent } = fixture('/a', '/b', '/a');
    options.workspaces = [...options.workspaces, { cwd: '/c', trusted: false }];
    options.sessions = [row('a'), row('b', '/b'), row('c', '/c')];
    options.includeStandalone = true;
    options.standaloneSessions = [standalone('x')];
    list.mockImplementation(async (cwd) => ({
      sessions: cwd === '/a' ? [row('a')] : [row('b', '/b')],
    }));
    independent.mockResolvedValue({ sessions: [standalone('x')] });
    await render({ ...options, enabled: false });
    expect(result).toEqual({ entries: [], loading: false, partial: false });
    expect(list).not.toHaveBeenCalled();
    await render({ ...options, lockedWorkspaceCwd: '/unknown' });
    expect(result.entries).toEqual([]);
    await render({ ...options, lockedWorkspaceCwd: '/a' });
    expect(list.mock.calls.map(([cwd]) => cwd)).toEqual(['/a']);
    expect(independent).not.toHaveBeenCalled();
    expect(result.entries).toEqual([{ session: row('a'), workspaceCwd: '/a' }]);
    await render(options);
    expect(list.mock.calls.map(([cwd]) => cwd)).toEqual(['/a', '/a', '/b']);
    expect(independent).toHaveBeenCalledOnce();
    expect(result.entries).toHaveLength(3);
  });

  it('never inherits a legacy head or its cursor for a qualified scan', async () => {
    const { options, list } = fixture('/a');
    const legacy = vi.fn().mockResolvedValue({
      sessions: [row('legacy')],
      nextCursor: 'legacy-tail',
    });
    Object.assign(options.client, { listWorkspaceSessionsPage: legacy });
    await getSessionCatalogStore(options.client).loadOnce({
      routeKind: 'legacy',
      workspaceCwd: '/a',
      options: { pageSize: 100 },
    });
    list
      .mockResolvedValueOnce({ sessions: [row('head')], nextCursor: 'tail' })
      .mockResolvedValueOnce({ sessions: [row('child')] });
    await render(options);
    expect(legacy).toHaveBeenCalledOnce();
    expect(list.mock.calls.map(([, page]) => page.cursor)).toEqual([
      undefined,
      'tail',
    ]);
    expect(result.entries.map(({ session }) => session.sessionId)).toEqual([
      'head',
      'child',
    ]);
  });

  it('reuses the shared head but walks the unfiltered tail and standalone pages', async () => {
    const { options, list, independent } = fixture('/a', '/b');
    options.includeStandalone = true;
    list.mockResolvedValueOnce({ sessions: [row('same')], nextCursor: 'next' });
    await getSessionCatalogStore(options.client).loadOnce({
      routeKind: 'qualified',
      workspaceCwd: '/a',
      options: { archiveState: 'active', pageSize: 100 },
    });
    list.mockClear().mockImplementation(async (cwd) => ({
      sessions:
        cwd === '/b'
          ? [row('same', '/b')]
          : [
              {
                ...row('child'),
                parentSessionId: 'same',
                sourceType: 'channel',
              },
              { ...row('old'), isArchived: true },
              row('same'),
            ],
    }));
    independent
      .mockResolvedValueOnce({
        sessions: [standalone('same')],
        nextCursor: 'more',
      })
      .mockResolvedValueOnce({
        sessions: [
          standalone('tail'),
          { ...standalone('old'), isArchived: true },
        ],
      });
    await render(options);
    expect(list.mock.calls.map(([cwd, page]) => [cwd, page])).toEqual([
      ['/a', { archiveState: 'active', pageSize: 100, cursor: 'next' }],
      ['/b', { archiveState: 'active', pageSize: 100 }],
    ]);
    expect(independent.mock.calls.map(([page]) => page.cursor)).toEqual([
      undefined,
      'more',
    ]);
    expect(
      result.entries.map(({ session, workspaceCwd }) => [
        workspaceCwd,
        session.sessionId,
      ]),
    ).toEqual(
      expect.arrayContaining([
        ['/a', 'same'],
        ['/b', 'same'],
        ['/a', 'child'],
        [undefined, 'same'],
        [undefined, 'tail'],
      ]),
    );
    expect(result.entries).toHaveLength(5);
    expect(result.partial).toBe(false);
  });

  it('orders sources independently of worker completion and keeps pages together', async () => {
    const { options, list } = fixture('/b', '/a');
    const tail = Promise.withResolvers<DaemonSessionListPage>();
    list.mockImplementation(async (cwd, page) => {
      if (cwd === '/b') return { sessions: [row('b', cwd)] };
      if (page.cursor) return tail.promise;
      return { sessions: [row('a')], nextCursor: 'tail' };
    });
    await render(options);
    await act(async () => tail.resolve({ sessions: [row('child')] }));
    expect(result.entries.map(({ session }) => session.sessionId)).toEqual([
      'a',
      'child',
      'b',
    ]);
  });

  it('retains only incomplete sources on retry and replaces them on success', async () => {
    const { options, list, independent } = fixture('/a', '/b');
    options.includeStandalone = true;
    list.mockImplementation(async (cwd) => ({ sessions: [row('same', cwd)] }));
    independent.mockResolvedValueOnce({ sessions: [standalone('x')] });
    await render(options);
    const original = result.entries;
    const pending = Promise.withResolvers<DaemonSessionListPage>();
    list.mockImplementation(async (cwd) =>
      cwd === '/a' ? pending.promise : { sessions: [] },
    );
    independent.mockResolvedValueOnce({
      sessions: [standalone('y')],
      truncated: true,
    });
    await render({ ...options, refreshKey: 1 });
    expect(result.loading).toBe(true);
    expect(result.entries).toEqual(original);
    await act(async () => pending.reject(new Error('offline')));
    expect(result.partial).toBe(true);
    expect(result.entries).toEqual([
      original[0],
      original[2],
      { session: standalone('y'), workspaceCwd: undefined },
    ]);
    list.mockResolvedValue({ sessions: [] });
    await render({ ...options, refreshKey: 2 });
    expect(result).toEqual({ entries: [], loading: false, partial: false });
  });

  it('remembers an archive while the tail is pending, until newer activity or a scope change', async () => {
    const { options, list, independent } = fixture('/a');
    options.includeStandalone = true;
    const old = { ...row('same'), updatedAt: '2026-01-01' };
    const archived = { ...old, updatedAt: '2026-01-02', isArchived: true };
    const tail = Promise.withResolvers<DaemonSessionListPage>();
    list
      .mockResolvedValueOnce({ sessions: [old], nextCursor: 'tail' })
      .mockReturnValueOnce(tail.promise)
      .mockResolvedValue({ sessions: [old] });
    independent.mockResolvedValue({ sessions: [standalone('same')] });
    await render(options);
    expect(list.mock.calls[1]?.[1].cursor).toBe('tail');
    await render({ ...options, sessions: [archived] });
    await render(options);
    await act(async () => tail.resolve({ sessions: [] }));
    const other = { workspaceCwd: undefined, session: standalone('same') };
    expect(result.entries).toEqual([other]);
    await render({ ...options, refreshKey: 1 });
    expect(result.entries).toEqual([other]);
    const restored = { ...old, updatedAt: '2026-01-03' };
    await render({ ...options, refreshKey: 1, sessions: [restored] });
    expect(result.entries[0]?.session).toBe(restored);
    await render({ ...options, refreshKey: 1 });
    expect(result.entries).toHaveLength(2);
    await render({
      ...options,
      refreshKey: 1,
      sessions: [{ ...archived, updatedAt: '2026-01-04' }],
    });
    await render({ ...options, refreshKey: 1 });
    expect(result.entries).toEqual([other]);
    await render({ ...options, scopeKey: 'next' });
    expect(result.entries).toEqual([
      { workspaceCwd: '/a', session: old },
      other,
    ]);
  });

  it('excludes unchanged pre-open sidebar rows absent from a fresh complete scan', async () => {
    const { options, list } = fixture('/a');
    const gone = { ...linked('failing'), sessionId: 'gone' };
    options.sessions = [gone, row('current')];
    list
      .mockResolvedValueOnce({ sessions: [row('current')] })
      .mockResolvedValueOnce({ sessions: [row('current')] });
    await render(options);
    expect(result.entries.map(({ session }) => session.sessionId)).toEqual([
      'current',
    ]);
    await render({ ...options, enabled: false });
    await render(options);
    expect(result.entries.map(({ session }) => session.sessionId)).toEqual([
      'current',
    ]);
  });

  it('keeps sidebar rows added or updated while a fresh complete scan is in flight', async () => {
    const { options, list } = fixture('/a');
    const stale = { ...row('stale'), updatedAt: '2026-01-01' };
    const pending = Promise.withResolvers<DaemonSessionListPage>();
    options.sessions = [stale];
    list.mockReturnValueOnce(pending.promise);
    await render(options);
    const updated = { ...row('stale'), updatedAt: '2026-01-02' };
    const added = { ...row('added'), updatedAt: '2026-01-02' };
    await render({ ...options, sessions: [updated, added] });
    await act(async () => pending.resolve({ sessions: [row('keep')] }));
    expect(result.entries.map(({ session }) => session.sessionId)).toEqual([
      'keep',
      'stale',
      'added',
    ]);
  });

  it.each(['truncated', 'error'] as const)(
    'keeps uncovered sidebar rows on an incomplete %s scan',
    async (reason) => {
      const { options, list } = fixture('/a');
      const gone = { ...linked('failing'), sessionId: 'gone' };
      options.sessions = [gone];
      if (reason === 'truncated')
        list.mockResolvedValueOnce({ sessions: [], truncated: true });
      else list.mockRejectedValueOnce(new Error('offline'));
      await render(options);
      expect(result.entries.map(({ session }) => session.sessionId)).toEqual([
        'gone',
      ]);
    },
  );

  it('keeps uncovered sidebar rows when the head is reused from cache', async () => {
    const { options, list } = fixture('/a');
    const gone = { ...linked('failing'), sessionId: 'gone' };
    options.sessions = [gone];
    await getSessionCatalogStore(options.client).loadOnce({
      workspaceCwd: '/a',
      routeKind: 'qualified',
      options: { archiveState: 'active', pageSize: 100 },
    });
    list.mockClear();
    await render(options);
    expect(list).not.toHaveBeenCalled();
    expect(result.entries.map(({ session }) => session.sessionId)).toEqual([
      'gone',
    ]);
  });

  it('does not revive archived rows on later failed retries', async () => {
    const { options, list } = fixture('/a');
    list.mockResolvedValueOnce({ sessions: [row('archived'), row('keep')] });
    await render(options);
    list.mockRejectedValue(new Error('offline'));
    await render({
      ...options,
      refreshKey: 1,
      sessions: [{ ...row('archived'), isArchived: true }],
    });
    await render({ ...options, refreshKey: 2 });
    expect(result.entries).toEqual([
      { workspaceCwd: '/a', session: row('keep') },
    ]);
  });

  it.each([
    { scopeKey: 'other' },
    { sortBy: 'recencyAt' as const },
    { enabled: false },
    { lockedWorkspaceCwd: '/a' },
  ])('drops retry rows on scope change %o', async (change) => {
    const { options, list } = fixture('/a', '/b');
    list.mockResolvedValueOnce({ sessions: [row('old')] });
    await render(options);
    expect(result.entries).toHaveLength(1);
    list.mockRejectedValue(new Error('offline'));
    await render({ ...options, ...change, refreshKey: 1 });
    expect(result.entries).toEqual([]);
    await render({ ...options, refreshKey: 2 });
    expect(result.entries).toEqual([]);
  });

  it('shares an organized in-flight head but never carries it across authorization epochs', async () => {
    const { options, list } = fixture('/a');
    options.organizationEnabled = true;
    options.sortBy = 'recencyAt';
    const pending = Promise.withResolvers<DaemonSessionListPage>();
    list.mockReturnValueOnce(pending.promise);
    const loading = getSessionCatalogStore(options.client).loadOnce({
      routeKind: 'qualified',
      workspaceCwd: '/a',
      options: {
        archiveState: 'active',
        pageSize: 100,
        view: 'organized',
        group: 'all',
        sortBy: 'recencyAt',
      },
    });
    await render(options);
    expect(list).toHaveBeenCalledOnce();
    expect(result.loading).toBe(true);
    await act(async () => {
      pending.resolve({ sessions: [row('original')] });
      await loading;
    });
    expect(result.entries[0]?.session.sessionId).toBe('original');
    const next = Promise.withResolvers<DaemonSessionListPage>();
    list.mockReturnValueOnce(next.promise);
    await render({ ...options, scopeKey: 'new authorization' });
    expect(result.entries).toEqual([]);
    expect(list).toHaveBeenCalledTimes(2);
    await act(async () => next.resolve({ sessions: [row('new')] }));
    expect(result.entries[0]?.session.sessionId).toBe('new');
  });

  it.each([{ enabled: false }, { scopeKey: 'next' }])(
    'clears a pending targeted refresh on %o',
    async (change) => {
      const { options, independent } = fixture();
      options.includeStandalone = true;
      await render(options);
      const pending = Promise.withResolvers<DaemonSessionListPage>();
      independent.mockReturnValueOnce(pending.promise);
      await render({ ...options, standaloneRefreshKey: 1 });
      expect(result.loading).toBe(true);
      await render({ ...options, standaloneRefreshKey: 1, ...change });
      expect(result.loading).toBe(false);
      await act(async () =>
        pending.resolve({ sessions: [standalone('late')] }),
      );
      expect(result).toEqual({ entries: [], loading: false, partial: false });
    },
  );

  it('aborts standalone on disable and keeps a subsequent failure visible', async () => {
    const { options, independent } = fixture();
    options.includeStandalone = true;
    const pending = Promise.withResolvers<DaemonSessionListPage>();
    independent
      .mockReturnValueOnce(pending.promise)
      .mockRejectedValueOnce(new Error('offline'));
    await render(options);
    const signal = independent.mock.calls[0]![1].signal;
    expect(signal.aborted).toBe(false);
    await render({ ...options, enabled: false });
    expect(signal.aborted).toBe(true);
    await render(options);
    await act(async () =>
      pending.resolve({ sessions: [standalone('late')], nextCursor: 'more' }),
    );
    expect(independent).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ entries: [], loading: false, partial: true });
  });

  it.each(['truncated', 'liveMergeFailed', 'cycle', 'error', 'foreign'])(
    'keeps successful pages and reports %s',
    async (reason) => {
      const { options, list } = fixture('/a');
      list.mockResolvedValueOnce({ sessions: [row('ok')], nextCursor: 'x' });
      if (reason === 'error') list.mockRejectedValueOnce(new Error('offline'));
      else
        list.mockResolvedValueOnce({
          sessions: reason === 'foreign' ? [row('foreign', '/b')] : [],
          truncated: reason === 'truncated',
          liveMergeFailed: reason === 'liveMergeFailed',
          nextCursor: reason === 'cycle' ? 'x' : undefined,
        });
      await render(options);
      expect(list).toHaveBeenCalledTimes(2);
      expect(result).toEqual({
        entries: [{ workspaceCwd: '/a', session: row('ok') }],
        partial: true,
        loading: false,
      });
      await render({ ...options, refreshKey: 1 });
      expect(result).toEqual({ entries: [], partial: false, loading: false });
    },
  );

  it('bounds fan-out, aborts pending work and rejects late continuations after a scope change', async () => {
    const { options, list, independent } = fixture(
      '/a',
      '/b',
      '/c',
      '/d',
      '/e',
    );
    options.includeStandalone = true;
    const pending = Promise.withResolvers<DaemonSessionListPage>();
    list.mockReturnValue(pending.promise);
    await render(options);
    expect(result.loading).toBe(true);
    expect(list).toHaveBeenCalledTimes(4);
    const requests = list.mock.calls.map(([, , request]) => request.signal);
    expect(requests.every((signal) => !signal.aborted)).toBe(true);
    list.mockResolvedValue({ sessions: [row('new')] });
    await render({ ...options, scopeKey: 'next', lockedWorkspaceCwd: '/a' });
    expect(requests.every((signal) => signal.aborted)).toBe(true);
    await act(async () =>
      pending.resolve({ sessions: [row('old')], nextCursor: 'more' }),
    );
    expect(list).toHaveBeenCalledTimes(5);
    expect(independent).not.toHaveBeenCalled();
    expect(result.entries.map((e) => e.session.sessionId)).toEqual(['new']);
  });

  it('keeps current summaries across late pages and updates without restarting the walk', async () => {
    const { options, list, independent } = fixture('/a');
    options.includeStandalone = true;
    const pending = Promise.withResolvers<DaemonSessionListPage>();
    list.mockReturnValue(pending.promise);
    independent.mockResolvedValue({ sessions: [standalone('x')] });
    await render(options);
    const live = {
      ...row('live'),
      hasActivePrompt: true,
      updatedAt: '2026-01-01',
    };
    const updated = {
      ...options,
      workspaces: [...options.workspaces],
      sessions: [live, { ...row('gone'), isArchived: true }],
      standaloneSessions: [
        { ...standalone('x'), isWaitingForPermission: true },
      ],
    };
    await render(updated);
    expect(result.entries[0]?.session).toBe(live);
    await act(async () =>
      pending.resolve({
        sessions: [
          { ...row('live'), updatedAt: '2026-01-01' },
          row('gone'),
          row('tail'),
        ],
      }),
    );
    expect(result.entries).toHaveLength(3);
    expect(
      result.entries.find((e) => e.session.sessionId === 'live')?.session,
    ).toBe(live);
    expect(
      result.entries.find((e) => !e.workspaceCwd)?.session
        .isWaitingForPermission,
    ).toBe(true);
    await render({
      ...updated,
      sessions: [...updated.sessions, { ...row('tail'), isArchived: true }],
    });
    expect(result.entries).toHaveLength(2);
    expect(list).toHaveBeenCalledOnce();
    expect(independent).toHaveBeenCalledOnce();
  });
});
