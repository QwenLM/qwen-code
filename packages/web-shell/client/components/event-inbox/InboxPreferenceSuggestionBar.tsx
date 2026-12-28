/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { SlidersHorizontalIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import type { InboxPreferenceSuggestion } from './inbox-preference-suggestions';
import styles from './InboxPreferenceSuggestionBar.module.css';

const KNOWN_EVENT_KINDS = new Set([
  'permission_requested',
  'question_asked',
  'turn_errored',
  'sub_session_failed',
  'turn_completed',
  'sub_session_completed',
  'pr_attention',
  'pr_ready_to_merge',
  'pr_merged_cleanup',
  'daemon_issue',
  'main_ci_guard',
]);

const KNOWN_PR_SIGNALS = new Set([
  'conflict',
  'failingCi',
  'changesRequested',
  'unresolvedThreads',
  'behind',
  'mergeReady',
  'merged',
]);

export interface InboxPreferenceSuggestionBarProps {
  suggestions: readonly InboxPreferenceSuggestion[];
  disabled?: boolean;
  onReviewDraft: (suggestion: InboxPreferenceSuggestion) => void;
  onDismiss: (patternKey: string) => void;
}

export function InboxPreferenceSuggestionBar({
  suggestions,
  disabled = false,
  onReviewDraft,
  onDismiss,
}: InboxPreferenceSuggestionBarProps) {
  const { t } = useI18n();
  const top = suggestions[0];
  if (!top) return null;

  const baseEventLabel = KNOWN_EVENT_KINDS.has(top.eventKind)
    ? t(`eventInbox.preference.event.${top.eventKind}`)
    : top.eventKind;
  const signalLabel =
    top.eventKind === 'pr_attention' && top.prSignal
      ? KNOWN_PR_SIGNALS.has(top.prSignal)
        ? t(`eventInbox.preference.signal.${top.prSignal}`)
        : top.prSignal
      : undefined;
  const eventLabel = signalLabel
    ? `${baseEventLabel} (${signalLabel})`
    : baseEventLabel;

  const baseActionLabel = t(`eventInbox.preference.action.${top.action}`);
  const actionLabel =
    top.action === 'dispatch_playbook' && top.playbookId
      ? `${baseActionLabel} · ${top.playbookId}`
      : baseActionLabel;

  const approvalCount = Number.isFinite(top.approvalCount)
    ? Math.max(0, Math.trunc(top.approvalCount))
    : 0;
  const workspaceId = top.workspaceId.trim();

  const summaryText = t('eventInbox.preference.summary', {
    count: approvalCount,
    event: eventLabel,
    action: actionLabel,
  });
  const fullTitle = workspaceId
    ? `${summaryText} · ${workspaceId}`
    : summaryText;

  return (
    <section
      className={styles.bar}
      aria-label={t('eventInbox.preference.region')}
      data-testid="inbox-preference-suggestion-bar"
    >
      <div className={styles.row}>
        <div className={styles.content}>
          <SlidersHorizontalIcon
            className={styles.icon}
            size={14}
            aria-hidden="true"
          />
          <span className={styles.summary} title={fullTitle}>
            {summaryText}
          </span>
          {workspaceId && (
            <span className={styles.workspace} title={workspaceId}>
              <bdi>{workspaceId}</bdi>
            </span>
          )}
        </div>
        <div className={styles.actions}>
          <Button
            type="button"
            size="xs"
            variant="outline"
            className={styles.actionButton}
            disabled={disabled}
            onClick={() => onReviewDraft(top)}
          >
            {t('eventInbox.preference.reviewDraft')}
          </Button>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className={styles.actionButton}
            disabled={disabled}
            onClick={() => onDismiss(top.patternKey)}
          >
            {t('eventInbox.preference.notNow')}
          </Button>
        </div>
      </div>
    </section>
  );
}
