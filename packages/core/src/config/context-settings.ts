/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface ChatCompressionSettings {
  /**
   * Flat token estimate for a binary part whose bytes do not resolve to image
   * dimensions; at the default 1600 a parseable static image is priced by
   * resolution instead, and any other value overrides that for every binary
   * part. Also the placeholder budget when stripping inline media out of the
   * side-query compaction prompt. Env override: `QWEN_IMAGE_TOKEN_ESTIMATE`.
   */
  imageTokenEstimate?: number;
  /**
   * Number of most-recently-touched files whose current content is
   * restored (embedded or referenced) after auto-compaction. Default 5.
   * Env override: `QWEN_COMPACT_MAX_RECENT_FILES`.
   */
  maxRecentFilesToRetain?: number;
  /**
   * Number of most-recent images (tool screenshots / user pastes)
   * restored after auto-compaction. Default 3.
   * Env override: `QWEN_COMPACT_MAX_RECENT_IMAGES`.
   */
  maxRecentImagesToRetain?: number;
  /**
   * When true, auto-compaction also fires once the number of
   * tool-returned images accumulated in history reaches
   * `screenshotTriggerThreshold`, independent of token usage. Aimed at
   * computer-use sessions where frequent screenshots dilute model
   * attention without necessarily exceeding the token budget. Default true.
   * Env override: `QWEN_COMPACT_SCREENSHOT_TRIGGER` (`1`/`true`/`0`/`false`).
   */
  enableScreenshotTrigger?: boolean;
  /**
   * Tool-returned image count at or above which the screenshot trigger
   * fires (only when `enableScreenshotTrigger`). Default 20.
   * Env override: `QWEN_COMPACT_SCREENSHOT_THRESHOLD`.
   */
  screenshotTriggerThreshold?: number;
  /**
   * Inline image count at or above which historical image payloads are
   * replaced with text references and only recent images are reattached.
   * Below this threshold images stay in-place untouched. Default 20.
   * Env override: `QWEN_IMAGE_PAYLOAD_THRESHOLD`.
   */
  imagePayloadThreshold?: number;
  /**
   * Staged (chunked) compaction. When a one-pass compression request would
   * not fit the receiving model's window (the main model, or a distinct
   * `compactionModel` too small for the history), the history is condensed
   * in stages instead of being truncated: notes for each chunk of whole
   * turns, then one state snapshot from those notes plus a small verbatim
   * tail of the most recent turns. This sets the chunk size in estimated
   * tokens: 0 (default) = half the window, at most 100K; -1 = off.
   * Env override: `QWEN_COMPACT_CHUNK_TOKENS`.
   */
  chunkTokens?: number;
}

/**
 * Settings for clearing stale or oversized tool-result context.
 * Threshold values of -1 mean "never clear" (disabled).
 */
export interface ClearContextOnIdleSettings {
  /** Minutes idle before clearing old tool results. Default 60. Use -1 to disable. */
  toolResultsThresholdMinutes?: number;
  /** Number of most-recent tool results to preserve. Default 5. */
  toolResultsNumToKeep?: number;
  /**
   * Total compactable tool result output chars before clearing old results.
   * Default 500000. Use -1 to disable.
   */
  toolResultsTotalCharsThreshold?: number;
}
