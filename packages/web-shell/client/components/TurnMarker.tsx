/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react';
import { BookmarkIcon } from 'lucide-react';
import { useI18n } from '../i18n';
import { Button } from './ui/button';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip';
import styles from './MessageList.module.css';
import bookmarkStyles from './TurnBookmarks.module.css';

const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const PATH_BREAK_RE = /:\/\/|[/\\]+/g;
const LONG_TOKEN_BREAK_RE =
  /:\/\/|[/\\]+|[_?&=]|:(?=\S)|(?<=[A-Za-z0-9_])\.(?=[A-Za-z_])/g;
const NON_CJK_RUN_RE =
  /([^\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+)/gu;
const LONG_TOKEN_MIN_LENGTH = 20;

function formatBreakablePreviewText(text: string): ReactNode {
  const nodes: ReactNode[] = [];
  let key = 0;
  let lastIndex = 0;

  const pushBreakable = (segment: string, pattern: RegExp) => {
    let segmentLast = 0;
    for (const match of segment.matchAll(pattern)) {
      const end = match.index + match[0].length;
      if (end >= segment.length) break;
      nodes.push(segment.slice(segmentLast, end));
      nodes.push(<wbr key={key++} />);
      segmentLast = end;
    }
    if (segmentLast < segment.length) {
      nodes.push(segment.slice(segmentLast));
    }
  };

  for (const match of text.matchAll(NON_CJK_RUN_RE)) {
    const start = match.index;
    const run = match[0];
    if (start > lastIndex) {
      nodes.push(text.slice(lastIndex, start));
    }
    // Straight quotes (UAX #14 class QU) glue onto a preceding CJK character,
    // causing Chromium to split a CJK word before the quote when a long
    // quoted token cannot fit on the same line.
    if (
      start > 0 &&
      CJK_CHAR_RE.test(text[start - 1]!) &&
      (run[0] === '"' || run[0] === "'") &&
      run.length > 1 &&
      /[A-Za-z0-9/\\.~_$-]/.test(run[1]!)
    ) {
      nodes.push(<wbr key={key++} />);
    }
    pushBreakable(
      run,
      run.length >= LONG_TOKEN_MIN_LENGTH ? LONG_TOKEN_BREAK_RE : PATH_BREAK_RE,
    );
    lastIndex = start + run.length;
  }

  if (lastIndex === 0) return text;
  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return key === 0 ? text : nodes;
}

export function TurnMarker({
  ordinal,
  label,
  detail,
  triggerWidth,
  bookmarked,
  buttonProps,
  onSelect,
  onToggleBookmark,
}: {
  ordinal: number;
  label: string;
  detail?: string;
  triggerWidth: number;
  bookmarked: boolean;
  buttonProps: ComponentProps<'button'>;
  onSelect: () => void;
  onToggleBookmark?: (button: HTMLButtonElement) => void;
}) {
  const { t, isRtl } = useI18n();
  const [open, setOpen] = useState(false);
  const activated = useRef(false);
  const pointerType = useRef<string>(undefined);
  const closeTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const bookmarkButton = useRef<HTMLButtonElement>(null);
  useEffect(() => () => clearTimeout(closeTimer.current), []);

  const side = isRtl ? 'left' : 'right';
  const sideOffset = 36 - triggerWidth;
  const labelContent = formatBreakablePreviewText(label);
  const detailContent = detail && (
    <span className="line-clamp-3 min-w-0 text-[13px] leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
      {formatBreakablePreviewText(detail)}
    </span>
  );
  const triggerProps = {
    ...buttonProps,
    'data-turn-ordinal': ordinal,
    'data-turn-bookmarked': bookmarked || undefined,
    children: bookmarked ? (
      <span className={bookmarkStyles.tickBookmarkedWrap} aria-hidden="true">
        <span className={bookmarkStyles.tickBookmarked} />
        <span className={bookmarkStyles.bookmarkDot} />
      </span>
    ) : (
      <span className={styles.sessionTimelineTick} aria-hidden="true" />
    ),
  };

  if (!onToggleBookmark) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <button {...triggerProps} onClick={onSelect} />
        </TooltipTrigger>
        <TooltipContent
          side={side}
          sideOffset={sideOffset}
          collisionPadding={12}
          className={`${styles.sessionTimelinePreview} !animate-none max-w-none ring-0 [&_[data-slot=tooltip-arrow]]:hidden!`}
        >
          <span className="line-clamp-2 min-w-0 text-sm font-semibold [overflow-wrap:anywhere]">
            {labelContent}
          </span>
          {detailContent}
        </TooltipContent>
      </Tooltip>
    );
  }

  const select = () => {
    setOpen(false);
    onSelect();
  };
  const closeAfterPointerLeave = () => {
    if (activated.current) return;
    clearTimeout(closeTimer.current);
    closeTimer.current = setTimeout(() => setOpen(false), 180);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          {...triggerProps}
          onPointerEnter={(event) => {
            if (event.pointerType !== 'mouse') return;
            clearTimeout(closeTimer.current);
            if (!open) activated.current = false;
            setOpen(true);
          }}
          onPointerLeave={closeAfterPointerLeave}
          onPointerDown={(event) => {
            pointerType.current = event.pointerType;
          }}
          onClick={(event) => {
            event.preventDefault();
            clearTimeout(closeTimer.current);
            const pointer = pointerType.current;
            pointerType.current = undefined;
            if (
              event.detail === 0 ||
              pointer === 'touch' ||
              pointer === 'pen'
            ) {
              activated.current = true;
              setOpen(true);
              bookmarkButton.current?.focus();
            } else {
              select();
            }
          }}
        />
      </PopoverTrigger>
      <PopoverContent
        side={side}
        sideOffset={sideOffset}
        collisionPadding={12}
        className={`${styles.sessionTimelinePreview} ${styles.turnBookmarkPreview} !animate-none max-w-none ring-0`}
        aria-label={label}
        onPointerEnter={() => clearTimeout(closeTimer.current)}
        onPointerLeave={closeAfterPointerLeave}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          if (activated.current) bookmarkButton.current?.focus();
        }}
        onCloseAutoFocus={(event) => {
          if (!activated.current) event.preventDefault();
        }}
      >
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            className="min-w-0 flex-1 rounded-sm text-start text-sm font-semibold focus-visible:outline-2 focus-visible:outline-ring"
            onClick={select}
          >
            <span className="line-clamp-2 [overflow-wrap:anywhere]">
              {labelContent}
            </span>
          </button>
          <Button
            ref={bookmarkButton}
            type="button"
            variant="ghost"
            size="icon-sm"
            className="-my-1 text-muted-foreground"
            aria-label={t('timeline.bookmarkToggle')}
            aria-pressed={bookmarked}
            onClick={(event) => onToggleBookmark(event.currentTarget)}
          >
            <BookmarkIcon
              fill={bookmarked ? 'currentColor' : 'none'}
              className={bookmarked ? bookmarkStyles.bookmarkIcon : undefined}
              aria-hidden="true"
            />
          </Button>
        </div>
        {detailContent}
      </PopoverContent>
    </Popover>
  );
}
