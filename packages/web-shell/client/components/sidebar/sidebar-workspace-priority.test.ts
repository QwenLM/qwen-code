// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import type {
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { SESSION_LIST_PAGE_SIZE } from '../../constants/sessions';
import {
  getSessionCatalogQueryKey,
  type SessionCatalogQuery,
  type SessionCatalogSnapshot,
} from '../../session-catalog/session-catalog-store';
import {
  buildSecondaryActiveQueries,
  buildSecondaryPinnedQueries,
  hasLoadedSidebarActivityAttention,
  orderLiveStateWorkspaceCwds,
  selectSecondaryPinnedWorkspaceCwds,
  shouldLoadPrimaryPinnedFallback,
  shouldShowWorkspaceSessionsSkeleton,
} from './sidebar-workspace-priority';
import { writeWorkspaceExpanded } from './workspaceExpansion';

function makeWorkspace(
  id: string,
  cwd: string,
  primary = false,
): DaemonWorkspaceCapability {
  return { id, cwd, primary, trusted: true, removable: !primary };
}

describe('sidebar-workspace-priority', () => {
  afterEach(() => {
    window.localStorage.clear();
  });

  it('orders active expanded workspaces first, then expanded in visual order, then collapsed', () => {
    const workspaces = [
      makeWorkspace('ws-primary', '/work/primary', true),
      makeWorkspace('ws-alpha', '/work/alpha'),
      makeWorkspace('ws-qwen', '/work/qwen-code'),
      makeWorkspace('ws-collapsed', '/work/collapsed'),
      makeWorkspace('ws-tail', '/work/tail'),
    ];
    writeWorkspaceExpanded('ws-collapsed', false);

    const result = orderLiveStateWorkspaceCwds({
      workspaces,
      eligibleCwds: new Set(workspaces.map((w) => w.cwd)),
      workspaceOrder: [
        '/work/primary',
        '/work/qwen-code',
        '/work/tail',
        '/work/collapsed',
        '/work/alpha',
      ],
      primaryExpanded: true,
      secondaryExpanded: { 'ws-tail': false },
      activeWorkspaceCwds: ['/work/alpha', '/work/collapsed'],
    });

    expect(result.workspaceCwds).toEqual([
      '/work/alpha',
      '/work/primary',
      '/work/qwen-code',
      '/work/collapsed',
      '/work/tail',
    ]);
    expect(result.expandedWorkspaceCwds).toEqual([
      '/work/alpha',
      '/work/primary',
      '/work/qwen-code',
    ]);
  });

  it('matches WorkspaceSection session catalog query keys when sortBy is aligned', () => {
    const [secondaryQuery] = buildSecondaryActiveQueries(['/work/qwen-code'], {
      sortBy: 'recencyAt',
      sourceType: 'default',
      organizationEnabled: true,
    });
    const workspaceSectionQuery: SessionCatalogQuery = {
      routeKind: 'qualified',
      workspaceCwd: '/work/qwen-code',
      options: {
        pageSize: SESSION_LIST_PAGE_SIZE,
        archiveState: 'active',
        sortBy: 'recencyAt',
        sourceType: 'default',
        view: 'organized',
        group: 'all',
      },
    };
    expect(getSessionCatalogQueryKey(secondaryQuery!)).toBe(
      getSessionCatalogQueryKey(workspaceSectionQuery),
    );
  });

  it('omits secondary pinned queries on live-state daemons unless the active page is truncated', () => {
    const cwds = ['/work/a', '/work/b', '/work/c', '/work/d'];
    const queries = buildSecondaryActiveQueries(cwds, {
      sortBy: 'recencyAt',
      organizationEnabled: true,
    });
    const snapshots: SessionCatalogSnapshot[] = [
      { loading: false, stale: false, page: { sessions: [] } },
      {
        loading: false,
        stale: false,
        page: { sessions: [], nextCursor: 'cursor-2' },
      },
      {
        loading: false,
        stale: false,
        page: { sessions: [], truncated: true },
      },
      { loading: true, stale: true, page: undefined },
    ];

    expect(
      selectSecondaryPinnedWorkspaceCwds(queries, snapshots, new Set(cwds)),
    ).toEqual(['/work/b', '/work/c']);
    expect(
      selectSecondaryPinnedWorkspaceCwds(queries, snapshots, new Set()),
    ).toEqual(cwds);
    expect(
      buildSecondaryPinnedQueries(
        selectSecondaryPinnedWorkspaceCwds(queries, snapshots, new Set(cwds)),
        'default',
      ).map((q) => q.workspaceCwd),
    ).toEqual(['/work/b', '/work/c']);
  });

  it('attributes a truncated page to its own query cwd when the query order differs from the workspace list', () => {
    // Only the middle workspace is truncated, and the queries are deliberately
    // ordered unlike the sidebar's workspace list. Reading the cwd off a
    // parallel workspace array would name the wrong workspace here.
    const queries = buildSecondaryActiveQueries(
      ['/work/z', '/work/m', '/work/a'],
      { sortBy: 'recencyAt', organizationEnabled: true },
    );
    const snapshots: SessionCatalogSnapshot[] = [
      { loading: false, stale: false, page: { sessions: [] } },
      {
        loading: false,
        stale: false,
        page: { sessions: [], nextCursor: 'more' },
      },
      { loading: false, stale: false, page: { sessions: [] } },
    ];

    expect(
      selectSecondaryPinnedWorkspaceCwds(
        queries,
        snapshots,
        new Set(['/work/z', '/work/m', '/work/a']),
      ),
    ).toEqual(['/work/m']);
    // Negative control: with no truncated page nothing is subscribed, so the
    // assertion above is not satisfied by an always-subscribe implementation.
    expect(
      selectSecondaryPinnedWorkspaceCwds(
        queries,
        snapshots.map(() => ({
          loading: false,
          stale: false,
          page: { sessions: [] },
        })),
        new Set(['/work/z', '/work/m', '/work/a']),
      ),
    ).toEqual([]);
  });

  it('skips workspaces whose snapshot has not arrived instead of shifting later pages onto them', () => {
    const queries = buildSecondaryActiveQueries(
      ['/work/a', '/work/b', '/work/c'],
      { sortBy: 'recencyAt', organizationEnabled: true },
    );
    // A short snapshot array must not let index 1's truncated page be credited
    // to a workspace whose snapshot is missing.
    const shortSnapshots: SessionCatalogSnapshot[] = [
      {
        loading: false,
        stale: false,
        page: { sessions: [], nextCursor: 'more' },
      },
    ];
    expect(
      selectSecondaryPinnedWorkspaceCwds(
        queries,
        shortSnapshots,
        new Set(['/work/a', '/work/b', '/work/c']),
      ),
    ).toEqual(['/work/a']);
    expect(
      selectSecondaryPinnedWorkspaceCwds(
        queries,
        [],
        new Set(['/work/a', '/work/b', '/work/c']),
      ),
    ).toEqual([]);
  });

  it('falls back to a pinned page when the covered workspace active page failed, but not while it is merely loading', () => {
    const queries = buildSecondaryActiveQueries(['/work/a', '/work/b'], {
      sortBy: 'recencyAt',
      organizationEnabled: true,
    });
    const covered = new Set(['/work/a', '/work/b']);
    const failed: SessionCatalogSnapshot[] = [
      { loading: false, stale: true, error: new Error('unavailable') },
      { loading: false, stale: false, page: { sessions: [] } },
    ];
    expect(
      selectSecondaryPinnedWorkspaceCwds(queries, failed, covered),
    ).toEqual(['/work/a']);

    // Negative control: a page that is still loading must not arm a pinned
    // fetch, or every workspace would fetch pinned on the first paint.
    const loading: SessionCatalogSnapshot[] = [
      { loading: true, stale: false },
      { loading: false, stale: false, page: { sessions: [] } },
    ];
    expect(
      selectSecondaryPinnedWorkspaceCwds(queries, loading, covered),
    ).toEqual([]);
  });

  it('keeps deduping covered workspaces when one listed workspace is outside live-state coverage', () => {
    // Real daemons also list Live Conversations, which live-state cannot cover.
    // An all-or-nothing coverage flag used to disable the dedupe for every
    // workspace as soon as that one entry appeared.
    const queries = buildSecondaryActiveQueries(
      ['/work/a', '/conversations', '/work/c'],
      { sortBy: 'recencyAt', organizationEnabled: true },
    );
    const snapshots: SessionCatalogSnapshot[] = [
      { loading: false, stale: false, page: { sessions: [] } },
      { loading: false, stale: false, page: { sessions: [] } },
      {
        loading: false,
        stale: false,
        page: { sessions: [], nextCursor: 'more' },
      },
    ];
    const covered = new Set(['/work/a', '/work/c']);

    expect(
      selectSecondaryPinnedWorkspaceCwds(queries, snapshots, covered),
    ).toEqual(['/conversations', '/work/c']);
    // Negative control: with full coverage and no truncation nothing is
    // subscribed, so the result above is not an always-subscribe artifact.
    expect(
      selectSecondaryPinnedWorkspaceCwds(
        queries,
        snapshots.map(() => ({
          loading: false,
          stale: false,
          page: { sessions: [] },
        })),
        new Set(['/work/a', '/conversations', '/work/c']),
      ),
    ).toEqual([]);
  });

  it('keeps the primary pinned page reachable for truncated, errored, and legacy arms, and skips it otherwise', () => {
    const base = {
      loadPinnedSessions: true,
      includePrimaryWorkspaceSessions: true,
      nextCursor: undefined,
      truncated: undefined,
      error: undefined,
    };
    // Untruncated live-state primary: the active page already carries pins.
    expect(
      shouldLoadPrimaryPinnedFallback({ ...base, liveStateEnabled: true }),
    ).toBe(false);
    // Truncated / errored / legacy arms must not hide beyond-page-1 pins.
    for (const override of [
      { liveStateEnabled: true, nextCursor: 'more' },
      { liveStateEnabled: true, truncated: true },
      { liveStateEnabled: true, error: true },
      { liveStateEnabled: false },
    ]) {
      expect(shouldLoadPrimaryPinnedFallback({ ...base, ...override })).toBe(
        true,
      );
    }
    expect(
      shouldLoadPrimaryPinnedFallback({
        ...base,
        liveStateEnabled: true,
        includePrimaryWorkspaceSessions: false,
      }),
    ).toBe(false);
    // An untruncated/failing/legacy page must not resurrect the fallback when
    // the Pinned section itself is hidden. The feature flag wins every arm.
    for (const override of [
      { liveStateEnabled: true, nextCursor: 'more' },
      { liveStateEnabled: true, truncated: true },
      { liveStateEnabled: true, error: true },
      { liveStateEnabled: false },
    ]) {
      expect(
        shouldLoadPrimaryPinnedFallback({
          ...base,
          ...override,
          loadPinnedSessions: false,
        }),
      ).toBe(false);
    }
  });

  it('shows the loading skeleton only while loading or awaiting a reachable live-state sync', () => {
    const base = {
      hasPage: false,
      error: false,
      loading: false,
      liveStateEnabled: false,
      liveStateAvailable: false,
      catalogRequestsEnabled: false,
    };
    expect(shouldShowWorkspaceSessionsSkeleton(base)).toBe(false);
    expect(
      shouldShowWorkspaceSessionsSkeleton({ ...base, loading: true }),
    ).toBe(true);
    expect(
      shouldShowWorkspaceSessionsSkeleton({
        ...base,
        liveStateEnabled: true,
        liveStateAvailable: true,
        catalogRequestsEnabled: true,
      }),
    ).toBe(true);
    // Negative arms: an error notice, an unavailable daemon, or a settled
    // page must never be masked by a permanent skeleton.
    // Paired with loading so only the error guard can prevent the skeleton;
    // an error-only arm would be false under either implementation.
    expect(
      shouldShowWorkspaceSessionsSkeleton({
        ...base,
        error: true,
        loading: true,
      }),
    ).toBe(false);
    expect(
      shouldShowWorkspaceSessionsSkeleton({
        ...base,
        error: true,
        liveStateEnabled: true,
        liveStateAvailable: true,
        catalogRequestsEnabled: true,
      }),
    ).toBe(false);
    expect(
      shouldShowWorkspaceSessionsSkeleton({
        ...base,
        liveStateEnabled: true,
        liveStateAvailable: false,
        catalogRequestsEnabled: true,
      }),
    ).toBe(false);
    expect(
      shouldShowWorkspaceSessionsSkeleton({
        ...base,
        liveStateEnabled: true,
        liveStateAvailable: true,
        catalogRequestsEnabled: false,
      }),
    ).toBe(false);
    expect(
      shouldShowWorkspaceSessionsSkeleton({
        ...base,
        hasPage: true,
        loading: true,
      }),
    ).toBe(false);
  });

  it('derives the closed Activity dot from loaded and bounded attention pages', () => {
    const basePreferences = {
      priority: true,
      pinned: false,
      scheduled: false,
    };
    const makeSession = (
      id: string,
      cwd: string,
      extra: Partial<DaemonSessionSummary> = {},
    ): DaemonSessionSummary => ({
      sessionId: id,
      workspaceCwd: cwd,
      updatedAt: new Date().toISOString(),
      ...extra,
    });

    const getId = (s: DaemonSessionSummary) =>
      `${s.workspaceCwd}:${s.sessionId}`;
    const freshSnap = (sessions: DaemonSessionSummary[]) => [
      {
        loading: false,
        stale: false,
        updatedAt: Date.now(),
        page: { sessions },
      },
    ];
    expect(
      hasLoadedSidebarActivityAttention({
        sessions: [makeSession('s1', '/work/a')],
        secondaryActiveSnapshots: freshSnap([
          makeSession('s2', '/work/b', { isWaitingForPermission: true }),
        ]),
        visibleSince: 0,
        preferences: basePreferences,
        completedUnreadIds: new Set(),
        getIdentityForSession: getId,
        isCurrentSession: () => false,
      }),
    ).toBe(true);

    // Archived or current completed sessions do not raise the bell dot.
    expect(
      hasLoadedSidebarActivityAttention({
        sessions: [makeSession('s1', '/work/a')],
        secondaryActiveSnapshots: freshSnap([
          makeSession('s2', '/work/b', {
            isArchived: true,
            isWaitingForPermission: true,
          }),
        ]),
        visibleSince: 0,
        preferences: basePreferences,
        completedUnreadIds: new Set(['/work/a:s1']),
        getIdentityForSession: getId,
        isCurrentSession: (s) => s.sessionId === 's1',
      }),
    ).toBe(false);

    expect(
      hasLoadedSidebarActivityAttention({
        sessions: [],
        secondaryActiveSnapshots: [],
        visibleSince: 0,
        attentionFallbackSessions: [
          makeSession('collapsed', '/work/b', {
            isWaitingForPermission: true,
          }),
        ],
        allowedWorkspaceCwds: new Set(['/work/a', '/work/b']),
        preferences: basePreferences,
        completedUnreadIds: new Set(),
        getIdentityForSession: getId,
        isCurrentSession: () => false,
      }),
    ).toBe(true);

    // Foreign-workspace rows merged into any loaded or fallback list cannot
    // raise the bell dot for a workspace the sidebar is not displaying.
    const foreign = makeSession('foreign', '/work/other', {
      isWaitingForPermission: true,
    });
    const allowed = new Set(['/work/a', '/work/b']);
    expect(
      hasLoadedSidebarActivityAttention({
        sessions: [foreign],
        secondaryActiveSnapshots: freshSnap([foreign]),
        visibleSince: 0,
        attentionFallbackSessions: [foreign],
        allowedWorkspaceCwds: allowed,
        preferences: basePreferences,
        completedUnreadIds: new Set(),
        getIdentityForSession: getId,
        isCurrentSession: () => false,
      }),
    ).toBe(false);

    // R5-1: a retained secondary page that predates the visible window must
    // not certify attention; removing the freshness filter turns this red.
    expect(
      hasLoadedSidebarActivityAttention({
        sessions: [],
        secondaryActiveSnapshots: [
          {
            loading: false,
            stale: false,
            updatedAt: 1000,
            page: {
              sessions: [
                makeSession('stale', '/work/b', {
                  isWaitingForPermission: true,
                }),
              ],
            },
          },
        ],
        visibleSince: 2000,
        preferences: basePreferences,
        completedUnreadIds: new Set(),
        getIdentityForSession: getId,
        isCurrentSession: () => false,
      }),
    ).toBe(false);

    // R7-1: a refresh in flight keeps the committed page (loading flipped,
    // page retained), so a provably fresh page must still certify attention.
    // Re-inserting the !snapshot.loading term turns this red.
    expect(
      hasLoadedSidebarActivityAttention({
        sessions: [],
        secondaryActiveSnapshots: [
          {
            loading: true,
            stale: true,
            updatedAt: Date.now(),
            page: {
              sessions: [
                makeSession('refreshing', '/work/b', {
                  isWaitingForPermission: true,
                }),
              ],
            },
          },
        ],
        visibleSince: 0,
        preferences: basePreferences,
        completedUnreadIds: new Set(),
        getIdentityForSession: getId,
        isCurrentSession: () => false,
      }),
    ).toBe(true);

    // R7-2: a page committed before the visible window but live-state-patched
    // since is fresh — the patch stamp, not the commit stamp, certifies it.
    // Reverting to the updatedAt-only gate turns this red.
    expect(
      hasLoadedSidebarActivityAttention({
        sessions: [],
        secondaryActiveSnapshots: [
          {
            loading: false,
            stale: false,
            updatedAt: 1000,
            liveStateAppliedAt: 3000,
            page: {
              sessions: [
                makeSession('patched', '/work/b', {
                  isWaitingForPermission: true,
                }),
              ],
            },
          },
        ],
        visibleSince: 2000,
        preferences: basePreferences,
        completedUnreadIds: new Set(),
        getIdentityForSession: getId,
        isCurrentSession: () => false,
      }),
    ).toBe(true);

    // R8-4: a retained page committed inside the visible window still shows a
    // wait, but the fresher compatibility fallback reports the same identity
    // resolved. The fallback must win per identity, so the bell stays dark;
    // restoring the page-before-fallback OR turns this red.
    expect(
      hasLoadedSidebarActivityAttention({
        sessions: [],
        secondaryActiveSnapshots: [
          {
            loading: false,
            stale: false,
            updatedAt: 3000,
            page: {
              sessions: [
                makeSession('shared', '/work/b', {
                  isWaitingForPermission: true,
                }),
              ],
            },
          },
        ],
        visibleSince: 2000,
        attentionFallbackSessions: [
          makeSession('shared', '/work/b', { isWaitingForPermission: false }),
        ],
        allowedWorkspaceCwds: new Set(['/work/b']),
        preferences: basePreferences,
        completedUnreadIds: new Set(),
        getIdentityForSession: getId,
        isCurrentSession: () => false,
      }),
    ).toBe(false);
  });
});
