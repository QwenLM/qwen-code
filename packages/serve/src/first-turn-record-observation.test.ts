/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { preferConfirmedFirstTurnOutcome } from './first-turn-record-observation.js';

const never = <T>() => new Promise<T>(() => {});

describe('preferConfirmedFirstTurnOutcome', () => {
  it('prefers a confirmed foreground outcome over an aborted follow signal', async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(
      preferConfirmedFirstTurnOutcome(
        Promise.resolve({ result: 'done', stopReason: 'end_turn' }),
        never<never>(),
        ac.signal,
      ),
    ).resolves.toEqual({
      status: 'completed',
      result: 'done',
      lostContact: false,
    });
  });

  it('prefers dispatch failure over a rejected foreground wait', async () => {
    await expect(
      preferConfirmedFirstTurnOutcome(
        Promise.reject(new Error('subscription failed')),
        Promise.reject(new Error('dispatch failed')),
        new AbortController().signal,
      ),
    ).resolves.toEqual({
      status: 'failed',
      result: undefined,
      lostContact: false,
    });
  });

  it('returns undefined when the foreground outcome is only a timeout', async () => {
    await expect(
      preferConfirmedFirstTurnOutcome(
        Promise.resolve({ result: '', stopReason: 'timeout' }),
        never<never>(),
        new AbortController().signal,
      ),
    ).resolves.toBeUndefined();
  });

  it('cancels promptly when both outcomes stay pending and the signal aborts', async () => {
    const ac = new AbortController();
    const pending = preferConfirmedFirstTurnOutcome(
      never<{ result: string; stopReason: string }>(),
      never<never>(),
      ac.signal,
    );
    ac.abort();
    await expect(pending).resolves.toEqual({
      status: 'cancelled',
      result: undefined,
      lostContact: false,
    });
  });
});
