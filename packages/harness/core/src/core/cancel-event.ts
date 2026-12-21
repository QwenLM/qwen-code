/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type CancelOrigin = 'user' | 'programmatic';

export type CancelSource =
  | 'esc'
  | 'ctrl_c'
  | 'sigint'
  | 'headless_interrupt'
  | 'sdk_interrupt'
  | 'acp_cancel'
  | 'remote_interrupt'
  | 'send_now'
  | 'session_shutdown'
  | 'unknown';

export interface CancelReportParams extends Record<string, unknown> {
  task_id: string;
  prompt_id?: string;
  cancel_origin: CancelOrigin;
  cancel_source: CancelSource;
}
