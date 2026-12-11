/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { GenerateContentResponse } from '@google/genai';
import { getToolCallPreparations } from './tool-call-preparation.js';

// The recovery attempt can roll back streamed tool calls. Keep those chunks
// and their successors private until the continuation commits.
export function createRecoveryChunkBuffer() {
  const values: GenerateContentResponse[] = [];
  return {
    values,
    clear() {
      values.length = 0;
    },
    defer(chunk: GenerateContentResponse): boolean {
      if (
        !values.length &&
        !chunk.functionCalls?.length &&
        !getToolCallPreparations(chunk).length
      ) {
        return false;
      }
      values.push(chunk);
      return true;
    },
  };
}

export function truncatedRecoveryChunk(): GenerateContentResponse {
  return {
    candidates: [
      { content: { role: 'model', parts: [] }, finishReason: 'MAX_TOKENS' },
    ],
  } as unknown as GenerateContentResponse;
}
