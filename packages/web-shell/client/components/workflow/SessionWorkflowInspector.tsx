import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  DaemonSessionArtifact,
  DaemonSessionGoalStage,
  DaemonSessionTaskStatus,
  GoalSnapshotV2,
} from '@qwen-code/sdk/daemon';
import {
  AlertCircleIcon,
  ArrowUpRightIcon,
  ChevronRightIcon,
  GitBranchIcon,
  PauseIcon,
  PlayIcon,
} from 'lucide-react';
import type { ACPToolCall, Message, TodoItem } from '../../adapters/types';
import { useI18n } from '../../i18n';
import type { GoalControlExpectation } from '../../utils/goalControlRequest';
import { canResumeGoal } from '../../utils/goalGate';
import { focusIfFocusLost } from '../../utils/goalFocus';
import { goalStatusTone } from '../GoalStatusStrip';
import { artifactDisplayName } from '../artifacts/artifactUtils';
import { getSubagentDetailsUnavailableReason } from '../messages/toolFormatting';
import { formatRuntime } from '../../utils/formatRuntime';
import {
  matchStageArtifacts,
  type GoalStageDetail,
} from './goal-stages-adapter';
import { GoalWorkflowInspector } from './GoalWorkflowInspector';
import { useGoalResumeConfirmation } from './useGoalResumeConfirmation';
import {
  buildSessionWorkflowProjection,
  getDefaultWorkflowTodoId,
  workflowClock,
  workflowInitials,
  workflowTaskStatusKey,
  type SessionWorkflowProjection,
} from './session-workflow-model';
import styles from './SessionWorkflowInspector.module.css';

export interface SessionWorkflowGoalContext {
  snapshot: GoalSnapshotV2 | null;
  busy?: boolean;
  readOnly?: boolean;
  hasPendingApproval?: boolean;
  isTurnRunning?: boolean;
  blockedBannerAcknowledged?: boolean;
  onPause?: () => void;
  onResume?: (expected?: GoalControlExpectation) => void;
  onConfirmContinue?: (stageId: string, pendingAction?: string) => void;
  onDismissConfirmation?: (stageId: string, pendingAction?: string) => void;
  stageDetails?: ReadonlyMap<string, GoalStageDetail>;
  stages?: readonly DaemonSessionGoalStage[];
  messages?: readonly Message[];
}

export interface SessionWorkflowAttentionEntry {
  todo: TodoItem;
  pendingAction?: string;
  artifacts: DaemonSessionArtifact[];
}

/**
 * Activity rows shown before the list asks to be expanded. The summary beside
 * it reports the true total, so the remainder must stay reachable.
 */
const ACTIVITY_PREVIEW_COUNT = 6;

export interface SessionWorkflowInspectorProps {
  todos: readonly TodoItem[];
  tools: readonly ACPToolCall[];
  tasks: readonly DaemonSessionTaskStatus[];
  /**
   * The projection shared by every workflow surface for this render. The app
   * derives it once and hands the same object to the cockpit, the embedded
   * graph and this inspector; when absent it is derived from the raw props.
   */
  projection?: SessionWorkflowProjection;
  artifacts: readonly DaemonSessionArtifact[];
  selectedTodoId?: string;
  onSelectedTodoIdChange: (todoId: string | undefined) => void;
  onExpandGraph: () => void;
  onOpenSubagent: (tool: ACPToolCall) => void;
  onOpenArtifact?: (artifactId: string) => void;
  canvasMode?: boolean;
  goalContext?: SessionWorkflowGoalContext;
}

function GoalEmptyInspector({
  goalContext,
  goal,
}: {
  goalContext: SessionWorkflowGoalContext;
  goal: NonNullable<GoalSnapshotV2['goal']>;
}) {
  const { t } = useI18n();
  const rootRef = useRef<HTMLDivElement>(null);
  const restoreFocusAfterDismissRef = useRef(false);
  const { requestResume, confirmDialog } = useGoalResumeConfirmation({
    goal,
    onResume: goalContext.onResume,
    busy: goalContext.busy,
    readOnly: goalContext.readOnly,
    focusFallback: () =>
      rootRef.current?.querySelector<HTMLElement>(
        '[data-testid="workflow-goal-pause"], [data-testid="workflow-goal-resume"]',
      ) ?? rootRef.current,
  });
  const isTurnRunning = Boolean(goalContext.isTurnRunning);
  const canPause = Boolean(
    !goalContext.readOnly && goal.status === 'active' && goalContext.onPause,
  );
  const canResume = Boolean(
    !goalContext.readOnly &&
      !isTurnRunning &&
      canResumeGoal(goal) &&
      goalContext.onResume,
  );
  const goalBlockedUnacknowledged = Boolean(
    goal.status === 'blocked' &&
      !goalContext.blockedBannerAcknowledged &&
      !isTurnRunning,
  );
  const canConfirmContinue = Boolean(
    goalContext.onConfirmContinue && !goalContext.readOnly,
  );
  const canDismissConfirmation = Boolean(goalContext.onDismissConfirmation);
  useEffect(() => {
    if (!restoreFocusAfterDismissRef.current || goalBlockedUnacknowledged) {
      return;
    }
    restoreFocusAfterDismissRef.current = false;
    focusIfFocusLost(() => {
      (
        rootRef.current?.querySelector<HTMLElement>(
          '[data-testid="workflow-goal-pause"], [data-testid="workflow-goal-resume"]',
        ) ?? rootRef.current
      )?.focus();
    });
  }, [goalBlockedUnacknowledged]);
  const handleDismissConfirmation = () => {
    restoreFocusAfterDismissRef.current = true;
    goalContext.onDismissConfirmation?.('', undefined);
  };
  return (
    <div
      ref={rootRef}
      className={styles.inspector}
      data-testid="workflow-inspector-goal-empty"
      tabIndex={-1}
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
            {t(
              isTurnRunning
                ? 'goal.status.active'
                : `goal.status.${goal.status}`,
            )}
          </span>
          {(canPause || canResume) && (
            <div className={styles.goalControls}>
              {canPause && (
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
              {canResume && (
                <button
                  className={styles.goalPrimaryButton}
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
            {(canDismissConfirmation || canConfirmContinue) && (
              <div className={styles.attentionActionGroup}>
                {canDismissConfirmation && (
                  <button
                    className={styles.goalControlButton}
                    data-plan-interactive
                    data-testid="workflow-goal-dismiss-confirmation"
                    onClick={handleDismissConfirmation}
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
                      goalContext.onConfirmContinue?.('', goal.lastReason)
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
        <p className={styles.goalEmptyHint}>
          {t('workflow.goal.emptyNoStages')}
        </p>
      </section>
      {confirmDialog}
    </div>
  );
}

export function SessionWorkflowInspector({
  todos,
  tools,
  tasks,
  projection: sharedProjection,
  artifacts,
  selectedTodoId,
  onSelectedTodoIdChange,
  onExpandGraph,
  onOpenSubagent,
  onOpenArtifact,
  canvasMode = false,
  goalContext,
}: SessionWorkflowInspectorProps) {
  const { language, t } = useI18n();
  // Fallback only: with the app's shared projection this returns the
  // passed-in object without rebuilding.
  const projection = useMemo(
    () =>
      sharedProjection ?? buildSessionWorkflowProjection(todos, tools, tasks),
    [sharedProjection, tasks, todos, tools],
  );
  const goal = goalContext?.snapshot?.goal ?? null;
  const goalComplete = goal?.status === 'complete';
  const stageDetails = goalContext?.stageDetails;
  const emptyViewRef = useRef<HTMLDivElement>(null);
  const previousGoalRef = useRef(Boolean(goal));
  useEffect(() => {
    const hadGoal = previousGoalRef.current;
    previousGoalRef.current = Boolean(goal);
    if (hadGoal && !goal && todos.length === 0) {
      focusIfFocusLost(() => emptyViewRef.current?.focus());
    }
  }, [goal, todos.length]);

  const attentionEntries = useMemo<SessionWorkflowAttentionEntry[]>(() => {
    if (!goalContext) {
      return projection.attentionTodos.map((todo) => ({
        todo,
        pendingAction: undefined,
        artifacts: [],
      }));
    }
    const seen = new Set<string>();
    const entries: SessionWorkflowAttentionEntry[] = [];
    const pushEntry = (todo: TodoItem, pendingAction: string | undefined) => {
      seen.add(todo.id);
      const detail = stageDetails?.get(todo.id);
      entries.push({
        todo,
        pendingAction,
        artifacts: pendingAction
          ? matchStageArtifacts(detail?.artifactIds ?? [], artifacts)
          : [],
      });
    };
    for (const todo of projection.attentionTodos) {
      pushEntry(
        todo,
        !goalComplete ? stageDetails?.get(todo.id)?.pendingAction : undefined,
      );
    }
    if (stageDetails && !goalComplete) {
      for (const todo of todos) {
        if (seen.has(todo.id)) continue;
        const pendingAction = stageDetails.get(todo.id)?.pendingAction;
        if (pendingAction) pushEntry(todo, pendingAction);
      }
    }
    return entries;
  }, [
    artifacts,
    goalComplete,
    goalContext,
    projection.attentionTodos,
    stageDetails,
    todos,
  ]);

  const pendingActionIds = useMemo(
    () =>
      new Set(
        attentionEntries.filter((e) => e.pendingAction).map((e) => e.todo.id),
      ),
    [attentionEntries],
  );

  const defaultTodoId =
    projection.attentionTodos[0]?.id ??
    attentionEntries.find((e) => e.pendingAction)?.todo.id ??
    getDefaultWorkflowTodoId(todos, projection);

  // Dependencies are stated as Todo ids, which are addresses, not labels. The
  // step number is what the list and the graph both show, so carry it into
  // every dependency reference.
  const stepNumberById = useMemo(
    () => new Map(todos.map((todo, index) => [todo.id, index + 1])),
    [todos],
  );

  const [showAllActivity, setShowAllActivity] = useState(false);

  const effectiveSelectedTodoId = projection.todosById.has(selectedTodoId ?? '')
    ? selectedTodoId
    : defaultTodoId;
  const selectedTodo = projection.todosById.get(effectiveSelectedTodoId ?? '');

  useEffect(() => {
    if (effectiveSelectedTodoId !== selectedTodoId) {
      onSelectedTodoIdChange(effectiveSelectedTodoId);
    }
  }, [effectiveSelectedTodoId, onSelectedTodoIdChange, selectedTodoId]);

  const openSubagentDetails = (tool: ACPToolCall) => {
    if (!getSubagentDetailsUnavailableReason(tool)) onOpenSubagent(tool);
  };

  if (todos.length === 0) {
    if (goalContext && goal) {
      return <GoalEmptyInspector goalContext={goalContext} goal={goal} />;
    }
    return (
      <div
        ref={emptyViewRef}
        className={styles.empty}
        data-testid="workflow-inspector-empty"
        tabIndex={-1}
      >
        <GitBranchIcon aria-hidden="true" />
        <strong>{t('workflow.empty.title')}</strong>
        <p>{t('workflow.empty.copy')}</p>
      </div>
    );
  }

  const selectedState = selectedTodo
    ? projection.states.get(selectedTodo.id)
    : undefined;
  const selectedTools = selectedTodo
    ? (projection.agentToolsByTodo.get(selectedTodo.id) ?? [])
    : [];
  const upstream = selectedTodo
    ? [...new Set(selectedTodo.blockedBy ?? [])].filter(
        (id) => id !== selectedTodo.id && projection.todosById.has(id),
      )
    : undefined;
  const downstream = selectedTodo
    ? (projection.dependentsByTodo.get(selectedTodo.id) ?? [])
    : [];

  const dependencyLink = (todoId: string) => {
    const target = projection.todosById.get(todoId);
    const number = stepNumberById.get(todoId);
    return (
      <li key={todoId}>
        <button
          className={styles.dependencyLink}
          data-plan-interactive
          data-testid={`workflow-dependency-${todoId}`}
          onClick={() => onSelectedTodoIdChange(todoId)}
          title={target?.content}
          type="button"
        >
          {number !== undefined && (
            <span className={styles.dependencyNumber}>{number}</span>
          )}
          <span>{target?.content ?? todoId}</span>
        </button>
      </li>
    );
  };

  const selectedStageDetail = selectedTodo
    ? stageDetails?.get(selectedTodo.id)
    : undefined;
  const selectedStageNarrative =
    selectedStageDetail?.summary ||
    selectedStageDetail?.description.trim() ||
    undefined;
  const selectedStageArtifacts = selectedStageDetail?.artifactIds.length
    ? matchStageArtifacts(selectedStageDetail.artifactIds, artifacts)
    : [];

  const renderDeliverables = (items: readonly DaemonSessionArtifact[]) =>
    items.map((artifact) => (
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
    ));

  const renderLinkedAgents = () => (
    <div className={styles.linkedAgents}>
      <h3>{t('planExecution.subagents')}</h3>
      {selectedTools.length ? (
        selectedTools.map((tool) => {
          const task = projection.tasksByTool.get(tool);
          const metrics = task
            ? [
                task.startTime > 0 ? formatRuntime(task.runtimeMs) : '',
                task.stats?.toolUses === undefined
                  ? ''
                  : t('planExecution.toolCalls', {
                      count: task.stats.toolUses,
                    }),
                task.stats?.totalTokens === undefined
                  ? ''
                  : t('planExecution.tokens', {
                      count: task.stats.totalTokens.toLocaleString(),
                    }),
              ].filter(Boolean)
            : [];
          return (
            <button
              key={tool.callId}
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
              <span className={styles.itemText}>
                <strong>
                  {tool.title || String(tool.args?.description ?? 'Agent')}
                </strong>
                {task && (
                  <small>
                    {task.recentActivities?.at(-1)?.description ||
                      task.description}
                  </small>
                )}
                {metrics.length > 0 && (
                  <small className={styles.metrics}>
                    {metrics.map((metric) => (
                      <span key={metric}>{metric}</span>
                    ))}
                  </small>
                )}
              </span>
              {task && (
                <span className={styles.stateLabel} data-status={task.status}>
                  {t(workflowTaskStatusKey(task.status))}
                </span>
              )}
              <ArrowUpRightIcon aria-hidden="true" />
            </button>
          );
        })
      ) : (
        <p>{t('planExecution.noSubagents')}</p>
      )}
    </div>
  );

  const renderStageDetailBody = (showLinkedAgentsWhenEmpty: boolean) => (
    <>
      {selectedStageNarrative && (
        <div
          className={styles.stageNarrative}
          data-testid="workflow-stage-summary"
        >
          <h3>{t('workflow.goal.stageSummary')}</h3>
          <p>{selectedStageNarrative}</p>
        </div>
      )}
      {selectedStageDetail?.pendingAction && !goalComplete && (
        <div
          className={styles.stagePendingAction}
          data-testid="workflow-stage-pending-action"
        >
          <strong>{t('workflow.goal.pendingAction')}</strong>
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
            {renderDeliverables(selectedStageArtifacts)}
          </div>
        </div>
      )}
      <dl className={styles.dependencies}>
        <div>
          <dt>{t('workflow.dependencies.upstream')}</dt>
          <dd>
            {upstream?.length ? (
              <ul className={styles.dependencyList}>
                {upstream.map((id) => dependencyLink(id))}
              </ul>
            ) : (
              t('workflow.dependencies.none')
            )}
          </dd>
        </div>
        <div>
          <dt>{t('workflow.dependencies.unblocks')}</dt>
          <dd>
            {downstream.length ? (
              <ul className={styles.dependencyList}>
                {downstream.map((todo) => dependencyLink(todo.id))}
              </ul>
            ) : (
              t('workflow.dependencies.noDownstream')
            )}
          </dd>
        </div>
      </dl>
      {(showLinkedAgentsWhenEmpty || selectedTools.length > 0) &&
        renderLinkedAgents()}
    </>
  );

  const detail = selectedTodo && selectedState && (
    <section className={styles.detail} data-testid="workflow-step-detail">
      <div className={styles.sectionHeading}>
        <div>
          <span>{t('workflow.inspector.selectedStep')}</span>
          <h2>{selectedTodo.content}</h2>
        </div>
        <span className={styles.status} data-status={selectedState.status}>
          {t(`planExecution.status.${selectedState.status}`)}
        </span>
      </div>
      <code className={styles.stepId}>{selectedTodo.id}</code>
      {renderStageDetailBody(true)}
    </section>
  );

  if (canvasMode) {
    return (
      <div className={styles.inspector} data-testid="workflow-canvas-detail">
        <div className={styles.canvasHint}>
          <GitBranchIcon aria-hidden="true" />
          <span>{t('workflow.inspector.canvasHint')}</span>
        </div>
        {detail}
      </div>
    );
  }

  if (goalContext) {
    return (
      <GoalWorkflowInspector
        todos={todos}
        projection={projection}
        artifacts={artifacts}
        goalContext={goalContext}
        attentionEntries={attentionEntries}
        pendingActionIds={pendingActionIds}
        effectiveSelectedTodoId={effectiveSelectedTodoId}
        onSelectedTodoIdChange={onSelectedTodoIdChange}
        onExpandGraph={onExpandGraph}
        onOpenArtifact={onOpenArtifact}
        openSubagentDetails={openSubagentDetails}
        renderSelectedStageDetails={() => renderStageDetailBody(false)}
        renderDeliverables={renderDeliverables}
      />
    );
  }

  return (
    <div className={styles.inspector} data-testid="workflow-inspector">
      <section className={styles.summary}>
        <div className={styles.summaryHeading}>
          <div>
            <span>{t('workflow.inspector.summary')}</span>
            <strong>{t(projection.taskStatusI18nKey)}</strong>
          </div>
          <span
            className={styles.summaryCount}
            data-status={projection.taskStatusTone}
          >
            {projection.completedCount}/{todos.length}
          </span>
        </div>
        <div
          className={styles.progress}
          role="progressbar"
          aria-label={t('planExecution.overallProgress')}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={projection.progressPercent}
        >
          <span style={{ width: `${projection.progressPercent}%` }} />
        </div>
        <div className={styles.summaryMeta}>
          <span>
            {t('workflow.inspector.activeAgents', {
              count: projection.activeAgents.length,
            })}
          </span>
          <span>
            {t('workflow.inspector.attentionCount', {
              count: projection.attentionTodos.length,
            })}
          </span>
        </div>
        <button
          className={styles.expandButton}
          onClick={onExpandGraph}
          type="button"
        >
          <GitBranchIcon aria-hidden="true" />
          {t('workflow.inspector.expandGraph')}
          <ChevronRightIcon className="rtl:-scale-x-100" aria-hidden="true" />
        </button>
      </section>

      {projection.attentionTodos.length > 0 && (
        <section className={styles.attention}>
          <div className={styles.compactHeading}>
            <h2>{t('workflow.tabs.attention')}</h2>
            <span>{projection.attentionTodos.length}</span>
          </div>
          {projection.attentionTodos.map((todo) => (
            <button
              aria-pressed={effectiveSelectedTodoId === todo.id}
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
          ))}
        </section>
      )}

      <section className={styles.steps} data-testid="workflow-step-list">
        <div className={styles.compactHeading}>
          <h2>{t('workflow.inspector.allSteps')}</h2>
          <span>{todos.length}</span>
        </div>
        <div className={styles.stepList}>
          {todos.map((todo, index) => {
            const state = projection.states.get(todo.id);
            return (
              <button
                aria-pressed={effectiveSelectedTodoId === todo.id}
                key={todo.id}
                onClick={() => onSelectedTodoIdChange(todo.id)}
                type="button"
              >
                <span className={styles.stepIndex} data-status={state?.status}>
                  {index + 1}
                </span>
                <span className={styles.itemText}>
                  <strong>{todo.content}</strong>
                  <small>{todo.id}</small>
                </span>
                {state && (
                  <span
                    className={styles.stateLabel}
                    data-status={state.status}
                  >
                    {t(`planExecution.status.${state.status}`)}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </section>

      {detail}

      <details className={styles.collapsible} open>
        <summary>
          <span>{t('workflow.inspector.recentActivity')}</span>
          <small>{projection.activity.length}</small>
        </summary>
        <div className={styles.activityList}>
          {(showAllActivity
            ? projection.activity
            : projection.activity.slice(0, ACTIVITY_PREVIEW_COUNT)
          ).map((task) => {
            const tool = projection.toolsByTaskId.get(task.id);
            const at = task.endTime ?? task.startTime;
            const content = (
              <>
                <time dateTime={at ? new Date(at).toISOString() : undefined}>
                  {workflowClock(at, language)}
                </time>
                <span className={styles.activityAvatar}>
                  {workflowInitials(task.subagentType || task.label)}
                </span>
                <span className={styles.itemText}>
                  <strong>{task.label}</strong>
                  <small>
                    {task.recentActivities?.at(-1)?.description ||
                      task.description}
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
              <div key={task.id}>{content}</div>
            );
          })}
          {projection.activity.length === 0 && (
            <p>{t('workflow.activity.empty')}</p>
          )}
          {!showAllActivity &&
            projection.activity.length > ACTIVITY_PREVIEW_COUNT && (
              <button
                className={styles.showAllActivity}
                data-plan-interactive
                data-testid="workflow-activity-show-all"
                onClick={() => setShowAllActivity(true)}
                type="button"
              >
                {t('workflow.activity.showAll', {
                  count: projection.activity.length,
                })}
              </button>
            )}
        </div>
      </details>

      <details className={styles.collapsible} open={artifacts.length > 0}>
        <summary>
          <span>{t('workflow.deliverables.title')}</span>
          <small>{artifacts.length}</small>
        </summary>
        <div className={styles.deliverables}>
          {renderDeliverables(artifacts)}
          {artifacts.length === 0 && <p>{t('workflow.deliverables.none')}</p>}
        </div>
      </details>
    </div>
  );
}
