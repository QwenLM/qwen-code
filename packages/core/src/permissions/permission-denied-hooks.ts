/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import type { DefaultHookOutput } from '../hooks/types.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  getAutoModePermissionDeniedReason,
  shouldFirePermissionDeniedForAutoMode,
  type AutoModeDecision,
  type AutoModeOutcome,
  type PermissionDeniedReason,
} from './autoMode.js';

const debugLogger = createDebugLogger('AUTO_MODE');

export const PERMISSION_DENIED_RETRY_NOTE =
  'A PermissionDenied hook allows one more try of this call. The retry goes through the permission checks again. Retry it only if the user asked for this action; otherwise leave it and continue with what they asked for.';

/**
 * Runs PermissionDenied hooks for an AUTO-mode classifier denial. When a hook
 * returns `retry: true` for a blocked call, the returned outcome tells the
 * model it may retry; the denial itself stands. Stop-and-wait repeated blocks
 * and threshold fallbacks get no retry note, so the hook cannot invite another
 * attempt against the denial guidance.
 */
export async function runPermissionDeniedHooks(
  config: Config,
  decision: AutoModeDecision,
  outcome: AutoModeOutcome,
  callId: string,
  fire: (
    reason: PermissionDeniedReason,
  ) => Promise<DefaultHookOutput | undefined> | undefined,
): Promise<AutoModeOutcome> {
  if (
    config.getDisableAllHooks?.() ||
    !shouldFirePermissionDeniedForAutoMode(decision, outcome)
  ) {
    return outcome;
  }
  let output: DefaultHookOutput | undefined;
  try {
    output = await fire(getAutoModePermissionDeniedReason(decision));
  } catch (hookError) {
    debugLogger.warn(
      `PermissionDenied hook failed for tool ${callId}: ${hookError instanceof Error ? hookError.message : String(hookError)}`,
    );
    return outcome;
  }
  if (
    outcome.kind !== 'blocked' ||
    output?.hookSpecificOutput?.['retry'] !== true ||
    outcome.denialRecovery?.nextAction === 'stop_and_wait_for_user'
  ) {
    return outcome;
  }
  return {
    ...outcome,
    errorMessage: `${outcome.errorMessage}\n${PERMISSION_DENIED_RETRY_NOTE}`,
  };
}
