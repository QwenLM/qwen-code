import { describe, expect, it } from 'vitest';
import type { GoalSnapshotV2 } from '@qwen-code/sdk/daemon';
import {
  commandRaw,
  contextStatus,
  createActionsHarness,
  createDeferred,
  createMockSession,
  reasoningConfigOptions,
  supportedCommandsStatus,
} from '../../test/daemon-session-actions';

function commandInfo(name: string) {
  return {
    name,
    description: '',
    raw: commandRaw(name),
  };
}

describe('createDaemonSessionActions ACP -32601 unavailable degradation', () => {
  it('preserves live commands and context when status endpoints return unavailable', async () => {
    const session = createMockSession('s-1', 'c-1');
    const cmd = {
      ...supportedCommandsStatus('s-1'),
      availableCommands: [],
      availableSkills: [],
      unavailable: true as const,
    };
    const ctx = {
      ...contextStatus('s-1'),
      state: { configOptions: [] },
      unavailable: true as const,
    };
    session.supportedCommands.mockResolvedValueOnce(cmd);
    session.context.mockResolvedValueOnce(ctx);
    const live = {
      commands: [commandInfo('live-cmd')],
      skills: ['live-skill'],
      workflowMode: 'on' as const,
    };
    const h = createActionsHarness({ session });
    h.replaceConnection({
      status: 'connected',
      sessionId: 's-1',
      clientId: 'c-1',
      workflowModeStatus: 'syncing',
      ...live,
    });
    await Promise.all([h.actions.refreshCommands(), h.actions.getContext()]);
    expect(h.getConnection()).toMatchObject({
      ...live,
      supportedCommands: cmd,
      workflowModeStatus: 'unknown',
    });
  });

  it('preserves confirmed reasoning effort when reconcileSessionConfig reads unavailable context', async () => {
    const session = createMockSession('s-1', 'c-1');
    const confirmedOptions = reasoningConfigOptions('medium');
    session.setConfigOption.mockResolvedValueOnce({
      configOptions: confirmedOptions,
    });
    session.context.mockResolvedValueOnce({
      ...contextStatus('s-1'),
      state: { configOptions: [] },
      unavailable: true,
    });
    const h = createActionsHarness({ session });
    h.replaceConnection({
      status: 'connected',
      sessionId: 's-1',
      clientId: 'c-1',
      workflowModeStatus: 'ready',
    });

    await h.actions.setReasoningEffort('medium');
    await Promise.resolve();
    await Promise.resolve();

    expect(session.context).toHaveBeenCalledTimes(1);
    expect(h.getConnection().reasoning?.effort).toBe('medium');
    expect(h.getConnection().workflowModeStatus).toBe('ready');
  });

  it('does not wipe workflow/reasoning when setModel context readback is unavailable', async () => {
    const session = createMockSession('s-1', 'c-1');
    session.setModel.mockResolvedValueOnce({
      modelId: 'model-b',
    });
    const ctxDeferred = createDeferred<
      ReturnType<typeof contextStatus> & { unavailable?: true }
    >();
    session.context.mockReturnValueOnce(ctxDeferred.promise);
    const h = createActionsHarness({ session });
    h.replaceConnection({
      status: 'connected',
      sessionId: 's-1',
      clientId: 'c-1',
      currentModel: 'model-a',
      workflowMode: 'on',
      workflowModeStatus: 'ready',
    });

    const pending = h.actions.setModel('model-b');
    for (let i = 0; i < 10 && session.context.mock.calls.length === 0; i += 1) {
      await Promise.resolve();
    }
    expect(session.context).toHaveBeenCalledTimes(1);
    h.replaceConnection({
      ...h.getConnection(),
      reasoning: {
        supported: true,
        enabled: true,
        effort: 'high',
        efforts: ['low', 'medium', 'high'],
      },
    });
    ctxDeferred.resolve({
      ...contextStatus('s-1'),
      state: { configOptions: [] },
      unavailable: true,
    });
    await pending;

    expect(h.getConnection()).toMatchObject({
      currentModel: 'model-b',
      workflowMode: 'on',
      workflowModeStatus: 'ready',
    });
    expect(h.getConnection().reasoning?.effort).toBe('high');
  });

  it('syncs goalReadOnly from session.goal() responses', async () => {
    const session = createMockSession('s-1', 'c-1');
    const snapshot: GoalSnapshotV2 = {
      v: 2,
      activity: 'idle',
      goal: {
        goalId: 'g-1',
        revision: 1,
        objective: 'keep green',
        status: 'active',
        evidenceCursor: { recordId: null },
        turnCount: 0,
        activeTimeMs: 0,
        createdAt: 1000,
        updatedAt: 1000,
      },
    };
    session.goal
      .mockResolvedValueOnce({ snapshot, readOnly: true })
      .mockResolvedValueOnce({ snapshot });
    const h = createActionsHarness({ session });
    h.replaceConnection({
      status: 'connected',
      sessionId: 's-1',
      clientId: 'c-1',
    });

    await h.actions.getGoal();
    expect(h.getConnection().goalReadOnly).toBe(true);

    await h.actions.getGoal();
    expect(h.getConnection().goalReadOnly).toBeUndefined();
  });
});
