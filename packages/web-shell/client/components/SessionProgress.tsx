import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { useI18n } from '../i18n';
import { formatDateTime } from '../utils/formatDateTime';
import { hasVisibleGoal } from './GoalStatusStrip';

export function SessionProgress({
  session,
}: {
  session: DaemonSessionSummary;
}) {
  const { t } = useI18n();
  const { goal, recencyAt, pendingPromptCount } = session;
  const turn =
    recencyAt && Number.isFinite(Date.parse(recencyAt)) ? recencyAt : undefined;
  const transition =
    hasVisibleGoal(goal) && Number.isFinite(Date.parse(goal.updatedAt))
      ? goal
      : undefined;
  if (!turn && !transition) return null;
  return (
    <div
      data-web-shell-session-progress
      className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]"
    >
      {turn && (
        <div>
          {t('recap.lastTurn')}:{' '}
          <time dateTime={turn}>{formatDateTime(turn)}</time>
          {pendingPromptCount != null && pendingPromptCount > 0 && (
            <>
              {' '}
              ·{' '}
              {t('daemon.full.session.pendingPrompts', {
                count: pendingPromptCount,
              })}
            </>
          )}
        </div>
      )}
      {transition && (
        <div>
          <time dateTime={transition.updatedAt}>
            {formatDateTime(transition.updatedAt)}
          </time>{' '}
          ·{' '}
          {t('sidebar.sessionGoal', {
            status: t(`goal.status.${transition.status}`),
            objective:
              transition.objective.length > 160
                ? `${transition.objective.slice(0, 159)}…`
                : transition.objective,
          })}
        </div>
      )}
    </div>
  );
}
