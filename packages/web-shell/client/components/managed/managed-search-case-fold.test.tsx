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
import { ManagedArchivedSessions } from './ManagedArchivedSessions';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedSessionSearchMatch,
} from './managed-agent-provider';
import {
  filterManagedArchivedSessions,
  matchesManagedSearchQuery,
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

    const sigma = makeSession('arch-greek', 'Recent Archive', 'mt-alpha');
    const longS = makeSession('arch-long', 'Recent Archive', 'mt-alpha');
    const searchMatches = new Map<string, ManagedSessionSearchMatch>([
      ['arch-greek', { field: 'content', snippet: 'οδός rollout note' }],
      ['arch-long', { field: 'content', snippet: 'ſecret rollout note' }],
    ]);
    expect(
      filterManagedArchivedSessions([sigma, longS], {
        searchQuery: 'Σ',
        workspaceFilter: 'all',
        searchMatches,
      }).map((s) => s.sessionId),
    ).toEqual(['arch-greek']);
    expect(
      filterManagedArchivedSessions([sigma, longS], {
        searchQuery: 'S',
        workspaceFilter: 'all',
        searchMatches,
      }).map((s) => s.sessionId),
    ).toEqual(['arch-long']);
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
});
