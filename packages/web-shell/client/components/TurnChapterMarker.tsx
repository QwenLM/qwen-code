/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState, type ComponentProps } from 'react';
import type {
  DaemonSessionTurnChapter,
  DaemonSessionTurnIndexEntry,
} from '@qwen-code/sdk/daemon';
import type { DaemonHistoryNavigationStore } from '../daemon/session/turn-navigation-store';
import { WEB_SHELL_TURN_INDEX_PAGE_SIZE } from '../constants/sessions';
import { useI18n } from '../i18n';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover';
import styles from './MessageList.module.css';

export function TurnChapterMarker({
  chapter,
  entries,
  store,
  triggerWidth = 0,
  buttonProps,
  onSelect,
}: {
  chapter: DaemonSessionTurnChapter;
  entries: ReadonlyMap<number, DaemonSessionTurnIndexEntry>;
  store: DaemonHistoryNavigationStore;
  triggerWidth?: number;
  buttonProps: ComponentProps<'button'>;
  onSelect: (ordinal: number) => void;
}) {
  const { t, language, isRtl } = useI18n();
  const [open, setOpen] = useState(false);
  const [chapterTitle, setChapterTitle] = useState<{
    revision: number;
    title: string;
  }>();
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
  const closePreview = () => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setOpen(false), 180);
  };
  const select = (ordinal: number) => {
    setOpen(false);
    onSelect(ordinal);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          {...buttonProps}
          aria-label={[title ?? heading, range, turnCount]
            .filter(Boolean)
            .join(' · ')}
          data-turn-chapter={chapter.firstTurnId}
          onPointerEnter={(event) => {
            if (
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
            <span className={styles.sessionTimelineChapterBar} />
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
          <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-xs font-medium tabular-nums text-muted-foreground">
            {turnCount}
          </span>
        </div>
        <ul className="-mx-2 my-0 max-h-56 list-none space-y-0.5 overflow-y-auto p-0 pt-2">
          {Array.from({ length: count }, (_, index) => {
            const ordinal = chapter.start + index;
            const entry = entries.get(ordinal);
            const timestamp = Date.parse(entry?.timestamp ?? '');
            return (
              <li key={ordinal}>
                <button
                  type="button"
                  data-chapter-turn-ordinal={ordinal}
                  className="flex w-full min-w-0 items-center gap-2.5 rounded-md px-2 py-1.5 text-start text-[13px] transition-colors hover:bg-muted focus-visible:bg-muted focus-visible:outline-none"
                  onClick={() => select(ordinal)}
                >
                  {Number.isFinite(timestamp) && (
                    <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                      {time.format(timestamp)}
                    </span>
                  )}
                  <span className="truncate">
                    {entry?.label ??
                      t('timeline.turnPrefix', { index: ordinal + 1 })}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      </PopoverContent>
    </Popover>
  );
}
