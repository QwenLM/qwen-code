/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Fragment, memo } from 'react';
import { useI18n } from '../i18n';
import { formatDuration } from './messages/StatsMessage';
import { getWatchFixRoundMessages } from './watch-fix-round-messages';
import type {
  WatchFixRoundChip,
  WatchFixRoundSummary,
  WatchFixStageStatus,
} from './watch-fix-round-progress';
import styles from './WatchFixRoundCard.module.css';

export interface WatchFixRoundCardProps {
  summary: WatchFixRoundSummary;
  onToggle: (turnId: string, nextExpanded: boolean) => void;
}

function stageClassName(status: WatchFixStageStatus): string {
  switch (status) {
    case 'completed':
      return `${styles.stage} ${styles.stageCompleted}`;
    case 'active':
      return `${styles.stage} ${styles.stageActive}`;
    case 'error':
      return `${styles.stage} ${styles.stageError}`;
    case 'skipped':
      return `${styles.stage} ${styles.stageSkipped}`;
    case 'pending':
      return `${styles.stage} ${styles.stagePending}`;
  }
}

function chipClassName(chip: WatchFixRoundChip): string {
  switch (chip.kind) {
    case 'pushed':
      return `${styles.chip} ${styles.chipMono} ${styles.chipSuccess}`;
    case 'threads_resolved':
    case 'replied':
    case 'watching':
      return `${styles.chip} ${styles.chipSuccess}`;
    case 'needs_human':
    case 'blocked':
      return `${styles.chip} ${styles.chipWarn}`;
    case 'error':
      return `${styles.chip} ${styles.chipError}`;
    default:
      return styles.chip;
  }
}

export const WatchFixRoundCard = memo(function WatchFixRoundCard({
  summary,
  onToggle,
}: WatchFixRoundCardProps) {
  const { language } = useI18n();
  const messages = getWatchFixRoundMessages(language);

  const canToggle = summary.foldedToolCount > 0 || !summary.collapsed;
  const toggleCount = summary.foldedToolCount || summary.totalToolCount;
  const toggleLabel = summary.collapsed
    ? messages.expand(toggleCount)
    : messages.collapse(toggleCount);
  const durationLabel =
    summary.elapsedMs !== undefined && summary.elapsedMs > 0
      ? formatDuration(summary.elapsedMs)
      : undefined;
  const activeHint =
    summary.roundStatus === 'running' && summary.activeStage
      ? messages.stageActive[summary.activeStage]
      : undefined;
  const showSecondaryRow = Boolean(activeHint) || summary.chips.length > 0;

  const rootClassName = [
    styles.card,
    summary.roundStatus === 'running'
      ? styles.cardRunning
      : summary.roundStatus === 'error'
        ? styles.cardError
        : summary.roundStatus === 'needs_human'
          ? styles.cardNeedsHuman
          : '',
    canToggle ? styles.cardClickable : '',
  ]
    .filter(Boolean)
    .join(' ');

  const handleToggle = () => {
    if (!canToggle) return;
    onToggle(summary.turnId, summary.collapsed);
  };

  const prPart =
    summary.prNumber !== undefined ? messages.prLabel(summary.prNumber) : '';
  const ariaLabel = [
    canToggle ? toggleLabel : undefined,
    prPart || undefined,
    activeHint,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <div
      className={rootClassName}
      data-watch-fix-round={summary.turnId}
      data-watch-fix-round-status={summary.roundStatus}
      data-watch-fix-active-stage={summary.activeStage ?? ''}
      data-watch-fix-pr={
        summary.prNumber !== undefined ? String(summary.prNumber) : undefined
      }
      data-collapsed={summary.collapsed ? 'true' : 'false'}
      role={canToggle ? 'button' : 'status'}
      tabIndex={canToggle ? 0 : undefined}
      aria-expanded={canToggle ? !summary.collapsed : undefined}
      aria-label={ariaLabel || undefined}
      title={canToggle ? toggleLabel : undefined}
      onClick={canToggle ? handleToggle : undefined}
      onKeyDown={
        canToggle
          ? (event) => {
              if (event.key !== 'Enter' && event.key !== ' ') return;
              event.preventDefault();
              handleToggle();
            }
          : undefined
      }
    >
      <div className={styles.primaryRow}>
        {canToggle && (
          <span className={styles.collapseIcon} aria-hidden="true">
            <span
              className={
                summary.collapsed ? styles.chevronRight : styles.chevronDown
              }
            />
          </span>
        )}
        {prPart && <span className={styles.prBadge}>{prPart}</span>}
        <span className={styles.stages}>
          {summary.stages.map((stage, idx) => (
            <Fragment key={stage.id}>
              {idx > 0 && (
                <span className={styles.stageConnector} aria-hidden="true" />
              )}
              <span
                className={stageClassName(stage.status)}
                data-watch-fix-stage={stage.id}
                data-watch-fix-stage-status={stage.status}
              >
                <span className={styles.stageDot} aria-hidden="true" />
                <span>{messages.stageShort[stage.id]}</span>
              </span>
            </Fragment>
          ))}
        </span>
        <span className={styles.meta}>
          {toggleCount > 0 && (
            <span className={styles.stepCount}>
              {messages.stepCount(toggleCount)}
            </span>
          )}
          {durationLabel && (
            <span className={styles.duration}>{durationLabel}</span>
          )}
        </span>
      </div>
      {showSecondaryRow && (
        <div className={styles.secondaryRow}>
          {activeHint && (
            <span className={styles.activeHint} data-watch-fix-active-hint>
              {activeHint}
            </span>
          )}
          {summary.chips.map((chip, idx) => (
            <span
              key={`${chip.kind}-${idx}`}
              className={chipClassName(chip)}
              data-watch-fix-chip={chip.kind}
            >
              {messages.chip(chip)}
            </span>
          ))}
        </div>
      )}
    </div>
  );
});
