/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BookmarkIcon } from 'lucide-react';
import type { Message } from '../adapters/types';
import { useI18n } from '../i18n';
import styles from './MessageBookmarkButton.module.css';

export interface MessageListTurnBookmarks {
  bookmarkedTurnIds: ReadonlySet<string>;
  resolveTurnId: (message: Message) => string | undefined;
  onToggle: (
    turnId: string,
    message: Message,
    target?: HTMLElement | null,
  ) => void;
}

export interface MessageBookmarkButtonProps {
  bookmarked?: boolean;
  onToggleBookmark?: (target?: HTMLElement | null) => void;
}

export function MessageBookmarkButton({
  bookmarked = false,
  onToggleBookmark,
}: MessageBookmarkButtonProps) {
  const { t } = useI18n();
  if (!onToggleBookmark) return null;
  const title = t(
    bookmarked ? 'timeline.removeBookmark' : 'timeline.addBookmark',
  );
  return (
    <button
      type="button"
      className={
        bookmarked
          ? `${styles.bookmarkButton} ${styles.bookmarkButtonActive}`
          : styles.bookmarkButton
      }
      title={title}
      aria-label={title}
      aria-pressed={bookmarked}
      data-message-bookmark-toggle
      data-bookmarked={bookmarked || undefined}
      onClick={(event) => onToggleBookmark(event.currentTarget)}
    >
      <BookmarkIcon
        fill={bookmarked ? 'currentColor' : 'none'}
        strokeWidth={1.7}
        aria-hidden="true"
      />
    </button>
  );
}
