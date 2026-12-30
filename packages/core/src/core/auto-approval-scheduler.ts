/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AutoApprovalReviews } from '../permissions/auto-approval.js';
import { uiTelemetryService } from '../telemetry/uiTelemetry.js';

export function createAutoApprovalReviews(
  notify: () => void,
  getSessionId?: () => string | undefined,
): AutoApprovalReviews {
  return new AutoApprovalReviews(
    notify,
    (request, snapshot, sessionId) => {
      if (sessionId) {
        uiTelemetryService.recordAutoApproval(
          sessionId,
          request.callId,
          snapshot,
        );
      }
    },
    getSessionId,
  );
}
