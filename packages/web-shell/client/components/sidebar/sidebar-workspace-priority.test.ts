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
        '/work/collapsed',
        '/work/alpha',
        '/work/tail',
      ],
      primaryExpanded: true,
      secondaryExpanded: { 'ws-tail': false },
      activeWorkspaceCwds: ['/work/alpha'],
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

    expect(selectSecondaryPinnedWorkspaceCwds(cwds, snapshots, true)).toEqual([
      '/work/b',
      '/work/c',
    ]);
    expect(selectSecondaryPinnedWorkspaceCwds(cwds, snapshots, false)).toEqual(
      cwds,
    );
    expect(
      buildSecondaryPinnedQueries(
        selectSecondaryPinnedWorkspaceCwds(cwds, snapshots, true),
        'default',
      ).map((q) => q.workspaceCwd),
    ).toEqual(['/work/b', '/work/c']);
  });

  it('detects activity attention from already-loaded primary and secondary sessions without extra queries', () => {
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
    expect(
      hasLoadedSidebarActivityAttention({
        sessions: [makeSession('s1', '/work/a')],
        secondaryActiveSessions: [
          makeSession('s2', '/work/b', { isWaitingForPermission: true }),
        ],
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
        secondaryActiveSessions: [
          makeSession('s2', '/work/b', {
            isArchived: true,
            isWaitingForPermission: true,
          }),
        ],
        preferences: basePreferences,
        completedUnreadIds: new Set(['/work/a:s1']),
        getIdentityForSession: getId,
        isCurrentSession: (s) => s.sessionId === 's1',
      }),
    ).toBe(false);
  });
});
