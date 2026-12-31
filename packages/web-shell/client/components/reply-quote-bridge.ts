/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createContext, useCallback, useContext, useEffect } from 'react';
import type { ConversationSearchMatch } from '../daemon/session/turn-navigation-store';
import {
  buildReplyQuoteSearchMatch,
  type ReplyQuote,
} from '../utils/reply-quote';

export interface ReplyQuoteScrollHandle {
  scrollToMessage: (
    messageId: string,
    callId?: string,
    searchMatch?: ConversationSearchMatch,
    records?: readonly string[],
  ) => boolean;
}

export interface SideTaskQuoteSelection {
  messageId: string;
  answer: string;
}

export interface SideTaskQuoteSelectionContextValue {
  toggle: (quote: SideTaskQuoteSelection) => void;
  subscribe: (listener: () => void) => () => void;
  isSelected: (messageId: string) => boolean;
}

export type SideTaskQuoteResult = 'inserted' | 'command' | 'unavailable';

export const SideTaskQuoteContext = createContext<
  ((answer: string) => SideTaskQuoteResult) | undefined
>(undefined);

export const SideTaskQuoteSelectionContext = createContext<
  SideTaskQuoteSelectionContextValue | undefined
>(undefined);

export interface ReplyQuoteBridgeValue {
  onQuoteReply?: (quote: ReplyQuote) => void;
  onLocateReplyQuote?: (quote: ReplyQuote) => void;
  registerScrollHandle?: (handle: ReplyQuoteScrollHandle | null) => void;
}

export const ReplyQuoteBridgeContext = createContext<
  ReplyQuoteBridgeValue | undefined
>(undefined);

export function useReplyQuoteMessageListBridge(
  onQuoteReplyProp: ((quote: ReplyQuote) => void) | undefined,
  onLocateReplyQuoteProp: ((quote: ReplyQuote) => void) | undefined,
  scrollToMessage: ReplyQuoteScrollHandle['scrollToMessage'],
) {
  const bridge = useContext(ReplyQuoteBridgeContext);
  const registerScrollHandle = bridge?.registerScrollHandle;

  useEffect(() => {
    if (!registerScrollHandle) return;
    registerScrollHandle({ scrollToMessage });
    return () => registerScrollHandle(null);
  }, [registerScrollHandle, scrollToMessage]);

  const effectiveOnQuoteReply = onQuoteReplyProp ?? bridge?.onQuoteReply;
  const locateProp = onLocateReplyQuoteProp ?? bridge?.onLocateReplyQuote;

  const handleLocateReplyQuote = useCallback(
    (quote: ReplyQuote) => {
      if (locateProp) {
        locateProp(quote);
        return;
      }
      scrollToMessage(
        quote.messageId,
        undefined,
        buildReplyQuoteSearchMatch(quote),
        quote.recordId ? [quote.recordId] : undefined,
      );
    },
    [locateProp, scrollToMessage],
  );

  return { effectiveOnQuoteReply, handleLocateReplyQuote };
}
