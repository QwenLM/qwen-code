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

export interface ObserveFirstTurnRecordOptions {
  observe: () => Promise<{ result: string; stopReason: string }>;
  firstTurn: Promise<{ result: string; stopReason: string }>;
  turnError: Promise<never>;
  followSignal: AbortSignal;
  settle: (
    status: ReturnType<typeof sentCompletionStatus>,
    result: string | undefined,
    lostContact: boolean,
  ) => void;
}

export async function observeFirstTurnRecord(
  options: ObserveFirstTurnRecordOptions,
): Promise<void> {
  const { observe, firstTurn, turnError, followSignal, settle } = options;
  let status: ReturnType<typeof sentCompletionStatus> = 'failed';
  let result: string | undefined;
  let lostContact = false;
  let observationFailed = false;
  // A refused or dropped record subscription must not override an outcome
  // the foreground first-turn wait already confirmed.
  const preferConfirmedFirstTurn = async (): Promise<boolean> => {
    const confirmed = await preferConfirmedFirstTurnOutcome(
      firstTurn,
      turnError,
      followSignal,
    );
    if (!confirmed) return false;
    status = confirmed.status;
    result = confirmed.result;
    lostContact = confirmed.lostContact;
    return true;
  };
  try {
    const observation = observe().catch((error) => {
      observationFailed = true;
      throw error;
    });
    const completion = await Promise.race([observation, turnError]);
    status = sentCompletionStatus(completion.stopReason);
    result = completion.result;
    lostContact =
      completion.stopReason === 'timeout' ||
      completion.stopReason === 'incomplete';
    if (lostContact || completion.stopReason === 'shutdown') {
      await preferConfirmedFirstTurn();
    }
  } catch {
    if (followSignal.aborted) {
      if (!(await preferConfirmedFirstTurn())) {
        status = 'cancelled';
      }
    } else if (observationFailed && !(await preferConfirmedFirstTurn())) {
      lostContact = true;
    }
  } finally {
    settle(status, result, lostContact);
  }
}
