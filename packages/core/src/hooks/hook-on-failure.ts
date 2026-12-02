/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { HookEventName, HookPhase, HookType } from './types.js';
import type {
  HookConfig,
  HookExecutionResult,
  HookInput,
  HookOutput,
} from './types.js';

const ON_FAILURE_BLOCKING_EVENTS: ReadonlySet<HookEventName> = new Set([
  HookEventName.PreToolUse,
  HookEventName.PostToolUse,
  HookEventName.PostToolBatch,
  HookEventName.UserPromptSubmit,
  HookEventName.UserPromptExpansion,
  HookEventName.PreCompact,
  HookEventName.PermissionRequest,
  HookEventName.TodoCreated,
]);

/** Why `onFailure: "block"` does nothing on this hook, if it does nothing. */
export function onFailureNoEffectReason(
  config: HookConfig,
  eventName: HookEventName,
): string | undefined {
  if (config.type !== HookType.Command && config.type !== HookType.Http) {
    return `${config.type} hooks`;
  }
  if (config.type === HookType.Command && config.async === true) {
    return 'async hooks';
  }
  if (!ON_FAILURE_BLOCKING_EVENTS.has(eventName)) {
    return `${eventName} hooks`;
  }
  return undefined;
}

export function blocksOnHookFailure(
  config: HookConfig,
  eventName: HookEventName,
  input?: HookInput,
): boolean {
  return (
    'onFailure' in config &&
    config.onFailure === 'block' &&
    onFailureNoEffectReason(config, eventName) === undefined &&
    !(
      eventName === HookEventName.TodoCreated &&
      input &&
      'phase' in input &&
      input.phase === HookPhase.PostWrite
    )
  );
}

export function blockOnFailure(
  result: HookExecutionResult,
  input?: HookInput,
): HookExecutionResult {
  const { hookConfig, eventName } = result;
  if (
    (result.outcome !== 'non_blocking_error' && result.outcome !== 'timeout') ||
    !blocksOnHookFailure(hookConfig, eventName, input)
  ) {
    return result;
  }

  const hook = hookConfig.name
    ? `Hook "${hookConfig.name}"`
    : hookConfig.type === HookType.Http
      ? 'HTTP hook'
      : 'Command hook';
  // Runner errors can quote secrets from settings. Shell and child stderr
  // are passed through to the model as the hook's diagnostic.
  const errorCode = (result.error as NodeJS.ErrnoException | undefined)?.code;
  const detail =
    result.stderr?.trim() ||
    (result.exitCode !== undefined && result.exitCode > 0
      ? `Exit code ${result.exitCode}`
      : errorCode
        ? `Error code ${errorCode}`
        : '');
  const reason = `${hook} ${
    result.outcome === 'timeout' ? 'timed out' : 'failed'
  }; blocking because onFailure is "block"${detail ? `\n${detail}` : ''}`;

  let output: HookOutput;
  if (eventName === HookEventName.PreToolUse) {
    // A permission decision, so another hook's `allow` cannot outrank it.
    output = {
      hookSpecificOutput: {
        hookEventName: eventName,
        permissionDecision: 'deny',
        permissionDecisionReason: reason,
      },
    };
  } else if (eventName === HookEventName.PermissionRequest) {
    output = {
      hookSpecificOutput: {
        hookEventName: eventName,
        decision: { behavior: 'deny', message: reason },
      },
    };
  } else if (eventName === HookEventName.PostToolUse) {
    output = { continue: false, decision: 'deny', reason };
  } else if (eventName === HookEventName.TodoCreated) {
    output = { decision: 'block', reason };
  } else {
    output = { decision: 'deny', reason };
  }
  return { ...result, success: false, outcome: 'blocking', output };
}
