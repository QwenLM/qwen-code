/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonScheduledTask } from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { latestActivityAt } from './scheduled-task-activity';
import { latestTaskRun } from './scheduled-task-attention';
import styles from './ScheduledTasksDialog.module.css';

const outcomes = {
  failed: 'scheduledTasks.runKind.gateFailed',
  blocked: 'scheduledTasks.runKind.gateBlocked',
  quiet: 'scheduledTasks.quiet',
  delivered: 'scheduledTasks.delivered',
} as const;

export function ScheduledTaskStatus({ task }: { task: DaemonScheduledTask }) {
  const { t } = useI18n();
  const run = latestTaskRun(task.runs);
  const gate = task.gate ? task.gateStatus?.lastOutcome : undefined;
  const hasActivity = latestActivityAt(task) !== null;
  return (
    <div className={styles.cardStatus}>
      {gate && (
        <span
          className={
            gate === 'failed' || gate === 'blocked' ? styles.warning : undefined
          }
        >
          {t(outcomes[gate])}
        </span>
      )}
      {run ? (
        run.sessionDispatchFailed ? (
          <span className={!run.sessionId ? styles.warning : undefined}>
            {t(
              run.sessionId
                ? 'scheduledTasks.fallback'
                : 'scheduledTasks.dispatchFailed',
            )}
          </span>
        ) : (
          <span>
            {t(
              run.withheld
                ? 'scheduledTasks.runKind.withheld'
                : 'scheduledTasks.triggered',
            )}
          </span>
        )
      ) : (
        !gate && (
          <span>
            {t(
              hasActivity
                ? 'scheduledTasks.triggered'
                : 'scheduledTasks.noTrigger',
            )}
          </span>
        )
      )}
    </div>
  );
}
