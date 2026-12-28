/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { outputLimitRecoverySkipReason } from './query-recovery.js';

export interface TaskEndedReportParams {
  task_id: string;
  /** Prompt slash-command invocation that dispatched this task, when present. */
  command_invocation_id?: string;
  terminal_reason: string;
  terminal_reason_detail?: string;
  abort_kind?: 'aborted_streaming' | 'aborted_tools';
  error_kind?: string;
  model_stop_reason?: string;
  business_state_final: 'complete' | 'error' | 'abort';
  loop_iteration_count: number;
  tool_call_count: number;
  tool_call_unique_count: number;
  duration_sec: number;
  total_input_tokens: number;
  total_output_tokens: number;
  total_cache_read_tokens: number;
  total_cache_write_tokens: number;
  model_request_count: number;
  thought_count: number;
  loop_detected: boolean;
  retry_count: number;
  output_limit_hit_count?: number;
  /** Last truncation decision; absent when recovery was eligible. */
  output_limit_skip_reason?: ReturnType<typeof outputLimitRecoverySkipReason>;
  output_limit_recovery_attempt_count?: number;
  output_limit_recovery_success_count?: number;
  output_limit_escalation_attempt_count?: number;
  hit_max_turns: boolean;
  compaction_count: number;
  approval_count: number;
  approval_rejected_count: number;
  /**
   * User prompts consumed from the mid-turn queue while this task ran. Only
   * plain human prompts count (synthetic teammate/peer/SDK inputs excluded).
   */
  steer_count?: number;
  /**
   * Line deltas of model-proposed diffs from file-write tools. Excludes edits
   * the user modified in the confirmation dialog and nested-agent edits.
   */
  lines_added?: number;
  lines_removed?: number;
  /** Distinct tool names whose calls were denied by permissions. */
  denied_tool_names?: string[];
  prompt_id?: string;
  tool_names?: string[];
  tool_success_count?: number;
  tool_error_count?: number;
  total_thinking_tokens?: number;
  duration_ms?: number;
  avg_ttft_ms?: number;
  model?: string;
  thinking_enabled?: boolean;
  is_subagent?: boolean;
  goal_id?: string;
  goal_active?: boolean;
  workflow_run_id?: string;
  workflow_execution_id?: string;
  workflow_agent_index?: number;
  workflow_phase_index?: number;
  workflow_attempt?: number;
  /**
   * Credits are read per model request and dropped by addAnthropicUsage when
   * usage is summed across requests, so the agent loop accumulates them
   * separately instead of reading them off the terminal usage.
   */
  total_credits?: number;
  total_original_credits?: number;
}

export function buildTaskEndedAttributes(
  params: TaskEndedReportParams,
): Record<string, unknown> {
  return { ...params, turn_count: params.loop_iteration_count };
}
