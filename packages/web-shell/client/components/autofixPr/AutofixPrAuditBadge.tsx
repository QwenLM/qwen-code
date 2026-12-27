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
  strict?: boolean;
  ready?: boolean;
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

function formatAuditMetadataTitle(
  view: AuditBadgeView,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string | undefined {
  const parts: string[] = [];
  if (view.totalRounds > 0 && view.maxAuditRounds > 0) {
    parts.push(
      t('watchFleet.audit.rounds', {
        current: view.totalRounds,
        max: view.maxAuditRounds,
      }),
    );
  }
  if (view.adversarialPassed) {
    parts.push(t('watchFleet.audit.adversarialPassed'));
  }
  if (view.lastVerdict) {
    parts.push(
      t('watchFleet.audit.verdict', {
        verdict: t(`watchFleet.audit.verdict.${view.lastVerdict}`),
      }),
    );
  }
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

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
    case 'real_verification':
      return t('watchFleet.audit.phase.realVerification');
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
    strict = false,
    ready = false,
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

  const isStrict = strict || auditEntry?.strict === true;
  const realEnv = view ? auditEntry?.realEnv : undefined;
  if (!view && !showCollision && !showReaudit && !isStrict) {
    return null;
  }

  const showFindingsSummary = Boolean(
    view?.findingsSummary &&
      (view.phase === 'findings_dispatched' || view.phase === 'needs_human'),
  );
  const showRoundsTag = Boolean(
    view &&
      view.totalRounds > 0 &&
      view.maxAuditRounds > 0 &&
      view.phase !== 'clean',
  );
  const metadataTitle = view ? formatAuditMetadataTitle(view, t) : undefined;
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
        {isStrict && (
          <span className={ready ? styles.toneSuccess : styles.toneWarning}>
            {t(
              ready ? 'watchFleet.option.strict' : 'watchFleet.strict.blocked',
            )}
          </span>
        )}
        {view ? (
          <span
            className={`${styles.badge} ${TONE_CLASS[view.tone]}`}
            data-testid="autofix-audit-phase-badge"
            data-audit-tone={view.tone}
            data-audit-verdict={view.lastVerdict}
            data-audit-adversarial-passed={String(view.adversarialPassed)}
            title={metadataTitle}
          >
            {renderPhaseLabel(view, t)}
          </span>
        ) : null}

        {showRoundsTag && view ? (
          <span
            className={styles.roundsTag}
            data-testid="autofix-audit-rounds-tag"
          >
            {t('watchFleet.audit.rounds', {
              current: view.totalRounds,
              max: view.maxAuditRounds,
            })}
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

      {realEnv && (
        <p className={styles.findingsSummary} dir="auto">
          <strong>{t(`watchFleet.real.${realEnv.status}`)}</strong>{' '}
          {realEnv.evidence}
        </p>
      )}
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
