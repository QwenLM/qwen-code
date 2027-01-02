/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const DEFAULT_TOOL_RESULTS_TOTAL_CHARS_THRESHOLD = 500_000;

/**
 * Context window baseline (256K tokens) up to which the default cumulative
 * tool-result char threshold stays at 500,000 chars. Larger windows scale
 * linearly up to `MAX_DEFAULT_TOOL_RESULTS_TOTAL_CHARS_THRESHOLD` so 1M-window
 * models do not thrash microcompaction at ~20% context utilization while still
 * triggering well ahead of full auto-compaction.
 */
export const DEFAULT_TOOL_RESULTS_SCALING_BASE_TOKENS = 262_144;
export const MAX_DEFAULT_TOOL_RESULTS_TOTAL_CHARS_THRESHOLD = 2_000_000;

export function resolveDefaultToolResultsTotalCharsThreshold(
  contextWindowTokens?: number,
): number {
  if (
    contextWindowTokens === undefined ||
    !Number.isFinite(contextWindowTokens) ||
    contextWindowTokens <= DEFAULT_TOOL_RESULTS_SCALING_BASE_TOKENS
  ) {
    return DEFAULT_TOOL_RESULTS_TOTAL_CHARS_THRESHOLD;
  }
  const scaled = Math.round(
    (DEFAULT_TOOL_RESULTS_TOTAL_CHARS_THRESHOLD * contextWindowTokens) /
      DEFAULT_TOOL_RESULTS_SCALING_BASE_TOKENS,
  );
  return Math.min(
    MAX_DEFAULT_TOOL_RESULTS_TOTAL_CHARS_THRESHOLD,
    Math.max(DEFAULT_TOOL_RESULTS_TOTAL_CHARS_THRESHOLD, scaled),
  );
}
