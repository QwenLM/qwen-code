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

function connection(runSavedArgs: boolean): DaemonConnectionState {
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
      },
    },
  };
}

describe('saved workflow inputs', () => {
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
    expect(addNotice).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ workflowStartError: 'startUnsupported' }),
    );
    expect(session.client.sessionWorkflowTaskAction).not.toHaveBeenCalled();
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
    },
  );
});
