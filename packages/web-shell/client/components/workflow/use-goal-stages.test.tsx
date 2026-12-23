// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import type {
  DaemonSessionGoalStage,
  DaemonSessionTaskStatus,
  GoalSnapshotV2,
} from '@qwen-code/sdk/daemon';
import type { ACPToolCall, Message } from '../../adapters/types';
import { getTranslator } from '../../i18n';
import { adaptGoalStages } from './goal-stages-adapter';
import {
  useGoalStagesProjection,
  useGoalStagesWorkflow,
  type GoalStagesProjectionBundle,
  type GoalStagesState,
} from './use-goal-stages';

const sampleStages: DaemonSessionGoalStage[] = [
  {
    id: '1',
    subject: 'Inspect repo',
    description: 'Survey layout',
    status: 'completed',
    blocks: ['2'],
    blockedBy: [],
  },
  {
    id: '2',
    subject: 'Draft rollout plan',
    description: 'Propose plan',
    status: 'in_progress',
    blocks: [],
    blockedBy: ['1'],
    pendingAction: 'Review plan.md and confirm execution',
  },
];

const sampleGoal: GoalSnapshotV2 = {
  v: 2,
  activity: 'idle',
  goal: {
    goalId: 'goal-1',
    revision: 3,
    objective: 'Ship rollout',
    status: 'paused',
    evidenceCursor: { recordId: null },
    turnCount: 2,
    activeTimeMs: 10_000,
    createdAt: 1_000,
    updatedAt: 2_000,
  },
};

function makeState(overrides: Partial<GoalStagesState> = {}): GoalStagesState {
  const adapted = adaptGoalStages(sampleStages, { goalStatus: 'paused' });
  return {
    enabled: true,
    goalStages: sampleStages,
    goalStagesRef: { current: sampleStages },
    effectiveGoalStages: sampleStages,
    adaptedGoalStages: adapted,
    usingGoalStages: true,
    workflowSurfaceEnabled: true,
    workflowFeatureEnabled: true,
    isTurnRunning: false,
    blockedBannerAcknowledged: false,
    showAttentionDot: true,
    goalSnapshot: sampleGoal,
    toolActivityMessages: [],
    sessionActions: {
      getGoalStages: vi.fn().mockResolvedValue({ stages: sampleStages }),
      acknowledgeGoalStage: vi.fn().mockResolvedValue({ stages: sampleStages }),
    },
    sessionOwnerGuard: {
      capture: () => ({ isCurrent: () => true }),
    },
    applyServerStages: vi.fn(),
    acknowledgeLocally: vi.fn(),
    ...overrides,
  };
}

describe('useGoalStagesProjection & useGoalStagesWorkflow', () => {
  it('uses the passed translator outside I18nProvider for button labels and confirmation prompts', () => {
    const t = getTranslator('en');
    const sendPrompt = vi.fn().mockResolvedValue(true);
    const state = makeState();
    let capturedGoalResult:
      | ReturnType<typeof useGoalStagesWorkflow>
      | undefined;
    let capturedLegacyResult:
      | ReturnType<typeof useGoalStagesWorkflow>
      | undefined;

    function Harness() {
      const projection = useGoalStagesProjection(state, [], [], []);
      capturedGoalResult = useGoalStagesWorkflow({
        state,
        workflow: projection,
        goalSnapshotRef: { current: sampleGoal },
        goalControlBusy: false,
        approvalOverlayActive: false,
        artifacts: [],
        selectedWorkflowTodoId: undefined,
        setSelectedWorkflowTodoId: vi.fn(),
        mainView: 'chat',
        refreshGoal: vi.fn().mockResolvedValue(sampleGoal),
        runGoalControl: vi.fn(),
        sendPrompt,
        openWorkflowInspector: vi.fn(),
        expandWorkflowGraph: vi.fn(),
        openSubagentPanel: vi.fn(),
        openArtifactPanel: vi.fn(),
        t,
      });

      const legacyState = makeState({
        enabled: false,
        usingGoalStages: false,
        adaptedGoalStages: undefined,
        goalStages: [],
        effectiveGoalStages: [],
      });
      const legacyProjection = useGoalStagesProjection(legacyState, [], [], []);
      capturedLegacyResult = useGoalStagesWorkflow({
        state: legacyState,
        workflow: legacyProjection,
        goalSnapshotRef: { current: null },
        goalControlBusy: false,
        approvalOverlayActive: false,
        artifacts: [],
        selectedWorkflowTodoId: undefined,
        setSelectedWorkflowTodoId: vi.fn(),
        mainView: 'chat',
        refreshGoal: vi.fn().mockResolvedValue(null),
        runGoalControl: vi.fn(),
        sendPrompt: vi.fn().mockResolvedValue(true),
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
    act(() => {
      root.render(<Harness />);
    });

    expect(capturedGoalResult?.workflowButtonLabel).toBe('Workflow · 1/2');
    expect(capturedLegacyResult?.workflowButtonLabel).toBe('Workflow');

    act(() => {
      capturedGoalResult?.inlineCardProps?.goalContext.onConfirmContinue?.(
        '2',
        'Review plan.md and confirm execution',
      );
    });

    expect(sendPrompt).toHaveBeenCalledTimes(1);
    const promptSent = sendPrompt.mock.calls[0]?.[0] as string;
    expect(promptSent).not.toBe('workflow.goal.confirmContinuePrompt');
    expect(promptSent).toContain('Review plan.md and confirm execution');

    act(() => {
      root.unmount();
    });
  });

  it('forwards top-level subagent tool calls into Goal Stages projection so Members activity is populated', () => {
    const topAgentTool: ACPToolCall = {
      callId: 'agent-1',
      toolName: 'Agent',
      title: 'Research helper',
      status: 'completed',
    };
    const childAgentTool: ACPToolCall = {
      callId: 'agent-nested',
      parentToolCallId: 'agent-1',
      toolName: 'Agent',
      title: 'Nested helper',
      status: 'completed',
    };
    const readTool: ACPToolCall = {
      callId: 'read-1',
      toolName: 'read_file',
      title: 'Read file',
      status: 'completed',
    };
    const messages: Message[] = [
      {
        id: 'm1',
        role: 'tool_group',
        timestamp: 1_500,
        tools: [readTool, topAgentTool, childAgentTool],
      },
    ];
    const tasks: DaemonSessionTaskStatus[] = [
      {
        kind: 'agent',
        id: 'task-agent-1',
        label: 'Research helper',
        description: 'Inspecting files',
        status: 'running',
        startTime: 1_500,
        runtimeMs: 500,
        isBackgrounded: false,
        toolUseId: 'agent-1',
      },
    ];

    const state = makeState({ toolActivityMessages: messages });
    let capturedBundle: GoalStagesProjectionBundle | undefined;

    function Harness() {
      capturedBundle = useGoalStagesProjection(state, [], [], tasks);
      return null;
    }

    const container = document.createElement('div');
    const root = createRoot(container);
    act(() => {
      root.render(<Harness />);
    });

    expect(capturedBundle?.tools).toEqual([topAgentTool]);
    expect(capturedBundle?.projection?.activity.length).toBeGreaterThan(0);

    act(() => {
      root.unmount();
    });
  });
});
