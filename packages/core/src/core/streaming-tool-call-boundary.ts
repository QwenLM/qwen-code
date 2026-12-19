/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { FunctionCall } from '@google/genai';

/**
 * Non-enumerable symbol marking a FunctionCall that came from an authoritative
 * per-call stream completion boundary (e.g. OpenAI Responses
 * `response.output_item.done`) with cleanly parsed object arguments.
 *
 * Non-enumerable so it stays invisible to JSON serialization, history storage,
 * deep-equality checks, and Object.keys. Rebuilders that clone FunctionCalls
 * (like normalizeModelToolCallIds) carry it explicitly via
 * {@link carryStreamingReadyMarker}.
 */
const STREAMING_TOOL_CALL_READY = Symbol('streamingToolCallReady');

type MarkedFunctionCall = FunctionCall & {
  [STREAMING_TOOL_CALL_READY]?: true;
};

export function markFunctionCallStreamingReady(
  functionCall: FunctionCall,
): void {
  Object.defineProperty(functionCall, STREAMING_TOOL_CALL_READY, {
    value: true,
    enumerable: false,
    configurable: true,
  });
}

export function isFunctionCallStreamingReady(
  functionCall: FunctionCall | undefined,
): boolean {
  return Boolean(
    functionCall &&
      (functionCall as MarkedFunctionCall)[STREAMING_TOOL_CALL_READY],
  );
}

export function carryStreamingReadyMarker(
  source: FunctionCall,
  target: FunctionCall,
): void {
  if (isFunctionCallStreamingReady(source)) {
    markFunctionCallStreamingReady(target);
  }
}
