/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AutoApprovalSnapshot } from '../permissions/auto-approval.js';
import type {
  CancelledToolCall,
  ErroredToolCall,
  ExecutingToolCall,
  ScheduledToolCall,
  SuccessfulToolCall,
  ValidatingToolCall,
  WaitingToolCall,
} from './coreToolScheduler.js';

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
