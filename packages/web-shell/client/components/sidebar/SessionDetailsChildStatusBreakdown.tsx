/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  CircleHelpIcon,
  ListTreeIcon,
  ShieldAlertIcon,
  TriangleAlertIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import { RunningRingIcon } from '../ui/running-ring';
import type { SessionTreeChildStatusCounts } from './sessionTree';
import styles from './WebShellSidebar.module.css';

export type SessionDetailsChildStatusRowKind =
  | 'running'
  | 'approval'
  | 'input'
  | 'continuation'
  | 'error'
  | 'unread'
  | 'idle';

interface BreakdownRow {
  kind: SessionDetailsChildStatusRowKind;
  label: string;
  count: number;
}

function renderBreakdownIcon(kind: SessionDetailsChildStatusRowKind) {
  switch (kind) {
    case 'running':
      return <RunningRingIcon />;
    case 'approval':
      return <ShieldAlertIcon aria-hidden="true" />;
    case 'input':
      return <CircleHelpIcon aria-hidden="true" />;
    case 'error':
      return <TriangleAlertIcon aria-hidden="true" />;
    case 'continuation':
    case 'unread':
      return (
        <span className={styles.sessionDetailsChildDot} aria-hidden="true" />
      );
    case 'idle':
      return (
        <span
          className={styles.sessionDetailsChildDotIdle}
          aria-hidden="true"
        />
      );
  }
}

export function SessionDetailsChildStatusBreakdown({
  childSessionCount,
  childStatusCounts,
}: {
  childSessionCount: number;
  childStatusCounts?: SessionTreeChildStatusCounts;
}) {
  const { t } = useI18n();
  const headerLabel = t('sidebar.subSessions', { count: childSessionCount });
  const rows: BreakdownRow[] = [];

  if (
    childStatusCounts &&
    childStatusCounts.total > 0 &&
    childStatusCounts.total === childSessionCount
  ) {
    const candidates: ReadonlyArray<BreakdownRow> = [
      {
        kind: 'running',
        label: t('sidebar.running'),
        count: childStatusCounts.running,
      },
      {
        kind: 'approval',
        label: t('sidebar.waitingForApproval'),
        count: childStatusCounts.approval,
      },
      {
        kind: 'input',
        label: t('sidebar.userInputNeeded'),
        count: childStatusCounts.input,
      },
      {
        kind: 'continuation',
        label: t('sidebar.continuationNeeded'),
        count: childStatusCounts.continuation,
      },
      {
        kind: 'error',
        label: t('sidebar.subSessionStatusError'),
        count: childStatusCounts.error,
      },
      {
        kind: 'unread',
        label: t('sidebar.completedUnread'),
        count: childStatusCounts.unread,
      },
      {
        kind: 'idle',
        label: t('sessionsOverview.status.idle'),
        count: childStatusCounts.idle,
      },
    ];
    for (const row of candidates) {
      if (row.count > 0) rows.push(row);
    }
  }

  return (
    <div
      className={styles.sessionDetailsChildrenGroup}
      data-web-shell-session-details-children=""
    >
      <div className={styles.sessionDetailsRow}>
        <ListTreeIcon aria-hidden="true" />
        <span>{headerLabel}</span>
      </div>
      {rows.length > 0 && (
        <ul
          className={styles.sessionDetailsChildStatuses}
          data-web-shell-session-details-child-statuses=""
          aria-label={headerLabel}
        >
          {rows.map((row) => (
            <li
              key={row.kind}
              className={styles.sessionDetailsChildStatusRow}
              data-web-shell-child-status-row={row.kind}
            >
              <span
                className={styles.sessionDetailsChildStatusIcon}
                data-child-status-tone={row.kind}
                aria-hidden="true"
              >
                {renderBreakdownIcon(row.kind)}
              </span>
              <span className={styles.sessionDetailsChildStatusLabel}>
                {row.label}
              </span>{' '}
              <span
                className={styles.sessionDetailsChildStatusCount}
                data-web-shell-child-status-count={row.count}
              >
                {row.count}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
