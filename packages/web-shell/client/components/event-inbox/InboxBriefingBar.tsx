/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useId, useState } from 'react';
import { ChevronDownIcon, ChevronRightIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import type { InboxBriefing } from './inbox-briefing';
import styles from './InboxBriefingBar.module.css';

export const MAX_BRIEFING_VISIBLE_CASES = 5;

export interface InboxBriefingBarProps {
  briefing: InboxBriefing;
  onSelectCase: (id: string) => void;
  onDismiss: () => void;
  busy?: boolean;
}

export function InboxBriefingBar({
  briefing,
  onSelectCase,
  onDismiss,
  busy,
}: InboxBriefingBarProps) {
  const { t } = useI18n();
  const listId = useId();
  const [expanded, setExpanded] = useState(false);
  const visible = briefing.hasChanges && briefing.newCases.length > 0;

  useEffect(() => {
    if (!visible) setExpanded(false);
  }, [visible]);

  if (!visible) return null;

  const summaryParts = [
    t('eventInbox.briefing.newCases', { count: briefing.newCases.length }),
  ];
  if (
    typeof briefing.activeCount === 'number' &&
    Number.isFinite(briefing.activeCount) &&
    briefing.activeCount > 0
  ) {
    summaryParts.push(
      t('eventInbox.briefing.activeCount', {
        count: Math.trunc(briefing.activeCount),
      }),
    );
  }
  if (
    typeof briefing.manualCount === 'number' &&
    Number.isFinite(briefing.manualCount) &&
    briefing.manualCount > 0
  ) {
    summaryParts.push(
      t('eventInbox.briefing.manualCount', {
        count: Math.trunc(briefing.manualCount),
      }),
    );
  }
  const summaryText = summaryParts.join(' · ');
  const visibleCases = briefing.newCases.slice(0, MAX_BRIEFING_VISIBLE_CASES);
  const remainingCount = Math.max(
    0,
    briefing.newCases.length - MAX_BRIEFING_VISIBLE_CASES,
  );

  return (
    <section
      className={styles.bar}
      aria-label={t('eventInbox.briefing.region')}
    >
      <div className={styles.header}>
        <button
          type="button"
          className={styles.toggle}
          aria-expanded={expanded}
          aria-controls={listId}
          title={summaryText}
          data-testid="event-inbox-new-decisions-toggle"
          onClick={() => setExpanded((current) => !current)}
        >
          {expanded ? (
            <ChevronDownIcon
              className={styles.chevron}
              size={14}
              aria-hidden="true"
            />
          ) : (
            <ChevronRightIcon
              className={styles.chevron}
              size={14}
              aria-hidden="true"
            />
          )}
          <span className={styles.summary}>{summaryText}</span>
        </button>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          className={styles.dismiss}
          onClick={onDismiss}
        >
          {t('eventInbox.briefing.dismiss')}
        </Button>
      </div>
      {expanded && (
        <ul id={listId} className={styles.list}>
          {visibleCases.map((item, index) => (
            <li
              key={`${JSON.stringify([item.workspaceId, item.id])}:${index}`}
              className={styles.item}
            >
              <button
                type="button"
                className={styles.caseButton}
                disabled={busy}
                onClick={() => onSelectCase(item.id)}
              >
                <span className={styles.caseTitle}>
                  {item.title.trim() || item.id}
                </span>
                {item.workspaceId && (
                  <span className={styles.caseWorkspace}>
                    <bdi>{item.workspaceId}</bdi>
                  </span>
                )}
              </button>
            </li>
          ))}
          {remainingCount > 0 && (
            <li className={styles.overflow}>
              {t('eventInbox.briefing.more', { count: remainingCount })}
            </li>
          )}
        </ul>
      )}
    </section>
  );
}
