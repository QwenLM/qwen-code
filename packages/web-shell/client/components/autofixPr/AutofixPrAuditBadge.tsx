/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { useI18n } from '../../i18n';
import {
  resolveAuditBadgeView,
  type AuditBadgeTone,
  type AuditBadgeView,
  type AutofixFleetAuditEntry,
  type AutofixFleetCollisionGroupSummary,
} from './watch-fleet-audit';
import styles from './AutofixPrAuditBadge.module.css';

export interface AutofixPrAuditBadgeProps {
  auditEntry?: AutofixFleetAuditEntry | null;
  collisionGroup?: AutofixFleetCollisionGroupSummary | null;
  currentHeadSha?: string | null;
  workspaceCwd?: string;
  canReaudit?: boolean;
  reauditing?: boolean;
  onReaudit?: () => void;
  onOpenAuditSession?: (sessionId: string, workspaceCwd?: string) => void;
  className?: string;
}

const TONE_CLASS: Record<AuditBadgeTone, string> = {
  info: styles.toneInfo,
  active: styles.toneActive,
  success: styles.toneSuccess,
  warning: styles.toneWarning,
  danger: styles.toneDanger,
};

function renderPhaseLabel(
  view: AuditBadgeView,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  switch (view.phase) {
    case 'queued':
      return t('watchFleet.audit.phase.queued');
    case 'open_ended':
      if (view.requiredCleanRounds > 0) {
        return t('watchFleet.audit.phase.openEndedProgress', {
          completed: view.openEndedCleanRounds,
          required: view.requiredCleanRounds,
        });
      }
      return t('watchFleet.audit.phase.openEnded');
    case 'adversarial':
      return t('watchFleet.audit.phase.adversarial');
    case 'clean':
      return t('watchFleet.audit.phase.clean');
    case 'findings_dispatched':
      return t('watchFleet.audit.phase.findingsDispatched');
    case 'needs_human':
      return t('watchFleet.audit.phase.needsHuman');
    case 'error':
      return t('watchFleet.audit.phase.error');
  }
}

export const AutofixPrAuditBadge = React.forwardRef<
  HTMLDivElement,
  AutofixPrAuditBadgeProps
>(function AutofixPrAuditBadge(
  {
    auditEntry,
    collisionGroup,
    currentHeadSha,
    workspaceCwd,
    canReaudit = false,
    reauditing = false,
    onReaudit,
    onOpenAuditSession,
    className,
  },
  ref,
) {
  const { t } = useI18n();
  const view = resolveAuditBadgeView(auditEntry, currentHeadSha);
  const showCollision = Boolean(
    collisionGroup && collisionGroup.prKeys.length > 1,
  );
  const showReaudit = Boolean(canReaudit && onReaudit);

  if (!view && !showCollision && !showReaudit) {
    return null;
  }

  const showFindingsSummary = Boolean(
    view?.findingsSummary &&
      (view.phase === 'findings_dispatched' || view.phase === 'needs_human'),
  );
  const auditSessionId = view?.auditSessionId;
  const auditSessionCwd = view?.workspaceCwd || workspaceCwd;

  return (
    <div
      ref={ref}
      className={className ? `${styles.root} ${className}` : styles.root}
      data-testid="autofix-pr-audit-badge"
      data-audit-phase={view?.phase ?? 'none'}
    >
      <div className={styles.row}>
        {view ? (
          <span
            className={`${styles.badge} ${TONE_CLASS[view.tone]}`}
            data-testid="autofix-audit-phase-badge"
            data-audit-tone={view.tone}
          >
            {renderPhaseLabel(view, t)}
          </span>
        ) : null}

        {view?.modelEffortLabel ? (
          <span
            className={styles.modelTag}
            data-testid="autofix-audit-model-tag"
            dir="ltr"
          >
            {view.modelEffortLabel}
          </span>
        ) : null}

        {showCollision && collisionGroup ? (
          <span
            className={styles.collisionBadge}
            data-testid="autofix-audit-collision-badge"
            title={collisionGroup.sharedFiles.join(', ') || undefined}
          >
            {t('watchFleet.audit.collisionGroup', {
              files: collisionGroup.sharedFiles.length,
              prs: collisionGroup.prKeys.length,
            })}
          </span>
        ) : null}

        {auditSessionId && onOpenAuditSession ? (
          <button
            type="button"
            className={styles.openSessionButton}
            data-testid="autofix-audit-open-session"
            onClick={() =>
              onOpenAuditSession(
                auditSessionId,
                ...(auditSessionCwd ? [auditSessionCwd] : []),
              )
            }
          >
            {t('watchFleet.audit.openSession')}
          </button>
        ) : null}

        {showReaudit && onReaudit ? (
          <button
            type="button"
            className={styles.reauditButton}
            data-testid="autofix-audit-reaudit-btn"
            disabled={reauditing}
            aria-busy={reauditing || undefined}
            onClick={onReaudit}
          >
            {reauditing
              ? t('watchFleet.audit.reauditing')
              : t('watchFleet.audit.reaudit')}
          </button>
        ) : null}
      </div>

      {showFindingsSummary && view?.findingsSummary ? (
        <p
          className={styles.findingsSummary}
          data-testid="autofix-audit-findings-summary"
        >
          {view.findingsSummary}
        </p>
      ) : null}
    </div>
  );
});
