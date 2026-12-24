import {
  canAdoptReplyQuotes,
  formatReplyQuoteBodyAsBlockquote,
  isSameReplyQuote,
  MAX_REPLY_QUOTES_PER_MESSAGE,
  parseReplyQuotesFromMessage,
  type ReplyQuote,
} from '../utils/reply-quote';

export interface QueuedPromptQuoteSource {
  text: string;
  quotes: readonly ReplyQuote[];
}

export interface QueuedPromptQuotePlan {
  acceptedQuotes: readonly ReplyQuote[];
  overflowPrefix: string;
  restoredText: string;
}

export function parseQueuedPromptQuotes(
  prompts: readonly { text: string }[],
): ReplyQuote[] {
  return prompts.flatMap(
    (prompt) => parseReplyQuotesFromMessage(prompt.text).quotes,
  );
}

export function canAdoptQueuedPromptQuotes(
  existing: readonly ReplyQuote[],
  prompts: readonly { text: string }[],
): boolean {
  return canAdoptReplyQuotes(existing, parseQueuedPromptQuotes(prompts));
}

export function planQueuedPromptQuoteRestore<T extends QueuedPromptQuoteSource>(
  entries: readonly T[],
  existingQuotes: readonly ReplyQuote[] | undefined,
): Array<T & QueuedPromptQuotePlan> {
  const claimedQuotes = existingQuotes ? [...existingQuotes] : undefined;
  return entries.map((entry) => {
    if (!claimedQuotes || entry.quotes.length === 0) {
      return {
        ...entry,
        acceptedQuotes: entry.quotes,
        overflowPrefix: '',
        restoredText: entry.text,
      };
    }
    const acceptedQuotes: ReplyQuote[] = [];
    const overflowQuotes: ReplyQuote[] = [];
    for (const quote of entry.quotes) {
      if (claimedQuotes.some((existing) => isSameReplyQuote(existing, quote))) {
        continue;
      }
      if (claimedQuotes.length >= MAX_REPLY_QUOTES_PER_MESSAGE) {
        overflowQuotes.push(quote);
        continue;
      }
      claimedQuotes.push(quote);
      acceptedQuotes.push(quote);
    }
    const overflowPrefix =
      overflowQuotes.length > 0
        ? `${overflowQuotes
            .map((quote) => formatReplyQuoteBodyAsBlockquote(quote.text))
            .join('\n\n')}\n\n`
        : '';
    return {
      ...entry,
      acceptedQuotes,
      overflowPrefix,
      restoredText: `${overflowPrefix}${entry.text}`,
    };
  });
}

export interface QueuedPromptQuoteEditor {
  restoreReplyQuotes?(quotes: readonly ReplyQuote[]): void;
  addReplyQuote?(quote: ReplyQuote): void;
}

export function applyRestoredPromptQuotes(
  editor: QueuedPromptQuoteEditor,
  planned: readonly { acceptedQuotes: readonly ReplyQuote[] }[],
): void {
  for (const { acceptedQuotes } of planned) {
    if (acceptedQuotes.length === 0) continue;
    if (editor.restoreReplyQuotes) {
      editor.restoreReplyQuotes(acceptedQuotes);
    } else {
      for (const quote of acceptedQuotes) editor.addReplyQuote?.(quote);
    }
  }
}
