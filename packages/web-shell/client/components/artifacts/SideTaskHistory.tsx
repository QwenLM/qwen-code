/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { useState, type ReactNode, type KeyboardEvent } from 'react';
import { ArchiveIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { DropdownMenuItem, DropdownMenuSeparator } from '../ui/dropdown-menu';
import { Input } from '../ui/input';
import type { SideTaskListItem } from './ArtifactPanel';
import {
  sideTaskStatusLabels,
  type useSideTaskStatus,
} from './use-side-task-status';
import styles from './ArtifactPanel.module.css';

// Radix consumes Tab and printable keys for menu typeahead. Keep editing local
// and bridge the fields back to the menu's arrow-key navigation.
export function navigateSideTaskHistory(event: KeyboardEvent<HTMLDivElement>) {
  const menu = event.currentTarget;
  const target = event.target;
  if (!(target instanceof HTMLElement) || !menu.contains(target)) return;
  const input = menu.querySelector('input');
  const select = menu.querySelector('select');
  if (!input || !select) return;
  if (event.key === 'Tab') {
    event.preventDefault();
    const row = menu.querySelector<HTMLElement>(
      '[role="menuitem"]:not([aria-disabled="true"])',
    );
    if (target === input) (event.shiftKey ? row : select)?.focus();
    else if (target === select) (event.shiftKey ? input : row)?.focus();
    else (event.shiftKey ? select : input).focus();
  }
}

export function SideTaskHistory({
  tasks,
  status,
  more,
  paused,
  onArchive,
  children,
}: {
  tasks: readonly SideTaskListItem[];
  status: ReturnType<typeof useSideTaskStatus>['status'];
  more?: { loading: boolean; failed: boolean; load: () => void };
  paused: boolean;
  onArchive?: (tasks: readonly SideTaskListItem[]) => void;
  children: (task: SideTaskListItem) => ReactNode;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState('');
  if (!tasks.length && !more) return null;
  const needle = query.trim().toLowerCase();
  const matches = tasks.filter(
    (task) =>
      (!needle || task.title.toLowerCase().includes(needle)) &&
      (!kind || status(task)?.kind === kind),
  );
  const hasArchivable = matches.some((task) => task.archivable === true);
  return (
    <>
      <div className="px-1.5 py-1">
        <div
          className="flex gap-1.5"
          onKeyDown={(event) => {
            if (event.key !== 'Tab' && event.key !== 'Escape') {
              event.stopPropagation();
            }
          }}
        >
          <Input
            type="search"
            aria-label={t('managed.titleSearch')}
            placeholder={t('managed.titleSearchPlaceholder')}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing)
                event.preventDefault();
            }}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <select
            aria-label={t('artifact.field.status')}
            className="max-w-[46%] shrink-0 rounded-lg border border-input bg-popover px-1 text-sm"
            value={kind}
            onChange={(event) => setKind(event.target.value)}
          >
            <option value="">
              {t('artifact.field.status')}: {t('common.all')}
            </option>
            {Object.entries(sideTaskStatusLabels).map(([value, label]) => (
              <option key={value} value={value}>
                {t(label)}
              </option>
            ))}
          </select>
        </div>
        <div
          role="status"
          className="mt-1 text-xs text-muted-foreground tabular-nums"
        >
          {t('daemon.runtime.activeSessions')} · {matches.length} /{' '}
          {t('capacityChoice.sessions', { count: tasks.length })}
          {!matches.length && ` · ${t('common.noResults')}`}
        </div>
      </div>
      <div
        data-testid="side-task-history"
        className="max-h-[40vh] overflow-y-auto"
      >
        {matches.map(children)}
      </div>
      {more && (
        <DropdownMenuItem
          disabled={paused || more.loading}
          aria-busy={more.loading}
          onSelect={(event) => {
            event.preventDefault();
            const row = event.currentTarget;
            if (row instanceof HTMLElement && row.matches(':focus-visible')) {
              row.closest('[role="menu"]')?.querySelector('input')?.focus();
            }
            more.load();
          }}
        >
          <span aria-live="polite">
            {t(more.loading ? 'common.loading' : 'managed.more')}
            {more.failed && !more.loading && ` · ${t('common.retry')}`}
          </span>
        </DropdownMenuItem>
      )}
      {onArchive && matches.length > 0 && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            disabled={!hasArchivable}
            onSelect={() => onArchive(matches)}
          >
            <ArchiveIcon />
            <span className={styles.sideTaskListTitle}>
              {t('sideTask.archiveCompleted')}
            </span>
          </DropdownMenuItem>
        </>
      )}
    </>
  );
}
