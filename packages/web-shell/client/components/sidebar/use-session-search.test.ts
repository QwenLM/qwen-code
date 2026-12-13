/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import React, { act } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DaemonClient,
  DaemonHttpError,
  type DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  useSessionSearch,
  type SessionSearchOptions,
} from './use-session-search';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const listWorkspaceSessionsPage =
  vi.fn<DaemonClient['listWorkspaceSessionsPage']>();
const listStandaloneSessionsPage =
  vi.fn<DaemonClient['listStandaloneSessionsPage']>();
const searchWorkspaceSessions =
  vi.fn<DaemonClient['searchWorkspaceSessions']>();
const searchSessionsStream = vi.fn<DaemonClient['searchSessionsStream']>();
const client = {
  listWorkspaceSessionsPage,
  workspaceByCwd: (cwd: string) => ({
    listWorkspaceSessionsPage: (
      options: Parameters<DaemonClient['listWorkspaceSessionsPage']>[1],
      opts?: { signal?: AbortSignal },
    ) => listWorkspaceSessionsPage(cwd, options, opts),
  }),
  listStandaloneSessionsPage,
  searchWorkspaceSessions,
  searchSessionsStream,
} as unknown as DaemonClient;
let root: Root;
let container: HTMLDivElement;
let result: ReturnType<typeof useSessionSearch>;
const session = (
  sessionId: string,
  workspaceCwd = '/a',
): DaemonSessionSummary => ({
  sessionId,
  workspaceCwd,
  displayName: 'Needle session',
});
const defaults: SessionSearchOptions = {
  client,
  workspaces: [
    { cwd: '/a' },
    { cwd: '/b' },
    { cwd: '/untrusted', trusted: false },
  ],
  primaryWorkspaceCwd: '/a',
  initialSessions: [],
  includeStandalone: false,
  organizationEnabled: true,
  qualified: true,
  catalogKey: '',
  query: '',
};

function Host(props: SessionSearchOptions) {
  result = useSessionSearch(props);
  return null;
}
async function render(overrides: Partial<SessionSearchOptions> = {}) {
  await act(async () =>
    root.render(React.createElement(Host, { ...defaults, ...overrides })),
  );
}
async function advance(ms = 300) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}
beforeEach(() => {
  vi.useFakeTimers();
  listWorkspaceSessionsPage.mockReset().mockResolvedValue({ sessions: [] });
  listStandaloneSessionsPage.mockReset().mockResolvedValue({ sessions: [] });
  searchWorkspaceSessions.mockReset().mockResolvedValue({ results: [] });
  searchSessionsStream.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe('useSessionSearch', () => {
  it.each([true, false])(
    'uses the SDK route for qualified=%s',
    async (qualified) => {
      const requests: string[] = [];
      const actualClient = new DaemonClient({
        baseUrl: 'http://127.0.0.1:4170',
        fetch: async (input) => {
          requests.push(new URL(String(input)).pathname);
          return new Response(JSON.stringify({ sessions: [] }), {
            headers: { 'Content-Type': 'application/json' },
          });
        },
      });
      await render({ client: actualClient, qualified });
      await advance();
      expect(requests).toEqual(
        qualified
          ? ['/workspaces/%2Fa/sessions', '/workspaces/%2Fb/sessions']
          : ['/workspace/%2Fa/sessions'],
      );
      expect(result.failed).toBe(false);
    },
  );

  it('requests creation order for both workspace and standalone search pages', async () => {
    const createdAt = '2026-08-17';
    listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [
        { ...session('old'), createdAt: '2026-08-16', updatedAt: '2026-08-18' },
        { ...session('b'), createdAt },
        { ...session('a'), createdAt },
      ],
    });
    await render({
      workspaces: [{ cwd: '/a' }],
      sortBy: 'createdAt',
      includeStandalone: true,
    });
    await advance();
    expect(listWorkspaceSessionsPage).toHaveBeenCalledWith(
      '/a',
      expect.objectContaining({ sortBy: 'createdAt' }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(listStandaloneSessionsPage).toHaveBeenCalledWith(
      expect.objectContaining({ sortBy: 'createdAt' }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(result.entries.map((entry) => entry.session.sessionId)).toEqual([
      'a',
      'b',
      'old',
    ]);
  });

  it('requests recency ordering for capable servers and keeps late output below newer turns', async () => {
    const older = {
      ...session('older'),
      recencyAt: '2026-08-17T00:00:01Z',
      updatedAt: '2026-08-17T00:00:05Z',
    };
    const newer = {
      ...session('newer'),
      recencyAt: '2026-08-17T00:00:02Z',
      updatedAt: '2026-08-17T00:00:02Z',
    };
    listWorkspaceSessionsPage.mockResolvedValue({ sessions: [newer, older] });
    await render({ workspaces: [{ cwd: '/a' }], sortBy: 'recencyAt' });
    await advance();
    expect(listWorkspaceSessionsPage).toHaveBeenCalledWith(
      '/a',
      expect.objectContaining({ sortBy: 'recencyAt' }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(result.entries.map((entry) => entry.session.sessionId)).toEqual([
      'newer',
      'older',
    ]);
  });

  it('does not fall back to a legacy route when a qualified workspace fails', async () => {
    const requests: string[] = [];
    const actualClient = new DaemonClient({
      baseUrl: 'http://127.0.0.1:4170',
      fetch: async (input) => {
        requests.push(new URL(String(input)).pathname);
        return new Response(
          JSON.stringify({ error: 'Workspace unavailable' }),
          {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
          },
        );
      },
    });
    await render({ client: actualClient, workspaces: [{ cwd: '/a' }] });
    await advance();
    expect(requests).toEqual(['/workspaces/%2Fa/sessions']);
    expect(result.failed).toBe(true);
    expect(result.loading).toBe(false);
  });

  it('stops old workspace and standalone pagination when the query changes', async () => {
    let resolveWorkspace: (page: {
      sessions: [];
      nextCursor: string;
    }) => void = () => {};
    let resolveStandalone: (page: {
      sessions: [];
      nextCursor: string;
    }) => void = () => {};
    listWorkspaceSessionsPage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveWorkspace = resolve;
        }),
    );
    listStandaloneSessionsPage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStandalone = resolve;
        }),
    );
    const options = { workspaces: [{ cwd: '/a' }], includeStandalone: true };
    await render({ ...options, query: 'old' });
    await advance();
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(1);
    expect(listStandaloneSessionsPage).toHaveBeenCalledTimes(1);
    await render({ ...options, query: 'new' });
    await advance();
    await act(async () => {
      resolveWorkspace({ sessions: [], nextCursor: 'old-page-2' });
      resolveStandalone({ sessions: [], nextCursor: 'old-page-2' });
    });
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(2);
    expect(listStandaloneSessionsPage).toHaveBeenCalledTimes(2);
    expect(
      listWorkspaceSessionsPage.mock.calls.map(([, page]) => page?.cursor),
    ).toEqual([undefined, undefined]);
    expect(
      listStandaloneSessionsPage.mock.calls.map(([page]) => page?.cursor),
    ).toEqual([undefined, undefined]);
    expect(result.entries).toEqual([]);
    expect(result.loading).toBe(false);
  });

  it('keeps duplicate IDs qualified and never reads untrusted workspaces', async () => {
    listWorkspaceSessionsPage.mockImplementation(async (cwd) => ({
      sessions: [session('same', cwd)],
    }));
    await render();
    await advance();
    expect(result.entries.map((entry) => entry.workspaceCwd)).toEqual([
      '/a',
      '/b',
    ]);
    expect(listWorkspaceSessionsPage.mock.calls.map(([cwd]) => cwd)).toEqual([
      '/a',
      '/b',
    ]);
    expect(result.loading).toBe(false);
  });

  it('walks all pages for title queries, including pinned results', async () => {
    listWorkspaceSessionsPage.mockImplementation(async (cwd, options) => ({
      sessions:
        cwd === '/b'
          ? []
          : options?.cursor
            ? [{ ...session('older'), isPinned: true }]
            : [{ ...session('recent'), displayName: 'Other' }],
      ...(cwd === '/a' && !options?.cursor ? { nextCursor: 'next' } : {}),
    }));
    await render({ query: 'needle' });
    await advance(299);
    expect(listWorkspaceSessionsPage).not.toHaveBeenCalled();
    await advance(1);
    expect(result.entries.map((entry) => entry.session.sessionId)).toEqual([
      'older',
    ]);
    expect(listWorkspaceSessionsPage).toHaveBeenCalledWith(
      '/a',
      expect.objectContaining({
        cursor: 'next',
        view: 'organized',
        group: 'all',
        archiveState: 'active',
      }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it.each([404, 501])(
    'degrades an unsupported content-search route (%s) to local-only',
    async (status) => {
      searchWorkspaceSessions.mockRejectedValue(
        new DaemonHttpError(status, undefined, `${status} not found`),
      );
      await render({
        query: 'needle',
        initialSessions: [session('local')],
      });
      await advance();
      expect(result.failed).toBe(false);
      expect(result.entries.map((entry) => entry.session.sessionId)).toEqual([
        'local',
      ]);
    },
  );

  it('keeps real content-search failures as partial failures', async () => {
    searchWorkspaceSessions.mockRejectedValue(
      new DaemonHttpError(503, undefined, 'unavailable'),
    );
    await render({ query: 'needle' });
    await advance();
    expect(result.failed).toBe(true);
  });

  it('issues no daemon traffic without a client', async () => {
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on('unhandledRejection', onRejection);
    try {
      await render({ client: undefined, query: '' });
      await advance();
      expect(listWorkspaceSessionsPage).not.toHaveBeenCalled();
      expect(listStandaloneSessionsPage).not.toHaveBeenCalled();
      expect(searchWorkspaceSessions).not.toHaveBeenCalled();
      await render({ client: undefined, query: 'ab' });
      await advance();
      expect(listWorkspaceSessionsPage).not.toHaveBeenCalled();
      expect(listStandaloneSessionsPage).not.toHaveBeenCalled();
      expect(searchWorkspaceSessions).not.toHaveBeenCalled();
      expect(result.loading).toBe(false);
      await new Promise((resolve) => process.nextTick(resolve));
      expect(rejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onRejection);
    }
  });

  it('preserves successful and local results on partial failure and retries', async () => {
    listWorkspaceSessionsPage.mockImplementation(async (cwd) => {
      if (cwd === '/b') throw new Error('unavailable');
      return { sessions: [session('remote')] };
    });
    await render({ initialSessions: [session('fallback', '/b')] });
    await advance();
    expect(result.failed).toBe(true);
    expect(
      result.entries.map((entry) => entry.session.sessionId).sort(),
    ).toEqual(['fallback', 'remote']);
    listWorkspaceSessionsPage.mockResolvedValue({ sessions: [] });
    await act(async () => result.retry());
    await advance();
    expect(result.failed).toBe(false);
  });

  it('drops old query responses and aborts their content request', async () => {
    let resolveOld:
      | ((value: {
          results: { session: DaemonSessionSummary; snippet: string }[];
        }) => void)
      | undefined;
    searchWorkspaceSessions.mockImplementation((cwd, query) =>
      query === 'old' && cwd === '/a'
        ? new Promise((resolve) => {
            resolveOld = resolve;
          })
        : Promise.resolve({ results: [] }),
    );
    await render({ query: 'old' });
    await advance();
    const signal = searchWorkspaceSessions.mock.calls[0][2]?.signal;
    await render({ query: 'new' });
    expect(signal?.aborted).toBe(true);
    await advance();
    await act(async () =>
      resolveOld?.({
        results: [{ session: session('stale'), snippet: 'old' }],
      }),
    );
    expect(result.entries).toEqual([]);
    expect(result.loading).toBe(false);
  });

  it('merges a catalog poll in place without restarting an active search', async () => {
    searchWorkspaceSessions.mockImplementation(async (cwd) => ({
      results:
        cwd === '/a' ? [{ session: session('ghost'), snippet: 'needle' }] : [],
    }));
    await render({ query: 'needle', catalogKey: '0:ghost' });
    await advance();
    expect(result.entries.map((entry) => entry.session.sessionId)).toEqual([
      'ghost',
    ]);
    const searchCallsBefore = searchWorkspaceSessions.mock.calls.length;
    const pageCallsBefore = listWorkspaceSessionsPage.mock.calls.length;
    flushSync(() =>
      root.render(
        React.createElement(Host, {
          ...defaults,
          query: 'needle',
          catalogKey: '1:ghost|fresh',
          initialSessions: [
            { ...session('ghost'), displayName: 'Renamed' },
            session('fresh'),
          ],
        }),
      ),
    );
    // The sidebar polls the catalog continuously; a poll must not abort and
    // re-crawl every workspace while the user is still typing.
    expect(searchWorkspaceSessions.mock.calls).toHaveLength(searchCallsBefore);
    expect(listWorkspaceSessionsPage.mock.calls).toHaveLength(pageCallsBefore);
    expect(
      result.entries.map((entry) => entry.session.sessionId).sort(),
    ).toEqual(['fresh', 'ghost']);
    // The fresh catalog row wins in place, keeping the content snippet.
    const ghost = result.entries.find(
      (entry) => entry.session.sessionId === 'ghost',
    );
    expect(ghost?.session.displayName).toBe('Renamed');
    expect(ghost?.snippet).toBe('needle');
  });

  it('lets a fresh catalog snapshot win over a settled content hit', async () => {
    searchWorkspaceSessions.mockImplementation(async (cwd) => ({
      results:
        cwd === '/a' ? [{ session: session('ghost'), snippet: 'needle' }] : [],
    }));
    await render({
      query: 'needle',
      catalogKey: '0:ghost',
      // The catalog title does not match the query, so only the content hit
      // can surface this row.
      initialSessions: [{ ...session('ghost'), displayName: 'Elsewhere' }],
    });
    await advance();
    expect(result.entries.map((entry) => entry.session.sessionId)).toEqual([
      'ghost',
    ]);
    expect(result.entries[0].snippet).toBe('needle');
    await render({
      query: 'needle',
      catalogKey: '0:ghost',
      initialSessions: [
        {
          ...session('ghost'),
          displayName: 'Renamed and archived',
          isArchived: true,
        },
      ],
    });
    expect(result.entries).toEqual([]);
  });

  it('includes standalone results without a workspace route and respects source scope', async () => {
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: [
        {
          ...session('standalone'),
          sourceType: 'standalone',
          context: { kind: 'standalone' },
        },
      ],
    });
    listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [
        { ...session('channel'), sourceType: 'channel' },
        { ...session('live'), sourceType: 'qwen-live' },
      ],
    });
    await render({
      includeStandalone: true,
      source: 'default',
      query: 'needle',
    });
    await advance();
    expect(
      result.entries.some((entry) => entry.session.sessionId === 'channel'),
    ).toBe(false);
    const standalone = result.entries.find(
      (entry) => entry.session.sessionId === 'standalone',
    );
    expect(standalone).toBeDefined();
    expect(standalone?.workspaceCwd).toBeUndefined();
    expect(
      result.entries.some((entry) => entry.session.sessionId === 'live'),
    ).toBe(true);
  });

  it('limits legacy daemons to the primary workspace and uses local fallback', async () => {
    await render({
      client: {} as DaemonClient,
      qualified: false,
      initialSessions: [session('local'), session('secondary', '/b')],
    });
    await advance();
    expect(result.entries.map((entry) => entry.session.sessionId)).toEqual([
      'local',
    ]);
    expect(result.loading).toBe(false);
  });

  it('keeps content-only hits in their requested workspace and excludes archived hits', async () => {
    searchWorkspaceSessions.mockImplementation(async (cwd) => ({
      results: [
        {
          session: { ...session('content', cwd), displayName: 'Other title' },
          snippet: 'needle in history',
        },
        {
          session: { ...session('archived', cwd), isArchived: true },
          snippet: 'needle',
        },
      ],
    }));
    await render({ query: 'needle', source: 'default' });
    await advance();
    expect(
      result.entries.map((entry) => [
        entry.session.sessionId,
        entry.workspaceCwd,
      ]),
    ).toEqual([
      ['content', '/a'],
      ['content', '/b'],
    ]);
    await render({
      query: 'needle',
      workspaces: [{ cwd: '/a', trusted: false }, { cwd: '/b' }],
      source: 'default',
    });
    expect(result.entries).toEqual([]);
    await advance();
    expect(result.entries.map((entry) => entry.workspaceCwd)).toEqual(['/b']);
  });

  it('passes an abort signal to every legacy page fetch', async () => {
    await render({ query: 'needle' });
    await advance();
    expect(listWorkspaceSessionsPage.mock.calls.length).toBeGreaterThan(0);
    for (const call of listWorkspaceSessionsPage.mock.calls) {
      expect(call[2]?.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it('reuses cached metadata pages across keystrokes instead of re-crawling', async () => {
    listWorkspaceSessionsPage.mockImplementation(async (cwd: string) => ({
      sessions: [session(`${cwd}-row`)],
    }));
    await render({ query: 'ne' });
    await advance();
    const afterFirst = listWorkspaceSessionsPage.mock.calls.length;
    expect(afterFirst).toBe(2);
    await render({ query: 'nee' });
    await advance();
    expect(listWorkspaceSessionsPage.mock.calls).toHaveLength(afterFirst);
    expect(
      result.entries.map((entry) => entry.session.sessionId).sort(),
    ).toEqual(['/a-row', '/b-row']);
  });

  it('does not cache a completed crawl whose catalog generation changed mid-flight', async () => {
    const one = [{ cwd: '/a' }];
    const pending = new Map<string, () => void>();
    listWorkspaceSessionsPage.mockImplementation(async (cwd: string) => {
      const seen = listWorkspaceSessionsPage.mock.calls.filter(
        (call) => call[0] === cwd,
      ).length;
      if (seen === 1)
        return {
          sessions: [session(`${cwd}-recent`, cwd)],
          nextCursor: 'page-2',
        };
      return new Promise((resolve) => {
        pending.set(cwd, () =>
          resolve({ sessions: [session(`${cwd}-stale`, cwd)] }),
        );
      });
    });
    await render({ workspaces: one, primaryWorkspaceCwd: '/a', query: 'ne' });
    await advance();
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(2);

    // The background catalog poll replaces the poll generation while the last
    // page is in flight. It must not restart the crawl, only invalidate the
    // write of its pre-poll rows.
    await act(async () =>
      root.render(
        React.createElement(Host, {
          ...defaults,
          workspaces: one,
          primaryWorkspaceCwd: '/a',
          query: 'ne',
          catalogKey: 'poll-2',
        }),
      ),
    );
    for (const resolve of pending.values()) resolve();
    await advance();
    // A longer query now has to refetch instead of replaying a stale session
    // which the new catalog no longer serves: both pages again, not a replay.

    await act(async () =>
      root.render(
        React.createElement(Host, {
          ...defaults,
          workspaces: one,
          primaryWorkspaceCwd: '/a',
          query: 'nee',
          catalogKey: 'poll-2',
        }),
      ),
    );
    for (const resolve of pending.values()) resolve();
    await advance();
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(3);
    expect(
      result.entries.some((entry) => entry.session.sessionId.includes('stale')),
    ).toBe(false);
  });

  it('does not replay a completed crawl as the recent list on an empty query', async () => {
    listWorkspaceSessionsPage.mockImplementation(async (cwd: string) => ({
      sessions: [session(`${cwd}-first-page`, cwd)],
    }));
    await render({ query: 'ne' });
    await advance();
    const afterTyping = listWorkspaceSessionsPage.mock.calls.length;
    await act(async () =>
      root.render(React.createElement(Host, { ...defaults, query: '' })),
    );
    await advance();
    // Empty queries bypass the cache: one first page per workspace each time,
    // not all pages of the crawl returned as the latest result set.
    expect(listWorkspaceSessionsPage.mock.calls.length - afterTyping).toBe(2);
    expect(
      result.entries.map((entry) => entry.session.sessionId).sort(),
    ).toEqual(['/a-first-page', '/b-first-page']);
  });

  it('restricts the search to the primary workspace in current scope', async () => {
    await render({ query: 'needle', scope: 'current' });
    await advance();
    expect(listWorkspaceSessionsPage.mock.calls.map((call) => call[0])).toEqual(
      ['/a'],
    );
    expect(searchWorkspaceSessions.mock.calls.map((call) => call[0])).toEqual([
      '/a',
    ]);
  });

  describe('streaming', () => {
    function streamOf(events: unknown[]) {
      return (async function* () {
        for (const event of events) yield event;
      })();
    }

    it('consumes metadata and content hits with progress and never paginates', async () => {
      searchSessionsStream.mockImplementation(
        () =>
          streamOf([
            { type: 'start', v: 1, totalWorkspaces: 2, workspaces: [] },
            {
              type: 'metadata_hits',
              v: 1,
              workspaceCwd: '/a',
              session: session('title-hit'),
            },
            {
              type: 'progress',
              v: 1,
              stage: 'content',
              completedWorkspaces: 1,
              totalWorkspaces: 2,
              activeWorkspace: '/b',
              scannedFiles: 40,
              totalFiles: 200,
            },
            {
              type: 'content_hit',
              v: 1,
              workspaceCwd: '/b',
              session: session('content-hit', '/b'),
              snippet: 'needle excerpt',
            },
            {
              type: 'workspace_done',
              v: 1,
              workspaceCwd: '/b',
              timedOut: true,
              truncated: true,
            },
            { type: 'done', v: 1 },
          ]) as ReturnType<DaemonClient['searchSessionsStream']>,
      );
      await render({ query: 'needle', streamingSupported: true });
      await advance();
      expect(listWorkspaceSessionsPage).not.toHaveBeenCalled();
      expect(searchWorkspaceSessions).not.toHaveBeenCalled();
      expect(searchSessionsStream.mock.calls[0][0]).toEqual({
        q: 'needle',
        workspaces: ['/a', '/b'],
      });
      expect(
        result.entries.map((entry) => entry.session.sessionId).sort(),
      ).toEqual(['content-hit', 'title-hit']);
      expect(result.loading).toBe(false);
      expect(result.progress?.stage).toBe('content');
      expect(result.progress?.completedWorkspaces).toBe(1);
      expect(result.progress?.scannedFiles).toBe(40);
      expect(result.progress?.timedOutWorkspaces).toEqual(['/b']);
      expect(result.progress?.truncatedWorkspaces).toEqual(['/b']);
    });

    it.each(['a', '🌍'])(
      'bounds %s to one recent page per source',
      async (query) => {
        listWorkspaceSessionsPage.mockResolvedValue({
          sessions: [],
          nextCursor: 'more',
        });
        listStandaloneSessionsPage.mockResolvedValue({
          sessions: [],
          nextCursor: 'more',
        });
        await render({
          query,
          streamingSupported: true,
          includeStandalone: true,
        });
        await advance();
        expect(searchSessionsStream).not.toHaveBeenCalled();
        expect(searchWorkspaceSessions).not.toHaveBeenCalled();
        expect(
          listWorkspaceSessionsPage.mock.calls.map(([cwd]) => cwd),
        ).toEqual(['/a', '/b']);
        expect(listStandaloneSessionsPage).toHaveBeenCalledOnce();
        await render({ query: 'ab', streamingSupported: true });
        await advance();
        expect(searchSessionsStream).toHaveBeenCalledOnce();
      },
    );

    it('stop aborts the stream signal and keeps the hits already received', async () => {
      let captured: AbortSignal | undefined;
      searchSessionsStream.mockImplementation((_request, opts) => {
        captured = opts?.signal;
        return (async function* () {
          yield {
            type: 'content_hit',
            v: 1,
            workspaceCwd: '/a',
            session: session('early'),
            snippet: 'needle',
          };
          await new Promise<void>((resolve) => {
            opts?.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          });
        })() as ReturnType<DaemonClient['searchSessionsStream']>;
      });
      await render({ query: 'needle', streamingSupported: true });
      await advance();
      expect(result.entries.map((entry) => entry.session.sessionId)).toEqual([
        'early',
      ]);
      await act(async () => result.stop());
      expect(captured?.aborted).toBe(true);
      expect(result.stopped).toBe(true);
      expect(result.loading).toBe(false);
      expect(result.entries.map((entry) => entry.session.sessionId)).toEqual([
        'early',
      ]);
    });

    it('clears a stopped marker when the same key becomes active again', async () => {
      searchSessionsStream.mockImplementation(() => {
        return (async function* () {})() as ReturnType<
          DaemonClient['searchSessionsStream']
        >;
      });
      await render({ query: 'needle', streamingSupported: true });
      await advance();
      await act(async () => result.stop());
      expect(result.stopped).toBe(true);

      await act(async () =>
        root.render(
          React.createElement(Host, {
            ...defaults,
            query: 'another',
            streamingSupported: true,
          }),
        ),
      );
      await advance();
      await act(async () =>
        root.render(
          React.createElement(Host, {
            ...defaults,
            query: 'needle',
            streamingSupported: true,
          }),
        ),
      );
      await advance();
      expect(result.stopped).toBe(false);
    });

    it.each([404, 501])(
      'degrades to the legacy path when the streaming route is missing (%s)',
      async (status) => {
        searchSessionsStream.mockImplementation(() => {
          throw new DaemonHttpError(status, 'not found', 'route_not_found');
        });
        listWorkspaceSessionsPage.mockResolvedValue({
          sessions: [session('legacy-row')],
        });
        await render({ query: 'needle', streamingSupported: true });
        await advance();
        expect(listWorkspaceSessionsPage).toHaveBeenCalled();
        expect(result.entries.map((entry) => entry.session.sessionId)).toEqual([
          'legacy-row',
          'legacy-row',
        ]);
        expect(result.failed).toBe(false);
      },
    );

    it.each([404, 501])(
      'reports the 200-file cap per workspace from the legacy content-search fallback (%s)',
      async (status) => {
        searchSessionsStream.mockImplementation(() => {
          throw new DaemonHttpError(status, 'not found', 'route_not_found');
        });
        searchWorkspaceSessions.mockImplementation(async (cwd: string) => ({
          results: [{ session: session(`cap-${cwd}`, cwd), snippet: 'needle' }],
          ...(cwd === '/b' ? { truncated: true } : {}),
        }));
        await render({ query: 'needle', streamingSupported: true });
        await advance();
        expect(searchWorkspaceSessions).toHaveBeenCalled();
        expect(result.progress?.truncatedWorkspaces).toEqual(['/b']);
        expect(result.failed).toBe(false);
      },
    );

    it('degrades to the legacy path when the daemon refuses the workspace batch size with 400', async () => {
      const many = Array.from({ length: 65 }, (_, i) => ({ cwd: `/w/${i}` }));
      searchSessionsStream.mockImplementation(() => {
        throw new DaemonHttpError(
          400,
          { code: 'invalid_search_workspaces', error: 'too many workspaces' },
          'POST /sessions/search/stream failed (400)',
        );
      });
      listWorkspaceSessionsPage.mockResolvedValue({
        sessions: [session('fallback-hit')],
      });
      await render({
        query: 'needle',
        workspaces: many,
        primaryWorkspaceCwd: '/w/0',
        streamingSupported: true,
      });
      await advance();
      expect(searchSessionsStream).toHaveBeenCalledOnce();
      expect(listWorkspaceSessionsPage).toHaveBeenCalled();
      expect(result.failed).toBe(false);
    });

    it('does not call the streaming route on an empty query and does not cache an incomplete first page', async () => {
      let calls = 0;
      listWorkspaceSessionsPage.mockImplementation(
        async (_cwd: string, options?: { cursor?: string }) => {
          calls++;
          if (!options?.cursor) {
            return {
              sessions: [session('page1-recent')],
              nextCursor: 'p2',
            };
          }
          return {
            sessions: [
              { ...session('page2-match'), displayName: 'needle match' },
            ],
          };
        },
      );
      await render({ query: '', streamingSupported: true });
      await advance();
      expect(searchSessionsStream).not.toHaveBeenCalled();
      expect(result.failed).toBe(false);
      // Opening with an empty query only fetched page 1; when later falling
      // back to legacy with a typed query, page 2 must still be crawled.
      await render({ query: 'needle', streamingSupported: false });
      await advance();
      expect(calls).toBeGreaterThan(2);
      expect(
        result.entries.some(
          (entry) => entry.session.sessionId === 'page2-match',
        ),
      ).toBe(true);
    });

    it('never omits workspaces in current scope when primary is untrusted or unresolved', async () => {
      await render({
        query: 'needle',
        workspaces: [{ cwd: '/a', trusted: false }, { cwd: '/b' }],
        primaryWorkspaceCwd: '/a',
        scope: 'current',
        streamingSupported: true,
      });
      await advance();
      expect(searchSessionsStream).not.toHaveBeenCalled();
      expect(result.entries).toEqual([]);
      expect(result.failed).toBe(false);

      await render({
        query: 'needle',
        workspaces: [{ cwd: '/a' }, { cwd: '/b' }],
        primaryWorkspaceCwd: undefined,
        scope: 'current',
        streamingSupported: true,
      });
      await advance();
      expect(searchSessionsStream).not.toHaveBeenCalled();
      expect(result.entries).toEqual([]);
      expect(result.failed).toBe(false);
    });

    it('still searches standalone sessions in all scope when streaming is enabled', async () => {
      searchSessionsStream.mockImplementation(
        () =>
          streamOf([
            { type: 'start', v: 1, totalWorkspaces: 2, workspaces: [] },
            { type: 'done', v: 1 },
          ]) as ReturnType<DaemonClient['searchSessionsStream']>,
      );
      listStandaloneSessionsPage.mockResolvedValue({
        sessions: [
          {
            ...session('standalone-needle'),
            workspaceCwd: undefined,
            displayName: 'needle standalone',
          },
        ],
      });
      await render({
        query: 'needle',
        includeStandalone: true,
        streamingSupported: true,
      });
      await advance();
      expect(listStandaloneSessionsPage).toHaveBeenCalledOnce();
      expect(result.entries.map((entry) => entry.session.sessionId)).toEqual([
        'standalone-needle',
      ]);
    });

    it('preserves standalone liveMergeFailed when streaming degrades to legacy', async () => {
      searchSessionsStream.mockImplementation(() => {
        throw new DaemonHttpError(404, { code: 'route_not_found' }, '404');
      });
      listStandaloneSessionsPage.mockResolvedValue({
        sessions: [],
        liveMergeFailed: true,
      });
      listWorkspaceSessionsPage.mockResolvedValue({
        sessions: [session('ws-hit')],
      });
      await render({
        query: 'needle',
        includeStandalone: true,
        streamingSupported: true,
      });
      await advance();
      expect(listStandaloneSessionsPage).toHaveBeenCalledOnce();
      expect(result.failed).toBe(true);
    });
  });
});
