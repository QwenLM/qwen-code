/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HostedStagedDeliveryReader } from './hosted-staged-delivery-reader.js';

describe('HostedStagedDeliveryReader', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('reads every second while there is output, and slows down to five', async () => {
    const readOnce = vi.fn(async () => false);
    const reader = new HostedStagedDeliveryReader(() => true, readOnce);
    reader.follow();
    const at = async (ms: number) => {
      await vi.advanceTimersByTimeAsync(ms);
      return readOnce.mock.calls.length;
    };
    expect(await at(0)).toBe(1);
    expect(await at(2_000)).toBe(2);
    expect(await at(4_000)).toBe(3);
    readOnce.mockResolvedValue(true);
    expect(await at(5_000)).toBe(4);
    expect(await at(1_000)).toBe(5);
    expect(await at(1_000)).toBe(6);
    await reader.close();
    expect(await at(60_000)).toBe(6);
  });

  it('rests while no run is left, and starts again with the next one', async () => {
    let runs = 1;
    const readOnce = vi.fn(async () => {
      runs = 0;
      return true;
    });
    const reader = new HostedStagedDeliveryReader(() => runs > 0, readOnce);
    reader.follow();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(readOnce).toHaveBeenCalledTimes(1);

    runs = 1;
    reader.follow();
    await vi.advanceTimersByTimeAsync(0);
    expect(readOnce).toHaveBeenCalledTimes(2);
    await reader.close();
  });

  it('reads at once when a new run is announced during a pause', async () => {
    const readOnce = vi.fn(async () => false);
    const reader = new HostedStagedDeliveryReader(() => true, readOnce);
    reader.follow();
    await vi.advanceTimersByTimeAsync(0);
    reader.follow();
    await vi.advanceTimersByTimeAsync(0);
    expect(readOnce).toHaveBeenCalledTimes(2);
    await reader.close();
  });

  it('tries again after a failure and reports a row of them once', async () => {
    const readOnce = vi.fn(async () => {
      throw new Error('broker is away');
    });
    const reader = new HostedStagedDeliveryReader(() => true, readOnce);
    reader.follow();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(readOnce).toHaveBeenCalledTimes(3);
    expect(process.stderr.write).toHaveBeenCalledTimes(1);
    // The caller of a read of its own learns about the failure.
    await expect(reader.read()).rejects.toThrow('broker is away');
    await reader.close();
  });

  it('never runs two reads at the same time', async () => {
    let active = 0;
    let most = 0;
    const reader = new HostedStagedDeliveryReader(
      () => true,
      async () => {
        most = Math.max(most, ++active);
        await new Promise((resolve) => setTimeout(resolve, 100));
        active--;
        return true;
      },
    );
    reader.follow();
    const own = reader.read();
    await vi.advanceTimersByTimeAsync(500);
    await own;
    expect(most).toBe(1);
    const closing = reader.close();
    await vi.advanceTimersByTimeAsync(500);
    await closing;
  });
});
