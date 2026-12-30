/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import type { DaemonSessionClient } from '@qwen-code/sdk/daemon';
import type { AddDaemonSessionNotice, DaemonConnectionState } from './types.js';
import {
  WorkflowStartUnsupportedError,
  type WorkflowStartError,
} from './workflow-start-error.js';

export function savedWorkflowNotice(
  addNotice: AddDaemonSessionNotice,
  message: string,
  workflowStartError?: WorkflowStartError,
): AddDaemonSessionNotice {
  return ({ severity, category, operation, code, recoverable }) =>
    addNotice({
      severity,
      category,
      operation,
      code,
      recoverable,
      message,
      ...(workflowStartError && { workflowStartError }),
    });
}

export function startSavedWorkflow(
  session: DaemonSessionClient,
  commands: DaemonConnectionState['supportedCommands'],
  name: string,
  args: unknown,
) {
  if (
    args !== undefined &&
    (commands?.sessionId !== session.sessionId ||
      commands.workflowToolFeatures?.runSavedArgs !== true)
  ) {
    throw new WorkflowStartUnsupportedError(
      'This session does not support saved workflow arguments',
    );
  }
  return session.client.sessionWorkflowTaskAction(
    session.sessionId,
    name,
    'run-saved',
    session.clientId,
    ...(args === undefined ? [] : [{ args }]),
  );
}
