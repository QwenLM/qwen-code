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
import type { SessionSort } from './SessionSortMenu';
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
    organizationEnabled: boolean;
  },
): SessionCatalogQuery[] {
  return workspaceCwds.map((workspaceCwd) => ({
    routeKind: 'qualified',
    workspaceCwd,
    options: {
      pageSize: SESSION_LIST_PAGE_SIZE,
      archiveState: 'active',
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
    },
  }));
}

export function selectSecondaryPinnedWorkspaceCwds(
  secondaryWorkspaceCwds: readonly string[],
  secondaryActiveSnapshots: readonly SessionCatalogSnapshot[],
  liveStateEnabled: boolean,
): string[] {
  if (!liveStateEnabled) return [...secondaryWorkspaceCwds];
  const truncatedCwds: string[] = [];
  for (let i = 0; i < secondaryWorkspaceCwds.length; i += 1) {
    const page = secondaryActiveSnapshots[i]?.page;
    if (page && (page.nextCursor !== undefined || page.truncated === true)) {
      truncatedCwds.push(secondaryWorkspaceCwds[i]!);
    }
  }
  return truncatedCwds;
}

export interface LoadedActivityAttentionInput {
  sessions: readonly DaemonSessionSummary[];
  secondaryActiveSessions: readonly DaemonSessionSummary[];
  preferences: ActivityPreferences;
  completedUnreadIds: ReadonlySet<string>;
  getIdentityForSession: (session: DaemonSessionSummary) => string;
  isCurrentSession: (session: DaemonSessionSummary) => boolean;
}

export function hasLoadedSidebarActivityAttention({
  sessions,
  secondaryActiveSessions,
  preferences,
  completedUnreadIds,
  getIdentityForSession,
  isCurrentSession,
}: LoadedActivityAttentionInput): boolean {
  const seen = new Set<string>();
  const check = (list: readonly DaemonSessionSummary[]): boolean => {
    for (const session of list) {
      if (session.isArchived) continue;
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
  return check(sessions) || check(secondaryActiveSessions);
}
