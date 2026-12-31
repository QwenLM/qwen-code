/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonAutofixPrWatch } from '../../daemon/workspace/types';
import { useI18n } from '../../i18n';
import { watchPhase } from '../../utils/autofixPrWatches';
import { formatRelativeTime } from '../../utils/formatRelativeTime';
import { AutofixPrWatchActivity } from './AutofixPrWatchActivity';
import styles from './AutofixPrWatchSummary.module.css';

export interface AutofixPrWatchAction {
  label: string;
  hint?: string;
  busy?: boolean;
  onClick: () => void;
}

interface AutofixPrWatchSummaryProps {
  watch: DaemonAutofixPrWatch;
  /** The scheduled task showing it no longer drives the watch. */
  stale?: boolean;
  /** Show the PR as a link heading (the PR watches page); a scheduled-task
   * card names it in its own title. */
  showPr?: boolean;
  expanded?: boolean;
  /** Open the session that owns the watch; absent when it is no session of
   * this Web Shell. */
  onOpenSession?: () => void;
  /** Optional primary recovery action (e.g. Resume or Restart watch). */
  primaryAction?: AutofixPrWatchAction;
  /** Run `/autofix-pr stop <n>` (in the owning session or a new session). */
  onStop?: () => void;
  stopLabel?: string;
  stopHint?: string;
  stopping?: boolean;
  /** Disable primary and stop actions while another watch action is in flight. */
  actionsDisabled?: boolean;
  /** Its session is no session of this Web Shell: say where to stop it. */
  outsideDaemon?: boolean;
}

const MINUTE_MS = 60_000;

/**
 * One watch's state, as `qwen autofix-pr status` reports it: where the watch
 * is, its pushes and last check, and the items left for a person. Shared by
 * the scheduled-task card of a watch and the PR watches page.
 */
export function AutofixPrWatchSummary({
  watch,
  stale = false,
  showPr = false,
  expanded = false,
  onOpenSession,
  primaryAction,
  onStop,
  stopLabel,
  stopHint,
  stopping = false,
  actionsDisabled = false,
  outsideDaemon = false,
}: AutofixPrWatchSummaryProps) {
  const { t } = useI18n();
  const legacyPhase = watchPhase(watch);
  const terminalPhase = watch.stopped ?? (watch.ended ? 'ended' : undefined);
  const health = watch.health;
  const phase = terminalPhase ?? health ?? legacyPhase;
  const phaseText = (() => {
    if (terminalPhase) {
      switch (terminalPhase) {
        case 'merged':
          return t('autofixPrWatches.phase.merged');
        case 'closed':
          return t('autofixPrWatches.phase.closed');
        case 'ended':
          return t('autofixPrWatches.phase.ended', {
            reason: watch.ended?.reason ?? '',
          });
      }
    }
    if (health) {
      return t(`autofixPrWatches.health.${health}`);
    }
    switch (legacyPhase) {
      case 'merged':
        return t('autofixPrWatches.phase.merged');
      case 'closed':
        return t('autofixPrWatches.phase.closed');
      case 'ended':
        return t('autofixPrWatches.phase.ended', {
          reason: watch.ended?.reason ?? '',
        });
      case 'unscheduled':
        return t('autofixPrWatches.phase.unscheduled');
      case 'fixing': {
        const started = watch.fix?.startedAt
          ? Date.parse(watch.fix.startedAt)
          : NaN;
        return Number.isNaN(started)
          ? t('autofixPrWatches.phase.fixingStarting')
          : t('autofixPrWatches.phase.fixing', {
              minutes: Math.max(
                0,
                Math.floor((Date.now() - started) / MINUTE_MS),
              ),
            });
      }
      case 'abandonedFix':
        return t('autofixPrWatches.phase.abandonedFix');
      case 'watching':
        return t('autofixPrWatches.phase.watching');
      case 'idle':
        return t('autofixPrWatches.phase.idle');
    }
  })();
  const config = watch.watch ?? watch.lastWatch;
  const facts = [
    t('autofixPrWatches.pushes', {
      count: watch.pushes,
      max: watch.maxPushes,
    }),
    watch.lastCheck
      ? t('autofixPrWatches.lastCheck', {
          when: formatRelativeTime(watch.lastCheck, t),
        })
      : t('autofixPrWatches.neverChecked'),
    ...(watch.lastRound
      ? [
          t('autofixPrWatches.lastRound', {
            when: formatRelativeTime(watch.lastRound, t),
          }),
        ]
      : []),
  ];

  return (
    <div className={styles.summary} data-testid="autofix-pr-watch">
      <div className={styles.headline}>
        {showPr && (
          <a
            className={styles.prLink}
            href={watch.url}
            target="_blank"
            rel="noreferrer noopener"
            title={watch.url}
          >
            {watch.repo}#{watch.pr}
          </a>
        )}
        <span
          className={`${styles.phase} ${styles[`phase_${phase}`] ?? ''}`}
          data-phase={phase}
        >
          {phaseText}
        </span>
        {!expanded && <span className={styles.facts}>{facts.join(' · ')}</span>}
      </div>
      {stale && (
        <div className={styles.stale}>{t('autofixPrWatches.staleTask')}</div>
      )}
      {watch.needsHuman.length > 0 && (
        <details open={expanded} className={styles.needsHuman}>
          <summary>
            {t('autofixPrWatches.needsHuman', {
              count: watch.needsHuman.length,
            })}
          </summary>
          <ul>
            {watch.needsHuman.map((item, index) => (
              <li key={`${item.at}:${index}`} title={item.at}>
                {item.text}
              </li>
            ))}
          </ul>
        </details>
      )}
      {expanded && (
        <div className={styles.facts}>
          <div>{facts.join(' · ')}</div>
          {[
            watch.inPlace
              ? t('watchManagement.inPlace')
              : t('watchManagement.worktree'),
            config && t('watchManagement.interval', { minutes: config.every }),
            config &&
              `${t('watchManagement.reply')}: ${t(config.reply ? 'watchManagement.on' : 'watchManagement.off')}`,
            config?.resolve !== undefined &&
              `${t('watchManagement.resolve')}: ${t(config.resolve ? 'watchManagement.on' : 'watchManagement.off')}`,
          ]
            .filter(Boolean)
            .join(' · ')}
        </div>
      )}
      {(onOpenSession || primaryAction || onStop) && (
        <div className={styles.actions}>
          {onOpenSession && (
            <button
              type="button"
              className={styles.action}
              onClick={onOpenSession}
            >
              {t('autofixPrWatches.openSession')}
            </button>
          )}
          {primaryAction && (
            <button
              type="button"
              className={styles.action}
              onClick={primaryAction.onClick}
              disabled={actionsDisabled || primaryAction.busy || stopping}
              title={primaryAction.hint}
            >
              {primaryAction.label}
            </button>
          )}
          {onStop && (
            <button
              type="button"
              className={styles.action}
              onClick={onStop}
              disabled={actionsDisabled || stopping || primaryAction?.busy}
              title={
                stopHint ?? t('autofixPrWatches.stopHint', { pr: watch.pr })
              }
            >
              {stopLabel ?? t('autofixPrWatches.stop')}
            </button>
          )}
        </div>
      )}
      {outsideDaemon && (
        <div className={styles.hint}>{t('autofixPrWatches.outsideDaemon')}</div>
      )}
      <AutofixPrWatchActivity activity={watch.activity} />
    </div>
  );
}
