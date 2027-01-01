/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonInboxCaseDetail } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import {
  classifyInboxCaseOutcome,
  formatOutcomeDuration,
  type InboxCaseOutcomeSeverity,
} from './inbox-case-outcome';
import styles from './InboxCaseOutcomeCard.module.css';

export interface InboxCaseOutcomeCardProps {
  detail: DaemonInboxCaseDetail;
  busy?: boolean;
  onOpenSession?: (workspaceId: string, sessionId: string) => void;
  resolveOpenSessionCwd?: (workspaceId: string) => string | undefined;
  onRecheck?: () => void;
}

const SEVERITY_CARD_CLASS: Record<InboxCaseOutcomeSeverity, string> = {
  ok: styles.ok ?? '',
  info: styles.info ?? '',
  warning: styles.warning ?? '',
  error: styles.error ?? '',
};

const SEVERITY_BADGE_CLASS: Record<InboxCaseOutcomeSeverity, string> = {
  ok: styles.badgeOk ?? '',
  info: styles.badgeInfo ?? '',
  warning: styles.badgeWarning ?? '',
  error: styles.badgeError ?? '',
};

export function InboxCaseOutcomeCard({
  detail,
  busy = false,
  onOpenSession,
  resolveOpenSessionCwd,
  onRecheck,
}: InboxCaseOutcomeCardProps) {
  const { t } = useI18n();
  const outcome = classifyInboxCaseOutcome(detail.case, detail.history);

  if (
    outcome.kind === 'none' ||
    (outcome.kind === 'in_progress' && !outcome.isAnomaly)
  ) {
    return null;
  }

  const label = (key: string) => t(`eventInbox.outcome.${key}`);
  const durationText = formatOutcomeDuration(outcome.durationMs);
  const summaryKey =
    outcome.kind === 'delivery_uncertain' && detail.case.state === 'cancelled'
      ? 'summary.delivery_uncertain_cancelled'
      : `summary.${outcome.kind}`;
  const evidencedSessionId = outcome.evidencedSessionId;
  const openSession =
    evidencedSessionId &&
    onOpenSession &&
    (!resolveOpenSessionCwd ||
      Boolean(resolveOpenSessionCwd(detail.case.workspaceId)))
      ? () => onOpenSession(detail.case.workspaceId, evidencedSessionId)
      : undefined;
  const hasFacts = Boolean(
    evidencedSessionId || durationText !== undefined || outcome.attempts > 0,
  );
  const hasActions = Boolean(onRecheck || openSession);

  return (
    <section
      className={`${styles.card} ${SEVERITY_CARD_CLASS[outcome.severity]}`}
      aria-label={label('region')}
      aria-busy={busy || undefined}
      role={outcome.isAnomaly ? 'status' : undefined}
      data-testid="inbox-case-outcome-card"
      data-outcome-kind={outcome.kind}
      data-outcome-severity={outcome.severity}
      data-outcome-anomaly={outcome.isAnomaly ? 'true' : 'false'}
    >
      <div className={styles.header}>
        <strong className={styles.title}>
          {label(`title.${outcome.kind}`)}
        </strong>
        <span
          className={`${styles.badge} ${SEVERITY_BADGE_CLASS[outcome.severity]}`}
        >
          {label(`badge.${outcome.severity}`)}
        </span>
      </div>

      <p className={styles.summary}>{label(summaryKey)}</p>

      {hasFacts && (
        <dl className={styles.facts}>
          {evidencedSessionId && (
            <>
              <dt>{label('handler')}</dt>
              <dd>
                <bdi>{evidencedSessionId}</bdi>
              </dd>
            </>
          )}
          {durationText !== undefined && (
            <>
              <dt>{label('duration')}</dt>
              <dd>{durationText}</dd>
            </>
          )}
          {outcome.attempts > 0 && (
            <>
              <dt>{label('attempts')}</dt>
              <dd>{outcome.attempts}</dd>
            </>
          )}
        </dl>
      )}

      {hasActions && (
        <div className={styles.actions}>
          {onRecheck && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              className={styles.actionButton}
              disabled={busy}
              onClick={onRecheck}
            >
              {label('recheck')}
            </Button>
          )}
          {openSession && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              className={styles.actionButton}
              disabled={busy}
              onClick={openSession}
            >
              {label('openSession')}
            </Button>
          )}
        </div>
      )}
    </section>
  );
}
