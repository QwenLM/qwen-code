/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReactNode } from 'react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { SessionStatusIcon } from '../sidebar/SessionStatusIcon';

/**
 * Fixed-width completion marker for compact rows that do not use `SessionRow`.
 * The slot is always reserved so a title never shifts when the dot appears.
 */
export function ManagedSessionUnreadSlot({ unread }: { unread: boolean }) {
  return (
    <span
      data-managed-unread-slot=""
      className="inline-flex w-4 shrink-0 justify-center"
      aria-hidden="true"
    >
      {unread && <SessionStatusIcon kind="unread" decorative rowHooks />}
    </span>
  );
}

export function ManagedCompactSessionRow({
  sessionId,
  title,
  stateLabel,
  active,
  unread,
  onSelect,
  actions,
}: {
  sessionId: string;
  title: string;
  stateLabel: string;
  active: boolean;
  unread: boolean;
  onSelect: () => void;
  actions: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <div className="flex min-w-0 items-center">
      <Button
        data-managed-session-id={sessionId}
        variant={active ? 'secondary' : 'ghost'}
        className="h-auto min-w-0 flex-1 shrink justify-start py-2 text-start"
        aria-current={active ? 'page' : undefined}
        onClick={onSelect}
      >
        <ManagedSessionUnreadSlot unread={unread} />
        <span className="min-w-0">
          <span className="block truncate">{title}</span>
          <span className="block text-xs text-muted-foreground">
            {stateLabel}
          </span>
        </span>
        {/* The slot is decorative, so the finished state reaches the row's
            accessible name through this suffix. It trails the title so the
            title stays the name's prefix, and a locale whose state label is
            already this word would otherwise announce it twice. */}
        {unread && stateLabel !== t('sidebar.completedUnread') && (
          <span className="sr-only">{t('sidebar.completedUnread')}</span>
        )}
      </Button>
      {actions}
    </div>
  );
}
