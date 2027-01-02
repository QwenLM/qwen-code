/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useI18n } from '../../i18n';
import { formatDateTime } from '../../utils/formatDateTime';
import type { SubSessionFleetEntry } from './sub-session-fleet-model';

const MAX_DATE_MS = 8_640_000_000_000_000;

function isDisplayableTimestamp(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value > 0 &&
    value <= MAX_DATE_MS
  );
}

export function SubSessionProgress({ entry }: { entry: SubSessionFleetEntry }) {
  const { t } = useI18n();
  const { task, lastTurnAt, bucket } = entry;
  const running = bucket === 'running' || bucket === 'waiting';
  const tracking = task.status === 'running' ? task.trackingStatus : undefined;
  const notes = [
    entry.waitingForApproval && t('sidebar.waitingForApproval'),
    entry.waitingForAnswer && t('tasks.waitingForInput'),
    tracking === 'no-progress' &&
      t('sessionsOverview.subSessions.tracking.noProgress'),
  ].filter(Boolean);
  const reconciledCompleted =
    bucket === 'completed' && task.status !== 'completed';
  const endedAt =
    reconciledCompleted && isDisplayableTimestamp(lastTurnAt)
      ? lastTurnAt
      : task.endTime;
  const ended =
    !running &&
    bucket !== 'unknown' &&
    bucket !== 'interrupted' &&
    endedAt != null &&
    isDisplayableTimestamp(task.startTime) &&
    isDisplayableTimestamp(endedAt) &&
    endedAt >= task.startTime;
  const at = ended ? endedAt : (lastTurnAt ?? task.startTime);
  const iso = isDisplayableTimestamp(at)
    ? new Date(at).toISOString()
    : undefined;
  if (!iso && !notes.length) return null;
  return (
    <span className="block w-full min-w-0 ps-6 text-xs text-muted-foreground tabular-nums [overflow-wrap:anywhere]">
      {notes.join(' · ')}
      {notes.length > 0 && iso && ' · '}
      {iso && (
        <>
          {t(
            ended
              ? 'tasks.detail.endedAt'
              : lastTurnAt
                ? 'recap.lastTurn'
                : 'tasks.detail.startedAt',
          )}{' '}
          <time dateTime={iso}>{formatDateTime(iso)}</time>
        </>
      )}
    </span>
  );
}
