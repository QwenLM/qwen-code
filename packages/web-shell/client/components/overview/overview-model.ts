/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionGroupPresetColor,
  DaemonSessionPrActivity,
  DaemonSessionPrInfo,
  DaemonSessionRetryStatus,
  DaemonSessionSummary,
  DaemonStatusReportSession,
} from '@qwen-code/sdk/daemon';
import type { DaemonProductSessionContext } from '../../daemon/session/types';
import { derivePrAttention } from '../../utils/prAttention';
import type { SessionStackInfo } from '../sidebar/session-stack';
import { deriveSidebarStacks } from '../sidebar/session-stack-map';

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
  | 'failingVerification'
  | 'changesRequested'
  | 'unresolvedThreads'
  | 'behind'
  | 'mergeBlocked'
  | 'mergeReady'
  | 'pendingCi'
  | 'merged';

export type OverviewPrSubFilter =
  | 'all'
  | 'conflict'
  | 'failingCi'
  | 'failingVerification'
  | 'review'
  | 'mergeReady';

export const PR_SUB_FILTERS: readonly OverviewPrSubFilter[] = [
  'all',
  'conflict',
  'failingCi',
  'failingVerification',
  'review',
  'mergeReady',
];

export interface OverviewPrSummary {
  kind: OverviewPrSignalKind;
  prNumber: number;
  prUrl?: string;
  headSha?: string;
  attentionKeys?: readonly string[];
  attentionReasons?: NonNullable<
    DaemonSessionPrActivity['inboxAttention']
  >['reasons'];
  attentionComplete?: boolean;
  count?: number;
  needsAction: boolean;
  mergedPendingCleanup: boolean;
}

export interface SessionStackImpact {
  /** Upstream stack members with an active blocker (transitive; merged excluded). */
  blockedUpstreamCount: number;
  /** Downstream stack members (transitive; merged excluded). */
  downstreamCount: number;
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
  /** Derived from the full session set before any overview filter runs. */
  stack?: SessionStackInfo;
  /** Stack-wide blocker/downstream counts derived from the full card set. */
  stackImpact?: SessionStackImpact;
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

export function isStackDeliveryPr(pr: DaemonSessionPrInfo): boolean {
  return pr.source !== 'review' && pr.role !== 'review' && pr.role !== 'verify';
}

export function getStackMemberLabel(
  card: SessionCard | undefined,
  sessionId: string,
): string {
  const prs = card?.prs;
  if (prs) {
    for (let i = prs.length - 1; i >= 0; i -= 1) {
      const pr = prs[i]!;
      if (!isStackDeliveryPr(pr)) continue;
      return `#${pr.number}`;
    }
  }
  return card?.label || sessionId.slice(0, 8);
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
  failingVerification: 2,
  changesRequested: 3,
  unresolvedThreads: 4,
  behind: 5,
  mergeBlocked: 6,
  mergeReady: 7,
  pendingCi: 8,
  merged: 9,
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

  const attentionRank = (summary: OverviewPrSummary) => {
    if (!summary.needsAction) return 3;
    const reasons = summary.attentionReasons;
    if (!reasons || reasons.some((r) => r.state === 'action')) return 0;
    return reasons.some((r) => r.state === 'unknown') ? 1 : 2;
  };
  const consider = (candidate: OverviewPrSummary) => {
    if (candidate.needsAction) hasPrNeedsAction = true;
    if (
      !bestOpenSummary ||
      attentionRank(candidate) < attentionRank(bestOpenSummary) ||
      (attentionRank(candidate) === attentionRank(bestOpenSummary) &&
        PR_SIGNAL_PRIORITY[candidate.kind] <
          PR_SIGNAL_PRIORITY[bestOpenSummary.kind])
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
    const inboxAttention = pr.activity?.inboxAttention;
    const attentionKeys = inboxAttention?.reasons
      .filter((reason) => reason.state === 'action')
      .map((reason) => `${reason.kind}:${reason.key}`)
      .sort();
    const prBase = {
      prNumber: pr.number,
      prUrl: pr.url,
      ...(pr.activity?.headSha ? { headSha: pr.activity.headSha } : {}),
      ...(attentionKeys && attentionKeys.length > 0 ? { attentionKeys } : {}),
      ...(inboxAttention ? { attentionComplete: inboxAttention.complete } : {}),
      ...(inboxAttention ? { attentionReasons: inboxAttention.reasons } : {}),
    };
    if (attention.hasConflict) {
      consider({
        kind: 'conflict',
        ...prBase,
        needsAction: true,
        mergedPendingCleanup: false,
      });
    }
    if (attention.hasFailingCi) {
      consider({
        kind: 'failingCi',
        ...prBase,
        count:
          attention.failingChecksCount > 0
            ? attention.failingChecksCount
            : undefined,
        needsAction: true,
        mergedPendingCleanup: false,
      });
    }
    if (attention.hasFailingVerification) {
      consider({
        kind: 'failingVerification',
        ...prBase,
        needsAction: true,
        mergedPendingCleanup: false,
      });
    }
    if (attention.reviewDecision === 'changes_requested') {
      consider({
        kind: 'changesRequested',
        ...prBase,
        needsAction: true,
        mergedPendingCleanup: false,
      });
    }
    if (attention.unresolvedReviewThreadsCount > 0) {
      consider({
        kind: 'unresolvedThreads',
        ...prBase,
        count: attention.unresolvedReviewThreadsCount,
        needsAction: true,
        mergedPendingCleanup: false,
      });
    }
    if (attention.isBehind) {
      consider({
        kind: 'behind',
        ...prBase,
        needsAction: true,
        mergedPendingCleanup: false,
      });
    }
    if (attention.isMergeBlocked) {
      consider({
        kind: 'mergeBlocked',
        ...prBase,
        needsAction: true,
        mergedPendingCleanup: false,
      });
    }
    if (attention.isMergeReady) {
      consider({
        kind: 'mergeReady',
        ...prBase,
        needsAction: false,
        mergedPendingCleanup: false,
      });
    }
    if (attention.hasPendingCi) {
      consider({
        kind: 'pendingCi',
        ...prBase,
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

export function hasAnyOpenPr(
  card: Pick<SessionCard, 'prs' | 'prSummary'>,
): boolean {
  if (card.prs && card.prs.length > 0) {
    return card.prs.some(
      (pr) => pr.state !== 'merged' && pr.state !== 'closed',
    );
  }
  return Boolean(card.prSummary && card.prSummary.kind !== 'merged');
}

export function matchesOverviewPrSubFilter(
  card: SessionCard,
  subFilter: OverviewPrSubFilter,
): boolean {
  if (subFilter === 'all') return true;
  if (card.prs && card.prs.length > 0) {
    for (const pr of card.prs) {
      if (pr.state === 'merged' || pr.state === 'closed') continue;
      const attention = derivePrAttention(card.sessionId, pr);
      switch (subFilter) {
        case 'conflict':
          if (attention.hasConflict) return true;
          break;
        case 'failingCi':
          if (attention.hasFailingCi) return true;
          break;
        case 'failingVerification':
          if (attention.hasFailingVerification) return true;
          break;
        case 'review':
          if (
            attention.reviewDecision === 'changes_requested' ||
            attention.unresolvedReviewThreadsCount > 0
          ) {
            return true;
          }
          break;
        case 'mergeReady':
          if (attention.isMergeReady && !attention.hasFailingVerification) {
            return true;
          }
          break;
      }
    }
    return false;
  }
  const kind = card.prSummary?.kind;
  if (!kind) return false;
  switch (subFilter) {
    case 'conflict':
      return kind === 'conflict';
    case 'failingCi':
      return kind === 'failingCi';
    case 'failingVerification':
      return kind === 'failingVerification';
    case 'review':
      return kind === 'changesRequested' || kind === 'unresolvedThreads';
    case 'mergeReady':
      return kind === 'mergeReady';
  }
}

export function matchesOverviewFilters(
  card: SessionCard,
  statusFilter: SessionOverviewFilter,
  prSubFilter: OverviewPrSubFilter,
): boolean {
  if (prSubFilter === 'all') {
    return matchesOverviewFilter(card, statusFilter);
  }
  if (statusFilter === 'prAttention' && prSubFilter === 'mergeReady') {
    return matchesOverviewPrSubFilter(card, 'mergeReady');
  }
  return (
    matchesOverviewFilter(card, statusFilter) &&
    matchesOverviewPrSubFilter(card, prSubFilter)
  );
}

export function countOverviewPrSubFilters(
  cards: readonly SessionCard[],
  statusFilter: SessionOverviewFilter = 'all',
): Record<OverviewPrSubFilter, number> {
  const counts: Record<OverviewPrSubFilter, number> = {
    all: 0,
    conflict: 0,
    failingCi: 0,
    failingVerification: 0,
    review: 0,
    mergeReady: 0,
  };
  for (const card of cards) {
    for (const subFilter of PR_SUB_FILTERS) {
      if (matchesOverviewFilters(card, statusFilter, subFilter)) {
        counts[subFilter] += 1;
      }
    }
  }
  return counts;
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
  const { stacksByIdentity } = deriveSidebarStacks(
    sessions.map((session) =>
      session.prs?.some((pr) => !isStackDeliveryPr(pr))
        ? { ...session, prs: session.prs.filter(isStackDeliveryPr) }
        : session,
    ),
    [],
    getSessionIdentity,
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
      stack: stacksByIdentity.get(getSessionIdentity(session)),
      hasActivePrompt,
      hasRunningBackgroundTasks: session.hasRunningBackgroundTasks === true,
      pendingPromptCount,
      isLive: isSessionLive(session, statusSession),
      ...(session.retryStatus ? { retryStatus: session.retryStatus } : {}),
      ...prDerived,
    };
  });
  const cardsWithImpact = attachStackImpacts(cards);
  cardsWithImpact.sort((a, b) => {
    const byStatus = STATUS_PRIORITY[a.status] - STATUS_PRIORITY[b.status];
    if (byStatus !== 0) return byStatus;
    return (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '');
  });
  return cardsWithImpact;
}

function hasBlockingCondition(card: SessionCard): boolean {
  return (
    card.status === 'needsApproval' ||
    card.status === 'askUserQuestion' ||
    card.status === 'error' ||
    card.hasPrNeedsAction
  );
}

export function isStackBlockingCard(card: SessionCard): boolean {
  return card.prSummary?.kind !== 'merged' && hasBlockingCondition(card);
}

function collectStackRelatives(
  startIds: readonly string[],
  nextIds: (card: SessionCard) => readonly string[] | undefined,
  byId: ReadonlyMap<string, SessionCard>,
): Set<string> {
  const seen = new Set<string>();
  const queue = [...startIds];
  while (queue.length > 0) {
    const id = queue.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const card = byId.get(id);
    for (const next of (card && nextIds(card)) || []) {
      if (!seen.has(next)) queue.push(next);
    }
  }
  return seen;
}

function attachStackImpacts(cards: SessionCard[]): SessionCard[] {
  const byId = new Map(cards.map((card) => [card.sessionId, card]));
  return cards.map((card) => {
    const stack = card.stack;
    if (!stack) return card;
    const upstreamIds = collectStackRelatives(
      stack.upstreamSessionIds,
      (member) => member.stack?.upstreamSessionIds,
      byId,
    );
    const downstreamIds = collectStackRelatives(
      stack.downstreamSessionIds,
      (member) => member.stack?.downstreamSessionIds,
      byId,
    );
    let downstreamCount = 0;
    for (const downstreamId of downstreamIds) {
      const downstream = byId.get(downstreamId);
      if (downstream && downstream.prSummary?.kind !== 'merged') {
        downstreamCount += 1;
      }
    }
    let blockedUpstreamCount = 0;
    if (card.prSummary?.kind !== 'merged') {
      for (const upstreamId of upstreamIds) {
        const upstream = byId.get(upstreamId);
        if (upstream && isStackBlockingCard(upstream)) {
          blockedUpstreamCount += 1;
        }
      }
    }
    return {
      ...card,
      stackImpact: { blockedUpstreamCount, downstreamCount },
    };
  });
}

export interface OverviewChildAggregate {
  total: number;
  attention: number;
  error: number;
  running: number;
  background: number;
  prAttention: number;
  queued: number;
  merged: number;
  mergeReady: number;
  blocked: number;
  downstreamAffected: number;
}

export type OverviewGroupKind = 'parent' | 'stack';

export interface OverviewDisplayRow {
  card: SessionCard;
  depth: number;
  isGroupParent: boolean;
  groupKind?: OverviewGroupKind;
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
    queued: 0,
    merged: 0,
    mergeReady: 0,
    blocked: 0,
    downstreamAffected: 0,
  };
}

function accumulateAggregate(
  aggregate: OverviewChildAggregate,
  card: SessionCard,
): void {
  aggregate.total += 1;
  const waitingOnUser =
    card.status === 'needsApproval' || card.status === 'askUserQuestion';
  if (waitingOnUser) {
    aggregate.attention += 1;
  } else if (card.status === 'error') {
    aggregate.error += 1;
  } else if (card.status === 'running') {
    aggregate.running += 1;
  }
  if (card.hasRunningBackgroundTasks) aggregate.background += 1;
  if (card.hasPrNeedsAction) aggregate.prAttention += 1;
  if (hasBlockingCondition(card)) {
    aggregate.blocked += 1;
  }
  aggregate.queued += card.pendingPromptCount;
  if (card.prSummary?.kind === 'merged') aggregate.merged += 1;
  if (card.prSummary?.kind === 'mergeReady') aggregate.mergeReady += 1;
  if ((card.stackImpact?.blockedUpstreamCount ?? 0) > 0) {
    aggregate.downstreamAffected += 1;
  }
}

function scopedParentLookupKey(scopeKey: string, sessionId: string): string {
  return `${scopeKey}\0${sessionId}`;
}

interface StackGroupEntry {
  kind: 'group';
  root: SessionCard;
  members: SessionCard[];
  aggregate: OverviewChildAggregate;
  minPriority: number;
  latestUpdated: string;
  earliestUpdated: string;
}

interface StackSoloEntry {
  kind: 'solo';
  card: SessionCard;
  minPriority: number;
  latestUpdated: string;
  earliestUpdated: string;
}

function buildStackGroupedRows(
  cards: readonly SessionCard[],
  expandedGroupIds: ReadonlySet<string>,
  sortByTime: 'asc' | 'desc' | undefined,
): OverviewDisplayRow[] {
  const groups = new Map<
    string,
    { chain: readonly string[]; cards: SessionCard[] }
  >();
  const solo: SessionCard[] = [];
  for (const card of cards) {
    const stack = card.stack;
    if (!stack || stack.stackSize < 2) {
      solo.push(card);
      continue;
    }
    const key = stack.stackChain.join('\u0000');
    const group = groups.get(key);
    if (group) group.cards.push(card);
    else groups.set(key, { chain: stack.stackChain, cards: [card] });
  }

  const entries: Array<StackGroupEntry | StackSoloEntry> = solo.map((card) => ({
    kind: 'solo' as const,
    card,
    minPriority: STATUS_PRIORITY[card.status],
    latestUpdated: card.updatedAt ?? '',
    earliestUpdated: card.updatedAt ?? '',
  }));
  for (const group of groups.values()) {
    const byId = new Map(group.cards.map((card) => [card.sessionId, card]));
    const members: SessionCard[] = [];
    for (const sessionId of group.chain) {
      const card = byId.get(sessionId);
      if (!card) continue;
      members.push(card);
      byId.delete(sessionId);
    }
    for (const card of byId.values()) members.push(card);
    if (members.length < 2) {
      const card = members[0]!;
      entries.push({
        kind: 'solo',
        card,
        minPriority: STATUS_PRIORITY[card.status],
        latestUpdated: card.updatedAt ?? '',
        earliestUpdated: card.updatedAt ?? '',
      });
      continue;
    }
    const root = members[0]!;
    const aggregate = createEmptyAggregate();
    let minPriority = STATUS_PRIORITY[root.status];
    let latestUpdated = root.updatedAt ?? '';
    let earliestUpdated = latestUpdated;
    for (const member of members) {
      accumulateAggregate(aggregate, member);
      minPriority = Math.min(minPriority, STATUS_PRIORITY[member.status]);
      const updated = member.updatedAt ?? '';
      if (updated > latestUpdated) latestUpdated = updated;
      if (updated < earliestUpdated) earliestUpdated = updated;
    }
    entries.push({
      kind: 'group',
      root,
      members,
      aggregate,
      minPriority,
      latestUpdated,
      earliestUpdated,
    });
  }

  entries.sort((a, b) => {
    if (sortByTime) {
      const aTime = sortByTime === 'desc' ? a.latestUpdated : a.earliestUpdated;
      const bTime = sortByTime === 'desc' ? b.latestUpdated : b.earliestUpdated;
      const cmp =
        sortByTime === 'asc'
          ? aTime.localeCompare(bTime)
          : bTime.localeCompare(aTime);
      if (cmp !== 0) return cmp;
    } else {
      if (a.minPriority !== b.minPriority) {
        return a.minPriority - b.minPriority;
      }
      const byTime = b.latestUpdated.localeCompare(a.latestUpdated);
      if (byTime !== 0) return byTime;
    }
    const aKey = a.kind === 'group' ? a.root.sessionId : a.card.sessionId;
    const bKey = b.kind === 'group' ? b.root.sessionId : b.card.sessionId;
    return aKey.localeCompare(bKey);
  });

  const rows: OverviewDisplayRow[] = [];
  for (const entry of entries) {
    if (entry.kind === 'solo') {
      rows.push({
        card: entry.card,
        depth: 0,
        isGroupParent: false,
        isExpanded: false,
        isOrphanChild: false,
      });
      continue;
    }
    const rootIdentity = getSessionIdentity(entry.root);
    const isExpanded = expandedGroupIds.has(rootIdentity);
    rows.push({
      card: entry.root,
      depth: 0,
      isGroupParent: true,
      groupKind: 'stack',
      isExpanded,
      childAggregate: entry.aggregate,
      groupMembers: entry.members,
      isOrphanChild: false,
    });
    if (!isExpanded) continue;
    for (const member of entry.members.slice(1)) {
      rows.push({
        card: member,
        depth: 1,
        isGroupParent: false,
        isExpanded: false,
        isOrphanChild: false,
      });
    }
  }
  return rows;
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
    groupByStack?: boolean;
    expandedParentIds: ReadonlySet<string>;
    sortByTime?: 'asc' | 'desc';
  },
): OverviewDisplayRow[] {
  const {
    groupByParent,
    groupByStack = false,
    expandedParentIds,
    sortByTime,
  } = options;
  if (!groupByParent && !groupByStack) {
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
  if (groupByStack) {
    return buildStackGroupedRows(cards, expandedParentIds, sortByTime);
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
            groupKind: 'parent' as const,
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

export type OverviewGrouping = 'flat' | 'parent' | 'stack';

// The key predates stack grouping; it stores '1' (parent), 'stack', or '0'
// so a saved parent-grouping preference survives the added mode.
const GROUP_BY_PARENT_STORAGE_KEY =
  'qwen-web-shell-session-overview-group-by-parent';

export function readOverviewGroupingPreference(): OverviewGrouping {
  try {
    const stored = window.localStorage.getItem(GROUP_BY_PARENT_STORAGE_KEY);
    if (stored === '1') return 'parent';
    if (stored === 'stack') return 'stack';
    return 'flat';
  } catch {
    return 'flat';
  }
}

export function writeOverviewGroupingPreference(
  grouping: OverviewGrouping,
): void {
  try {
    window.localStorage.setItem(
      GROUP_BY_PARENT_STORAGE_KEY,
      grouping === 'parent' ? '1' : grouping === 'stack' ? 'stack' : '0',
    );
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

export function readGroupByParentPreference(): boolean {
  return readOverviewGroupingPreference() === 'parent';
}

export function writeGroupByParentPreference(enabled: boolean): void {
  writeOverviewGroupingPreference(enabled ? 'parent' : 'flat');
}
