/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import type {
  SessionCatalogQuery,
  SessionCatalogSnapshot,
} from '../../session-catalog/session-catalog-store';
import { SESSION_LIST_PAGE_SIZE } from '../../constants/sessions';
import type { SessionSort } from './session-display-options';
import {
  activityNeedsAttention,
  isActivityEligible,
  type ActivityPreferences,
} from './activity-model';
import { readWorkspaceExpanded } from './workspaceExpansion';
import { orderWorkspaces } from './workspaceOrder';

export interface PrioritizeLiveStateWorkspacesInput {
  workspaces: readonly DaemonWorkspaceCapability[];
  eligibleCwds: ReadonlySet<string>;
  workspaceOrder: readonly string[];
  primaryExpanded: boolean;
  secondaryExpanded: Readonly<Record<string, boolean>>;
  activeWorkspaceCwds: ReadonlyArray<string | undefined>;
}

export interface PrioritizedLiveStateWorkspaces {
  workspaceCwds: string[];
  expandedWorkspaceCwds: string[];
}

export function orderLiveStateWorkspaceCwds({
  workspaces,
  eligibleCwds,
  workspaceOrder,
  primaryExpanded,
  secondaryExpanded,
  activeWorkspaceCwds,
}: PrioritizeLiveStateWorkspacesInput): PrioritizedLiveStateWorkspaces {
  const ordered = orderWorkspaces(workspaces, workspaceOrder);
  const activeSet = new Set(
    activeWorkspaceCwds.filter(
      (cwd): cwd is string => typeof cwd === 'string' && cwd.length > 0,
    ),
  );
  const expandedActive: string[] = [];
  const expandedOther: string[] = [];
  const collapsedActive: string[] = [];
  const collapsedOther: string[] = [];

  for (const entry of ordered) {
    if (!entry.cwd || !eligibleCwds.has(entry.cwd)) continue;
    const expanded = entry.primary
      ? primaryExpanded
      : (secondaryExpanded[entry.id] ?? readWorkspaceExpanded(entry.id));
    const isActive = activeSet.has(entry.cwd);
    if (expanded) {
      if (isActive) expandedActive.push(entry.cwd);
      else expandedOther.push(entry.cwd);
    } else if (isActive) {
      collapsedActive.push(entry.cwd);
    } else {
      collapsedOther.push(entry.cwd);
    }
  }

  const expandedWorkspaceCwds = [...expandedActive, ...expandedOther];
  return {
    workspaceCwds: [
      ...expandedWorkspaceCwds,
      ...collapsedActive,
      ...collapsedOther,
    ],
    expandedWorkspaceCwds,
  };
}

type CatalogSourceType = SessionCatalogQuery['options']['sourceType'];

export function buildSecondaryActiveQueries(
  workspaceCwds: readonly string[],
  options: {
    sortBy?: SessionSort;
    sourceType?: CatalogSourceType;
    groupByParent?: boolean;
    organizationEnabled: boolean;
  },
): SessionCatalogQuery[] {
  return workspaceCwds.map((workspaceCwd) => ({
    routeKind: 'qualified',
    workspaceCwd,
    options: {
      pageSize: SESSION_LIST_PAGE_SIZE,
      archiveState: 'active',
      ...(options.groupByParent ? { groupByParent: true } : {}),
      ...(options.sortBy !== undefined ? { sortBy: options.sortBy } : {}),
      ...(options.sourceType ? { sourceType: options.sourceType } : {}),
      ...(options.organizationEnabled
        ? { view: 'organized' as const, group: 'all' }
        : {}),
    },
  }));
}

export function buildSecondaryPinnedQueries(
  workspaceCwds: readonly string[],
  sourceType?: CatalogSourceType,
  options?: { groupByParent?: boolean; sortBy?: SessionSort },
): SessionCatalogQuery[] {
  return workspaceCwds.map((workspaceCwd) => ({
    routeKind: 'qualified',
    workspaceCwd,
    options: {
      pageSize: SESSION_LIST_PAGE_SIZE,
      archiveState: 'active',
      ...(sourceType ? { sourceType } : {}),
      view: 'organized',
      group: 'pinned',
      ...(options?.groupByParent ? { groupByParent: true } : {}),
      ...(options?.sortBy !== undefined ? { sortBy: options.sortBy } : {}),
    },
  }));
}

/**
 * Snapshots are positional against *their own* queries, never against a
 * separately ordered workspace list, so the owning cwd is read off the query.
 *
 * Coverage is decided per workspace: a sidebar that also lists a workspace
 * live-state cannot cover (Live Conversations, an untrusted entry) must still
 * dedupe the covered ones instead of falling back for the whole list.
 */
export function selectSecondaryPinnedWorkspaceCwds(
  activeQueries: readonly SessionCatalogQuery[],
  activeSnapshots: readonly SessionCatalogSnapshot[],
  liveStateWorkspaceCwds: ReadonlySet<string>,
): string[] {
  const cwds: string[] = [];
  activeQueries.forEach((query, index) => {
    if (!liveStateWorkspaceCwds.has(query.workspaceCwd)) {
      cwds.push(query.workspaceCwd);
      return;
    }
    const snapshot = activeSnapshots[index];
    const page = snapshot?.page;
    // A failed active page cannot carry the workspace's pins, so fall back to
    // its own pinned page. A page that is merely still loading must not arm
    // one, or every workspace would fetch pinned on the first paint.
    if (
      snapshot?.error ||
      (page && (page.nextCursor !== undefined || page.truncated === true))
    ) {
      cwds.push(query.workspaceCwd);
    }
  });
  return cwds;
}

export function shouldLoadPrimaryPinnedFallback({
  loadPinnedSessions,
  includePrimaryWorkspaceSessions,
  liveStateEnabled,
  nextCursor,
  truncated,
  error,
}: {
  loadPinnedSessions: boolean;
  includePrimaryWorkspaceSessions: boolean;
  liveStateEnabled: boolean;
  nextCursor: string | undefined;
  truncated: boolean | undefined;
  error: boolean | undefined;
}): boolean {
  if (!loadPinnedSessions || !includePrimaryWorkspaceSessions) return false;
  if (!liveStateEnabled) return true;
  // Same contract as the secondary selector: a failed active page cannot
  // carry the workspace pins, so the pinned page must still be reachable.
  if (error) return true;
  return Boolean(nextCursor) || truncated === true;
}

export function shouldShowWorkspaceSessionsSkeleton({
  hasPage,
  error,
  loading,
  liveStateEnabled,
  liveStateAvailable,
  catalogRequestsEnabled,
}: {
  hasPage: boolean;
  error: boolean;
  loading: boolean;
  liveStateEnabled: boolean;
  liveStateAvailable: boolean;
  catalogRequestsEnabled: boolean;
}): boolean {
  // An error or an empty-state notice must never be masked by a permanent
  // skeleton; awaiting a live-state sync only counts while it is reachable.
  if (hasPage || error) return false;
  return (
    loading ||
    (liveStateEnabled && liveStateAvailable && catalogRequestsEnabled)
  );
}

export interface LoadedActivityAttentionInput {
  sessions: readonly DaemonSessionSummary[];
  secondaryActiveSnapshots: readonly SessionCatalogSnapshot[];
  visibleSince: number;
  attentionFallbackSessions?: readonly DaemonSessionSummary[];
  allowedWorkspaceCwds?: ReadonlySet<string>;
  preferences: ActivityPreferences;
  completedUnreadIds: ReadonlySet<string>;
  getIdentityForSession: (session: DaemonSessionSummary) => string;
  isCurrentSession: (session: DaemonSessionSummary) => boolean;
}

/**
 * Retained secondary pages are not refetched while the surface is visible, so
 * a page committed before the current visible window is stale. A page is fresh
 * once it has been committed OR live-state-patched at/after visibleSince: the
 * live-state pump patches volatile permission/error state in place without
 * advancing the commit stamp, and a refresh in flight keeps the committed page
 * (loading alone is not staleness). A resolved prompt on a pre-visible page
 * therefore cannot keep the closed-Activity dot lit.
 */
export function freshSecondaryAttentionSessions(
  snapshots: readonly SessionCatalogSnapshot[],
  visibleSince: number,
): DaemonSessionSummary[] {
  return snapshots
    .filter(
      (snapshot) =>
        !snapshot.error &&
        Math.max(snapshot.updatedAt ?? 0, snapshot.liveStateAppliedAt ?? 0) >=
          visibleSince,
    )
    .flatMap((snapshot) => snapshot.page?.sessions ?? []);
}

export function hasLoadedSidebarActivityAttention({
  sessions,
  secondaryActiveSnapshots,
  visibleSince,
  attentionFallbackSessions = [],
  allowedWorkspaceCwds,
  preferences,
  completedUnreadIds,
  getIdentityForSession,
  isCurrentSession,
}: LoadedActivityAttentionInput): boolean {
  const secondaryActiveSessions = freshSecondaryAttentionSessions(
    secondaryActiveSnapshots,
    visibleSince,
  );
  const seen = new Set<string>();
  const check = (list: readonly DaemonSessionSummary[]): boolean => {
    for (const session of list) {
      if (session.isArchived) continue;
      if (
        allowedWorkspaceCwds !== undefined &&
        (!session.workspaceCwd ||
          !allowedWorkspaceCwds.has(session.workspaceCwd))
      ) {
        continue;
      }
      const identity = getIdentityForSession(session);
      if (seen.has(identity)) continue;
      seen.add(identity);
      const entry = {
        key: `${session.workspaceCwd ?? ''}\0${session.sessionId}`,
        session,
        unread: !isCurrentSession(session) && completedUnreadIds.has(identity),
      };
      if (
        isActivityEligible(entry, preferences) &&
        activityNeedsAttention(entry)
      ) {
        return true;
      }
    }
    return false;
  };
  // The compatibility fallback is the freshest attention source (polled root
  // plus pins); check it first so its per-identity state wins over a retained
  // page that still shows a since-resolved wait. `seen` then suppresses the
  // stale row for any identity the fallback already covered, instead of OR-ing
  // a stale waiting page into a lit bell.
  return (
    check(attentionFallbackSessions) ||
    check(secondaryActiveSessions) ||
    check(sessions)
  );
}
