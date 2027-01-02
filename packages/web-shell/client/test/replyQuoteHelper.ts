/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createReplyQuote, type ReplyQuote } from '../utils/reply-quote';

export function replyQuote(messageId: string, text: string): ReplyQuote {
  return createReplyQuote({ messageId, text })!;
}
