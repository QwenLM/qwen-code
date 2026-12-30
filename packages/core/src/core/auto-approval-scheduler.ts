/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  AutoApprovalReviews,
  type AutoApprovalSnapshot,
} from '../permissions/auto-approval.js';
import { uiTelemetryService } from '../telemetry/uiTelemetry.js';
import type { ToolCallRequestInfo } from './turn.js';

export function createAutoApprovalReviews(
  notify: () => void,
  getSessionId: () => string | undefined,
): AutoApprovalReviews {
  return new AutoApprovalReviews(
    notify,
    (request, snapshot, sessionId) => {
      if (sessionId) {
        uiTelemetryService?.recordAutoApproval?.(
          sessionId,
          request.callId,
          snapshot,
        );
      }
    },
    getSessionId,
  );
}

export type AutoApprovalRequest = ToolCallRequestInfo;
export type { AutoApprovalSnapshot };
