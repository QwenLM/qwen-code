/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SystemPrompt } from '../prompts/types.js';
import type {
  ModelStreamMessage,
  ModelStreamTool,
} from '../provider/modelStreamRequest.js';
import { estimateTextTokens } from '../utils/tokenCalculation.js';
import {
  estimateMessages,
  estimateRequestBlockTokens,
} from '../utils/request-token-count.js';
import type { TokenCounter } from './types.js';

export type { TokenCounter };

export const heuristicTokenCounter: TokenCounter = {
  countText(text: string): number {
    return estimateTextTokens(text);
  },

  countSystemPrompt(blocks: SystemPrompt): number {
    return blocks.reduce(
      (sum, block) => sum + estimateRequestBlockTokens(block),
      0,
    );
  },

  countToolSchema(schema: ModelStreamTool): number {
    return estimateTextTokens(JSON.stringify(schema));
  },

  countProjectedMessages(messages: readonly ModelStreamMessage[]): number {
    return estimateMessages(messages);
  },
};
