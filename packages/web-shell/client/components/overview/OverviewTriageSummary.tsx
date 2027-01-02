/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useI18n } from '../../i18n';
import {
  OVERVIEW_TRIAGE_REASON_ORDER,
  type OverviewTriageFilter,
  type OverviewTriageReason,
} from './overview-triage';
import styles from './OverviewTriageSummary.module.css';

export interface OverviewTriageSummaryProps {
  readonly summary: {
    readonly total: number;
    readonly counts: Record<OverviewTriageReason, number>;
  };
  readonly activeFilter: OverviewTriageFilter | null;
  readonly onFilterChange: (filter: OverviewTriageFilter | null) => void;
}

export function OverviewTriageSummary({
  summary,
  activeFilter,
  onFilterChange,
}: OverviewTriageSummaryProps) {
  const { t } = useI18n();
  return (
    <div
      className={styles.triage}
      data-web-shell-overview-triage
      role="group"
      aria-label={t('sessionsOverview.triage.label')}
    >
      <button
        type="button"
        className={
          activeFilter === 'all'
            ? `${styles.button} ${styles.buttonActive}`
            : styles.button
        }
        aria-pressed={activeFilter === 'all'}
        data-web-shell-overview-triage-filter="all"
        onClick={() => onFilterChange(activeFilter === 'all' ? null : 'all')}
      >
        {t('sessionsOverview.triage.actionable', { count: summary.total })}
      </button>
      {OVERVIEW_TRIAGE_REASON_ORDER.map((reason) => {
        const count = summary.counts[reason];
        const active = activeFilter === reason;
        if (count <= 0 && !active) return null;
        return (
          <button
            key={reason}
            type="button"
            className={
              active ? `${styles.button} ${styles.buttonActive}` : styles.button
            }
            aria-pressed={active}
            data-web-shell-overview-triage-filter={reason}
            onClick={() => onFilterChange(active ? null : reason)}
          >
            {t(`sessionsOverview.triage.${reason}`)}
            <span className={styles.count}>{count}</span>
          </button>
        );
      })}
    </div>
  );
}
