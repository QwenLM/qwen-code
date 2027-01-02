/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { getEventListeners } from 'node:events';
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

  it('keeps a foreground confirmation queued immediately after abort', async () => {
    const ac = new AbortController();
    const outcome = { result: 'done', stopReason: 'end_turn' };
    let confirm!: () => void;
    const firstTurn = new Promise<typeof outcome>((resolve) => {
      confirm = () => resolve(outcome);
    });
    const pending = preferConfirmedFirstTurnOutcome(
      firstTurn,
      never<never>(),
      ac.signal,
    );
    ac.abort();
    queueMicrotask(confirm);
    await expect(pending).resolves.toEqual({
      status: 'completed',
      result: 'done',
      lostContact: false,
    });
  });

  it('keeps a foreground confirmation queued through multiple microtasks', async () => {
    const ac = new AbortController();
    const outcome = { result: 'done', stopReason: 'end_turn' };
    let confirm!: () => void;
    const firstTurn = new Promise<typeof outcome>((resolve) => {
      confirm = () => resolve(outcome);
    });
    const pending = preferConfirmedFirstTurnOutcome(
      firstTurn,
      never<never>(),
      ac.signal,
    );
    ac.abort();
    queueMicrotask(() => queueMicrotask(() => queueMicrotask(confirm)));
    await expect(pending).resolves.toEqual({
      status: 'completed',
      result: 'done',
      lostContact: false,
    });
  });

  it.each([
    { stopReason: 'cancelled', status: 'cancelled' },
    { stopReason: 'blocked', status: 'failed' },
  ] as const)(
    'keeps a confirmed $stopReason foreground outcome',
    async ({ stopReason, status }) => {
      await expect(
        preferConfirmedFirstTurnOutcome(
          Promise.resolve({ result: 'partial', stopReason }),
          never<never>(),
          new AbortController().signal,
        ),
      ).resolves.toEqual({
        status,
        result: 'partial',
        lostContact: false,
      });
    },
  );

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
    const { signal } = new AbortController();
    await expect(
      preferConfirmedFirstTurnOutcome(
        Promise.resolve({ result: '', stopReason: 'timeout' }),
        never<never>(),
        signal,
      ),
    ).resolves.toBeUndefined();
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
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
