/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { disambiguateWorkspaceLabels, workspaceLabel } from './workspace';

export interface SessionMoveTarget {
  readonly cwd: string;
  readonly label: string;
}

export interface SessionMoveTargetOptions {
  readonly features?: readonly string[];
  readonly workspaces?: readonly DaemonWorkspaceCapability[];
  readonly lockedWorkspaceCwd?: string;
  readonly fallbackWorkspaceCwd?: string;
}

type MoveMember = Pick<
  DaemonSessionSummary,
  'sessionId' | 'parentSessionId' | 'workspaceCwd'
>;

// Moving a child by itself loses the cwd mapping supplied by its parent.
// Walk through unselected intermediates, but only submit selected sessions.
export function planSessionMoves<T extends MoveMember>(
  sessions: readonly T[],
  primaryCwd?: string,
  knownSessions: Iterable<MoveMember> = [],
): Array<{ session: T; parent?: T }> {
  const key = (item: MoveMember, id = item.sessionId) =>
    `${item.workspaceCwd || primaryCwd || ''}\0${id}`;
  const selected = new Map(sessions.map((item) => [key(item), item]));
  const parents = new Map<string, string>();
  for (const items of [knownSessions, sessions]) {
    for (const item of items) {
      if (item.parentSessionId) {
        parents.set(key(item), key(item, item.parentSessionId));
      }
    }
  }
  const nearest = new Map<string, T | undefined>();
  const ordered: Array<{ session: T; parent?: T }> = [];
  for (const id of selected.keys()) {
    const chain: string[] = [];
    let cursor: string | undefined = id;
    while (cursor && !nearest.has(cursor)) {
      nearest.set(cursor, undefined); // Also bounds malformed cycles.
      chain.push(cursor);
      cursor = parents.get(cursor);
    }
    let parent = cursor ? nearest.get(cursor) : undefined;
    for (const member of chain.reverse()) {
      const session = selected.get(member);
      if (session) {
        ordered.push({ session, parent });
        parent = session;
      }
      nearest.set(member, parent);
    }
  }
  return ordered;
}

export type MovableSessionLike = Pick<
  DaemonSessionSummary,
  'sessionId' | 'isArchived' | 'worktree' | 'sourceType'
> & {
  workspaceCwd?: string;
};

export function hasSessionMoveCapability(
  features: readonly string[] | undefined,
  hasWorktree: boolean,
): boolean {
  if (!features?.includes('session_move_v1')) return false;
  if (hasWorktree && !features.includes('session_move_worktree_v1')) {
    return false;
  }
  return true;
}

export function getEligibleMoveWorkspaces(
  workspaces: readonly DaemonWorkspaceCapability[] | undefined,
): DaemonWorkspaceCapability[] {
  if (!workspaces) return [];
  const seen = new Set<string>();
  const eligible: DaemonWorkspaceCapability[] = [];
  for (const entry of workspaces) {
    if (
      !entry.cwd ||
      entry.trusted === false ||
      entry.ssh ||
      entry.kind === 'live'
    ) {
      continue;
    }
    if (seen.has(entry.cwd)) continue;
    seen.add(entry.cwd);
    eligible.push(entry);
  }
  return eligible;
}

export function resolveMovableSessionWorkspaceCwd(
  session: MovableSessionLike,
  fallbackWorkspaceCwd?: string,
): string | undefined {
  return session.workspaceCwd || fallbackWorkspaceCwd || undefined;
}

export function isSessionEligibleForMove(
  session: MovableSessionLike,
  options: SessionMoveTargetOptions,
): boolean {
  if (options.lockedWorkspaceCwd) return false;
  if (!hasSessionMoveCapability(options.features, Boolean(session.worktree))) {
    return false;
  }
  if (
    session.isArchived === true ||
    session.sourceType === 'qwen-live' ||
    session.sourceType === 'standalone'
  ) {
    return false;
  }
  const sourceCwd = resolveMovableSessionWorkspaceCwd(
    session,
    options.fallbackWorkspaceCwd,
  );
  if (!sourceCwd) return false;
  const sourceEntry = options.workspaces?.find(
    (entry) => entry.cwd === sourceCwd,
  );
  if (
    sourceEntry &&
    (sourceEntry.ssh ||
      sourceEntry.trusted === false ||
      sourceEntry.kind === 'live')
  ) {
    return false;
  }
  return true;
}

export function getMoveTargetsForSession(
  session: MovableSessionLike,
  options: SessionMoveTargetOptions,
): SessionMoveTarget[] {
  if (!isSessionEligibleForMove(session, options)) return [];
  const sourceCwd = resolveMovableSessionWorkspaceCwd(
    session,
    options.fallbackWorkspaceCwd,
  );
  const candidates = getEligibleMoveWorkspaces(options.workspaces)
    .filter((entry) => entry.cwd !== sourceCwd)
    .map((entry) => ({ cwd: entry.cwd, label: workspaceLabel(entry) }));
  return disambiguateWorkspaceLabels(candidates);
}

export function getBulkMoveTargets<T extends MovableSessionLike>(
  sessions: readonly T[],
  options: SessionMoveTargetOptions,
): {
  readonly movableSessions: T[];
  readonly targets: SessionMoveTarget[];
} {
  const movableSessions = sessions.filter((session) =>
    isSessionEligibleForMove(session, options),
  );
  if (movableSessions.length === 0) {
    return { movableSessions: [], targets: [] };
  }
  const sourceCwds = new Set<string>();
  for (const session of movableSessions) {
    const cwd = resolveMovableSessionWorkspaceCwd(
      session,
      options.fallbackWorkspaceCwd,
    );
    if (cwd) sourceCwds.add(cwd);
  }
  const eligible = getEligibleMoveWorkspaces(options.workspaces);
  const candidates = eligible
    .filter(
      (entry) =>
        sourceCwds.size > 1 ||
        (sourceCwds.size === 1 && !sourceCwds.has(entry.cwd)),
    )
    .map((entry) => ({ cwd: entry.cwd, label: workspaceLabel(entry) }));
  if (candidates.length === 0) {
    return { movableSessions: [], targets: [] };
  }
  return {
    movableSessions,
    targets: disambiguateWorkspaceLabels(candidates),
  };
}
