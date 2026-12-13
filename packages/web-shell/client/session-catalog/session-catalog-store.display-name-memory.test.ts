/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import {
  getSessionCatalogStore,
  mergeWorkspacePageSessions,
  peekKnownSessionDisplayName,
  peekSessionCatalogDisplayName,
  rememberSessionDisplayName,
  rememberSessionDisplayNames,
  SessionCatalogStore,
} from './session-catalog-store';

describe('SessionCatalogStore display-name memory', () => {
  it('remembers titles from non-catalog lists with strict workspace isolation and workspace-less fallback', () => {
    const client = {} as DaemonClient;
    rememberSessionDisplayName(client, 's-recent', 'Recent task', '/ws-a');
    rememberSessionDisplayNames(
      client,
      [
        { sessionId: 's-search', displayName: 'Search hit' },
        { sessionId: 's-blank', displayName: '   ' },
      ],
      '/ws-b',
    );

    expect(peekSessionCatalogDisplayName(client, 's-recent', '/ws-a')).toBe(
      'Recent task',
    );
    expect(
      peekSessionCatalogDisplayName(client, 's-recent', '/ws-b'),
    ).toBeUndefined();
    expect(
      peekSessionCatalogDisplayName(client, 's-recent', undefined),
    ).toBeUndefined();
    expect(peekSessionCatalogDisplayName(client, 's-search', '/ws-b')).toBe(
      'Search hit',
    );
    expect(
      peekSessionCatalogDisplayName(client, 's-blank', '/ws-b'),
    ).toBeUndefined();

    // Workspace-less sessions (e.g. Live) resolve through peekKnownSessionDisplayName.
    expect(peekKnownSessionDisplayName(client, 's-recent', undefined)).toBe(
      'Recent task',
    );
    expect(
      peekKnownSessionDisplayName(client, 's-recent', '/ws-b'),
    ).toBeUndefined();

    getSessionCatalogStore(client).dispose();
    expect(
      peekSessionCatalogDisplayName(client, 's-recent', '/ws-a'),
    ).toBeUndefined();
    expect(
      peekKnownSessionDisplayName(client, 's-recent', undefined),
    ).toBeUndefined();
  });

  it('retains titles across catalog entry eviction and updates on patchSession rename', async () => {
    vi.useFakeTimers();
    try {
      const client = {
        listWorkspaceSessionsPage: vi.fn(async () => ({
          sessions: [
            {
              sessionId: 's1',
              workspaceCwd: '/ws-a',
              displayName: 'Original title',
            },
          ],
          hasMore: false,
          total: 1,
        })),
      } as unknown as DaemonClient;
      const store = new SessionCatalogStore(client);

      await store.loadOnce(
        {
          routeKind: 'legacy',
          workspaceCwd: '/ws-a',
          options: { pageSize: 50 },
        },
        { fresh: true },
      );
      // Wait past the 30s catalog entry retention cleanup.
      vi.advanceTimersByTime(60_000);

      expect(store.peekSessionDisplayName('s1', '/ws-a')).toBe(
        'Original title',
      );

      store.patchSession('/ws-a', 's1', { displayName: 'Renamed title' });
      expect(store.peekSessionDisplayName('s1', '/ws-a')).toBe('Renamed title');
      expect(store.peekKnownSessionDisplayName('s1', undefined)).toBe(
        'Renamed title',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('normalizes and remembers archived pagination sessions via mergeWorkspacePageSessions', () => {
    const client = {} as DaemonClient;
    const merged = mergeWorkspacePageSessions(
      client,
      [{ sessionId: 'a1', workspaceCwd: '/ws-a', displayName: 'Page 1' }],
      [{ sessionId: 'a2', displayName: 'Archived page 2' }],
      '/ws-a',
      (s) => s.sessionId,
    );

    expect(merged).toEqual([
      { sessionId: 'a1', workspaceCwd: '/ws-a', displayName: 'Page 1' },
      {
        sessionId: 'a2',
        workspaceCwd: '/ws-a',
        displayName: 'Archived page 2',
      },
    ]);
    expect(peekSessionCatalogDisplayName(client, 'a2', '/ws-a')).toBe(
      'Archived page 2',
    );
    getSessionCatalogStore(client).dispose();
  });

  it('evicts the oldest entries when title memory exceeds its cap', () => {
    const client = {} as DaemonClient;
    for (let i = 0; i < 510; i++) {
      rememberSessionDisplayName(client, `s-${i}`, `Title ${i}`, '/ws-a');
    }
    expect(
      peekSessionCatalogDisplayName(client, 's-0', '/ws-a'),
    ).toBeUndefined();
    expect(peekSessionCatalogDisplayName(client, 's-509', '/ws-a')).toBe(
      'Title 509',
    );
    getSessionCatalogStore(client).dispose();
  });
});
