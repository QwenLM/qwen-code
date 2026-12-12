/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type TaskTrigger =
  | 'user_prompt'
  | 'continuation'
  | 'scheduled'
  | 'subagent'
  | 'workflow'
  | 'unknown';

export interface InputPromptReportParams extends Record<string, unknown> {
  task_id: string;
  previous_task_id?: string;
  prompt_id: string;
  user_message_id: string;
  prompt_index: number;
  prompt_length: number;
  /** Raw human prompt text, carried the same way the retired prompt log did. */
  prompt_text?: string;
  is_negative: boolean;
  is_keep_going: boolean;
  is_wakeup: boolean;
  classifier_version: string;
  /**
   * End-state of the previous main-loop user-prompt turn in the same session,
   * from the turn epilogue store. Absent on the first turn and after
   * cross-process resume.
   */
  previous_turn_terminal_reason?: string;
  previous_turn_business_state?: 'complete' | 'error' | 'abort';
  previous_turn_had_denial?: boolean;
  previous_turn_denied_tools?: string[];
  seconds_since_previous_turn_end?: number;
}
