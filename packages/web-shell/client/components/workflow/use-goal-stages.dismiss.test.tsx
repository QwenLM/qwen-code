// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import type {
  DaemonSessionGoalStage,
  GoalSnapshotV2,
} from '@qwen-code/sdk/daemon';
import { getTranslator } from '../../i18n';
import {
  useGoalStages,
  useGoalStagesProjection,
  useGoalStagesWorkflow,
  type GoalStagesState,
} from './use-goal-stages';

const blockedStages: DaemonSessionGoalStage[] = [
  {
    id: '1',
    subject: 'Analyze issue',
    description: 'Inspect behavior',
    status: 'completed',
    blocks: ['2'],
    blockedBy: [],
  },
  {
    id: '2',
    subject: 'Wait for owner verdict',
    description: 'Needs confirmation',
    status: 'in_progress',
    blocks: [],
    blockedBy: ['1'],
    pendingAction: 'Confirm blocked status before continuing',
  },
];

function makeBlockedGoal(
  revision: number,
  lastReason = 'Waiting on owner decision',
): GoalSnapshotV2 {
  return {
    v: 2,
    activity: 'idle',
    goal: {
      goalId: 'goal-dismiss-1',
      revision,
      objective: 'Resolve multi-stage task',
      status: 'blocked',
      lastReason,
      evidenceCursor: { recordId: null },
      turnCount: 3,
      activeTimeMs: 12_000,
      createdAt: 1_000,
      updatedAt: 3_000,
    },
  };
}

describe('useGoalStagesWorkflow confirmation dismissal', () => {
  it('dismisses confirmation locally without sending a prompt, resuming the Goal, or mutating disk ack', async () => {
    const t = getTranslator('en');
    const sendPrompt = vi.fn().mockResolvedValue(true);
    const runGoalControl = vi.fn();
    const controlGoal = vi.fn();
    const acknowledgeGoalStage = vi.fn();
    const getGoalStages = vi.fn().mockResolvedValue({ stages: blockedStages });

    let currentGoal = makeBlockedGoal(2);
    let capturedState: GoalStagesState | undefined;
    let capturedWorkflow: ReturnType<typeof useGoalStagesWorkflow> | undefined;

    function Harness({
      goal,
      goalReadOnly = false,
    }: {
      goal: GoalSnapshotV2;
      goalReadOnly?: boolean;
    }) {
      const state = useGoalStages({
        workspaceSettings: [
          {
            key: 'experimental.goalStages',
            values: { effective: true },
          },
        ],
        workspaceSettingsState: { status: 'loaded' },
        sessionWorkflowEnabled: true,
        connection: {
          status: 'connected',
          sessionId: 'sess-dismiss-1',
          goalReadOnly,
        },
        logicalSessionKey: 'sess-dismiss-1',
        goalSnapshot: goal,
        toolActivityMessages: [],
        sessionActions: {
          getGoalStages,
          acknowledgeGoalStage,
          controlGoal,
        },
        sessionOwnerGuard: {
          capture: () => ({ isCurrent: () => true }),
        },
        streamingState: 'idle',
        sessionHasActivePrompt: false,
      });
      const projection = useGoalStagesProjection(state, [], [], []);
      capturedState = state;
      capturedWorkflow = useGoalStagesWorkflow({
        state,
        workflow: projection,
        goalSnapshotRef: { current: goal },
        goalControlBusy: false,
        approvalOverlayActive: false,
        artifacts: [],
        selectedWorkflowTodoId: undefined,
        setSelectedWorkflowTodoId: vi.fn(),
        mainView: 'chat',
        refreshGoal: vi.fn().mockResolvedValue(goal),
        runGoalControl,
        sendPrompt,
        openWorkflowInspector: vi.fn(),
        expandWorkflowGraph: vi.fn(),
        openSubagentPanel: vi.fn(),
        openArtifactPanel: vi.fn(),
        t,
      });
      return null;
    }

    const container = document.createElement('div');
    const root = createRoot(container);
    await act(async () => {
      root.render(<Harness goal={currentGoal} />);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(capturedState?.effectiveGoalStages[1]?.pendingAction).toBe(
      'Confirm blocked status before continuing',
    );
    expect(capturedState?.blockedBannerAcknowledged).toBe(false);
    expect(capturedState?.showAttentionDot).toBe(true);

    act(() => {
      capturedWorkflow?.inlineCardProps?.goalContext.onDismissConfirmation?.(
        '2',
        'Confirm blocked status before continuing',
      );
    });

    expect(
      capturedState?.effectiveGoalStages[1]?.pendingAction,
    ).toBeUndefined();
    expect(capturedState?.blockedBannerAcknowledged).toBe(true);
    expect(capturedState?.showAttentionDot).toBe(false);
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(runGoalControl).not.toHaveBeenCalled();
    expect(controlGoal).not.toHaveBeenCalled();
    expect(acknowledgeGoalStage).not.toHaveBeenCalled();

    // Re-applying the same server stages keeps the dismissed confirmation hidden.
    act(() => {
      capturedState?.applyServerStages(blockedStages);
    });
    expect(
      capturedState?.effectiveGoalStages[1]?.pendingAction,
    ).toBeUndefined();
    expect(capturedState?.blockedBannerAcknowledged).toBe(true);

    // A later distinct pendingAction or new blocked Goal revision re-surfaces confirmation.
    const nextStages: DaemonSessionGoalStage[] = [
      blockedStages[0]!,
      {
        ...blockedStages[1]!,
        pendingAction: 'Review revised rollout plan',
      },
    ];
    getGoalStages.mockResolvedValue({ stages: nextStages });
    currentGoal = makeBlockedGoal(3, 'New blocker requires confirmation');
    await act(async () => {
      root.render(<Harness goal={currentGoal} />);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(capturedState?.effectiveGoalStages[1]?.pendingAction).toBe(
      'Review revised rollout plan',
    );
    expect(capturedState?.blockedBannerAcknowledged).toBe(false);
    expect(capturedState?.showAttentionDot).toBe(true);

    // Read-only sessions still expose local dismissal without mutating server state.
    await act(async () => {
      root.render(<Harness goal={currentGoal} goalReadOnly />);
      await Promise.resolve();
    });
    expect(
      capturedWorkflow?.panelWorkflow?.goalContext?.onConfirmContinue,
    ).toBeUndefined();
    expect(
      capturedWorkflow?.panelWorkflow?.goalContext?.onDismissConfirmation,
    ).toBeTypeOf('function');
    act(() => {
      capturedWorkflow?.panelWorkflow?.goalContext?.onDismissConfirmation?.(
        '2',
        'Review revised rollout plan',
      );
    });
    expect(
      capturedState?.effectiveGoalStages[1]?.pendingAction,
    ).toBeUndefined();
    expect(capturedState?.blockedBannerAcknowledged).toBe(true);
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(acknowledgeGoalStage).not.toHaveBeenCalled();

    act(() => {
      root.unmount();
    });
  });
});
