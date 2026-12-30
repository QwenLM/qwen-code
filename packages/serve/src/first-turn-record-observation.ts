/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { sentCompletionStatus } from './sub-session-completion-notification.js';

export interface ConfirmedFirstTurnOutcome {
  status: ReturnType<typeof sentCompletionStatus>;
  result: string | undefined;
  lostContact: boolean;
}

/**
 * Resolve what the foreground first-turn wait already confirmed when the
 * background record observation failed or ended without a terminal frame.
 */
export async function preferConfirmedFirstTurnOutcome(
  firstTurn: Promise<{ result: string; stopReason: string }>,
  turnError: Promise<never>,
  followSignal: AbortSignal,
): Promise<ConfirmedFirstTurnOutcome | undefined> {
  let first: { result: string; stopReason: string } | null | undefined;
  let dispatchFailed = false;
  const firstDone = firstTurn.then(
    (value) => {
      first = value;
    },
    () => {
      first = null;
    },
  );
  const dispatchDone = turnError.then(
    () => new Promise<void>(() => {}),
    () => {
      dispatchFailed = true;
    },
  );
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<'aborted'>((resolve) => {
    if (followSignal.aborted) {
      resolve('aborted');
      return;
    }
    onAbort = () => resolve('aborted');
    followSignal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    await Promise.race([firstDone, dispatchDone, aborted]);
    // Let queued foreground confirmations settle before an abort or failure.
    await new Promise<void>((resolve) => setImmediate(resolve));
  } finally {
    if (onAbort) followSignal.removeEventListener('abort', onAbort);
  }
  if (
    first &&
    first.stopReason !== 'timeout' &&
    first.stopReason !== 'incomplete'
  ) {
    return {
      status: sentCompletionStatus(first.stopReason),
      result: first.result,
      lostContact: false,
    };
  }
  if (followSignal.aborted) {
    return { status: 'cancelled', result: undefined, lostContact: false };
  }
  if (dispatchFailed) {
    return { status: 'failed', result: undefined, lostContact: false };
  }
  return undefined;
}
