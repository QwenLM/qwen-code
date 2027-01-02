/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import {
  createActionsHarness,
  createMockSession,
} from '../../test/daemon-session-actions';
import type { DaemonConnectionState } from './types';

function connection(
  runSavedArgs: boolean,
  runSavedBudget = runSavedArgs,
): DaemonConnectionState {
  return {
    status: 'connected',
    workspaceCwd: '/workspace',
    supportedCommands: {
      v: 1,
      sessionId: 'session-a',
      availableCommands: [],
      availableSkills: [],
      workflowToolFeatures: {
        sourceRef: true,
        agentStepId: true,
        workflowStepId: true,
        runSavedArgs,
        runSavedBudget,
      },
    },
  };
}

describe('saved workflow inputs', () => {
  it('drops an old preview and refuses to confirm in a new session', async () => {
    const session = createMockSession('a');
    const { actions, sessionRef } = createActionsHarness({
      session,
      connection: {
        status: 'connected',
        workspaceCwd: '/workspace',
        supportedCommands: {
          v: 1,
          sessionId: 'a',
          availableCommands: [],
          availableSkills: [],
          workflowsEnabled: true,
          workflowToolFeatures: {
            sourceRef: true,
            agentStepId: true,
            workflowStepId: true,
            captureRun: true,
          },
        },
      },
    });
    session.controlWorkflowTask.mockResolvedValueOnce({
      changed: false,
      preview: { script: 'old', digest: 'abcd' },
    });
    const request = actions.captureWorkflow('a', 'wf_abc');
    const next = createMockSession('b');
    sessionRef.current = next as unknown as typeof sessionRef.current;
    await expect(request).resolves.toEqual({ changed: false });
    await expect(
      actions.captureWorkflow('a', 'wf_abc', { name: 'test', digest: 'abcd' }),
    ).resolves.toEqual({ changed: false });
    expect(session.controlWorkflowTask).toHaveBeenCalledTimes(1);
    expect(next.controlWorkflowTask).not.toHaveBeenCalled();
  });

  it.each([
    [new DaemonHttpError(504, {}, 'private'), 'startTimeout'],
    [new Error('private'), 'startUnknown'],
  ] as const)(
    'does not announce a failed start for %s',
    async (error, kind) => {
      const session = createMockSession('session-a');
      const addNotice = vi.fn((notice) => notice);
      const { actions } = createActionsHarness({ session, addNotice });
      session.client.sessionWorkflowTaskAction.mockRejectedValueOnce(error);
      await expect(actions.runSavedWorkflow('audit')).rejects.toBe(error);
      expect(addNotice).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          workflowStartError: kind,
          message: expect.stringMatching(/not confirm.*Running.*History/),
        }),
      );
      expect(JSON.stringify(addNotice.mock.calls)).not.toMatch(
        /private|workflow failed/i,
      );
    },
  );

  it.each([
    ['missing commands', undefined],
    ['matching session with disabled arguments', connection(false)],
  ] as const)('refuses explicit args with %s', async (_, state) => {
    const session = createMockSession('session-a');
    const addNotice = vi.fn((notice) => notice);
    const { actions } = createActionsHarness({
      session,
      addNotice,
      connection: state,
    });
    await expect(actions.runSavedWorkflow('deep-review', null)).rejects.toThrow(
      /does not support/,
    );
    await expect(
      actions.runSavedWorkflow('deep-review', undefined, { maxAgents: 1 }),
    ).rejects.toThrow(/does not support/);
    expect(addNotice).toHaveBeenCalledTimes(2);
    expect(addNotice).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ workflowStartError: 'startUnsupported' }),
    );
    expect(addNotice).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ workflowStartError: 'startUnsupported' }),
    );
    expect(session.client.sessionWorkflowTaskAction).not.toHaveBeenCalled();
  });

  it.each([
    ['budget disabled when args enabled', connection(true, false), false],
    ['args disabled when budget enabled', connection(false, true), undefined],
  ] as const)(
    'requires both budget and args support (%s)',
    async (_, state, args) => {
      const session = createMockSession('session-a');
      const { actions } = createActionsHarness({
        session,
        connection: state,
      });
      await expect(
        actions.runSavedWorkflow('deep-review', args, { maxAgents: 1 }),
      ).rejects.toThrow(/does not support saved workflow budgets/);
      expect(session.client.sessionWorkflowTaskAction).not.toHaveBeenCalled();
    },
  );

  it('ignores capabilities reported for a different session', async () => {
    const session = createMockSession('session-a');
    const state = connection(true, true);
    const { actions } = createActionsHarness({
      session,
      connection: {
        ...state,
        supportedCommands: {
          ...state.supportedCommands!,
          sessionId: 'session-b',
        },
      },
    });
    await expect(
      actions.runSavedWorkflow('deep-review', false),
    ).rejects.toThrow(/does not support/);
    await expect(
      actions.runSavedWorkflow('deep-review', undefined, { maxAgents: 1 }),
    ).rejects.toThrow(/does not support saved workflow budgets/);
    expect(session.client.sessionWorkflowTaskAction).not.toHaveBeenCalled();
  });

  it('sends a budget without adding an args key when args is omitted', async () => {
    const session = createMockSession('session-a');
    session.client.sessionWorkflowTaskAction.mockResolvedValueOnce({
      changed: true,
    });
    const { actions } = createActionsHarness({
      session,
      connection: connection(true),
    });
    await actions.runSavedWorkflow('deep-review', undefined, { maxAgents: 2 });
    expect(
      session.client.sessionWorkflowTaskAction,
    ).toHaveBeenCalledExactlyOnceWith(
      'session-a',
      'deep-review',
      'run-saved-with-budget',
      'client-session-a',
      { budget: { maxAgents: 2 } },
    );
    const payload = session.client.sessionWorkflowTaskAction.mock
      .calls[0]?.[4] as Record<string, unknown>;
    expect(Object.hasOwn(payload, 'args')).toBe(false);
  });

  it.each([null, false, 0, '', { items: [1, 'two'] }])(
    'forwards saved workflow args %j',
    async (args) => {
      const session = createMockSession('session-a');
      session.client.sessionWorkflowTaskAction.mockResolvedValueOnce({
        changed: true,
      });
      const { actions } = createActionsHarness({
        session,
        connection: connection(true),
      });
      await actions.runSavedWorkflow('deep-review', args);
      expect(session.client.sessionWorkflowTaskAction).toHaveBeenCalledWith(
        'session-a',
        'deep-review',
        'run-saved',
        'client-session-a',
        { args },
      );
      session.client.sessionWorkflowTaskAction.mockResolvedValueOnce({
        changed: true,
      });
      await actions.runSavedWorkflow('deep-review', args, { maxAgents: 1 });
      expect(session.client.sessionWorkflowTaskAction).toHaveBeenLastCalledWith(
        'session-a',
        'deep-review',
        'run-saved-with-budget',
        'client-session-a',
        { args, budget: { maxAgents: 1 } },
      );
    },
  );
});
