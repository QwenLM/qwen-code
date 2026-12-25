/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const VALIDATION_RETRY_LOOP_THRESHOLD = 3;

// NOTE: the `⚠` in this and the other RETRY LOOP directives below is part of
// an LLM-facing prompt directive (injected into the model prompt, not rendered
// in the TUI). The width-1 glyph rationale used elsewhere in this change does
// not apply here — these are not terminal strings to "fix" for column width.
/** Directive injected when a tool call repeatedly fails validation. */
export const RETRY_LOOP_STOP_DIRECTIVE =
  '\n\n⚠ RETRY LOOP DETECTED: This tool call has failed validation multiple times with the same error. ' +
  'STOP retrying the same approach. Re-examine the tool schema and parameter requirements, then try a ' +
  'fundamentally different approach. If you cannot resolve the validation error, explain the issue to the user ' +
  'instead of retrying.';

/** Directive injected when a truncated file-modifying call repeats. */
export const TRUNCATION_RETRY_LOOP_DIRECTIVE =
  '\n\n⚠ RETRY LOOP DETECTED: The same truncated file write has been rejected multiple times. ' +
  'STOP resending the same large content. Either split it into smaller write_file + incremental edit calls, ' +
  'or explain to the user that the content is too large to write safely in one call.';

/** Directive injected when an incomplete-args file-modifying call repeats. */
export const INCOMPLETE_ARGS_RETRY_LOOP_DIRECTIVE =
  '\n\n⚠ RETRY LOOP DETECTED: The same incomplete file write has been rejected multiple times. ' +
  'STOP resending the entire content in a single call. Write a skeleton first and fill in the rest with ' +
  'incremental edit calls, or explain to the user why the content cannot be written safely.';

/** Directive injected when a truncated structured_output call repeats. */
export const TRUNCATION_STRUCTURED_OUTPUT_RETRY_LOOP_DIRECTIVE =
  '\n\n⚠ RETRY LOOP DETECTED: The same truncated structured_output submission has been rejected multiple times. ' +
  'STOP resending the same large structured result. Return a smaller or simpler valid JSON result that fits ' +
  'within the output limit, or explain to the user why the complete result cannot fit.';

/** Directive injected when an incomplete-args structured_output call repeats. */
export const INCOMPLETE_ARGS_STRUCTURED_OUTPUT_RETRY_LOOP_DIRECTIVE =
  '\n\n⚠ RETRY LOOP DETECTED: The same incomplete structured_output submission has been rejected multiple times. ' +
  'STOP resending malformed arguments. Resend one complete structured_output call with the full validated JSON result.';
