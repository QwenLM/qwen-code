/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The cancellation notice handed to the model depends on whether the tool's
// work actually finished. Claiming a tool "already completed" when it was
// interrupted mid-flight makes the model skip work that never happened; the
// converse makes it redo work whose side effects already landed. Both sites
// that can cancel after `execute()` was entered must pick the right one.
//
// Both messages include an explicit stop directive so the model does not
// misattribute the cancellation as a transient fault and retry (#10170).
const TOOL_CANCELLED_BEFORE_COMPLETION_MESSAGE =
  'User intentionally cancelled this tool call. Stop and await further instructions; do not retry or work around it.';
const TOOL_CANCELLED_AFTER_COMPLETION_MESSAGE =
  'The tool had already completed; its output was discarded. User intentionally cancelled. Stop and await further instructions; do not retry.';
export const QUEUED_TOOL_CANCELLATION_MESSAGE =
  'Tool call cancelled while in queue.';
/**
 * The abort reason of a turn the user ended to send a message. A tool it
 * interrupts is told to read that message, not to stop for good.
 */
export const USER_MESSAGE_INTERRUPT_ABORT_REASON = 'qwen:mid-turn-send-now';
export const TOOL_INTERRUPTED_FOR_USER_MESSAGE =
  'The user interrupted this tool call to send you a message, which follows. Read it before deciding whether to run the tool again.';
export const TOOL_DISCARDED_FOR_USER_MESSAGE =
  'The tool had already completed, but its output was discarded when the user interrupted to send you a message, which follows. Read it before deciding whether to run the tool again.';

export function interruptedForUserMessage(signal: AbortSignal): boolean {
  return signal.reason === USER_MESSAGE_INTERRUPT_ABORT_REASON;
}

export function cancelledBeforeCompletionMessage(signal: AbortSignal): string {
  return interruptedForUserMessage(signal)
    ? TOOL_INTERRUPTED_FOR_USER_MESSAGE
    : TOOL_CANCELLED_BEFORE_COMPLETION_MESSAGE;
}

export function cancelledAfterCompletionMessage(signal: AbortSignal): string {
  return interruptedForUserMessage(signal)
    ? TOOL_DISCARDED_FOR_USER_MESSAGE
    : TOOL_CANCELLED_AFTER_COMPLETION_MESSAGE;
}
