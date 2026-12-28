/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonSessionListPage,
  DaemonSessionLiveState,
} from '@qwen-code/sdk/daemon';
import {
  getSessionCatalogStore,
  resolveSessionCatalogRouteKind,
  type SessionCatalogQuery,
} from './session-catalog-store';

function makePage(
  sessionId: string,
  updatedAt = '2026-06-01T00:00:00.000Z',
): DaemonSessionListPage {
  return {
    sessions: [
      {
        sessionId,
        workspaceCwd: '/work/a',
        updatedAt,
        lastUserPromptAt: '2026-06-01T00:00:00.000Z',
        hasActivePrompt: false,
      },
    ],
  };
}

describe('session catalog route unification and live-state reuse deduplication', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T00:01:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('selects qualified route when workspace_qualified_rest_core is advertised and falls back to legacy on older daemons', () => {
    const clientWithQualified = {
      workspaceByCwd: vi.fn(),
    } as unknown as DaemonClient;
    const legacyClient = {} as unknown as DaemonClient;

    expect(
      resolveSessionCatalogRouteKind(
        clientWithQualified,
        {
          features: ['workspace_qualified_rest_core'],
          workspaces: [{ cwd: '/work/a', trusted: true }],
        },
        '/work/a',
      ),
    ).toBe('qualified');
    expect(
      resolveSessionCatalogRouteKind(
        clientWithQualified,
        { features: [] },
        '/work/a',
      ),
    ).toBe('legacy');
    expect(
      resolveSessionCatalogRouteKind(
        legacyClient,
        {
          features: ['workspace_qualified_rest_core'],
          workspaces: [{ cwd: '/work/a', trusted: true }],
        },
        '/work/a',
      ),
    ).toBe('legacy');
    expect(
      resolveSessionCatalogRouteKind(
        clientWithQualified,
        {
          features: ['workspace_qualified_rest_core'],
          workspaces: [{ cwd: '/work/a', trusted: false }],
        },
        '/work/a',
      ),
    ).toBe('legacy');
    expect(
      resolveSessionCatalogRouteKind(
        clientWithQualified,
        {
          features: ['workspace_qualified_rest_core'],
          workspaces: [{ cwd: '/work/other', trusted: true }],
        },
        '/work/a',
      ),
    ).toBe('legacy');
    expect(
      resolveSessionCatalogRouteKind(
        clientWithQualified,
        {
          features: ['workspace_qualified_rest_core'],
          workspaces: [{ cwd: '/work/a/', trusted: true }],
        },
        '/work/a',
      ),
    ).toBe('qualified');
  });

  it('coalesces subscriptions sharing resolved qualified route into a single fetch without singular/plural double-fire', async () => {
    const legacyFetch = vi.fn(async () => makePage('s-legacy'));
    const qualifiedFetch = vi.fn(async () => makePage('s-qualified'));
    const client = {
      listWorkspaceSessionsPage: legacyFetch,
      workspaceByCwd: vi.fn(() => ({
        listWorkspaceSessionsPage: qualifiedFetch,
      })),
    } as unknown as DaemonClient;

    const routeKind = resolveSessionCatalogRouteKind(
      client,
      {
        features: ['workspace_qualified_rest_core'],
        workspaces: [{ cwd: '/work/a', trusted: true }],
      },
      '/work/a',
    );
    const store = getSessionCatalogStore(client);
    const query: SessionCatalogQuery = {
      routeKind,
      workspaceCwd: '/work/a',
      options: {
        view: 'organized',
        pageSize: 50,
        sortBy: 'lastUserPromptAt',
        archiveState: 'active',
        sourceType: 'default',
      },
    };

    const unsub1 = store.subscribe(query, () => {}, { autoLoad: true });
    const unsub2 = store.subscribe({ ...query }, () => {}, { autoLoad: true });
    await vi.runAllTimersAsync();

    expect(qualifiedFetch).toHaveBeenCalledTimes(1);
    expect(legacyFetch).not.toHaveBeenCalled();

    store.invalidateWorkspace('/work/a');
    await vi.runAllTimersAsync();
    expect(qualifiedFetch).toHaveBeenCalledTimes(2);
    expect(legacyFetch).not.toHaveBeenCalled();

    unsub1();
    unsub2();
  });

  it('treats live-state catalog-verified pages as fresh for getFreshWorkspacePage and stops reusing on clear or invalidation', async () => {
    const qualifiedFetch = vi.fn(async () =>
      makePage('s1', '2026-06-01T00:00:00.000Z'),
    );
    const client = {
      listWorkspaceSessionsPage: vi.fn(),
      workspaceByCwd: vi.fn(() => ({
        listWorkspaceSessionsPage: qualifiedFetch,
      })),
    } as unknown as DaemonClient;

    const store = getSessionCatalogStore(client);
    const options = {
      view: 'organized' as const,
      pageSize: 50,
      sortBy: 'lastUserPromptAt' as const,
      archiveState: 'active' as const,
      sourceType: 'default' as const,
    };
    const unsub = store.subscribe(
      { routeKind: 'qualified', workspaceCwd: '/work/a', options },
      () => {},
      { autoLoad: true },
    );
    await vi.runAllTimersAsync();
    expect(qualifiedFetch).toHaveBeenCalledTimes(1);
    const releaseLiveState = store.retainWorkspaceLiveState('/work/a');

    // Advance far past RECENT_STORE_REUSE_WINDOW_MS (1500ms).
    vi.advanceTimersByTime(20_000);
    expect(
      store.getFreshWorkspacePage('/work/a', options, 1_500),
    ).toBeUndefined();

    // Live-state poll updates volatile fields and confirms catalogVersion match.
    const liveUpdate: DaemonSessionLiveState[] = [
      {
        sessionId: 's1',
        hasActivePrompt: true,
        isWaitingForPermission: false,
        isWaitingForUserQuestion: false,
        updatedAt: '2026-06-01T00:01:20.000Z',
      },
    ];
    store.applyLiveState('/work/a', liveUpdate);
    store.markLiveStateCatalogVerified('/work/a');

    const reused = store.getFreshWorkspacePage('/work/a', options, 1_500);
    expect(reused?.sessions[0]?.hasActivePrompt).toBe(true);
    expect(reused?.sessions[0]?.updatedAt).toBe('2026-06-01T00:01:20.000Z');

    // Catalog-version drift (cooldown) clears verification -> must not reuse stale page.
    store.clearLiveStateCatalogVerified('/work/a');
    expect(
      store.getFreshWorkspacePage('/work/a', options, 1_500),
    ).toBeUndefined();

    // Re-verify, then workspace invalidation must also stop reuse.
    store.markLiveStateCatalogVerified('/work/a');
    expect(
      store.getFreshWorkspacePage('/work/a', options, 1_500),
    ).toBeDefined();
    store.invalidateWorkspace('/work/a');
    expect(
      store.getFreshWorkspacePage('/work/a', options, 1_500),
    ).toBeUndefined();

    unsub();
    releaseLiveState();
  });
});
