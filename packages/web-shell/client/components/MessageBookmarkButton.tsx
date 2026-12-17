/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createContext, useContext, type ReactNode } from 'react';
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

const TurnBookmarksContext = createContext<
  MessageListTurnBookmarks | undefined
>(undefined);

export function TurnBookmarksProvider({
  value,
  children,
}: {
  value?: MessageListTurnBookmarks;
  children: ReactNode;
}) {
  return (
    <TurnBookmarksContext.Provider value={value}>
      {children}
    </TurnBookmarksContext.Provider>
  );
}

export function useMessageBookmarkAction(
  message: Message,
  enabled: boolean,
): ReactNode {
  const turnBookmarks = useContext(TurnBookmarksContext);
  if (!enabled || !turnBookmarks || message.role !== 'user') return null;
  const turnId = turnBookmarks.resolveTurnId(message);
  if (!turnId) return null;
  return (
    <MessageBookmarkButton
      bookmarked={turnBookmarks.bookmarkedTurnIds.has(turnId)}
      onToggleBookmark={(target) =>
        turnBookmarks.onToggle(turnId, message, target)
      }
    />
  );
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
