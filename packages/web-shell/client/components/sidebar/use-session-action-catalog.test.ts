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
      listWorkspaceSessionsPage: list,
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
  it('does no work while disabled and applies authorization to inputs and reads', async () => {
    const { options, list, independent } = fixture('/a', '/b', '/a');
    options.workspaces = [...options.workspaces, { cwd: '/c', trusted: false }];
    options.sessions = [row('a'), row('b', '/b'), row('c', '/c')];
    options.includeStandalone = true;
    options.standaloneSessions = [standalone('x')];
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

  it('reuses the shared head but walks the unfiltered tail and standalone pages', async () => {
    const { options, list, independent } = fixture('/a', '/b');
    options.includeStandalone = true;
    list.mockResolvedValueOnce({ sessions: [row('same')], nextCursor: 'next' });
    await getSessionCatalogStore(options.client).loadOnce({
      routeKind: 'legacy',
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

  it('shares an organized in-flight head but never carries it across authorization epochs', async () => {
    const { options, list } = fixture('/a');
    options.organizationEnabled = true;
    options.sortBy = 'recencyAt';
    const pending = Promise.withResolvers<DaemonSessionListPage>();
    list.mockReturnValueOnce(pending.promise);
    const loading = getSessionCatalogStore(options.client).loadOnce({
      routeKind: 'legacy',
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
