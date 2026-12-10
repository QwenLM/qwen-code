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
  type PrAttentionDetailItem,
  type PrAttentionSignalKind,
  type PrAttentionTone,
} from './SessionPrBadge';
import { SessionPrStateIcon, sessionPrStateLabel } from './SessionPrStateIcon';
import {
  SessionActionSheet,
  type SessionActionSheetItem,
} from './sidebar/SessionActionSheet';
import { SessionDetailsTooltip } from './sidebar/SessionDetailsTooltip';
import styles from './SessionPrHeaderStatus.module.css';

const NO_SESSION_ACTIONS: readonly SessionActionSheetItem[] = [];

const ATTENTION_DOT_CLASS = {
  danger: styles.attentionDotDanger,
  warning: styles.attentionDotWarning,
  success: styles.attentionDotSuccess,
  info: styles.attentionDotInfo,
  muted: styles.attentionDotMuted,
} as const satisfies Record<PrAttentionTone, string>;

const ATTENTION_PRIORITY = {
  conflict: 0,
  ci: 1,
  unresolved_threads: 2,
  changes_requested: 3,
  ci_pending: 4,
  ready_to_merge: 5,
  review_required: 6,
  behind: 7,
  merge_blocked: 8,
  approved: 9,
  comment: 10,
  remote: 11,
} as const satisfies Record<PrAttentionSignalKind, number>;

function selectPrimaryAttentionItem(
  items: readonly PrAttentionDetailItem[],
): PrAttentionDetailItem | undefined {
  let chosen: PrAttentionDetailItem | undefined;
  for (const item of items) {
    if (
      !chosen ||
      ATTENTION_PRIORITY[item.kind] < ATTENTION_PRIORITY[chosen.kind]
    ) {
      chosen = item;
    }
  }
  return chosen;
}

function selectCompactAttentionDot(
  items: readonly PrAttentionDetailItem[],
): { tone: PrAttentionTone; pulse: boolean } | undefined {
  const chosen = selectPrimaryAttentionItem(items);
  if (!chosen) return undefined;
  return {
    tone: chosen.tone,
    pulse: chosen.kind === 'ci_pending',
  };
}

/**
 * The left session list already shows the PR badge, so the conversation header
 * carries it only while that list is not on screen.
 */
export function isSessionSidebarVisible({
  compactShell,
  sidebarEnabled,
  sidebarCollapsed,
  sidebarPage,
}: {
  compactShell: boolean;
  sidebarEnabled: boolean;
  sidebarCollapsed: boolean;
  sidebarPage: string;
}): boolean {
  return (
    !compactShell &&
    sidebarEnabled &&
    !sidebarCollapsed &&
    sidebarPage === 'home'
  );
}

/**
 * The header block also renders for cockpit and split, but the built-in PR entry
 * belongs to an active chat conversation only.
 */
export function isHeaderPrEligible({
  mainView,
  isChatEmptyState,
  sessionPrHeaderItemVisible,
}: {
  mainView: string;
  isChatEmptyState: boolean;
  sessionPrHeaderItemVisible: boolean;
}): boolean {
  return mainView === 'chat' && !isChatEmptyState && sessionPrHeaderItemVisible;
}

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
  actionClassName?: string;
  onOpen: () => void;
}

export function SessionPrHeaderStatus({
  session,
  label,
  compact,
  actionClassName,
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
  const primaryLabel =
    selectPrimaryAttentionItem(described.items)?.label ?? stateLabel;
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

  if (compact) {
    const compactDot = selectCompactAttentionDot(described.items);
    return (
      <>
        <button
          ref={setSummaryElement}
          type="button"
          className={[
            actionClassName,
            styles.compactAction,
            isTerminal ? styles.compactActionTerminal : undefined,
          ]
            .filter(Boolean)
            .join(' ')}
          data-web-shell-session-pr-summary=""
          data-pr-summary-terminal={isTerminal ? '' : undefined}
          data-pr-attention-tone={compactDot?.tone}
          aria-label={ariaLabel}
          title={ariaLabel}
          aria-haspopup="dialog"
          aria-expanded={detailsOpen}
          onClick={() => handleOpenChange(!detailsOpen)}
        >
          <SessionPrStateIcon
            state={latest.state}
            isDraft={attention.isDraft}
          />
          {compactDot ? (
            <span
              className={[
                styles.attentionDot,
                ATTENTION_DOT_CLASS[compactDot.tone],
                compactDot.pulse ? styles.attentionDotPulse : undefined,
              ]
                .filter(Boolean)
                .join(' ')}
              data-pr-attention-dot=""
              data-pr-attention-tone={compactDot.tone}
              data-pr-attention-pulse={compactDot.pulse ? '' : undefined}
              aria-hidden="true"
            />
          ) : null}
        </button>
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
      <button
        type="button"
        className={[
          styles.summary,
          isTerminal ? styles.summaryTerminal : undefined,
        ]
          .filter(Boolean)
          .join(' ')}
        data-web-shell-session-pr-summary=""
        data-pr-summary-terminal={isTerminal ? '' : undefined}
        aria-label={ariaLabel}
        aria-haspopup="dialog"
        aria-expanded={detailsOpen}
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
    </SessionDetailsTooltip>
  );
}
