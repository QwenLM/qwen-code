/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo, useState } from 'react';
import { BookmarkIcon, XIcon } from 'lucide-react';
import type {
  DaemonSessionTurnBookmark,
  DaemonSessionTurnChapter,
} from '@qwen-code/sdk/daemon';
import type { DaemonHistoryNavigationStore } from '../daemon/session/turn-navigation-store';
import { useI18n } from '../i18n';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover';
import styles from './MessageList.module.css';
import bookmarkStyles from './TurnBookmarks.module.css';

interface BookmarkGroup {
  key: string;
  heading?: string;
  items: readonly DaemonSessionTurnBookmark[];
}

function formatChapterGroupHeading(
  chapter: DaemonSessionTurnChapter,
  cachedTitle: string | undefined,
  language: string,
  fallbackLabel: string,
): string {
  const first = Date.parse(chapter.startTime ?? '');
  const last = Date.parse(chapter.endTime ?? '');
  const dateFormatter = new Intl.DateTimeFormat(language, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });
  const timeFormatter = new Intl.DateTimeFormat(language, {
    hour: 'numeric',
    minute: '2-digit',
  });
  const dateHeading = Number.isFinite(first)
    ? dateFormatter.format(first)
    : undefined;
  const startTime = Number.isFinite(first)
    ? timeFormatter.format(first)
    : undefined;
  const endTime = Number.isFinite(last)
    ? timeFormatter.format(last)
    : undefined;
  const range =
    startTime && endTime && startTime !== endTime
      ? `${startTime} – ${endTime}`
      : startTime;
  if (cachedTitle) {
    return [dateHeading, cachedTitle].filter(Boolean).join(' · ');
  }
  return [dateHeading ?? fallbackLabel, range].filter(Boolean).join(' · ');
}

export function TurnBookmarksPopover({
  bookmarks,
  chapters,
  store,
  compact = false,
  standaloneAction = false,
  onOpenChange,
  onSelect,
  onRemoveBookmark,
}: {
  bookmarks: readonly DaemonSessionTurnBookmark[];
  chapters?: readonly DaemonSessionTurnChapter[];
  store: Pick<DaemonHistoryNavigationStore, 'getCachedChapterTitle'>;
  compact?: boolean;
  standaloneAction?: boolean;
  onOpenChange?: (open: boolean) => void;
  onSelect: (ordinal: number) => void;
  onRemoveBookmark?: (turnId: string, scope?: Element | null) => void;
}) {
  const { t, language, isRtl } = useI18n();
  const [open, setOpen] = useState(false);
  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    onOpenChange?.(nextOpen);
  };

  const timeFormatter = useMemo(
    () =>
      new Intl.DateTimeFormat(language, {
        hour: 'numeric',
        minute: '2-digit',
      }),
    [language],
  );

  const groups = useMemo<readonly BookmarkGroup[]>(() => {
    if (!open) return [];
    if (!chapters || chapters.length < 2) {
      return [{ key: 'all', items: bookmarks }];
    }
    const grouped: BookmarkGroup[] = [];
    const matched = new Set<string>();
    for (const chapter of chapters) {
      const items = bookmarks.filter(
        (bookmark) =>
          bookmark.ordinal >= chapter.start &&
          bookmark.ordinal < chapter.endExclusive,
      );
      if (items.length === 0) continue;
      for (const item of items) matched.add(item.turnId);
      grouped.push({
        key: `${chapter.firstTurnId}-${chapter.lastTurnId}`,
        heading: formatChapterGroupHeading(
          chapter,
          store.getCachedChapterTitle(chapter.firstTurnId, chapter.lastTurnId),
          language,
          t('timeline.chapter'),
        ),
        items,
      });
    }
    const trailing = bookmarks.filter(
      (bookmark) => !matched.has(bookmark.turnId),
    );
    if (trailing.length > 0) {
      if (grouped.length > 0) {
        const last = grouped[grouped.length - 1]!;
        grouped[grouped.length - 1] = {
          ...last,
          items: [...last.items, ...trailing],
        };
      } else {
        grouped.push({ key: 'all', items: trailing });
      }
    }
    return grouped;
  }, [bookmarks, chapters, language, open, store, t]);

  if (bookmarks.length === 0) return null;

  const badge = bookmarks.length > 99 ? '99+' : String(bookmarks.length);
  const triggerLabel = t('timeline.bookmarksCount', {
    count: bookmarks.length,
  });

  const handleSelect = (ordinal: number) => {
    handleOpenChange(false);
    onSelect(ordinal);
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={`${bookmarkStyles.bookmarkAction}${
            compact ? ` ${bookmarkStyles.bookmarkActionCompact}` : ''
          }${
            !compact && standaloneAction
              ? ` ${bookmarkStyles.bookmarkActionOnly}`
              : ''
          }`}
          data-turn-bookmarks-trigger
          aria-label={triggerLabel}
          title={triggerLabel}
        >
          <BookmarkIcon
            width={compact ? 16 : 14}
            height={compact ? 16 : 14}
            fill="currentColor"
            strokeWidth={1.8}
            aria-hidden="true"
          />
          <span
            className={bookmarkStyles.bookmarkActionBadge}
            aria-hidden="true"
          >
            {badge}
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent
        side={compact ? 'bottom' : isRtl ? 'left' : 'right'}
        align={compact ? 'end' : 'end'}
        sideOffset={compact ? 6 : 21}
        collisionPadding={12}
        className={`${styles.sessionTimelineChapterPreview} max-w-none ring-0`}
        aria-label={t('timeline.bookmarks')}
        data-turn-bookmarks-popover
      >
        <div className="flex items-center justify-between gap-2 border-b border-border/60 pb-2.5">
          <div className="flex min-w-0 items-center gap-1.5 text-sm font-semibold leading-snug">
            <BookmarkIcon
              width={14}
              height={14}
              fill="currentColor"
              className={`${bookmarkStyles.bookmarkIcon} shrink-0`}
              aria-hidden="true"
            />
            <span className="truncate">{t('timeline.bookmarks')}</span>
          </div>
          <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-xs font-medium tabular-nums text-muted-foreground">
            {bookmarks.length}
          </span>
        </div>
        <div className="-mx-2 mt-2 max-h-72 space-y-2.5 overflow-y-auto px-0">
          {groups.map((group) => (
            <div key={group.key}>
              {group.heading && (
                <div className="truncate px-2 pb-1 text-xs font-medium text-muted-foreground">
                  {group.heading}
                </div>
              )}
              <ul className="my-0 list-none space-y-0.5 p-0">
                {group.items.map((bookmark) => {
                  const timestamp = Date.parse(bookmark.timestamp ?? '');
                  return (
                    <li
                      key={bookmark.turnId}
                      className="group flex items-center gap-1 rounded-md transition-colors hover:bg-muted focus-within:bg-muted"
                    >
                      <button
                        type="button"
                        data-bookmark-turn-ordinal={bookmark.ordinal}
                        className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-start text-[13px] focus-visible:outline-none"
                        onClick={() => handleSelect(bookmark.ordinal)}
                      >
                        <BookmarkIcon
                          width={12}
                          height={12}
                          fill="currentColor"
                          className={`${bookmarkStyles.bookmarkIcon} shrink-0`}
                          aria-hidden="true"
                        />
                        <span className="min-w-0 flex-1 truncate">
                          {bookmark.label ||
                            t('timeline.turnPrefix', {
                              index: bookmark.ordinal + 1,
                            })}
                        </span>
                        {Number.isFinite(timestamp) && (
                          <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                            {timeFormatter.format(timestamp)}
                          </span>
                        )}
                      </button>
                      {onRemoveBookmark && (
                        <button
                          type="button"
                          data-bookmark-remove-turn={bookmark.turnId}
                          aria-label={t('timeline.removeBookmark')}
                          title={t('timeline.removeBookmark')}
                          className="me-1 shrink-0 rounded p-1 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-80 group-focus-within:opacity-80 hover:!opacity-100 hover:text-foreground focus-visible:!opacity-100 focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:opacity-80"
                          onClick={(event) => {
                            event.stopPropagation();
                            onRemoveBookmark(
                              bookmark.turnId,
                              event.currentTarget,
                            );
                          }}
                        >
                          <XIcon width={13} height={13} aria-hidden="true" />
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}
