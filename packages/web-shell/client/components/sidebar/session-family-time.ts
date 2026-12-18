/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';

export type SessionSort =
  | 'updatedAt'
  | 'recencyAt'
  | 'lastUserPromptAt'
  | 'createdAt';

export interface SessionFamilyEntry<T extends DaemonSessionSummary> {
  session: T;
  time: number;
  height: number;
}

function ownTime(session: DaemonSessionSummary, sortBy: SessionSort) {
  if (sortBy === 'lastUserPromptAt') {
    const time = Date.parse(session.lastUserPromptAt ?? '');
    return Number.isFinite(time) ? time : Number.MIN_SAFE_INTEGER;
  }
  const created = Date.parse(session.createdAt ?? '') || 0;
  if (sortBy === 'createdAt') return created;
  return Math.max(
    Date.parse(session[sortBy] ?? session.updatedAt ?? '') || 0,
    created,
  );
}

export function sessionSortTime(
  session: DaemonSessionSummary,
  sortBy: SessionSort = 'updatedAt',
): number {
  const own = ownTime(session, sortBy);
  const group = Date.parse(session.groupSortAt ?? '');
  return sortBy !== 'createdAt' && !session.isArchived && group > own
    ? group
    : own;
}

export function sessionFamilyEntries<T extends DaemonSessionSummary>(
  sessions: T[],
  sortBy: SessionSort = 'updatedAt',
  filtered = false,
): SessionFamilyEntry<T>[] {
  if (sortBy === 'createdAt') {
    return sessions.map((session) => ({
      session,
      time: ownTime(session, sortBy),
      height: 0,
    }));
  }
  const key = (session: DaemonSessionSummary, id = session.sessionId) =>
    JSON.stringify([
      session.sourceType === 'standalone',
      session.workspaceCwd,
      id,
    ]);
  interface Node {
    session: DaemonSessionSummary;
    time: number;
    height: number;
    remaining: number;
  }
  const nodes = new Map<DaemonSessionSummary, Node>();
  const byKey = new Map<string, Node>();
  for (const session of sessions) {
    if (session.isArchived) continue;
    const node: Node = {
      session,
      time: filtered
        ? ownTime(session, sortBy)
        : sessionSortTime(session, sortBy),
      height: 0,
      remaining: 0,
    };
    nodes.set(session, node);
    byKey.set(key(session), node);
  }
  for (const session of sessions) {
    if (session.isArchived || !session.parentSessionId) continue;
    const parent = byKey.get(key(session, session.parentSessionId));
    if (parent) parent.remaining++;
  }
  const ready: Node[] = [];
  for (const node of nodes.values()) if (node.remaining === 0) ready.push(node);
  for (let index = 0; index < ready.length; index++) {
    const node = ready[index]!;
    if (!node.session.parentSessionId) continue;
    const parent = byKey.get(key(node.session, node.session.parentSessionId));
    if (!parent) continue;
    if (!node.session.isPinned && node.time >= parent.time) {
      parent.height =
        node.time > parent.time
          ? node.height + 1
          : Math.max(parent.height, node.height + 1);
      parent.time = node.time;
    }
    if (--parent.remaining === 0) ready.push(parent);
  }
  return sessions.map((session) => {
    if (session.isArchived) {
      return { session, time: ownTime(session, sortBy), height: 0 };
    }
    const node = nodes.get(session);
    if (!node || node.remaining > 0) {
      const own = ownTime(session, sortBy);
      return {
        session: session.groupSortAt
          ? { ...session, groupSortAt: undefined }
          : session,
        time: own,
        height: 0,
      };
    }
    const own = ownTime(session, sortBy);
    const next =
      node.time > own
        ? { ...session, groupSortAt: new Date(node.time).toISOString() }
        : session.groupSortAt
          ? { ...session, groupSortAt: undefined }
          : session;
    return { session: next, time: node.time, height: node.height };
  });
}

export function sessionFamilyRows<T extends DaemonSessionSummary>(
  sessions: T[],
  sortBy: SessionSort = 'updatedAt',
  filtered = false,
): T[] {
  return sessionFamilyEntries(sessions, sortBy, filtered).map(
    (entry) => entry.session,
  );
}

export function orderSessionFamilies<T extends DaemonSessionSummary>(
  sessions: T[],
  sortBy?: SessionSort,
  filtered = false,
) {
  if (
    sortBy === 'createdAt' ||
    !sessions.some((s) => s.parentSessionId || s.groupSortAt)
  )
    return sessions;
  return sessionFamilyEntries(sessions, sortBy, filtered)
    .sort(
      (a, b) =>
        Number(!!b.session.isPinned) - Number(!!a.session.isPinned) ||
        b.time - a.time ||
        b.height - a.height ||
        a.session.sessionId.localeCompare(b.session.sessionId),
    )
    .map((entry) => entry.session);
}
