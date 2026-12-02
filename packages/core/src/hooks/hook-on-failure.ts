/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { HookEventName, HookType } from './types.js';
import type { HookConfig, HookExecutionResult, HookOutput } from './types.js';

/**
 * Exit code 2 on these events sends the model back to work, and the model
 * cannot repair a hook that does not run.
 */
const ON_FAILURE_EXEMPT_EVENTS: ReadonlySet<HookEventName> = new Set([
  HookEventName.Stop,
  HookEventName.SubagentStop,
  HookEventName.TodoCompleted,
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
  if (ON_FAILURE_EXEMPT_EVENTS.has(eventName)) {
    return `${eventName} hooks`;
  }
  return undefined;
}

/**
 * Turns a failed or timed-out hook with `onFailure: "block"` into the block
 * that exit code 2 gives on its event; on PermissionRequest, a deny.
 */
export function blockOnFailure(
  result: HookExecutionResult,
): HookExecutionResult {
  const { hookConfig, eventName } = result;
  if (
    (hookConfig.type !== HookType.Command &&
      hookConfig.type !== HookType.Http) ||
    hookConfig.onFailure !== 'block' ||
    onFailureNoEffectReason(hookConfig, eventName) !== undefined ||
    (result.outcome !== 'non_blocking_error' && result.outcome !== 'timeout')
  ) {
    return result;
  }

  const hook = hookConfig.name
    ? `Hook "${hookConfig.name}"`
    : hookConfig.type === HookType.Http
      ? 'HTTP hook'
      : 'Command hook';
  // Runner error messages can quote the command or URL, which settings may
  // have resolved secrets into, so the reason never includes them.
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
  } else {
    output = { decision: 'deny', reason };
  }
  return { ...result, success: false, outcome: 'blocking', output };
}
