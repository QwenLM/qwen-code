/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useI18n } from '../../i18n';
import styles from './WorkspaceSection.module.css';

const SKELETON_ROW_WIDTHS = ['74%', '58%', '66%'] as const;

export function WorkspaceSessionsSkeleton({
  rows = SKELETON_ROW_WIDTHS.length,
}: {
  rows?: number;
}) {
  const { t } = useI18n();
  const count = Math.max(1, Math.min(rows, SKELETON_ROW_WIDTHS.length));
  return (
    <div
      className={styles.skeletonList}
      role="status"
      aria-busy="true"
      aria-label={t('common.loading')}
      data-web-shell-workspace-sessions-loading=""
    >
      {SKELETON_ROW_WIDTHS.slice(0, count).map((width, index) => (
        <div
          key={index}
          className={styles.skeletonRow}
          aria-hidden="true"
          data-web-shell-workspace-skeleton-row=""
        >
          <span className={styles.skeletonBar} style={{ width }} />
        </div>
      ))}
    </div>
  );
}
