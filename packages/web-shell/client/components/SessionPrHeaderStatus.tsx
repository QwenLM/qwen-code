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
import {
  SessionActionSheet,
  type SessionActionSheetItem,
} from './sidebar/SessionActionSheet';
import { SessionDetailsTooltip } from './sidebar/SessionDetailsTooltip';
import styles from './SessionPrHeaderStatus.module.css';

const NO_SESSION_ACTIONS: readonly SessionActionSheetItem[] = [];

export function resolveHeaderPrSession(
  summary: DaemonSessionSummary | undefined,
  sessionId: string | undefined,
  hasActivePrompt: boolean,
): DaemonSessionSummary | undefined {
  if (
    !summary ||
    !sessionId ||
    summary.sessionId !== sessionId ||
    openableSessionPrs(summary.prs ?? []).length === 0
  ) {
    return undefined;
  }
  return summary.hasActivePrompt === true || !hasActivePrompt
    ? summary
    : { ...summary, hasActivePrompt: true };
}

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
  const [openForCompact, setOpenForCompact] = useState<boolean | null>(null);
  const [summaryElement, setSummaryElement] =
    useState<HTMLButtonElement | null>(null);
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
  useEffect(() => {
    if (openForCompact !== null && openForCompact !== compact) {
      setOpenForCompact(null);
    }
  }, [compact, openForCompact]);
  if (!latest) return null;

  const detailsOpen = openForCompact === compact;
  const attention = derivePrAttention(session.sessionId, latest);
  const stateLabel = sessionPrStateLabel(t, latest.state, attention.isDraft);
  const described = describePrAttention(attention, t);
  const primaryLabel = described.items[0]?.label ?? stateLabel;
  const isTerminal =
    described.items.length === 0 &&
    (latest.state === 'merged' || latest.state === 'closed');
  const prLabel = t(
    openable.length > 1 ? 'sidebar.sessionPrMultiple' : 'sidebar.sessionPr',
    openable.length > 1
      ? { number: latest.number, count: openable.length }
      : { number: latest.number },
  );
  const statusLabels: string[] = [];
  for (const labelText of [
    stateLabel,
    ...described.items.map((item) => item.label),
    ...described.ariaLabels,
  ]) {
    if (labelText && !statusLabels.includes(labelText)) {
      statusLabels.push(labelText);
    }
  }
  const ariaLabel = [prLabel, ...statusLabels].filter(Boolean).join(' · ');
  const handleOpenChange = (nextOpen: boolean) => {
    setOpenForCompact(nextOpen ? compact : null);
    if (nextOpen) onOpen();
  };
  const summary = (
    <button
      ref={setSummaryElement}
      type="button"
      className={[
        styles.summary,
        compact ? styles.summaryCompact : undefined,
        isTerminal ? styles.summaryTerminal : undefined,
      ]
        .filter(Boolean)
        .join(' ')}
      data-web-shell-session-pr-summary=""
      data-pr-summary-terminal={isTerminal ? '' : undefined}
      aria-label={ariaLabel}
      aria-haspopup="dialog"
      aria-expanded={detailsOpen}
      onClick={compact ? () => handleOpenChange(true) : undefined}
    >
      <SessionPrStateIcon state={latest.state} isDraft={attention.isDraft} />
      <span className={styles.number}>
        #{latest.number}
        {openable.length > 1 ? ` +${openable.length - 1}` : ''}
      </span>
      {primaryLabel ? (
        <span className={styles.primaryLabel} data-pr-summary-status="">
          {primaryLabel}
        </span>
      ) : null}
      <PrAttentionSignals attention={attention} />
    </button>
  );

  if (compact) {
    return (
      <>
        {summary}
        <SessionActionSheet
          open={detailsOpen}
          onOpenChange={handleOpenChange}
          session={session}
          label={label}
          time=""
          completedUnread={false}
          showDetails
          actions={NO_SESSION_ACTIONS}
          returnFocusEl={summaryElement}
        />
      </>
    );
  }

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
      {summary}
    </SessionDetailsTooltip>
  );
}
