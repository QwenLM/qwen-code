/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ListChecksIcon, MoreHorizontalIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import {
  getSessionIdentity,
  type SessionCard,
} from '../overview/overview-model';
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogCancel,
} from '../ui/alert-dialog';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from '../ui/dropdown-menu';
import { Button } from '../ui/button';
import type { EventInboxItem } from './event-inbox-types';
import type { EventInboxSessionMutation as Action } from './event-inbox-actions';

export interface InboxPlan {
  action: Action;
  cards: SessionCard[];
  events?: Set<string>;
  merged?: boolean;
  failed?: Map<string, string>;
  remaining?: InboxPlan;
}
const labels = {
  archive: 'eventInbox.side.archive',
  release: 'eventInbox.side.release',
  cancel: 'eventInbox.side.stop',
  delete: 'sidebar.delete',
  restore: 'sessionsOverview.restoreWorktree',
} as const;
const selectedLabels = {
  archive: 'eventInbox.archiveSelected',
  release: 'eventInbox.releaseSelected',
  cancel: 'eventInbox.stopSelected',
} as const;

export function InboxBatchMenu({
  busy,
  selecting,
  toggle,
  items,
  targets,
  onPlan,
  onAck,
}: {
  busy: boolean;
  selecting: boolean;
  toggle: () => void;
  items: readonly EventInboxItem[];
  targets: (
    items: readonly EventInboxItem[],
    action: Action,
    merged: boolean,
  ) => SessionCard[];
  onPlan: (plan: InboxPlan) => void;
  onAck: (items: EventInboxItem[]) => void;
}) {
  const { t } = useI18n();
  const ackable = items.filter((item) => item.ackable);
  const entry = (action: 'archive' | 'release' | 'cancel') => {
    const merged = !selecting && action === 'archive';
    const cards = targets(items, action, merged);
    if (!cards.length) return null;
    return (
      <DropdownMenuItem
        data-testid={`event-inbox-${merged ? 'merged' : action}`}
        onSelect={() =>
          onPlan({
            action,
            cards,
            merged,
            events: new Set(items.map((item) => item.id)),
          })
        }
      >
        {merged
          ? t('eventInbox.archiveMerged')
          : !selecting
            ? t('eventInbox.releaseIdle')
            : t(selectedLabels[action])}{' '}
        ({cards.length})
      </DropdownMenuItem>
    );
  };
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          disabled={busy}
          variant={selecting ? 'secondary' : 'ghost'}
          size="sm"
          data-testid="event-inbox-batch"
          aria-label={t('sessionsOverview.actions')}
        >
          <ListChecksIcon />
          {selecting && items.length > 0 ? items.length : null}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-max max-w-[85vw]">
        <DropdownMenuItem data-testid="event-inbox-select" onSelect={toggle}>
          {t(selecting ? 'sidebar.exitSelection' : 'sidebar.selectSessions')}
        </DropdownMenuItem>
        {entry('archive')}
        {entry('release')}
        {selecting && entry('cancel')}
        {selecting && ackable.length > 0 && (
          <DropdownMenuItem
            data-testid="event-inbox-selected-ack"
            onSelect={() => onAck(ackable)}
          >
            {t('eventInbox.ackSelected')} ({ackable.length})
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function InboxDeleteMenu({
  busy,
  remove,
}: {
  busy: boolean;
  remove: () => void;
}) {
  const { t } = useI18n();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          disabled={busy}
          data-testid="event-inbox-side-more"
          aria-label={t('sidebar.moreActions')}
        >
          <MoreHorizontalIcon />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem
          variant="destructive"
          onSelect={remove}
          data-testid="event-inbox-delete"
        >
          {t('sidebar.delete')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function InboxBatchDialog({
  plan,
  busy,
  close,
  confirm,
  retry,
}: {
  plan: InboxPlan;
  busy: boolean;
  close: () => void;
  confirm: (plan: InboxPlan) => void;
  retry: (plan: InboxPlan) => void;
}) {
  const { t } = useI18n();
  const { cards, action, failed } = plan;
  const description = {
    archive: 'sessionsOverview.confirmArchiveBulk',
    release: 'sessionsOverview.confirmReleaseBulk',
    cancel: 'sessionsOverview.confirmStopBulk',
    delete: 'sessionsOverview.confirmDelete',
    restore: 'sessionsOverview.restoreWorktree',
  } as const;
  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <AlertDialogContent>
        <AlertDialogTitle>
          {t(labels[action])} ({cards.length})
        </AlertDialogTitle>
        <AlertDialogDescription>
          {failed
            ? t('sessionsOverview.model.failed')
            : t(description[action], {
                count: cards.length,
                name: cards[0]!.label,
              })}
        </AlertDialogDescription>
        <ul className="max-h-[40vh] min-w-0 overflow-auto text-sm">
          {cards.map((card) => {
            const key = getSessionIdentity(card);
            return (
              <li key={key} className="break-all py-1">
                {card.label} ·{' '}
                {card.workspaceCwd || t('eventInbox.workspaceStandalone')} ·{' '}
                {card.sessionId}
                {failed && (
                  <div>
                    {failed.get(key)}{' '}
                    <Button
                      size="xs"
                      variant="outline"
                      data-testid="event-inbox-retry"
                      onClick={() =>
                        retry({
                          ...plan,
                          failed: undefined,
                          cards: [card],
                          remaining: plan,
                        })
                      }
                    >
                      {t('common.retry')}
                    </Button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>
            {t('common.cancel')}
          </AlertDialogCancel>
          {!failed && (
            <Button
              disabled={busy}
              variant={action === 'delete' ? 'destructive' : 'default'}
              data-testid="event-inbox-confirm"
              onClick={() => confirm(plan)}
            >
              {t(labels[action])}
            </Button>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
