/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { InboxIcon } from 'lucide-react';
import type { SidebarNavEntry } from '../../sidebar-core/contract';
import styles from '../sidebar/WebShellSidebar.module.css';

export function buildEventInboxNavEntry({
  t,
  active,
  attentionCount,
  onClick,
}: {
  t: (key: string, vars?: Record<string, string | number>) => string;
  active: boolean;
  attentionCount: number;
  onClick: () => void;
}): SidebarNavEntry {
  const hasAttention = attentionCount > 0;
  return {
    key: 'event-inbox',
    label: hasAttention
      ? t('eventInbox.navAttention', { count: attentionCount })
      : t('eventInbox.navTitle'),
    displayLabel: hasAttention ? t('eventInbox.navTitle') : undefined,
    active,
    icon: <InboxIcon size={16} strokeWidth={1.2} />,
    iconOverlay: hasAttention ? (
      <span
        className={`${styles.prWatchesNavDot} ${styles.prWatchesNavDotAttention}`}
        data-event-inbox-attention-dot
        aria-hidden="true"
      />
    ) : undefined,
    trailingBadge: hasAttention ? (
      <span
        className={`${styles.prWatchesNavBadge} ${styles.prWatchesNavBadgeAttention}`}
        data-event-inbox-attention-badge
        aria-hidden="true"
      >
        {attentionCount}
      </span>
    ) : undefined,
    onClick,
  };
}
