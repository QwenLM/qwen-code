/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState, useSyncExternalStore } from 'react';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { useI18n } from '../i18n';
import {
  derivePrAttention,
  ensurePrAttentionBaseline,
  getPrAttentionAckVersion,
  subscribePrAttentionAck,
} from '../utils/prAttention';
import {
  describePrAttention,
  openableSessionPrs,
  PrAttentionSignals,
} from './SessionPrBadge';
import { SessionPrStateIcon, sessionPrStateLabel } from './SessionPrStateIcon';
import { SessionDetailsTooltip } from './sidebar/SessionDetailsTooltip';
import styles from './SessionPrHeaderStatus.module.css';

interface SessionPrHeaderStatusProps {
  session: DaemonSessionSummary;
  label: string;
  compact: boolean;
  onOpen: () => void;
}

export function SessionPrHeaderStatus({
  session,
  label,
  compact,
  onOpen,
}: SessionPrHeaderStatusProps) {
  const { t } = useI18n();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const openable = openableSessionPrs(session.prs ?? []);
  const latest = openable.at(-1);
  useSyncExternalStore(
    subscribePrAttentionAck,
    getPrAttentionAckVersion,
    getPrAttentionAckVersion,
  );
  useEffect(() => {
    for (const pr of openableSessionPrs(session.prs ?? [])) {
      ensurePrAttentionBaseline(session.sessionId, pr);
    }
  }, [session.sessionId, session.prs]);
  if (!latest) return null;

  const attention = derivePrAttention(session.sessionId, latest);
  const stateLabel = sessionPrStateLabel(t, latest.state, attention.isDraft);
  const described = describePrAttention(attention, t);
  const primaryLabel = described.items[0]?.label ?? stateLabel;
  const prLabel = t(
    openable.length > 1 ? 'sidebar.sessionPrMultiple' : 'sidebar.sessionPr',
    openable.length > 1
      ? { number: latest.number, count: openable.length }
      : { number: latest.number },
  );
  const ariaLabel = [prLabel, stateLabel, ...described.ariaLabels]
    .filter(Boolean)
    .join(' · ');
  const handleOpenChange = (nextOpen: boolean) => {
    setDetailsOpen(nextOpen);
    if (nextOpen) onOpen();
  };

  return (
    <SessionDetailsTooltip
      session={session}
      label={label}
      time=""
      completedUnread={false}
      openOnClick
      open={detailsOpen}
      onOpenChange={handleOpenChange}
      side="bottom"
    >
      <button
        key={latest.url}
        type="button"
        className={`${styles.summary} ${compact ? styles.summaryCompact : ''}`}
        data-web-shell-session-pr-summary=""
        data-web-shell-pr-badge=""
        aria-label={ariaLabel}
        aria-haspopup="dialog"
        aria-expanded={detailsOpen}
      >
        <SessionPrStateIcon state={latest.state} isDraft={attention.isDraft} />
        <span className={styles.number}>
          #{latest.number}
          {openable.length > 1 ? ` +${openable.length - 1}` : ''}
        </span>
        <span className={styles.primaryLabel} data-pr-summary-status="">
          {primaryLabel}
        </span>
        <PrAttentionSignals attention={attention} />
      </button>
    </SessionDetailsTooltip>
  );
}
