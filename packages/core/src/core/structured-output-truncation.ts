/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ToolNames, canonicalToolName } from '../tools/tool-names.js';
import type { ToolCallRequestInfo } from './turn.js';
import {
  INCOMPLETE_ARGS_STRUCTURED_OUTPUT_RETRY_LOOP_DIRECTIVE,
  TRUNCATION_STRUCTURED_OUTPUT_RETRY_LOOP_DIRECTIVE,
} from './retry-loop-directives.js';

export interface StructuredOutputRejection {
  rejectionMessage: string;
  retryLoopDirective: string;
}

/** structured_output rejection when the output limit cut the response. */
export const TRUNCATION_STRUCTURED_OUTPUT_REJECTION =
  'Your previous response was truncated due to max_tokens limit, ' +
  'which produced incomplete structured_output arguments. ' +
  'The structured_output call has been rejected and was not accepted as a result. ' +
  'Retry with a complete structured result, and reduce its size if it cannot ' +
  'fit within the output limit.';

/** structured_output rejection when the output limit was *not* the cause. */
export const INCOMPLETE_ARGS_STRUCTURED_OUTPUT_REJECTION =
  "This structured_output call's arguments arrived incomplete, so the structured " +
  'result may be partial and was rejected. The response did not come close to ' +
  'the max_tokens limit, so this was malformed generation rather than truncation. ' +
  'Retry with one complete structured_output call.';

/** Rejection details for an incomplete structured_output submission. */
export function getStructuredOutputRejection(
  request: Pick<
    ToolCallRequestInfo,
    | 'name'
    | 'wasOutputTruncated'
    | 'hadIncompleteArguments'
    | 'hadCompleteArguments'
    | 'args'
  >,
): StructuredOutputRejection | undefined {
  if (canonicalToolName(request.name) !== ToolNames.STRUCTURED_OUTPUT) {
    return undefined;
  }
  const truncated = request.wasOutputTruncated === true;
  const args = request.args as Record<string, unknown> | null | undefined;
  const emptyArgs =
    args === null ||
    args === undefined ||
    (typeof args === 'object' && Object.keys(args).length === 0);
  const incomplete =
    request.hadIncompleteArguments === true ||
    (truncated && emptyArgs && request.hadCompleteArguments !== true);
  if (!incomplete) {
    return undefined;
  }
  return {
    rejectionMessage: truncated
      ? TRUNCATION_STRUCTURED_OUTPUT_REJECTION
      : INCOMPLETE_ARGS_STRUCTURED_OUTPUT_REJECTION,
    retryLoopDirective: truncated
      ? TRUNCATION_STRUCTURED_OUTPUT_RETRY_LOOP_DIRECTIVE
      : INCOMPLETE_ARGS_STRUCTURED_OUTPUT_RETRY_LOOP_DIRECTIVE,
  };
}
