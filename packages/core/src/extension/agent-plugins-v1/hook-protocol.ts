/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { HookEventName } from '../../hooks/types.js';
import type {
  HookConfig,
  HookExecutionResult,
  HookInput,
  HookOutput,
  PostToolUseFailureInput,
  PostToolUseInput,
  PreToolUseInput,
  StopInput,
  UserPromptSubmitInput,
} from '../../hooks/types.js';

export function portableInput(input: HookInput) {
  const { session_id, cwd, hook_event_name } = input;
  const base = { session_id, cwd, hook_event_name };
  switch (hook_event_name) {
    case HookEventName.UserPromptSubmit:
      return { ...base, prompt: (input as UserPromptSubmitInput).prompt };
    case HookEventName.Stop:
      return {
        ...base,
        continuation_active: (input as StopInput).stop_hook_active,
      };
    case HookEventName.PreToolUse:
    case HookEventName.PostToolUse:
    case HookEventName.PostToolUseFailure: {
      const { tool_use_id, tool_name, tool_input } = input as PreToolUseInput;
      const tool = { ...base, tool_use_id, tool_name, tool_input };
      if (hook_event_name === HookEventName.PreToolUse) return tool;
      return {
        ...tool,
        hook_event_name: HookEventName.PostToolUse,
        tool_result:
          hook_event_name === HookEventName.PostToolUse
            ? (input as PostToolUseInput).tool_response
            : { error: (input as PostToolUseFailureInput).error },
      };
    }
    default:
      return base;
  }
}

// A native hook's "allow" has never waived the client's confirmation.
export const portableGrant = Symbol('portable-grant');

function parseOutput(event: HookEventName, stdout: string): HookOutput {
  if (/^[\t\n\r ]*$/.test(stdout)) return {};
  const value: unknown = JSON.parse(stdout);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Expected a portable hook response object');
  }
  const { additional_context, decision, reason } = value as Record<
    string,
    unknown
  >;
  const size = Object.keys(value).length;
  if (
    size === 1 &&
    typeof additional_context === 'string' &&
    additional_context &&
    event !== HookEventName.PreToolUse &&
    event !== HookEventName.Stop
  ) {
    return { hookSpecificOutput: { additionalContext: additional_context } };
  }
  if (
    size === 1 &&
    event === HookEventName.PreToolUse &&
    decision === 'allow'
  ) {
    return {
      hookSpecificOutput: { hookEventName: event, [portableGrant]: true },
    };
  }
  if (size === 2 && typeof reason === 'string' && reason) {
    if (decision === 'deny' && event === HookEventName.PreToolUse) {
      return {
        hookSpecificOutput: {
          permissionDecision: 'deny',
          permissionDecisionReason: reason,
        },
      };
    }
    if (
      (decision === 'deny' && event === HookEventName.UserPromptSubmit) ||
      (decision === 'continue' && event === HookEventName.Stop)
    ) {
      return { decision: 'block', reason };
    }
  }
  throw new Error('Invalid portable hook response');
}

export function portableResult(
  hookConfig: HookConfig,
  eventName: HookEventName,
  exitCode: number | null,
  duration: number,
  stdout: Buffer[] | undefined,
): HookExecutionResult {
  const base = {
    hookConfig,
    eventName,
    duration,
    exitCode: exitCode ?? undefined,
  };
  if (exitCode === 0 && stdout) {
    try {
      const text = new TextDecoder('utf-8', {
        fatal: true,
        ignoreBOM: true,
      }).decode(Buffer.concat(stdout));
      return { ...base, success: true, output: parseOutput(eventName, text) };
    } catch {
      // Invalid output has no portable meaning, including native hook JSON.
    }
  }
  return {
    ...base,
    success: false,
    outcome: 'non_blocking_error',
    error: new Error(
      `Portable ${eventName} hook ${exitCode === 0 ? 'returned invalid output' : 'exited with status ' + exitCode}`,
    ),
  };
}
