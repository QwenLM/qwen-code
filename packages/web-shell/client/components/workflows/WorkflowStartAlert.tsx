/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isRecord } from '../../daemon/session/httpErrors';
import { useI18n } from '../../i18n';
import { isSessionDisconnectedError } from '../../utils/sessionErrors';
import styles from './WorkflowRunsPage.module.css';

export type WorkflowStartError =
  | 'startFailed'
  | 'startInvalid'
  | 'startBusy'
  | 'startAccess'
  | 'startSession'
  | 'startTimeout'
  | 'startUnknown';

export function classifyWorkflowStartError(error: unknown): WorkflowStartError {
  if (isSessionDisconnectedError(error)) return 'startSession';
  if (!isRecord(error)) return 'startUnknown';
  const { status, body } = error;
  const code = isRecord(body) ? body['code'] : undefined;
  if (
    status === 504 ||
    status === 408 ||
    error['name'] === 'TimeoutError' ||
    (error instanceof Error &&
      /^Run saved workflow timed out after \d+ms$/.test(error.message))
  ) {
    return 'startTimeout';
  }
  if (status === 400 && code === 'workflow_invalid_params')
    return 'startInvalid';
  if (status === 401 || status === 403) return 'startAccess';
  if (status === 404 && code === 'session_not_found') return 'startSession';
  if (
    (status === 409 && code === 'session_busy') ||
    (status === 503 && code === 'system_overloaded')
  ) {
    return 'startBusy';
  }
  return 'startUnknown';
}

export function WorkflowStartAlert({ error }: { error: WorkflowStartError }) {
  const { t } = useI18n();
  return (
    <div className={styles.error} role="alert">
      {t(`workflowRuns.${error}`)}
    </div>
  );
}
