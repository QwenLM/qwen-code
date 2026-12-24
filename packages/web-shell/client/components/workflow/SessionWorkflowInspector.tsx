import { useEffect, useMemo, useState } from 'react';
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
} from 'lucide-react';
import type { ACPToolCall, Message, TodoItem } from '../../adapters/types';
import { useI18n } from '../../i18n';
import { artifactDisplayName } from '../artifacts/artifactUtils';
import { getSubagentDetailsUnavailableReason } from '../messages/toolFormatting';
import { formatRuntime } from '../../utils/formatRuntime';
import {
  matchStageArtifacts,
  type GoalStageDetail,
} from './goal-stages-adapter';
import {
  buildSessionWorkflowProjection,
  getDefaultWorkflowTodoId,
  workflowClock,
  workflowInitials,
  workflowTaskStatusKey,
  type SessionWorkflowProjection,
} from './session-workflow-model';
import { GoalStagesInspector } from './GoalStagesInspector';
import styles from './SessionWorkflowInspector.module.css';

export interface SessionWorkflowGoalContext {
  snapshot: GoalSnapshotV2 | null;
  busy?: boolean;
  hasPendingApproval?: boolean;
  isTurnRunning?: boolean;
  blockedBannerAcknowledged?: boolean;
  onPause?: () => void;
  onResume?: () => void;
  onConfirmContinue?: (stageId: string, pendingAction?: string) => void;
  stageDetails?: ReadonlyMap<string, GoalStageDetail>;
  stages?: readonly DaemonSessionGoalStage[];
  messages?: readonly Message[];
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
  const attentionEntries = useMemo(() => {
    if (!goalContext) {
      return projection.attentionTodos.map((todo) => ({
        todo,
        pendingAction: undefined as string | undefined,
        artifacts: [] as DaemonSessionArtifact[],
      }));
    }
    const seen = new Set<string>();
    const entries: Array<{
      todo: TodoItem;
      pendingAction?: string;
      artifacts: DaemonSessionArtifact[];
    }> = [];
    for (const todo of projection.attentionTodos) {
      seen.add(todo.id);
      const detail = stageDetails?.get(todo.id);
      const pendingAction = !goalComplete ? detail?.pendingAction : undefined;
      entries.push({
        todo,
        pendingAction,
        artifacts: pendingAction
          ? matchStageArtifacts(detail?.artifactIds ?? [], artifacts)
          : [],
      });
    }
    if (stageDetails && !goalComplete) {
      for (const todo of todos) {
        if (seen.has(todo.id)) continue;
        const detail = stageDetails.get(todo.id);
        const pendingAction = detail?.pendingAction;
        if (pendingAction) {
          seen.add(todo.id);
          entries.push({
            todo,
            pendingAction,
            artifacts: matchStageArtifacts(
              detail?.artifactIds ?? [],
              artifacts,
            ),
          });
        }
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
  const firstPendingActionTodoId = useMemo(
    () => attentionEntries.find((entry) => entry.pendingAction)?.todo.id,
    [attentionEntries],
  );
  const defaultTodoId =
    projection.attentionTodos[0]?.id ??
    firstPendingActionTodoId ??
    getDefaultWorkflowTodoId(todos, projection);
  // Dependencies are stated as Todo ids, which are addresses, not labels. The
  // step number is what the list and the graph both show, so carry it into
  // every dependency reference.
  const stepNumberById = useMemo(() => {
    const numbers = new Map<string, number>();
    todos.forEach((todo, index) => numbers.set(todo.id, index + 1));
    return numbers;
  }, [todos]);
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

  if (todos.length === 0 && !(goalContext && goal)) {
    return (
      <div className={styles.empty} data-testid="workflow-inspector-empty">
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
  // blockedBy is model-authored and can repeat an id — or name the todo
  // itself. Dedup before mapping so a repeated reference cannot emit a
  // duplicate key or a second link, and drop self-references with the same
  // rule the projection's dependentsByTodo builder applies, so the
  // inspector never shows a step blocked by itself.
  const upstream = selectedTodo
    ? [...new Set(selectedTodo.blockedBy ?? [])].filter(
        (id) => id !== selectedTodo.id && projection.todosById.has(id),
      )
    : undefined;
  // The projection already derives this for the graph's edges; recomputing it
  // here rescanned every todo's `blockedBy` for the same answer. It also drops
  // a todo that lists itself in `blockedBy`, which the previous filter kept as
  // its own downstream step.
  const downstream = selectedTodo
    ? (projection.dependentsByTodo.get(selectedTodo.id) ?? [])
    : [];

  // A dependency reference selects the step it names: the list of ids was
  // read-only text, so following an edge meant finding the row by eye.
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

  const renderDependencies = () => (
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
            {selectedStageArtifacts.map((artifact) => (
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
        </div>
      )}
      {renderDependencies()}
      {renderLinkedAgents()}
    </section>
  );

  if (goalContext && (todos.length === 0 || !canvasMode)) {
    return (
      <GoalStagesInspector
        todos={todos}
        artifacts={artifacts}
        projection={projection}
        goalContext={goalContext}
        attentionEntries={attentionEntries}
        effectiveSelectedTodoId={effectiveSelectedTodoId}
        selectedStage={{
          detail: selectedStageDetail,
          narrative: selectedStageNarrative,
          artifacts: selectedStageArtifacts,
          toolCount: selectedTools.length,
        }}
        onSelectedTodoIdChange={onSelectedTodoIdChange}
        onExpandGraph={onExpandGraph}
        onOpenSubagent={onOpenSubagent}
        onOpenArtifact={onOpenArtifact}
        renderDependencies={renderDependencies}
        renderLinkedAgents={renderLinkedAgents}
      />
    );
  }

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
          {artifacts.length === 0 && <p>{t('workflow.deliverables.none')}</p>}
        </div>
      </details>
    </div>
  );
}
