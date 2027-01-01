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
  ArrowUpRightIcon,
  ChevronRightIcon,
  FileTextIcon,
  Maximize2Icon,
  PauseIcon,
  PlayIcon,
} from 'lucide-react';
import type { ACPToolCall, TodoItem } from '../../adapters/types';
import { useI18n } from '../../i18n';
import { canResumeGoal } from '../../utils/goalGate';
import { focusIfFocusLost } from '../../utils/goalFocus';
import { goalStatusTone } from '../GoalStatusStrip';
import { artifactDisplayName } from '../artifacts/artifactUtils';
import { getSubagentDetailsUnavailableReason } from '../messages/toolFormatting';
import { matchStageArtifacts } from './goal-stages-adapter';
import { buildGoalStageLogEntries } from './goal-stages-timeline';
import {
  GoalWorkflowGraphTab,
  GoalWorkflowLogTab,
} from './GoalWorkflowTimelineTabs';
import type {
  SessionWorkflowAttentionEntry,
  SessionWorkflowGoalContext,
} from './SessionWorkflowInspector';
import {
  workflowInitials,
  workflowTaskStatusKey,
  type SessionWorkflowProjection,
} from './session-workflow-model';
import { useGoalResumeConfirmation } from './useGoalResumeConfirmation';
import styles from './SessionWorkflowInspector.module.css';

const OBJECTIVE_CLAMP_THRESHOLD = 90;

type GoalInspectorTab = 'overview' | 'log' | 'graph' | 'members';

export interface GoalWorkflowInspectorProps {
  todos: readonly TodoItem[];
  projection: SessionWorkflowProjection;
  artifacts: readonly DaemonSessionArtifact[];
  goalContext: SessionWorkflowGoalContext;
  attentionEntries: readonly SessionWorkflowAttentionEntry[];
  pendingActionIds: ReadonlySet<string>;
  effectiveSelectedTodoId?: string;
  onSelectedTodoIdChange: (todoId: string | undefined) => void;
  onExpandGraph: () => void;
  onOpenArtifact?: (artifactId: string) => void;
  openSubagentDetails: (tool: ACPToolCall) => void;
  renderSelectedStageDetails: () => ReactNode;
  renderDeliverables: (items: readonly DaemonSessionArtifact[]) => ReactNode;
}

export function GoalWorkflowInspector({
  todos,
  projection,
  artifacts,
  goalContext,
  attentionEntries,
  pendingActionIds,
  effectiveSelectedTodoId,
  onSelectedTodoIdChange,
  onExpandGraph,
  onOpenArtifact,
  openSubagentDetails,
  renderSelectedStageDetails,
  renderDeliverables,
}: GoalWorkflowInspectorProps) {
  const { t } = useI18n();
  const [activeTab, setActiveTab] = useState<GoalInspectorTab>('overview');
  const [objectiveExpanded, setObjectiveExpanded] = useState(false);
  // Held here rather than in the tab children so switching tabs keeps them.
  const [logQuery, setLogQuery] = useState('');
  const [pinnedFrameIndex, setPinnedFrameIndex] = useState<number | null>(null);
  const tabIdPrefix = useId();
  const tabButtonRefs = useRef<
    Partial<Record<GoalInspectorTab, HTMLButtonElement | null>>
  >({});
  const rootRef = useRef<HTMLDivElement>(null);
  const restoreFocusAfterDismissRef = useRef(false);

  const goal = goalContext.snapshot?.goal ?? null;
  const { requestResume, confirmDialog } = useGoalResumeConfirmation({
    goal,
    onResume: goalContext.onResume,
    busy: goalContext.busy,
    readOnly: goalContext.readOnly,
    focusFallback: () =>
      rootRef.current?.querySelector<HTMLElement>(
        '[data-testid="workflow-goal-pause"], [data-testid="workflow-goal-resume"], [data-testid="workflow-goal-expand"]',
      ) ?? null,
  });
  const stageDetails = goalContext.stageDetails;
  const goalComplete = goal?.status === 'complete';
  const isTurnRunning = Boolean(goalContext.isTurnRunning);
  const goalBlockedUnacknowledged = Boolean(
    goal?.status === 'blocked' &&
      !goalContext.blockedBannerAcknowledged &&
      !isTurnRunning,
  );
  const canPause = Boolean(
    !goalContext.readOnly && goal?.status === 'active' && goalContext.onPause,
  );
  const canResume = Boolean(
    !goalContext.readOnly &&
      !isTurnRunning &&
      goal &&
      canResumeGoal(goal) &&
      goalContext.onResume,
  );
  const canConfirmContinue = Boolean(
    goalContext.onConfirmContinue && !goalContext.readOnly,
  );
  const canDismissConfirmation = Boolean(goalContext.onDismissConfirmation);
  const goalBlockedWithoutStageAction = Boolean(
    goalBlockedUnacknowledged &&
      !attentionEntries.some((entry) => Boolean(entry.pendingAction)),
  );
  useEffect(() => {
    if (!restoreFocusAfterDismissRef.current) return;
    restoreFocusAfterDismissRef.current = false;
    focusIfFocusLost(() => {
      rootRef.current
        ?.querySelector<HTMLElement>(
          '[data-testid="workflow-goal-pause"], [data-testid="workflow-goal-resume"], [data-testid="workflow-goal-expand"]',
        )
        ?.focus();
    });
  }, [attentionEntries.length, goalBlockedWithoutStageAction]);
  const handleDismissConfirmation = (
    stageId: string,
    pendingAction?: string,
  ) => {
    restoreFocusAfterDismissRef.current = true;
    goalContext.onDismissConfirmation?.(stageId, pendingAction);
  };
  const goalPendingApprovalNotice = Boolean(
    goalContext.hasPendingApproval &&
      !goalBlockedWithoutStageAction &&
      attentionEntries.length === 0,
  );
  const totalAttentionCount =
    attentionEntries.length +
    (goalBlockedWithoutStageAction || goalPendingApprovalNotice ? 1 : 0);
  const hasGoalAttention = Boolean(
    totalAttentionCount > 0 ||
      (!isTurnRunning &&
        (goalBlockedUnacknowledged ||
          goal?.status === 'paused' ||
          goal?.status === 'usage_limited')) ||
      goalContext.hasPendingApproval,
  );
  const summaryStatusI18nKey = hasGoalAttention
    ? 'workflow.task.attention'
    : projection.taskStatusI18nKey;
  const summaryStatusTone = hasGoalAttention
    ? 'attention'
    : projection.taskStatusTone;

  const hasMembersTab = projection.activity.length > 0;
  const effectiveTab: GoalInspectorTab =
    activeTab === 'members' && !hasMembersTab ? 'overview' : activeTab;
  const visibleTabs: GoalInspectorTab[] = hasMembersTab
    ? ['overview', 'log', 'graph', 'members']
    : ['overview', 'log', 'graph'];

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
  }, [goalContext.stages, stageDetails, todos]);

  const logEntries = useMemo(
    () =>
      buildGoalStageLogEntries(
        goalContext.messages ?? [],
        synthesizedStages,
        artifacts,
        goalContext.snapshot,
      ),
    [artifacts, goalContext.messages, goalContext.snapshot, synthesizedStages],
  );

  const handleTabListKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const idx = visibleTabs.indexOf(effectiveTab);
    if (idx === -1) return;
    const isRtl =
      typeof document !== 'undefined' &&
      getComputedStyle(event.currentTarget).direction === 'rtl';
    const delta =
      event.key === 'ArrowRight'
        ? isRtl
          ? -1
          : 1
        : event.key === 'ArrowLeft'
          ? isRtl
            ? 1
            : -1
          : undefined;
    const nextIdx =
      delta !== undefined
        ? (idx + delta + visibleTabs.length) % visibleTabs.length
        : event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? visibleTabs.length - 1
            : undefined;
    if (nextIdx === undefined) return;
    event.preventDefault();
    const nextTab = visibleTabs[nextIdx]!;
    setActiveTab(nextTab);
    tabButtonRefs.current[nextTab]?.focus();
  };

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
  const headerStatusText = isTurnRunning
    ? t('goal.status.active')
    : goal
      ? t(`goal.status.${goal.status}`)
      : t(summaryStatusI18nKey);

  const tabMeta: Record<
    GoalInspectorTab,
    { labelKey: string; count?: number }
  > = {
    overview: { labelKey: 'workflow.goal.tabOverview' },
    log: { labelKey: 'workflow.goal.tabLog', count: logEntries.length },
    graph: { labelKey: 'workflow.goal.tabGraph' },
    members: {
      labelKey: 'workflow.goal.tabMembers',
      count: projection.activity.length,
    },
  };

  const selectStageAndShowOverview = (stageId: string) => {
    onSelectedTodoIdChange(stageId);
    setActiveTab('overview');
  };

  const memberGroups = [
    {
      testId: 'workflow-members-working',
      labelKey: 'workflow.goal.membersWorking',
      members: projection.activity.filter((task) => task.status === 'running'),
    },
    {
      testId: 'workflow-members-standing-by',
      labelKey: 'workflow.goal.membersStandingBy',
      members: projection.activity.filter((task) => task.status !== 'running'),
    },
  ].filter((group) => group.members.length > 0);

  return (
    <div
      ref={rootRef}
      className={styles.inspector}
      data-testid="workflow-inspector"
    >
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
            <span
              className={styles.inlineStatusText}
              data-status={headerTone}
              data-testid="workflow-goal-status"
            >
              {headerStatusText}
            </span>
          </div>
          <div className={styles.goalControls}>
            {canPause && (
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
            {canResume && (
              <button
                className={styles.ghostControlButton}
                data-plan-interactive
                data-testid="workflow-goal-resume"
                disabled={goalContext.busy}
                onClick={requestResume}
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
        {visibleTabs.map((tab) => {
          const { labelKey, count } = tabMeta[tab];
          const selected = effectiveTab === tab;
          return (
            <button
              key={tab}
              ref={(el) => {
                tabButtonRefs.current[tab] = el;
              }}
              id={`${tabIdPrefix}-tab-${tab}`}
              type="button"
              role="tab"
              className={styles.tabButton}
              aria-selected={selected}
              aria-controls={`${tabIdPrefix}-panel-${tab}`}
              tabIndex={selected ? 0 : -1}
              data-testid={`workflow-tab-${tab}`}
              onClick={() => setActiveTab(tab)}
            >
              {count === undefined ? (
                t(labelKey)
              ) : (
                <>
                  <span>{t(labelKey)}</span>
                  <span className={styles.tabCount}>{count}</span>
                </>
              )}
            </button>
          );
        })}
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
                  {t(
                    objectiveExpanded
                      ? 'workflow.goal.showLess'
                      : 'workflow.goal.showFull',
                  )}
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
                        canDismissConfirmation ||
                        canConfirmContinue) && (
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
                          {(canDismissConfirmation || canConfirmContinue) && (
                            <div className={styles.attentionActionGroup}>
                              {canDismissConfirmation && (
                                <button
                                  className={styles.goalControlButton}
                                  data-plan-interactive
                                  data-testid={`workflow-dismiss-confirmation-${todo.id}`}
                                  onClick={() =>
                                    handleDismissConfirmation(
                                      todo.id,
                                      pendingAction,
                                    )
                                  }
                                  type="button"
                                >
                                  {t('workflow.goal.dismissConfirmation')}
                                </button>
                              )}
                              {canConfirmContinue && (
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
                    (canDismissConfirmation || canConfirmContinue) && (
                      <div className={styles.attentionActionFooter}>
                        <div className={styles.attentionActionGroup}>
                          {canDismissConfirmation && (
                            <button
                              className={styles.goalControlButton}
                              data-plan-interactive
                              data-testid="workflow-goal-dismiss-confirmation"
                              onClick={() =>
                                handleDismissConfirmation('', undefined)
                              }
                              type="button"
                            >
                              {t('workflow.goal.dismissConfirmation')}
                            </button>
                          )}
                          {canConfirmContinue && (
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
                          )}
                        </div>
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
                const matchedArtifacts = stageDetail?.artifactIds.length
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
                          {matchedArtifacts.length > 0 && (
                            <span className={styles.stageDeliverableCount}>
                              <FileTextIcon aria-hidden="true" />
                              <span>{matchedArtifacts.length}</span>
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
                        {renderSelectedStageDetails()}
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
                {renderDeliverables(artifacts)}
              </div>
            </details>
          )}
        </div>
      )}

      {effectiveTab === 'log' && (
        <GoalWorkflowLogTab
          panelId={`${tabIdPrefix}-panel-log`}
          labelledById={`${tabIdPrefix}-tab-log`}
          logQuery={logQuery}
          setLogQuery={setLogQuery}
          logEntries={logEntries}
          projection={projection}
          onOpenArtifact={onOpenArtifact}
          onSelectStage={selectStageAndShowOverview}
        />
      )}

      {effectiveTab === 'graph' && (
        <GoalWorkflowGraphTab
          panelId={`${tabIdPrefix}-panel-graph`}
          labelledById={`${tabIdPrefix}-tab-graph`}
          pinnedFrameIndex={pinnedFrameIndex}
          setPinnedFrameIndex={setPinnedFrameIndex}
          messages={goalContext.messages ?? []}
          stages={synthesizedStages}
          todos={todos}
          pendingActionIds={pendingActionIds}
          projection={projection}
          stageDetails={stageDetails}
          artifacts={artifacts}
          selectedTodoId={effectiveSelectedTodoId}
          onSelectStage={selectStageAndShowOverview}
          onExpandGraph={onExpandGraph}
        />
      )}

      {effectiveTab === 'members' && hasMembersTab && (
        <div
          id={`${tabIdPrefix}-panel-members`}
          className={styles.tabPanel}
          role="tabpanel"
          aria-labelledby={`${tabIdPrefix}-tab-members`}
          data-testid="workflow-panel-members"
        >
          {memberGroups.map(({ testId, labelKey, members }) => (
            <section
              key={testId}
              className={styles.memberGroup}
              data-testid={testId}
            >
              <div className={styles.memberGroupHeading}>
                <span>{t(labelKey)}</span>
                <small>{members.length}</small>
              </div>
              {members.map((task) => {
                const tool = projection.toolsByTaskId.get(task.id);
                const content = (
                  <>
                    <span className={styles.memberAvatar}>
                      {workflowInitials(task.subagentType || task.label)}
                      <span
                        className={styles.memberDot}
                        data-status={task.status}
                      />
                    </span>
                    <span className={styles.itemText}>
                      <strong>{task.label}</strong>
                      <small>
                        {task.recentActivities?.at(-1)?.description ||
                          task.description}
                      </small>
                    </span>
                    <span
                      className={styles.stateLabel}
                      data-status={task.status}
                    >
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
              })}
            </section>
          ))}
        </div>
      )}
      {confirmDialog}
    </div>
  );
}
