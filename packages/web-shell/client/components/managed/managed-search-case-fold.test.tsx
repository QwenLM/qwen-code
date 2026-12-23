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
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';
import {
  filterManagedArchivedSessions,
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
    const provider = {
      listSessions: vi.fn().mockResolvedValue({
        sessions: recentPage,
        nextCursor: undefined,
      }),
      searchSessions: vi.fn().mockImplementation(async ({ workspaceId }) => {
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
      }),
    } as unknown as ManagedAgentProvider;
    const workspaceNames = new Map([
      ['ws-recent', 'Recent'],
      ['ws-alpha', 'Alpha'],
      ['ws-beta', 'Beta'],
    ]);
    let latestStatus: ManagedArchivedSessionsStatus | undefined;

    const renderView = async (searchQuery: string, workspaceFilter: string) => {
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <ManagedArchivedSessions
              provider={provider}
              clientId="client-ws-opts"
              active={false}
              searchQuery={searchQuery}
              workspaceFilter={workspaceFilter}
              workspaceNames={workspaceNames}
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
  });
});
