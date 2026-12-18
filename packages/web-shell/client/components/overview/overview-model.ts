/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionGroupPresetColor,
  DaemonSessionPrInfo,
  DaemonSessionRetryStatus,
  DaemonSessionSummary,
  DaemonStatusReportSession,
} from '@qwen-code/sdk/daemon';
import type { DaemonProductSessionContext } from '../../daemon/session/types';
import { derivePrAttention } from '../../utils/prAttention';

export type SessionCardStatus =
  | 'needsApproval'
  | 'askUserQuestion'
  | 'error'
  | 'running'
  | 'idle';

export type SessionOverviewFilter =
  | 'all'
  | 'attention'
  | 'error'
  | 'running'
  | 'background'
  | 'prAttention'
  | 'prMerged'
  | 'idle';

export const STATUS_FILTERS: readonly SessionOverviewFilter[] = [
  'all',
  'attention',
  'error',
  'running',
  'background',
  'prAttention',
  'prMerged',
  'idle',
];

export type OverviewPrSignalKind =
  | 'conflict'
  | 'failingCi'
  | 'changesRequested'
  | 'unresolvedThreads'
  | 'behind'
  | 'mergeBlocked'
  | 'mergeReady'
  | 'pendingCi'
  | 'merged';

export interface OverviewPrSummary {
  kind: OverviewPrSignalKind;
  prNumber: number;
  prUrl?: string;
  count?: number;
  needsAction: boolean;
  mergedPendingCleanup: boolean;
}

export interface SessionCard {
  sessionId: string;
  label: string;
  status: SessionCardStatus;
  updatedAt?: string;
  color?: DaemonSessionGroupPresetColor | null;
  isCurrent: boolean;
  /** GitHub PRs bound to the session, in binding order (last = latest). */
  prs?: DaemonSessionPrInfo[];
  gitBranch?: string;
  /** The workspace the session lives in. */
  workspaceCwd: string;
  /** Catalog the session came from; 'standalone' has no workspace of its own. */
  sourceType?: string;
  sourceId?: string;
  worktree?: DaemonSessionSummary['worktree'];
  parentSessionId?: string;
  hasActivePrompt: boolean;
  hasRunningBackgroundTasks: boolean;
  pendingPromptCount: number;
  /** True when the session is loaded in daemon memory (holds RAM / ACP slot). */
  isLive: boolean;
  /** Live model-retry backoff state; present only while waiting to retry. */
  retryStatus?: DaemonSessionRetryStatus;
  prSummary?: OverviewPrSummary;
  hasPrNeedsAction: boolean;
  hasPrMergedPendingCleanup: boolean;
}

export function isRetryingCard(
  card: Pick<SessionCard, 'status' | 'retryStatus'>,
): boolean {
  return card.status === 'running' && card.retryStatus !== undefined;
}

export type SessionIdentity = Pick<SessionCard, 'sessionId' | 'workspaceCwd'>;

export function getSessionIdentity(session: SessionIdentity): string {
  return `${session.workspaceCwd}\0${session.sessionId}`;
}

export function sessionCardMatchesMonitorCard(
  card: SessionCard,
  monitorCard: {
    sessionId: string;
    workspaceCwd: string;
    isStandalone: boolean;
  },
): boolean {
  if (card.sessionId !== monitorCard.sessionId) return false;
  const standalone = openSessionContext(card) !== undefined;
  if (standalone !== monitorCard.isStandalone) return false;
  return (
    standalone || (card.workspaceCwd || '') === (monitorCard.workspaceCwd || '')
  );
}

export type SessionCardIndex = ReadonlyMap<string, readonly SessionCard[]>;

export function indexSessionCardsBySessionId(
  cards: readonly SessionCard[],
): SessionCardIndex {
  const index = new Map<string, SessionCard[]>();
  for (const card of cards) {
    const group = index.get(card.sessionId);
    if (group) group.push(card);
    else index.set(card.sessionId, [card]);
  }
  return index;
}

export function findSessionCardForMonitorCard(
  index: SessionCardIndex,
  monitorCard: {
    sessionId: string;
    workspaceCwd: string;
    isStandalone: boolean;
  },
): SessionCard | undefined {
  return index
    .get(monitorCard.sessionId)
    ?.find((card) => sessionCardMatchesMonitorCard(card, monitorCard));
}

export function getWorkspaceScopeKey(
  card: Pick<SessionCard, 'workspaceCwd' | 'sourceType'>,
): string {
  return card.sourceType === 'standalone'
    ? 'standalone'
    : `ws:${card.workspaceCwd}`;
}

export function openSessionContext(
  card: Pick<SessionCard, 'sourceType'>,
): DaemonProductSessionContext | undefined {
  return card.sourceType === 'standalone' ? { kind: 'standalone' } : undefined;
}

export function isCurrentSession(
  session: Pick<SessionCard, 'sessionId' | 'workspaceCwd' | 'sourceType'>,
  currentSessionId: string | undefined,
  currentWorkspaceCwd: string | undefined,
  currentContextKind?: string,
): boolean {
  if (session.sessionId !== currentSessionId) return false;
  if (currentContextKind === 'standalone') {
    return session.sourceType === 'standalone';
  }
  return !currentWorkspaceCwd || session.workspaceCwd === currentWorkspaceCwd;
}

export const STATUS_PRIORITY: Record<SessionCardStatus, number> = {
  needsApproval: 0,
  askUserQuestion: 1,
  error: 2,
  running: 3,
  idle: 4,
};

const PR_SIGNAL_PRIORITY: Record<OverviewPrSignalKind, number> = {
  conflict: 0,
  failingCi: 1,
  changesRequested: 2,
  unresolvedThreads: 3,
  behind: 4,
  mergeBlocked: 5,
  mergeReady: 6,
  pendingCi: 7,
  merged: 8,
};

export function deriveSessionPrSummary(
  sessionId: string,
  prs: readonly DaemonSessionPrInfo[] | undefined,
): {
  prSummary?: OverviewPrSummary;
  hasPrNeedsAction: boolean;
  hasPrMergedPendingCleanup: boolean;
} {
  if (!prs || prs.length === 0) {
    return { hasPrNeedsAction: false, hasPrMergedPendingCleanup: false };
  }

  let hasOpenPr = false;
  let latestMergedPr: DaemonSessionPrInfo | undefined;
  let bestOpenSummary: OverviewPrSummary | undefined;
  let hasPrNeedsAction = false;

  const consider = (candidate: OverviewPrSummary) => {
    if (candidate.needsAction) hasPrNeedsAction = true;
    if (
      !bestOpenSummary ||
      PR_SIGNAL_PRIORITY[candidate.kind] <
        PR_SIGNAL_PRIORITY[bestOpenSummary.kind]
    ) {
      bestOpenSummary = candidate;
    }
  };

  for (const pr of prs) {
    if (pr.state === 'merged') {
      latestMergedPr = pr;
      continue;
    }
    if (pr.state === 'closed') continue;

    hasOpenPr = true;
    const attention = derivePrAttention(sessionId, pr);
    if (attention.hasConflict) {
      consider({
        kind: 'conflict',
        prNumber: pr.number,
        prUrl: pr.url,
        needsAction: true,
        mergedPendingCleanup: false,
      });
    }
    if (attention.hasFailingCi) {
      consider({
        kind: 'failingCi',
        prNumber: pr.number,
        prUrl: pr.url,
        count:
          attention.failingChecksCount > 0
            ? attention.failingChecksCount
            : undefined,
        needsAction: true,
        mergedPendingCleanup: false,
      });
    }
    if (attention.reviewDecision === 'changes_requested') {
      consider({
        kind: 'changesRequested',
        prNumber: pr.number,
        prUrl: pr.url,
        needsAction: true,
        mergedPendingCleanup: false,
      });
    }
    if (attention.unresolvedReviewThreadsCount > 0) {
      consider({
        kind: 'unresolvedThreads',
        prNumber: pr.number,
        prUrl: pr.url,
        count: attention.unresolvedReviewThreadsCount,
        needsAction: true,
        mergedPendingCleanup: false,
      });
    }
    if (attention.isBehind) {
      consider({
        kind: 'behind',
        prNumber: pr.number,
        prUrl: pr.url,
        needsAction: true,
        mergedPendingCleanup: false,
      });
    }
    if (attention.isMergeBlocked) {
      consider({
        kind: 'mergeBlocked',
        prNumber: pr.number,
        prUrl: pr.url,
        needsAction: true,
        mergedPendingCleanup: false,
      });
    }
    if (attention.isMergeReady) {
      consider({
        kind: 'mergeReady',
        prNumber: pr.number,
        prUrl: pr.url,
        needsAction: false,
        mergedPendingCleanup: false,
      });
    }
    if (attention.hasPendingCi) {
      consider({
        kind: 'pendingCi',
        prNumber: pr.number,
        prUrl: pr.url,
        needsAction: false,
        mergedPendingCleanup: false,
      });
    }
  }

  const hasPrMergedPendingCleanup = Boolean(latestMergedPr && !hasOpenPr);
  const prSummary =
    bestOpenSummary ??
    (hasPrMergedPendingCleanup && latestMergedPr
      ? {
          kind: 'merged' as const,
          prNumber: latestMergedPr.number,
          prUrl: latestMergedPr.url,
          needsAction: false,
          mergedPendingCleanup: true,
        }
      : undefined);

  return {
    ...(prSummary ? { prSummary } : {}),
    hasPrNeedsAction,
    hasPrMergedPendingCleanup,
  };
}

export function isSessionLive(
  session: DaemonSessionSummary,
  statusSession?: DaemonStatusReportSession,
): boolean {
  return (
    statusSession !== undefined ||
    (session.clientCount ?? 0) > 0 ||
    session.hasActivePrompt === true ||
    session.activeWorkState !== undefined ||
    typeof session.hasRunningBackgroundTasks === 'boolean'
  );
}

export function isLiveVoiceCard(
  card: Pick<SessionCard, 'sourceType' | 'sourceId'>,
): boolean {
  return (
    card.sourceType === 'qwen-live' ||
    card.sourceId?.startsWith('realtime_voice:') === true
  );
}

export function isCancellableCard(
  card: Pick<SessionCard, 'status' | 'hasActivePrompt'>,
): boolean {
  return (
    card.status === 'running' ||
    card.status === 'needsApproval' ||
    card.status === 'askUserQuestion' ||
    card.hasActivePrompt
  );
}

export function matchesOverviewFilter(
  card: SessionCard,
  filter: SessionOverviewFilter,
): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'attention':
      return (
        card.status === 'needsApproval' ||
        card.status === 'askUserQuestion' ||
        card.status === 'error'
      );
    case 'error':
      return card.status === 'error';
    case 'running':
      return card.status === 'running';
    case 'background':
      return card.hasRunningBackgroundTasks;
    case 'prAttention':
      return card.hasPrNeedsAction;
    case 'prMerged':
      return card.hasPrMergedPendingCleanup;
    case 'idle':
      return card.status === 'idle';
    default:
      return true;
  }
}

export function countOverviewFilters(
  cards: readonly SessionCard[],
): Record<SessionOverviewFilter, number> {
  const counts: Record<SessionOverviewFilter, number> = {
    all: cards.length,
    attention: 0,
    error: 0,
    running: 0,
    background: 0,
    prAttention: 0,
    prMerged: 0,
    idle: 0,
  };
  for (const card of cards) {
    for (const filter of STATUS_FILTERS) {
      if (filter !== 'all' && matchesOverviewFilter(card, filter)) {
        counts[filter] += 1;
      }
    }
  }
  return counts;
}

export function deriveSessionCards(
  sessions: DaemonSessionSummary[],
  currentSessionId: string | undefined,
  statusSessions: DaemonStatusReportSession[] = [],
  currentWorkspaceCwd?: string,
  currentContextKind?: string,
): SessionCard[] {
  const statusByIdentity = new Map(
    statusSessions.map((session) => [getSessionIdentity(session), session]),
  );
  const cards = sessions.map((session): SessionCard => {
    const statusSession = statusByIdentity.get(getSessionIdentity(session));
    const needsApproval =
      session.isWaitingForPermission === true ||
      (statusSession?.pendingPermissionCount ?? 0) > 0;
    const askUserQuestion =
      !needsApproval && session.isWaitingForUserQuestion === true;
    const hasTurnError =
      !needsApproval && !askUserQuestion && session.hasTurnError === true;
    // Additive, not `??`: the persisted catalog projection pins an explicit
    // `hasActivePrompt: false`, so a nullish fallback could never let a fresher
    // status report upgrade a stale summary (same reason `needsApproval` ORs).
    const hasActivePrompt =
      session.hasActivePrompt === true ||
      statusSession?.hasActivePrompt === true;
    const isRunning =
      !needsApproval &&
      !askUserQuestion &&
      !hasTurnError &&
      (hasActivePrompt || session.activeWorkState === 'active');
    const status: SessionCardStatus = needsApproval
      ? 'needsApproval'
      : askUserQuestion
        ? 'askUserQuestion'
        : hasTurnError
          ? 'error'
          : isRunning
            ? 'running'
            : 'idle';
    const rawPending =
      session.pendingPromptCount ?? statusSession?.pendingPromptCount ?? 0;
    const pendingPromptCount =
      Number.isFinite(rawPending) && rawPending > 0
        ? Math.floor(rawPending)
        : 0;
    const prDerived = deriveSessionPrSummary(session.sessionId, session.prs);
    return {
      sessionId: session.sessionId,
      label: session.displayName?.trim() || session.sessionId.slice(0, 8),
      status,
      updatedAt: session.updatedAt || session.createdAt,
      color: session.color,
      isCurrent: isCurrentSession(
        session,
        currentSessionId,
        currentWorkspaceCwd,
        currentContextKind,
      ),
      prs: session.prs,
      gitBranch:
        session.worktree?.branch ||
        session.worktree?.slug ||
        session.branch?.name,
      workspaceCwd: session.workspaceCwd,
      sourceType: session.sourceType,
      ...(session.sourceId ? { sourceId: session.sourceId } : {}),
      ...(session.worktree ? { worktree: session.worktree } : {}),
      ...(session.parentSessionId
        ? { parentSessionId: session.parentSessionId }
        : {}),
      hasActivePrompt,
      hasRunningBackgroundTasks: session.hasRunningBackgroundTasks === true,
      pendingPromptCount,
      isLive: isSessionLive(session, statusSession),
      ...(session.retryStatus ? { retryStatus: session.retryStatus } : {}),
      ...prDerived,
    };
  });
  cards.sort((a, b) => {
    const byStatus = STATUS_PRIORITY[a.status] - STATUS_PRIORITY[b.status];
    if (byStatus !== 0) return byStatus;
    return (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '');
  });
  return cards;
}

export interface OverviewChildAggregate {
  total: number;
  attention: number;
  error: number;
  running: number;
  background: number;
  prAttention: number;
}

export interface OverviewDisplayRow {
  card: SessionCard;
  depth: number;
  isGroupParent: boolean;
  isExpanded: boolean;
  childAggregate?: OverviewChildAggregate;
  groupMembers?: SessionCard[];
  isOrphanChild: boolean;
}

function createEmptyAggregate(): OverviewChildAggregate {
  return {
    total: 0,
    attention: 0,
    error: 0,
    running: 0,
    background: 0,
    prAttention: 0,
  };
}

function accumulateAggregate(
  aggregate: OverviewChildAggregate,
  card: SessionCard,
): void {
  aggregate.total += 1;
  if (card.status === 'needsApproval' || card.status === 'askUserQuestion') {
    aggregate.attention += 1;
  } else if (card.status === 'error') {
    aggregate.error += 1;
  } else if (card.status === 'running') {
    aggregate.running += 1;
  }
  if (card.hasRunningBackgroundTasks) aggregate.background += 1;
  if (card.hasPrNeedsAction) aggregate.prAttention += 1;
}

function scopedParentLookupKey(scopeKey: string, sessionId: string): string {
  return `${scopeKey}\0${sessionId}`;
}

function compareCardsByTime(
  a: Pick<SessionCard, 'updatedAt'>,
  b: Pick<SessionCard, 'updatedAt'>,
  sortByTime: 'asc' | 'desc',
): number {
  const aTime = a.updatedAt ?? '';
  const bTime = b.updatedAt ?? '';
  return sortByTime === 'asc'
    ? aTime.localeCompare(bTime)
    : bTime.localeCompare(aTime);
}

export function buildOverviewDisplayRows(
  cards: readonly SessionCard[],
  options: {
    groupByParent: boolean;
    expandedParentIds: ReadonlySet<string>;
    sortByTime?: 'asc' | 'desc';
  },
): OverviewDisplayRow[] {
  const { groupByParent, expandedParentIds, sortByTime } = options;
  if (!groupByParent) {
    const ordered = sortByTime
      ? [...cards].sort((a, b) => compareCardsByTime(a, b, sortByTime))
      : cards;
    return ordered.map((card) => ({
      card,
      depth: 0,
      isGroupParent: false,
      isExpanded: false,
      isOrphanChild: false,
    }));
  }

  const byScopedId = new Map<string, SessionCard>();
  for (const card of cards) {
    const key = scopedParentLookupKey(
      getWorkspaceScopeKey(card),
      card.sessionId,
    );
    if (!byScopedId.has(key)) {
      byScopedId.set(key, card);
    }
  }

  // Resolve each card's visible root ancestor within the same workspace scope,
  // guarding against malformed self/mutual parent cycles.
  const rootByIdentity = new Map<string, SessionCard>();
  const depthByIdentity = new Map<string, number>();

  for (const card of cards) {
    const identity = getSessionIdentity(card);
    if (!card.parentSessionId) {
      rootByIdentity.set(identity, card);
      depthByIdentity.set(identity, 0);
      continue;
    }
    const scopeKey = getWorkspaceScopeKey(card);
    const visited = new Set<string>([card.sessionId]);
    const path: SessionCard[] = [card];
    let cursor = card;
    let cycleDetected = false;
    while (cursor.parentSessionId) {
      if (visited.has(cursor.parentSessionId)) {
        cycleDetected = true;
        break;
      }
      const parent = byScopedId.get(
        scopedParentLookupKey(scopeKey, cursor.parentSessionId),
      );
      if (!parent) break;
      visited.add(parent.sessionId);
      path.push(parent);
      cursor = parent;
    }
    if (cycleDetected) {
      const cycleStartIdx = path.findIndex(
        (node) => node.sessionId === cursor.parentSessionId,
      );
      const cycleNodes = cycleStartIdx >= 0 ? path.slice(cycleStartIdx) : path;
      let canonical = cycleNodes[0]!;
      for (const node of cycleNodes) {
        if (node.sessionId < canonical.sessionId) canonical = node;
      }
      rootByIdentity.set(identity, canonical);
      depthByIdentity.set(identity, canonical === card ? 0 : 1);
    } else {
      rootByIdentity.set(identity, cursor);
      depthByIdentity.set(identity, path.length - 1);
    }
  }

  const roots: SessionCard[] = [];
  const childrenByRoot = new Map<string, SessionCard[]>();

  for (const card of cards) {
    const identity = getSessionIdentity(card);
    const root = rootByIdentity.get(identity) ?? card;
    const rootIdentity = getSessionIdentity(root);
    if (rootIdentity === identity) {
      roots.push(card);
    } else {
      const bucket = childrenByRoot.get(rootIdentity);
      if (bucket) {
        bucket.push(card);
      } else {
        childrenByRoot.set(rootIdentity, [card]);
      }
    }
  }

  const groupMinPriority = new Map<string, number>();
  const groupLatestUpdated = new Map<string, string>();
  const aggregates = new Map<string, OverviewChildAggregate>();

  for (const root of roots) {
    const rootIdentity = getSessionIdentity(root);
    const children = childrenByRoot.get(rootIdentity) ?? [];
    let minPriority = STATUS_PRIORITY[root.status];
    let latestUpdated = root.updatedAt ?? '';
    if (children.length > 0) {
      const aggregate = createEmptyAggregate();
      for (const child of children) {
        accumulateAggregate(aggregate, child);
        const childPriority = STATUS_PRIORITY[child.status];
        if (childPriority < minPriority) minPriority = childPriority;
        if ((child.updatedAt ?? '') > latestUpdated) {
          latestUpdated = child.updatedAt ?? '';
        }
      }
      aggregates.set(rootIdentity, aggregate);
    }
    groupMinPriority.set(rootIdentity, minPriority);
    groupLatestUpdated.set(rootIdentity, latestUpdated);
  }

  const orderedRoots = [...roots].sort((a, b) => {
    const aId = getSessionIdentity(a);
    const bId = getSessionIdentity(b);
    if (sortByTime) {
      const cmp = compareCardsByTime(a, b, sortByTime);
      if (cmp !== 0) return cmp;
    } else {
      const byPriority =
        (groupMinPriority.get(aId) ?? STATUS_PRIORITY[a.status]) -
        (groupMinPriority.get(bId) ?? STATUS_PRIORITY[b.status]);
      if (byPriority !== 0) return byPriority;
      const byGroupTime = (groupLatestUpdated.get(bId) ?? '').localeCompare(
        groupLatestUpdated.get(aId) ?? '',
      );
      if (byGroupTime !== 0) return byGroupTime;
    }
    return a.sessionId.localeCompare(b.sessionId);
  });

  const rows: OverviewDisplayRow[] = [];
  for (const root of orderedRoots) {
    const rootIdentity = getSessionIdentity(root);
    const children = childrenByRoot.get(rootIdentity) ?? [];
    const isGroupParent = children.length > 0;
    const isExpanded = isGroupParent && expandedParentIds.has(rootIdentity);
    rows.push({
      card: root,
      depth: 0,
      isGroupParent,
      isExpanded,
      ...(isGroupParent
        ? {
            childAggregate: aggregates.get(rootIdentity),
            groupMembers: [root, ...children],
          }
        : {}),
      isOrphanChild: !isGroupParent && Boolean(root.parentSessionId),
    });
    if (isExpanded) {
      const orderedChildren = [...children].sort((a, b) => {
        if (sortByTime) {
          return compareCardsByTime(a, b, sortByTime);
        }
        const byStatus = STATUS_PRIORITY[a.status] - STATUS_PRIORITY[b.status];
        if (byStatus !== 0) return byStatus;
        return (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '');
      });
      for (const child of orderedChildren) {
        const childIdentity = getSessionIdentity(child);
        rows.push({
          card: child,
          depth: Math.min(depthByIdentity.get(childIdentity) ?? 1, 2),
          isGroupParent: false,
          isExpanded: false,
          isOrphanChild: false,
        });
      }
    }
  }
  return rows;
}

const GROUP_BY_PARENT_STORAGE_KEY =
  'qwen-web-shell-session-overview-group-by-parent';

export function readGroupByParentPreference(): boolean {
  try {
    return window.localStorage.getItem(GROUP_BY_PARENT_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeGroupByParentPreference(enabled: boolean): void {
  try {
    window.localStorage.setItem(
      GROUP_BY_PARENT_STORAGE_KEY,
      enabled ? '1' : '0',
    );
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}
