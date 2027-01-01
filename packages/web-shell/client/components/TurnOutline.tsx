/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createContext, useEffect, useState } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import type {
  DaemonTurnNavigationSnapshot,
  DaemonTurnNavigationStore,
} from '../daemon/session/turn-navigation-store';
import { WEB_SHELL_TURN_INDEX_PAGE_SIZE } from '../constants/sessions';
import { useI18n } from '../i18n';
import { Button } from './ui/button';

export const TurnOutlineSlot = createContext<HTMLElement | null>(null);

export const TURN_OUTLINE_PAGE_SIZE = 25;

export function getTurnOutlinePage(count: number, page: number) {
  const totalPages = Math.max(1, Math.ceil(count / TURN_OUTLINE_PAGE_SIZE));
  const active = Math.max(0, Math.min(page, totalPages - 1));
  const end = count - active * TURN_OUTLINE_PAGE_SIZE;
  const start = Math.max(0, end - TURN_OUTLINE_PAGE_SIZE);
  const ordinals = Array.from(
    { length: end - start },
    (_, index) => end - 1 - index,
  );
  return { active, start, end, ordinals };
}

export function getTurnOutlineInitialPage(
  count: number,
  current: number | undefined,
) {
  if (current === undefined || count <= 0) return 0;
  return Math.max(
    0,
    Math.floor((count - 1 - current) / TURN_OUTLINE_PAGE_SIZE),
  );
}

export interface TurnOutlineListProps {
  listId: string;
  state: DaemonTurnNavigationSnapshot;
  store: Pick<DaemonTurnNavigationStore, 'loadOrdinal'>;
  current?: number;
  activeOrdinal?: number;
  page: number;
  onPageChange: (page: number) => void;
  onSelect: (ordinal: number) => void;
}

export function TurnOutlineList({
  listId,
  state,
  store,
  current,
  activeOrdinal,
  page,
  onPageChange,
  onSelect,
}: TurnOutlineListProps) {
  const { t, language } = useI18n();
  const count = state.effectiveTurnCount;
  const { active, start, end, ordinals } = getTurnOutlinePage(count, page);
  const entries = new Map(
    [...state.indexPages.values()].flatMap((indexPage) =>
      indexPage.turns.map((turn) => [turn.ordinal, turn] as const),
    ),
  );
  const missing = new Map<number, number>();
  for (const ordinal of ordinals) {
    if (ordinal < state.totalTurns && !entries.has(ordinal)) {
      missing.set(
        Math.floor(ordinal / WEB_SHELL_TURN_INDEX_PAGE_SIZE),
        ordinal,
      );
    }
  }
  const targets = [...missing.values()].join(',');
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    setFailed(false);
    if (!targets) return;
    let cancelled = false;
    void Promise.all(
      targets.split(',').map((value) => store.loadOrdinal(Number(value))),
    ).catch(() => {
      if (!cancelled) setFailed(true);
    });
    return () => {
      cancelled = true;
    };
  }, [targets, store, retry]);

  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  const date = new Intl.DateTimeFormat(language, { dateStyle: 'medium' });
  const monthDay = new Intl.DateTimeFormat(language, {
    month: 'short',
    day: 'numeric',
  });
  function dayLabel(stamp: number) {
    const day = new Date(stamp);
    if (day.toDateString() === today.toDateString()) return t('activity.today');
    if (day.toDateString() === yesterday.toDateString())
      return t('activity.yesterday');
    return day.getFullYear() === today.getFullYear()
      ? monthDay.format(day)
      : date.format(day);
  }
  const time = new Intl.DateTimeFormat(language, { timeStyle: 'short' });
  let previousDay: string | undefined;
  let dayGroupCount = 0;

  return (
    <>
      <div className="flex min-h-11 shrink-0 items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <strong className="truncate text-sm font-medium text-foreground">
            {t('timeline.outline')}
          </strong>
          <span
            dir="auto"
            className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground tabular-nums"
          >
            {count > TURN_OUTLINE_PAGE_SIZE ? (
              <bdi dir="ltr">
                {start + 1}–{end} / {count}
              </bdi>
            ) : (
              t(count === 1 ? 'goal.turn' : 'goal.turns', { count })
            )}
          </span>
        </div>
        {count > TURN_OUTLINE_PAGE_SIZE && (
          <div className="flex shrink-0 gap-1">
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="size-8 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
              aria-label={t('common.previous')}
              disabled={!active}
              onClick={() => onPageChange(active - 1)}
            >
              <ChevronUp />
            </Button>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="size-8 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
              aria-label={t('common.next')}
              disabled={!start}
              onClick={() => onPageChange(active + 1)}
            >
              <ChevronDown />
            </Button>
          </div>
        )}
      </div>
      {failed && (
        <div role="alert" className="flex shrink-0 items-center gap-2 text-sm">
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => setRetry((value) => value + 1)}
          >
            {t('history.retry')}
          </Button>
        </div>
      )}
      <ol
        key={active}
        id={listId}
        role="listbox"
        data-turn-outline
        aria-label={t('timeline.outline')}
        className="-mx-2 m-0 min-h-0 flex-1 list-none space-y-0.5 overflow-y-auto overscroll-contain p-0"
      >
        {ordinals.map((ordinal) => {
          const entry = entries.get(ordinal);
          const label =
            entry?.label ||
            state.provisionalTurns[ordinal - state.totalTurns]?.label ||
            t('timeline.turnPrefix', { index: ordinal + 1 });
          const stamp = entry?.timestamp ? Date.parse(entry.timestamp) : NaN;
          const day = Number.isFinite(stamp) ? dayLabel(stamp) : undefined;
          const heading = day !== previousDay && day;
          previousDay = day;
          const isFirstGroup = heading ? dayGroupCount === 0 : false;
          if (heading) dayGroupCount += 1;
          const isCurrent = current === ordinal;
          const isKeyboardSelected = activeOrdinal === ordinal;
          return (
            <li key={ordinal} role="none">
              {heading && (
                <div
                  aria-hidden="true"
                  className={`${
                    isFirstGroup
                      ? 'pt-0.5'
                      : 'mt-2.5 border-t border-border/60 pt-2'
                  } px-2 pb-1 text-xs font-medium text-muted-foreground`}
                >
                  {heading}
                </div>
              )}
              <button
                id={`${listId}-outline-${ordinal}`}
                type="button"
                role="option"
                aria-selected={isKeyboardSelected}
                aria-current={isCurrent ? 'location' : undefined}
                data-outline-ordinal={ordinal}
                title={label}
                ref={(node) => {
                  if (node && isKeyboardSelected) {
                    node.scrollIntoView?.({ block: 'nearest' });
                  }
                }}
                className={`relative flex min-h-8 pointer-coarse:min-h-11 w-full items-center gap-2 rounded-lg px-2 py-1 text-start text-sm transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring ${
                  isKeyboardSelected
                    ? 'bg-muted'
                    : isCurrent
                      ? 'bg-accent/70 text-accent-foreground'
                      : ''
                } ${
                  isCurrent
                    ? 'before:absolute before:inset-y-1.5 before:start-0 before:w-0.5 before:rounded-full before:bg-foreground'
                    : ''
                }`}
                onClick={() => onSelect(ordinal)}
              >
                <span
                  className="shrink-0 text-end text-xs text-muted-foreground tabular-nums"
                  style={{ width: `${String(end).length}ch` }}
                >
                  {ordinal + 1}
                </span>
                <span
                  dir="auto"
                  className={`min-w-0 flex-1 truncate${isCurrent ? ' font-medium' : ''}`}
                >
                  {label}
                </span>
                {day && (
                  <span className="shrink-0 whitespace-nowrap text-xs text-muted-foreground tabular-nums">
                    <span className="sr-only">{day} </span>
                    {time.format(stamp)}
                  </span>
                )}
              </button>
            </li>
          );
        })}
      </ol>
    </>
  );
}
