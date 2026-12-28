// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import {
  ManagedArchivedSessions,
  type ManagedArchivedSessionsStatus,
} from './ManagedArchivedSessions';
import { ManagedStandaloneSearchResults } from './ManagedStandaloneSearchResults';
import * as ManagedSearchHighlightModule from './ManagedSearchHighlight';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';
import {
  fetchManagedSessionCatalogOrSearch,
  filterManagedArchivedSessions,
  foldManagedSearchCase,
  matchesManagedSearchQuery,
  toManagedWorkspaceFilterValue,
} from './managed-sidebar-bridge';

function makeSession(
  sessionId: string,
  title: string,
  workspaceId: string,
): ManagedAgentSessionSummary {
  return {
    sessionId,
    title,
    phase: 'idle',
    lifecycleStatus: 'archived',
    updatedAt: 1_000,
    workspace: { workspaceId },
    capabilities: { canSend: true, canCancel: false, canRename: true },
  };
}

describe('managed search simple case folding', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await act(async () => root.unmount());
    container.remove();
  });

  it('folds Greek final sigma and long s like the server simple case fold', () => {
    expect(
      matchesManagedSearchQuery({ sessionId: 'x', title: 'οδός rollout' }, 'Σ'),
    ).toBe(true);
    expect(
      matchesManagedSearchQuery({ sessionId: 'x', title: 'ΣΟΦΙΑ' }, 'ς'),
    ).toBe(true);
    expect(
      matchesManagedSearchQuery(
        { sessionId: 'x', title: 'ſecret rollout' },
        'S',
      ),
    ).toBe(true);
    expect(
      matchesManagedSearchQuery({ sessionId: 'x', title: 'SECRET' }, 'ſ'),
    ).toBe(true);
    expect(
      matchesManagedSearchQuery(
        { sessionId: 'x', title: 'plan', snippet: 'ıstanbul rollout' },
        'i',
      ),
    ).toBe(true);
    expect(
      matchesManagedSearchQuery({ sessionId: 'x', title: 'μ rollout' }, 'µ'),
    ).toBe(true);
    expect(
      matchesManagedSearchQuery({ sessionId: 'x', title: 'θ rollout' }, 'ϑ'),
    ).toBe(true);

    expect(
      matchesManagedSearchQuery(
        {
          sessionId: 'x',
          title: 'Recent Archive',
          snippet: 'οδός rollout note',
        },
        'Σ',
      ),
    ).toBe(true);
    expect(
      matchesManagedSearchQuery(
        {
          sessionId: 'x',
          title: 'Recent Archive',
          snippet: 'ſecret rollout note',
        },
        'S',
      ),
    ).toBe(true);

    const sigma = makeSession('arch-greek', 'οδός rollout', 'mt-alpha');
    const longS = makeSession('arch-long', 'ſecret rollout', 'mt-alpha');
    expect(
      filterManagedArchivedSessions([sigma, longS], {
        searchQuery: 'Σ',
        workspaceFilter: 'all',
      }).map((s) => s.sessionId),
    ).toEqual(['arch-greek']);
    expect(
      filterManagedArchivedSessions([sigma, longS], {
        searchQuery: 'S',
        workspaceFilter: 'all',
      }).map((s) => s.sessionId),
    ).toEqual(['arch-long']);
  });

  it('folds astral case pairs (Deseret 𐐀 U+10400 <-> 𐐨 U+10428) across matching, archived filtering, and offsetless highlights', async () => {
    vi.useFakeTimers();
    expect(
      matchesManagedSearchQuery({ sessionId: 'x', title: '𐐀 rollout' }, '𐐨'),
    ).toBe(true);
    expect(
      matchesManagedSearchQuery({ sessionId: 'x', title: '𐐨 rollout' }, '𐐀'),
    ).toBe(true);
    expect(
      matchesManagedSearchQuery(
        { sessionId: 'x', title: 'Notes', snippet: 'prefix 𐐀 rollout note' },
        '𐐨',
      ),
    ).toBe(true);

    const astralCached = makeSession('arch-astral', '𐐀 rollout', 'mt-alpha');
    expect(
      filterManagedArchivedSessions([astralCached], {
        searchQuery: '𐐨',
        workspaceFilter: 'all',
      }).map((s) => s.sessionId),
    ).toEqual(['arch-astral']);

    const provider = {
      listSessions: vi
        .fn()
        .mockResolvedValue({ sessions: [], nextCursor: undefined }),
      searchSessions: vi.fn().mockResolvedValue({
        hits: [
          {
            session: makeSession('arch-astral-body', 'Opaque', 'mt-alpha'),
            match: { field: 'content', snippet: 'prefix 𐐀\u00A0note' },
          },
        ],
        truncated: false,
      }),
    } as unknown as ManagedAgentProvider;

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedArchivedSessions
            provider={provider}
            clientId="client-astral"
            active={false}
            searchQuery="𐐨  note"
            workspaceFilter="all"
            onSelectSession={() => {}}
            renderSessionActions={() => null}
            onSessionsChange={() => {}}
          />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });

    expect(
      container.querySelector('[data-managed-search-snippet] mark')
        ?.textContent,
    ).toBe('𐐀\u00A0note');
  });

  it('highlights a server content hit returned without offsets using the same fold', async () => {
    vi.useFakeTimers();
    const session = makeSession('arch-fold', 'Note A', 'mt-alpha');
    const provider = {
      listSessions: vi
        .fn()
        .mockResolvedValue({ sessions: [], nextCursor: undefined }),
      searchSessions: vi.fn().mockResolvedValue({
        hits: [
          {
            session,
            match: {
              field: 'content',
              snippet: 'ıstanbul rollout note',
            },
          },
        ],
        truncated: false,
      }),
    } as unknown as ManagedAgentProvider;

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedArchivedSessions
            provider={provider}
            clientId="client-fold"
            active={false}
            searchQuery="i"
            workspaceFilter="all"
            onSelectSession={() => {}}
            renderSessionActions={() => null}
            onSessionsChange={() => {}}
          />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });

    const snippet = container.querySelector('[data-managed-search-snippet]');
    expect(snippet?.textContent).toContain('ıstanbul rollout note');
    expect(snippet?.querySelector('mark')?.textContent).toBe('ı');
  });

  it('highlights offsetless snippets across collapsed whitespace runs in original snippet offsets', async () => {
    vi.useFakeTimers();
    const provider = {
      listSessions: vi
        .fn()
        .mockResolvedValue({ sessions: [], nextCursor: undefined }),
      searchSessions: vi.fn().mockImplementation(async ({ query }) => {
        if (query === 'deploy  canary') {
          return {
            hits: [
              {
                session: makeSession('ws-single', 'Rollout 1', 'mt-alpha'),
                match: { field: 'content', snippet: 'new deploy canary ready' },
              },
            ],
            truncated: false,
          };
        }
        return {
          hits: [
            {
              session: makeSession('ws-multi', 'Rollout 2', 'mt-alpha'),
              match: {
                field: 'content',
                snippet: '🚀 οδός\u00A0\u3000ſecret ready',
              },
            },
          ],
          truncated: false,
        };
      }),
    } as unknown as ManagedAgentProvider;
    const onStatusChange = vi.fn();

    const renderQuery = async (searchQuery: string) => {
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <ManagedArchivedSessions
              provider={provider}
              clientId="client-ws"
              active={false}
              searchQuery={searchQuery}
              workspaceFilter="all"
              onSelectSession={() => {}}
              renderSessionActions={() => null}
              onSessionsChange={() => {}}
              onStatusChange={onStatusChange}
            />
          </I18nProvider>,
        );
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
    };

    await renderQuery('deploy  canary');
    expect(
      container.querySelector('[data-managed-search-snippet] mark')
        ?.textContent,
    ).toBe('deploy canary');
    expect(onStatusChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ matchedCount: 1, loading: false }),
    );

    await renderQuery('Σ  ſecret');
    expect(
      container.querySelector('[data-managed-search-snippet] mark')
        ?.textContent,
    ).toBe('ς\u00A0\u3000ſecret');
  });

  it('renders snippetless server content hits and keeps cached unfiltered rows locally filtered', async () => {
    vi.useFakeTimers();
    const provider = {
      listSessions: vi.fn().mockResolvedValue({
        sessions: [
          makeSession('cached-miss', 'Unrelated Cached Title', 'ws-alpha'),
          makeSession('cached-hit', 'Needle Cached Title', 'ws-alpha'),
        ],
        nextCursor: undefined,
      }),
      searchSessions: vi.fn().mockResolvedValue({
        hits: [
          {
            session: makeSession('srv-nosnip', 'Opaque Title', 'ws-alpha'),
            match: { field: 'content' },
          },
          {
            session: makeSession('srv-wrong-ws', 'Other WS Hit', 'ws-beta'),
            match: { field: 'content' },
          },
        ],
        truncated: false,
      }),
    } as unknown as ManagedAgentProvider;
    const onStatusChange = vi.fn();

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedArchivedSessions
            provider={provider}
            clientId="client-nosnip"
            active={false}
            searchQuery="needle"
            workspaceFilter="managed:ws-alpha"
            onSelectSession={() => {}}
            renderSessionActions={() => null}
            onSessionsChange={() => {}}
            onStatusChange={onStatusChange}
          />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });

    expect(container.textContent).toContain('Opaque Title');
    expect(container.textContent).toContain('Needle Cached Title');
    expect(container.textContent).not.toContain('Unrelated Cached Title');
    expect(container.textContent).not.toContain('Other WS Hit');
    expect(container.querySelector('[data-managed-search-snippet]')).toBeNull();
    expect(onStatusChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ matchedCount: 2, loading: false }),
    );
  });

  it('preserves globally discovered workspace options across scoped re-queries so users can switch directly to another hit workspace', async () => {
    vi.useFakeTimers();
    const recentPage = Array.from({ length: 3 }, (_, idx) =>
      makeSession(`recent-${idx}`, `Recent ${idx}`, 'ws-recent'),
    );
    const alphaHit = makeSession('hit-alpha', 'Alpha Match', 'ws-alpha');
    const betaHit = makeSession('hit-beta', 'Beta Match', 'ws-beta');
    const listSessions = vi
      .fn<ManagedAgentProvider['listSessions']>()
      .mockResolvedValue({
        sessions: recentPage,
        nextCursor: undefined,
      });
    const searchSessions = vi
      .fn<NonNullable<ManagedAgentProvider['searchSessions']>>()
      .mockImplementation(async ({ workspaceId }) => {
        if (workspaceId === 'ws-alpha') {
          return {
            hits: [
              {
                session: alphaHit,
                match: { field: 'content', snippet: 'alpha needle body' },
              },
            ],
            truncated: false,
          };
        }
        if (workspaceId === 'ws-beta') {
          return {
            hits: [
              {
                session: betaHit,
                match: { field: 'content', snippet: 'beta needle body' },
              },
            ],
            truncated: false,
          };
        }
        return {
          hits: [
            {
              session: alphaHit,
              match: { field: 'content', snippet: 'alpha needle body' },
            },
            {
              session: betaHit,
              match: { field: 'content', snippet: 'beta needle body' },
            },
          ],
          truncated: false,
        };
      });
    const provider = {
      listSessions,
      searchSessions,
    } as unknown as ManagedAgentProvider;
    const workspaceNames = new Map([
      ['ws-recent', 'Recent'],
      ['ws-alpha', 'Alpha'],
      ['ws-beta', 'Beta'],
    ]);
    let latestStatus: ManagedArchivedSessionsStatus | undefined;

    const renderView = async (
      searchQuery: string,
      workspaceFilter: string,
      overrides: {
        provider?: ManagedAgentProvider;
        clientId?: string;
        workspaceNames?: ReadonlyMap<string, string>;
      } = {},
    ) => {
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <ManagedArchivedSessions
              provider={overrides.provider ?? provider}
              clientId={overrides.clientId ?? 'client-ws-opts'}
              active={false}
              searchQuery={searchQuery}
              workspaceFilter={workspaceFilter}
              workspaceNames={overrides.workspaceNames ?? workspaceNames}
              onSelectSession={() => {}}
              renderSessionActions={() => null}
              onSessionsChange={() => {}}
              onStatusChange={(status) => {
                latestStatus = status;
              }}
            />
          </I18nProvider>,
        );
        await Promise.resolve();
      });
    };

    await renderView('', 'all');
    expect(latestStatus?.workspaces?.map((w) => w.workspaceId)).toEqual([
      'ws-recent',
    ]);

    await renderView('needle', 'all');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(latestStatus?.workspaces?.map((w) => w.workspaceId)).toEqual([
      'ws-recent',
      'ws-alpha',
      'ws-beta',
    ]);

    // Pick Alpha from the actual emitted dropdown options.
    const alphaOption = latestStatus?.workspaces?.find(
      (w) => w.workspaceId === 'ws-alpha',
    );
    expect(alphaOption).toBeDefined();
    await renderView(
      'needle',
      toManagedWorkspaceFilterValue(alphaOption!.workspaceId),
    );
    expect(container.textContent).toContain('Alpha Match');
    expect(container.textContent).not.toContain('Beta Match');
    expect(latestStatus?.matchedCount).toBe(1);

    // Beta MUST still be present in the emitted dropdown options so the user
    // can select Beta directly without returning to All workspaces.
    const betaOption = latestStatus?.workspaces?.find(
      (w) => w.workspaceId === 'ws-beta',
    );
    expect(betaOption).toBeDefined();
    await renderView(
      'needle',
      toManagedWorkspaceFilterValue(betaOption!.workspaceId),
    );
    expect(container.textContent).toContain('Beta Match');
    expect(container.textContent).not.toContain('Alpha Match');
    expect(latestStatus?.matchedCount).toBe(1);
    expect(latestStatus?.workspaces?.map((w) => w.workspaceId)).toEqual([
      'ws-recent',
      'ws-alpha',
      'ws-beta',
    ]);

    // Clearing the query resets discovered workspaces back to unfiltered only.
    await renderView('', 'all');
    expect(latestStatus?.workspaces?.map((w) => w.workspaceId)).toEqual([
      'ws-recent',
    ]);

    // Rediscover Alpha/Beta under client A, then switch clientId with the same
    // query: workspace options must collapse to client B without leaking A.
    await renderView('needle', 'all');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(latestStatus?.workspaces?.map((w) => w.workspaceId)).toEqual([
      'ws-recent',
      'ws-alpha',
      'ws-beta',
    ]);

    const gammaHit = makeSession('hit-gamma', 'Gamma Match', 'ws-gamma');
    const clientBRecent = makeSession(
      'recent-b',
      'Client B Recent',
      'ws-recent-b',
    );
    listSessions.mockImplementation(async ({ clientId }) => ({
      sessions: clientId === 'client-ws-opts-b' ? [clientBRecent] : recentPage,
      nextCursor: undefined,
    }));
    searchSessions.mockImplementation(async ({ clientId }) => ({
      hits:
        clientId === 'client-ws-opts-b'
          ? [
              {
                session: gammaHit,
                match: { field: 'content', snippet: 'gamma needle body' },
              },
            ]
          : [],
      truncated: false,
    }));
    const extendedWorkspaceNames = new Map([
      ...workspaceNames,
      ['ws-recent-b', 'Recent B'],
      ['ws-gamma', 'Gamma'],
      ['ws-delta', 'Delta'],
    ]);

    await renderView('needle', 'all', {
      clientId: 'client-ws-opts-b',
      workspaceNames: extendedWorkspaceNames,
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(latestStatus?.workspaces?.map((w) => w.workspaceId)).toEqual([
      'ws-recent-b',
      'ws-gamma',
    ]);
    expect(container.textContent).toContain('Gamma Match');
    expect(container.textContent).not.toContain('Alpha Match');
    expect(container.textContent).not.toContain('Beta Match');

    // Keeping the same query and clientId while swapping provider also resets
    // retained workspace options so foreign provider workspaces never linger.
    const deltaHit = makeSession('hit-delta', 'Delta Match', 'ws-delta');
    const providerB = {
      listSessions: vi
        .fn()
        .mockResolvedValue({ sessions: [], nextCursor: undefined }),
      searchSessions: vi.fn().mockResolvedValue({
        hits: [
          {
            session: deltaHit,
            match: { field: 'content', snippet: 'delta needle body' },
          },
        ],
        truncated: false,
      }),
    } as unknown as ManagedAgentProvider;

    await renderView('needle', 'all', {
      provider: providerB,
      clientId: 'client-ws-opts-b',
      workspaceNames: extendedWorkspaceNames,
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(latestStatus?.workspaces?.map((w) => w.workspaceId)).toEqual([
      'ws-delta',
    ]);
    expect(container.textContent).toContain('Delta Match');
    expect(container.textContent).not.toContain('Gamma Match');
    expect(container.textContent).not.toContain('Alpha Match');
  });

  it('deduplicates repeated sessionId search hits in fetchManagedSessionCatalogOrSearch', async () => {
    const first = makeSession('dup-1', 'First Hit', 'ws-a');
    const second = makeSession('dup-1', 'Second Hit', 'ws-a');
    const other = makeSession('uniq-2', 'Other Hit', 'ws-a');
    const provider = {
      listSessions: vi.fn(),
      searchSessions: vi.fn().mockResolvedValue({
        hits: [
          {
            session: first,
            match: { field: 'content', snippet: 'first snippet' },
          },
          {
            session: second,
            match: { field: 'content', snippet: 'second snippet' },
          },
          {
            session: other,
            match: { field: 'title' },
          },
        ],
        truncated: true,
      }),
    } as unknown as ManagedAgentProvider;

    const result = await fetchManagedSessionCatalogOrSearch(provider, {
      clientId: 'c-dedup',
      archiveState: 'unarchived',
      query: 'snippet',
      useContentSearch: true,
      limit: 50,
      signal: new AbortController().signal,
    });

    expect(result.sessions.map((s) => s.sessionId)).toEqual([
      'dup-1',
      'uniq-2',
    ]);
    expect(result.sessions[0]?.title).toBe('First Hit');
    expect(result.searchMatches.get('dup-1')?.snippet).toBe('first snippet');
    expect(result.truncated).toBe(true);
  });

  it('validates non-integer offsets in ManagedStandaloneSearchResults and rejects multi-codepoint case expansions', async () => {
    expect(foldManagedSearchCase('ASCII-Only 123')).toBe('ascii-only 123');
    expect(foldManagedSearchCase('ß')).toBe('ß');
    expect(foldManagedSearchCase('İ')).toBe('i');
    expect(foldManagedSearchCase('ﬁ')).toBe('ﬁ');

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedStandaloneSearchResults
            listId="list-nonint"
            query="eviction"
            items={[
              {
                session: makeSession('ms-nonint', 'Ops check', 'ws-a'),
                title: 'Ops check',
                running: false,
                snippet: 'Pod eviction alert fired',
                matchStart: 1.5,
                matchEnd: 5.5,
              },
            ]}
            activeIndex={0}
            keyboardMode={false}
            loading={false}
            onActiveIndexChange={() => {}}
            onSelectItem={() => {}}
          />
        </I18nProvider>,
      );
    });

    const mark = container.querySelector('[data-managed-search-snippet] mark');
    expect(mark?.textContent).toBe('eviction');
  });

  it('memoizes archived offsetless highlight ranges across unrelated parent re-renders', async () => {
    vi.useFakeTimers();
    const resolveSpy = vi.spyOn(
      ManagedSearchHighlightModule,
      'resolveManagedHighlightRange',
    );
    const provider = {
      listSessions: vi
        .fn()
        .mockResolvedValue({ sessions: [], nextCursor: undefined }),
      searchSessions: vi.fn().mockResolvedValue({
        hits: [
          {
            session: makeSession('arch-memo', 'Memo Row', 'mt-alpha'),
            match: { field: 'content', snippet: 'ıstanbul rollout note' },
          },
        ],
        truncated: false,
      }),
    } as unknown as ManagedAgentProvider;

    const renderWithActive = async (active: boolean, sessionId: string) => {
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <ManagedArchivedSessions
              provider={provider}
              clientId="client-memo"
              sessionId={sessionId}
              active={active}
              searchQuery="i"
              workspaceFilter="all"
              onSelectSession={() => {}}
              renderSessionActions={() => null}
              onSessionsChange={() => {}}
            />
          </I18nProvider>,
        );
      });
    };

    try {
      await renderWithActive(false, 'other-1');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      expect(
        container.querySelector('[data-managed-search-snippet] mark')
          ?.textContent,
      ).toBe('ı');
      const callsAfterSettle = resolveSpy.mock.calls.length;
      expect(callsAfterSettle).toBeGreaterThan(0);

      await renderWithActive(true, 'arch-memo');
      await renderWithActive(false, 'other-2');
      await renderWithActive(true, 'other-3');
      expect(resolveSpy.mock.calls.length).toBe(callsAfterSettle);
    } finally {
      resolveSpy.mockRestore();
    }
  });
});
