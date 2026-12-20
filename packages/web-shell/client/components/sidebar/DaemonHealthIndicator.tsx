/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ActivityIcon } from 'lucide-react';
import type { DaemonStatusReportLevel } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import styles from './DaemonHealthIndicator.module.css';

export interface DaemonStatusFooterButtonProps {
  buttonClassName: string;
  railLayout: boolean;
  active: boolean;
  healthStatus?: DaemonStatusReportLevel;
  issueCount?: number;
  /** Optional compact live resource readout appended to the hover tooltip. */
  resourceSummaryText?: string;
  onClick: () => void;
}

function formatCompactCount(count: number): string {
  return count > 9 ? '9+' : String(count);
}

/**
 * Footer / rail-menu trigger for the Daemon Status page with a subtle health
 * indicator driven by the shared lightweight health poll. Renders cleanly with
 * no extra visual chrome when `healthStatus` is `'ok'` or not yet loaded.
 */
export function DaemonStatusFooterButton({
  buttonClassName,
  railLayout,
  active,
  healthStatus,
  issueCount = 0,
  resourceSummaryText,
  onClick,
}: DaemonStatusFooterButtonProps) {
  const { t } = useI18n();
  const baseLabel = t('sidebar.daemonStatus');
  const hasAlert = healthStatus === 'warning' || healthStatus === 'error';
  const normalizedCount =
    Number.isFinite(issueCount) && issueCount > 0 ? Math.floor(issueCount) : 0;

  const accessibleLabel = !hasAlert
    ? baseLabel
    : normalizedCount > 0
      ? t('sidebar.daemonStatusSummary', {
          status: t(`daemon.level.${healthStatus}`),
          count: normalizedCount,
        })
      : t('sidebar.daemonStatusLevelOnly', {
          status: t(`daemon.level.${healthStatus}`),
        });
  const titleText = resourceSummaryText
    ? `${accessibleLabel}\n${resourceSummaryText}`
    : accessibleLabel;

  const toneClass =
    healthStatus === 'error' ? styles.toneError : styles.toneWarning;
  const dotToneClass =
    healthStatus === 'error' ? styles.dotError : styles.dotWarning;

  return (
    <button
      className={`${buttonClassName} ${styles.button}`}
      type="button"
      title={titleText}
      aria-label={accessibleLabel}
      aria-current={railLayout && active ? 'page' : undefined}
      data-daemon-health={hasAlert ? healthStatus : undefined}
      onClick={onClick}
    >
      <ActivityIcon size={16} strokeWidth={1.2} />
      {railLayout && <span>{baseLabel}</span>}
      {hasAlert &&
        // Use `<small>` rather than a direct child `<span>` so `.moreMenu
        // .collapseButton > span` (which stretches menu labels to flex: 1)
        // never distorts the badge inside the rail overflow popover.
        (railLayout ? (
          normalizedCount > 0 ? (
            <small
              aria-hidden="true"
              data-daemon-health-badge={healthStatus}
              className={`${styles.inlineBadge} ${toneClass}`}
            >
              {formatCompactCount(normalizedCount)}
            </small>
          ) : (
            <small
              aria-hidden="true"
              data-daemon-health-badge={healthStatus}
              className={`${styles.inlineDot} ${dotToneClass}`}
            />
          )
        ) : normalizedCount > 0 ? (
          <small
            aria-hidden="true"
            data-daemon-health-badge={healthStatus}
            className={`${styles.cornerCount} ${toneClass}`}
          >
            {formatCompactCount(normalizedCount)}
          </small>
        ) : (
          <small
            aria-hidden="true"
            data-daemon-health-badge={healthStatus}
            className={`${styles.dot} ${dotToneClass}`}
          />
        ))}
    </button>
  );
}
