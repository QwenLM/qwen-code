import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from 'react';
import type {
  DaemonSessionArtifact,
  DaemonSessionGoalStage,
  DaemonSessionTaskStatus,
  GoalSnapshotV2,
} from '@qwen-code/sdk/daemon';
import type { ACPToolCall, Message, TodoItem } from '../../adapters/types';
import { isSubAgentToolCall } from '../../adapters/toolClassification';
import type { DaemonSessionActions } from '../../daemon/session/types';
import type { GoalControlExpectation } from '../../utils/goalControlRequest';
import { canResumeGoal } from '../../utils/goalGate';
import {
  adaptGoalStages,
  pruneAcknowledgedPendingActions,
  shouldAutoResumeGoalAfterConfirmation,
  stripAcknowledgedPendingActions,
  type AdaptedGoalStages,
} from './goal-stages-adapter';
import type { GoalStagesInlineCardProps } from './GoalStagesInlineCard';
import type {
  SessionWorkflowGoalContext,
  SessionWorkflowInspectorProps,
} from './SessionWorkflowInspector';
import {
  buildSessionWorkflowProjection,
  type SessionWorkflowProjection,
} from './session-workflow-model';

interface SettingLike {
  key: string;
  values: { effective?: unknown };
}

interface WorkspaceSettingsStateLike {
  error?: unknown;
  status?: unknown;
}

interface SessionConnectionLike {
  status: string;
  sessionId?: string;
  catchingUp?: boolean;
  goalReadOnly?: boolean;
}

interface SessionOwnerGuardLike {
  capture(): { isCurrent(): boolean };
}

type GoalStageSessionActions = Pick<
  DaemonSessionActions,
  'getGoalStages' | 'acknowledgeGoalStage' | 'controlGoal'
>;

export interface LocalGoalStageAckToken {
  pendingActions: Readonly<Record<string, string>>;
  blockedGoalKey: string | null;
}

const MAX_ACK_PENDING_ACTION_CHARS = 2000;

function isLocalAckClearedInStages(
  token: LocalGoalStageAckToken,
  stages: readonly DaemonSessionGoalStage[],
): boolean {
  const entries = Object.entries(token.pendingActions);
  if (entries.length === 0) return true;
  const currentById = new Map(
    stages.map((stage) => [stage.id, stage.pendingAction?.trim()]),
  );
  return entries.every(([id, action]) => currentById.get(id) !== action);
}

export interface UseGoalStagesArgs {
  workspaceSettings: readonly SettingLike[];
  workspaceSettingsState: WorkspaceSettingsStateLike;
  sessionWorkflowEnabled: boolean;
  connection: SessionConnectionLike;
  logicalSessionKey: string | undefined;
  goalSnapshot: GoalSnapshotV2 | null;
  toolActivityMessages: readonly Message[];
  sessionActions: GoalStageSessionActions;
  sessionOwnerGuard: SessionOwnerGuardLike;
  streamingState: string;
  sessionHasActivePrompt: boolean;
}

export interface GoalStagesState {
  enabled: boolean;
  goalStages: DaemonSessionGoalStage[];
  goalStagesRef: MutableRefObject<DaemonSessionGoalStage[]>;
  effectiveGoalStages: DaemonSessionGoalStage[];
  adaptedGoalStages: AdaptedGoalStages | undefined;
  usingGoalStages: boolean;
  workflowSurfaceEnabled: boolean;
  workflowFeatureEnabled: boolean;
  isTurnRunning: boolean;
  blockedBannerAcknowledged: boolean;
  showAttentionDot: boolean;
  goalReadOnly: boolean;
  goalSnapshot: GoalSnapshotV2 | null;
  toolActivityMessages: readonly Message[];
  sessionActions: GoalStageSessionActions;
  sessionOwnerGuard: SessionOwnerGuardLike;
  applyServerStages: (stages: DaemonSessionGoalStage[]) => void;
  acknowledgeLocally: (
    stageId: string,
    trimmedAction: string | undefined,
    beforeGoal: GoalSnapshotV2['goal'] | null | undefined,
  ) => LocalGoalStageAckToken;
  rollbackLocalAck: (token: LocalGoalStageAckToken) => void;
}

export interface GoalStagesProjectionBundle {
  todos: readonly TodoItem[];
  tools: readonly ACPToolCall[];
  tasks: readonly DaemonSessionTaskStatus[];
  projection: SessionWorkflowProjection | undefined;
}

export function useGoalStages({
  workspaceSettings,
  workspaceSettingsState,
  sessionWorkflowEnabled,
  connection,
  logicalSessionKey,
  goalSnapshot,
  toolActivityMessages,
  sessionActions,
  sessionOwnerGuard,
  streamingState,
  sessionHasActivePrompt,
}: UseGoalStagesArgs): GoalStagesState {
  const enabled =
    !workspaceSettingsState.error &&
    workspaceSettingsState.status !== undefined &&
    workspaceSettings.find(
      (setting) => setting.key === 'experimental.goalStages',
    )?.values.effective === true;

  const [goalStages, setGoalStages] = useState<DaemonSessionGoalStage[]>([]);
  const goalStagesRef = useRef<DaemonSessionGoalStage[]>([]);
  goalStagesRef.current = goalStages;
  const [acknowledgedPendingActions, setAcknowledgedPendingActions] = useState<
    Record<string, string>
  >({});
  const [acknowledgedBlockedGoalKey, setAcknowledgedBlockedGoalKey] = useState<
    string | null
  >(null);

  const applyServerStages = useCallback((stages: DaemonSessionGoalStage[]) => {
    setGoalStages(stages);
    setAcknowledgedPendingActions((prev) => {
      if (Object.keys(prev).length === 0) return prev;
      const pruned = pruneAcknowledgedPendingActions(prev, stages);
      return Object.keys(pruned).length === Object.keys(prev).length
        ? prev
        : pruned;
    });
  }, []);

  const acknowledgeLocally = useCallback(
    (
      stageId: string,
      trimmedAction: string | undefined,
      beforeGoal: GoalSnapshotV2['goal'] | null | undefined,
    ): LocalGoalStageAckToken => {
      const pendingActions: Record<string, string> = {};
      if (stageId && trimmedAction) {
        pendingActions[stageId] = trimmedAction;
      } else if (!stageId) {
        for (const stage of goalStagesRef.current) {
          const pending = stage.pendingAction?.trim();
          if (pending) pendingActions[stage.id] = pending;
        }
      }
      if (Object.keys(pendingActions).length > 0) {
        setAcknowledgedPendingActions((prev) => ({
          ...prev,
          ...pendingActions,
        }));
      }
      const blockedGoalKey =
        beforeGoal?.status === 'blocked'
          ? `${beforeGoal.goalId}:${beforeGoal.revision}:${beforeGoal.lastReason ?? ''}`
          : null;
      if (blockedGoalKey) {
        setAcknowledgedBlockedGoalKey(blockedGoalKey);
      }
      return { pendingActions, blockedGoalKey };
    },
    [],
  );

  const rollbackLocalAck = useCallback((token: LocalGoalStageAckToken) => {
    const entries = Object.entries(token.pendingActions);
    if (entries.length > 0) {
      setAcknowledgedPendingActions((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const [stageId, action] of entries) {
          if (next[stageId] === action) {
            delete next[stageId];
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }
    if (token.blockedGoalKey) {
      setAcknowledgedBlockedGoalKey((prev) =>
        prev === token.blockedGoalKey ? null : prev,
      );
    }
  }, []);

  const goalStageMutationSignature = useMemo(() => {
    if (!enabled) return '';
    const completedIds: string[] = [];
    for (const message of toolActivityMessages) {
      if (message.role !== 'tool_group') continue;
      for (const tool of message.tools) {
        if (
          (tool.toolName === 'task_create' ||
            tool.toolName === 'task_update') &&
          tool.status === 'completed'
        ) {
          completedIds.push(tool.callId);
        }
      }
    }
    return completedIds.join(',');
  }, [enabled, toolActivityMessages]);

  useEffect(() => {
    setGoalStages([]);
    setAcknowledgedPendingActions({});
    setAcknowledgedBlockedGoalKey(null);
  }, [logicalSessionKey, enabled]);

  useEffect(() => {
    if (
      !enabled ||
      connection.status !== 'connected' ||
      !connection.sessionId
    ) {
      return;
    }
    let cancelled = false;
    const owner = sessionOwnerGuard.capture();
    void sessionActions
      .getGoalStages()
      .then((response) => {
        if (!cancelled && owner.isCurrent()) {
          applyServerStages(response.stages);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [
    applyServerStages,
    connection.catchingUp,
    connection.sessionId,
    connection.status,
    enabled,
    goalSnapshot?.activity,
    goalSnapshot?.goal?.goalId,
    goalSnapshot?.goal?.revision,
    goalSnapshot?.goal?.status,
    goalStageMutationSignature,
    logicalSessionKey,
    sessionActions,
    sessionOwnerGuard,
  ]);

  const effectiveGoalStages = useMemo(
    () =>
      enabled
        ? stripAcknowledgedPendingActions(
            goalStages,
            acknowledgedPendingActions,
          )
        : [],
    [acknowledgedPendingActions, enabled, goalStages],
  );
  const adaptedGoalStages = useMemo(
    () =>
      enabled
        ? adaptGoalStages(effectiveGoalStages, {
            goalStatus: goalSnapshot?.goal?.status,
          })
        : undefined,
    [effectiveGoalStages, enabled, goalSnapshot?.goal?.status],
  );
  const usingGoalStages =
    enabled && (goalStages.length > 0 || Boolean(goalSnapshot?.goal));
  const workflowSurfaceEnabled = sessionWorkflowEnabled || usingGoalStages;
  const workflowFeatureEnabled = sessionWorkflowEnabled || enabled;
  const isTurnRunning = streamingState !== 'idle' || sessionHasActivePrompt;
  const blockedBannerAcknowledged = Boolean(
    goalSnapshot?.goal &&
      acknowledgedBlockedGoalKey ===
        `${goalSnapshot.goal.goalId}:${goalSnapshot.goal.revision}:${goalSnapshot.goal.lastReason ?? ''}`,
  );
  const showAttentionDot = Boolean(
    usingGoalStages &&
      ((adaptedGoalStages?.pendingActionStageIds.size ?? 0) > 0 ||
        (goalSnapshot?.goal?.status === 'blocked' &&
          !blockedBannerAcknowledged &&
          !isTurnRunning)),
  );

  return {
    enabled,
    goalStages,
    goalStagesRef,
    effectiveGoalStages,
    adaptedGoalStages,
    usingGoalStages,
    workflowSurfaceEnabled,
    workflowFeatureEnabled,
    isTurnRunning,
    blockedBannerAcknowledged,
    showAttentionDot,
    goalReadOnly: connection.goalReadOnly === true,
    goalSnapshot,
    toolActivityMessages,
    sessionActions,
    sessionOwnerGuard,
    applyServerStages,
    acknowledgeLocally,
    rollbackLocalAck,
  };
}

export function useGoalStagesProjection(
  state: GoalStagesState,
  sessionWorkflowTodos: readonly TodoItem[],
  planAgentTools: readonly ACPToolCall[],
  environmentAgentTasks: readonly DaemonSessionTaskStatus[],
): GoalStagesProjectionBundle {
  const todos = useMemo(
    () =>
      state.usingGoalStages
        ? (state.adaptedGoalStages?.todos ?? [])
        : sessionWorkflowTodos,
    [state.adaptedGoalStages, sessionWorkflowTodos, state.usingGoalStages],
  );
  const tools = useMemo(() => {
    if (!state.usingGoalStages) return planAgentTools;
    const goalAgentTools: ACPToolCall[] = [];
    for (const message of state.toolActivityMessages) {
      if (message.role !== 'tool_group') continue;
      for (const tool of message.tools) {
        if (!tool.parentToolCallId && isSubAgentToolCall(tool)) {
          goalAgentTools.push(tool);
        }
      }
    }
    return goalAgentTools;
  }, [planAgentTools, state.toolActivityMessages, state.usingGoalStages]);
  const pendingActionStageIds = state.adaptedGoalStages?.pendingActionStageIds;
  const projection = useMemo(
    () =>
      state.workflowSurfaceEnabled
        ? buildSessionWorkflowProjection(
            todos,
            tools,
            environmentAgentTasks,
            state.usingGoalStages && pendingActionStageIds?.size
              ? { pendingActionTodoIds: pendingActionStageIds }
              : undefined,
          )
        : undefined,
    [
      environmentAgentTasks,
      pendingActionStageIds,
      state.usingGoalStages,
      state.workflowSurfaceEnabled,
      todos,
      tools,
    ],
  );
  return { todos, tools, tasks: environmentAgentTasks, projection };
}

export interface UseGoalStagesWorkflowArgs {
  state: GoalStagesState;
  workflow: GoalStagesProjectionBundle;
  goalSnapshotRef: MutableRefObject<GoalSnapshotV2 | null>;
  goalControlBusy: boolean;
  approvalOverlayActive: boolean;
  artifacts: readonly DaemonSessionArtifact[];
  selectedWorkflowTodoId: string | undefined;
  setSelectedWorkflowTodoId: (todoId: string | undefined) => void;
  mainView: string;
  refreshGoal: () => Promise<GoalSnapshotV2 | null | undefined>;
  runGoalControl: (
    action: 'pause' | 'resume',
    expected?: GoalControlExpectation,
  ) => void;
  sendPrompt: (
    text: string,
    images?: undefined,
    files?: undefined,
    opts?: { suppressInputHistory?: boolean },
  ) => Promise<unknown>;
  openWorkflowInspector: () => void;
  expandWorkflowGraph: () => void;
  openSubagentPanel: (tool: ACPToolCall) => void;
  openArtifactPanel: (artifactId: string) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

export function useGoalStagesWorkflow({
  state,
  workflow,
  goalSnapshotRef,
  goalControlBusy,
  approvalOverlayActive,
  artifacts,
  selectedWorkflowTodoId,
  setSelectedWorkflowTodoId,
  mainView,
  refreshGoal,
  runGoalControl,
  sendPrompt,
  openWorkflowInspector,
  expandWorkflowGraph,
  openSubagentPanel,
  openArtifactPanel,
  t,
}: UseGoalStagesWorkflowArgs): {
  panelWorkflow: SessionWorkflowInspectorProps | undefined;
  workflowButtonLabel: string;
  showAttentionDot: boolean;
  showWorkflowButton: boolean;
  inlineCardProps: GoalStagesInlineCardProps | undefined;
} {
  const {
    acknowledgeLocally,
    applyServerStages,
    goalReadOnly,
    goalSnapshot,
    rollbackLocalAck,
    sessionActions,
    sessionOwnerGuard,
    toolActivityMessages,
  } = state;

  const resumePinnedGoal = useCallback(
    async (
      targetGoal: Pick<
        NonNullable<GoalSnapshotV2['goal']>,
        'goalId' | 'revision'
      >,
      owner: { isCurrent(): boolean },
    ): Promise<boolean> => {
      if (!owner.isCurrent()) return false;
      try {
        await sessionActions.controlGoal({
          action: 'resume',
          expectedGoalId: targetGoal.goalId,
          expectedRevision: targetGoal.revision,
        });
        if (owner.isCurrent()) {
          await refreshGoal().catch(() => undefined);
        }
        return true;
      } catch {
        if (owner.isCurrent()) {
          await refreshGoal().catch(() => undefined);
        }
        return false;
      }
    },
    [refreshGoal, sessionActions],
  );

  const handleConfirmContinue = useCallback(
    (stageId: string, pendingAction?: string) => {
      if (goalReadOnly) return;
      const owner = sessionOwnerGuard.capture();
      const beforeGoal = goalSnapshotRef.current?.goal;
      const trimmedAction = pendingAction?.trim();
      const localAckToken = acknowledgeLocally(
        stageId,
        trimmedAction,
        beforeGoal,
      );
      let promptSettled = false;
      const ackRequest = {
        ...(stageId ? { stageId } : {}),
        ...(trimmedAction &&
        trimmedAction.length <= MAX_ACK_PENDING_ACTION_CHARS
          ? { pendingAction: trimmedAction }
          : {}),
      };
      const ackPromise = sessionActions
        .acknowledgeGoalStage(
          Object.keys(ackRequest).length > 0 ? ackRequest : undefined,
        )
        .then((res) => {
          if (res && owner.isCurrent() && !promptSettled) {
            applyServerStages(res.stages);
          }
          return Boolean(
            res && isLocalAckClearedInStages(localAckToken, res.stages),
          );
        })
        .catch(() => false);
      const settleLocalAck = (
        actionPromise: Promise<{
          actionSucceeded: boolean;
          autoResumeFailed: boolean;
        }>,
      ) => {
        void Promise.all([ackPromise, actionPromise]).then(
          ([ackSucceeded, { actionSucceeded, autoResumeFailed }]) => {
            if (!owner.isCurrent()) return;
            const rollbackToken: LocalGoalStageAckToken = {
              pendingActions:
                !ackSucceeded && !actionSucceeded
                  ? localAckToken.pendingActions
                  : {},
              blockedGoalKey:
                !actionSucceeded || autoResumeFailed
                  ? localAckToken.blockedGoalKey
                  : null,
            };
            if (
              Object.keys(rollbackToken.pendingActions).length > 0 ||
              rollbackToken.blockedGoalKey !== null
            ) {
              rollbackLocalAck(rollbackToken);
            }
          },
        );
      };
      if (
        !pendingAction &&
        beforeGoal &&
        beforeGoal.status !== 'blocked' &&
        canResumeGoal(beforeGoal)
      ) {
        settleLocalAck(
          resumePinnedGoal(beforeGoal, owner).then((actionSucceeded) => ({
            actionSucceeded,
            autoResumeFailed: false,
          })),
        );
        return;
      }
      const prompt = t(
        'workflow.goal.confirmContinuePrompt',
        pendingAction ? { pendingAction } : undefined,
      );
      const promptPromise = sendPrompt(prompt, undefined, undefined, {
        suppressInputHistory: true,
      })
        .then(async (accepted) => {
          promptSettled = true;
          if (accepted === false) {
            return { actionSucceeded: false, autoResumeFailed: false };
          }
          if (!owner.isCurrent()) {
            return { actionSucceeded: true, autoResumeFailed: false };
          }
          const [latestSnapshot, latestStagesRes] = await Promise.all([
            refreshGoal().catch(() => null),
            sessionActions.getGoalStages().catch(() => null),
          ]);
          if (!owner.isCurrent()) {
            return { actionSucceeded: true, autoResumeFailed: false };
          }
          if (latestStagesRes) {
            applyServerStages(latestStagesRes.stages);
          }
          let autoResumeFailed = false;
          if (beforeGoal && !latestSnapshot) {
            // A failed snapshot refresh cannot prove the Goal left `blocked`.
            autoResumeFailed = true;
          } else if (beforeGoal && latestStagesRes) {
            if (
              shouldAutoResumeGoalAfterConfirmation({
                beforeGoal,
                afterGoal: latestSnapshot?.goal ?? null,
                stages: latestStagesRes.stages,
              })
            ) {
              autoResumeFailed = !(await resumePinnedGoal(beforeGoal, owner));
            }
          } else if (
            beforeGoal &&
            !latestStagesRes &&
            latestSnapshot?.goal?.goalId === beforeGoal.goalId &&
            latestSnapshot.goal.revision === beforeGoal.revision &&
            latestSnapshot.goal.status === 'blocked'
          ) {
            autoResumeFailed = true;
          }
          return { actionSucceeded: true, autoResumeFailed };
        })
        .catch(() => {
          promptSettled = true;
          return { actionSucceeded: false, autoResumeFailed: false };
        });

      settleLocalAck(promptPromise);
    },
    [
      acknowledgeLocally,
      applyServerStages,
      goalReadOnly,
      goalSnapshotRef,
      refreshGoal,
      resumePinnedGoal,
      rollbackLocalAck,
      sendPrompt,
      sessionActions,
      sessionOwnerGuard,
      t,
    ],
  );

  const handleDismissConfirmation = useCallback(
    (stageId: string, pendingAction?: string) => {
      const beforeGoal = goalSnapshotRef.current?.goal;
      const trimmedAction = pendingAction?.trim();
      acknowledgeLocally(stageId, trimmedAction, beforeGoal);
    },
    [acknowledgeLocally, goalSnapshotRef],
  );

  const handleSelectInlineStage = useCallback(
    (todoId: string | undefined) => {
      setSelectedWorkflowTodoId(todoId);
      if (todoId) {
        openWorkflowInspector();
      }
    },
    [openWorkflowInspector, setSelectedWorkflowTodoId],
  );

  const goalContext = useMemo<SessionWorkflowGoalContext | undefined>(
    () =>
      state.usingGoalStages
        ? {
            snapshot: goalSnapshot,
            busy: goalControlBusy,
            readOnly: state.goalReadOnly,
            hasPendingApproval: approvalOverlayActive,
            isTurnRunning: state.isTurnRunning,
            blockedBannerAcknowledged: state.blockedBannerAcknowledged,
            onPause: state.goalReadOnly
              ? undefined
              : () => runGoalControl('pause'),
            onResume: state.goalReadOnly
              ? undefined
              : (expected) => runGoalControl('resume', expected),
            onConfirmContinue: state.goalReadOnly
              ? undefined
              : handleConfirmContinue,
            onDismissConfirmation: handleDismissConfirmation,
            stageDetails: state.adaptedGoalStages?.stageDetails,
            stages: state.effectiveGoalStages,
            messages: toolActivityMessages,
          }
        : undefined,
    [
      approvalOverlayActive,
      goalControlBusy,
      goalSnapshot,
      handleConfirmContinue,
      handleDismissConfirmation,
      runGoalControl,
      state.adaptedGoalStages?.stageDetails,
      state.blockedBannerAcknowledged,
      state.effectiveGoalStages,
      state.goalReadOnly,
      state.isTurnRunning,
      state.usingGoalStages,
      toolActivityMessages,
    ],
  );

  const panelWorkflow: SessionWorkflowInspectorProps | undefined =
    state.workflowSurfaceEnabled
      ? {
          todos: workflow.todos,
          tools: workflow.tools,
          tasks: workflow.tasks,
          projection: workflow.projection,
          artifacts,
          selectedTodoId: selectedWorkflowTodoId,
          onSelectedTodoIdChange: setSelectedWorkflowTodoId,
          onExpandGraph: expandWorkflowGraph,
          onOpenSubagent: openSubagentPanel,
          onOpenArtifact: openArtifactPanel,
          canvasMode: mainView === 'cockpit',
          ...(goalContext ? { goalContext } : {}),
        }
      : undefined;

  const workflowButtonLabel =
    state.usingGoalStages && workflow.todos.length > 0
      ? `${t('workflow.title')} · ${workflow.projection?.completedCount ?? 0}/${workflow.todos.length}`
      : t('workflow.title');

  const showWorkflowButton =
    state.workflowSurfaceEnabled &&
    (workflow.todos.length > 0 ||
      Boolean(state.usingGoalStages && goalSnapshot?.goal) ||
      mainView === 'cockpit');

  const inlineCardProps: GoalStagesInlineCardProps | undefined =
    state.usingGoalStages &&
    state.goalStages.length > 0 &&
    mainView === 'chat' &&
    workflow.projection &&
    goalContext
      ? {
          todos: workflow.todos,
          tools: workflow.tools,
          tasks: workflow.tasks,
          projection: workflow.projection,
          artifacts,
          selectedTodoId: selectedWorkflowTodoId,
          onSelectStage: handleSelectInlineStage,
          onExpandGraph: expandWorkflowGraph,
          onOpenSubagent: openSubagentPanel,
          onOpenArtifact: openArtifactPanel,
          goalContext,
        }
      : undefined;

  return {
    panelWorkflow,
    workflowButtonLabel,
    showAttentionDot: state.showAttentionDot,
    showWorkflowButton,
    inlineCardProps,
  };
}
