import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  DaemonSessionArtifact,
  DaemonSessionTaskStatus,
} from '@qwen-code/sdk/daemon';
import {
  AlertCircleIcon,
  ArrowUpRightIcon,
  ChevronDownIcon,
  ChevronRightIcon,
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
import { GoalStageFlowGraph } from './GoalStageFlowGraph';
import { matchStageArtifacts } from './goal-stages-adapter';
import type { SessionWorkflowGoalContext } from './SessionWorkflowInspector';
import type { SessionWorkflowProjection } from './session-workflow-model';
import { useGoalResumeConfirmation } from './useGoalResumeConfirmation';
import styles from './GoalStagesInlineCard.module.css';

export interface GoalStagesInlineCardProps {
  todos: readonly TodoItem[];
  tools: readonly ACPToolCall[];
  tasks: readonly DaemonSessionTaskStatus[];
  projection: SessionWorkflowProjection;
  artifacts: readonly DaemonSessionArtifact[];
  selectedTodoId?: string;
  onSelectStage: (todoId: string | undefined) => void;
  onExpandGraph: () => void;
  onOpenSubagent: (tool: ACPToolCall) => void;
  onOpenArtifact?: (artifactId: string) => void;
  goalContext: SessionWorkflowGoalContext;
}

export function GoalWorkflowButtonLabel({
  label,
  showAttentionDot,
}: {
  label: string;
  showAttentionDot: boolean;
}) {
  return (
    <>
      {label}
      {showAttentionDot && (
        <span
          className="ms-1.5 inline-block h-2 w-2 rounded-full bg-[var(--status-attention-fg)]"
          aria-hidden="true"
          data-testid="open-workflow-attention-dot"
        />
      )}
    </>
  );
}

export function GoalStagesInlineCard({
  todos,
  projection,
  artifacts,
  selectedTodoId,
  onSelectStage,
  onExpandGraph,
  onOpenArtifact,
  goalContext,
}: GoalStagesInlineCardProps) {
  const { t } = useI18n();
  const cardRef = useRef<HTMLElement>(null);
  const restoreFocusAfterDismissRef = useRef(false);
  const [collapsed, setCollapsed] = useState(false);

  const goal = goalContext.snapshot?.goal ?? null;
  const goalComplete = goal?.status === 'complete';
  const isTurnRunning = Boolean(goalContext.isTurnRunning);
  const goalBlockedUnacknowledged = Boolean(
    goal?.status === 'blocked' &&
      !goalContext.blockedBannerAcknowledged &&
      !isTurnRunning,
  );
  const stageDetails = goalContext.stageDetails;

  const primaryPendingStage = useMemo(() => {
    if (goalComplete || !stageDetails) return undefined;
    for (const todo of todos) {
      const detail = stageDetails.get(todo.id);
      if (detail?.pendingAction) {
        return {
          todo,
          pendingAction: detail.pendingAction,
          artifacts: matchStageArtifacts(detail.artifactIds, artifacts),
        };
      }
    }
    return undefined;
  }, [artifacts, goalComplete, stageDetails, todos]);

  const showConfirmationBanner = Boolean(
    primaryPendingStage || goalBlockedUnacknowledged,
  );
  useEffect(() => {
    if (!restoreFocusAfterDismissRef.current || showConfirmationBanner) return;
    restoreFocusAfterDismissRef.current = false;
    focusIfFocusLost(() => {
      cardRef.current
        ?.querySelector<HTMLElement>(
          '[data-testid="goal-stages-inline-toggle"]',
        )
        ?.focus();
    });
  }, [showConfirmationBanner]);
  const hasAttention = Boolean(
    showConfirmationBanner ||
      projection.attentionTodos.length > 0 ||
      (!isTurnRunning &&
        (goal?.status === 'paused' || goal?.status === 'usage_limited')) ||
      goalContext.hasPendingApproval,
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
  const { requestResume, confirmDialog } = useGoalResumeConfirmation({
    goal,
    onResume: goalContext.onResume,
    busy: goalContext.busy,
    readOnly: goalContext.readOnly,
    focusFallback: () =>
      cardRef.current?.querySelector<HTMLElement>(
        '[data-testid="goal-stages-inline-toggle"]',
      ) ?? null,
  });

  if (todos.length === 0) return null;

  const confirmStageId = primaryPendingStage?.todo.id ?? selectedTodoId ?? '';
  const confirmPendingAction =
    primaryPendingStage?.pendingAction ?? goal?.lastReason;
  const dismissStageId = primaryPendingStage?.todo.id ?? '';
  const dismissPendingAction = primaryPendingStage?.pendingAction;
  const canConfirmContinue = Boolean(
    goalContext.onConfirmContinue && !goalContext.readOnly,
  );
  const canDismissConfirmation = Boolean(goalContext.onDismissConfirmation);
  const bannerMessage =
    primaryPendingStage?.pendingAction ?? goal?.lastReason ?? t('goal.blocked');
  const bannerDeliverables = primaryPendingStage?.artifacts ?? [];
  const inlineStatusTone = isTurnRunning
    ? 'running'
    : goal
      ? goalStatusTone(goal.status)
      : 'idle';
  const handleDismissConfirmation = () => {
    restoreFocusAfterDismissRef.current = true;
    goalContext.onDismissConfirmation?.(dismissStageId, dismissPendingAction);
  };

  return (
    <section
      ref={cardRef}
      className={styles.card}
      data-testid="goal-stages-inline-card"
      aria-label={t('workflow.goal.inlineTitle')}
    >
      <header className={styles.header}>
        <div className={styles.identity}>
          <button
            type="button"
            className={styles.toggleButton}
            aria-expanded={!collapsed}
            aria-label={
              collapsed
                ? t('workflow.goal.expand')
                : t('workflow.goal.collapse')
            }
            title={
              collapsed
                ? t('workflow.goal.expand')
                : t('workflow.goal.collapse')
            }
            data-testid="goal-stages-inline-toggle"
            onClick={() => setCollapsed((prev) => !prev)}
          >
            {collapsed ? (
              <ChevronRightIcon
                className="rtl:-scale-x-100"
                aria-hidden="true"
              />
            ) : (
              <ChevronDownIcon aria-hidden="true" />
            )}
            <span className={styles.title}>
              {t('workflow.goal.inlineTitle')}
            </span>
          </button>
          <span
            className={styles.progressCount}
            data-status={hasAttention ? 'attention' : projection.taskStatusTone}
            data-testid="goal-stages-inline-progress"
          >
            {projection.completedCount}/{todos.length}
          </span>
          {(isTurnRunning || goal) && (
            <span className={styles.statusGroup}>
              <span
                className={styles.statusDot}
                data-status={inlineStatusTone}
                aria-hidden="true"
              />
              <span
                className={styles.goalStatusText}
                data-status={inlineStatusTone}
                data-testid="goal-stages-inline-status"
              >
                {isTurnRunning
                  ? t('goal.status.active')
                  : t(`goal.status.${goal!.status}`)}
              </span>
            </span>
          )}
        </div>
        <div className={styles.actions}>
          {canPause && (
            <button
              type="button"
              className={styles.controlButton}
              data-plan-interactive
              data-testid="goal-stages-inline-pause"
              disabled={goalContext.busy}
              onClick={goalContext.onPause}
            >
              <PauseIcon aria-hidden="true" />
              <span>{t('workflow.goal.pause')}</span>
            </button>
          )}
          {canResume && (
            <button
              type="button"
              className={styles.controlButton}
              data-plan-interactive
              data-testid="goal-stages-inline-resume"
              disabled={goalContext.busy}
              onClick={requestResume}
            >
              <PlayIcon aria-hidden="true" />
              <span>{t('workflow.goal.resume')}</span>
            </button>
          )}
          <button
            type="button"
            className={styles.controlButton}
            data-plan-interactive
            data-testid="goal-stages-inline-expand-graph"
            title={t('workflow.goal.fullscreenGraph')}
            onClick={onExpandGraph}
          >
            <Maximize2Icon aria-hidden="true" />
            <span>{t('workflow.goal.fullscreenGraph')}</span>
          </button>
        </div>
      </header>

      {!collapsed && showConfirmationBanner && (
        <div
          className={styles.confirmationBanner}
          role="status"
          data-testid="goal-stages-inline-confirmation"
        >
          <div className={styles.confirmationBody}>
            <div className={styles.confirmationHeadline}>
              <AlertCircleIcon
                className={styles.attentionIcon}
                aria-hidden="true"
              />
              <strong>
                {primaryPendingStage
                  ? primaryPendingStage.todo.content
                  : t('workflow.goal.approvalBannerTitle')}
              </strong>
            </div>
            <p className={styles.confirmationText}>{bannerMessage}</p>
            {bannerDeliverables.length > 0 && (
              <div
                className={styles.deliverableRow}
                data-testid="goal-stages-inline-deliverables"
              >
                {bannerDeliverables.map((artifact) => (
                  <button
                    type="button"
                    key={artifact.id}
                    className={styles.deliverableChip}
                    data-plan-interactive
                    disabled={!onOpenArtifact}
                    onClick={() => onOpenArtifact?.(artifact.id)}
                  >
                    <span>{artifactDisplayName(artifact)}</span>
                    <ArrowUpRightIcon aria-hidden="true" />
                  </button>
                ))}
              </div>
            )}
          </div>
          {(canDismissConfirmation || canConfirmContinue) && (
            <div className={styles.confirmationActions}>
              {canDismissConfirmation && (
                <button
                  type="button"
                  className={styles.dismissButton}
                  data-plan-interactive
                  data-testid="goal-stages-inline-dismiss"
                  onClick={handleDismissConfirmation}
                >
                  {t('workflow.goal.dismissConfirmation')}
                </button>
              )}
              {canConfirmContinue && (
                <button
                  type="button"
                  className={styles.confirmButton}
                  data-plan-interactive
                  data-testid="goal-stages-inline-confirm"
                  disabled={goalContext.busy}
                  onClick={() =>
                    goalContext.onConfirmContinue?.(
                      confirmStageId,
                      confirmPendingAction,
                    )
                  }
                >
                  {t('workflow.goal.confirmContinue')}
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {!collapsed && (
        <div
          className={styles.flowchartBody}
          data-testid="goal-stages-inline-flowchart"
        >
          <GoalStageFlowGraph
            todos={todos}
            projection={projection}
            stageDetails={stageDetails}
            artifacts={artifacts}
            selectedTodoId={selectedTodoId}
            onSelectStage={(todoId) => onSelectStage(todoId)}
            variant="compact"
            flush
          />
        </div>
      )}
      {confirmDialog}
    </section>
  );
}
