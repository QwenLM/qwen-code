import type { MutableRefObject } from 'react';
import type { ReplyQuote } from '../utils/reply-quote';

export type ParkedHistoryQuotesRef = MutableRefObject<ReplyQuote[] | null>;

export function parkHistoryQuotes(
  ref: ParkedHistoryQuotesRef,
  shellMode: boolean,
  getQuotes: () => readonly ReplyQuote[],
): void {
  ref.current = shellMode ? null : [...getQuotes()];
}

export function clearParkedHistoryQuotes(ref: ParkedHistoryQuotesRef): void {
  ref.current = null;
}

export function restoreParkedHistoryQuotes(
  ref: ParkedHistoryQuotesRef,
  shellMode: boolean,
  replaceQuotes: (quotes: readonly ReplyQuote[]) => void,
): void {
  const quotes = ref.current;
  if (!quotes || shellMode) return;
  ref.current = null;
  replaceQuotes(quotes);
}
