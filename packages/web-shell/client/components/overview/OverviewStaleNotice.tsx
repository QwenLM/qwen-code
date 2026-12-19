/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useI18n } from '../../i18n';
import styles from '../SessionOverviewPanel.module.css';

export function OverviewStaleNotice() {
  const { t } = useI18n();
  return (
    <div
      className={styles.notice}
      role="status"
      data-web-shell-overview-stale-notice
    >
      {t('sessionsOverview.staleRetainedNotice')}
    </div>
  );
}
