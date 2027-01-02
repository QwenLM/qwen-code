/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { expect, it, vi } from 'vitest';
import {
  createActionsHarness,
  createMockSession,
} from '../../test/daemon-session-actions';
import type { DaemonConnectionState } from './types';

function connection(sessionId: string): DaemonConnectionState {
  return {
    status: 'connected',
    workspaceCwd: '/workspace',
    sessionId,
    supportedCommands: {
      v: 1,
      sessionId,
      availableCommands: [],
      availableSkills: [],
      workflowsEnabled: true,
      savedWorkflows: [{ name: 'audit', source: 'project' }],
      workflowToolFeatures: {
        sourceRef: true,
        agentStepId: true,
        workflowStepId: true,
        runSavedArgs: true,
        runSavedBudget: true,
      },
    },
  };
}

it('only sends script copies to the advertising session', async () => {
  const session = createMockSession('a');
  const current = connection('a');
  const { actions, replaceConnection } = createActionsHarness({
    session,
    connection: current,
  });
  const save = (id: string) => actions.saveWorkflowCopy('copy', 'return 2', id);
  await expect(save('a')).resolves.toEqual({ changed: false, notSent: true });
  current.supportedCommands!.workflowToolFeatures!.saveCopy = true;
  replaceConnection({ ...current, status: 'disconnected' });
  await expect(save('a')).resolves.toEqual({ changed: false, notSent: true });
  replaceConnection(current);
  await expect(save('b')).resolves.toEqual({ changed: false, notSent: true });
  expect(session.controlWorkflowTask).not.toHaveBeenCalled();
  session.controlWorkflowTask.mockResolvedValueOnce({
    changed: false,
    exists: true,
  });
  await expect(save('a')).resolves.toEqual({ changed: false, exists: true });
  session.controlWorkflowTask.mockResolvedValue({ changed: true });
  await expect(save('a')).resolves.toEqual({ changed: true });
  expect(session.supportedCommands).toHaveBeenCalledOnce();
  expect(session.controlWorkflowTask).toHaveBeenCalledWith(
    'copy',
    'save-copy',
    { script: 'return 2' },
  );
});

it('drops both save responses after switching sessions', async () => {
  const session = createMockSession('a');
  const current = connection('a');
  const commands = current.supportedCommands!;
  commands.workflowsEnabled = true;
  commands.workflowToolFeatures!.saveCopy = true;
  commands.workflowToolFeatures!.captureRun = true;
  const { actions, sessionRef } = createActionsHarness({
    session,
    connection: current,
  });
  session.controlWorkflowTask.mockResolvedValue({ changed: true });
  const copy = actions.saveWorkflowCopy('copy', 'return 2', 'a');
  const capture = actions.captureWorkflow('a', 'wf_abc', {
    name: 'report',
    digest: 'abcd',
  });
  const next = createMockSession('b');
  sessionRef.current = next as unknown as typeof sessionRef.current;
  await expect(copy).resolves.toEqual({ changed: false });
  await expect(capture).resolves.toEqual({ changed: false });
  expect(session.controlWorkflowTask).toHaveBeenCalledTimes(2);
  expect(next.supportedCommands).not.toHaveBeenCalled();
  expect(next.controlWorkflowTask).not.toHaveBeenCalled();
});

it.each(['pause', 'resume', 'retry', 'rerun', 'delete-history'] as const)(
  'does not send %s for a different session',
  async (action) => {
    const session = createMockSession('session-b');
    const { actions } = createActionsHarness({ session });
    await expect(
      actions.controlWorkflowTask('wf-1', action, 'session-a'),
    ).resolves.toEqual({ changed: false });
    expect(session.controlWorkflowTask).not.toHaveBeenCalled();
  },
);

it('does not cancel a task for a different session', async () => {
  const session = createMockSession('session-b');
  const cancel = vi.fn();
  (session as unknown as { cancelTask: typeof cancel }).cancelTask = cancel;
  const { actions } = createActionsHarness({ session });
  await expect(
    actions.cancelTask('wf-1', 'workflow', undefined, 'session-a'),
  ).resolves.toEqual({ cancelled: false });
  expect(cancel).not.toHaveBeenCalled();
});

it.each([false, null])(
  'never downgrades a budget through an older host SDK with args %j',
  async (args) => {
    const session = createMockSession('a');
    const { actions } = createActionsHarness({
      session,
      connection: connection('a'),
    });
    const requests: unknown[] = [];
    session.client.sessionWorkflowTaskAction.mockImplementation(
      async (_id, _name, action, _clientId, input) => {
        // The old SDK only serializes known fields, even with a new daemon.
        const body = { action, args: input?.args };
        requests.push(body);
        if (body.action === 'run-saved-with-budget')
          throw new Error('Expected a non-empty workflow budget');
        return { changed: true };
      },
    );
    await expect(
      actions.runSavedWorkflow('audit', args, { maxAgents: 1 }, 'a'),
    ).rejects.toThrow(/budget/);
    expect(requests).toEqual([{ action: 'run-saved-with-budget', args }]);
    await expect(
      actions.runSavedWorkflow('audit', args, undefined, 'a'),
    ).resolves.toEqual({ started: true });
    expect(requests[1]).toEqual({ action: 'run-saved', args });
  },
);

it.each([
  { args: undefined, budget: undefined },
  { args: false, budget: undefined },
  { args: undefined, budget: { maxAgents: 1 } },
  { args: false, budget: { maxAgents: 1 } },
  { args: null, budget: { maxAgents: 1 } },
])(
  'blocks a stale confirmation before React unmounts the preview %#',
  async ({ args, budget }) => {
    const a = createMockSession('a');
    const b = createMockSession('b');
    const { actions, sessionRef } = createActionsHarness({
      session: a,
      connection: connection('a'),
    });
    const confirm = () => actions.runSavedWorkflow('audit', args, budget, 'a');
    sessionRef.current = createActionsHarness({
      session: b,
      connection: connection('b'),
    }).sessionRef.current;
    await expect(confirm()).resolves.toEqual({ started: false });
    expect(a.client.sessionWorkflowTaskAction).not.toHaveBeenCalled();
    expect(b.client.sessionWorkflowTaskAction).not.toHaveBeenCalled();
  },
);
