/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { HookEventName, HookType, onFailureNoEffectReason } from './types.js';
import type {
  HookConfig,
  HookExecutionResult,
  HookOutput,
  HookPhase,
} from './types.js';

export function blocksOnFailure(
  config: HookConfig,
  eventName: HookEventName,
  phase?: HookPhase,
): boolean {
  return (
    (config.type === HookType.Command || config.type === HookType.Http) &&
    config.onFailure === 'block' &&
    onFailureNoEffectReason(config, eventName, phase) === undefined
  );
}

/**
 * Turns a failed or timed-out hook with `onFailure: "block"` into the block
 * that exit code 2 gives on its event; on PermissionRequest, a deny.
 */
export function blockOnFailure(
  result: HookExecutionResult,
  phase?: HookPhase,
): HookExecutionResult {
  const { hookConfig, eventName } = result;
  if (
    !blocksOnFailure(hookConfig, eventName, phase) ||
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
    output = {
      decision: eventName === HookEventName.TodoCreated ? 'block' : 'deny',
      reason,
    };
  }
  return { ...result, success: false, outcome: 'blocking', output };
}
