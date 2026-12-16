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

const QUERY_OPTIONS = {
  sortBy: 'recencyAt',
  organizationEnabled: true,
} as const;
const emptySnapshot = (
  page: Partial<NonNullable<SessionCatalogSnapshot['page']>> = {},
): SessionCatalogSnapshot => ({
  loading: false,
  stale: false,
  page: { sessions: [], ...page },
});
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
const getId = (s: DaemonSessionSummary) => `${s.workspaceCwd}:${s.sessionId}`;
const freshSnap = (sessions: DaemonSessionSummary[]) => [
  {
    loading: false,
    stale: false,
    updatedAt: Date.now(),
    page: { sessions },
  },
];
const attention = (
  overrides: Partial<Parameters<typeof hasLoadedSidebarActivityAttention>[0]>,
) =>
  hasLoadedSidebarActivityAttention({
    sessions: [],
    secondaryActiveSnapshots: [],
    visibleSince: 0,
    preferences: { priority: true, pinned: false, scheduled: false },
    completedUnreadIds: new Set(),
    getIdentityForSession: getId,
    isCurrentSession: () => false,
    ...overrides,
  });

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
    const queries = buildSecondaryActiveQueries(cwds, QUERY_OPTIONS);
    const snapshots: SessionCatalogSnapshot[] = [
      emptySnapshot(),
      emptySnapshot({ nextCursor: 'cursor-2' }),
      emptySnapshot({ truncated: true }),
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
      QUERY_OPTIONS,
    );
    const snapshots = [
      emptySnapshot(),
      emptySnapshot({ nextCursor: 'more' }),
      emptySnapshot(),
    ];
    const covered = new Set(['/work/z', '/work/m', '/work/a']);

    expect(
      selectSecondaryPinnedWorkspaceCwds(queries, snapshots, covered),
    ).toEqual(['/work/m']);
    // Negative control: with no truncated page nothing is subscribed, so the
    // assertion above is not satisfied by an always-subscribe implementation.
    expect(
      selectSecondaryPinnedWorkspaceCwds(
        queries,
        snapshots.map(() => emptySnapshot()),
        covered,
      ),
    ).toEqual([]);
  });

  it('skips workspaces whose snapshot has not arrived instead of shifting later pages onto them', () => {
    const queries = buildSecondaryActiveQueries(
      ['/work/a', '/work/b', '/work/c'],
      QUERY_OPTIONS,
    );
    const covered = new Set(['/work/a', '/work/b', '/work/c']);
    // A short snapshot array must not let index 1's truncated page be credited
    // to a workspace whose snapshot is missing.
    expect(
      selectSecondaryPinnedWorkspaceCwds(
        queries,
        [emptySnapshot({ nextCursor: 'more' })],
        covered,
      ),
    ).toEqual(['/work/a']);
    expect(selectSecondaryPinnedWorkspaceCwds(queries, [], covered)).toEqual(
      [],
    );
  });

  it('falls back to a pinned page when the covered workspace active page failed, but not while it is merely loading', () => {
    const queries = buildSecondaryActiveQueries(
      ['/work/a', '/work/b'],
      QUERY_OPTIONS,
    );
    const covered = new Set(['/work/a', '/work/b']);
    const failed: SessionCatalogSnapshot[] = [
      { loading: false, stale: true, error: new Error('unavailable') },
      emptySnapshot(),
    ];
    expect(
      selectSecondaryPinnedWorkspaceCwds(queries, failed, covered),
    ).toEqual(['/work/a']);

    // Negative control: a page that is still loading must not arm a pinned
    // fetch, or every workspace would fetch pinned on the first paint.
    expect(
      selectSecondaryPinnedWorkspaceCwds(
        queries,
        [{ loading: true, stale: false }, emptySnapshot()],
        covered,
      ),
    ).toEqual([]);
  });

  it('keeps deduping covered workspaces when one listed workspace is outside live-state coverage', () => {
    // Real daemons also list Live Conversations, which live-state cannot cover.
    // An all-or-nothing coverage flag used to disable the dedupe for every
    // workspace as soon as that one entry appeared.
    const queries = buildSecondaryActiveQueries(
      ['/work/a', '/conversations', '/work/c'],
      QUERY_OPTIONS,
    );
    const snapshots = [
      emptySnapshot(),
      emptySnapshot(),
      emptySnapshot({ nextCursor: 'more' }),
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
        snapshots.map(() => emptySnapshot()),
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
    const pinnedFallback = (
      overrides: Partial<Parameters<typeof shouldLoadPrimaryPinnedFallback>[0]>,
    ) => shouldLoadPrimaryPinnedFallback({ ...base, ...overrides });
    // Untruncated live-state primary: the active page already carries pins.
    expect(pinnedFallback({ liveStateEnabled: true })).toBe(false);
    // Truncated / errored / legacy arms must not hide beyond-page-1 pins.
    const reachable = [
      { liveStateEnabled: true, nextCursor: 'more' },
      { liveStateEnabled: true, truncated: true },
      { liveStateEnabled: true, error: true },
      { liveStateEnabled: false },
    ];
    for (const override of reachable) {
      expect(pinnedFallback(override)).toBe(true);
    }
    expect(
      pinnedFallback({
        liveStateEnabled: true,
        includePrimaryWorkspaceSessions: false,
      }),
    ).toBe(false);
    // An untruncated/failing/legacy page must not resurrect the fallback when
    // the Pinned section itself is hidden. The feature flag wins every arm.
    for (const override of reachable) {
      expect(pinnedFallback({ ...override, loadPinnedSessions: false })).toBe(
        false,
      );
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
    const skeleton = (
      overrides: Partial<
        Parameters<typeof shouldShowWorkspaceSessionsSkeleton>[0]
      >,
    ) => shouldShowWorkspaceSessionsSkeleton({ ...base, ...overrides });
    const syncing = {
      liveStateEnabled: true,
      liveStateAvailable: true,
      catalogRequestsEnabled: true,
    };
    expect(skeleton({})).toBe(false);
    expect(skeleton({ loading: true })).toBe(true);
    expect(skeleton(syncing)).toBe(true);
    // Negative arms: an error notice, an unavailable daemon, or a settled
    // page must never be masked by a permanent skeleton.
    // Paired with loading so only the error guard can prevent the skeleton;
    // an error-only arm would be false under either implementation.
    expect(skeleton({ error: true, loading: true })).toBe(false);
    expect(skeleton({ ...syncing, error: true })).toBe(false);
    expect(skeleton({ ...syncing, liveStateAvailable: false })).toBe(false);
    expect(skeleton({ ...syncing, catalogRequestsEnabled: false })).toBe(false);
    expect(skeleton({ hasPage: true, loading: true })).toBe(false);
  });

  it('derives the closed Activity dot from loaded and bounded attention pages', () => {
    expect(
      attention({
        sessions: [makeSession('s1', '/work/a')],
        secondaryActiveSnapshots: freshSnap([
          makeSession('s2', '/work/b', { isWaitingForPermission: true }),
        ]),
      }),
    ).toBe(true);

    // Archived or current completed sessions do not raise the bell dot.
    expect(
      attention({
        sessions: [makeSession('s1', '/work/a')],
        secondaryActiveSnapshots: freshSnap([
          makeSession('s2', '/work/b', {
            isArchived: true,
            isWaitingForPermission: true,
          }),
        ]),
        completedUnreadIds: new Set(['/work/a:s1']),
        isCurrentSession: (s) => s.sessionId === 's1',
      }),
    ).toBe(false);

    expect(
      attention({
        attentionFallbackSessions: [
          makeSession('collapsed', '/work/b', {
            isWaitingForPermission: true,
          }),
        ],
        allowedWorkspaceCwds: new Set(['/work/a', '/work/b']),
      }),
    ).toBe(true);

    // Foreign-workspace rows merged into any loaded or fallback list cannot
    // raise the bell dot for a workspace the sidebar is not displaying.
    const foreign = makeSession('foreign', '/work/other', {
      isWaitingForPermission: true,
    });
    expect(
      attention({
        sessions: [foreign],
        secondaryActiveSnapshots: freshSnap([foreign]),
        attentionFallbackSessions: [foreign],
        allowedWorkspaceCwds: new Set(['/work/a', '/work/b']),
      }),
    ).toBe(false);

    // R5-1: a retained secondary page that predates the visible window must
    // not certify attention; removing the freshness filter turns this red.
    expect(
      attention({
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
      }),
    ).toBe(false);

    // R7-1: a refresh in flight keeps the committed page (loading flipped,
    // page retained), so a provably fresh page must still certify attention.
    // Re-inserting the !snapshot.loading term turns this red.
    expect(
      attention({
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
      }),
    ).toBe(true);

    // R7-2: a page committed before the visible window but live-state-patched
    // since is fresh — the patch stamp, not the commit stamp, certifies it.
    // Reverting to the updatedAt-only gate turns this red.
    expect(
      attention({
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
      }),
    ).toBe(true);

    // R8-4: a retained page committed inside the visible window still shows a
    // wait, but the fresher compatibility fallback reports the same identity
    // resolved. The fallback must win per identity, so the bell stays dark;
    // restoring the page-before-fallback OR turns this red.
    expect(
      attention({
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
      }),
    ).toBe(false);
  });
});
