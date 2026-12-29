/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonGitWorktree,
  DaemonGitWorktreeStatus,
  DaemonSessionPrInfo,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  hasOtherWorkspaceActiveSession,
  isCurrentWorkspaceCheckout,
  sameWorkspacePath,
} from './worktree-ownership-scope';

export const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

export type WorktreeStatusEntry =
  | { kind: 'loading' }
  | { kind: 'ready'; data: DaemonGitWorktreeStatus }
  | { kind: 'error' };

export type WorktreeGovernanceFilter =
  | 'all'
  | 'safe'
  | 'terminalPr'
  | 'noSession'
  | 'clean'
  | 'dirty'
  | 'blocked'
  | 'occupied'
  | 'ahead'
  | 'stale7d';

export const WORKTREE_GOVERNANCE_FILTERS: readonly WorktreeGovernanceFilter[] =
  [
    'all',
    'safe',
    'blocked',
    'occupied',
    'ahead',
    'terminalPr',
    'noSession',
    'clean',
    'dirty',
    'stale7d',
  ];

export type WorktreeSafetyBlockReason =
  | 'main'
  | 'current_workspace'
  | 'other_workspace'
  | 'bare'
  | 'locked'
  | 'running_session'
  | 'ahead'
  | 'other_workspace_session'
  | 'dirty'
  | 'status_pending'
  | 'status_unavailable';

export type WorktreeForceBlockReason =
  | 'main'
  | 'current_workspace'
  | 'other_workspace'
  | 'bare'
  | 'running_session'
  | 'ahead'
  | 'other_workspace_session'
  | 'status_pending'
  | 'sessions_unknown'
  | 'not_reclaimable';

export type WorktreeTerminalPrState = 'merged' | 'closed' | null;

export interface WorktreeGovernanceEntry {
  worktree: DaemonGitWorktree;
  sessions: readonly DaemonSessionSummary[];
  status: WorktreeStatusEntry | undefined;
  isPrunable: boolean;
  isClean: boolean;
  isDirty: boolean;
  dirtyCount: number;
  ahead: number | null;
  agentSources: string[];
  prRefs: string[];
  sessionTotalCount: number;
  activeSessionCount: number;
  archivedSessionCount: number;
  isCurrentWorkspaceCheckout: boolean;
  isOtherWorkspace: boolean;
  hasOtherWorkspaceActiveSession: boolean;
  hasRunningSession: boolean;
  hasNoSession: boolean;
  terminalPrState: WorktreeTerminalPrState;
  hasMergedOrClosedPr: boolean;
  lastActivityMs: number | null;
  isStale7d: boolean;
  isSafeToClean: boolean;
  blockReason: WorktreeSafetyBlockReason | null;
  isForceCleanEligible: boolean;
  forceBlockReason: WorktreeForceBlockReason | null;
}

export type WorktreeGovernanceCounts = Record<WorktreeGovernanceFilter, number>;

export function getWorktreeDisplayName(worktree: DaemonGitWorktree): string {
  return (
    worktree.slug ??
    worktree.branch ??
    worktree.path.split(/[/\\]/).filter(Boolean).at(-1) ??
    worktree.path
  );
}

export function isSessionRunningOrActive(
  session: DaemonSessionSummary,
): boolean {
  return (
    session.hasActivePrompt === true ||
    (session.pendingPromptCount ?? 0) > 0 ||
    session.activeWorkState === 'active' ||
    session.hasRunningBackgroundTasks === true ||
    session.isWaitingForPermission === true ||
    session.isWaitingForUserQuestion === true ||
    (session.pendingInteractionCount ?? 0) > 0
  );
}

function parseTimestampMs(raw: string | undefined): number | null {
  if (!raw) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function latestSessionActivityMs(
  sessions: readonly DaemonSessionSummary[],
): number | null {
  let latest: number | null = null;
  for (const session of sessions) {
    for (const candidate of [
      session.recencyAt,
      session.lastUserPromptAt,
      session.updatedAt,
      session.createdAt,
    ]) {
      const ts = parseTimestampMs(candidate);
      if (ts !== null && (latest === null || ts > latest)) {
        latest = ts;
      }
    }
  }
  return latest;
}

function classifyTerminalPrState(
  sessions: readonly DaemonSessionSummary[],
): WorktreeTerminalPrState {
  const allPrs: DaemonSessionPrInfo[] = [];
  for (const session of sessions) {
    if (session.prs && session.prs.length > 0) {
      allPrs.push(...session.prs);
    }
  }
  if (allPrs.length === 0) return null;
  const ownedPrs = allPrs.filter((pr) => pr.source !== 'review');
  const relevant = ownedPrs.length > 0 ? ownedPrs : allPrs;
  let hasMerged = false;
  for (const pr of relevant) {
    if (pr.state === 'merged') {
      hasMerged = true;
    } else if (pr.state !== 'closed') {
      return null;
    }
  }
  return hasMerged ? 'merged' : 'closed';
}

function computeDirtyCount(status: DaemonGitWorktreeStatus): number {
  return (
    (status.staged ?? 0) +
    (status.unstaged ?? 0) +
    (status.untracked ?? 0) +
    (status.conflicted ?? 0)
  );
}

/**
 * The one part of a classification that moves with the clock. Exported so a
 * caller caching entries can re-check just this instead of re-classifying a
 * row whose inputs have not changed.
 */
export function isWorktreeStale7d(
  worktree: DaemonGitWorktree,
  lastActivityMs: number | null,
  hasRunningSession: boolean,
  nowMs: number,
): boolean {
  return (
    !worktree.isMain &&
    !worktree.isWorkspace &&
    lastActivityMs !== null &&
    !hasRunningSession &&
    nowMs - lastActivityMs >= SEVEN_DAYS_MS
  );
}

export function classifyWorktreeGovernance(
  worktree: DaemonGitWorktree,
  status: WorktreeStatusEntry | undefined,
  sessions: readonly DaemonSessionSummary[],
  nowMs: number = Date.now(),
  currentWorkspaceCwd?: string,
): WorktreeGovernanceEntry {
  const isPrunable = worktree.prunable !== undefined;
  const summary = worktree.sessionSummary;
  const currentWsCheckout = isCurrentWorkspaceCheckout(
    worktree,
    currentWorkspaceCwd,
  );
  const isOtherWorkspace = worktree.isWorkspace && !currentWsCheckout;

  const sessionTotalCount =
    summary !== undefined ? summary.totalCount : sessions.length;
  const archivedSessionCount =
    summary !== undefined
      ? summary.archivedCount
      : sessions.filter((session) => session.isArchived === true).length;
  const activeSessionCount =
    summary !== undefined
      ? summary.activeCount
      : Math.max(0, sessionTotalCount - archivedSessionCount);
  const hasRunningSession =
    summary !== undefined
      ? summary.runningCount > 0
      : sessions.some(isSessionRunningOrActive);
  const otherWorkspaceActive = hasOtherWorkspaceActiveSession(
    worktree,
    sessions,
    currentWorkspaceCwd,
  );
  // The legacy client session list only covers the current workspace, so an
  // empty bucket from a daemon without `sessionSummary` is "no sessions
  // known", never "no sessions exist": a sibling workspace may be running a
  // session in this very checkout. Only the server summary, the current
  // workspace's own checkout/ownership, or a session it owns proves the
  // picture is complete.
  const sessionStateKnown =
    summary !== undefined ||
    currentWsCheckout ||
    (worktree.ownerWorkspaceCwd !== undefined &&
      sameWorkspacePath(worktree.ownerWorkspaceCwd, currentWorkspaceCwd)) ||
    sessions.some((session) =>
      sameWorkspacePath(session.workspaceCwd, currentWorkspaceCwd),
    );
  const hasNoSession =
    !worktree.isMain && !worktree.isWorkspace && sessionTotalCount === 0;
  const terminalPrState: WorktreeTerminalPrState =
    summary !== undefined
      ? summary.hasOpenPr
        ? null
        : (summary.terminalPrState ?? null)
      : classifyTerminalPrState(sessions);
  const hasMergedOrClosedPr = terminalPrState !== null;
  const lastActivityMs =
    summary !== undefined
      ? parseTimestampMs(summary.latestActivityAt)
      : latestSessionActivityMs(sessions);
  const isStale7d = isWorktreeStale7d(
    worktree,
    lastActivityMs,
    hasRunningSession,
    nowMs,
  );

  const readyAvailable =
    status?.kind === 'ready' && status.data.available === true;
  // The wire also reports zero without an upstream, so zero cannot prove push state.
  const ahead =
    readyAvailable && status.data.ahead && status.data.ahead > 0
      ? status.data.ahead
      : null;
  const agentSources = new Set<string>();
  const prRefs = new Set<string>();
  for (const session of sessions) {
    if (session.sourceType === 'agent' && session.sourceId) {
      agentSources.add(session.sourceId);
    }
    for (const pr of session.prs ?? []) {
      prRefs.add(`#${pr.number} (${pr.source ?? '?'} · ${pr.state ?? '?'})`);
    }
  }
  const dirtyCount = readyAvailable ? computeDirtyCount(status.data) : 0;
  const isClean = readyAvailable && dirtyCount === 0;
  const isDirty = readyAvailable && dirtyCount > 0;

  let blockReason: WorktreeSafetyBlockReason | null = null;
  if (worktree.isMain) {
    blockReason = 'main';
  } else if (worktree.isWorkspace) {
    blockReason = currentWsCheckout ? 'current_workspace' : 'other_workspace';
  } else if (worktree.bare) {
    blockReason = 'bare';
  } else if (worktree.locked !== undefined) {
    blockReason = 'locked';
  } else if (hasRunningSession) {
    blockReason = 'running_session';
  } else if (otherWorkspaceActive) {
    blockReason = 'other_workspace_session';
  } else if (ahead !== null) {
    blockReason = 'ahead';
  } else if (!isPrunable) {
    if (status === undefined || status.kind === 'loading') {
      blockReason = 'status_pending';
    } else if (!readyAvailable) {
      blockReason = 'status_unavailable';
    } else if (isDirty) {
      blockReason = 'dirty';
    }
  }

  // Force may bypass dirty/locked/status/unmerged checks, but only for
  // worktrees that are clearly reclaimable: a closed-out PR, archived-only
  // sessions, no sessions at all, or stale for 7+ days. Hard protections
  // (main, workspaces, bare, live sessions) are never overridable — the
  // server refuses a live-session removal at every force level — so a
  // session picture the client cannot prove complete blocks force as
  // unknown rather than being read as empty.
  const hasArchivedOnlySessions =
    archivedSessionCount > 0 && activeSessionCount === 0;
  const isReclaimableForForce =
    hasMergedOrClosedPr || hasArchivedOnlySessions || hasNoSession || isStale7d;

  let forceBlockReason: WorktreeForceBlockReason | null = null;
  if (worktree.isMain) {
    forceBlockReason = 'main';
  } else if (worktree.isWorkspace) {
    forceBlockReason = currentWsCheckout
      ? 'current_workspace'
      : 'other_workspace';
  } else if (worktree.bare) {
    forceBlockReason = 'bare';
  } else if (hasRunningSession) {
    forceBlockReason = 'running_session';
  } else if (otherWorkspaceActive) {
    forceBlockReason = 'other_workspace_session';
  } else if (ahead !== null) {
    forceBlockReason = 'ahead';
  } else if (!sessionStateKnown) {
    forceBlockReason = 'sessions_unknown';
  } else if (!isPrunable && (!status || status.kind === 'loading')) {
    forceBlockReason = 'status_pending';
  } else if (!isReclaimableForForce) {
    forceBlockReason = 'not_reclaimable';
  }

  return {
    worktree,
    sessions,
    status,
    isPrunable,
    isClean,
    isDirty,
    dirtyCount,
    ahead,
    agentSources: [...agentSources],
    prRefs: [...prRefs],
    sessionTotalCount,
    activeSessionCount,
    archivedSessionCount,
    isCurrentWorkspaceCheckout: currentWsCheckout,
    isOtherWorkspace,
    hasOtherWorkspaceActiveSession: otherWorkspaceActive,
    hasRunningSession,
    hasNoSession,
    terminalPrState,
    hasMergedOrClosedPr,
    lastActivityMs,
    isStale7d,
    isSafeToClean: blockReason === null,
    blockReason,
    isForceCleanEligible: forceBlockReason === null,
    forceBlockReason,
  };
}

export function matchesGovernanceFilter(
  entry: WorktreeGovernanceEntry,
  filter: WorktreeGovernanceFilter,
): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'safe':
      return entry.isSafeToClean;
    case 'ahead':
      return entry.ahead !== null;
    case 'occupied':
      return entry.hasRunningSession || entry.hasOtherWorkspaceActiveSession;
    case 'blocked':
      return !entry.isSafeToClean;
    case 'terminalPr':
      return entry.hasMergedOrClosedPr;
    case 'noSession':
      return entry.hasNoSession && entry.worktree.sessionSummary !== undefined;
    case 'clean':
      return entry.isClean;
    case 'dirty':
      return entry.isDirty;
    case 'stale7d':
      return entry.isStale7d;
  }
}

export function computeGovernanceCounts(
  entries: readonly WorktreeGovernanceEntry[],
): WorktreeGovernanceCounts {
  const counts: WorktreeGovernanceCounts = {
    all: 0,
    safe: 0,
    blocked: 0,
    occupied: 0,
    ahead: 0,
    terminalPr: 0,
    noSession: 0,
    clean: 0,
    dirty: 0,
    stale7d: 0,
  };
  for (const entry of entries) {
    for (const filter of WORKTREE_GOVERNANCE_FILTERS) {
      if (matchesGovernanceFilter(entry, filter)) counts[filter] += 1;
    }
  }
  return counts;
}
