/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  PermissionRequestHookOutput,
  PreToolUseHookOutput,
  type HookOutput,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import { semanticInputDigest } from './hosted-hook-session.js';
import { HOSTED_SKILL_APPROVAL_REFUSAL } from './hosted-skill-catalog.js';

export function physicalToolStatus(
  response: Record<string, unknown> | undefined,
): 'success' | 'error' | 'cancelled' {
  if (response?.['executionStatus'] !== undefined)
    return response['executionStatus'] === 'success'
      ? 'success'
      : response['executionStatus'] === 'cancelled'
        ? 'cancelled'
        : 'error';
  return response?.['error'] ? 'error' : 'success';
}

/**
 * Why a PreToolUse output refuses its call, if it does: a stop, block or
 * deny, or an ask about a Skill, which has no approval to answer it.
 */
export function preToolUseRefusal(
  output: HookOutput | undefined,
  skill: boolean,
): string | undefined {
  const parsed = output && new PreToolUseHookOutput(output);
  const permission = parsed?.getPermissionDecision();
  if (
    parsed?.shouldStopExecution() ||
    parsed?.isBlockingDecision() ||
    permission === 'deny'
  )
    return (
      (permission === 'deny' && parsed?.getPermissionDecisionReason()) ||
      parsed?.getEffectiveReason() ||
      'PreToolUse Hook denied the call.'
    );
  return skill && permission === 'ask'
    ? HOSTED_SKILL_APPROVAL_REFUSAL
    : undefined;
}

/**
 * The replacement a saved PreToolUse output made to its call's input, by the
 * rules execution applied: an output that refuses the call replaces nothing,
 * and only an object can replace the input.
 */
export function preToolUseReplacement(
  output: HookOutput | undefined,
  skill: boolean,
): Record<string, unknown> | undefined {
  const input = output?.hookSpecificOutput?.['updatedInput'];
  return preToolUseRefusal(output, skill) !== undefined ||
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input)
    ? undefined
    : (input as Record<string, unknown>);
}

/**
 * What a PermissionRequest output decides about the input PreToolUse left:
 * a stop, block or deny refuses the call, and only an allow may replace the
 * whole input — with a JSON object, or the call is refused. Only the user can
 * answer a question or approve a public plan exit, so an allow decides nothing
 * about either.
 */
export function permissionRequestDecision(
  output: HookOutput | undefined,
  humanOnly = false,
): {
  refusal?: string;
  allowed?: boolean;
  input?: Record<string, unknown>;
} {
  const parsed = output && new PermissionRequestHookOutput(output);
  const decision = parsed?.getPermissionDecision();
  if (
    parsed?.shouldStopExecution() ||
    parsed?.isBlockingDecision() ||
    decision?.behavior === 'deny'
  )
    return { refusal: 'PermissionRequest Hook denied the call.' };
  if (humanOnly || decision?.behavior !== 'allow') return {};
  const input = parsed!.getUpdatedToolInput();
  return input === null
    ? {
        refusal:
          'PermissionRequest Hook allowed the call with an updatedInput that is not a JSON object, so the call did not run.',
      }
    : { allowed: true, input };
}

export interface RecordedToolHook {
  input: Record<string, unknown>;
  refusedInputDigest?: string;
  toolInputOrder?: unknown;
  output?: HookOutput;
}

/** Whether a saved Hook plan was made for these event fields. */
export function recordedFor(
  recorded: RecordedToolHook,
  fields: Record<string, unknown>,
): boolean {
  return (
    (recorded.refusedInputDigest ?? semanticInputDigest(recorded.input)) ===
    semanticInputDigest(fields)
  );
}
