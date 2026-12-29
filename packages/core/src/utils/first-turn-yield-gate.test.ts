/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FIRST_TURN_YIELD_DRAIN_DELAY_MS,
  FirstTurnYieldGate,
  isFirstTurnYieldActive,
} from './first-turn-yield-gate.js';

describe('FirstTurnYieldGate', () => {
  const gates: FirstTurnYieldGate[] = [];
  const makeGate = (ceilingMs?: number, onError?: (err: unknown) => void) => {
    const g = new FirstTurnYieldGate(ceilingMs, onError);
    gates.push(g);
    return g;
  };

  afterEach(() => {
    for (const g of gates.splice(0)) g.dispose();
    vi.useRealTimers();
    expect(isFirstTurnYieldActive()).toBe(false);
  });

  it('runs tasks immediately when idle or already released, and queues while armed until drain delay', async () => {
    vi.useFakeTimers();
    const order: string[] = [];
    const gate = makeGate(2_000);
    expect(gate.getState()).toBe('idle');
    gate.runAfterDispatch(() => order.push('idle'));
    expect(order).toEqual(['idle']);

    gate.arm();
    expect(gate.getState()).toBe('armed');
    expect(gate.isArmed()).toBe(true);
    expect(isFirstTurnYieldActive()).toBe(true);

    gate.runAfterDispatch(() => order.push('queued-1'));
    gate.runAfterDispatch(() => order.push('queued-2'));
    expect(order).toEqual(['idle']);

    gate.release();
    expect(gate.getState()).toBe('released');
    expect(isFirstTurnYieldActive()).toBe(false);
    // Drains after 15ms delay so HTTP/TLS request flushes onto the socket first.
    expect(order).toEqual(['idle']);
    await vi.advanceTimersByTimeAsync(FIRST_TURN_YIELD_DRAIN_DELAY_MS - 1);
    expect(order).toEqual(['idle']);
    await vi.advanceTimersByTimeAsync(1);
    expect(order).toEqual(['idle', 'queued-1', 'queued-2']);

    gate.runAfterDispatch(() => order.push('after-release'));
    expect(order).toEqual(['idle', 'queued-1', 'queued-2', 'after-release']);

    // Re-arming after release is a no-op (single-turn gate).
    gate.arm();
    expect(gate.getState()).toBe('released');
  });

  it('auto-releases on safety ceiling timeout and isolates sync/async task errors', async () => {
    vi.useFakeTimers();
    const errors: unknown[] = [];
    const ran: string[] = [];
    const gate = makeGate(50, (err) => errors.push(err));
    gate.arm();
    gate.runAfterDispatch(() => {
      throw new Error('sync-boom');
    });
    gate.runAfterDispatch(async () => {
      throw new Error('async-boom');
    });
    gate.runAfterDispatch(() => ran.push('survivor'));

    expect(gate.isArmed()).toBe(true);
    await vi.advanceTimersByTimeAsync(50);
    expect(gate.getState()).toBe('released');
    expect(isFirstTurnYieldActive()).toBe(false);
    await vi.runAllTimersAsync();
    expect(ran).toEqual(['survivor']);
    expect(errors.map((e) => (e as Error).message)).toEqual([
      'sync-boom',
      'async-boom',
    ]);
  });

  it('cancels queued drain and clears active count on dispose()', async () => {
    vi.useFakeTimers();
    const ran = vi.fn();
    const g1 = makeGate(2_000);
    const g2 = makeGate(2_000);
    g1.arm();
    g2.arm();
    expect(isFirstTurnYieldActive()).toBe(true);
    g1.runAfterDispatch(ran);
    g1.dispose();
    expect(isFirstTurnYieldActive()).toBe(true);
    g2.dispose();
    expect(isFirstTurnYieldActive()).toBe(false);
    await vi.advanceTimersByTimeAsync(FIRST_TURN_YIELD_DRAIN_DELAY_MS + 5);
    expect(ran).not.toHaveBeenCalled();

    // Release followed by immediate dispose cancels scheduled drain timer.
    const g3 = makeGate(2_000);
    g3.arm();
    g3.runAfterDispatch(ran);
    g3.release();
    g3.dispose();
    await vi.advanceTimersByTimeAsync(FIRST_TURN_YIELD_DRAIN_DELAY_MS + 5);
    expect(ran).not.toHaveBeenCalled();
  });
});
