/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionPrInfo } from '@qwen-code/sdk/daemon';
import { useI18n } from '../i18n';
import { useExternalLinkOpener } from '../hooks/useExternalLinkOpener';
import { isExternalOpenUrl } from '../utils/externalOpen';
import {
  isPrOpenForAutofix,
  summarizeSessionPrWatchStatus,
} from '../utils/autofixPrWatches';
import { useAutofixPrOptional } from './autofixPr/AutofixPrContext';
import { SessionPrStateIcon, sessionPrStateLabel } from './SessionPrStateIcon';
import styles from './SessionPrBadge.module.css';

interface SessionPrBadgeProps {
  /** Bound PRs in binding order (last = latest). */
  prs: DaemonSessionPrInfo[];
  /**
   * Override when the badge sits inside a listbox `role="option"` row that
   * owns roving-tabindex keyboard navigation (e.g. picker dialogs).
   */
  tabIndex?: number;
  /** Uses less spacing and no pill background in sidebar session rows. */
  compact?: boolean;
}

/**
 * The bound PRs the badge can open, in the order given. Bindings whose URL
 * the external opener refuses are filtered out as a defense-in-depth measure
 * on top of the daemon-side validators. Callers that lay out around the badge
 * use this to know whether it renders, and the session details tooltip lists
 * the same set.
 */
export function openableSessionPrs(
  prs: DaemonSessionPrInfo[],
): DaemonSessionPrInfo[] {
  return prs.filter((pr) => isExternalOpenUrl(pr.url));
}

/**
 * The `#N (+M)` pull-request badge shared by the sidebar session row, the
 * session overview card, and the picker dialogs. Renders the latest bound
 * PR with an overflow count and opens it through the desktop-aware
 * external-link opener.
 */
export function SessionPrBadge({
  prs,
  tabIndex,
  compact = false,
}: SessionPrBadgeProps) {
  const { t } = useI18n();
  const openExternalLink = useExternalLinkOpener();
  const autofixPr = useAutofixPrOptional();
  const openable = openableSessionPrs(prs);
  if (openable.length === 0) return null;
  const latest = openable[openable.length - 1];
  const multiple = openable.length > 1;
  const label = multiple
    ? t('sidebar.sessionPrMultiple', {
        number: latest.number,
        count: openable.length,
      })
    : t('sidebar.sessionPr', { number: latest.number });
  const stateSuffix = sessionPrStateLabel(t, latest.state);
  const watchStatus =
    autofixPr && isPrOpenForAutofix(latest.state)
      ? summarizeSessionPrWatchStatus(autofixPr.watchIndex, openable)
      : null;
  const watchLabel = watchStatus
    ? watchStatus.status === 'needsHuman'
      ? t('autofixPr.action.needsHuman', {
          count: watchStatus.needsHumanCount,
        })
      : watchStatus.status === 'fixing'
        ? t('autofixPr.action.fixing')
        : watchStatus.status === 'retrying'
          ? t('autofixPr.action.retrying')
          : t('autofixPr.action.watching')
    : null;
  const ariaParts = [label, stateSuffix, watchLabel].filter(Boolean);
  const baseTitle = multiple ? label : latest.url;
  const title = watchLabel ? `${baseTitle} · ${watchLabel}` : baseTitle;
  const dotClass = watchStatus
    ? watchStatus.status === 'watching'
      ? styles.watchDotWatching
      : watchStatus.status === 'fixing'
        ? styles.watchDotFixing
        : styles.watchDotAttention
    : undefined;
  return (
    <a
      className={
        compact
          ? `${styles.sessionPrBadge} ${styles.sessionPrBadgeCompact}`
          : styles.sessionPrBadge
      }
      href={latest.url}
      target="_blank"
      rel="noreferrer"
      aria-label={ariaParts.join(' · ')}
      title={title}
      {...(tabIndex !== undefined ? { tabIndex } : {})}
      onClick={(event) => {
        event.stopPropagation();
        openExternalLink(event, latest.url);
      }}
      onDoubleClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        // Only swallow Enter — the badge must not block roving-listbox
        // navigation keys (ArrowUp/Down/Home/End/Space) in picker dialogs.
        // Enter would otherwise activate the native anchor on top of the
        // dialog's confirm handling.
        if (event.key === 'Enter') event.stopPropagation();
      }}
    >
      <SessionPrStateIcon state={latest.state} />#{latest.number}
      {multiple ? ` +${openable.length - 1}` : ''}
      {watchStatus && (
        <span
          className={`${styles.watchDot} ${dotClass}`}
          data-autofix-pr-badge-state={watchStatus.status}
          aria-hidden="true"
        />
      )}
    </a>
  );
}
