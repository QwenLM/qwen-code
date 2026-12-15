/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonApprovalMode } from '@qwen-code/sdk/daemon';

/**
 * Approval-mode selection staged locally until the next prompt or new session creation.
 */
export interface StagedApprovalMode {
  mode: DaemonApprovalMode;
  planMode: boolean;
}

/**
 * Build an isolated storage key per session or new-session draft.
 */
export function getApprovalModeStorageKey(
  sessionId: string | undefined,
  workspaceCwd: string | undefined,
  draftScope?: string,
): string {
  if (sessionId) return `session:${workspaceCwd ?? ''}\0${sessionId}`;
  return `draft:${draftScope ?? workspaceCwd ?? ''}`;
}

/**
 * Derive the server-confirmed execution approval mode and Plan toggle from connection state.
 */
export function getConfirmedApprovalMode(
  currentMode: string | undefined,
  planExecutionMode: string | undefined,
): StagedApprovalMode {
  const planMode = currentMode === 'plan';
  const rawMode = planMode
    ? (planExecutionMode ?? 'default')
    : (currentMode ?? 'default');
  const mode = (
    rawMode === 'plan' ? 'default' : rawMode
  ) as DaemonApprovalMode;
  return { mode, planMode };
}

export function approvalModesEqual(
  left: StagedApprovalMode | undefined,
  right: StagedApprovalMode | undefined,
): boolean {
  if (!left || !right) return left === right;
  return left.mode === right.mode && left.planMode === right.planMode;
}

/**
 * Update the staged approval mode for a session or draft.
 *
 * - Clears the staged entry when matching the confirmed mode and no queued prompts exist.
 * - Keeps the staged entry while queued prompts are pending so a queued mode switch
 *   cannot overwrite the user's latest selection after it applies.
 */
export function updateStagedApprovalModeMap(
  current: ReadonlyMap<string, StagedApprovalMode>,
  key: string,
  selection: StagedApprovalMode,
  confirmed: StagedApprovalMode,
  hasPendingQueuedPrompts = false,
): Map<string, StagedApprovalMode> {
  const next = new Map(current);
  if (!hasPendingQueuedPrompts && approvalModesEqual(selection, confirmed)) {
    next.delete(key);
  } else {
    next.set(key, selection);
  }
  return next;
}

/**
 * Clear the staged entry after server confirmation only if it still matches
 * the confirmed mode, preserving newer selections made while in flight.
 */
export function clearConfirmedStagedApprovalMode(
  current: ReadonlyMap<string, StagedApprovalMode>,
  key: string,
  confirmed: StagedApprovalMode,
): Map<string, StagedApprovalMode> {
  const staged = current.get(key);
  if (!staged || !approvalModesEqual(staged, confirmed)) {
    return current instanceof Map ? current : new Map(current);
  }
  const next = new Map(current);
  next.delete(key);
  return next;
}

/**
 * Compute the displayed toolbar mode and whether it is pending until the next prompt.
 */
export function resolveApprovalModeView(args: {
  confirmed: StagedApprovalMode;
  staged: StagedApprovalMode | undefined;
  hasPendingQueuedModeDiff?: boolean;
}): {
  displayedMode: string;
  displayedExecutionMode: DaemonApprovalMode;
  displayedPlanMode: boolean;
  isPendingNextPrompt: boolean;
} {
  const { confirmed, staged, hasPendingQueuedModeDiff = false } = args;
  const effective = staged ?? confirmed;
  const isPendingNextPrompt =
    staged !== undefined &&
    (!approvalModesEqual(staged, confirmed) || hasPendingQueuedModeDiff);
  return {
    displayedMode: effective.planMode ? 'plan' : effective.mode,
    displayedExecutionMode: effective.mode,
    displayedPlanMode: effective.planMode,
    isPendingNextPrompt,
  };
}

/**
 * Return the approval mode to apply before dispatching a prompt, or undefined when unchanged.
 */
export function getApprovalModeToApply(
  target: StagedApprovalMode | undefined,
  confirmed: StagedApprovalMode,
): StagedApprovalMode | undefined {
  if (!target) return undefined;
  return approvalModesEqual(target, confirmed) ? undefined : target;
}
