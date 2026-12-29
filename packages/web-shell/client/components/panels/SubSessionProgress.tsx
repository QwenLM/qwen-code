/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useI18n } from '../../i18n';
import { formatDateTime } from '../../utils/formatDateTime';
import type { SubSessionFleetEntry } from './sub-session-fleet-model';

export function SubSessionProgress({ entry }: { entry: SubSessionFleetEntry }) {
  const { t } = useI18n();
  const { task, lastTurnAt, bucket } = entry;
  const running = task.status === 'running';
  const tracking = running ? task.trackingStatus : undefined;
  const notes = [
    entry.waitingForApproval && t('sidebar.waitingForApproval'),
    entry.waitingForAnswer && t('tasks.waitingForInput'),
    tracking === 'no-progress' &&
      t('sessionsOverview.subSessions.tracking.noProgress'),
  ].filter(Boolean);
  const now = Date.now();
  const ended =
    !running &&
    bucket !== 'unknown' &&
    bucket !== 'interrupted' &&
    task.endTime != null &&
    task.endTime >= task.startTime &&
    task.endTime <= now;
  const at = ended ? task.endTime : (lastTurnAt ?? task.startTime);
  const iso =
    typeof at === 'number' && at > 0 && at <= now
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
