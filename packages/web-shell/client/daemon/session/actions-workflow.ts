/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import type {
  DaemonSessionClient,
  DaemonWorkflowActionInput,
} from '@qwen-code/sdk/daemon';
import { withActionTimeout } from '../timing.js';
import type {
  AddDaemonSessionNotice,
  DaemonConnectionState,
  DaemonSessionActions,
} from './types.js';
import {
  WorkflowStartUnsupportedError,
  type WorkflowStartError,
} from './workflow-start-error.js';

export function createWorkflowSaveActions(
  sessionRef: { current: DaemonSessionClient | undefined },
  getConnection: () => DaemonConnectionState,
  refresh: () => Promise<unknown>,
): Pick<DaemonSessionActions, 'captureWorkflow' | 'saveWorkflowCopy'> {
  return {
    async captureWorkflow(sessionId, runId, capture) {
      const session = sessionRef.current;
      const { status, supportedCommands: commands } = getConnection();
      if (
        status !== 'connected' ||
        !session ||
        session.sessionId !== sessionId ||
        commands?.sessionId !== sessionId ||
        !commands.workflowsEnabled ||
        !commands.workflowToolFeatures?.captureRun
      ) {
        return { changed: false };
      }
      const result = await withActionTimeout(
        session.controlWorkflowTask(
          runId,
          capture ? 'save-run' : 'preview-run',
          capture ? { capture } : undefined,
        ),
        'Workflow capture timed out',
      );
      return sessionRef.current === session ? result : { changed: false };
    },
    async saveWorkflowCopy(name, script, expectedSessionId) {
      const session = sessionRef.current;
      const { status, supportedCommands: commands } = getConnection();
      if (
        status !== 'connected' ||
        !session ||
        session.sessionId !== expectedSessionId ||
        commands?.sessionId !== expectedSessionId ||
        !commands.workflowsEnabled ||
        commands.workflowToolFeatures?.saveCopy !== true
      )
        return { changed: false, notSent: true };
      const result = await withActionTimeout(
        session.controlWorkflowTask(name, 'save-copy', { script }),
        'Save workflow copy timed out',
      );
      if (sessionRef.current !== session) return { changed: false };
      if (result.changed) void refresh().catch(() => {});
      return result.exists
        ? { changed: false, exists: true }
        : { changed: result.changed };
    },
  };
}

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
