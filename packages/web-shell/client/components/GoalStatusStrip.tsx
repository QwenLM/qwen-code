import { useEffect, useId, useRef, useState } from 'react';
import type { GoalSnapshotV2, GoalStatus } from '@qwen-code/sdk/daemon';
import {
  ChevronDown,
  GitBranch,
  Pause,
  Pencil,
  Play,
  Target,
  Trash2,
} from 'lucide-react';
import { GoalActionConfirm, needsGoalAuthorization } from './GoalActionConfirm';
import { useI18n } from '../i18n';
import { formatRuntime } from '../utils/formatRuntime';
import { formatContextTokens } from '../utils/formatTokenCount';
import { canResumeGoal } from '../utils/goalGate';
import type { GoalControlExpectation } from '../utils/goalControlRequest';
import { focusIfFocusLost } from '../utils/goalFocus';
import styles from './GoalStatusStrip.module.css';

const TICK_INTERVAL_MS = 1000;

/**
 * Lifecycle tone shared by the strip's status text and the Goals page's
 * status pill / budget fills. Maps onto the shared execution-status palette
 * (App.module.css) the cockpit and workflow inspector already use, so a
 * goal's state reads the same colour everywhere: active = in flight,
 * paused/blocked/usage_limited = needs attention, complete = done. Matches
 * GoalStatusMessage's warning/success language.
 */
export function goalStatusTone(
  status: GoalStatus,
): 'running' | 'attention' | 'done' {
  if (status === 'active') return 'running';
  if (status === 'complete') return 'done';
  return 'attention';
}

/**
 * Whether a Goal is still a navigation aid: an absent or completed goal is
 * hidden, matching the Goals listings' `complete` filter. The strip, the
 * sidebar's reservation/marker decision and the marker's own guard all read
 * this one predicate so the three surfaces cannot drift apart.
 */
export function hasVisibleGoal<T extends { status: GoalStatus }>(
  goal: T | null | undefined,
): goal is T {
  return goal != null && goal.status !== 'complete';
}

export interface GoalStatusStripProps {
  snapshot: GoalSnapshotV2;
  busy?: boolean;
  onEdit: () => void;
  onPause: () => void;
  onResume: (expected?: GoalControlExpectation) => void;
  onClear: (
    expected?: GoalControlExpectation,
    source?: HTMLElement | null,
  ) => void;
  /** Focus fallback when a visible goal disappears and focus fell to body. */
  onFocusFallback?: () => void;
  /** Open the Goals page listing every goal. Absent on surfaces where that
   * page is unavailable — the affordance then does not render. */
  onOpenGoals?: () => void;
  /** Open the right-hand Stage Progress panel when experimental.goalStages is enabled. */
  onOpenStages?: () => void;
}

export function getGoalActiveTimeMs(
  snapshot: GoalSnapshotV2,
  now: number,
): number {
  const goal = snapshot.goal;
  if (!goal) return 0;
  return (
    goal.activeTimeMs +
    (goal.status === 'active' ? Math.max(0, now - goal.updatedAt) : 0)
  );
}

export function getGoalTokenLabel(
  goal: NonNullable<GoalSnapshotV2['goal']>,
  t: ReturnType<typeof useI18n>['t'],
): string | undefined {
  if (goal.tokensUsed === undefined || goal.tokensUsed <= 0) return undefined;
  const used = formatContextTokens(goal.tokensUsed);
  return goal.tokenBudget === undefined
    ? t('goal.tokens', { used })
    : t('goal.tokensOfBudget', {
        used,
        budget: formatContextTokens(goal.tokenBudget),
      });
}

/**
 * Active time, against its ceiling when `model.goalMaxActiveMinutes` armed
 * one for this Goal.
 */
export function getGoalActiveTimeLabel(
  goal: NonNullable<GoalSnapshotV2['goal']>,
  activeTimeMs: number,
  t: ReturnType<typeof useI18n>['t'],
): string {
  return goal.activeTimeBudgetMs === undefined
    ? formatRuntime(activeTimeMs)
    : t('goal.activeOfBudget', {
        used: formatRuntime(activeTimeMs),
        budget: formatRuntime(goal.activeTimeBudgetMs),
      });
}

/**
 * Finished turns against the ceiling `model.goalMaxTurns` armed. A Goal with
 * no turn ceiling shows no turn figure here: the strip is one line, and the
 * count alone says nothing about how much room is left. Zero stays hidden,
 * as it does for tokens.
 */
export function getGoalTurnBudgetLabel(
  goal: NonNullable<GoalSnapshotV2['goal']>,
  t: ReturnType<typeof useI18n>['t'],
): string | undefined {
  if (goal.turnBudget === undefined || goal.turnCount <= 0) return undefined;
  return t('goal.turnsOfBudget', {
    count: goal.turnCount,
    budget: goal.turnBudget,
  });
}

export function GoalStatusStrip(props: GoalStatusStripProps) {
  const { snapshot, onFocusFallback } = props;
  const visibleGoal = hasVisibleGoal(snapshot.goal) ? snapshot.goal : null;
  const visible = visibleGoal !== null;
  const wasVisibleRef = useRef(false);
  useEffect(() => {
    if (wasVisibleRef.current && !visible) {
      focusIfFocusLost(() => onFocusFallback?.());
    }
    wasVisibleRef.current = visible;
  }, [visible, onFocusFallback]);
  return visibleGoal ? (
    <VisibleGoalStrip {...props} goal={visibleGoal} />
  ) : null;
}

function VisibleGoalStrip({
  goal,
  snapshot,
  busy = false,
  onEdit,
  onPause,
  onResume,
  onClear,
  onOpenGoals,
  onOpenStages,
}: GoalStatusStripProps & { goal: NonNullable<GoalSnapshotV2['goal']> }) {
  const { t } = useI18n();
  const detailsId = useId();
  const summaryRef = useRef<HTMLButtonElement>(null);
  const restoreFocusRef = useRef(false);
  const previousGoalIdRef = useRef(goal.goalId);
  const [expanded, setExpanded] = useState(false);
  const [pending, setPending] = useState<{
    action: 'clear' | 'resume';
    goalId: string;
    revision: number;
    status: GoalStatus;
    limitKind: NonNullable<GoalSnapshotV2['goal']>['limitKind'];
  } | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!expanded || goal.status !== 'active') return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), TICK_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, [expanded, goal.status]);

  const pendingStale =
    pending &&
    (pending.goalId !== goal.goalId ||
      pending.revision !== goal.revision ||
      pending.status !== goal.status ||
      pending.limitKind !== goal.limitKind);
  useEffect(() => {
    if (!pendingStale) return;
    setPending(null);
    focusIfFocusLost(() => summaryRef.current?.focus());
  }, [pendingStale]);
  useEffect(() => {
    if (!restoreFocusRef.current || busy) return;
    restoreFocusRef.current = false;
    focusIfFocusLost(() => summaryRef.current?.focus());
  }, [busy, goal.status, goal.revision]);
  useEffect(() => {
    if (previousGoalIdRef.current === goal.goalId) return;
    previousGoalIdRef.current = goal.goalId;
    setExpanded(false);
    setPending(null);
    setNow(Date.now());
    restoreFocusRef.current = false;
    focusIfFocusLost(() => summaryRef.current?.focus());
  }, [goal.goalId]);

  const renew = needsGoalAuthorization(goal);
  const resumeLabel = t(renew ? 'goals.renew' : 'goal.resume');
  const runWithFocusFallback = (run: () => void) => {
    restoreFocusRef.current = true;
    run();
  };
  const requestConfirmation = (action: 'clear' | 'resume') => {
    setPending({
      action,
      goalId: goal.goalId,
      revision: goal.revision,
      status: goal.status,
      limitKind: goal.limitKind,
    });
  };

  const canPause = goal.status === 'active';
  const canResume = canResumeGoal(goal);
  const tokenLabel = getGoalTokenLabel(goal, t);
  const turnLabel = getGoalTurnBudgetLabel(goal, t);

  return (
    <div
      className={styles.root}
      data-testid="goal-status-strip"
      data-web-shell-goal-status=""
    >
      <button
        ref={summaryRef}
        type="button"
        className={styles.summary}
        aria-expanded={expanded}
        aria-controls={detailsId}
        title={t('goals.details')}
        onClick={() => setExpanded(!expanded)}
      >
        <ChevronDown className={styles.target} size={17} aria-hidden="true" />
        <span
          className={styles.status}
          data-status={goalStatusTone(goal.status)}
        >
          {t(`goal.status.${goal.status}`)}
        </span>
        <span className={styles.objective} title={goal.objective}>
          {goal.objective}
        </span>
      </button>
      <div className={styles.actions}>
        {onOpenStages && (
          <button
            type="button"
            className={`${styles.action} ${styles.goalsAction}`}
            onClick={onOpenStages}
            title={t('workflow.goal.openStages')}
            aria-label={t('workflow.goal.openStages')}
            data-testid="goal-open-stages"
          >
            <GitBranch size={16} aria-hidden="true" />
          </button>
        )}
        {onOpenGoals && (
          <button
            type="button"
            className={`${styles.action} ${styles.goalsAction}`}
            onClick={onOpenGoals}
            title={t('goals.viewAll')}
            aria-label={t('goals.viewAll')}
            data-testid="goal-open-goals"
          >
            <Target size={16} aria-hidden="true" />
          </button>
        )}
        {canPause && (
          <button
            type="button"
            className={styles.action}
            onClick={() => runWithFocusFallback(onPause)}
            disabled={busy}
            title={t('goal.pause')}
            aria-label={t('goal.pause')}
          >
            <Pause size={16} aria-hidden="true" />
          </button>
        )}
        {canResume && (
          <button
            type="button"
            className={styles.action}
            onClick={
              renew
                ? () => requestConfirmation('resume')
                : () => runWithFocusFallback(onResume)
            }
            disabled={busy}
            title={resumeLabel}
            aria-label={resumeLabel}
          >
            <Play size={16} aria-hidden="true" />
          </button>
        )}
      </div>
      <div id={detailsId} className={styles.details} hidden={!expanded}>
        <div className={styles.text} tabIndex={0}>
          {goal.objective}
          {!canPause && goal.lastReason && (
            <div className={styles.reason}>{goal.lastReason}</div>
          )}
        </div>
        <div className={styles.activity}>
          <span>{t(`goal.activity.${snapshot.activity}`)}</span>
          <span data-testid="goal-active-elapsed">
            {getGoalActiveTimeLabel(
              goal,
              getGoalActiveTimeMs(snapshot, now),
              t,
            )}
          </span>
          {turnLabel && (
            <span data-testid="goal-active-turns">{turnLabel}</span>
          )}
          {tokenLabel && (
            <span data-testid="goal-active-tokens">{tokenLabel}</span>
          )}
        </div>
        <button
          type="button"
          className={styles.action}
          onClick={onEdit}
          disabled={busy}
          title={t('goal.edit')}
          aria-label={t('goal.edit')}
        >
          <Pencil size={16} aria-hidden="true" />
        </button>
        <button
          type="button"
          className={styles.action}
          onClick={() => requestConfirmation('clear')}
          disabled={busy}
          title={t('goals.clear')}
          aria-label={t('goals.clear')}
        >
          <Trash2 size={16} aria-hidden="true" />
        </button>
      </div>
      {!busy &&
        pending &&
        !pendingStale &&
        (pending.action === 'clear' || renew) && (
          <GoalActionConfirm
            goal={goal}
            action={pending.action}
            onConfirm={() => {
              restoreFocusRef.current = true;
              const expected: GoalControlExpectation = {
                goalId: pending.goalId,
                revision: pending.revision,
                status: pending.status,
                limitKind: pending.limitKind,
              };
              if (pending.action === 'clear') {
                const source =
                  summaryRef.current?.closest<HTMLElement>(
                    '[data-testid="goal-status-strip"]',
                  ) ?? null;
                onClear(expected, source);
              } else {
                onResume(expected);
              }
            }}
            onClose={() => setPending(null)}
          />
        )}
    </div>
  );
}
