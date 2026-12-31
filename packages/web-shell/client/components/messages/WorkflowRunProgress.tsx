/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionWorkflowTaskStatus } from '@qwen-code/sdk/daemon';
import type { ReactNode } from 'react';
import { useI18n } from '../../i18n';
import { formatContextTokens } from '../../utils/formatTokenCount';
import { workflowRunProgressMessages } from './workflow-run-progress-messages';
import styles from './WorkflowExecutionView.module.css';

export function WorkflowRunProgress({
  task,
  actions,
}: {
  task: DaemonSessionWorkflowTaskStatus;
  actions?: ReactNode;
}) {
  const { t, language } = useI18n();
  const copy =
    import.meta.env.MODE === 'transcript'
      ? null
      : workflowRunProgressMessages[language];
  const phase = task.currentPhase ?? task.phaseVisits.at(-1)?.title;
  const running = task.dispatches.filter((d) => d.status === 'running').length;
  const queued = task.dispatches.filter((d) => d.status === 'queued').length;
  const approval = task.pendingApprovals?.at(-1);
  return (
    <>
      <div className={styles.toolbar} data-workflow-summary>
        <div className={styles.metrics}>
          {copy && task.phaseVisits.length > 0 && (
            <span>
              {copy.visits}: <strong>{task.phaseVisits.length}</strong>
            </span>
          )}
          {copy && phase && (
            <span>
              {copy.phase}: <strong>{phase}</strong>
            </span>
          )}
          <span>
            <strong>
              {task.agentsCompleted}/{task.agentsDispatched}
            </strong>{' '}
            {copy?.finished ?? t('workflow.metric.agents')}
          </span>
          {running > 0 && (
            <span>
              <strong>{running}</strong> {t('workflow.metric.running')}
            </span>
          )}
          {queued > 0 && (
            <span>
              <strong>{queued}</strong> {t('workflow.metric.queued')}
            </span>
          )}
          <span>
            <strong>
              {formatContextTokens(task.tokensSpent)}
              {task.tokenBudgetTotal != null &&
                ` / ${formatContextTokens(task.tokenBudgetTotal)}`}
            </strong>{' '}
            {t('workflow.metric.tokens')}
          </span>
          {(task.status === 'paused' || task.status === 'pausing') && (
            <span className={styles.approvalMetric}>
              {t(`tasks.${task.status}`)}
            </span>
          )}
          {task.pendingApprovalCount > 0 && (
            <span className={styles.approvalMetric}>
              <strong>{task.pendingApprovalCount}</strong>{' '}
              {t('workflow.approvalNeeded')}
              {approval && ` · ${approval.name}`} ·{' '}
              {t('workflow.respondInChat')}
            </span>
          )}
        </div>
        {actions && <div className={styles.toolbarActions}>{actions}</div>}
      </div>
      {import.meta.env.MODE !== 'transcript' && task.status === 'completed' && (
        <WorkflowRunFailures task={task} />
      )}
    </>
  );
}

function WorkflowRunFailures({
  task,
}: {
  task: DaemonSessionWorkflowTaskStatus;
}) {
  const { t, language } = useI18n();
  const copy = workflowRunProgressMessages[language];
  const failures = new Map<string, { label: string; error?: string }>();
  for (const event of task.events ?? []) {
    if (event.type === 'dispatch-failed') {
      failures.set(event.dispatchId, {
        label: event.dispatchId,
        error: event.error,
      });
    }
  }
  for (const dispatch of task.dispatches) {
    if (dispatch.status === 'failed') {
      failures.set(dispatch.id, {
        label: dispatch.label || dispatch.id,
        error: dispatch.error || failures.get(dispatch.id)?.error,
      });
    }
  }
  const calls =
    task.workflowCalls?.filter((call) => call.status === 'failed') ?? [];
  const count = failures.size + calls.length;
  if (!count) return null;
  return (
    <div className={styles.failures} data-workflow-failures>
      <div role="status">
        <strong>{copy.warning}</strong> · {copy.integrity}
      </div>
      <details key={task.id}>
        <summary>
          {copy.failures} ({count})
        </summary>
        <ul>
          {[...failures].map(([id, item]) => (
            <li key={id}>
              {t('common.agent')} · <strong>{item.label}</strong>
              {item.label !== id && ` (${id})`}
              {item.error && ` — ${item.error}`}
            </li>
          ))}
          {calls.map((call) => (
            <li key={call.id}>
              {t('tasks.kind.workflow')} ·{' '}
              <strong>{call.workflowName || call.stepId || call.id}</strong>
              {(call.workflowName || call.stepId) && ` (${call.id})`}
              {call.error && ` — ${call.error}`}
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
}
