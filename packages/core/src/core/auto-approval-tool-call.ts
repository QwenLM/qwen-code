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
import type {
  CancelledToolCall,
  ErroredToolCall,
  ExecutingToolCall,
  ScheduledToolCall,
  SuccessfulToolCall,
  ValidatingToolCall,
  WaitingToolCall,
} from './coreToolScheduler.js';

export function createSchedulerAutoApprovalReviews(
  notify: () => void,
  getSessionId: () => string | undefined,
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

export type WithAutoApproval<T> = T & {
  autoApproval?: AutoApprovalSnapshot;
};

export type ToolCall = WithAutoApproval<
  | ValidatingToolCall
  | ScheduledToolCall
  | ErroredToolCall
  | SuccessfulToolCall
  | ExecutingToolCall
  | CancelledToolCall
  | WaitingToolCall
>;

export type CompletedToolCall = Extract<
  ToolCall,
  { status: 'success' | 'cancelled' | 'error' }
>;
