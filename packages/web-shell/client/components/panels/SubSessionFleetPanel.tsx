/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  DaemonSessionSubSessionTaskStatus,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  CheckCircle2Icon,
  CircleHelpIcon,
  GitBranchIcon,
  LoaderCircleIcon,
  MessageSquareIcon,
  SquareStopIcon,
  XCircleIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import { isManagedSubSessionTask } from '../../utils/managed-sub-session';
import { PrQuickSignalBadge } from '../monitor/PrQuickSignalBadge';
import {
  buildSubSessionFleetEntries,
  filterSubSessionFleet,
  fleetStatusNotes,
  isSubSessionIssueBucket,
  summarizeSubSessionFleet,
  type SubSessionFleetBucket,
  type SubSessionFleetFilter,
} from './sub-session-fleet-model';
import { SubSessionProgress } from './SubSessionProgress';
import { RunningRingIcon } from '../ui/running-ring';
import styles from './EnvironmentPanel.module.css';

export interface SubSessionFleetPanelProps {
  subSessions: readonly DaemonSessionSubSessionTaskStatus[];
  acknowledged?: ReadonlySet<DaemonSessionSubSessionTaskStatus>;
  baseWorkspaceCwd?: string;
  catalogSummaries?: ReadonlyMap<string, DaemonSessionSummary>;
  onOpenSubSession?: (task: DaemonSessionSubSessionTaskStatus) => void;
  onCancelSubSession?: (
    task: DaemonSessionSubSessionTaskStatus,
  ) => Promise<void> | void;
  cancellingSubSessionIds?: ReadonlySet<string>;
}

function statusLabelKey(bucket: SubSessionFleetBucket): string {
  switch (bucket) {
    case 'waiting':
      return 'sidebar.userInputNeeded';
    case 'running':
      return 'tasks.running';
    case 'completed':
      return 'tasks.completed';
    case 'unknown':
      return 'subSessionFleet.unknown';
    case 'interrupted':
      return 'restartRecovery.interrupted';
    case 'failed':
      return 'tasks.failed';
    case 'cancelled':
      return 'tasks.cancelled';
  }
}

function SubSessionBucketIcon({ bucket }: { bucket: SubSessionFleetBucket }) {
  switch (bucket) {
    case 'unknown':
    case 'interrupted':
    case 'waiting':
      return <CircleHelpIcon aria-hidden="true" />;
    case 'running':
      return <RunningRingIcon />;
    case 'completed':
      return <CheckCircle2Icon aria-hidden="true" />;
    case 'failed':
    case 'cancelled':
      return <XCircleIcon aria-hidden="true" />;
  }
}

export function SubSessionFleetPanel({
  subSessions,
  acknowledged,
  baseWorkspaceCwd,
  catalogSummaries,
  onOpenSubSession,
  onCancelSubSession,
  cancellingSubSessionIds,
}: SubSessionFleetPanelProps) {
  const { t } = useI18n();
  const [filter, setFilter] = useState<SubSessionFleetFilter>('all');
  const selectionHadMatchesRef = useRef(false);

  const entries = useMemo(
    () =>
      buildSubSessionFleetEntries(subSessions, {
        baseWorkspaceCwd,
        catalogSummaries,
      }),
    [baseWorkspaceCwd, catalogSummaries, subSessions],
  );

  const history = entries.filter(
    ({ task, bucket }) =>
      isSubSessionIssueBucket(bucket) && acknowledged?.has(task),
  );
  const current = entries.filter(
    ({ task, bucket }) =>
      !(isSubSessionIssueBucket(bucket) && acknowledged?.has(task)),
  );
  const summary = summarizeSubSessionFleet(current);
  const filteredEntries = filterSubSessionFleet(current, filter);
  const selectFilter = (nextFilter: SubSessionFleetFilter) => {
    selectionHadMatchesRef.current =
      nextFilter === 'all' ||
      filterSubSessionFleet(current, nextFilter).length > 0;
    setFilter(nextFilter);
  };
  useLayoutEffect(() => {
    if (filter === 'all') return;
    if (summary.total < 2) {
      setFilter('all');
      return;
    }
    if (filteredEntries.length > 0) {
      selectionHadMatchesRef.current = true;
      return;
    }
    if (selectionHadMatchesRef.current) {
      setFilter('all');
    }
  }, [filter, filteredEntries.length, summary.total]);

  const notes = fleetStatusNotes(summary, t);
  const showFleetOverview = summary.total >= 2;
  const totalSafe = Math.max(summary.total, 1);

  const filterChips: ReadonlyArray<{
    id: SubSessionFleetFilter;
    label: string;
    count: number;
  }> = [
    { id: 'all', label: t('subSessionFleet.filter.all'), count: summary.total },
    {
      id: 'running',
      label: t('subSessionFleet.filter.running'),
      count: summary.running,
    },
    {
      id: 'waiting',
      label: t('subSessionFleet.filter.waiting'),
      count: summary.waiting,
    },
    {
      id: 'issues',
      label: t('subSessionFleet.filter.issues'),
      count: summary.failed + summary.interrupted + summary.unknown,
    },
    {
      id: 'failed',
      label: t('subSessionFleet.filter.failed'),
      count: summary.failed,
    },
    {
      id: 'completed',
      label: t('subSessionFleet.filter.completed'),
      count: summary.completed,
    },
  ];

  return (
    <div data-testid="sub-session-fleet-panel">
      {showFleetOverview && (
        <div
          className="mb-2.5 space-y-2 rounded-lg border border-border/80 bg-muted/30 p-2"
          data-testid="sub-session-fleet-overview"
        >
          <div className="flex items-center justify-between gap-2 text-[11px] tabular-nums">
            <span className="font-medium text-foreground">
              {t('subSessionFleet.summary', {
                completed: summary.completed,
                total: summary.total,
              })}
            </span>
            <span className="flex flex-wrap items-center gap-1.5 text-[10px]">
              {summary.running > 0 && (
                <span className="text-primary">
                  {t('subSessionFleet.count.running', {
                    count: summary.running,
                  })}
                </span>
              )}
              {summary.waiting > 0 && (
                <span className="text-[var(--warning-color)]">
                  {t('subSessionFleet.count.waiting', {
                    count: summary.waiting,
                  })}
                </span>
              )}
              {notes && (
                <span className="text-[var(--warning-color)]">{notes}</span>
              )}
              {summary.failed > 0 && (
                <span className="text-[var(--error-color)]">
                  {t('subSessionFleet.count.failed', {
                    count: summary.failed,
                  })}
                </span>
              )}
            </span>
          </div>

          <div
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={summary.total}
            aria-valuenow={summary.completed}
            aria-label={[
              t('subSessionFleet.progressLabel', {
                completed: summary.completed,
                running: summary.running,
                waiting: summary.waiting,
                failed: summary.failed,
                total: summary.total,
              }),
              notes,
            ]
              .filter(Boolean)
              .join(' · ')}
            className="flex h-1.5 w-full overflow-hidden rounded-full bg-muted"
          >
            {summary.completed > 0 && (
              <span
                className="h-full bg-[var(--success-color)] transition-all"
                style={{ width: `${(summary.completed / totalSafe) * 100}%` }}
              />
            )}
            {summary.running > 0 && (
              <span
                className="h-full bg-primary transition-all"
                style={{ width: `${(summary.running / totalSafe) * 100}%` }}
              />
            )}
            {summary.waiting > 0 && (
              <span
                className="h-full bg-[var(--warning-color)] transition-all"
                style={{ width: `${(summary.waiting / totalSafe) * 100}%` }}
              />
            )}
            {summary.interrupted + summary.unknown > 0 && (
              <span
                className="h-full bg-[var(--warning-color)] transition-all"
                style={{
                  width: `${((summary.interrupted + summary.unknown) / totalSafe) * 100}%`,
                }}
              />
            )}
            {summary.failed > 0 && (
              <span
                className="h-full bg-[var(--error-color)] transition-all"
                style={{ width: `${(summary.failed / totalSafe) * 100}%` }}
              />
            )}
          </div>

          <div
            className="flex flex-wrap gap-1"
            role="group"
            aria-label={t('environment.subSessions')}
          >
            {filterChips.map((chip) => {
              const active = filter === chip.id;
              return (
                <button
                  key={chip.id}
                  type="button"
                  aria-pressed={active}
                  data-testid={`sub-session-fleet-filter-${chip.id}`}
                  className={`${styles.fleetFilterChip} inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium tabular-nums transition-colors ${
                    active
                      ? 'border-primary bg-primary text-primary-foreground'
                      : 'border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground'
                  }`}
                  onClick={() => selectFilter(chip.id)}
                >
                  <span>{chip.label}</span>
                  <span>{chip.count}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {filteredEntries.length > 0 ? (
        renderRows(filteredEntries)
      ) : summary.total > 0 ? (
        <div className="space-y-1.5 py-2 text-center text-xs text-muted-foreground">
          <p>{t('subSessionFleet.filterEmpty')}</p>
          {filter !== 'all' && (
            <button
              type="button"
              className={`${styles.fleetFilterReset} text-xs font-medium text-primary hover:underline`}
              onClick={() => selectFilter('all')}
            >
              {t('subSessionFleet.filterReset')}
            </button>
          )}
        </div>
      ) : null}
      {history.length > 0 && (
        <details className="mt-2 text-xs text-muted-foreground">
          <summary className="cursor-pointer py-2">
            {t('subSessionFleet.history')} · {history.length}
          </summary>
          {renderRows(history)}
        </details>
      )}
    </div>
  );

  function renderRows(rows: typeof entries) {
    return (
      <ul className={styles.tasks}>
        {rows.map((entry) => {
          const { task, bucket } = entry;
          const statusText = t(
            task.status === 'running' && task.trackingStatus === 'lost-contact'
              ? 'sessionsOverview.subSessions.tracking.lostContact'
              : statusLabelKey(bucket),
          );
          const cancelling =
            cancellingSubSessionIds?.has(task.sessionId) ?? false;
          const hasDetails =
            Boolean(entry.gitBranch) || Boolean(entry.prSignal);

          return (
            <li
              key={task.id}
              className="flex flex-col gap-1"
              data-testid="sub-session-fleet-row"
              data-bucket={bucket}
            >
              <div className="flex min-w-0 items-center gap-1">
                <button
                  type="button"
                  className={`${styles.task} flex-1`}
                  data-testid="environment-sub-session"
                  disabled={!onOpenSubSession}
                  onClick={() => onOpenSubSession?.(task)}
                >
                  <span className={styles.taskIcon}>
                    <MessageSquareIcon aria-hidden="true" />
                  </span>
                  <span
                    className={styles.taskLabel}
                    data-managed={
                      isManagedSubSessionTask(task) ? '' : undefined
                    }
                  >
                    <span
                      className={styles.taskName}
                      title={entry.displayLabel}
                    >
                      {entry.displayLabel}
                    </span>
                    {entry.location && (
                      <span
                        className={styles.agentTag}
                        data-testid="environment-sub-session-location"
                        title={task.daemonLink ?? task.workspaceCwd}
                      >
                        {entry.location}
                      </span>
                    )}
                  </span>
                  <span
                    className={styles.taskStatus}
                    data-status={bucket}
                    data-tracking-status={
                      task.status === 'running'
                        ? task.trackingStatus
                        : undefined
                    }
                  >
                    <SubSessionBucketIcon bucket={bucket} />
                    <span>{statusText}</span>
                  </span>
                </button>

                {entry.canCancel && onCancelSubSession && (
                  <button
                    type="button"
                    disabled={cancelling}
                    data-testid="sub-session-fleet-stop"
                    aria-label={t('subSessionFleet.stopAction', {
                      name: [
                        entry.displayLabel,
                        entry.location,
                        ...(entry.displayLabel.includes(entry.task.id)
                          ? []
                          : [entry.task.id]),
                      ]
                        .filter(Boolean)
                        .join(' · '),
                    })}
                    title={
                      cancelling
                        ? t('subSessionFleet.stopping')
                        : t('subSessionFleet.stopShort')
                    }
                    className="inline-flex size-11 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-destructive/15 hover:text-destructive focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50 sm:size-7"
                    onClick={() => void onCancelSubSession(task)}
                  >
                    {cancelling ? (
                      <LoaderCircleIcon
                        className="size-3.5 animate-spin"
                        aria-hidden="true"
                      />
                    ) : (
                      <SquareStopIcon className="size-3.5" aria-hidden="true" />
                    )}
                  </button>
                )}
              </div>

              <SubSessionProgress entry={entry} />
              {hasDetails && (
                <div className="flex flex-wrap items-center gap-1.5 ps-6 pb-1">
                  {entry.gitBranch && (
                    <span
                      className="inline-flex max-w-full items-center gap-1 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
                      title={entry.gitBranch}
                    >
                      <GitBranchIcon
                        className="size-2.5 shrink-0"
                        aria-hidden="true"
                      />
                      <span className="truncate">{entry.gitBranch}</span>
                    </span>
                  )}
                  {entry.prSignal && (
                    <PrQuickSignalBadge signal={entry.prSignal} />
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    );
  }
}
