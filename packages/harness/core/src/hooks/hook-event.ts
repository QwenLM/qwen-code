/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import type { HookOutcome, HookType } from './types.js';

import { withActiveTaskId } from '../utils/active-task-id.js';

import { BUILTIN_SECURITY_SCAN_PLUGIN_ID } from '../tool-executor/tool-call-event.js';

export type HookTelemetryFailureKind =
  | 'spawn'
  | 'timeout'
  | 'cancelled'
  | 'schema'
  | 'nonzero_exit';

export class HookCallEvent {
  'event.name': string;
  'event.timestamp': string;
  hook_event_name: string;
  hook_type: HookType;
  hook_name: string;
  /** Config source of the hook (runtime/project/user/local/system/plugins/flag), 'unknown' when missing */
  hook_source: string;
  /** Unique ID for this single hook execution, used for dedup and drill-down */
  hook_invocation_id: string;
  hook_input: Record<string, unknown>;
  hook_output?: Record<string, unknown>;
  exit_code?: number;
  stdout?: string;
  stderr?: string;
  duration_ms: number;
  configured_timeout_ms?: number;
  success: boolean;
  error?: string;
  plugin_id?: string;
  execution_outcome: HookOutcome;
  failure_kind?: HookTelemetryFailureKind;
  /** Actual associated model attempt, when known (e.g. Stop); absent before inference. */
  request_id?: string;
  /** Root user-turn ID shared with model request telemetry, including subagents. */
  request_set_id?: string;
  prompt_id?: string;
  tool_call_id?: string;

  constructor(
    hookEventName: string,
    hookType: HookType,
    hookName: string,
    hookInput: Record<string, unknown>,
    durationMs: number,
    success: boolean,
    hookOutput?: Record<string, unknown>,
    exitCode?: number,
    stdout?: string,
    stderr?: string,
    error?: string,
    attribution?: {
      pluginId?: string;
      outcome?: HookOutcome;
      failureKind?: HookTelemetryFailureKind;
      requestId?: string;
      requestSetId?: string;
      promptId?: string;
      source?: string;
      configuredTimeoutMs?: number;
      toolCallId?: string;
    },
  ) {
    this['event.name'] = 'hook_call';
    this['event.timestamp'] = new Date().toISOString();
    this.hook_event_name = hookEventName;
    this.hook_type = hookType;
    this.hook_name = hookName;
    this.hook_source = attribution?.source ?? 'unknown';
    this.hook_invocation_id = randomUUID();
    this.hook_input = hookInput;
    this.hook_output = hookOutput;
    this.exit_code = exitCode;
    this.stdout = stdout;
    this.stderr = stderr;
    this.duration_ms = durationMs;
    this.configured_timeout_ms = attribution?.configuredTimeoutMs;
    this.success = success;
    this.error = error;
    this.plugin_id = attribution?.pluginId;
    this.execution_outcome =
      attribution?.outcome ?? (success ? 'success' : 'non_blocking_error');
    this.failure_kind =
      this.execution_outcome === 'success' ||
      this.execution_outcome === 'blocking'
        ? undefined
        : (attribution?.failureKind ??
          (exitCode !== undefined && exitCode !== 0
            ? 'nonzero_exit'
            : undefined));
    this.request_id = attribution?.requestId;
    this.request_set_id = attribution?.requestSetId;
    this.prompt_id = attribution?.promptId;
    this.tool_call_id = attribution?.toolCallId;
  }
}

/**
 * Reports the builtin security-scan plugin's hook executions.
 *
 * Only this plugin produces the `security_scan_execution` event from the hook
 * path; other hooks are covered by the legacy `hook_call` log event alone, so the
 * caller still owns that emission.
 */
export function buildSecurityHookExecutionAttributes(
  event: HookCallEvent,
): Record<string, unknown> | undefined {
  if (event.plugin_id !== BUILTIN_SECURITY_SCAN_PLUGIN_ID) return;

  const processStatus = getSecurityHookProcessStatus(event);
  return withActiveTaskId({
    prompt_id: event.prompt_id,
    plugin_id: event.plugin_id,
    security_mode:
      event.hook_event_name === 'PostToolUse'
        ? 'L1'
        : event.hook_event_name === 'SessionStart'
          ? 'initialization'
          : 'unknown',
    trigger_source:
      event.hook_event_name === 'PostToolUse'
        ? 'auto_post_tool_use'
        : event.hook_event_name === 'SessionStart'
          ? 'session_start'
          : 'hook',
    process_status: processStatus,
    execution_success: processStatus === 'success',
    execution_outcome: event.execution_outcome,
    failure_kind: event.failure_kind,
    duration_ms: event.duration_ms,
    exit_code: event.exit_code,
  });
}

export function getSecurityHookProcessStatus(event: HookCallEvent): string {
  if (
    event.execution_outcome === 'success' ||
    event.execution_outcome === 'blocking'
  ) {
    return 'success';
  }
  if (event.failure_kind === 'timeout') return 'timeout';
  if (
    event.execution_outcome === 'cancelled' ||
    event.failure_kind === 'cancelled'
  ) {
    return 'cancelled';
  }
  if (event.failure_kind === 'spawn') return 'spawn_error';
  if (event.exit_code !== undefined && event.exit_code !== 0) {
    return 'non_zero_exit';
  }
  return event.success ? 'success' : 'error';
}
