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
  const gateStatus = task.gate ? task.gateStatus : undefined;
  const gate = gateStatus?.lastOutcome;
  const activity = latestActivity(task);
  const hasActivity = activity !== null;
  const gateUnsupported = Boolean(task.gate && task.gateSchedulingUnsupported);
  const showGate =
    !gateUnsupported &&
    gateStatus &&
    (gate === 'failed' ||
      gate === 'blocked' ||
      !run ||
      gateStatus.lastAt >= run.at);
  const runGate =
    run?.gate === 'failed'
      ? 'failed'
      : run?.gate === 'blocked'
        ? 'blocked'
        : undefined;
  const showRun =
    run !== undefined &&
    (run.sessionDispatchFailed ||
      (activity?.kind === 'run' &&
        (runGate ? !(showGate && gate === runGate) : true)));
  return (
    <div className={styles.cardStatus}>
      {gateUnsupported && (
        <span className={styles.caution}>
          {t('scheduledTasks.gate.unsupportedShort')}
        </span>
      )}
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
          <span>
            {t('scheduledTasks.previousCheck', {
              result: t(outcomes[runGate]),
            })}
          </span>
        ) : (
          <span>{t('scheduledTasks.triggered')}</span>
        )
      ) : (
        !showGate &&
        !gateUnsupported && (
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
