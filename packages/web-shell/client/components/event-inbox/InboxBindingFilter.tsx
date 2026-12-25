/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useI18n } from '../../i18n';
import { deriveSessionPrSummary } from '../overview/overview-model';
import { matchesEventInboxFilter } from './event-inbox-model';
import type { EventInboxItem } from './event-inbox-types';
import styles from './EventInboxPanel.module.css';

export function matchesInboxBinding(item: EventInboxItem, filter: string) {
  if (filter === 'all' || !item.card || !matchesEventInboxFilter(item, 'pr')) {
    return true;
  }
  const card = item.card;
  const summary = card?.prSummary;
  const candidates =
    card?.prs?.filter((pr) => pr.number === summary?.prNumber) ?? [];
  // Mirror overview's tie-breaking for equal numbers from different repositories.
  const binding =
    item.kind === 'pr_merged_cleanup'
      ? candidates.reverse().find((pr) => pr.state === 'merged')
      : candidates.find(
          (pr) =>
            card &&
            deriveSessionPrSummary(card.sessionId, [pr]).prSummary?.kind ===
              summary?.kind,
        );
  const role =
    binding?.role ?? (binding?.source === 'review' ? 'review' : undefined);
  const review = role === 'review' || role === 'verify';
  switch (filter) {
    case 'exclude':
      return !review;
    case 'only':
      return review;
    case 'merged':
      return review && item.kind === 'pr_merged_cleanup';
    default: {
      const [mode, field, value] = filter.split(':');
      const match =
        (field === 'source'
          ? binding?.source
          : field === 'role'
            ? role
            : undefined) === value;
      return mode === 'exclude' ? !match : match;
    }
  }
}

export function InboxBindingFilter({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  const { t } = useI18n();
  return (
    <select
      className={styles.workspaceSelect}
      aria-label={t('eventInbox.binding.all')}
      data-testid="event-inbox-binding"
      value={value}
      onChange={(event) => onChange(event.target.value)}
    >
      {(['all', 'exclude', 'only', 'merged'] as const).map((mode) => (
        <option key={mode} value={mode}>
          {t(`eventInbox.binding.${mode}`)}
        </option>
      ))}
      {(['only', 'exclude'] as const).map((mode) => (
        <optgroup key={mode} label={t(`eventInbox.binding.${mode}Field`)}>
          {[
            'source:create',
            'source:worktree',
            'source:review',
            'role:review',
            'role:verify',
            'role:fix',
          ].map((field) => (
            <option key={field} value={`${mode}:${field}`}>
              {mode === 'exclude' ? '− ' : ''}
              {field}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}
