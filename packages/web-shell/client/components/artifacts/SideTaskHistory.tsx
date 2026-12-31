/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type KeyboardEvent,
} from 'react';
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

export function shouldKeepSideTaskMenuOpen(): boolean {
  let active: Element | null = document.activeElement;
  while (active?.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  return Boolean(
    active instanceof HTMLElement &&
      active.matches('input, select') &&
      active.closest('[role="menu"]'),
  );
}

// Radix consumes Tab and printable keys for menu typeahead. Keep editing local
// and bridge the fields back to the menu's tab order.
export function navigateSideTaskHistory(event: KeyboardEvent<HTMLDivElement>) {
  const menu = event.currentTarget;
  const target = event.target;
  if (!(target instanceof HTMLElement) || !menu.contains(target)) return;
  if (target.closest('[role="menu"]') !== menu) return;
  const input = menu.querySelector('input');
  const select = menu.querySelector('select');
  if (!input || !select || event.key !== 'Tab') return;
  const row = menu.querySelector<HTMLElement>(
    '[role="menuitem"]:not([aria-disabled="true"])',
  );
  const next =
    target === input
      ? event.shiftKey
        ? row
        : select
      : target === select
        ? event.shiftKey
          ? input
          : row
        : event.shiftKey
          ? select
          : input;
  if (!next) return;
  event.preventDefault();
  next.focus();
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
  const filterFocusRef = useRef<HTMLElement | null>(null);
  const filterRef = useRef<HTMLDivElement>(null);
  const hasContent = tasks.length > 0 || Boolean(more);
  useLayoutEffect(() => {
    if (!hasContent || !filterRef.current) return;
    const nodeRoot = filterRef.current.getRootNode();
    const eventRoot =
      nodeRoot instanceof Document || nodeRoot instanceof ShadowRoot
        ? nodeRoot
        : document;
    let allowFocusChange = false;
    let composing = false;
    let pointerFocusUntil = 0;
    const allow = () => {
      allowFocusChange = true;
    };
    const reset = () => {
      allowFocusChange = false;
    };
    const onCompositionStart = () => {
      composing = true;
    };
    const onCompositionEnd = () => {
      composing = false;
    };
    const markPointerFocus = (event: Event) => {
      const raw = event.composedPath()[0] ?? event.target;
      if (
        raw instanceof Element &&
        raw.closest(
          '[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]',
        )
      ) {
        pointerFocusUntil = performance.now() + 50;
      }
    };
    const onKeyDown = (event: Event) => {
      if ((event as globalThis.KeyboardEvent).key === 'Tab') allow();
    };
    const onPointerMove = (event: Event) => {
      markPointerFocus(event);
      if (composing && shouldKeepSideTaskMenuOpen()) event.preventDefault();
    };
    const onFocusOut = (event: Event) => {
      const focusEvent = event as FocusEvent;
      const raw = focusEvent.composedPath()[0] ?? focusEvent.target;
      if (raw !== filterFocusRef.current) return;
      const next = focusEvent.relatedTarget;
      const filterMenu =
        filterFocusRef.current.closest('[role="menu"]') ?? null;
      const nextMenu =
        next instanceof Element ? next.closest('[role="menu"]') : null;
      if (nextMenu !== filterMenu) filterFocusRef.current = null;
    };
    const onFocusIn = (event: Event) => {
      const focusEvent = event as FocusEvent;
      const raw = focusEvent.composedPath()[0] ?? focusEvent.target;
      if (!(raw instanceof HTMLElement)) return;
      const target = raw;
      const menu = target.closest('[role="menu"]');
      if (menu && target.matches('input, select')) {
        filterFocusRef.current = target;
        allowFocusChange = false;
        return;
      }
      const item = target.closest(
        '[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]',
      );
      const filterMenu =
        filterFocusRef.current?.closest('[role="menu"]') ?? null;
      if (
        menu &&
        menu === filterMenu &&
        filterFocusRef.current?.isConnected &&
        performance.now() <= pointerFocusUntil &&
        !allowFocusChange &&
        (target.matches('[role="menu"]') || item)
      ) {
        filterFocusRef.current.focus();
        return;
      }
      filterFocusRef.current = null;
      allowFocusChange = false;
    };
    eventRoot.addEventListener('compositionstart', onCompositionStart, true);
    eventRoot.addEventListener('compositionend', onCompositionEnd, true);
    eventRoot.addEventListener('pointerdown', allow, true);
    eventRoot.addEventListener('pointerup', reset, true);
    eventRoot.addEventListener('pointercancel', reset, true);
    eventRoot.addEventListener('pointermove', onPointerMove, true);
    eventRoot.addEventListener('pointerout', markPointerFocus, true);
    eventRoot.addEventListener('keydown', onKeyDown, true);
    eventRoot.addEventListener('keyup', reset, true);
    eventRoot.addEventListener('focusout', onFocusOut, true);
    eventRoot.addEventListener('focusin', onFocusIn, true);
    return () => {
      eventRoot.removeEventListener(
        'compositionstart',
        onCompositionStart,
        true,
      );
      eventRoot.removeEventListener('compositionend', onCompositionEnd, true);
      eventRoot.removeEventListener('pointerdown', allow, true);
      eventRoot.removeEventListener('pointerup', reset, true);
      eventRoot.removeEventListener('pointercancel', reset, true);
      eventRoot.removeEventListener('pointermove', onPointerMove, true);
      eventRoot.removeEventListener('pointerout', markPointerFocus, true);
      eventRoot.removeEventListener('keydown', onKeyDown, true);
      eventRoot.removeEventListener('keyup', reset, true);
      eventRoot.removeEventListener('focusout', onFocusOut, true);
      eventRoot.removeEventListener('focusin', onFocusIn, true);
    };
  }, [hasContent]);
  if (!hasContent) return null;
  const needle = query.trim().toLowerCase();
  const matches = tasks.filter(
    (task) =>
      (!needle || task.title.toLowerCase().includes(needle)) &&
      (!kind || status(task)?.kind === kind),
  );
  const hasArchivable = matches.some((task) => task.archivable === true);
  return (
    <>
      <div ref={filterRef} className="px-1.5 py-1">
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
