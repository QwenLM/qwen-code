/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const BACKGROUND_TURN_ADMISSION_WAIT_TIMEOUT_MS = 1_500;
export const GOAL_TURN_FENCE_TIMEOUT_MS = 3_500;

export function goalTurnIdOf(
  params: Record<string, unknown>,
): string | undefined {
  const turnId = params['turnId'];
  return typeof turnId === 'string' && turnId.length > 0 && turnId.length <= 256
    ? turnId
    : undefined;
}

export async function waitForBoundaryFence(
  boundary:
    | { waitForApplying(abortSignal?: AbortSignal): Promise<void> }
    | undefined,
  timeoutMs: number,
): Promise<boolean> {
  if (!boundary) return true;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    await boundary.waitForApplying(controller.signal);
    return true;
  } catch (error) {
    if (controller.signal.aborted) return false;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function waitForAdmissionFence(
  admit: (signal: AbortSignal) => Promise<boolean>,
  timeoutMs: number,
): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    return await admit(controller.signal);
  } catch (error) {
    if (controller.signal.aborted) return false;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
