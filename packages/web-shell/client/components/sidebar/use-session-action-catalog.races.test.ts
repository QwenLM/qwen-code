// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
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

const HEAD = 'a'.repeat(40);
let result: ReturnType<typeof useSessionActionCatalog>;
let root: Root;
let host: HTMLDivElement;

function Harness({ options }: { options: SessionActionCatalogOptions }) {
  result = useSessionActionCatalog(options);
  return null;
}

function row(
  id: string,
  cwd = '/a',
  updatedAt = '2026-01-01',
): DaemonSessionSummary {
  return {
    sessionId: id,
    workspaceCwd: cwd,
    createdAt: '2026-01-01',
    updatedAt,
  };
}

function withPr(
  id: string,
  state: 'open' | 'closed',
  cwd = '/a',
): DaemonSessionSummary {
  return {
    ...row(id, cwd),
    prs: [
      {
        number: 1,
        url: 'https://github.com/o/r/pull/1',
        state,
        activity: {
          headSha: HEAD,
          checks: 'failing',
          observedAt: '2026-01-02',
        },
      },
    ],
  };
}

function fixture(...cwds: string[]) {
  const list = vi
    .fn<
      (
        cwd: string,
        options: DaemonSessionListPageOptions,
      ) => Promise<DaemonSessionListPage>
    >()
    .mockResolvedValue({ sessions: [] });
  const independent = vi
    .fn<
      (options: DaemonSessionListPageOptions) => Promise<DaemonSessionListPage>
    >()
    .mockResolvedValue({ sessions: [] });
  const client = {
    listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions: [] }),
    listStandaloneSessionsPage: independent,
    workspaceByCwd: vi.fn((cwd: string) => ({
      listWorkspaceSessionsPage: list.bind(null, cwd),
    })),
  } as unknown as DaemonClient;
  const options: SessionActionCatalogOptions = {
    enabled: true,
    client,
    scopeKey: 'daemon-a',
    workspaces: cwds.map((cwd) => ({ cwd, trusted: true })),
    includeStandalone: false,
  };
  return { options, list, independent };
}

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

async function render(options: SessionActionCatalogOptions) {
  await act(async () => {
    root.render(createElement(Harness, { options }));
  });
}

it('does not let a reused cached open head block a newer sidebar closed PR state (R1-2)', async () => {
  const { options, list } = fixture('/a');
  list.mockResolvedValueOnce({ sessions: [withPr('s', 'open')] });
  await getSessionCatalogStore(options.client).loadOnce({
    workspaceCwd: '/a',
    routeKind: 'qualified',
    options: { archiveState: 'active', pageSize: 100 },
  });
  list.mockClear();
  options.sessions = [withPr('s', 'closed')];
  await render(options);
  expect(list).not.toHaveBeenCalled();
  expect(result.entries[0]?.session.prs?.[0].state).toBe('closed');
});

it('captures the walk-start sidebar baseline before workers queue so late sources keep mid-walk additions (R1-3)', async () => {
  const { options, list } = fixture('/a', '/b', '/c', '/d', '/e');
  const gates = new Map<
    string,
    ReturnType<typeof Promise.withResolvers<DaemonSessionListPage>>
  >();
  list.mockImplementation((cwd) => {
    if (cwd === '/e') return Promise.resolve({ sessions: [] });
    const d = Promise.withResolvers<DaemonSessionListPage>();
    gates.set(cwd, d);
    return d.promise;
  });
  await render(options);
  expect(gates.size).toBe(4);
  expect(list.mock.calls.some(([cwd]) => cwd === '/e')).toBe(false);

  // Mid-walk addition for the 5th workspace before its worker starts.
  await render({ ...options, sessions: [row('added', '/e')] });
  await act(async () => {
    for (const d of gates.values()) d.resolve({ sessions: [] });
  });
  expect(
    result.entries.map(({ workspaceCwd, session }) => [
      workspaceCwd,
      session.sessionId,
    ]),
  ).toEqual([['/e', 'added']]);
});

it('drops stale rows when a fresh walk finishes after a partial compatible head landed mid-walk (R1-4)', async () => {
  const { options, list } = fixture('/a');
  const walkPage = Promise.withResolvers<DaemonSessionListPage>();
  let calls = 0;
  list.mockImplementation((_cwd, opts) => {
    calls += 1;
    if (calls === 1)
      return Promise.resolve({ sessions: [row('kept'), row('gone')] });
    if (opts.pageSize === 1000) {
      return Promise.resolve({
        sessions: [row('kept'), row('new')],
        nextCursor: 'tail',
      });
    }
    return walkPage.promise;
  });

  await render(options);
  expect(result.entries.map(({ session }) => session.sessionId)).toEqual([
    'kept',
    'gone',
  ]);

  await render({ ...options, refreshKey: 1 });
  await act(async () => {
    await getSessionCatalogStore(options.client).loadOnce(
      {
        workspaceCwd: '/a',
        routeKind: 'qualified',
        options: { archiveState: 'active', pageSize: 1000 },
      },
      { fresh: true },
    );
  });
  await act(async () => {
    walkPage.resolve({ sessions: [row('kept')] });
  });
  expect(result.partial).toBe(false);
  expect(result.entries.map(({ session }) => session.sessionId).sort()).toEqual(
    ['kept', 'new'],
  );
});

it('uses the request-start sidebar baseline for subscription heads so rows added mid-read survive (R1-5)', async () => {
  const { options, list } = fixture('/a');
  const pendingHead = Promise.withResolvers<DaemonSessionListPage>();
  list.mockImplementation((_cwd, opts) => {
    if (opts.pageSize === 1000) return pendingHead.promise;
    return Promise.resolve({ sessions: [row('old')] });
  });
  options.sessions = [row('old')];
  await render(options);

  const load = getSessionCatalogStore(options.client).loadOnce(
    {
      workspaceCwd: '/a',
      routeKind: 'qualified',
      options: { archiveState: 'active', pageSize: 1000 },
    },
    { fresh: true },
  );
  await render({ ...options, sessions: [row('old'), row('S')] });
  await act(async () => {
    pendingHead.resolve({ sessions: [row('old')] });
    await load;
  });
  expect(result.entries.map(({ session }) => session.sessionId).sort()).toEqual(
    ['S', 'old'],
  );
});

it('keeps the exact read baseline across unrelated workspace churn', async () => {
  const { options, list } = fixture('/a');
  const head = Promise.withResolvers<DaemonSessionListPage>();
  const closed = withPr('pr', 'closed');
  options.sessions = [row('old'), closed];
  list.mockResolvedValueOnce({ sessions: [...options.sessions] });
  await render(options);
  list.mockReturnValueOnce(head.promise);
  const store = getSessionCatalogStore(options.client);
  const read = (workspaceCwd: string) =>
    store.loadOnce(
      {
        routeKind: 'qualified',
        workspaceCwd,
        options: { archiveState: 'active', pageSize: 1000 },
      },
      { fresh: true },
    );
  const pending = read('/a');
  for (let i = 0; i < 130; i++) {
    await read('/b');
    await render({ ...options, sessions: [row('old'), closed, row('new')] });
  }
  await act(async () => {
    head.resolve({ sessions: [withPr('pr', 'open')] });
    await pending;
  });
  const rows = result.entries.map(({ session }) => session);
  expect(rows.map((s) => s.sessionId).sort()).toEqual(['new', 'pr']);
  expect(rows.find((s) => s.sessionId === 'pr')?.prs?.[0].state).toBe('open');
});

it('re-enables head reuse on subsequent scope changes after an earlier refreshKey bump (R1-39)', async () => {
  const { options, list } = fixture('/a');
  list.mockResolvedValue({ sessions: [row('a')] });
  await getSessionCatalogStore(options.client).loadOnce({
    workspaceCwd: '/a',
    routeKind: 'qualified',
    options: { archiveState: 'active', pageSize: 100 },
  });
  list.mockClear();

  await render({ ...options, refreshKey: 1 });
  expect(list).toHaveBeenCalledTimes(1);
  list.mockClear();

  // Seed fresh head again, then change sortBy? Keep compatible scope change (includeStandalone).
  await getSessionCatalogStore(options.client).loadOnce(
    {
      workspaceCwd: '/a',
      routeKind: 'qualified',
      options: { archiveState: 'active', pageSize: 100 },
    },
    { fresh: true },
  );
  list.mockClear();
  await render({ ...options, refreshKey: 1, includeStandalone: true });
  expect(list).not.toHaveBeenCalled();
});

it('unions queued live refresh candidates so an earlier new id is not overwritten by a known id (R1-34)', async () => {
  const { options, list } = fixture('/a');
  const first = Promise.withResolvers<DaemonSessionListPage>();
  let calls = 0;
  list.mockImplementation(() => {
    calls += 1;
    if (calls === 1) return first.promise;
    return Promise.resolve({ sessions: [row('known'), row('brand-new')] });
  });
  const store = getSessionCatalogStore(options.client);
  await render(options);

  act(() => {
    store.applyLiveState('/a', [
      { sessionId: 'brand-new', clientCount: 1, hasActivePrompt: false },
    ]);
    store.applyLiveState('/a', [
      { sessionId: 'brand-new', clientCount: 1, hasActivePrompt: false },
      { sessionId: 'known', clientCount: 1, hasActivePrompt: false },
    ]);
  });

  await act(async () => {
    first.resolve({ sessions: [row('known')] });
  });
  expect(list).toHaveBeenCalledTimes(2);
  expect(result.entries.map(({ session }) => session.sessionId).sort()).toEqual(
    ['brand-new', 'known'],
  );
});

it('keeps partial coverage and degraded head rows when a degraded head lands mid-walk (R1-35, R1-38)', async () => {
  const { options, list } = fixture('/a');
  const walk = Promise.withResolvers<DaemonSessionListPage>();
  list.mockImplementation((_cwd, opts) =>
    opts.pageSize === 1000
      ? Promise.resolve({
          sessions: [row('head'), row('foreign', '/b')],
          liveMergeFailed: true,
        })
      : walk.promise,
  );
  await render(options);
  await act(async () => {
    await getSessionCatalogStore(options.client).loadOnce(
      {
        workspaceCwd: '/a',
        routeKind: 'qualified',
        options: { archiveState: 'active', pageSize: 1000 },
      },
      { fresh: true },
    );
  });
  await act(async () => {
    walk.resolve({ sessions: [row('walk')] });
  });
  expect(result.partial).toBe(true);
  expect(result.entries.map(({ session }) => session.sessionId).sort()).toEqual(
    ['head', 'walk'],
  );
});

it('ignores a compatible head enqueued before a queued worker starts (R1-36)', async () => {
  const { options, list } = fixture('/a', '/b', '/c', '/d', '/e');
  const gates = new Map<
    string,
    ReturnType<typeof Promise.withResolvers<DaemonSessionListPage>>
  >();
  const fifthHead = Promise.withResolvers<DaemonSessionListPage>();
  const fifthWalk = Promise.withResolvers<DaemonSessionListPage>();
  list.mockImplementation((cwd, opts) => {
    if (cwd === '/e') {
      return opts.pageSize === 1000 ? fifthHead.promise : fifthWalk.promise;
    }
    const d = Promise.withResolvers<DaemonSessionListPage>();
    gates.set(cwd, d);
    return d.promise;
  });
  // refreshKey=1 skips in-flight head reuse so /e issues its own fresh walk.
  await render({ ...options, refreshKey: 1 });

  // Enqueue a compatible head for /e after subscription, before /e's worker starts.
  const headLoad = getSessionCatalogStore(options.client).loadOnce(
    {
      workspaceCwd: '/e',
      routeKind: 'qualified',
      options: { archiveState: 'active', pageSize: 1000 },
    },
    { fresh: true },
  );
  await act(async () => {
    for (const d of gates.values()) d.resolve({ sessions: [] });
  });
  await act(async () => {
    fifthHead.resolve({ sessions: [row('old-head', '/e')] });
    await headLoad;
  });
  await act(async () => {
    fifthWalk.resolve({ sessions: [row('new-walk', '/e')] });
  });
  expect(result.entries.map(({ session }) => session.sessionId)).toEqual([
    'new-walk',
  ]);
});

it('excludes trusted workspaces with non-absolute paths (R1-37)', async () => {
  const { options, list } = fixture('/a');
  options.workspaces = [
    ...options.workspaces,
    { cwd: '.', trusted: true },
    { cwd: 'relative/dir', trusted: true },
  ];
  options.sessions = [row('rel', 'relative/dir'), row('dot', '.')];
  list.mockResolvedValue({ sessions: [row('ok', '/a')] });
  await render(options);
  expect(list.mock.calls.map(([cwd]) => cwd)).toEqual(['/a']);
  expect(result.entries.map(({ session }) => session.sessionId)).toEqual([
    'ok',
  ]);
});

it('preserves the partial head sidebar baseline when a complete walk finishes so earlier sidebar PR churn cannot overwrite fresher server bindings', async () => {
  const { options, list } = fixture('/a');
  const walkPage = Promise.withResolvers<DaemonSessionListPage>();
  const sPr1 = withPr('s', 'open');
  const sPr2: DaemonSessionSummary = {
    ...row('s'),
    prs: [
      {
        number: 2,
        url: 'https://github.com/o/r/pull/2',
        state: 'open',
        activity: {
          headSha: HEAD,
          checks: 'failing',
          observedAt: '2026-01-02',
        },
      },
    ],
  };
  const sUnbound: DaemonSessionSummary = { ...row('s'), prs: [] };

  list.mockImplementation((_cwd, opts) => {
    if (opts.pageSize === 1000) {
      return Promise.resolve({
        sessions: [sUnbound],
        nextCursor: 'tail',
      });
    }
    return walkPage.promise;
  });

  // t0: walk starts while sidebar holds PR #1.
  options.sessions = [sPr1];
  await render(options);

  // t1: while walk is still paging, sidebar updates to PR #2.
  await render({ ...options, sessions: [sPr2] });

  // t2: partial compatible head arrives after t1 with server state prs: [].
  await act(async () => {
    await getSessionCatalogStore(options.client).loadOnce(
      {
        workspaceCwd: '/a',
        routeKind: 'qualified',
        options: { archiveState: 'active', pageSize: 1000 },
      },
      { fresh: true },
    );
  });
  expect(result.entries[0]?.session.prs).toEqual([]);

  // t3: walk completes with stale t0 row; s must retain t2 server prs: [] and
  // not let t1's sPr2 overwrite it via a reverted t0 baseline.
  await act(async () => {
    walkPage.resolve({ sessions: [sPr1] });
  });
  expect(result.entries[0]?.session.prs).toEqual([]);
});
