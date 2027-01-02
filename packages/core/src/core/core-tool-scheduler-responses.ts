/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { DEFERRED_TOOL_CALL_REFUSAL_PREFIX } from '../tools/tool-call.js';
import type { ToolErrorType } from '../tools/tool-error.js';
import { ToolNames } from '../tools/tool-names.js';
import type { ToolArtifact, ToolResultDisplay } from '../tools/tools.js';
import type {
  ToolCallRequestInfo,
  ToolCallResponseInfo,
  ToolExecutionStatus,
} from './turn.js';

export type CoreToolCallResponseInfo = ToolCallResponseInfo & {
  executionStatus: ToolExecutionStatus;
};

export function getModelFacingToolName(request: ToolCallRequestInfo): string {
  return (
    (request as ToolCallRequestInfo & { modelFacingName?: string })
      .modelFacingName ?? request.name
  );
}

export function createErrorResponse(
  request: ToolCallRequestInfo,
  error: Error,
  errorType: ToolErrorType,
  executionStatus: ToolExecutionStatus,
  artifacts?: ToolArtifact[],
  resultDisplay?: ToolResultDisplay,
): CoreToolCallResponseInfo {
  const errorMessage =
    getModelFacingToolName(request) === ToolNames.TOOL_CALL &&
    executionStatus === 'not_started' &&
    !error.message.startsWith(DEFERRED_TOOL_CALL_REFUSAL_PREFIX)
      ? `${DEFERRED_TOOL_CALL_REFUSAL_PREFIX}${error.message}`
      : error.message;
  return {
    callId: request.callId,
    error,
    responseParts: [
      {
        functionResponse: {
          id: request.callId,
          name: getModelFacingToolName(request),
          response: { error: errorMessage },
        },
      },
    ],
    resultDisplay: resultDisplay ?? error.message,
    errorType,
    executionStatus,
    contentLength: errorMessage.length,
    ...(artifacts && artifacts.length > 0 ? { artifacts } : {}),
  };
}
