/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import styles from './OverviewMobileLoadMore.module.css';

export interface OverviewMobileLoadMoreProps {
  readonly visibleCount: number;
  readonly totalCount: number;
  readonly remainingCount: number;
  readonly onLoadMore: () => void;
}

export function OverviewMobileLoadMore({
  visibleCount,
  totalCount,
  remainingCount,
  onLoadMore,
}: OverviewMobileLoadMoreProps) {
  const { t } = useI18n();
  if (remainingCount <= 0) return null;

  return (
    <div
      className={styles.loadMoreBar}
      data-web-shell-overview-mobile-load-more
    >
      <Button
        type="button"
        variant="outline"
        className={styles.loadMoreButton}
        data-web-shell-overview-mobile-load-more-button
        onClick={onLoadMore}
      >
        <span>
          {t('sessionsOverview.mobile.loadMore', { count: remainingCount })}
        </span>
        <span
          className={styles.progressText}
          data-web-shell-overview-mobile-load-more-progress
        >
          {t('sessionsOverview.mobile.loadedProgress', {
            count: visibleCount,
            total: totalCount,
          })}
        </span>
      </Button>
    </div>
  );
}
