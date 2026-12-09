/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AutoModeClassifierTelemetry } from './permission-modes/auto/classifier.js';

import { withActiveTaskId } from '../utils/active-task-id.js';

export interface PermissionModeChangedReportParams
  extends Record<string, unknown> {
  from_mode: string;
  to_mode: string;
  trigger: string;
  persisted: boolean;
  setting_scope?: string;
  task_id?: string;
  config_snapshot_id?: string;
  /**
   * Circumstance of the change as one JSON object, built by buildModeChangeContext.
   *
   * A string rather than an object: the field is registered JSON_STRING, and passing an object
   * here would be stringified by the attribute normaliser with no guarantee about key order.
   */
  mode_change_context?: string;
}

export type PermissionVerdict = 'allow' | 'deny' | 'ask' | 'pass';

export type PermissionCheckSource = 'initial' | 'force_decision';

export type PermissionDecisionParty = 'hook' | 'prompt' | 'recheck' | 'none';

export type PermissionDecisionOption = 'allow' | 'deny' | 'abort' | 'pass';

export type PermissionHookPhase = 'serial' | 'race';

export interface PermissionDecisionReportParams {
  /**
   * Omitted rather than blank when the check ran outside a task, so the ambient
   * id can fill it and analysis never sees an empty bucket.
   */
  task_id?: string;
  prompt_id?: string;
  tool_call_id: string;
  parent_tool_call_id?: string;
  /**
   * Which run of the pipeline this is for the tool call.
   *
   * A recheck or a hook retry judges the same tool_call_id again, so the id alone
   * cannot tell two judgements apart.
   */
  permission_check_seq: number;
  permission_check_source: PermissionCheckSource;
  tool_name: string;
  tool_origin: string;
  mcp_server_name?: string;
  /** Scrubbed Bash command identifier (name + known subcommand, no args/paths). Shell tool only. */
  bash_command_name?: string;
  permission_mode?: string;
  /**
   * The mode in effect when the answer was produced.
   *
   * Differs from `permission_mode` when the user switches mode while a dialog is
   * open, which is the case the recheck exists for. Group by this one when asking
   * how a mode behaves.
   */
  permission_mode_at_decision?: string;
  model?: string;

  /** allow / deny, or unresolved when a prompt was never answered. */
  permission_final_verdict: string;
  /**
   * Which node produced the answer: hook / rule / toolcheck / mode / ask_handler /
   * pipeline.
   *
   * `ask_handler`, not `ask`: `ask` is also a verdict, and a stage can return it
   * without the handler ever running.
   */
  permission_decided_by: string;
  permission_decision_point?: string;
  permission_total_latency_ms: number;
  permission_stage_count: number;
  /** The stage trace. Registered as JSON_STRING, so an array is serialized here. */
  permission_stages_json: unknown;

  /** The auto-mode classifier's conclusion, when the mode stage consulted it. */
  auto_classifier_outcome?: string;
  auto_review_policy_version?: string;
  auto_review_risk?: 'true' | 'false' | 'missing';
  auto_review_gate_reason?: string;
  auto_review_rule_id?: string;
  /** Route of the latest tool check; absent when it bypassed the classifier. */
  auto_classifier_route?: AutoModeClassifierTelemetry['route'];
  /** Why that check switched from JEV to the original LLM classifier. */
  auto_classifier_fallback_reason?: AutoModeClassifierTelemetry['fallbackReason'];

  /** Authorization headline, absent when the check never reached the ask stage. */
  ask_handler_kind?: string;
  /**
   * Which channel served the prompt: tui_dialog / named_tool / stdio_control /
   * sdk_callback / acp_request / none. Several channels share the interactive
   * handler, so `ask_handler_kind` alone cannot tell a person from a program;
   * `named_tool` is the check being delegated to a third-party permission server.
   */
  ask_prompt_channel?: string;
  ask_winner_party?: PermissionDecisionParty;
  ask_decision_option?: PermissionDecisionOption;
  ask_hook_phase?: PermissionHookPhase;
  ask_recheck_count?: number;
  ask_outcome?: string;
  ask_wait_latency_ms?: number;
  /**
   * How much of `ask_wait_latency_ms` passed before the user's first keypress. The deciding span is
   * the remainder; absent means nobody interacted, which is not the same as reacting instantly.
   */
  ask_idle_latency_ms?: number;
  ask_has_feedback?: boolean;
  ask_update_count?: number;
  /** AskUserQuestion: picked option position ("1".."N" / "other" / "notes_only"). No text. */
  ask_selected_option?: string;
  /** AskUserQuestion: whether the picked option was the recommended one. */
  ask_selected_is_recommended?: boolean;
}

export function buildPermissionDecisionAttributes(
  params: PermissionDecisionReportParams,
): Record<string, unknown> {
  return withActiveTaskId({ ...params });
}
