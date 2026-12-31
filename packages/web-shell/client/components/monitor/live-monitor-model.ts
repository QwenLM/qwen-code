/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionPrInfo,
  DaemonSessionSummary,
  DaemonStandaloneSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { MAX_SPLIT_PANES } from '../../utils/splitUrl';
import { workspaceLabelForCwd } from '../../utils/workspace';

export type LiveMonitorStatus =
  | 'needsApproval'
  | 'askUserQuestion'
  | 'error'
  | 'running'
  | 'background'
  | 'idle';

export type LiveMonitorViewMode =
  | 'active'
  | 'attention'
  | 'background'
  | 'workspace'
  | 'lineage';

export type LiveMonitorPrSeverity =
  | 'danger'
  | 'warning'
  | 'success'
  | 'neutral';

export interface LiveMonitorPrSignal {
  number: number;
  url: string;
  state: 'open' | 'merged' | 'closed';
  severity: LiveMonitorPrSeverity;
  hasFailingCi: boolean;
  failingChecksCount: number;
  hasPendingCi: boolean;
  pendingChecksCount: number;
  hasConflict: boolean;
  changesRequested: boolean;
  approved: boolean;
  unresolvedThreads: number;
}

export interface LiveMonitorCard {
  sessionId: string;
  workspaceCwd: string;
  workspaceLabel: string;
  isStandalone: boolean;
  label: string;
  status: LiveMonitorStatus;
  errorMessage?: string;
  activityAt?: string;
  activityMs: number;
  queuedCount: number;
  pendingInteractionCount: number;
  hasBackgroundTasks: boolean;
  parentSessionId?: string;
  parentLabel?: string;
  childCount: number;
  gitBranch?: string;
  prs?: DaemonSessionPrInfo[];
  prSignal?: LiveMonitorPrSignal;
  isCurrent: boolean;
  canCancel: boolean;
}

export interface LiveMonitorSummaryCounts {
  total: number;
  active: number;
  attention: number;
  error: number;
  running: number;
  background: number;
  idle: number;
}

export interface LiveMonitorWorkspaceGroup {
  key: string;
  workspaceCwd: string;
  label: string;
  isStandalone: boolean;
  cards: LiveMonitorCard[];
  activeCount: number;
  attentionCount: number;
}

export interface LiveMonitorLineageCluster {
  rootId: string;
  rootLabel: string;
  parentCard?: LiveMonitorCard;
  children: LiveMonitorCard[];
  activeCount: number;
  attentionCount: number;
  totalCount: number;
  latestActivityMs: number;
}

export interface LiveMonitorLineageResult {
  clusters: LiveMonitorLineageCluster[];
  independent: LiveMonitorCard[];
}

const LIVE_MONITOR_STATUS_RANK: Record<LiveMonitorStatus, number> = {
  needsApproval: 0,
  askUserQuestion: 1,
  error: 2,
  running: 3,
  background: 4,
  idle: 5,
};

export function deriveLiveMonitorStatus(
  session: Pick<
    DaemonSessionSummary,
    | 'isWaitingForPermission'
    | 'isWaitingForUserQuestion'
    | 'hasTurnError'
    | 'turnError'
    | 'hasActivePrompt'
    | 'activeWorkState'
    | 'pendingPromptCount'
    | 'hasRunningBackgroundTasks'
    | 'backgroundTurn'
  >,
): LiveMonitorStatus {
  if (session.isWaitingForPermission) return 'needsApproval';
  if (session.isWaitingForUserQuestion) return 'askUserQuestion';
  if (session.hasTurnError || Boolean(session.turnError)) return 'error';
  if (session.hasActivePrompt || (session.pendingPromptCount ?? 0) > 0) {
    return 'running';
  }
  // A background shell alone can keep the ACP session active.
  if (session.hasRunningBackgroundTasks) return 'background';
  if (session.activeWorkState === 'active') return 'running';
  if (session.backgroundTurn) {
    return 'background';
  }
  return 'idle';
}

export function deriveQueuedPromptCount(
  session: Pick<DaemonSessionSummary, 'hasActivePrompt' | 'pendingPromptCount'>,
): number {
  const pending = session.pendingPromptCount ?? 0;
  if (pending <= 0) return 0;
  return session.hasActivePrompt ? Math.max(0, pending - 1) : pending;
}

export function derivePrQuickSignal(
  prs: readonly DaemonSessionPrInfo[] | undefined,
): LiveMonitorPrSignal | undefined {
  const ownPrs = prs?.filter((pr) => pr.source !== 'review') ?? [];
  if (ownPrs.length === 0) return undefined;
  let chosen = ownPrs[ownPrs.length - 1]!;
  for (let i = ownPrs.length - 1; i >= 0; i--) {
    const candidate = ownPrs[i]!;
    if (candidate.state === 'open' || candidate.state === undefined) {
      chosen = candidate;
      break;
    }
  }
  const state = chosen.state ?? 'open';
  const activity = chosen.activity;
  const isOpen = state === 'open';
  const hasFailingCi = isOpen && activity?.checks === 'failing';
  const failingChecksCount = hasFailingCi
    ? (activity?.failingChecksTotal ?? activity?.failingChecks?.length ?? 0)
    : 0;
  const hasPendingCi = isOpen && activity?.checks === 'pending';
  const pendingChecksCount = hasPendingCi
    ? (activity?.pendingChecksTotal ?? activity?.pendingChecks?.length ?? 0)
    : 0;
  const hasConflict =
    isOpen &&
    (activity?.mergeable === 'conflicting' ||
      activity?.mergeStateStatus === 'dirty');
  const changesRequested =
    isOpen && activity?.reviewDecision === 'changes_requested';
  const approved = isOpen && activity?.reviewDecision === 'approved';
  const unresolvedThreads = isOpen
    ? (activity?.unresolvedReviewThreads ?? 0)
    : 0;

  let severity: LiveMonitorPrSeverity = 'neutral';
  if (hasFailingCi || hasConflict || changesRequested) {
    severity = 'danger';
  } else if (hasPendingCi || unresolvedThreads > 0) {
    severity = 'warning';
  } else if (state === 'merged' || approved) {
    severity = 'success';
  }

  return {
    number: chosen.number,
    url: chosen.url,
    state,
    severity,
    hasFailingCi,
    failingChecksCount,
    hasPendingCi,
    pendingChecksCount,
    hasConflict,
    changesRequested,
    approved,
    unresolvedThreads,
  };
}

export function isMonitorCardActive(card: LiveMonitorCard): boolean {
  return card.status !== 'idle';
}

export function isMonitorCardAttention(card: LiveMonitorCard): boolean {
  return (
    card.status === 'needsApproval' ||
    card.status === 'askUserQuestion' ||
    card.status === 'error' ||
    card.prSignal?.severity === 'danger'
  );
}

function parseTimestamp(iso: string | undefined): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function compareCards(a: LiveMonitorCard, b: LiveMonitorCard): number {
  const rankDiff =
    LIVE_MONITOR_STATUS_RANK[a.status] - LIVE_MONITOR_STATUS_RANK[b.status];
  if (rankDiff !== 0) return rankDiff;
  const aDanger = a.prSignal?.severity === 'danger' ? 0 : 1;
  const bDanger = b.prSignal?.severity === 'danger' ? 0 : 1;
  if (aDanger !== bDanger) return aDanger - bDanger;
  if (a.activityMs !== b.activityMs) return b.activityMs - a.activityMs;
  return a.sessionId.localeCompare(b.sessionId);
}

export interface DeriveLiveMonitorCardsOptions {
  standaloneSessions?: readonly DaemonStandaloneSessionSummary[];
  workspaces?: readonly Pick<
    DaemonWorkspaceCapability,
    'cwd' | 'displayName' | 'ssh'
  >[];
  currentSessionId?: string;
  currentIsStandalone?: boolean;
  standaloneLabel: string;
}

export function deriveLiveMonitorCards(
  sessions: readonly DaemonSessionSummary[],
  options: DeriveLiveMonitorCardsOptions,
): LiveMonitorCard[] {
  const byId = new Map<
    string,
    { summary: DaemonSessionSummary; isStandalone: boolean }
  >();
  for (const session of sessions) {
    if (session.isArchived) continue;
    byId.set(session.sessionId, { summary: session, isStandalone: false });
  }
  for (const standalone of options.standaloneSessions ?? []) {
    if (standalone.isArchived || byId.has(standalone.sessionId)) continue;
    byId.set(standalone.sessionId, {
      summary: {
        ...standalone,
        workspaceCwd: '',
      },
      isStandalone: true,
    });
  }

  const childCounts = new Map<string, number>();
  for (const { summary } of byId.values()) {
    if (!summary.parentSessionId) continue;
    childCounts.set(
      summary.parentSessionId,
      (childCounts.get(summary.parentSessionId) ?? 0) + 1,
    );
  }

  const cards: LiveMonitorCard[] = [];
  for (const { summary, isStandalone } of byId.values()) {
    const status = deriveLiveMonitorStatus(summary);
    const hasCancelableTurn =
      (summary.hasActivePrompt === true && !summary.backgroundTurn) ||
      (summary.pendingPromptCount ?? 0) > 0;
    const label = summary.displayName?.trim() || summary.sessionId.slice(0, 8);
    const activityAt =
      summary.recencyAt || summary.updatedAt || summary.createdAt;
    const parentRecord = summary.parentSessionId
      ? byId.get(summary.parentSessionId)
      : undefined;
    const parentLabel = summary.parentSessionId
      ? parentRecord?.summary.displayName?.trim() ||
        summary.parentSessionId.slice(0, 8)
      : undefined;
    const gitBranch =
      summary.worktree?.branch ||
      summary.worktree?.slug ||
      summary.branch?.name;
    const isCurrent =
      options.currentSessionId === summary.sessionId &&
      Boolean(options.currentIsStandalone) === isStandalone;

    cards.push({
      sessionId: summary.sessionId,
      workspaceCwd: summary.workspaceCwd,
      workspaceLabel: isStandalone
        ? options.standaloneLabel
        : workspaceLabelForCwd(summary.workspaceCwd, options.workspaces),
      isStandalone,
      label,
      status,
      errorMessage: summary.turnError?.message?.trim() || undefined,
      activityAt,
      activityMs: parseTimestamp(activityAt),
      queuedCount: deriveQueuedPromptCount(summary),
      pendingInteractionCount: summary.pendingInteractionCount ?? 0,
      hasBackgroundTasks: summary.hasRunningBackgroundTasks === true,
      parentSessionId: summary.parentSessionId,
      parentLabel,
      childCount: childCounts.get(summary.sessionId) ?? 0,
      gitBranch,
      prs: summary.prs,
      prSignal: derivePrQuickSignal(summary.prs),
      isCurrent,
      canCancel: hasCancelableTurn,
    });
  }

  cards.sort(compareCards);
  return cards;
}

export function summarizeLiveMonitorCounts(
  cards: readonly LiveMonitorCard[],
): LiveMonitorSummaryCounts {
  let active = 0;
  let attention = 0;
  let error = 0;
  let running = 0;
  let background = 0;
  let idle = 0;
  for (const card of cards) {
    if (isMonitorCardActive(card)) active += 1;
    else idle += 1;
    if (isMonitorCardAttention(card)) attention += 1;
    if (card.status === 'error') error += 1;
    if (card.status === 'running') running += 1;
    if (card.hasBackgroundTasks) background += 1;
  }
  return {
    total: cards.length,
    active,
    attention,
    error,
    running,
    background,
    idle,
  };
}

export interface FilterLiveMonitorOptions {
  viewMode: LiveMonitorViewMode;
  includeIdle: boolean;
  searchQuery: string;
}

function matchesMonitorSearch(card: LiveMonitorCard, query: string): boolean {
  if (!query) return true;
  if (card.label.toLowerCase().includes(query)) return true;
  if (card.workspaceLabel.toLowerCase().includes(query)) return true;
  if (card.sessionId.toLowerCase().includes(query)) return true;
  if (card.gitBranch?.toLowerCase().includes(query)) return true;
  if (card.errorMessage?.toLowerCase().includes(query)) return true;
  if (card.parentLabel?.toLowerCase().includes(query)) return true;
  if (
    card.prs?.some(
      (pr) =>
        `#${pr.number}`.includes(query) || String(pr.number).includes(query),
    )
  ) {
    return true;
  }
  return false;
}

export function filterLiveMonitorCards(
  cards: readonly LiveMonitorCard[],
  options: FilterLiveMonitorOptions,
): LiveMonitorCard[] {
  const query = options.searchQuery.trim().toLowerCase();
  return cards.filter((card) => {
    if (options.viewMode === 'attention') {
      if (!isMonitorCardAttention(card)) return false;
    } else if (options.viewMode === 'background') {
      if (!card.hasBackgroundTasks) return false;
    } else if (!options.includeIdle && !isMonitorCardActive(card)) {
      return false;
    }
    return matchesMonitorSearch(card, query);
  });
}

export function groupLiveMonitorByWorkspace(
  cards: readonly LiveMonitorCard[],
): LiveMonitorWorkspaceGroup[] {
  const groups = new Map<string, LiveMonitorWorkspaceGroup>();
  for (const card of cards) {
    const key = card.isStandalone ? '__standalone__' : card.workspaceCwd;
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        workspaceCwd: card.workspaceCwd,
        label: card.workspaceLabel,
        isStandalone: card.isStandalone,
        cards: [],
        activeCount: 0,
        attentionCount: 0,
      };
      groups.set(key, group);
    }
    group.cards.push(card);
    if (isMonitorCardActive(card)) group.activeCount += 1;
    if (isMonitorCardAttention(card)) group.attentionCount += 1;
  }

  return [...groups.values()].sort((a, b) => {
    if (a.attentionCount !== b.attentionCount) {
      return b.attentionCount - a.attentionCount;
    }
    if (a.activeCount !== b.activeCount) {
      return b.activeCount - a.activeCount;
    }
    return a.label.localeCompare(b.label);
  });
}

export function resolveLineageRootId(
  sessionId: string,
  allCardsById: ReadonlyMap<string, LiveMonitorCard>,
): string {
  let currentId = sessionId;
  const pathIds: string[] = [sessionId];
  const indexById = new Map<string, number>([[sessionId, 0]]);
  while (true) {
    const card = allCardsById.get(currentId);
    const parentId = card?.parentSessionId;
    if (!parentId) return currentId;
    const cycleStart = indexById.get(parentId);
    if (cycleStart !== undefined) {
      return pathIds
        .slice(cycleStart)
        .reduce((min, id) => (id.localeCompare(min) < 0 ? id : min));
    }
    indexById.set(parentId, pathIds.length);
    pathIds.push(parentId);
    currentId = parentId;
  }
}

export function groupLiveMonitorByLineage(
  visibleCards: readonly LiveMonitorCard[],
  allCardsById: ReadonlyMap<string, LiveMonitorCard>,
  focusedRootId?: string | null,
): LiveMonitorLineageResult {
  const independent: LiveMonitorCard[] = [];
  const activeFamilyRoots = new Set<string>();
  const effectiveFocus =
    focusedRootId && allCardsById.has(focusedRootId) ? focusedRootId : null;

  if (effectiveFocus) {
    activeFamilyRoots.add(effectiveFocus);
  }

  for (const card of visibleCards) {
    const rootId = resolveLineageRootId(card.sessionId, allCardsById);
    if (card.parentSessionId || card.childCount > 0) {
      activeFamilyRoots.add(rootId);
    } else if (!effectiveFocus) {
      independent.push(card);
    }
  }

  // Pull complete family members from `allCardsById` for each active/focused
  // root so operators inspecting lineage see finished siblings alongside
  // running ones instead of losing settled children when idle is hidden.
  const allMembersByRoot = new Map<string, LiveMonitorCard[]>();
  for (const card of allCardsById.values()) {
    const rootId = resolveLineageRootId(card.sessionId, allCardsById);
    if (!activeFamilyRoots.has(rootId)) continue;
    const list = allMembersByRoot.get(rootId) ?? [];
    list.push(card);
    allMembersByRoot.set(rootId, list);
  }

  const clusters: LiveMonitorLineageCluster[] = [];
  for (const rootId of activeFamilyRoots) {
    if (effectiveFocus && rootId !== effectiveFocus) continue;
    const members = allMembersByRoot.get(rootId) ?? [];
    const parentCard = allCardsById.get(rootId);
    const children = members
      .filter((member) => member.sessionId !== rootId)
      .sort(compareCards);
    if (!parentCard && children.length === 0) continue;
    const allClusterCards = parentCard ? [parentCard, ...children] : children;
    let activeCount = 0;
    let attentionCount = 0;
    let latestActivityMs = 0;
    for (const member of allClusterCards) {
      if (isMonitorCardActive(member)) activeCount += 1;
      if (isMonitorCardAttention(member)) attentionCount += 1;
      if (member.activityMs > latestActivityMs) {
        latestActivityMs = member.activityMs;
      }
    }
    clusters.push({
      rootId,
      rootLabel: parentCard?.label ?? rootId.slice(0, 8),
      parentCard,
      children,
      activeCount,
      attentionCount,
      totalCount: allClusterCards.length,
      latestActivityMs,
    });
  }

  clusters.sort((a, b) => {
    if (a.attentionCount !== b.attentionCount) {
      return b.attentionCount - a.attentionCount;
    }
    if (a.activeCount !== b.activeCount) {
      return b.activeCount - a.activeCount;
    }
    if (a.latestActivityMs !== b.latestActivityMs) {
      return b.latestActivityMs - a.latestActivityMs;
    }
    return a.rootId.localeCompare(b.rootId);
  });

  return {
    clusters,
    independent: effectiveFocus ? [] : independent,
  };
}

export function toggleSplitSelection(
  current: readonly string[],
  sessionId: string,
  maxPanes: number = MAX_SPLIT_PANES,
): string[] {
  if (current.includes(sessionId)) {
    return current.filter((id) => id !== sessionId);
  }
  if (current.length >= maxPanes) {
    return [...current];
  }
  return [...current, sessionId];
}

export function selectTopSplitSessionIds(
  cards: readonly LiveMonitorCard[],
  maxPanes: number = MAX_SPLIT_PANES,
): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const card of cards) {
    if (card.isStandalone) continue;
    if (seen.has(card.sessionId)) continue;
    seen.add(card.sessionId);
    result.push(card.sessionId);
    if (result.length >= maxPanes) break;
  }
  return result;
}
