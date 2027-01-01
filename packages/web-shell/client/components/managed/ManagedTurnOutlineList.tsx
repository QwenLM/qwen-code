/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useRef } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import type { Message } from '../../adapters/types';
import { useI18n } from '../../i18n';
import { stripReplyQuotesForPreview } from '../../utils/reply-quote';
import { useConversationSearchI18n } from '../conversation-search-i18n';
import { Button } from '../ui/button';

export const MANAGED_TURN_OUTLINE_PAGE_SIZE = 25;

const MANAGED_TURN_OUTLINE_MAX_LABEL_CODE_POINTS = 160;

export interface ManagedTurnOutlineSeed {
  readonly messageId: string;
  readonly label: string;
  readonly timestamp?: number;
}

export interface ManagedTurnOutlineItem extends ManagedTurnOutlineSeed {
  readonly ordinal: number;
  readonly loaded: boolean;
}

export interface ManagedTurnOutlinePage {
  readonly active: number;
  readonly totalPages: number;
  readonly start: number;
  readonly end: number;
  readonly ordinals: readonly number[];
}

export function extractManagedOutlineLabel(content: string): string {
  const firstNonEmptyLine = stripReplyQuotesForPreview(content)
    .split(/\r?\n/u)
    .find((line) => line.trim().length > 0);
  if (!firstNonEmptyLine) return '';
  const compacted = firstNonEmptyLine.replace(/\s+/gu, ' ').trim();
  if (!compacted) return '';
  const codePoints = Array.from(compacted);
  return codePoints.length <= MANAGED_TURN_OUTLINE_MAX_LABEL_CODE_POINTS
    ? compacted
    : `${codePoints.slice(0, MANAGED_TURN_OUTLINE_MAX_LABEL_CODE_POINTS - 1).join('')}…`;
}

export function extractManagedTurnOutlineSeeds(
  messages: readonly Message[],
): ManagedTurnOutlineSeed[] {
  const seeds: ManagedTurnOutlineSeed[] = [];
  const seenIds = new Set<string>();
  for (const message of messages) {
    if (message.role !== 'user') continue;
    if (seenIds.has(message.id)) continue;
    seenIds.add(message.id);
    seeds.push({
      messageId: message.id,
      label: extractManagedOutlineLabel(message.content),
      timestamp:
        message.timestamp !== undefined &&
        Number.isFinite(message.timestamp) &&
        message.timestamp > 0
          ? message.timestamp
          : undefined,
    });
  }
  return seeds;
}

export function buildManagedTurnOutline(
  olderSeeds: readonly ManagedTurnOutlineSeed[],
  loadedMessages: readonly Message[],
): ManagedTurnOutlineItem[] {
  const loadedSeeds = extractManagedTurnOutlineSeeds(loadedMessages);
  const loadedIds = new Set(loadedSeeds.map((seed) => seed.messageId));
  const combined: ManagedTurnOutlineItem[] = [];
  const seenIds = new Set<string>();
  for (const seed of olderSeeds) {
    if (loadedIds.has(seed.messageId) || seenIds.has(seed.messageId)) continue;
    seenIds.add(seed.messageId);
    combined.push({
      ...seed,
      ordinal: combined.length,
      loaded: false,
    });
  }
  for (const seed of loadedSeeds) {
    if (seenIds.has(seed.messageId)) continue;
    seenIds.add(seed.messageId);
    combined.push({
      ...seed,
      ordinal: combined.length,
      loaded: true,
    });
  }
  return combined;
}

export function getManagedTurnOutlinePage(
  count: number,
  page: number,
): ManagedTurnOutlinePage {
  const safeCount = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  const safePage = Number.isFinite(page) ? Math.floor(page) : 0;
  const totalPages = Math.max(
    1,
    Math.ceil(safeCount / MANAGED_TURN_OUTLINE_PAGE_SIZE),
  );
  const active = Math.max(0, Math.min(safePage, totalPages - 1));
  const end = safeCount - active * MANAGED_TURN_OUTLINE_PAGE_SIZE;
  const start = Math.max(0, end - MANAGED_TURN_OUTLINE_PAGE_SIZE);
  const ordinals = Array.from(
    { length: end - start },
    (_, index) => end - 1 - index,
  );
  return { active, totalPages, start, end, ordinals };
}

export function getManagedTurnOutlinePageForOrdinal(
  count: number,
  ordinal: number | undefined,
): number {
  if (ordinal === undefined || count <= 0) return 0;
  const clamped = Math.max(0, Math.min(ordinal, count - 1));
  return Math.floor((count - 1 - clamped) / MANAGED_TURN_OUTLINE_PAGE_SIZE);
}

export interface ManagedTurnOutlineListProps {
  readonly listId: string;
  readonly turns: readonly ManagedTurnOutlineItem[];
  readonly currentMessageId?: string;
  readonly activeMessageId?: string;
  readonly page: number;
  readonly loadingOlder?: boolean;
  readonly locating?: boolean;
  readonly scanFailed?: boolean;
  readonly pageLimitReached?: boolean;
  readonly locateError?: boolean;
  readonly onRetryScan?: () => void;
  readonly onPageChange: (page: number) => void;
  readonly onSelect: (turn: ManagedTurnOutlineItem) => void;
}

export function ManagedTurnOutlineList({
  listId,
  turns,
  currentMessageId,
  activeMessageId,
  page,
  loadingOlder = false,
  locating = false,
  scanFailed = false,
  pageLimitReached = false,
  locateError = false,
  onRetryScan,
  onPageChange,
  onSelect,
}: ManagedTurnOutlineListProps) {
  const { language } = useI18n();
  const t = useConversationSearchI18n();
  const count = turns.length;
  const { active, start, end, pageTurns } = useMemo(() => {
    const pageInfo = getManagedTurnOutlinePage(count, page);
    return {
      active: pageInfo.active,
      start: pageInfo.start,
      end: pageInfo.end,
      pageTurns: pageInfo.ordinals
        .map((ordinal) => turns[ordinal])
        .filter((turn): turn is ManagedTurnOutlineItem => turn !== undefined),
    };
  }, [count, page, turns]);

  const activeOptionRef = useRef<HTMLButtonElement | null>(null);
  const activeTurnOnPage = pageTurns.find(
    (turn) => turn.messageId === activeMessageId,
  );
  const activeScrollKey = activeTurnOnPage
    ? `${active}:${activeTurnOnPage.messageId}`
    : undefined;
  useEffect(() => {
    if (!activeScrollKey) return;
    activeOptionRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [activeScrollKey]);

  const dateFormatter = useMemo(
    () => new Intl.DateTimeFormat(language, { dateStyle: 'medium' }),
    [language],
  );
  const monthDayFormatter = useMemo(
    () =>
      new Intl.DateTimeFormat(language, {
        month: 'short',
        day: 'numeric',
      }),
    [language],
  );
  const timeFormatter = useMemo(
    () => new Intl.DateTimeFormat(language, { timeStyle: 'short' }),
    [language],
  );

  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);

  function dayLabel(stamp: number) {
    const day = new Date(stamp);
    if (day.toDateString() === today.toDateString()) return t('activity.today');
    if (day.toDateString() === yesterday.toDateString()) {
      return t('activity.yesterday');
    }
    return day.getFullYear() === today.getFullYear()
      ? monthDayFormatter.format(day)
      : dateFormatter.format(day);
  }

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
            {count > MANAGED_TURN_OUTLINE_PAGE_SIZE ? (
              <bdi dir="ltr">
                {start + 1}–{end} / {count}
              </bdi>
            ) : (
              t(count === 1 ? 'goal.turn' : 'goal.turns', { count })
            )}
          </span>
        </div>
        {count > MANAGED_TURN_OUTLINE_PAGE_SIZE && (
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
      {(loadingOlder || locating) && (
        <p role="status" className="shrink-0 text-xs text-muted-foreground">
          {t('chat.searchingConversation')}
        </p>
      )}
      {!loadingOlder && !scanFailed && pageLimitReached && (
        <p
          className="shrink-0 text-xs text-muted-foreground"
          data-managed-outline-partial
        >
          {t('chat.searchFailed')}
        </p>
      )}
      {scanFailed && (
        <div
          role="alert"
          className="flex shrink-0 items-center justify-between gap-2 text-sm"
        >
          <span>{t('chat.searchFailed')}</span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={onRetryScan}
          >
            {t('history.retry')}
          </Button>
        </div>
      )}
      {locateError && (
        <p role="alert" className="shrink-0 text-sm text-destructive">
          {t('chat.searchLocateFailed')}
        </p>
      )}
      <ol
        key={active}
        id={listId}
        role="listbox"
        data-turn-outline
        aria-label={t('timeline.outline')}
        className="-mx-2 m-0 min-h-0 flex-1 list-none space-y-0.5 overflow-y-auto overscroll-contain p-0"
      >
        {pageTurns.map((turn) => {
          const label =
            turn.label || t('timeline.turnPrefix', { index: turn.ordinal + 1 });
          const stamp =
            turn.timestamp !== undefined &&
            Number.isFinite(turn.timestamp) &&
            turn.timestamp > 0
              ? turn.timestamp
              : NaN;
          const day = Number.isFinite(stamp) ? dayLabel(stamp) : undefined;
          const heading = day !== previousDay && day;
          previousDay = day;
          const isFirstGroup = heading ? dayGroupCount === 0 : false;
          if (heading) dayGroupCount += 1;
          const isCurrent = currentMessageId === turn.messageId;
          const isKeyboardSelected = activeMessageId === turn.messageId;
          return (
            <li key={turn.messageId} role="none">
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
                id={`${listId}-outline-${turn.ordinal}`}
                type="button"
                role="option"
                disabled={locating}
                aria-selected={isKeyboardSelected}
                aria-current={isCurrent ? 'location' : undefined}
                data-outline-ordinal={turn.ordinal}
                title={label}
                ref={isKeyboardSelected ? activeOptionRef : null}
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
                onClick={() => onSelect(turn)}
              >
                <span
                  className="shrink-0 text-end text-xs text-muted-foreground tabular-nums"
                  style={{ width: `${String(end).length}ch` }}
                >
                  {turn.ordinal + 1}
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
                    {timeFormatter.format(stamp)}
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
