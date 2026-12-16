/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BRAND_EVENT_PREFIX } from '../config/brand.js';

export const EVENT_NAMES = {
  CLI_STARTED: `${BRAND_EVENT_PREFIX}cli_started`,
  CLI_ENDED: `${BRAND_EVENT_PREFIX}cli_ended`,
  CLI_EXIT_STARTED: `${BRAND_EVENT_PREFIX}cli_exit_started`,
  CLI_FIRST_RUN: `${BRAND_EVENT_PREFIX}cli_first_run`,
  CLI_CRASH: `${BRAND_EVENT_PREFIX}cli_crash`,
  CLI_ERROR: `${BRAND_EVENT_PREFIX}cli_error`,
  PREVIOUS_SESSION_UNCLEAN_EXIT_DETECTED: `${BRAND_EVENT_PREFIX}previous_session_unclean_exit_detected`,
  STARTUP_SUMMARY: `${BRAND_EVENT_PREFIX}startup_summary`,
  CRON_TASK_LIFECYCLE: `${BRAND_EVENT_PREFIX}cron_task_lifecycle`,
  TASK_ENDED: `${BRAND_EVENT_PREFIX}task_ended`,
  INPUT_PROMPT: `${BRAND_EVENT_PREFIX}input_prompt`,
  CANCEL: `${BRAND_EVENT_PREFIX}cancel`,
  CONVERSATION_REWIND: `${BRAND_EVENT_PREFIX}conversation_rewind`,
  LOOP_ITERATION: `${BRAND_EVENT_PREFIX}loop_iteration`,
  TOOL_INVOKED: `${BRAND_EVENT_PREFIX}tool_invoked`,
  TOOL_LIFECYCLE: `${BRAND_EVENT_PREFIX}tool_lifecycle`,
  TOOL_OUTPUT_TRUNCATED: `${BRAND_EVENT_PREFIX}tool_output_truncated`,
  PDF_READ: `${BRAND_EVENT_PREFIX}pdf_read`,
  CODE_MODE_SCRIPT: `${BRAND_EVENT_PREFIX}code_mode_script`,
  CODE_MODE_GUARD_REJECTED: `${BRAND_EVENT_PREFIX}code_mode_guard_rejected`,
  WORKFLOW_RUN_STATE_CHANGED: `${BRAND_EVENT_PREFIX}workflow_run_state_changed`,
  TURN_STARTED: `${BRAND_EVENT_PREFIX}turn_started`,
  TURN_FINISHED: `${BRAND_EVENT_PREFIX}turn_finished`,
  SLASH_COMMAND_ATTEMPTED: `${BRAND_EVENT_PREFIX}slash_command_attempted`,
  SLASH_COMMAND_INVOKED: `${BRAND_EVENT_PREFIX}slash_command_invoked`,
  COMPACTION_EVENT: `${BRAND_EVENT_PREFIX}compaction_event`,
  COMPACTION_REQUEST_TRACE: `${BRAND_EVENT_PREFIX}compaction_request_trace`,
  COMPACTION_RETRY: `${BRAND_EVENT_PREFIX}compaction_retry`,
  POST_COMPACTION_TURN: `${BRAND_EVENT_PREFIX}post_compaction_turn`,
  CONTEXT_WINDOW_EXCEEDED: `${BRAND_EVENT_PREFIX}context_window_exceeded`,
  PLAN_MODE_CHANGED: `${BRAND_EVENT_PREFIX}plan_mode_changed`,
  PLAN_REVIEW_DECISION: `${BRAND_EVENT_PREFIX}plan_review_decision`,
  PLAN_PERMISSION_MODE_DURATION: `${BRAND_EVENT_PREFIX}plan_permission_mode_duration`,
  EFFECTIVE_CONFIG_SNAPSHOT: `${BRAND_EVENT_PREFIX}effective_config_snapshot`,
  CONFIG_CHANGED: `${BRAND_EVENT_PREFIX}config_changed`,
  PERMISSION_MODE_CHANGED: `${BRAND_EVENT_PREFIX}permission_mode_changed`,
  DOOM_LOOP_PROMPTED: `${BRAND_EVENT_PREFIX}doom_loop_prompted`,
  SECURITY_SCAN_EXECUTION: `${BRAND_EVENT_PREFIX}security_scan_execution`,
  NEXT_ACTION_SUGGESTION: `${BRAND_EVENT_PREFIX}next_action_suggestion`,
  SUBAGENT_FINISHED: `${BRAND_EVENT_PREFIX}subagent_finished`,
  AGENT_START: `${BRAND_EVENT_PREFIX}agent_start`,
  SKILL_ACTIVATED: `${BRAND_EVENT_PREFIX}skill_activated`,
  PERMISSION_DECISION: `${BRAND_EVENT_PREFIX}permission_decision`,
} as const;
