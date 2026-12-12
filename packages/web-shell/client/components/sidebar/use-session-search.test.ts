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
const client = {
  listWorkspaceSessionsPage,
  workspaceByCwd: (cwd: string) => ({
    listWorkspaceSessionsPage: (
      options: Parameters<DaemonClient['listWorkspaceSessionsPage']>[1],
    ) => listWorkspaceSessionsPage(cwd, options),
  }),
  listStandaloneSessionsPage,
  searchWorkspaceSessions,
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
    );
    expect(listStandaloneSessionsPage).toHaveBeenCalledWith(
      expect.objectContaining({ sortBy: 'createdAt' }),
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

  it('drops settled content hits when catalog membership changes', async () => {
    searchWorkspaceSessions.mockImplementation(async (cwd) => ({
      results:
        cwd === '/a' ? [{ session: session('ghost'), snippet: 'needle' }] : [],
    }));
    await render({ query: 'needle', catalogKey: '0:ghost' });
    await advance();
    expect(result.entries.map((entry) => entry.session.sessionId)).toEqual([
      'ghost',
    ]);
    const callsBefore = searchWorkspaceSessions.mock.calls.length;
    searchWorkspaceSessions.mockImplementation(async (cwd) => ({
      results:
        cwd === '/a' ? [{ session: session('kept'), snippet: 'needle' }] : [],
    }));
    flushSync(() =>
      root.render(
        React.createElement(Host, {
          ...defaults,
          query: 'needle',
          catalogKey: '1:',
        }),
      ),
    );
    expect(result.entries).toEqual([]);
    await advance();
    // The catalog change must re-issue the content search, not merely blank
    // the list until the user retypes.
    expect(searchWorkspaceSessions.mock.calls).toHaveLength(callsBefore + 2);
    expect(result.entries.map((entry) => entry.session.sessionId)).toEqual([
      'kept',
    ]);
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
});
