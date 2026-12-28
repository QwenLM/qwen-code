// @vitest-environment jsdom
import { act } from 'react';
import { describe, expect, it } from 'vitest';
import {
  deferred,
  flush,
  makePendingPermissionBlock,
  mockConnection,
  mockSessionActions,
  notifyTranscriptUpdate,
  renderApp,
  testState,
} from './test/app-fixture';

const optionId = 'execute_in_sub_session';
const result = {
  id: 'tool-1',
  kind: 'tool',
  toolName: 'exit_plan_mode',
  toolCallId: 'tc-1',
  status: 'completed',
  title: 'Plan',
  rawOutput: {
    type: 'plan_summary',
    planApprovalId: 'req-1',
    childSessionId: 'child',
  },
};

async function showPlan() {
  mockConnection.currentMode = 'plan';
  mockConnection.planExecutionMode = 'auto-edit';
  testState.blocks = [
    makePendingPermissionBlock({
      toolName: 'exit_plan_mode',
      kind: 'switch_mode',
      options: [
        { optionId, label: 'Child', raw: { kind: 'allow_once' } },
        { optionId: 'cancel', label: 'Cancel', raw: { kind: 'reject_once' } },
      ],
    }),
  ];
  renderApp();
  await flush();
}

describe('plan implementation navigation', () => {
  it('opens only the matching child once, including when dispatch beats the vote acknowledgement', async () => {
    const ack = deferred<boolean>();
    mockSessionActions.respondToPermission.mockReturnValueOnce(ack.promise);
    await showPlan();
    await act(async () => {
      const vote = testState.latestToolApprovalOnConfirm?.('req-1', optionId);
      notifyTranscriptUpdate([result]);
      ack.resolve(true);
      await vote;
    });
    await flush();
    expect(mockSessionActions.respondToPermission).toHaveBeenCalledWith(
      'req-1',
      {
        outcome: { outcome: 'selected', optionId },
        expectedPlanExecutionMode: 'auto-edit',
      },
    );
    await act(async () => notifyTranscriptUpdate([result]));
    expect(mockSessionActions.loadSession).toHaveBeenCalledExactlyOnceWith(
      'child',
      expect.anything(),
    );
  });

  it('reports a refused launch without opening another session', async () => {
    await showPlan();
    await act(async () => {
      await testState.latestToolApprovalOnConfirm?.('req-1', optionId);
    });
    await act(async () =>
      notifyTranscriptUpdate([
        {
          ...result,
          rawOutput: {
            type: 'plan_summary',
            planApprovalId: 'req-1',
            message: 'Launch refused',
          },
        },
      ]),
    );
    expect(testState.toastRequestScopes).toContainEqual(
      expect.objectContaining({
        message: expect.stringContaining('Check the tool result'),
      }),
    );
    expect(mockSessionActions.loadSession).not.toHaveBeenCalled();
  });

  it.each(['failure', 'old vote', 'switched session'])(
    'does not redirect after %s',
    async (scenario) => {
      await showPlan();
      await act(async () => {
        await testState.latestToolApprovalOnConfirm?.('req-1', optionId);
      });
      if (scenario === 'switched session') testState.ownerVersion++;
      await act(async () =>
        notifyTranscriptUpdate([
          {
            ...result,
            status: scenario === 'failure' ? 'failed' : 'completed',
            rawOutput: {
              ...result.rawOutput,
              planApprovalId: scenario === 'old vote' ? 'old' : 'req-1',
            },
          },
        ]),
      );
      await act(async () => notifyTranscriptUpdate([result]));
      expect(mockSessionActions.loadSession).not.toHaveBeenCalled();
    },
  );
});
