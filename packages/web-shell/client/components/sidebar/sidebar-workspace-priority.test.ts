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
const makeWorkspace = (
  id: string,
  cwd: string,
  primary = false,
): DaemonWorkspaceCapability => ({
  id,
  cwd,
  primary,
  trusted: true,
  removable: !primary,
});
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
const waiting = (id: string, cwd: string) =>
  makeSession(id, cwd, { isWaitingForPermission: true });
const getId = (s: DaemonSessionSummary) => `${s.workspaceCwd}:${s.sessionId}`;
const freshSnap = (
  sessions: DaemonSessionSummary[],
  extra: Partial<SessionCatalogSnapshot> = {},
) => [
  {
    loading: false,
    stale: false,
    updatedAt: Date.now(),
    page: { sessions },
    ...extra,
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
const queriesFor = (...cwds: string[]) =>
  buildSecondaryActiveQueries(cwds, QUERY_OPTIONS);
const expectAttention = (
  expected: boolean,
  overrides: Partial<Parameters<typeof hasLoadedSidebarActivityAttention>[0]>,
) => expect(attention(overrides)).toBe(expected);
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
  it('forwards groupByParent only when enabled and matches the grouped WorkspaceSection query key', () => {
    const [grouped] = buildSecondaryActiveQueries(['/work/qwen-code'], {
      ...QUERY_OPTIONS,
      sourceType: 'default',
      groupByParent: true,
    });
    const [ungrouped] = buildSecondaryActiveQueries(['/work/qwen-code'], {
      ...QUERY_OPTIONS,
      sourceType: 'default',
    });
    const [explicitFalse] = buildSecondaryActiveQueries(['/work/qwen-code'], {
      ...QUERY_OPTIONS,
      sourceType: 'default',
      groupByParent: false,
    });
    expect(grouped!.options.groupByParent).toBe(true);
    expect(ungrouped!.options).not.toHaveProperty('groupByParent');
    expect(explicitFalse!.options).not.toHaveProperty('groupByParent');
    const groupedSectionQuery: SessionCatalogQuery = {
      routeKind: 'qualified',
      workspaceCwd: '/work/qwen-code',
      options: {
        pageSize: SESSION_LIST_PAGE_SIZE,
        archiveState: 'active',
        groupByParent: true,
        sortBy: 'recencyAt',
        sourceType: 'default',
        view: 'organized',
        group: 'all',
      },
    };
    expect(getSessionCatalogQueryKey(grouped!)).toBe(
      getSessionCatalogQueryKey(groupedSectionQuery),
    );
  });
  it('omits secondary pinned queries on live-state daemons unless the active page is truncated', () => {
    const cwds = ['/work/a', '/work/b', '/work/c', '/work/d'];
    const queries = queriesFor(...cwds);
    const snapshots: SessionCatalogSnapshot[] = [
      emptySnapshot(),
      emptySnapshot({ nextCursor: 'cursor-2' }),
      emptySnapshot({ truncated: true }),
      { loading: true, stale: true, page: undefined },
    ];
    const selected = selectSecondaryPinnedWorkspaceCwds(
      queries,
      snapshots,
      new Set(cwds),
    );
    expect(selected).toEqual(['/work/b', '/work/c']);
    expect(
      selectSecondaryPinnedWorkspaceCwds(queries, snapshots, new Set()),
    ).toEqual(cwds);
    expect(
      buildSecondaryPinnedQueries(selected, 'default').map(
        (q) => q.workspaceCwd,
      ),
    ).toEqual(['/work/b', '/work/c']);
    expect(
      buildSecondaryPinnedQueries(selected, 'default', {
        groupByParent: true,
        sortBy: 'recencyAt',
      }).map((q) => q.options),
    ).toEqual([
      expect.objectContaining({ groupByParent: true, sortBy: 'recencyAt' }),
      expect.objectContaining({ groupByParent: true, sortBy: 'recencyAt' }),
    ]);
  });
  it('attributes a truncated page to its own query cwd when the query order differs from the workspace list', () => {
    // Only the middle workspace is truncated and query order differs from workspace order.
    const cwds = ['/work/z', '/work/m', '/work/a'];
    const queries = queriesFor(...cwds);
    const snapshots = [
      emptySnapshot(),
      emptySnapshot({ nextCursor: 'more' }),
      emptySnapshot(),
    ];
    const covered = new Set(cwds);
    expect(
      selectSecondaryPinnedWorkspaceCwds(queries, snapshots, covered),
    ).toEqual(['/work/m']);
    // Negative control: no truncated page subscribes nothing.
    expect(
      selectSecondaryPinnedWorkspaceCwds(
        queries,
        snapshots.map(() => emptySnapshot()),
        covered,
      ),
    ).toEqual([]);
  });
  it('skips workspaces whose snapshot has not arrived instead of shifting later pages onto them', () => {
    const queries = queriesFor('/work/a', '/work/b', '/work/c');
    const covered = new Set(['/work/a', '/work/b', '/work/c']);
    // A short snapshot array must not credit index 1 to a missing workspace.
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
    const queries = queriesFor('/work/a', '/work/b');
    const covered = new Set(['/work/a', '/work/b']);
    const failed: SessionCatalogSnapshot[] = [
      { loading: false, stale: true, error: new Error('unavailable') },
      emptySnapshot(),
    ];
    expect(
      selectSecondaryPinnedWorkspaceCwds(queries, failed, covered),
    ).toEqual(['/work/a']);
    // Negative control: a merely loading page must not arm a pinned fetch.
    expect(
      selectSecondaryPinnedWorkspaceCwds(
        queries,
        [{ loading: true, stale: false }, emptySnapshot()],
        covered,
      ),
    ).toEqual([]);
  });
  it('keeps deduping covered workspaces when one listed workspace is outside live-state coverage', () => {
    // Uncovered Live Conversations must not disable dedupe for covered workspaces.
    const queries = queriesFor('/work/a', '/conversations', '/work/c');
    const snapshots = [
      emptySnapshot(),
      emptySnapshot(),
      emptySnapshot({ nextCursor: 'more' }),
    ];
    const covered = new Set(['/work/a', '/work/c']);
    expect(
      selectSecondaryPinnedWorkspaceCwds(queries, snapshots, covered),
    ).toEqual(['/conversations', '/work/c']);
    // Negative control: full coverage with no truncation subscribes nothing.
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
    // Untruncated live-state primary needs no pinned fallback.
    expect(pinnedFallback({ liveStateEnabled: true })).toBe(false);
    // Truncated / errored / legacy arms must keep beyond-page-1 pins reachable.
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
    // Hidden Pinned section still suppresses every arm.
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
    // Errors, unavailable daemons and settled pages must never show a skeleton.
    expect(skeleton({ error: true, loading: true })).toBe(false);
    expect(skeleton({ ...syncing, error: true })).toBe(false);
    expect(skeleton({ ...syncing, liveStateAvailable: false })).toBe(false);
    expect(skeleton({ ...syncing, catalogRequestsEnabled: false })).toBe(false);
    expect(skeleton({ hasPage: true, loading: true })).toBe(false);
  });
  it('derives the closed Activity dot from loaded and bounded attention pages', () => {
    expectAttention(true, {
      sessions: [makeSession('s1', '/work/a')],
      secondaryActiveSnapshots: freshSnap([waiting('s2', '/work/b')]),
    });
    // Archived or current completed sessions do not raise the dot.
    expectAttention(false, {
      sessions: [makeSession('s1', '/work/a')],
      secondaryActiveSnapshots: freshSnap([
        makeSession('s2', '/work/b', {
          isArchived: true,
          isWaitingForPermission: true,
        }),
      ]),
      completedUnreadIds: new Set(['/work/a:s1']),
      isCurrentSession: (s) => s.sessionId === 's1',
    });
    expectAttention(true, {
      attentionFallbackSessions: [waiting('collapsed', '/work/b')],
      allowedWorkspaceCwds: new Set(['/work/a', '/work/b']),
    });
    // Foreign-workspace rows cannot raise the dot for a hidden workspace.
    const foreign = waiting('foreign', '/work/other');
    expectAttention(false, {
      sessions: [foreign],
      secondaryActiveSnapshots: freshSnap([foreign]),
      attentionFallbackSessions: [foreign],
      allowedWorkspaceCwds: new Set(['/work/a', '/work/b']),
    });
    // R5-1: a pre-visible retained page must not certify attention.
    expectAttention(false, {
      secondaryActiveSnapshots: freshSnap([waiting('stale', '/work/b')], {
        updatedAt: 1000,
      }),
      visibleSince: 2000,
    });
    // R7-1: a fresh page mid-refresh still certifies attention.
    expectAttention(true, {
      secondaryActiveSnapshots: freshSnap([waiting('refreshing', '/work/b')], {
        loading: true,
        stale: true,
      }),
    });
    // R7-2: the live-state patch stamp, not the commit stamp, certifies freshness.
    expectAttention(true, {
      secondaryActiveSnapshots: freshSnap([waiting('patched', '/work/b')], {
        updatedAt: 1000,
        liveStateAppliedAt: 3000,
      }),
      visibleSince: 2000,
    });
    // R8-4: the fresher fallback wins per identity over a retained wait.
    expectAttention(false, {
      secondaryActiveSnapshots: freshSnap([waiting('shared', '/work/b')], {
        updatedAt: 3000,
      }),
      visibleSince: 2000,
      attentionFallbackSessions: [
        makeSession('shared', '/work/b', { isWaitingForPermission: false }),
      ],
      allowedWorkspaceCwds: new Set(['/work/b']),
    });
  });
});
