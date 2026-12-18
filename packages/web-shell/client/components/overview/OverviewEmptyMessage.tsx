/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useI18n } from '../../i18n';
import styles from '../SessionOverviewPanel.module.css';

export interface OverviewEmptyMessageProps {
  readonly loading: boolean;
  readonly error?: Error;
  readonly cardCount: number;
  readonly searchQuery: string;
  readonly statusFilter: string;
  readonly excludedWorkspaceCount: number;
}

export function OverviewEmptyMessage({
  loading,
  error,
  cardCount,
  searchQuery,
  statusFilter,
  excludedWorkspaceCount,
}: OverviewEmptyMessageProps) {
  const { t } = useI18n();
  return (
    <span className={styles.emptyMessage}>
      {loading
        ? t('sessionsOverview.loading')
        : error
          ? `${t('sessionsOverview.loadFailed')}: ${error.message}`
          : cardCount ||
              searchQuery.trim() ||
              statusFilter !== 'all' ||
              excludedWorkspaceCount
            ? t('sessionsOverview.noData')
            : t('sessionsOverview.empty')}
    </span>
  );
}
