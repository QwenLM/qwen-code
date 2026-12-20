/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @vitest-environment jsdom
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { DaemonSseIdleTimeoutError } from '@qwen-code/sdk/daemon';
import {
  DaemonAvailability,
  DEFAULT_PROBE_TIMEOUTS_MS,
  type DaemonAvailabilityOptions,
} from './availability.js';

const connections: DaemonAvailability[] = [];
const originalOnLineDescriptor = Object.getOwnPropertyDescriptor(
  Navigator.prototype,
  'onLine',
);

function setNavigatorOnLine(online: boolean): void {
  Object.defineProperty(window.navigator, 'onLine', {
    configurable: true,
    get: () => online,
  });
}

function restoreNavigatorOnLine(): void {
  if (originalOnLineDescriptor) {
    Object.defineProperty(window.navigator, 'onLine', originalOnLineDescriptor);
  }
}

function connectionWith(
  native: typeof fetch,
  baseUrl = 'https://daemon',
  token?: string,
  options?: DaemonAvailabilityOptions,
) {
  const connection = new DaemonAvailability(baseUrl, token, native, options);
  connections.push(connection);
  return connection;
}

const health = () => Response.json({ status: 'ok' });
const capabilities = (features = ['test']) => Response.json({ features });

afterEach(() => {
  for (const connection of connections.splice(0)) connection.dispose();
  restoreNavigatorOnLine();
  vi.useRealTimers();
});

describe('DaemonAvailability browser online/offline awareness', () => {
  it('starts unavailable with offline reason when navigator.onLine is false and does not poll', async () => {
    vi.useFakeTimers();
    setNavigatorOnLine(false);
    const native = vi.fn<typeof fetch>();
    const connection = connectionWith(native);

    expect(connection.getSnapshot()).toBe('unavailable');
    expect(connection.getReason()).toBe('offline');

    await connection.check();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(native).not.toHaveBeenCalled();
    expect(connection.getSnapshot()).toBe('unavailable');
    expect(connection.getReason()).toBe('offline');
  });

  it('transitions to offline immediately, halts retry polling, aborts in-flight probes, and recovers immediately on online', async () => {
    vi.useFakeTimers();
    setNavigatorOnLine(true);

    let abortCount = 0;
    const native = vi.fn<typeof fetch>((_input, init) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => {
            abortCount += 1;
            reject(init.signal?.reason);
          },
          { once: true },
        );
      });
    });

    const connection = connectionWith(native);
    const listener = vi.fn();
    connection.subscribe(listener);

    // Start a slow probe, then drop network offline mid-probe.
    const pendingCheck = connection.check();
    await Promise.resolve();
    expect(native).toHaveBeenCalledTimes(1);

    setNavigatorOnLine(false);
    window.dispatchEvent(new Event('offline'));
    await pendingCheck;

    expect(abortCount).toBe(1);
    expect(connection.getSnapshot()).toBe('unavailable');
    expect(connection.getReason()).toBe('offline');
    expect(listener).toHaveBeenCalled();

    // Staying offline for 2 minutes must not issue background probe traffic.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(native).toHaveBeenCalledTimes(1);

    // Coming back online immediately triggers check(true) and restores availability.
    native
      .mockResolvedValueOnce(health())
      .mockResolvedValueOnce(capabilities(['restored']));
    setNavigatorOnLine(true);
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);

    expect(native).toHaveBeenCalledTimes(3);
    expect(connection.getSnapshot()).toBe('available');
    expect(connection.getReason()).toBeUndefined();
    expect(connection.recoveredCapabilities?.features).toEqual(['restored']);
  });

  it('aborts a stalled recovery probe and retries immediately when online fires', async () => {
    vi.useFakeTimers();
    setNavigatorOnLine(true);

    const native = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError('old network down'))
      .mockImplementationOnce(
        (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => reject(init.signal?.reason),
              { once: true },
            );
          }),
      )
      .mockResolvedValueOnce(health())
      .mockResolvedValueOnce(capabilities(['fast-recover']));

    const connection = connectionWith(native);
    await connection.check();
    expect(connection.getSnapshot()).toBe('unavailable');
    expect(connection.getReason()).toBe('unreachable');

    // Enter second retry (5s later), which stalls on the old interface.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(native).toHaveBeenCalledTimes(2);

    // Switching networks emits `online`: abort the stalled probe and recover immediately.
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);

    expect(connection.getSnapshot()).toBe('available');
    expect(connection.getReason()).toBeUndefined();
    expect(connection.recoveredCapabilities?.features).toEqual([
      'fast-recover',
    ]);
  });

  it('does not issue a redundant reprobe when online arrives while a probe is already succeeding', async () => {
    vi.useFakeTimers();
    setNavigatorOnLine(true);

    let releaseHealthJson!: (value: { status: string }) => void;
    const healthWithAsyncJson = {
      ok: true,
      status: 200,
      headers: new Headers(),
      json: () =>
        new Promise<{ status: string }>((resolve) => {
          releaseHealthJson = resolve;
        }),
    } as unknown as Response;

    const native = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError('down'))
      .mockResolvedValueOnce(healthWithAsyncJson)
      .mockResolvedValueOnce(capabilities(['already-recovered']));

    const connection = connectionWith(native);
    await connection.check();
    expect(connection.getSnapshot()).toBe('unavailable');

    // Start retry probe: /health resolves, currently awaiting health.json() with no active AbortController.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(native).toHaveBeenCalledTimes(2);

    window.dispatchEvent(new Event('online'));
    releaseHealthJson({ status: 'ok' });
    await vi.advanceTimersByTimeAsync(0);

    expect(connection.getSnapshot()).toBe('available');
    expect(connection.recoveredCapabilities?.features).toEqual([
      'already-recovered',
    ]);
    // Only 1 failed /health + 1 /health + 1 /capabilities = 3 calls; no redundant reprobe.
    expect(native).toHaveBeenCalledTimes(3);
  });

  it('removes window online/offline listeners on dispose', () => {
    setNavigatorOnLine(true);
    const native = vi.fn<typeof fetch>();
    const connection = connectionWith(native);
    connection.dispose();

    const callsBefore = native.mock.calls.length;
    setNavigatorOnLine(false);
    window.dispatchEvent(new Event('offline'));
    setNavigatorOnLine(true);
    window.dispatchEvent(new Event('online'));
    expect(native).toHaveBeenCalledTimes(callsBefore);
  });
});

describe('DaemonAvailability anti-avalanche jitter protection', () => {
  it('keeps the gate available when a single online fetch TypeError is followed by a healthy probe', async () => {
    setNavigatorOnLine(true);
    let releaseHealth!: (response: Response) => void;
    const native = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            releaseHealth = resolve;
          }),
      )
      .mockResolvedValueOnce(capabilities());
    const connection = connectionWith(native);

    const observedStates: string[] = [];
    const unsubscribe = connection.subscribe(() => {
      observedStates.push(connection.getSnapshot());
    });

    const flakyBusiness = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    const wrapped = connection.wrapFetch(flakyBusiness);

    await expect(wrapped('https://daemon/goals')).rejects.toThrow(
      'Failed to fetch',
    );
    // Gate must NOT have tripped synchronously while health probe is confirming.
    expect(connection.getSnapshot()).toBe('available');
    expect(connection.getGeneration()).toBe(0);

    // Concurrent business traffic continues unimpeded during probe confirmation.
    await expect(wrapped('https://daemon/other')).resolves.toBeInstanceOf(
      Response,
    );

    const inFlight = connection.check();
    releaseHealth(health());
    await inFlight;

    unsubscribe();
    expect(observedStates.every((s) => s === 'available')).toBe(true);
    expect(connection.getSnapshot()).toBe('available');
    expect(connection.getGeneration()).toBe(0);
    expect(connection.getReason()).toBeUndefined();
  });

  it('does not trip global unavailable on DaemonSseIdleTimeoutError when health probe passes', async () => {
    setNavigatorOnLine(true);
    const native = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(health())
      .mockResolvedValueOnce(capabilities());
    const connection = connectionWith(native);

    connection.reportFailure(new DaemonSseIdleTimeoutError(45_000));
    expect(connection.getSnapshot()).toBe('available');

    await connection.check();
    expect(connection.getSnapshot()).toBe('available');
    expect(connection.getGeneration()).toBe(0);
  });

  it('trips offline immediately when fetch TypeError happens while navigator.onLine is false', async () => {
    setNavigatorOnLine(true);
    const native = vi.fn<typeof fetch>();
    const connection = connectionWith(native);
    const wrapped = connection.wrapFetch(async () => {
      setNavigatorOnLine(false);
      throw new TypeError('Failed to fetch');
    });

    await expect(wrapped('https://daemon/goals')).rejects.toThrow(
      'Failed to fetch',
    );
    expect(connection.getSnapshot()).toBe('unavailable');
    expect(connection.getReason()).toBe('offline');
    expect(native).not.toHaveBeenCalled();
  });
});

describe('DaemonAvailability tiered probe timeouts and single-hop health confirmation', () => {
  it('escalates probe timeout across 6s -> 10s -> 15s and resets to 6s after recovery', async () => {
    vi.useFakeTimers();
    setNavigatorOnLine(true);
    expect(DEFAULT_PROBE_TIMEOUTS_MS).toEqual([6_000, 10_000, 15_000]);

    const observedAborts: number[] = [];
    const stall = () =>
      vi.fn<typeof fetch>(
        (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            const startedAt = Date.now();
            init?.signal?.addEventListener(
              'abort',
              () => {
                observedAborts.push(Date.now() - startedAt);
                reject(init.signal?.reason);
              },
              { once: true },
            );
          }),
      );

    const native = stall();
    const connection = connectionWith(native);

    // Attempt 0 -> 6,000ms timeout
    const first = connection.check();
    await vi.advanceTimersByTimeAsync(5_999);
    expect(observedAborts).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await first;
    expect(observedAborts).toEqual([6_000]);

    // Retry 1 (after 5s backoff) -> 10,000ms timeout
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(observedAborts).toEqual([6_000]);
    await vi.advanceTimersByTimeAsync(1);
    expect(observedAborts).toEqual([6_000, 10_000]);

    // Retry 2 (after 15s backoff) -> 15,000ms timeout
    await vi.advanceTimersByTimeAsync(15_000);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(observedAborts).toEqual([6_000, 10_000]);
    await vi.advanceTimersByTimeAsync(1);
    expect(observedAborts).toEqual([6_000, 10_000, 15_000]);

    // Recover -> timeout tier resets back to 6,000ms on a future stall.
    native
      .mockResolvedValueOnce(health())
      .mockResolvedValueOnce(capabilities(['ok']));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(connection.getSnapshot()).toBe('available');

    // Next check stalls and must time out at 6,000ms again.
    const nextCheck = connection.check();
    await vi.advanceTimersByTimeAsync(6_000);
    await nextCheck;
    expect(observedAborts).toEqual([6_000, 10_000, 15_000, 6_000]);
  });

  it('uses single-hop GET /health once capabilities are known, but still fetches /capabilities on 401 or outage recovery', async () => {
    setNavigatorOnLine(true);
    const native = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(health())
      .mockResolvedValueOnce(capabilities(['v1']));
    const connection = connectionWith(native);

    // First check has no known capabilities -> 2-hop (/health + /capabilities).
    await connection.check();
    expect(native.mock.calls.map(([u]) => u)).toEqual([
      'https://daemon/health',
      'https://daemon/capabilities',
    ]);
    expect(connection.recoveredCapabilities?.features).toEqual(['v1']);

    // Subsequent online transient jitter -> single-hop /health only.
    native.mockClear();
    native.mockResolvedValueOnce(health());
    const listener = vi.fn();
    connection.subscribe(listener);
    connection.reportFailure(new TypeError('blip'), undefined, 0, 'fetch');
    await connection.check();
    expect(native.mock.calls.map(([u]) => u)).toEqual([
      'https://daemon/health',
    ]);
    expect(connection.getSnapshot()).toBe('available');
    expect(listener).not.toHaveBeenCalled();

    // Concurrent 401 arriving during a single-hop /health probe upgrades to /capabilities.
    native.mockClear();
    let releaseHealth!: (response: Response) => void;
    native
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            releaseHealth = resolve;
          }),
      )
      .mockResolvedValueOnce(new Response('', { status: 401 }));
    connection.reportFailure(new TypeError('blip'), undefined, 0, 'fetch');
    const upgraded = connection.check();
    await Promise.resolve();
    connection.reportFailure({ status: 401 });
    releaseHealth(health());
    await upgraded;

    expect(native.mock.calls.map(([u]) => u)).toEqual([
      'https://daemon/health',
      'https://daemon/capabilities',
    ]);
    expect(connection.getSnapshot()).toBe('auth-required');
    expect(connection.getReason()).toBe('auth-required');

    // Recovering from auth-required refreshes capabilities via 2-hop probe.
    native.mockClear();
    native
      .mockResolvedValueOnce(health())
      .mockResolvedValueOnce(capabilities(['v2']));
    await connection.check(true);
    expect(native.mock.calls.map(([u]) => u)).toEqual([
      'https://daemon/health',
      'https://daemon/capabilities',
    ]);
    expect(connection.getSnapshot()).toBe('available');
    expect(connection.recoveredCapabilities?.features).toEqual(['v2']);
  });
});
