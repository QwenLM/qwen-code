/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
} from 'react';
import { BookmarkIcon } from 'lucide-react';
import type {
  DaemonSessionTurnBookmark,
  DaemonSessionTurnChapter,
  DaemonSessionTurnIndexEntry,
} from '@qwen-code/sdk/daemon';
import type {
  DaemonHistoryNavigationStore,
  DaemonTurnBookmarkFallback,
} from '../daemon/session/turn-navigation-store';
import { WEB_SHELL_TURN_INDEX_PAGE_SIZE } from '../constants/sessions';
import { useI18n } from '../i18n';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover';
import styles from './MessageList.module.css';
import bookmarkStyles from './TurnBookmarks.module.css';

export function TurnChapterMarker({
  chapter,
  entries,
  bookmarks,
  bookmarksSupported = false,
  suppressHover = false,
  store,
  triggerWidth = 0,
  buttonProps,
  onSelect,
  onToggleBookmark,
}: {
  chapter: DaemonSessionTurnChapter;
  entries: ReadonlyMap<number, DaemonSessionTurnIndexEntry>;
  bookmarks?: readonly DaemonSessionTurnBookmark[];
  bookmarksSupported?: boolean;
  suppressHover?: boolean;
  store: DaemonHistoryNavigationStore;
  triggerWidth?: number;
  buttonProps: ComponentProps<'button'>;
  onSelect: (ordinal: number) => void;
  onToggleBookmark?: (
    turnId: string,
    fallback?: DaemonTurnBookmarkFallback,
    scope?: Element | null,
  ) => void;
}) {
  const { t, language, isRtl } = useI18n();
  const [open, setOpen] = useState(false);
  const [filterBookmarksOnly, setFilterBookmarksOnly] = useState(false);
  const [chapterTitle, setChapterTitle] = useState<{
    revision: number;
    title: string;
  }>();
  const bookmarkCount = bookmarks?.length ?? 0;
  const hasBookmarks = bookmarkCount > 0;
  const filterActive = filterBookmarksOnly && hasBookmarks;
  const bookmarkedByOrdinal = useMemo(
    () =>
      new Map(
        (bookmarks ?? []).map((bookmark) => [bookmark.ordinal, bookmark]),
      ),
    [bookmarks],
  );
  const revision = store.getViewportSnapshot().revision;
  const title =
    chapterTitle?.revision === revision ? chapterTitle.title : undefined;
  const { closed, firstTurnId, lastTurnId } = chapter;
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const openedByActivation = useRef(false);
  const pointerType = useRef<string>(undefined);
  const time = new Intl.DateTimeFormat(language, {
    hour: 'numeric',
    minute: '2-digit',
  });
  const date = new Intl.DateTimeFormat(language, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });
  const first = Date.parse(chapter.startTime ?? '');
  const last = Date.parse(chapter.endTime ?? '');
  const heading = Number.isFinite(first)
    ? date.format(first)
    : t('timeline.chapter');
  const startTime = Number.isFinite(first) ? time.format(first) : undefined;
  const endTime = Number.isFinite(last) ? time.format(last) : undefined;
  const range =
    startTime && endTime && startTime !== endTime
      ? `${startTime} – ${endTime}`
      : startTime;
  const count = chapter.endExclusive - chapter.start;
  const turnCount = t('timeline.chapterTurns', { count });
  const subtitle = [title ? heading : undefined, range]
    .filter(Boolean)
    .join(' · ');
  const missingPages = new Set<number>();
  if (open) {
    for (
      let ordinal = chapter.start;
      ordinal < chapter.endExclusive;
      ordinal++
    ) {
      if (!entries.has(ordinal))
        missingPages.add(
          Math.floor(ordinal / WEB_SHELL_TURN_INDEX_PAGE_SIZE) *
            WEB_SHELL_TURN_INDEX_PAGE_SIZE,
        );
    }
  }
  const missing = [...missingPages].join(',');
  useEffect(() => {
    if (!missing) return;
    void Promise.all(
      missing.split(',').map((ordinal) => store.loadOrdinal(Number(ordinal))),
    ).catch(() => {});
  }, [missing, store]);
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    if (!suppressHover || !open) return;
    clearTimeout(timer.current);
    openedByActivation.current = false;
    setOpen(false);
    setFilterBookmarksOnly(false);
  }, [suppressHover, open]);
  useEffect(() => {
    if (!open || !closed || title !== undefined) return;
    let current = true;
    const delay = setTimeout(() => {
      void store.getChapterTitle(firstTurnId, lastTurnId).then(
        (generated) => {
          if (current && generated)
            setChapterTitle({ revision, title: generated });
        },
        () => {},
      );
    }, 250);
    return () => {
      current = false;
      clearTimeout(delay);
    };
  }, [closed, firstTurnId, lastTurnId, open, revision, store, title]);

  const openPreview = (activated: boolean) => {
    clearTimeout(timer.current);
    openedByActivation.current = activated;
    setOpen(true);
  };
  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (!nextOpen) setFilterBookmarksOnly(false);
  };
  const closePreview = () => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => handleOpenChange(false), 180);
  };
  const select = (ordinal: number) => {
    handleOpenChange(false);
    onSelect(ordinal);
  };
  const buttonClassName = hasBookmarks
    ? `${buttonProps.className ?? ''} ${bookmarkStyles.chapterHasBookmark}`
    : buttonProps.className;
  const visibleOrdinals = filterActive
    ? (bookmarks ?? []).map((bookmark) => bookmark.ordinal)
    : Array.from({ length: count }, (_, index) => chapter.start + index);

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <button
          {...buttonProps}
          className={buttonClassName}
          aria-label={[
            title ?? heading,
            range,
            turnCount,
            hasBookmarks
              ? t('timeline.bookmarksCount', { count: bookmarkCount })
              : undefined,
          ]
            .filter(Boolean)
            .join(' · ')}
          data-turn-chapter={chapter.firstTurnId}
          data-chapter-has-bookmark={hasBookmarks || undefined}
          onPointerEnter={(event) => {
            if (
              !suppressHover &&
              event.pointerType === 'mouse' &&
              !(open && openedByActivation.current)
            )
              openPreview(false);
          }}
          onPointerLeave={() => {
            if (!openedByActivation.current) closePreview();
          }}
          onPointerDown={(event) => {
            pointerType.current = event.pointerType;
          }}
          onClick={(event) => {
            event.preventDefault();
            if (
              event.detail === 0 ||
              pointerType.current === 'touch' ||
              pointerType.current === 'pen'
            ) {
              openPreview(true);
            } else {
              select(chapter.start);
            }
            pointerType.current = undefined;
          }}
          onKeyDown={(event) => {
            if (
              event.key === (isRtl ? 'ArrowLeft' : 'ArrowRight') ||
              event.key === 'Enter' ||
              event.key === ' '
            ) {
              event.preventDefault();
              openPreview(true);
            } else buttonProps.onKeyDown?.(event);
          }}
        >
          <span className={styles.sessionTimelineChapter} aria-hidden="true">
            {hasBookmarks ? (
              <span className={bookmarkStyles.chapterBarRow}>
                <span
                  className={styles.sessionTimelineChapterBar}
                  data-chapter-primary-bar
                />
                <span className={bookmarkStyles.bookmarkDot} />
              </span>
            ) : (
              <span className={styles.sessionTimelineChapterBar} />
            )}
            <span className={styles.sessionTimelineChapterBar} />
            <span className={styles.sessionTimelineChapterBar} />
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent
        side={isRtl ? 'left' : 'right'}
        sideOffset={36 - triggerWidth}
        collisionPadding={12}
        className={`${styles.sessionTimelineChapterPreview} max-w-none ring-0`}
        aria-label={title ?? heading}
        data-turn-chapter-preview
        onPointerEnter={() => clearTimeout(timer.current)}
        onPointerLeave={() => {
          if (!openedByActivation.current) closePreview();
        }}
        onOpenAutoFocus={(event) => {
          if (!openedByActivation.current) event.preventDefault();
        }}
        onCloseAutoFocus={(event) => {
          if (!openedByActivation.current) event.preventDefault();
        }}
      >
        <div className="flex items-start justify-between gap-2 border-b border-border/60 pb-2.5">
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-semibold leading-snug">
              {title ?? heading}
            </div>
            {subtitle && (
              <div className="mt-0.5 truncate text-xs text-muted-foreground">
                {subtitle}
              </div>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {hasBookmarks && (
              <button
                type="button"
                data-chapter-bookmark-filter
                aria-pressed={filterActive}
                aria-label={
                  filterActive
                    ? t('timeline.showAllTurns')
                    : t('timeline.filterBookmarks')
                }
                title={
                  filterActive
                    ? t('timeline.showAllTurns')
                    : t('timeline.filterBookmarks')
                }
                className={bookmarkStyles.bookmarkFilterPill}
                onClick={(event) => {
                  event.stopPropagation();
                  setFilterBookmarksOnly((value) => !value);
                }}
              >
                <BookmarkIcon
                  width={11}
                  height={11}
                  fill="currentColor"
                  aria-hidden="true"
                />
                <span>{bookmarkCount}</span>
              </button>
            )}
            <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-xs font-medium tabular-nums text-muted-foreground">
              {turnCount}
            </span>
          </div>
        </div>
        <ul className="-mx-2 my-0 max-h-56 list-none space-y-0.5 overflow-y-auto p-0 pt-2">
          {visibleOrdinals.map((ordinal) => {
            const entry = entries.get(ordinal);
            const bookmark = bookmarkedByOrdinal.get(ordinal);
            const turnId = entry?.turnId ?? bookmark?.turnId;
            const label =
              entry?.label ??
              bookmark?.label ??
              t('timeline.turnPrefix', { index: ordinal + 1 });
            const timestampRaw = entry?.timestamp ?? bookmark?.timestamp;
            const timestamp = Date.parse(timestampRaw ?? '');
            const isBookmarked = bookmark !== undefined;
            return (
              <li
                key={ordinal}
                className="group flex items-center gap-1 rounded-md transition-colors hover:bg-muted focus-within:bg-muted"
              >
                <button
                  type="button"
                  data-chapter-turn-ordinal={ordinal}
                  className="flex min-w-0 flex-1 items-center gap-2.5 rounded-md px-2 py-1.5 text-start text-[13px] focus-visible:outline-none"
                  onClick={() => select(ordinal)}
                >
                  {Number.isFinite(timestamp) && (
                    <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                      {time.format(timestamp)}
                    </span>
                  )}
                  <span className="truncate">{label}</span>
                </button>
                {bookmarksSupported && onToggleBookmark && turnId && (
                  <button
                    type="button"
                    data-chapter-turn-bookmark-toggle={ordinal}
                    aria-pressed={isBookmarked}
                    aria-label={
                      isBookmarked
                        ? t('timeline.removeBookmark')
                        : t('timeline.addBookmark')
                    }
                    title={
                      isBookmarked
                        ? t('timeline.removeBookmark')
                        : t('timeline.addBookmark')
                    }
                    className={
                      isBookmarked
                        ? 'me-1 shrink-0 rounded p-1 opacity-100 transition-opacity focus-visible:outline-2 focus-visible:outline-ring'
                        : 'me-1 shrink-0 rounded p-1 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-70 group-focus-within:opacity-70 hover:!opacity-100 focus-visible:!opacity-100 focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:opacity-70'
                    }
                    onClick={(event) => {
                      event.stopPropagation();
                      onToggleBookmark(
                        turnId,
                        {
                          ordinal,
                          label,
                          ...(timestampRaw ? { timestamp: timestampRaw } : {}),
                        },
                        event.currentTarget,
                      );
                    }}
                  >
                    <BookmarkIcon
                      width={13}
                      height={13}
                      fill={isBookmarked ? 'currentColor' : 'none'}
                      className={
                        isBookmarked ? bookmarkStyles.bookmarkIcon : undefined
                      }
                      aria-hidden="true"
                    />
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      </PopoverContent>
    </Popover>
  );
}
