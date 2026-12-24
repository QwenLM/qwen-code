/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import type {
  DaemonSessionArtifact,
  DaemonSessionGoalStage,
} from '@qwen-code/sdk/daemon';
import {
  AlertCircleIcon,
  ArrowDownIcon,
  ArrowUpRightIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  FileTextIcon,
  Maximize2Icon,
  PauseIcon,
  PlayIcon,
  SearchIcon,
  SkipBackIcon,
} from 'lucide-react';
import type { ACPToolCall, TodoItem } from '../../adapters/types';
import { useI18n } from '../../i18n';
import { canResumeGoal } from '../../utils/goalGate';
import { goalStatusTone } from '../GoalStatusStrip';
import { artifactDisplayName } from '../artifacts/artifactUtils';
import { getSubagentDetailsUnavailableReason } from '../messages/toolFormatting';
import { GoalStageFlowGraph } from './GoalStageFlowGraph';
import {
  matchStageArtifacts,
  type GoalStageDetail,
} from './goal-stages-adapter';
import {
  buildGoalStageLogEntries,
  buildGoalStageTimelineFrames,
} from './goal-stages-timeline';
import {
  buildSessionWorkflowProjection,
  workflowClock,
  workflowInitials,
  workflowTaskStatusKey,
  type SessionWorkflowProjection,
} from './session-workflow-model';
import type { SessionWorkflowGoalContext } from './SessionWorkflowInspector';
import styles from './SessionWorkflowInspector.module.css';

const OBJECTIVE_CLAMP_THRESHOLD = 90;
const TIMELINE_PLAY_INTERVAL_MS = 900;

type GoalInspectorTab = 'overview' | 'log' | 'graph' | 'members';

export interface GoalAttentionEntry {
  todo: TodoItem;
  pendingAction?: string;
  artifacts: DaemonSessionArtifact[];
}

export interface GoalStagesInspectorProps {
  todos: readonly TodoItem[];
  artifacts: readonly DaemonSessionArtifact[];
  projection: SessionWorkflowProjection;
  goalContext: SessionWorkflowGoalContext;
  attentionEntries: readonly GoalAttentionEntry[];
  effectiveSelectedTodoId: string | undefined;
  selectedStage: {
    detail: GoalStageDetail | undefined;
    narrative: string | undefined;
    artifacts: readonly DaemonSessionArtifact[];
    toolCount: number;
  };
  onSelectedTodoIdChange: (todoId: string | undefined) => void;
  onExpandGraph: () => void;
  onOpenSubagent: (tool: ACPToolCall) => void;
  onOpenArtifact?: (artifactId: string) => void;
  renderDependencies: () => ReactNode;
  renderLinkedAgents: () => ReactNode;
}

export function GoalStagesInspector({
  todos,
  artifacts,
  projection,
  goalContext,
  attentionEntries,
  effectiveSelectedTodoId,
  selectedStage,
  onSelectedTodoIdChange,
  onExpandGraph,
  onOpenSubagent,
  onOpenArtifact,
  renderDependencies,
  renderLinkedAgents,
}: GoalStagesInspectorProps) {
  const { language, t } = useI18n();
  const goal = goalContext.snapshot?.goal ?? null;
  const goalComplete = goal?.status === 'complete';
  const stageDetails = goalContext.stageDetails;
  const {
    detail: selectedStageDetail,
    narrative: selectedStageNarrative,
    artifacts: selectedStageArtifacts,
  } = selectedStage;
  const pendingActionIds = useMemo(() => {
    const ids = new Set<string>();
    for (const entry of attentionEntries) {
      if (entry.pendingAction) ids.add(entry.todo.id);
    }
    return ids;
  }, [attentionEntries]);

  const [activeTab, setActiveTab] = useState<GoalInspectorTab>('overview');
  const [objectiveExpanded, setObjectiveExpanded] = useState(false);
  const [logQuery, setLogQuery] = useState('');
  const [pinnedFrameIndex, setPinnedFrameIndex] = useState<number | null>(null);
  const [isPlayingTimeline, setIsPlayingTimeline] = useState(false);
  const logListRef = useRef<HTMLDivElement>(null);
  const tabIdPrefix = useId();
  const tabButtonRefs = useRef<
    Partial<Record<GoalInspectorTab, HTMLButtonElement | null>>
  >({});

  const hasMembersTab = projection.activity.length > 0;
  const effectiveTab: GoalInspectorTab =
    activeTab === 'members' && !hasMembersTab ? 'overview' : activeTab;
  const visibleTabs: GoalInspectorTab[] = hasMembersTab
    ? ['overview', 'log', 'graph', 'members']
    : ['overview', 'log', 'graph'];

  const handleTabListKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const currentIndex = visibleTabs.indexOf(effectiveTab);
    if (currentIndex === -1) return;
    const isRtl =
      typeof document !== 'undefined' &&
      getComputedStyle(event.currentTarget).direction === 'rtl';
    let nextIndex: number | undefined;
    if (event.key === 'ArrowRight') {
      nextIndex =
        (currentIndex + (isRtl ? -1 : 1) + visibleTabs.length) %
        visibleTabs.length;
    } else if (event.key === 'ArrowLeft') {
      nextIndex =
        (currentIndex + (isRtl ? 1 : -1) + visibleTabs.length) %
        visibleTabs.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = visibleTabs.length - 1;
    }
    if (nextIndex === undefined) return;
    event.preventDefault();
    const nextTab = visibleTabs[nextIndex]!;
    setActiveTab(nextTab);
    tabButtonRefs.current[nextTab]?.focus();
  };

  const synthesizedStages = useMemo<readonly DaemonSessionGoalStage[]>(() => {
    if (goalContext.stages && goalContext.stages.length > 0) {
      return goalContext.stages;
    }
    return todos.map((todo) => {
      const detail = stageDetails?.get(todo.id);
      return {
        id: todo.id,
        subject: todo.content,
        description: detail?.description ?? '',
        status: todo.status,
        blocks: [],
        blockedBy: [...(todo.blockedBy ?? [])],
        ...(detail?.summary ? { summary: detail.summary } : {}),
        ...(detail?.artifactIds.length
          ? { artifactIds: [...detail.artifactIds] }
          : {}),
        ...(detail?.pendingAction
          ? { pendingAction: detail.pendingAction }
          : {}),
      };
    });
  }, [goalContext, stageDetails, todos]);

  const logEntries = useMemo(
    () =>
      buildGoalStageLogEntries(
        goalContext.messages ?? [],
        synthesizedStages,
        artifacts,
        goalContext.snapshot,
      ),
    [artifacts, goalContext, synthesizedStages],
  );

  const filteredLogEntries = useMemo(() => {
    const query = logQuery.trim().toLowerCase();
    if (!query) return logEntries;
    return logEntries.filter((entry) =>
      [entry.title, entry.detail ?? '', entry.actor, entry.kind]
        .join(' ')
        .toLowerCase()
        .includes(query),
    );
  }, [logEntries, logQuery]);

  const timelineFrames = useMemo(
    () =>
      todos.length > 0
        ? buildGoalStageTimelineFrames(
            goalContext.messages ?? [],
            synthesizedStages,
            todos,
            pendingActionIds,
          )
        : [],
    [goalContext, pendingActionIds, synthesizedStages, todos],
  );

  const maxFrameIndex = Math.max(0, timelineFrames.length - 1);
  const activeFrameIndex =
    pinnedFrameIndex === null
      ? maxFrameIndex
      : Math.min(Math.max(0, pinnedFrameIndex), maxFrameIndex);
  const isLiveGraphFrame = activeFrameIndex === maxFrameIndex;
  const activeGraphFrame = timelineFrames[activeFrameIndex];

  useEffect(() => {
    if (!isPlayingTimeline) return;
    if (effectiveTab !== 'graph' || maxFrameIndex === 0 || isLiveGraphFrame) {
      setIsPlayingTimeline(false);
      return;
    }
    const timer = window.setInterval(() => {
      setPinnedFrameIndex((prev) => {
        const next = (prev ?? maxFrameIndex) + 1;
        return next >= maxFrameIndex ? null : next;
      });
    }, TIMELINE_PLAY_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [effectiveTab, isLiveGraphFrame, isPlayingTimeline, maxFrameIndex]);

  // Only derive a replay projection when actually scrubbing a historical frame
  // on the Graph tab — live frame reuses `projection` with 0 extra builds.
  const activeGraphProjection = useMemo(() => {
    if (effectiveTab !== 'graph' || isLiveGraphFrame || !activeGraphFrame) {
      return projection;
    }
    return buildSessionWorkflowProjection(
      activeGraphFrame.todos,
      [],
      [],
      activeGraphFrame.pendingActionTodoIds.size > 0
        ? { pendingActionTodoIds: activeGraphFrame.pendingActionTodoIds }
        : undefined,
    );
  }, [activeGraphFrame, effectiveTab, isLiveGraphFrame, projection]);

  const openSubagentDetails = (tool: ACPToolCall) => {
    if (!getSubagentDetailsUnavailableReason(tool)) onOpenSubagent(tool);
  };

  const isTurnRunning = Boolean(goalContext?.isTurnRunning);
  const goalBlockedUnacknowledged = Boolean(
    goal?.status === 'blocked' &&
      !goalContext?.blockedBannerAcknowledged &&
      !isTurnRunning,
  );
  const canPauseGoalAction = Boolean(
    goal && goal.status === 'active' && goalContext?.onPause,
  );
  const canResumeGoalAction = Boolean(
    !isTurnRunning && goal && canResumeGoal(goal) && goalContext?.onResume,
  );

  if (todos.length === 0) {
    if (!goal) return null;
    return (
      <div
        className={styles.inspector}
        data-testid="workflow-inspector-goal-empty"
      >
        <section className={styles.summary}>
          <div className={styles.goalHeader}>
            <span
              className={styles.goalStatusBadge}
              data-status={
                isTurnRunning ? 'running' : goalStatusTone(goal.status)
              }
              data-testid="workflow-goal-status"
            >
              {isTurnRunning
                ? t('goal.status.active')
                : t(`goal.status.${goal.status}`)}
            </span>
            {(canPauseGoalAction || canResumeGoalAction) && (
              <div className={styles.goalControls}>
                {canPauseGoalAction && (
                  <button
                    className={styles.goalControlButton}
                    data-plan-interactive
                    data-testid="workflow-goal-pause"
                    disabled={goalContext.busy}
                    onClick={goalContext.onPause}
                    type="button"
                  >
                    <PauseIcon aria-hidden="true" />
                    {t('workflow.goal.pause')}
                  </button>
                )}
                {canResumeGoalAction && (
                  <button
                    className={styles.goalPrimaryButton}
                    data-plan-interactive
                    data-testid="workflow-goal-resume"
                    disabled={goalContext.busy}
                    onClick={goalContext.onResume}
                    type="button"
                  >
                    <PlayIcon aria-hidden="true" />
                    {t('workflow.goal.resume')}
                  </button>
                )}
              </div>
            )}
          </div>
          <p className={styles.goalObjective} title={goal.objective}>
            {goal.objective}
          </p>
          {goalBlockedUnacknowledged && (
            <div
              className={styles.goalBlockedNotice}
              data-testid="workflow-goal-attention"
            >
              <p>{goal.lastReason || t('goal.blocked')}</p>
              {goalContext.onConfirmContinue && (
                <button
                  className={styles.confirmContinueButton}
                  data-plan-interactive
                  data-testid="workflow-goal-confirm-continue"
                  disabled={goalContext.busy}
                  onClick={() =>
                    goalContext.onConfirmContinue?.('', goal.lastReason)
                  }
                  type="button"
                >
                  {t('workflow.goal.confirmContinue')}
                </button>
              )}
            </div>
          )}
          <p className={styles.goalEmptyHint}>
            {t('workflow.goal.emptyNoStages')}
          </p>
        </section>
      </div>
    );
  }

  const goalBlockedWithoutStageAction = Boolean(
    goalContext &&
      goalBlockedUnacknowledged &&
      !attentionEntries.some((entry) => Boolean(entry.pendingAction)),
  );
  const goalPendingApprovalNotice = Boolean(
    goalContext?.hasPendingApproval &&
      !goalBlockedWithoutStageAction &&
      attentionEntries.length === 0,
  );
  const totalAttentionCount =
    attentionEntries.length +
    (goalBlockedWithoutStageAction || goalPendingApprovalNotice ? 1 : 0);
  const hasGoalAttention = Boolean(
    goalContext &&
      (totalAttentionCount > 0 ||
        (!isTurnRunning &&
          (goalBlockedUnacknowledged ||
            goal?.status === 'paused' ||
            goal?.status === 'usage_limited')) ||
        goalContext.hasPendingApproval),
  );
  const summaryStatusI18nKey = hasGoalAttention
    ? 'workflow.task.attention'
    : projection.taskStatusI18nKey;
  const summaryStatusTone = hasGoalAttention
    ? 'attention'
    : projection.taskStatusTone;

  const runningStage = todos.find((todo) => {
    const status = projection.states.get(todo.id)?.status;
    return status === 'running' || status === 'in_progress';
  });
  const runningDetail = runningStage
    ? stageDetails?.get(runningStage.id)
    : undefined;
  const isGoalLive = Boolean(
    (isTurnRunning || goal?.status === 'active') && !hasGoalAttention,
  );
  const headerTone = isTurnRunning
    ? 'running'
    : goal
      ? goalStatusTone(goal.status)
      : hasGoalAttention
        ? 'attention'
        : projection.taskStatusTone === 'completed'
          ? 'done'
          : 'running';
  const workingMembers = projection.activity.filter(
    (task) => task.status === 'running',
  );
  const standingByMembers = projection.activity.filter(
    (task) => task.status !== 'running',
  );

  const renderMemberRows = (members: typeof projection.activity) =>
    members.map((task) => {
      const tool = projection.toolsByTaskId.get(task.id);
      const content = (
        <>
          <span className={styles.memberAvatar}>
            {workflowInitials(task.subagentType || task.label)}
            <span className={styles.memberDot} data-status={task.status} />
          </span>
          <span className={styles.itemText}>
            <strong>{task.label}</strong>
            <small>
              {task.recentActivities?.at(-1)?.description || task.description}
            </small>
          </span>
          <span className={styles.stateLabel} data-status={task.status}>
            {t(workflowTaskStatusKey(task.status))}
          </span>
        </>
      );
      return tool ? (
        <button
          key={task.id}
          className={styles.memberRow}
          aria-disabled={
            !!getSubagentDetailsUnavailableReason(tool) || undefined
          }
          title={t(
            getSubagentDetailsUnavailableReason(tool) ??
              'planExecution.openDetails',
          )}
          onClick={() => openSubagentDetails(tool)}
          type="button"
        >
          {content}
        </button>
      ) : (
        <div key={task.id} className={styles.memberRow}>
          {content}
        </div>
      );
    });

  return (
    <div className={styles.inspector} data-testid="workflow-inspector">
      <header className={styles.swarmHeader}>
        <h2 className={styles.swarmTitle}>{t('workflow.goal.inlineTitle')}</h2>
        <div className={styles.swarmHeaderRight}>
          <div className={styles.swarmHeaderStatus}>
            <span
              className={styles.liveDot}
              data-status={headerTone}
              data-live={isGoalLive || undefined}
              aria-hidden="true"
            />
            {isTurnRunning ? (
              <span
                className={styles.inlineStatusText}
                data-status="running"
                data-testid="workflow-goal-status"
              >
                {t('goal.status.active')}
              </span>
            ) : goal ? (
              <span
                className={styles.inlineStatusText}
                data-status={goalStatusTone(goal.status)}
                data-testid="workflow-goal-status"
              >
                {t(`goal.status.${goal.status}`)}
              </span>
            ) : (
              <span
                className={styles.inlineStatusText}
                data-status={headerTone}
                data-testid="workflow-goal-status"
              >
                {t(summaryStatusI18nKey)}
              </span>
            )}
          </div>
          <div className={styles.goalControls}>
            {canPauseGoalAction && (
              <button
                className={styles.ghostControlButton}
                data-plan-interactive
                data-testid="workflow-goal-pause"
                disabled={goalContext.busy}
                onClick={goalContext.onPause}
                type="button"
              >
                <PauseIcon aria-hidden="true" />
                {t('workflow.goal.pause')}
              </button>
            )}
            {canResumeGoalAction && (
              <button
                className={styles.ghostControlButton}
                data-plan-interactive
                data-testid="workflow-goal-resume"
                disabled={goalContext.busy}
                onClick={goalContext.onResume}
                type="button"
              >
                <PlayIcon aria-hidden="true" />
                {t('workflow.goal.resume')}
              </button>
            )}
            <button
              className={styles.headerIconButton}
              data-plan-interactive
              data-testid="workflow-goal-expand"
              aria-label={t('workflow.inspector.expandGraph')}
              title={t('workflow.goal.fullscreenGraph')}
              onClick={onExpandGraph}
              type="button"
            >
              <Maximize2Icon aria-hidden="true" />
            </button>
          </div>
        </div>
      </header>

      <nav
        className={styles.tabBar}
        role="tablist"
        aria-label={t('workflow.title')}
        data-testid="workflow-goal-tabs"
        onKeyDown={handleTabListKeyDown}
      >
        <button
          ref={(el) => {
            tabButtonRefs.current.overview = el;
          }}
          id={`${tabIdPrefix}-tab-overview`}
          type="button"
          role="tab"
          className={styles.tabButton}
          aria-selected={effectiveTab === 'overview'}
          aria-controls={`${tabIdPrefix}-panel-overview`}
          tabIndex={effectiveTab === 'overview' ? 0 : -1}
          data-testid="workflow-tab-overview"
          onClick={() => setActiveTab('overview')}
        >
          {t('workflow.goal.tabOverview')}
        </button>
        <button
          ref={(el) => {
            tabButtonRefs.current.log = el;
          }}
          id={`${tabIdPrefix}-tab-log`}
          type="button"
          role="tab"
          className={styles.tabButton}
          aria-selected={effectiveTab === 'log'}
          aria-controls={`${tabIdPrefix}-panel-log`}
          tabIndex={effectiveTab === 'log' ? 0 : -1}
          data-testid="workflow-tab-log"
          onClick={() => setActiveTab('log')}
        >
          <span>{t('workflow.goal.tabLog')}</span>
          <span className={styles.tabCount}>{logEntries.length}</span>
        </button>
        <button
          ref={(el) => {
            tabButtonRefs.current.graph = el;
          }}
          id={`${tabIdPrefix}-tab-graph`}
          type="button"
          role="tab"
          className={styles.tabButton}
          aria-selected={effectiveTab === 'graph'}
          aria-controls={`${tabIdPrefix}-panel-graph`}
          tabIndex={effectiveTab === 'graph' ? 0 : -1}
          data-testid="workflow-tab-graph"
          onClick={() => setActiveTab('graph')}
        >
          {t('workflow.goal.tabGraph')}
        </button>
        {hasMembersTab && (
          <button
            ref={(el) => {
              tabButtonRefs.current.members = el;
            }}
            id={`${tabIdPrefix}-tab-members`}
            type="button"
            role="tab"
            className={styles.tabButton}
            aria-selected={effectiveTab === 'members'}
            aria-controls={`${tabIdPrefix}-panel-members`}
            tabIndex={effectiveTab === 'members' ? 0 : -1}
            data-testid="workflow-tab-members"
            onClick={() => setActiveTab('members')}
          >
            <span>{t('workflow.goal.tabMembers')}</span>
            <span className={styles.tabCount}>
              {projection.activity.length}
            </span>
          </button>
        )}
      </nav>

      {effectiveTab === 'overview' && (
        <div
          id={`${tabIdPrefix}-panel-overview`}
          className={styles.tabPanel}
          role="tabpanel"
          aria-labelledby={`${tabIdPrefix}-tab-overview`}
          data-testid="workflow-panel-overview"
        >
          {goal && (
            <section className={styles.goalCard}>
              <span className={styles.eyebrow}>
                {t('workflow.goal.eyebrow')}
              </span>
              <p
                className={
                  !objectiveExpanded &&
                  goal.objective.length > OBJECTIVE_CLAMP_THRESHOLD
                    ? `${styles.goalCardObjective} ${styles.goalCardObjectiveClamped}`
                    : styles.goalCardObjective
                }
                title={goal.objective}
              >
                {goal.objective}
              </p>
              {goal.objective.length > OBJECTIVE_CLAMP_THRESHOLD && (
                <button
                  type="button"
                  className={styles.textToggleButton}
                  data-testid="workflow-goal-objective-toggle"
                  onClick={() => setObjectiveExpanded((prev) => !prev)}
                >
                  {objectiveExpanded
                    ? t('workflow.goal.showLess')
                    : t('workflow.goal.showFull')}
                </button>
              )}
            </section>
          )}

          {totalAttentionCount > 0 ? (
            <section
              className={styles.spotlightAttention}
              data-testid="workflow-spotlight-attention"
            >
              <div className={styles.spotlightHeading}>
                <span
                  className={styles.liveDot}
                  data-status="attention"
                  aria-hidden="true"
                />
                <h2>{t('workflow.tabs.attention')}</h2>
                <span className={styles.spotlightCount}>
                  {totalAttentionCount}
                </span>
              </div>
              {attentionEntries.map(
                ({ todo, pendingAction, artifacts: stageArtifacts }) =>
                  pendingAction ? (
                    <div className={styles.spotlightAttentionRow} key={todo.id}>
                      <button
                        aria-pressed={effectiveSelectedTodoId === todo.id}
                        className={styles.attentionSelectButton}
                        onClick={() => onSelectedTodoIdChange(todo.id)}
                        type="button"
                      >
                        <AlertCircleIcon
                          aria-hidden="true"
                          className={styles.attentionGlyph}
                        />
                        <span className={styles.itemText}>
                          <strong>{todo.content}</strong>
                          <small>{pendingAction}</small>
                        </span>
                        <ChevronRightIcon
                          className="rtl:-scale-x-100"
                          aria-hidden="true"
                        />
                      </button>
                      {(stageArtifacts.length > 0 ||
                        goalContext.onConfirmContinue) && (
                        <div className={styles.attentionActionFooter}>
                          {stageArtifacts.length > 0 && (
                            <div
                              className={styles.attentionDeliverables}
                              data-testid={`workflow-attention-deliverables-${todo.id}`}
                            >
                              {stageArtifacts.map((artifact) => (
                                <button
                                  className={styles.deliverableChip}
                                  data-plan-interactive
                                  disabled={!onOpenArtifact}
                                  key={artifact.id}
                                  onClick={() => onOpenArtifact?.(artifact.id)}
                                  type="button"
                                >
                                  <span>{artifactDisplayName(artifact)}</span>
                                  <ArrowUpRightIcon aria-hidden="true" />
                                </button>
                              ))}
                            </div>
                          )}
                          {goalContext.onConfirmContinue && (
                            <button
                              className={styles.confirmContinueButton}
                              data-plan-interactive
                              data-testid={`workflow-confirm-continue-${todo.id}`}
                              disabled={goalContext.busy}
                              onClick={() =>
                                goalContext.onConfirmContinue?.(
                                  todo.id,
                                  pendingAction,
                                )
                              }
                              type="button"
                            >
                              {t('workflow.goal.confirmContinue')}
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  ) : (
                    <button
                      aria-pressed={effectiveSelectedTodoId === todo.id}
                      className={styles.attentionSelectButton}
                      key={todo.id}
                      onClick={() => onSelectedTodoIdChange(todo.id)}
                      type="button"
                    >
                      <AlertCircleIcon
                        aria-hidden="true"
                        className={styles.attentionGlyph}
                      />
                      <span>{todo.content}</span>
                      <ChevronRightIcon
                        className="rtl:-scale-x-100"
                        aria-hidden="true"
                      />
                    </button>
                  ),
              )}
              {(goalBlockedWithoutStageAction || goalPendingApprovalNotice) && (
                <div
                  className={styles.spotlightAttentionRow}
                  data-testid="workflow-goal-attention"
                >
                  <div className={styles.attentionNoticeRow}>
                    <AlertCircleIcon
                      aria-hidden="true"
                      className={styles.attentionGlyph}
                    />
                    <span>
                      {goalBlockedWithoutStageAction
                        ? goal?.lastReason || t('goal.blocked')
                        : t('workflow.tabs.attention')}
                    </span>
                  </div>
                  {goalBlockedWithoutStageAction &&
                    goalContext.onConfirmContinue && (
                      <div className={styles.attentionActionFooter}>
                        <button
                          className={styles.confirmContinueButton}
                          data-plan-interactive
                          data-testid="workflow-goal-confirm-continue"
                          disabled={goalContext.busy}
                          onClick={() =>
                            goalContext.onConfirmContinue?.(
                              effectiveSelectedTodoId ?? '',
                              goal?.lastReason,
                            )
                          }
                          type="button"
                        >
                          {t('workflow.goal.confirmContinue')}
                        </button>
                      </div>
                    )}
                </div>
              )}
            </section>
          ) : (
            runningStage && (
              <section
                className={styles.spotlightRunning}
                data-testid="workflow-spotlight-running"
              >
                <div className={styles.spotlightRunningHeader}>
                  <span
                    className={styles.liveDot}
                    data-status="running"
                    data-live="true"
                    aria-hidden="true"
                  />
                  <span>{t('workflow.goal.runningNow')}</span>
                </div>
                <strong>{runningStage.content}</strong>
                {(runningDetail?.summary ||
                  runningDetail?.description.trim()) && (
                  <p>
                    {runningDetail.summary || runningDetail.description.trim()}
                  </p>
                )}
              </section>
            )
          )}

          <section className={styles.progressCapsule}>
            <div className={styles.progressCapsuleRow}>
              <div className={styles.progressCapsulePrimary}>
                <svg
                  className={styles.progressRing}
                  viewBox="0 0 20 20"
                  aria-hidden="true"
                  data-status={summaryStatusTone}
                >
                  <circle
                    className={styles.progressRingTrack}
                    cx="10"
                    cy="10"
                    r="7.5"
                  />
                  <circle
                    className={styles.progressRingFill}
                    cx="10"
                    cy="10"
                    r="7.5"
                    strokeDasharray={47.12}
                    strokeDashoffset={
                      47.12 * (1 - projection.progressPercent / 100)
                    }
                  />
                </svg>
                <strong className={styles.capsuleCount}>
                  {projection.completedCount}/{todos.length}
                </strong>
                {projection.progressPercent === 100 && !hasGoalAttention ? (
                  <span
                    className={styles.capsuleLabel}
                    data-testid="workflow-goal-completed-summary"
                  >
                    {t('workflow.goal.completedSummary', {
                      completed: projection.completedCount,
                      deliverables: artifacts.length,
                    })}
                  </span>
                ) : (
                  <span className={styles.capsuleLabel}>
                    {t('workflow.goal.stagesHeading')}
                  </span>
                )}
              </div>
              {!(projection.progressPercent === 100 && !hasGoalAttention) && (
                <span
                  className={styles.capsuleStatusPill}
                  data-status={
                    totalAttentionCount > 0
                      ? 'attention'
                      : projection.activeAgents.length > 0
                        ? 'running'
                        : 'idle'
                  }
                >
                  <span className={styles.capsuleMicroDot} aria-hidden="true" />
                  {totalAttentionCount > 0
                    ? t('workflow.inspector.attentionCount', {
                        count: totalAttentionCount,
                      })
                    : t('workflow.inspector.activeAgents', {
                        count: projection.activeAgents.length,
                      })}
                </span>
              )}
            </div>
            <div
              className={styles.capsuleHairline}
              role="progressbar"
              aria-label={t('planExecution.overallProgress')}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={projection.progressPercent}
              data-status={summaryStatusTone}
            >
              <span style={{ width: `${projection.progressPercent}%` }} />
            </div>
          </section>

          <section
            className={styles.stageCardsSection}
            data-testid="workflow-step-list"
          >
            <div className={styles.stagesSectionHeading}>
              <h2>{t('workflow.goal.stagesHeading')}</h2>
              <span>{todos.length}</span>
            </div>
            <div className={styles.stageCards}>
              {todos.map((todo) => {
                const state = projection.states.get(todo.id);
                const isSelected = effectiveSelectedTodoId === todo.id;
                const stageDetail = stageDetails?.get(todo.id);
                const preview =
                  stageDetail?.summary ||
                  stageDetail?.description.trim() ||
                  undefined;
                const hasPending =
                  !goalComplete && Boolean(stageDetail?.pendingAction);
                const matchedStageArtifacts = stageDetail?.artifactIds.length
                  ? matchStageArtifacts(stageDetail.artifactIds, artifacts)
                  : [];
                const badgeTone = hasPending
                  ? 'attention'
                  : (state?.status ?? todo.status);
                return (
                  <div
                    key={todo.id}
                    className={styles.stageCard}
                    data-selected={isSelected || undefined}
                    data-attention={hasPending || undefined}
                  >
                    <button
                      type="button"
                      className={styles.stageCardHeader}
                      aria-pressed={isSelected}
                      onClick={() => onSelectedTodoIdChange(todo.id)}
                    >
                      <span className={styles.stageCardTopRow}>
                        <span className={styles.stageCardIdentity}>
                          <span
                            className={styles.stageStatusDot}
                            data-status={badgeTone}
                            aria-hidden="true"
                          />
                          <strong>{todo.content}</strong>
                          {state && (
                            <span
                              className={styles.stageInlineStatus}
                              data-status={badgeTone}
                            >
                              {t(`planExecution.status.${state.status}`)}
                            </span>
                          )}
                        </span>
                        <span className={styles.stageCardMeta}>
                          <span
                            className={styles.stageMiniBar}
                            data-status={badgeTone}
                            aria-hidden="true"
                          >
                            <span />
                          </span>
                          {matchedStageArtifacts.length > 0 && (
                            <span className={styles.stageDeliverableCount}>
                              <FileTextIcon aria-hidden="true" />
                              <span>{matchedStageArtifacts.length}</span>
                            </span>
                          )}
                          <ChevronRightIcon
                            className={`${styles.stageChevron} rtl:-scale-x-100`}
                            data-open={isSelected || undefined}
                            aria-hidden="true"
                          />
                        </span>
                      </span>
                      {preview && (
                        <small className={styles.stagePreview}>{preview}</small>
                      )}
                    </button>

                    {isSelected && (
                      <div
                        className={styles.stageDrawer}
                        data-testid="workflow-step-detail"
                      >
                        {selectedStageNarrative && (
                          <div
                            className={styles.stageNarrative}
                            data-testid="workflow-stage-summary"
                          >
                            <h3>{t('workflow.goal.stageSummary')}</h3>
                            <p>{selectedStageNarrative}</p>
                          </div>
                        )}
                        {selectedStageDetail?.pendingAction &&
                          !goalComplete && (
                            <div
                              className={styles.stagePendingAction}
                              data-testid="workflow-stage-pending-action"
                            >
                              <strong>
                                {t('workflow.goal.pendingAction')}
                              </strong>
                              <p>{selectedStageDetail.pendingAction}</p>
                            </div>
                          )}
                        {selectedStageArtifacts.length > 0 && (
                          <div
                            className={styles.stageDeliverables}
                            data-testid="workflow-stage-deliverables"
                          >
                            <h3>{t('workflow.goal.stageDeliverables')}</h3>
                            <div className={styles.deliverables}>
                              {selectedStageArtifacts.map((artifact) => (
                                <button
                                  disabled={!onOpenArtifact}
                                  key={artifact.id}
                                  onClick={() => onOpenArtifact?.(artifact.id)}
                                  type="button"
                                >
                                  <span className={styles.itemText}>
                                    <strong>
                                      {artifactDisplayName(artifact)}
                                    </strong>
                                    <small className={styles.metrics}>
                                      <span>{artifact.kind}</span>
                                      <span>{artifact.status}</span>
                                    </small>
                                  </span>
                                  <ArrowUpRightIcon aria-hidden="true" />
                                </button>
                              ))}
                            </div>
                          </div>
                        )}
                        {renderDependencies()}
                        {selectedStage.toolCount > 0 && renderLinkedAgents()}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </section>

          {artifacts.length > 0 && (
            <details className={styles.collapsible}>
              <summary>
                <span>{t('workflow.deliverables.title')}</span>
                <small>{artifacts.length}</small>
              </summary>
              <div className={styles.deliverables}>
                {artifacts.map((artifact) => (
                  <button
                    disabled={!onOpenArtifact}
                    key={artifact.id}
                    onClick={() => onOpenArtifact?.(artifact.id)}
                    type="button"
                  >
                    <span className={styles.itemText}>
                      <strong>{artifactDisplayName(artifact)}</strong>
                      <small className={styles.metrics}>
                        <span>{artifact.kind}</span>
                        <span>{artifact.status}</span>
                      </small>
                    </span>
                    <ArrowUpRightIcon aria-hidden="true" />
                  </button>
                ))}
              </div>
            </details>
          )}
        </div>
      )}

      {effectiveTab === 'log' && (
        <div
          id={`${tabIdPrefix}-panel-log`}
          className={styles.tabPanel}
          role="tabpanel"
          aria-labelledby={`${tabIdPrefix}-tab-log`}
          data-testid="workflow-panel-log"
        >
          <div className={styles.logSearchBar}>
            <SearchIcon aria-hidden="true" />
            <input
              type="search"
              className={styles.logSearchInput}
              value={logQuery}
              onChange={(event) => setLogQuery(event.target.value)}
              placeholder={t('workflow.goal.logSearchPlaceholder')}
              aria-label={t('workflow.goal.logSearchPlaceholder')}
              data-testid="workflow-log-search"
            />
          </div>

          <div
            className={styles.logList}
            ref={logListRef}
            data-testid="workflow-log-list"
          >
            {filteredLogEntries.length === 0 ? (
              <p className={styles.logEmpty}>{t('workflow.goal.logEmpty')}</p>
            ) : (
              filteredLogEntries.map((entry) => {
                const canOpenArtifact = Boolean(
                  entry.artifactId && onOpenArtifact,
                );
                const canSelectStage = Boolean(
                  entry.stageId && projection.todosById.has(entry.stageId),
                );
                const interactive = canOpenArtifact || canSelectStage;
                const body = (
                  <>
                    <div className={styles.logEntryHeader}>
                      <span
                        className={styles.logKindPill}
                        data-kind={entry.kind}
                      >
                        {entry.actor}
                      </span>
                      <span className={styles.logMetaRight}>
                        <span className={styles.logSeq}>#{entry.seq}</span>
                        {entry.timestamp !== undefined && (
                          <>
                            <span aria-hidden="true">·</span>
                            <time
                              className={styles.logTime}
                              dateTime={new Date(entry.timestamp).toISOString()}
                            >
                              {workflowClock(entry.timestamp, language)}
                            </time>
                          </>
                        )}
                      </span>
                    </div>
                    <strong className={styles.logTitle}>{entry.title}</strong>
                    {entry.detail && (
                      <p className={styles.logDetail}>{entry.detail}</p>
                    )}
                  </>
                );
                return interactive ? (
                  <button
                    key={entry.id}
                    type="button"
                    className={styles.logCard}
                    data-testid={`workflow-log-entry-${entry.seq}`}
                    onClick={() => {
                      if (canOpenArtifact && entry.artifactId) {
                        onOpenArtifact?.(entry.artifactId);
                      } else if (canSelectStage && entry.stageId) {
                        onSelectedTodoIdChange(entry.stageId);
                        setActiveTab('overview');
                      }
                    }}
                  >
                    {body}
                  </button>
                ) : (
                  <div
                    key={entry.id}
                    className={styles.logCard}
                    data-testid={`workflow-log-entry-${entry.seq}`}
                  >
                    {body}
                  </div>
                );
              })
            )}
            {filteredLogEntries.length > 0 && (
              <button
                type="button"
                className={styles.logLatestButton}
                data-testid="workflow-log-latest"
                onClick={() => {
                  const list = logListRef.current;
                  if (list) list.scrollTop = list.scrollHeight;
                }}
              >
                <ArrowDownIcon aria-hidden="true" />
                <span>{t('workflow.goal.logLatest')}</span>
              </button>
            )}
          </div>
        </div>
      )}

      {effectiveTab === 'graph' && activeGraphFrame && (
        <div
          id={`${tabIdPrefix}-panel-graph`}
          className={styles.tabPanel}
          role="tabpanel"
          aria-labelledby={`${tabIdPrefix}-tab-graph`}
          data-testid="workflow-panel-graph"
        >
          <div
            className={styles.timelineBar}
            data-testid="workflow-graph-timeline"
          >
            <div className={styles.timelineControls}>
              <div className={styles.timelineTransportGroup}>
                <button
                  type="button"
                  className={styles.timelineIconButton}
                  aria-label={t('workflow.goal.timelineFirst')}
                  title={t('workflow.goal.timelineFirst')}
                  data-testid="workflow-timeline-first"
                  disabled={activeFrameIndex === 0}
                  onClick={() => {
                    setIsPlayingTimeline(false);
                    setPinnedFrameIndex(0);
                  }}
                >
                  <SkipBackIcon aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className={styles.timelineIconButton}
                  aria-label={t('workflow.goal.timelinePrev')}
                  title={t('workflow.goal.timelinePrev')}
                  data-testid="workflow-timeline-prev"
                  disabled={activeFrameIndex === 0}
                  onClick={() => {
                    setIsPlayingTimeline(false);
                    setPinnedFrameIndex(Math.max(0, activeFrameIndex - 1));
                  }}
                >
                  <ChevronLeftIcon aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className={`${styles.timelineIconButton} ${styles.timelinePlayButton}`}
                  aria-label={
                    isPlayingTimeline
                      ? t('workflow.goal.timelinePause')
                      : t('workflow.goal.timelinePlay')
                  }
                  title={
                    isPlayingTimeline
                      ? t('workflow.goal.timelinePause')
                      : t('workflow.goal.timelinePlay')
                  }
                  data-testid="workflow-timeline-play"
                  disabled={maxFrameIndex === 0}
                  onClick={() => {
                    if (isPlayingTimeline) {
                      setIsPlayingTimeline(false);
                      return;
                    }
                    if (activeFrameIndex >= maxFrameIndex) {
                      setPinnedFrameIndex(0);
                    }
                    setIsPlayingTimeline(true);
                  }}
                >
                  {isPlayingTimeline ? (
                    <PauseIcon aria-hidden="true" />
                  ) : (
                    <PlayIcon aria-hidden="true" />
                  )}
                </button>
                <button
                  type="button"
                  className={styles.timelineIconButton}
                  aria-label={t('workflow.goal.timelineNext')}
                  title={t('workflow.goal.timelineNext')}
                  data-testid="workflow-timeline-next"
                  disabled={isLiveGraphFrame}
                  onClick={() => {
                    setIsPlayingTimeline(false);
                    const next = activeFrameIndex + 1;
                    setPinnedFrameIndex(next >= maxFrameIndex ? null : next);
                  }}
                >
                  <ChevronRightIcon aria-hidden="true" />
                </button>
              </div>
              <input
                type="range"
                className={styles.timelineSlider}
                min={0}
                max={maxFrameIndex}
                value={activeFrameIndex}
                aria-label={t('workflow.goal.tabGraph')}
                data-testid="workflow-timeline-scrubber"
                onChange={(event) => {
                  setIsPlayingTimeline(false);
                  const next = Number(event.target.value);
                  setPinnedFrameIndex(next >= maxFrameIndex ? null : next);
                }}
              />
              <button
                type="button"
                className={styles.timelineLivePill}
                data-active={isLiveGraphFrame || undefined}
                data-testid="workflow-timeline-live"
                title={t('workflow.goal.timelineJumpLive')}
                onClick={() => {
                  setIsPlayingTimeline(false);
                  setPinnedFrameIndex(null);
                }}
              >
                <span className={styles.timelineLiveDot} aria-hidden="true" />
                {t('workflow.goal.live')}
              </button>
            </div>
            <div
              className={styles.timelineReadout}
              data-testid="workflow-timeline-readout"
            >
              <span>
                {activeFrameIndex + 1} / {timelineFrames.length} ·{' '}
                {isLiveGraphFrame
                  ? t('workflow.goal.live')
                  : activeGraphFrame.label}
              </span>
            </div>
          </div>

          <GoalStageFlowGraph
            todos={activeGraphFrame.todos}
            projection={activeGraphProjection}
            stageDetails={stageDetails}
            artifacts={artifacts}
            selectedTodoId={effectiveSelectedTodoId}
            onSelectStage={(todoId) => {
              onSelectedTodoIdChange(todoId);
              setActiveTab('overview');
            }}
            variant="inspector"
          />

          <div className={styles.graphFooter}>
            <div className={styles.graphLegend}>
              <span>
                <i
                  className={styles.legendLine}
                  data-tone="done"
                  aria-hidden="true"
                />
                {t('workflow.goal.legendCompleted')}
              </span>
              <span>
                <i
                  className={styles.legendLine}
                  data-tone="running"
                  aria-hidden="true"
                />
                {t('workflow.goal.legendActive')}
              </span>
              <span>
                <i
                  className={styles.legendLine}
                  data-tone="attention"
                  aria-hidden="true"
                />
                {t('workflow.goal.legendAttention')}
              </span>
            </div>
            <button
              className={styles.graphFullscreenLink}
              data-plan-interactive
              onClick={onExpandGraph}
              type="button"
            >
              <span>{t('workflow.goal.fullscreenGraph')}</span>
              <ArrowUpRightIcon aria-hidden="true" />
            </button>
          </div>
        </div>
      )}

      {effectiveTab === 'members' && hasMembersTab && (
        <div
          id={`${tabIdPrefix}-panel-members`}
          className={styles.tabPanel}
          role="tabpanel"
          aria-labelledby={`${tabIdPrefix}-tab-members`}
          data-testid="workflow-panel-members"
        >
          {workingMembers.length > 0 && (
            <section
              className={styles.memberGroup}
              data-testid="workflow-members-working"
            >
              <div className={styles.memberGroupHeading}>
                <span>{t('workflow.goal.membersWorking')}</span>
                <small>{workingMembers.length}</small>
              </div>
              {renderMemberRows(workingMembers)}
            </section>
          )}
          {standingByMembers.length > 0 && (
            <section
              className={styles.memberGroup}
              data-testid="workflow-members-standing-by"
            >
              <div className={styles.memberGroupHeading}>
                <span>{t('workflow.goal.membersStandingBy')}</span>
                <small>{standingByMembers.length}</small>
              </div>
              {renderMemberRows(standingByMembers)}
            </section>
          )}
        </div>
      )}
    </div>
  );
}
