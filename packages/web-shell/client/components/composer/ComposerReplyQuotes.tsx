/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { QuoteIcon, XIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import {
  formatReplyQuotePreview,
  type ReplyQuote,
} from '../../utils/reply-quote';
import styles from './ComposerReplyQuotes.module.css';

interface ComposerReplyQuotesProps {
  quotes: readonly ReplyQuote[];
  isMobile?: boolean;
  disabled?: boolean;
  onLocate?: (quote: ReplyQuote) => void;
  onRemove?: (index: number) => void;
}

export function ComposerReplyQuotes({
  quotes,
  isMobile = false,
  disabled = false,
  onLocate,
  onRemove,
}: ComposerReplyQuotesProps) {
  const { t } = useI18n();
  if (quotes.length === 0) return null;

  return (
    <div className={styles.replyQuotes} data-web-shell-composer-quotes="">
      {quotes.map((quote, index) => {
        const preview = formatReplyQuotePreview(quote.text, 64);
        return (
          <span
            key={`${quote.messageId}:${index}`}
            className={
              isMobile
                ? `${styles.replyQuoteChip} ${styles.replyQuoteChipMobile}`
                : styles.replyQuoteChip
            }
            data-reply-quote-chip=""
          >
            <button
              type="button"
              className={styles.replyQuoteChipMain}
              onClick={() => onLocate?.(quote)}
              title={quote.text}
              aria-label={t('replyQuote.jumpToSource', { preview })}
            >
              <QuoteIcon
                size={11}
                strokeWidth={1.75}
                className={styles.replyQuoteIcon}
                aria-hidden="true"
              />
              <span className={styles.replyQuotePreview}>{preview}</span>
            </button>
            <button
              type="button"
              className={styles.replyQuoteRemove}
              disabled={disabled}
              onClick={() => onRemove?.(index)}
              aria-label={t('replyQuote.remove')}
            >
              <XIcon size={11} aria-hidden="true" />
            </button>
          </span>
        );
      })}
    </div>
  );
}
