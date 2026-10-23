/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface ChatCompressionSettings {
  /**
   * Estimated tokens for a single inline image / document part when
   * apportioning chars across history during compression size estimation.
   * Also used as the placeholder budget when stripping inline media
   * out of the side-query compaction prompt. Default 1600.
   * Env override: `QWEN_IMAGE_TOKEN_ESTIMATE`.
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
   * Chunked compaction. When a distinct `compactionModel` is configured and
   * the history to summarize is larger than this many (estimated) tokens, the
   * compaction model condenses it chunk by chunk — notes for each older chunk,
   * then one state snapshot from those notes plus a small verbatim tail of the
   * most recent turns — instead of one call over the whole history (or a
   * fallback to the main model when the history exceeds the compaction
   * model's window).
   * 0 disables it (default); values below 4000 are ignored.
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
