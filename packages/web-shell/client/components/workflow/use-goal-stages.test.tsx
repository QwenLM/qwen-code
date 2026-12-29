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
  useGoalStages,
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
    goalReadOnly: false,
    goalSnapshot: sampleGoal,
    toolActivityMessages: [],
    sessionActions: {
      getGoalStages: vi.fn().mockResolvedValue({ stages: sampleStages }),
      acknowledgeGoalStage: vi.fn().mockResolvedValue({ stages: sampleStages }),
      controlGoal: vi.fn().mockResolvedValue({ snapshot: sampleGoal }),
    },
    sessionOwnerGuard: {
      capture: () => ({ isCurrent: () => true }),
    },
    applyServerStages: vi.fn(),
    acknowledgeLocally: vi.fn(() => ({
      pendingActions: {},
      blockedGoalKey: null,
    })),
    rollbackLocalAck: vi.fn(),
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

  it('pins auto-resume to the confirmed goalId and revision instead of rebinding to a replacement goal', async () => {
    const t = getTranslator('en');
    const goalA: GoalSnapshotV2 = {
      ...sampleGoal,
      goal: { ...sampleGoal.goal!, goalId: 'goal-A', revision: 3 },
    };
    const goalB: GoalSnapshotV2 = {
      ...sampleGoal,
      goal: { ...sampleGoal.goal!, goalId: 'goal-B', revision: 1 },
    };
    const clearedStages: DaemonSessionGoalStage[] = [
      sampleStages[0]!,
      { ...sampleStages[1]!, pendingAction: undefined },
    ];
    const controlGoal = vi.fn().mockResolvedValue({ snapshot: goalB });
    const runGoalControl = vi.fn();
    const goalSnapshotRef: { current: GoalSnapshotV2 | null } = {
      current: goalA,
    };
    const refreshGoal = vi.fn().mockImplementation(async () => {
      // Simulate another client replacing Goal A with Goal B right after the
      // confirmation check reads Goal A.
      goalSnapshotRef.current = goalB;
      return goalA;
    });
    const state = makeState({
      goalSnapshot: goalA,
      sessionActions: {
        getGoalStages: vi.fn().mockResolvedValue({ stages: clearedStages }),
        acknowledgeGoalStage: vi
          .fn()
          .mockResolvedValue({ stages: clearedStages }),
        controlGoal,
      },
    });
    let captured: ReturnType<typeof useGoalStagesWorkflow> | undefined;

    function Harness() {
      const projection = useGoalStagesProjection(state, [], [], []);
      captured = useGoalStagesWorkflow({
        state,
        workflow: projection,
        goalSnapshotRef,
        goalControlBusy: false,
        approvalOverlayActive: false,
        artifacts: [],
        selectedWorkflowTodoId: undefined,
        setSelectedWorkflowTodoId: vi.fn(),
        mainView: 'chat',
        refreshGoal,
        runGoalControl,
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

    await act(async () => {
      captured?.inlineCardProps?.goalContext.onConfirmContinue?.(
        '2',
        'Review plan.md and confirm execution',
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(runGoalControl).not.toHaveBeenCalled();
    expect(controlGoal).toHaveBeenCalledTimes(1);
    expect(controlGoal).toHaveBeenCalledWith({
      action: 'resume',
      expectedGoalId: 'goal-A',
      expectedRevision: 3,
    });

    act(() => {
      root.unmount();
    });
  });

  it('rolls back local gate dismissal when durable acknowledgement and prompt dispatch both fail', async () => {
    const t = getTranslator('en');
    const blockedGoal: GoalSnapshotV2 = {
      ...sampleGoal,
      goal: {
        ...sampleGoal.goal!,
        goalId: 'goal-blocked',
        revision: 4,
        status: 'blocked',
        lastReason: 'Need approval to continue',
      },
    };
    const getGoalStages = vi.fn().mockResolvedValue({ stages: sampleStages });
    const acknowledgeGoalStage = vi
      .fn()
      .mockRejectedValue(new Error('503 Service Unavailable'));
    const controlGoal = vi.fn().mockResolvedValue({ snapshot: blockedGoal });
    const sendPrompt = vi.fn().mockResolvedValue(false);
    let capturedState: GoalStagesState | undefined;
    let capturedWorkflow: ReturnType<typeof useGoalStagesWorkflow> | undefined;

    function Harness() {
      const state = useGoalStages({
        workspaceSettings: [
          { key: 'experimental.goalStages', values: { effective: true } },
        ],
        workspaceSettingsState: { status: 'loaded' },
        sessionWorkflowEnabled: false,
        connection: { status: 'connected', sessionId: 'sess-1' },
        logicalSessionKey: 'sess-1',
        goalSnapshot: blockedGoal,
        toolActivityMessages: [],
        sessionActions: {
          getGoalStages,
          acknowledgeGoalStage,
          controlGoal,
        },
        sessionOwnerGuard: { capture: () => ({ isCurrent: () => true }) },
        streamingState: 'idle',
        sessionHasActivePrompt: false,
      });
      const projection = useGoalStagesProjection(state, [], [], []);
      capturedState = state;
      capturedWorkflow = useGoalStagesWorkflow({
        state,
        workflow: projection,
        goalSnapshotRef: { current: blockedGoal },
        goalControlBusy: false,
        approvalOverlayActive: false,
        artifacts: [],
        selectedWorkflowTodoId: undefined,
        setSelectedWorkflowTodoId: vi.fn(),
        mainView: 'chat',
        refreshGoal: vi.fn().mockResolvedValue(blockedGoal),
        runGoalControl: vi.fn(),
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
      root.render(<Harness />);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(capturedState?.effectiveGoalStages[1]?.pendingAction).toBe(
      'Review plan.md and confirm execution',
    );
    expect(capturedState?.showAttentionDot).toBe(true);
    expect(capturedState?.blockedBannerAcknowledged).toBe(false);

    await act(async () => {
      capturedWorkflow?.inlineCardProps?.goalContext.onConfirmContinue?.(
        '2',
        'Review plan.md and confirm execution',
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(capturedState?.effectiveGoalStages[1]?.pendingAction).toBe(
      'Review plan.md and confirm execution',
    );
    expect(capturedState?.showAttentionDot).toBe(true);
    expect(capturedState?.blockedBannerAcknowledged).toBe(false);

    act(() => {
      root.unmount();
    });
  });

  it('keeps Goal Stages inert when disabled or settings are unresolved and rolls back when ack 200 leaves pendingAction uncleared', async () => {
    const t = getTranslator('en');
    const getGoalStagesDisabled = vi
      .fn()
      .mockResolvedValue({ stages: sampleStages });
    let disabledState: GoalStagesState | undefined;

    function DisabledHarness() {
      disabledState = useGoalStages({
        workspaceSettings: [
          { key: 'experimental.goalStages', values: { effective: false } },
        ],
        workspaceSettingsState: { status: 'loaded' },
        sessionWorkflowEnabled: false,
        connection: { status: 'connected', sessionId: 'sess-off' },
        logicalSessionKey: 'sess-off',
        goalSnapshot: sampleGoal,
        toolActivityMessages: [],
        sessionActions: {
          getGoalStages: getGoalStagesDisabled,
          acknowledgeGoalStage: vi.fn(),
          controlGoal: vi.fn(),
        },
        sessionOwnerGuard: { capture: () => ({ isCurrent: () => true }) },
        streamingState: 'idle',
        sessionHasActivePrompt: false,
      });
      return null;
    }

    const container = document.createElement('div');
    const root = createRoot(container);
    await act(async () => {
      root.render(<DisabledHarness />);
      await Promise.resolve();
    });

    expect(disabledState?.enabled).toBe(false);
    expect(disabledState?.usingGoalStages).toBe(false);
    expect(disabledState?.workflowSurfaceEnabled).toBe(false);
    expect(getGoalStagesDisabled).not.toHaveBeenCalled();

    // Now test 200 OK ack response that preserves pendingAction + failed prompt,
    // and oversized (>2000 chars) pendingAction omitted from ack payload.
    const oversizedAction = 'A'.repeat(2100);
    const oversizedStages: DaemonSessionGoalStage[] = [
      sampleStages[0]!,
      { ...sampleStages[1]!, pendingAction: oversizedAction },
    ];
    const acknowledgeGoalStage = vi
      .fn()
      .mockResolvedValue({ stages: oversizedStages });
    let activeState: GoalStagesState | undefined;
    let activeWorkflow: ReturnType<typeof useGoalStagesWorkflow> | undefined;

    function ActiveHarness() {
      const state = useGoalStages({
        workspaceSettings: [
          { key: 'experimental.goalStages', values: { effective: true } },
        ],
        workspaceSettingsState: { status: 'loaded' },
        sessionWorkflowEnabled: false,
        connection: { status: 'connected', sessionId: 'sess-on' },
        logicalSessionKey: 'sess-on',
        goalSnapshot: sampleGoal,
        toolActivityMessages: [],
        sessionActions: {
          getGoalStages: vi.fn().mockResolvedValue({ stages: oversizedStages }),
          acknowledgeGoalStage,
          controlGoal: vi.fn().mockResolvedValue({ snapshot: sampleGoal }),
        },
        sessionOwnerGuard: { capture: () => ({ isCurrent: () => true }) },
        streamingState: 'idle',
        sessionHasActivePrompt: false,
      });
      const projection = useGoalStagesProjection(state, [], [], []);
      activeState = state;
      activeWorkflow = useGoalStagesWorkflow({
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
        sendPrompt: vi.fn().mockRejectedValue(new Error('network error')),
        openWorkflowInspector: vi.fn(),
        expandWorkflowGraph: vi.fn(),
        openSubagentPanel: vi.fn(),
        openArtifactPanel: vi.fn(),
        t,
      });
      return null;
    }

    await act(async () => {
      root.render(<ActiveHarness />);
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      activeWorkflow?.inlineCardProps?.goalContext.onConfirmContinue?.(
        '2',
        oversizedAction,
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Oversized pendingAction (>2000 chars) must not be sent in ack request.
    expect(acknowledgeGoalStage).toHaveBeenCalledWith({ stageId: '2' });
    // Because server response still carried the same pendingAction and prompt failed,
    // the local dismissal rolls back so the retry affordance stays visible.
    expect(activeState?.effectiveGoalStages[1]?.pendingAction).toBe(
      oversizedAction,
    );
    expect(activeState?.showAttentionDot).toBe(true);

    act(() => {
      root.unmount();
    });
  });

  it('auto-resumes a blocked Goal after confirming the final stage even when all stages finish during the confirmation turn', async () => {
    const t = getTranslator('en');
    const blockedGoal: GoalSnapshotV2 = {
      ...sampleGoal,
      goal: {
        ...sampleGoal.goal!,
        goalId: 'goal-final',
        revision: 3,
        status: 'blocked',
        lastReason: 'Review plan.md and confirm execution',
      },
    };
    const allCompletedStages: DaemonSessionGoalStage[] = [
      sampleStages[0]!,
      {
        ...sampleStages[1]!,
        status: 'completed',
        pendingAction: undefined,
      },
    ];
    const controlGoal = vi.fn().mockResolvedValue({
      snapshot: {
        ...blockedGoal,
        goal: { ...blockedGoal.goal!, revision: 4, status: 'active' },
      },
    });
    const state = makeState({
      goalSnapshot: blockedGoal,
      sessionActions: {
        getGoalStages: vi
          .fn()
          .mockResolvedValue({ stages: allCompletedStages }),
        acknowledgeGoalStage: vi.fn().mockResolvedValue({
          stages: [
            sampleStages[0]!,
            { ...sampleStages[1]!, pendingAction: undefined },
          ],
        }),
        controlGoal,
      },
    });
    let captured: ReturnType<typeof useGoalStagesWorkflow> | undefined;

    function Harness() {
      const projection = useGoalStagesProjection(state, [], [], []);
      captured = useGoalStagesWorkflow({
        state,
        workflow: projection,
        goalSnapshotRef: { current: blockedGoal },
        goalControlBusy: false,
        approvalOverlayActive: false,
        artifacts: [],
        selectedWorkflowTodoId: undefined,
        setSelectedWorkflowTodoId: vi.fn(),
        mainView: 'chat',
        refreshGoal: vi.fn().mockResolvedValue(blockedGoal),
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

    await act(async () => {
      captured?.inlineCardProps?.goalContext.onConfirmContinue?.(
        '2',
        'Review plan.md and confirm execution',
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(controlGoal).toHaveBeenCalledTimes(1);
    expect(controlGoal).toHaveBeenCalledWith({
      action: 'resume',
      expectedGoalId: 'goal-final',
      expectedRevision: 3,
    });

    act(() => {
      root.unmount();
    });
  });

  it('rolls back blocked-banner acknowledgement when auto-resume fails while keeping persisted pendingAction cleared', async () => {
    const t = getTranslator('en');
    const blockedGoal: GoalSnapshotV2 = {
      ...sampleGoal,
      goal: {
        ...sampleGoal.goal!,
        goalId: 'goal-resume-fail',
        revision: 5,
        status: 'blocked',
        lastReason: 'Review plan.md and confirm execution',
      },
    };
    const clearedStages: DaemonSessionGoalStage[] = [
      sampleStages[0]!,
      { ...sampleStages[1]!, status: 'completed', pendingAction: undefined },
    ];
    const getGoalStages = vi
      .fn()
      .mockResolvedValueOnce({ stages: sampleStages })
      .mockResolvedValue({ stages: clearedStages });
    const acknowledgeGoalStage = vi
      .fn()
      .mockResolvedValue({ stages: clearedStages });
    const controlGoal = vi.fn().mockRejectedValue(new Error('503 Unavailable'));
    const sessionActions = {
      getGoalStages,
      acknowledgeGoalStage,
      controlGoal,
    };
    const sessionOwnerGuard = { capture: () => ({ isCurrent: () => true }) };
    const workspaceSettings = [
      { key: 'experimental.goalStages', values: { effective: true } },
    ];
    const workspaceSettingsState = { status: 'loaded' };
    const connection = {
      status: 'connected' as const,
      sessionId: 'sess-resume-fail',
    };
    const toolActivityMessages: Message[] = [];
    let capturedState: GoalStagesState | undefined;
    let capturedWorkflow: ReturnType<typeof useGoalStagesWorkflow> | undefined;

    function Harness() {
      const state = useGoalStages({
        workspaceSettings,
        workspaceSettingsState,
        sessionWorkflowEnabled: false,
        connection,
        logicalSessionKey: 'sess-resume-fail',
        goalSnapshot: blockedGoal,
        toolActivityMessages,
        sessionActions,
        sessionOwnerGuard,
        streamingState: 'idle',
        sessionHasActivePrompt: false,
      });
      const projection = useGoalStagesProjection(state, [], [], []);
      capturedState = state;
      capturedWorkflow = useGoalStagesWorkflow({
        state,
        workflow: projection,
        goalSnapshotRef: { current: blockedGoal },
        goalControlBusy: false,
        approvalOverlayActive: false,
        artifacts: [],
        selectedWorkflowTodoId: undefined,
        setSelectedWorkflowTodoId: vi.fn(),
        mainView: 'chat',
        refreshGoal: vi.fn().mockResolvedValue(blockedGoal),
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
    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      capturedWorkflow?.inlineCardProps?.goalContext.onConfirmContinue?.(
        '2',
        'Review plan.md and confirm execution',
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(controlGoal).toHaveBeenCalledTimes(1);
    expect(
      capturedState?.effectiveGoalStages[1]?.pendingAction,
    ).toBeUndefined();
    expect(capturedState?.blockedBannerAcknowledged).toBe(false);
    expect(capturedState?.showAttentionDot).toBe(true);

    act(() => {
      root.unmount();
    });
  });

  const refreshFailureCases = [
    ['goal snapshot refresh fails', true, false],
    ['goal snapshot and stage refreshes both fail', true, true],
    ['stage refresh fails', false, true],
  ] as const;

  it.each(refreshFailureCases)(
    'rolls back blocked-banner acknowledgement when the %s after confirming the final stage',
    async (_label, refreshGoalFails, stagesRefreshFails) => {
      const t = getTranslator('en');
      const blockedGoal: GoalSnapshotV2 = {
        ...sampleGoal,
        goal: {
          ...sampleGoal.goal!,
          goalId: 'goal-refresh-fail',
          revision: 7,
          status: 'blocked',
          lastReason: 'Review plan.md and confirm execution',
        },
      };
      const clearedStages: DaemonSessionGoalStage[] = [
        sampleStages[0]!,
        { ...sampleStages[1]!, status: 'completed', pendingAction: undefined },
      ];
      const getGoalStages = vi
        .fn()
        .mockResolvedValueOnce({ stages: sampleStages })
        .mockImplementation(() =>
          stagesRefreshFails
            ? Promise.reject(new Error('503 Unavailable'))
            : Promise.resolve({ stages: clearedStages }),
        );
      const acknowledgeGoalStage = vi
        .fn()
        .mockResolvedValue({ stages: clearedStages });
      const controlGoal = vi.fn().mockResolvedValue({ snapshot: blockedGoal });
      const sessionActions = {
        getGoalStages,
        acknowledgeGoalStage,
        controlGoal,
      };
      const sessionOwnerGuard = { capture: () => ({ isCurrent: () => true }) };
      const workspaceSettings = [
        { key: 'experimental.goalStages', values: { effective: true } },
      ];
      const workspaceSettingsState = { status: 'loaded' };
      const connection = {
        status: 'connected' as const,
        sessionId: 'sess-refresh-fail',
      };
      const toolActivityMessages: Message[] = [];
      const refreshGoal = vi
        .fn()
        .mockImplementation(() =>
          refreshGoalFails
            ? Promise.reject(new Error('503 Unavailable'))
            : Promise.resolve(blockedGoal),
        );
      let capturedState: GoalStagesState | undefined;
      let capturedWorkflow:
        | ReturnType<typeof useGoalStagesWorkflow>
        | undefined;

      function Harness() {
        const state = useGoalStages({
          workspaceSettings,
          workspaceSettingsState,
          sessionWorkflowEnabled: false,
          connection,
          logicalSessionKey: 'sess-refresh-fail',
          goalSnapshot: blockedGoal,
          toolActivityMessages,
          sessionActions,
          sessionOwnerGuard,
          streamingState: 'idle',
          sessionHasActivePrompt: false,
        });
        const projection = useGoalStagesProjection(state, [], [], []);
        capturedState = state;
        capturedWorkflow = useGoalStagesWorkflow({
          state,
          workflow: projection,
          goalSnapshotRef: { current: blockedGoal },
          goalControlBusy: false,
          approvalOverlayActive: false,
          artifacts: [],
          selectedWorkflowTodoId: undefined,
          setSelectedWorkflowTodoId: vi.fn(),
          mainView: 'chat',
          refreshGoal,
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
      await act(async () => {
        root.render(<Harness />);
        await Promise.resolve();
        await Promise.resolve();
      });

      await act(async () => {
        capturedWorkflow?.inlineCardProps?.goalContext.onConfirmContinue?.(
          '2',
          'Review plan.md and confirm execution',
        );
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(controlGoal).not.toHaveBeenCalled();
      expect(
        capturedState?.effectiveGoalStages[1]?.pendingAction,
      ).toBeUndefined();
      expect(capturedState?.blockedBannerAcknowledged).toBe(false);
      expect(capturedState?.showAttentionDot).toBe(true);

      act(() => {
        root.unmount();
      });
    },
  );

  it('maps connection.goalReadOnly and omits workflow write callbacks', async () => {
    const t = getTranslator('en');
    const getGoalStages = vi.fn().mockResolvedValue({ stages: sampleStages });
    const acknowledgeGoalStage = vi
      .fn()
      .mockResolvedValue({ stages: sampleStages });
    const controlGoal = vi.fn().mockResolvedValue({ snapshot: sampleGoal });
    let capturedState: GoalStagesState | undefined;
    let capturedWorkflow: ReturnType<typeof useGoalStagesWorkflow> | undefined;

    function Harness() {
      const state = useGoalStages({
        workspaceSettings: [
          { key: 'experimental.goalStages', values: { effective: true } },
        ],
        workspaceSettingsState: { status: 'loaded' },
        sessionWorkflowEnabled: false,
        connection: {
          status: 'connected',
          sessionId: 'sess-readonly',
          goalReadOnly: true,
        },
        logicalSessionKey: 'sess-readonly',
        goalSnapshot: sampleGoal,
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
        goalSnapshotRef: { current: sampleGoal },
        goalControlBusy: false,
        approvalOverlayActive: false,
        artifacts: [],
        selectedWorkflowTodoId: undefined,
        setSelectedWorkflowTodoId: vi.fn(),
        mainView: 'chat',
        refreshGoal: vi.fn().mockResolvedValue(sampleGoal),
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
    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(capturedState?.goalReadOnly).toBe(true);
    const goalContext = capturedWorkflow?.panelWorkflow?.goalContext;
    expect(goalContext?.readOnly).toBe(true);
    expect(goalContext?.onPause).toBeUndefined();
    expect(goalContext?.onResume).toBeUndefined();
    expect(goalContext?.onConfirmContinue).toBeUndefined();
    expect(controlGoal).not.toHaveBeenCalled();
    expect(acknowledgeGoalStage).not.toHaveBeenCalled();

    act(() => {
      root.unmount();
    });
  });
});
