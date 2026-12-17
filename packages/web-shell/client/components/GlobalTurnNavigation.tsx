/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react';
import { BookmarkIcon } from 'lucide-react';
import type {
  DaemonSessionTurnBookmark,
  DaemonSessionTurnChapter,
} from '@qwen-code/sdk/daemon';
import type {
  DaemonTurnBookmarkFallback,
  DaemonTurnNavigationSnapshot,
  DaemonHistoryNavigationStore,
} from '../daemon/session/turn-navigation-store';
import { WEB_SHELL_TURN_INDEX_PAGE_SIZE } from '../constants/sessions';
import { useI18n } from '../i18n';
import { Button } from './ui/button';
import { TurnBookmarksPopover } from './TurnBookmarksPopover';
import { TurnChapterMarker } from './TurnChapterMarker';
import { requestToast } from './ToastHost';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from './ui/tooltip';
import timelineStyles from './MessageList.module.css';
import bookmarkStyles from './TurnBookmarks.module.css';

const MARK_GAP = 8;
const ROW_HEIGHT = 2 + MARK_GAP;
const CHAPTER_ROW_HEIGHT = 10 + MARK_GAP;
const MAX_RAIL_HEIGHT = 360;
const OVERSCAN = 4;

type RailRow = {
  ordinal: number;
  top: number;
  height: number;
  chapter?: DaemonSessionTurnChapter;
};

function rowAtOffset(
  rows: readonly RailRow[] | undefined,
  offset: number,
): number {
  if (!rows) return Math.floor(offset / ROW_HEIGHT);
  let start = 0;
  let end = rows.length;
  while (start < end) {
    const middle = Math.floor((start + end) / 2);
    if (rows[middle]!.top <= offset) start = middle + 1;
    else end = middle;
  }
  return start - 1;
}

function revealRow(
  element: HTMLElement,
  topEdge: number,
  rowHeight: number,
  height: number,
  maxScroll: number,
): boolean {
  const current = Math.min(element.scrollTop, maxScroll);
  const bottomEdge = topEdge + rowHeight;
  const target =
    topEdge < current
      ? topEdge
      : bottomEdge > current + height
        ? bottomEdge - height
        : current;
  const clamped = Math.max(0, Math.min(target, maxScroll));
  if (clamped === element.scrollTop) return false;
  element.scrollTop = clamped;
  return true;
}

export function GlobalTurnNavigation({
  state,
  store,
  follow,
  onSelect,
  action,
}: {
  action?: ReactNode;
  state: DaemonTurnNavigationSnapshot;
  store: DaemonHistoryNavigationStore;
  follow?: { start: number; end: number; current: number };
  onSelect: (ordinal: number) => void;
}) {
  const { t, isRtl } = useI18n();
  const rail = useRef<HTMLElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState(0);
  const [height, setHeight] = useState(MAX_RAIL_HEIGHT);
  const [availableHeight, setAvailableHeight] = useState(MAX_RAIL_HEIGHT);
  const [triggerWidth, setTriggerWidth] = useState(0);
  const [focus, setFocus] = useState<number>();
  const pendingFocus = useRef(false);
  const focusedButton = useRef<HTMLButtonElement>(undefined);
  const previousChapterRows = useRef<readonly RailRow[]>(undefined);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [bookmarkAnnouncement, setBookmarkAnnouncement] = useState('');
  const [bookmarksOpen, setBookmarksOpen] = useState(false);
  const bookmarks = state.bookmarks;
  useEffect(() => {
    if (bookmarks.length === 0) setBookmarksOpen(false);
  }, [bookmarks.length]);
  const suppressRailHover = bookmarksOpen && bookmarks.length > 0;
  const bookmarkedByOrdinal = useMemo(
    () => new Map(bookmarks.map((bookmark) => [bookmark.ordinal, bookmark])),
    [bookmarks],
  );
  const bookmarksByChapter = useMemo(() => {
    const chapters = state.chapters;
    const map = new Map<
      DaemonSessionTurnChapter,
      DaemonSessionTurnBookmark[]
    >();
    if (!chapters || bookmarks.length === 0) return map;
    for (const chapter of chapters) {
      const items = bookmarks.filter(
        (bookmark) =>
          bookmark.ordinal >= chapter.start &&
          bookmark.ordinal < chapter.endExclusive,
      );
      if (items.length > 0) map.set(chapter, items);
    }
    return map;
  }, [bookmarks, state.chapters]);
  const handleToggleBookmark = useCallback(
    (
      turnId: string,
      fallback?: DaemonTurnBookmarkFallback,
      scope?: Element | null,
      announceOrdinal?: number,
    ) => {
      const wasBookmarked = bookmarks.some((item) => item.turnId === turnId);
      if (announceOrdinal !== undefined) {
        setBookmarkAnnouncement(
          `${t('timeline.turnPrefix', { index: announceOrdinal + 1 })} · ${
            wasBookmarked
              ? t('timeline.bookmarkRemoved')
              : t('timeline.bookmarkAdded')
          }`,
        );
      }
      void store.toggleBookmark(turnId, fallback).catch(() => {
        if (announceOrdinal !== undefined) setBookmarkAnnouncement('');
        requestToast(
          'error',
          t('timeline.bookmarkUpdateFailed'),
          scope ?? rail.current,
        );
      });
    },
    [bookmarks, store, t],
  );
  const count = state.effectiveTurnCount;
  const selected = state.selected;
  const currentOrdinal =
    selected?.status === 'loading'
      ? selected.ordinal
      : (follow?.current ?? selected?.ordinal);
  const chapterRows = useMemo(() => {
    const chapters = state.chapters;
    if (
      count * ROW_HEIGHT <= availableHeight ||
      !chapters ||
      chapters.length < 2
    )
      return undefined;
    const activeOrdinal = currentOrdinal ?? count - 1;
    const rows: RailRow[] = [];
    let offset = 0;
    const appendRow = (ordinal: number, chapter?: DaemonSessionTurnChapter) => {
      const height = chapter ? CHAPTER_ROW_HEIGHT : ROW_HEIGHT;
      rows.push({ ordinal, top: offset, height, chapter });
      offset += height;
    };
    chapters.forEach((chapter, index) => {
      if (
        (chapter.start <= activeOrdinal &&
          activeOrdinal < chapter.endExclusive) ||
        (activeOrdinal >= state.totalTurns && index === chapters.length - 1)
      ) {
        for (
          let ordinal = chapter.start;
          ordinal < chapter.endExclusive;
          ordinal++
        )
          appendRow(ordinal);
      } else {
        appendRow(chapter.start, chapter);
      }
    });
    for (let ordinal = state.totalTurns; ordinal < count; ordinal++)
      appendRow(ordinal);
    return offset < count * ROW_HEIGHT ? rows : undefined;
  }, [
    availableHeight,
    count,
    currentOrdinal,
    state.chapters,
    state.totalTurns,
  ]);
  const rowCount = chapterRows?.length ?? count;
  const rowTop = (row: number) => chapterRows?.[row]?.top ?? row * ROW_HEIGHT;
  const rowHeight = (row: number) => chapterRows?.[row]?.height ?? ROW_HEIGHT;
  const contentHeight = rowTop(rowCount - 1) + rowHeight(rowCount - 1);
  const maxScroll = Math.max(0, contentHeight - height);
  const clampedTop = Math.min(top, maxScroll);
  const findRow = (ordinal: number) =>
    chapterRows?.findIndex(
      (row) =>
        row.ordinal === ordinal ||
        (row.chapter &&
          row.chapter.start <= ordinal &&
          ordinal < row.chapter.endExclusive),
    ) ?? ordinal;
  const currentRow =
    currentOrdinal === undefined ? -1 : findRow(currentOrdinal);
  const currentTop = currentRow < 0 ? undefined : rowTop(currentRow);
  const currentHeight = rowHeight(currentRow);
  const start = Math.max(
    0,
    Math.min(rowCount - 1, rowAtOffset(chapterRows, clampedTop) - OVERSCAN),
  );
  const end = Math.min(
    rowCount,
    rowAtOffset(chapterRows, clampedTop + height) + 1 + OVERSCAN,
  );
  const entries = useMemo(
    () =>
      new Map(
        [...state.indexPages.values()].flatMap((page) =>
          page.turns.map((entry) => [entry.ordinal, entry] as const),
        ),
      ),
    [state.indexPages],
  );

  useLayoutEffect(() => {
    const element = viewport.current;
    const nav = rail.current;
    if (!element) return;
    const measure = () => {
      setHeight(element.clientHeight || MAX_RAIL_HEIGHT);
      if (nav?.clientHeight)
        setAvailableHeight(Math.min(MAX_RAIL_HEIGHT, nav.clientHeight - 32));
      setTriggerWidth(
        element.querySelector('button')?.getBoundingClientRect().width ?? 0,
      );
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    if (nav) observer.observe(nav);
    return () => observer.disconnect();
  }, []);

  const [initializedSession, setInitializedSession] = useState<string>();
  useLayoutEffect(() => {
    if (!count || initializedSession === state.sessionId) return;
    const element = viewport.current;
    if (!element) return;
    element.scrollTop = Math.max(0, contentHeight - height);
    setTop(element.scrollTop);
    setFocus(count - 1);
    setInitializedSession(state.sessionId);
  }, [count, contentHeight, state.sessionId, height, initializedSession]);

  useLayoutEffect(() => {
    if (currentOrdinal === undefined || currentTop === undefined) return;
    const element = viewport.current;
    if (!element) return;
    if (!revealRow(element, currentTop, currentHeight, height, maxScroll))
      return;
    if (element.contains(document.activeElement)) {
      pendingFocus.current = true;
      setFocus(currentOrdinal);
    }
    setTop(element.scrollTop);
  }, [
    currentOrdinal,
    currentTop,
    currentHeight,
    contentHeight,
    height,
    maxScroll,
  ]);

  const missing = new Set<number>();
  for (
    let row = start;
    initializedSession === state.sessionId && row < end;
    row++
  ) {
    const item = chapterRows?.[row];
    const ordinal = item?.ordinal ?? row;
    if (item?.chapter || ordinal >= state.totalTurns) continue;
    if (!entries.has(ordinal))
      missing.add(
        Math.floor(ordinal / WEB_SHELL_TURN_INDEX_PAGE_SIZE) *
          WEB_SHELL_TURN_INDEX_PAGE_SIZE,
      );
  }
  const missingPages = [...missing].join(',');
  const focusRow = Math.max(
    start,
    Math.min(findRow(focus ?? count - 1), end - 1),
  );
  useEffect(() => {
    if (!missingPages) return;
    let current = true;
    setFailed(false);
    void Promise.all(
      missingPages
        .split(',')
        .map((ordinal) => store.loadOrdinal(Number(ordinal))),
    ).catch(() => {
      if (current) setFailed(true);
    });
    return () => {
      current = false;
    };
  }, [missingPages, store, retry]);

  useLayoutEffect(() => {
    const focused = focusedButton.current;
    const rowReplaced = focused && !focused.isConnected;
    const restoreFocus =
      previousChapterRows.current !== chapterRows &&
      rowReplaced &&
      document.activeElement === document.body;
    previousChapterRows.current = chapterRows;
    if (rowReplaced) focusedButton.current = undefined;
    if (!pendingFocus.current && !restoreFocus) return;
    const button = viewport.current?.querySelector<HTMLButtonElement>(
      `[data-turn-rail-row="${focusRow}"] button`,
    );
    if (button) {
      button.focus({ preventScroll: true });
      pendingFocus.current = false;
    }
  }, [chapterRows, focusRow, start, end]);

  return (
    <TooltipProvider disableHoverableContent>
      <nav
        ref={rail}
        aria-label={t('timeline.sessionTimeline')}
        className="pointer-events-none flex h-full min-h-0 w-full shrink-0 flex-col justify-center px-[min(12px,25%)] py-4 text-muted-foreground"
        data-global-turn-navigation
      >
        <span className="sr-only">
          {t('timeline.sessionTimeline')} · {count}
        </span>
        <span className="sr-only" aria-live="polite">
          {bookmarkAnnouncement}
        </span>
        {/* Allow hover ticks to expand past the gutter without covering message hit targets. */}
        <div
          ref={viewport}
          className="-me-8 min-h-0 overflow-y-auto overscroll-contain [scrollbar-width:none]! [&::-webkit-scrollbar]:hidden"
          style={{ height: Math.min(contentHeight, MAX_RAIL_HEIGHT) }}
          onScroll={(event) => setTop(event.currentTarget.scrollTop)}
        >
          <ol
            className="relative my-0 me-8 ms-0 list-none p-0"
            style={{ height: contentHeight }}
          >
            {Array.from({ length: end - start }, (_, index) => {
              const row = start + index;
              const itemHeight = rowHeight(row);
              const { ordinal, chapter } = chapterRows?.[row] ?? {
                ordinal: row,
              };
              const entry = entries.get(ordinal);
              const bookmark = bookmarkedByOrdinal.get(ordinal);
              const isBookmarked = !chapter && bookmark !== undefined;
              const turnId = entry?.turnId ?? bookmark?.turnId;
              const label =
                entry?.label ??
                bookmark?.label ??
                state.provisionalTurns[ordinal - state.totalTurns]?.label;
              const title = [
                t('timeline.turnPrefix', { index: ordinal + 1 }),
                isBookmarked ? t('timeline.bookmarked') : undefined,
                label,
              ]
                .filter(Boolean)
                .join(' · ');
              const isCurrent = ordinal === currentOrdinal;
              const inRange =
                follow !== undefined &&
                (chapter?.endExclusive ?? ordinal + 1) > follow.start &&
                ordinal <= follow.end;
              const buttonProps: ComponentProps<'button'> = {
                type: 'button',
                className: `${timelineStyles.sessionTimelineButton} pointer-events-auto ${inRange ? timelineStyles.sessionTimelineButtonInRange : ''} ${isCurrent ? timelineStyles.sessionTimelineButtonCurrent : ''}`,
                style: { top: 0, width: '100%', height: itemHeight },
                'aria-current': isCurrent ? 'location' : undefined,
                tabIndex: focusRow === row ? 0 : -1,
                onFocus: (event) => {
                  focusedButton.current = event.currentTarget;
                  setFocus(ordinal);
                },
                onBlur: (event) => {
                  if (event.currentTarget.isConnected)
                    focusedButton.current = undefined;
                },
                onKeyDown: (event) => {
                  const pageOffset =
                    Math.max(1, Math.floor(height / ROW_HEIGHT)) * ROW_HEIGHT;
                  const pageTarget = (direction: -1 | 1) => {
                    const target = rowAtOffset(
                      chapterRows,
                      rowTop(row) + direction * pageOffset,
                    );
                    return target === row ? row + direction : target;
                  };
                  const next =
                    event.key === 'Home'
                      ? 0
                      : event.key === 'End'
                        ? rowCount - 1
                        : event.key === 'ArrowDown'
                          ? row + 1
                          : event.key === 'ArrowUp'
                            ? row - 1
                            : event.key === 'PageDown'
                              ? pageTarget(1)
                              : event.key === 'PageUp'
                                ? pageTarget(-1)
                                : undefined;
                  if (next === undefined) return;
                  event.preventDefault();
                  const target = Math.max(0, Math.min(rowCount - 1, next));
                  const element = viewport.current!;
                  revealRow(
                    element,
                    rowTop(target),
                    rowHeight(target),
                    height,
                    maxScroll,
                  );
                  setTop(element.scrollTop);
                  const targetOrdinal =
                    chapterRows?.[target]?.ordinal ?? target;
                  if (focus === targetOrdinal) return;
                  pendingFocus.current = true;
                  setFocus(targetOrdinal);
                },
              };
              return (
                <li
                  key={
                    chapter
                      ? `chapter-${state.sessionId}-${chapter.firstTurnId}-${chapter.lastTurnId}`
                      : ordinal
                  }
                  aria-posinset={row + 1}
                  aria-setsize={rowCount}
                  data-turn-rail-row={row}
                  data-in-current-range={inRange || undefined}
                  className={`${timelineStyles.sessionTimelineItem} start-0 end-0`}
                  style={{
                    position: 'absolute',
                    top: rowTop(row),
                    height: itemHeight,
                  }}
                >
                  {chapter ? (
                    <TurnChapterMarker
                      chapter={chapter}
                      entries={entries}
                      bookmarks={bookmarksByChapter.get(chapter)}
                      bookmarksSupported={state.bookmarksSupported}
                      suppressHover={suppressRailHover}
                      store={store}
                      triggerWidth={triggerWidth}
                      buttonProps={buttonProps}
                      onSelect={onSelect}
                      onToggleBookmark={
                        state.bookmarksSupported
                          ? (targetTurnId, fallback, scope) =>
                              handleToggleBookmark(
                                targetTurnId,
                                fallback,
                                scope,
                              )
                          : undefined
                      }
                    />
                  ) : (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button
                          {...buttonProps}
                          aria-label={title}
                          data-turn-ordinal={ordinal}
                          data-turn-bookmarked={isBookmarked || undefined}
                          onClick={() => onSelect(ordinal)}
                          onKeyDown={(event) => {
                            if (
                              state.bookmarksSupported &&
                              turnId &&
                              !event.repeat &&
                              !event.ctrlKey &&
                              !event.metaKey &&
                              !event.altKey &&
                              (event.key === 'b' || event.key === 'B')
                            ) {
                              event.preventDefault();
                              handleToggleBookmark(
                                turnId,
                                {
                                  ordinal,
                                  label,
                                  timestamp:
                                    entry?.timestamp ?? bookmark?.timestamp,
                                },
                                event.currentTarget,
                                ordinal,
                              );
                              return;
                            }
                            buttonProps.onKeyDown?.(event);
                          }}
                        >
                          {isBookmarked ? (
                            <span
                              className={bookmarkStyles.tickBookmarkedWrap}
                              aria-hidden="true"
                            >
                              <span className={bookmarkStyles.tickBookmarked} />
                              <span className={bookmarkStyles.bookmarkDot} />
                            </span>
                          ) : (
                            <span
                              className={timelineStyles.sessionTimelineTick}
                              aria-hidden="true"
                            />
                          )}
                        </button>
                      </TooltipTrigger>
                      {!suppressRailHover && (
                        <TooltipContent
                          side={isRtl ? 'left' : 'right'}
                          sideOffset={36 - triggerWidth}
                          collisionPadding={12}
                          className={`${timelineStyles.sessionTimelinePreview} !animate-none max-w-none ring-0 [&_[data-slot=tooltip-arrow]]:hidden!`}
                        >
                          {isBookmarked ? (
                            <span className="flex items-start gap-1.5">
                              <BookmarkIcon
                                width={12}
                                height={12}
                                fill="currentColor"
                                className={`${bookmarkStyles.bookmarkIcon} mt-0.5 shrink-0`}
                                aria-hidden="true"
                              />
                              <span className="line-clamp-2 text-sm font-semibold">
                                {label ??
                                  t('timeline.turnPrefix', {
                                    index: ordinal + 1,
                                  })}
                              </span>
                            </span>
                          ) : (
                            <span className="line-clamp-2 text-sm font-semibold">
                              {label ??
                                t('timeline.turnPrefix', {
                                  index: ordinal + 1,
                                })}
                            </span>
                          )}
                          {entry?.detail && (
                            <span className="line-clamp-3 text-[13px] leading-relaxed text-muted-foreground">
                              {entry.detail}
                            </span>
                          )}
                        </TooltipContent>
                      )}
                    </Tooltip>
                  )}
                </li>
              );
            })}
          </ol>
        </div>
        {bookmarks.length > 0 ? (
          <div className={bookmarkStyles.railActions}>
            {action}
            <TurnBookmarksPopover
              bookmarks={bookmarks}
              chapters={state.chapters}
              store={store}
              standaloneAction={!action}
              onOpenChange={setBookmarksOpen}
              onSelect={onSelect}
              onRemoveBookmark={
                state.bookmarksSupported
                  ? (turnId, scope) =>
                      handleToggleBookmark(turnId, undefined, scope)
                  : undefined
              }
            />
          </div>
        ) : (
          action
        )}
        {failed && (
          <Button
            variant="ghost"
            size="sm"
            className="pointer-events-auto"
            onClick={() => setRetry((value) => value + 1)}
          >
            {t('history.retry')}
          </Button>
        )}
      </nav>
    </TooltipProvider>
  );
}
