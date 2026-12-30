/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import type {
  DaemonSessionClient,
  DaemonWorkflowActionInput,
} from '@qwen-code/sdk/daemon';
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
  budget: DaemonWorkflowActionInput['budget'],
) {
  const features =
    commands?.sessionId === session.sessionId
      ? commands.workflowToolFeatures
      : undefined;
  if (args !== undefined && features?.runSavedArgs !== true) {
    throw new WorkflowStartUnsupportedError(
      'This session does not support saved workflow arguments',
    );
  }
  if (
    budget !== undefined &&
    (features?.runSavedBudget !== true || features.runSavedArgs !== true)
  ) {
    throw new WorkflowStartUnsupportedError(
      'This session does not support saved workflow budgets',
    );
  }
  const input = {
    ...(args !== undefined ? { args } : {}),
    ...(budget !== undefined ? { budget } : {}),
  };
  return session.client.sessionWorkflowTaskAction(
    session.sessionId,
    name,
    // Older host SDKs forward the action but drop unknown input fields.
    budget === undefined ? 'run-saved' : 'run-saved-with-budget',
    session.clientId,
    ...(args === undefined && budget === undefined ? [] : [input]),
  );
}
