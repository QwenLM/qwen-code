/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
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

function findElementById(
  root: Document | ShadowRoot,
  id: string,
): HTMLElement | null {
  const direct = Array.from(root.querySelectorAll<HTMLElement>('[id]')).find(
    (element) => element.id === id,
  );
  if (direct) return direct;
  for (const element of root.querySelectorAll('*')) {
    if (element.shadowRoot) {
      const nested = findElementById(element.shadowRoot, id);
      if (nested) return nested;
    }
  }
  return null;
}

let submenuFocusRestoreToken = 0;

export function isRestoringSideTaskSubmenuFocus(): boolean {
  return submenuFocusRestoreToken !== 0;
}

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

export function SideTaskHistory({
  open,
  tasks,
  status,
  more,
  paused,
  liveStateEnabled = true,
  onArchive,
  children,
}: {
  open: boolean;
  tasks: readonly SideTaskListItem[];
  status: ReturnType<typeof useSideTaskStatus>['status'];
  more?: { loading: boolean; failed: boolean; load: () => void };
  paused: boolean;
  liveStateEnabled?: boolean;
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
    if (open) {
      setQuery('');
      setKind('');
    }
  }, [open]);
  useLayoutEffect(() => {
    if (!liveStateEnabled) setKind('');
  }, [liveStateEnabled]);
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
    const focusOutsideMenu = (backward: boolean): boolean => {
      const menu = filterRef.current?.closest('[role="menu"]');
      if (!menu) return false;
      const triggerId = menu.getAttribute('aria-labelledby');
      const trigger =
        (triggerId ? findElementById(menu.ownerDocument, triggerId) : null) ??
        Array.from(
          eventRoot.querySelectorAll<HTMLElement>('[aria-controls]'),
        ).find((element) => element.getAttribute('aria-controls') === menu.id);
      if (!trigger) return false;
      const triggerRoot = trigger.getRootNode();
      const searchRoot =
        triggerRoot instanceof Document || triggerRoot instanceof ShadowRoot
          ? triggerRoot
          : eventRoot;
      const candidates = Array.from(
        searchRoot.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter(
        (element) =>
          !menu.contains(element) &&
          !element.closest(
            '[data-radix-focus-guard], [inert], [aria-hidden="true"]',
          ) &&
          !element.hasAttribute('disabled') &&
          (element === trigger ||
            (element.tabIndex >= 0 &&
              !element.hidden &&
              element.getClientRects().length > 0)),
      );
      const index = candidates.indexOf(trigger);
      const target = candidates[index + (backward ? -1 : 1)] ?? trigger;
      target.focus();
      return true;
    };
    const onKeyDown = (event: Event) => {
      const keyEvent = event as globalThis.KeyboardEvent;
      if (keyEvent.key !== 'Tab') return;
      allow();
      const raw = keyEvent.composedPath()[0] ?? keyEvent.target;
      if (!(raw instanceof HTMLElement)) return;
      const menu = filterRef.current?.closest('[role="menu"]');
      if (!menu?.contains(raw)) return;
      const input = filterRef.current?.querySelector('input');
      const select = filterRef.current?.querySelector<HTMLSelectElement>(
        'select:not([disabled])',
      );
      if (raw === menu) {
        event.stopPropagation();
        keyEvent.preventDefault();
        if (!keyEvent.shiftKey || !focusOutsideMenu(true)) input?.focus();
        return;
      }
      if (raw !== input && raw !== select) {
        event.stopPropagation();
        if (!keyEvent.shiftKey) {
          if (focusOutsideMenu(false)) keyEvent.preventDefault();
          return;
        }
        keyEvent.preventDefault();
        const submenu = raw.closest('[role="menu"]');
        const trigger =
          submenu && submenu !== menu
            ? Array.from(
                menu.querySelectorAll<HTMLElement>('[aria-controls]'),
              ).find(
                (element) =>
                  element.getAttribute('aria-controls') === submenu.id,
              )
            : undefined;
        (trigger ?? select ?? input)?.focus();
        return;
      }
      if (raw === input && keyEvent.shiftKey) {
        event.stopPropagation();
        if (focusOutsideMenu(true)) keyEvent.preventDefault();
        return;
      }
      const row = menu.querySelector<HTMLElement>(
        '[role="menuitem"]:not([aria-disabled="true"]):not([data-side-task-retry])',
      );
      const next =
        raw === input ? (select ?? row) : keyEvent.shiftKey ? input : row;
      if (!next) {
        event.stopPropagation();
        if (focusOutsideMenu(false)) keyEvent.preventDefault();
        return;
      }
      keyEvent.preventDefault();
      next.focus();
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
      const filterMenu = filterFocusRef.current.closest('[role="menu"]');
      if (
        !filterMenu ||
        !(next instanceof Element) ||
        !filterMenu.contains(next)
      ) {
        filterFocusRef.current = null;
      }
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
        filterMenu?.contains(target) &&
        filterFocusRef.current?.isConnected &&
        performance.now() <= pointerFocusUntil &&
        !allowFocusChange &&
        (target.matches('[role="menu"]') || item)
      ) {
        const sourceMenu = target.closest('[role="menu"]');
        const ownsOpenSubmenu =
          sourceMenu === filterMenu &&
          target.matches('[role="menuitem"][aria-expanded="true"]');
        if ((sourceMenu && sourceMenu !== filterMenu) || ownsOpenSubmenu) {
          const token = ++submenuFocusRestoreToken;
          queueMicrotask(() => {
            if (submenuFocusRestoreToken === token) {
              submenuFocusRestoreToken = 0;
            }
          });
          if (sourceMenu && sourceMenu !== filterMenu) {
            event.stopPropagation();
          }
        } else {
          submenuFocusRestoreToken = 0;
        }
        filterFocusRef.current.focus({ preventScroll: true });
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
              if (
                event.key === 'Enter' &&
                !event.nativeEvent.isComposing &&
                event.nativeEvent.keyCode !== 229
              ) {
                event.preventDefault();
              }
            }}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <select
            aria-label={t('artifact.field.status')}
            className="max-w-[46%] shrink-0 rounded-lg border border-input bg-popover px-1 text-sm"
            disabled={!liveStateEnabled}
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
