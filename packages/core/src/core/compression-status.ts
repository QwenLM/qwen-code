/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export enum CompressionStatus {
  /** The compression was successful */
  COMPRESSED = 1,

  /** The compression failed due to the compression inflating the token count */
  COMPRESSION_FAILED_INFLATED_TOKEN_COUNT,

  /** The compression failed due to an error counting tokens */
  COMPRESSION_FAILED_TOKEN_COUNT_ERROR,

  /** The compression failed due to receiving an empty or null summary */
  COMPRESSION_FAILED_EMPTY_SUMMARY,

  /** The compression was not necessary and no action was taken */
  NOOP,

  /**
   * The compression call produced a summary, but the output reached the
   * requested output budget — the fixed COMPACT_MAX_OUTPUT_TOKENS ceiling
   * or the window-clamped budget below it (issue #7960) — indicating
   * likely truncation. The summary
   * is dropped (newHistory=null) and the attempt is treated as a failure:
   * `isCompressionFailureStatus` returns true so it counts toward the
   * per-chat circuit breaker. Kept distinct from
   * `COMPRESSION_FAILED_EMPTY_SUMMARY` so telemetry can separate
   * prompt-quality failures (empty / nonsensical summary) from capacity
   * failures (output cap hit, may need a higher cap or finer-grained
   * splitter). (R5.2)
   */
  COMPRESSION_FAILED_OUTPUT_TRUNCATED,

  /**
   * The compression side-query failed before producing a summary. Kept
   * distinct from empty summaries so callers can tell API/provider failures
   * apart from model output quality failures.
   */
  COMPRESSION_FAILED_API_ERROR,

  /**
   * The compression request could not leave the summary a usable output
   * budget in the receiving model's window, even after its text was
   * truncated (#9455).
   * Either it was refused before it was sent, or the provider rejected it for
   * context length and no smaller request could be built, or the one retry
   * was rejected for context length too.
   */
  COMPRESSION_FAILED_INPUT_TOO_LARGE,
}
