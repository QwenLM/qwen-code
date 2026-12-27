/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ModelTurnBoundaryOwner } from './session/model-turn-boundary.js';

export const BACKGROUND_TURN_ADMISSION_WAIT_TIMEOUT_MS = 1_500;
// Covers the ~10s ACP model-switch timeout before the CLI falls back to its
// legacy notification path (intentional fail-open once this bound expires).
export const GOAL_TURN_FENCE_TIMEOUT_MS = 11_000;

export type GoalAdmissionBoundary = {
  waitForApplying(abortSignal?: AbortSignal): Promise<void>;
  waitForGoalStart?(
    owner: ModelTurnBoundaryOwner,
    abortSignal?: AbortSignal,
  ): Promise<void>;
  goalTurnFenceTimeoutMs?: number;
};

export function goalTurnIdOf(
  params: Record<string, unknown>,
): string | undefined {
  const turnId = params['turnId'];
  return typeof turnId === 'string' && turnId.length > 0 && turnId.length <= 256
    ? turnId
    : undefined;
}

const ABORTED = Symbol('wait-aborted');

function waitForAbortable<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T | typeof ABORTED> {
  if (signal.aborted) return Promise.resolve(ABORTED);
  return new Promise<T | typeof ABORTED>((resolve, reject) => {
    const onAbort = () => resolve(ABORTED);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(signal.aborted ? ABORTED : value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

export async function waitForBoundaryFence(
  boundary: GoalAdmissionBoundary | undefined,
  timeoutMs: number,
  wait?: (signal: AbortSignal) => Promise<void>,
): Promise<boolean> {
  if (!boundary && !wait) return true;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const pending = wait
      ? wait(controller.signal)
      : boundary!.waitForApplying(controller.signal);
    const result = await waitForAbortable(pending, controller.signal);
    return result !== ABORTED && !controller.signal.aborted;
  } catch (error) {
    if (controller.signal.aborted) return false;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function admitGoalStart<
  E extends {
    closing?: boolean;
    promptActive?: boolean;
    modelBoundary?: GoalAdmissionBoundary;
  },
>(
  entry: E | undefined,
  isCurrent: () => boolean,
  timeoutMs: number,
): Promise<boolean> {
  if (!entry || entry.closing || entry.promptActive || !isCurrent())
    return false;
  const boundary = entry.modelBoundary;
  const ready = boundary
    ? await waitForBoundaryFence(
        boundary,
        boundary.goalTurnFenceTimeoutMs ?? timeoutMs,
        boundary.waitForGoalStart
          ? (signal) =>
              boundary.waitForGoalStart!(
                entry as unknown as ModelTurnBoundaryOwner,
                signal,
              )
          : undefined,
      )
    : true;
  if (!ready) return false;
  return !entry.closing && !entry.promptActive && isCurrent();
}

export async function waitForAdmissionFence(
  admit: (signal: AbortSignal) => Promise<boolean>,
  timeoutMs: number,
): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const admitted = await waitForAbortable(
      Promise.resolve(admit(controller.signal)),
      controller.signal,
    );
    return admitted === true && !controller.signal.aborted;
  } catch (error) {
    if (controller.signal.aborted) return false;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
