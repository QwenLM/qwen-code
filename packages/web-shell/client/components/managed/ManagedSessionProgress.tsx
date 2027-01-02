import type {
  ManagedAgentSessionEvent,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';
import { isManagedSessionRunning } from './managed-agent-provider';
import { useSharedNow } from '../../hooks/useSharedNow';
import { useI18n } from '../../i18n';
import { Spinner } from '../ui/spinner';
import styles from '../StreamingStatus.module.css';
import { useManagedSessionProgressWaitText } from './managed-session-progress-messages';

function workspaceWait(
  summary: ManagedAgentSessionSummary,
  events: readonly ManagedAgentSessionEvent[],
) {
  if (!summary.activeTurnId || summary.phase === 'cancelling') return;
  let current: ManagedAgentSessionEvent | undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    const { sessionId, turnId, type } = events[i];
    if (sessionId !== summary.sessionId || turnId !== summary.activeTurnId)
      continue;
    if (type === 'artifact_changed' || type === 'context_changed') continue;
    if (type !== 'workspace_wait') break;
    current = events[i];
  }
  return current;
}

export function ManagedSessionProgress({
  events,
  summary,
  submitting,
  loading,
}: {
  events: readonly ManagedAgentSessionEvent[];
  summary?: ManagedAgentSessionSummary;
  submitting: boolean;
  loading: boolean;
}) {
  const { t } = useI18n();
  const wait =
    summary && !submitting && !loading
      ? workspaceWait(summary, events)
      : undefined;
  const { label, waited } = useManagedSessionProgressWaitText();
  const active = summary && isManagedSessionRunning(summary.phase);
  const now = useSharedNow(Boolean(active));
  if (!submitting && !loading && !active) return null;

  return (
    <div className={styles.status} data-managed-progress>
      <Spinner className={styles.spinner} aria-hidden="true" />
      <span className={styles.label} role="status">
        {submitting
          ? t('managed.sending')
          : loading
            ? t('managed.loading')
            : wait
              ? label
              : t(`managed.phase.${summary!.phase}`)}
      </span>
      {active && !submitting && !loading && (
        <span className={styles.meta}>
          {wait &&
          !wait.assembledFromItem &&
          wait.at >= summary.admittedAt &&
          Number.isFinite(wait.at)
            ? waited(Math.max(0, Math.floor((now - wait.at) / 1000)))
            : t('managed.elapsed', {
                seconds: Math.max(
                  0,
                  Math.floor((now - summary.admittedAt) / 1000),
                ),
              })}
        </span>
      )}
      {active && !submitting && !loading && (
        <span className="sr-only">{t('managed.runningHint')}</span>
      )}
    </div>
  );
}
