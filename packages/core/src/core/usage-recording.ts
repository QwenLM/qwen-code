/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { GenerateContentResponseUsageMetadata } from '@google/genai';
import { createDebugLogger } from '../utils/debugLogger.js';

const debugLogger = createDebugLogger('QWEN_CODE_USAGE');

/**
 * Defensive coercion for API-reported token counts.
 *
 * Hostile providers (broken upstream, OpenAI-compat proxy returning
 * `null`/`NaN`, misconfigured override) can yield non-finite or negative
 * token counts on `usageMetadata`. This function coerces the four fields that
 * feed the compaction gate, its cache-hit telemetry, or OTel spans —
 * `promptTokenCount`, `totalTokenCount`, `candidatesTokenCount`, and
 * `cachedContentTokenCount`. Letting hostile values
 * flow into the compaction gate arithmetic is catastrophic:
 *
 * - `lastPromptTokenCount + NaN >= hard` is always false → hard-rescue is
 *   silently disabled, eventually OOMing the V8 heap.
 * - `Infinity >= hard` is always true → hard-rescue fires on every send.
 *
 * Coercing unknown / negative / non-finite to `0` keeps the gate well-defined
 * and is a no-op for any provider returning sane values.
 *
 * `Number.isFinite(-1)` is `true`, so the explicit `>= 0` check is required
 * in addition to `isFinite`.
 */
export function coerceUsageCount(value: unknown, field?: string): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return value;
  }
  if (value != null && field) {
    debugLogger.warn(
      `coerceUsageCount: hostile ${field}=${String(value)}, coercing to 0`,
    );
  }
  return 0;
}

/**
 * Persisted usage keeps an unreported side absent so replay can mark it
 * missing; the 0-coercion is for live counters and hostile values only.
 */
export function recordedUsageTokens(
  raw: GenerateContentResponseUsageMetadata | undefined,
  coerced:
    | {
        promptTokenCount: number;
        totalTokenCount: number;
        candidatesTokenCount: number;
        cachedContentTokenCount: number;
        thoughtsTokenCount: number;
      }
    | undefined,
): GenerateContentResponseUsageMetadata | undefined {
  if (!raw || !coerced) return raw;
  return {
    ...raw,
    ...(raw.promptTokenCount != null
      ? { promptTokenCount: coerced.promptTokenCount }
      : {}),
    ...(raw.totalTokenCount != null
      ? { totalTokenCount: coerced.totalTokenCount }
      : {}),
    ...(raw.candidatesTokenCount != null
      ? { candidatesTokenCount: coerced.candidatesTokenCount }
      : {}),
    ...(raw.cachedContentTokenCount != null
      ? { cachedContentTokenCount: coerced.cachedContentTokenCount }
      : {}),
    ...(raw.thoughtsTokenCount != null
      ? { thoughtsTokenCount: coerced.thoughtsTokenCount }
      : {}),
  };
}
