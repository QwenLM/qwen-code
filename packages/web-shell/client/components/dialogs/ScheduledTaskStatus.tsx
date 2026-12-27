/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonScheduledTask } from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { latestActivity } from './scheduled-task-activity';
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
  const activity = latestActivity(task);
  const hasActivity = activity !== null;
  const showGate =
    gate !== undefined &&
    (gate === 'failed' ||
      gate === 'blocked' ||
      !run ||
      run.sessionDispatchFailed ||
      activity?.kind !== 'run');
  const runGate =
    run?.gate === 'failed'
      ? 'failed'
      : run?.gate === 'blocked'
        ? 'blocked'
        : undefined;
  const showRun =
    run !== undefined &&
    (run.sessionDispatchFailed
      ? true
      : run.withheld
        ? true
        : runGate
          ? !(showGate && gate === runGate)
          : showGate
            ? activity?.kind === 'run'
            : true);
  return (
    <div className={styles.cardStatus}>
      {showGate && gate && (
        <span
          className={
            gate === 'failed' || gate === 'blocked' ? styles.warning : undefined
          }
        >
          {t(outcomes[gate])}
        </span>
      )}
      {run && showRun ? (
        run.sessionDispatchFailed ? (
          <span className={!run.sessionId ? styles.warning : undefined}>
            {t(
              run.sessionId
                ? 'scheduledTasks.fallback'
                : 'scheduledTasks.dispatchFailed',
            )}
          </span>
        ) : run.withheld ? (
          <span>{t('scheduledTasks.runKind.withheld')}</span>
        ) : runGate ? (
          <span className={styles.warning}>{t(outcomes[runGate])}</span>
        ) : (
          <span>{t('scheduledTasks.triggered')}</span>
        )
      ) : (
        !showGate && (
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
