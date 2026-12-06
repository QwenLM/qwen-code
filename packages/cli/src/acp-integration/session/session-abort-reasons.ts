/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PromptResponse } from '@agentclientprotocol/sdk';
import {
  INTERRUPTED_PROMPT_ABORT_REASON,
  USER_CANCEL_ABORT_REASON,
} from '@qwen-code/acp-bridge';
import { USER_MESSAGE_INTERRUPT_ABORT_REASON } from '@qwen-code/qwen-code-core/core/coreToolScheduler.js';

export const SESSION_DISPOSE_ABORT_REASON = 'qwen:session-dispose';
export const MOD_TURN_ABORT_REASON = 'qwen:mod-turn-abort';
export const MID_TURN_SEND_NOW_ABORT_REASON =
  USER_MESSAGE_INTERRUPT_ABORT_REASON;

export function isControlledPromptAbortReason(reason: unknown): boolean {
  return (
    reason === USER_CANCEL_ABORT_REASON ||
    reason === MOD_TURN_ABORT_REASON ||
    reason === SESSION_DISPOSE_ABORT_REASON ||
    reason === INTERRUPTED_PROMPT_ABORT_REASON ||
    reason === MID_TURN_SEND_NOW_ABORT_REASON
  );
}

export function getAbortAwareEndTurnStopReason(
  signal: AbortSignal,
): PromptResponse['stopReason'] {
  // Parent cancellation wins over a simultaneous terminal path.
  return signal.aborted ? 'cancelled' : 'end_turn';
}

export function isUnattendedRestorePermissionCancel(reason: unknown): boolean {
  return reason === 'timeout' || reason === 'session_closed';
}
