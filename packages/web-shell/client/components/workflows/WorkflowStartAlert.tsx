/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WorkflowStartError } from '../../daemon/session/workflow-start-error';
import { useI18n } from '../../i18n';
import styles from './WorkflowRunsPage.module.css';

export function WorkflowStartAlert({ error }: { error: WorkflowStartError }) {
  const { t } = useI18n();
  return (
    <div
      className={styles.error}
      role="alert"
      data-workflow-start-error={error}
    >
      {t(`workflowRuns.${error}`)}
    </div>
  );
}
