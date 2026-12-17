import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import type { SessionSort } from './SessionSortMenu';

function ownTime(session: DaemonSessionSummary, sortBy: SessionSort) {
  const time = Date.parse(session[sortBy] ?? '');
  if (sortBy === 'createdAt') return time || 0;
  if (sortBy === 'lastUserPromptAt')
    return Number.isFinite(time) ? time : Number.MIN_SAFE_INTEGER;
  return Math.max(
    Number.isFinite(time) ? time : Date.parse(session.updatedAt ?? '') || 0,
    Date.parse(session.createdAt ?? '') || 0,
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

export function sessionFamilyRows<T extends DaemonSessionSummary>(
  sessions: T[],
  sortBy: SessionSort = 'updatedAt',
  filtered = false,
): T[] {
  if (sortBy === 'createdAt') return sessions;
  const key = (session: DaemonSessionSummary, id = session.sessionId) =>
    JSON.stringify([
      session.sourceType === 'standalone',
      session.workspaceCwd,
      id,
    ]);
  const active = new Map<string, DaemonSessionSummary>();
  for (const session of sessions) {
    if (!session.isArchived) active.set(key(session), session);
  }
  const times = new Map<DaemonSessionSummary, number>();
  for (const session of active.values()) {
    // Local filters can exclude descendants counted by the server.
    const time = filtered
      ? ownTime(session, sortBy)
      : sessionSortTime(session, sortBy);
    let current: DaemonSessionSummary | undefined = session;
    // An equal or newer value already propagated up this path, including cycles.
    while (current && time > (times.get(current) ?? -Infinity)) {
      times.set(current, time);
      current = current.parentSessionId
        ? active.get(key(current, current.parentSessionId))
        : undefined;
    }
  }
  return sessions.map((session) => {
    const time = times.get(session);
    if (time === undefined) return session;
    if (time > ownTime(session, sortBy))
      return { ...session, groupSortAt: new Date(time).toISOString() };
    return session.groupSortAt
      ? { ...session, groupSortAt: undefined }
      : session;
  });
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
  return sessionFamilyRows(sessions, sortBy, filtered).sort(
    (a, b) =>
      Number(!!b.isPinned) - Number(!!a.isPinned) ||
      sessionSortTime(b, sortBy) - sessionSortTime(a, sortBy),
  );
}
