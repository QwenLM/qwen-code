import { Fragment, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { SIDEBAR_SESSION_PREVIEW_LIMIT } from '../../constants/sessions';
import { useI18n } from '../../i18n';
import type { ActivityEntry } from './activity-model';
import { sessionFamilyEntries, sessionSortTime } from './session-family-time';
import { SessionGroupSection } from './SessionGroupSection';
import { SessionList } from './SessionList';
import type { SessionSort } from './SessionSortMenu';
import { WorkingSessionsFold } from './WorkingSessionsFold';
import { partitionWorkingEntries } from './working-fold';
import styles from './WebShellSidebar.module.css';

export type ActivityDateGroupId = 'today' | 'thisWeek' | 'last30Days' | 'older';

const GROUP_IDS: readonly ActivityDateGroupId[] = [
  'today',
  'thisWeek',
  'last30Days',
  'older',
];

function localDayStart(now: number): number {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function localDateKey(date: Date): number {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
}

export function groupActivityDateSessions(
  entries: readonly ActivityEntry[],
  sortBy: SessionSort,
  now = Date.now(),
): Array<{ id: ActivityDateGroupId; entries: ActivityEntry[] }> {
  const todayKey = localDateKey(new Date(now));
  const weekStart = new Date(localDayStart(now));
  weekStart.setDate(weekStart.getDate() - ((weekStart.getDay() + 6) % 7));
  weekStart.setHours(0, 0, 0, 0);
  const weekStartKey = localDateKey(weekStart);
  const last30Start = new Date(localDayStart(now));
  last30Start.setDate(last30Start.getDate() - 29);
  last30Start.setHours(0, 0, 0, 0);
  const last30StartKey = localDateKey(last30Start);
  const groups = new Map<ActivityDateGroupId, ActivityEntry[]>();
  const resolved = sessionFamilyEntries(
    entries.map((entry) => entry.session),
    sortBy,
  );
  const sorted = entries
    .map((entry, index) => {
      const result = resolved[index]!;
      return {
        entry: { ...entry, session: result.session },
        time: result.time,
        height: result.height,
      };
    })
    .sort(
      (a, b) =>
        b.time - a.time ||
        b.height - a.height ||
        a.entry.session.sessionId.localeCompare(b.entry.session.sessionId) ||
        a.entry.key.localeCompare(b.entry.key),
    )
    .map((item) => item.entry);
  for (const entry of sorted) {
    const activityKey = localDateKey(
      new Date(
        sessionSortTime(
          entry.session,
          sortBy === 'lastUserPromptAt' && !entry.session.groupSortAt
            ? 'updatedAt'
            : sortBy,
        ),
      ),
    );
    const id =
      activityKey >= todayKey
        ? 'today'
        : activityKey >= weekStartKey
          ? 'thisWeek'
          : activityKey >= last30StartKey
            ? 'last30Days'
            : 'older';
    const group = groups.get(id) ?? [];
    group.push(entry);
    groups.set(id, group);
  }
  return GROUP_IDS.flatMap((id) => {
    const group = groups.get(id);
    return group ? [{ id, entries: group }] : [];
  });
}

interface ActivityDateSessionsProps {
  entries: readonly ActivityEntry[];
  sortBy: SessionSort;
  loading: boolean;
  unavailable: boolean;
  hasMore: boolean;
  onRetry: () => void;
  renderSession: (entry: ActivityEntry) => ReactNode;
  editingSessionIdentity?: string | null;
  sessionIdentity: (session: DaemonSessionSummary) => string;
  /** Fold autonomously running sessions without attention needs into a collapsible Working section. */
  foldWorking?: boolean;
  /** True only when the active rename editor is hosted by Recent. */
  editingRecent?: boolean;
  isCurrentSession?: (session: DaemonSessionSummary) => boolean;
  isSessionUnread?: (session: DaemonSessionSummary) => boolean;
}

export function ActivityDateSessions({
  entries,
  sortBy,
  loading,
  unavailable,
  hasMore,
  onRetry,
  renderSession,
  editingSessionIdentity = null,
  sessionIdentity,
  foldWorking = false,
  editingRecent = false,
  isCurrentSession,
  isSessionUnread,
}: ActivityDateSessionsProps) {
  const effectiveEditingIdentity = editingRecent
    ? null
    : editingSessionIdentity;
  const { t } = useI18n();
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [dayStart, setDayStart] = useState(() => localDayStart(Date.now()));
  useEffect(() => {
    const nextDay = new Date(dayStart);
    nextDay.setDate(nextDay.getDate() + 1);
    nextDay.setHours(0, 0, 0, 0);
    const timer = setTimeout(
      () => setDayStart(localDayStart(Date.now())),
      Math.max(0, nextDay.getTime() - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [dayStart]);
  const partitionedEntries = useMemo(() => {
    const unreadIdentities = new Set<string>();
    for (const candidate of entries) {
      if (candidate.unread) {
        unreadIdentities.add(sessionIdentity(candidate.session));
      }
    }
    return partitionWorkingEntries(entries, (entry) => entry.session, {
      enabled: foldWorking,
      getScope: (entry) => entry.session.workspaceCwd,
      isCurrentSession,
      isSessionUnread: (session) =>
        isSessionUnread?.(session) === true ||
        unreadIdentities.has(sessionIdentity(session)),
      isEditingSession:
        effectiveEditingIdentity !== null
          ? (session) => sessionIdentity(session) === effectiveEditingIdentity
          : undefined,
    });
  }, [
    effectiveEditingIdentity,
    entries,
    foldWorking,
    isCurrentSession,
    isSessionUnread,
    sessionIdentity,
  ]);
  const groups = useMemo(
    () =>
      groupActivityDateSessions(partitionedEntries.active, sortBy, dayStart),
    [dayStart, partitionedEntries.active, sortBy],
  );
  const workingEntries = useMemo(
    () =>
      groupActivityDateSessions(
        partitionedEntries.working,
        sortBy,
        dayStart,
      ).flatMap((group) => group.entries),
    [dayStart, partitionedEntries.working, sortBy],
  );

  return (
    <SessionList className="flex flex-col" scope={sortBy}>
      {unavailable && (
        <button className={styles.retry} type="button" onClick={onRetry}>
          {t('sidebar.loadFailed')}
        </button>
      )}
      {loading && (
        <div className="px-3 py-1 text-xs text-muted-foreground" role="status">
          {t('common.loading')}
        </div>
      )}
      {!loading &&
        !unavailable &&
        !hasMore &&
        groups.length === 0 &&
        workingEntries.length === 0 && (
          <div className="px-3 py-1 text-xs text-muted-foreground">
            {t('sidebar.noSessions')}
          </div>
        )}
      {groups.map((group) => {
        const label =
          group.id === 'today'
            ? t('activity.today')
            : group.id === 'thisWeek'
              ? t('sidebar.groupThisWeek')
              : group.id === 'last30Days'
                ? t('sidebar.groupLast30Days')
                : t('sidebar.groupOlder');
        const editingIndex =
          effectiveEditingIdentity === null
            ? -1
            : group.entries.findIndex(
                (entry) =>
                  sessionIdentity(entry.session) === effectiveEditingIdentity,
              );
        const expanded = !collapsed.has(group.id) || editingIndex >= 0;
        return (
          <SessionGroupSection
            key={group.id}
            id={group.id}
            label={label}
            count={group.entries.length}
            expanded={expanded}
            itemCount={group.entries.length}
            renderChildren={(visibleCount) =>
              group.entries
                .slice(0, visibleCount)
                .map((entry) => (
                  <Fragment key={entry.key}>{renderSession(entry)}</Fragment>
                ))
            }
            limitSessions={editingIndex < SIDEBAR_SESSION_PREVIEW_LIMIT}
            onToggle={() =>
              setCollapsed((current) => {
                const next = new Set(current);
                if (next.has(group.id)) next.delete(group.id);
                else next.add(group.id);
                return next;
              })
            }
          />
        );
      })}
      {hasMore && !loading && !unavailable && (
        <div className="px-3 py-1 text-xs text-muted-foreground" role="status">
          {t('common.loading')}
        </div>
      )}
      <WorkingSessionsFold
        scopeId="activity-date"
        count={workingEntries.length}
        itemCount={workingEntries.length}
        renderChildren={(limit) =>
          workingEntries
            .slice(0, limit)
            .map((entry) => (
              <Fragment key={entry.key}>{renderSession(entry)}</Fragment>
            ))
        }
      />
    </SessionList>
  );
}
