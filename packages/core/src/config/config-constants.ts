/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const DEFAULT_TRUNCATE_TOOL_OUTPUT_THRESHOLD = 25_000;
export const DEFAULT_TRUNCATE_TOOL_OUTPUT_LINES = 1000;
/**
 * Per-message budget (chars) for the combined model-facing output of one
 * batch of tool calls. When a batch's total output exceeds this, the largest
 * results are offloaded to disk (with a recoverable pointer). `<= 0` disables.
 */
export const DEFAULT_TOOL_OUTPUT_BATCH_BUDGET = 200_000;

/** Backstop for `model.maxToolCallsPerTurn` when it is not set. */
export const DEFAULT_MAX_TOOL_CALLS_PER_TURN = 1000;

export function isValidAdvisorMaxUses(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

export function parseVisionModelSetting(setting: string | undefined):
  | {
      selector: string;
      baseUrl?: string;
    }
  | undefined {
  if (!setting) return undefined;
  const nullIdx = setting.indexOf('\0');
  if (nullIdx < 0) return { selector: setting };
  const selector = setting.slice(0, nullIdx);
  if (!selector) return undefined;
  return {
    selector,
    baseUrl: setting.slice(nullIdx + 1) || undefined,
  };
}
