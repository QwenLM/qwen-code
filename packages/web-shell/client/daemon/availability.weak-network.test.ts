/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @vitest-environment jsdom
 */

import http from 'node:http';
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
  it('stays available and probes normally when navigator.onLine is false without an offline event (loopback netns regression)', async () => {
    vi.useFakeTimers();
    setNavigatorOnLine(false);
    const native = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(health())
      .mockResolvedValueOnce(capabilities(['loopback-ok']));
    const connection = connectionWith(native);

    expect(connection.getSnapshot()).toBe('available');
    expect(connection.getReason()).toBeUndefined();

    await connection.check();
    expect(native.mock.calls.map(([u]) => u)).toEqual([
      'https://daemon/health',
      'https://daemon/capabilities',
    ]);
    expect(connection.getSnapshot()).toBe('available');
    expect(connection.getReason()).toBeUndefined();
    expect(connection.recoveredCapabilities?.features).toEqual(['loopback-ok']);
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

  it('does not issue a redundant reprobe when online arrives right as recovery publishes available', async () => {
    vi.useFakeTimers();
    setNavigatorOnLine(true);

    const native = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError('down'))
      .mockResolvedValueOnce(health())
      .mockResolvedValueOnce(capabilities(['already-recovered']));

    const connection = connectionWith(native);
    await connection.check();
    expect(connection.getSnapshot()).toBe('unavailable');

    let emittedOnlineOnRecovery = false;
    connection.subscribe(() => {
      if (
        !emittedOnlineOnRecovery &&
        connection.getSnapshot() === 'available'
      ) {
        emittedOnlineOnRecovery = true;
        window.dispatchEvent(new Event('online'));
      }
    });

    await vi.advanceTimersByTimeAsync(5_000);

    expect(emittedOnlineOnRecovery).toBe(true);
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

  it('trips offline without probing only after a real offline event, not from navigator.onLine alone', async () => {
    setNavigatorOnLine(false);
    const native = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(health())
      .mockResolvedValueOnce(capabilities(['netns-healthy']));
    const connection = connectionWith(native);
    const wrapped = connection.wrapFetch(async () => {
      throw new TypeError('Failed to fetch');
    });

    // Without an `offline` event, navigator.onLine=false must still probe and stay available.
    await expect(wrapped('https://daemon/goals')).rejects.toThrow(
      'Failed to fetch',
    );
    await connection.check();
    expect(connection.getSnapshot()).toBe('available');
    expect(connection.getReason()).toBeUndefined();
    expect(native).toHaveBeenCalledTimes(2);

    // Once a real browser `offline` event fires, it transitions immediately to offline and stops probing.
    native.mockClear();
    window.dispatchEvent(new Event('offline'));
    connection.reportFailure(new TypeError('Failed to fetch'));
    await connection.check();
    expect(connection.getSnapshot()).toBe('unavailable');
    expect(connection.getReason()).toBe('offline');
    expect(native).not.toHaveBeenCalled();

    // A manual check(true) that succeeds clears the latched offline state so subsequent checks work normally.
    native
      .mockResolvedValueOnce(health())
      .mockResolvedValueOnce(capabilities(['manual-retry-ok']));
    await connection.check(true);
    expect(connection.getSnapshot()).toBe('available');
    expect(connection.getReason()).toBeUndefined();
    native.mockClear();
    native.mockResolvedValueOnce(health());
    await connection.check();
    expect(native).toHaveBeenCalledTimes(1);
    expect(connection.getSnapshot()).toBe('available');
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

function createNodeHttpFetch(): typeof fetch {
  return (input, init) =>
    new Promise<Response>((resolve, reject) => {
      const url = new URL(String(input));
      const headers: Record<string, string> = {};
      if (init?.headers) {
        new Headers(init.headers).forEach((v, k) => {
          headers[k] = v;
        });
      }
      const signal = init?.signal;
      if (signal?.aborted) {
        reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
        return;
      }
      let settled = false;
      const req = http.request(
        {
          hostname: url.hostname,
          port: url.port,
          path: url.pathname + url.search,
          method: init?.method ?? 'GET',
          headers,
        },
        (res) => {
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              res.on('data', (chunk: Buffer) => {
                controller.enqueue(new Uint8Array(chunk));
              });
              res.on('end', () => {
                try {
                  controller.close();
                } catch {
                  // already errored/cancelled
                }
              });
              res.on('error', (err) => {
                try {
                  controller.error(err);
                } catch {
                  // ignore
                }
              });
              const onAbortStream = () => {
                req.destroy();
                try {
                  controller.error(
                    signal?.reason ?? new DOMException('Aborted', 'AbortError'),
                  );
                } catch {
                  // ignore
                }
              };
              signal?.addEventListener('abort', onAbortStream, { once: true });
            },
            cancel() {
              req.destroy();
            },
          });
          settled = true;
          const respHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) {
              for (const item of v) respHeaders.append(k, item);
            } else if (v !== undefined) {
              respHeaders.set(k, v);
            }
          }
          resolve(
            new Response(body, {
              status: res.statusCode ?? 200,
              headers: respHeaders,
            }),
          );
        },
      );
      const onAbortBeforeHeaders = () => {
        req.destroy();
        if (!settled) {
          settled = true;
          reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
        }
      };
      signal?.addEventListener('abort', onAbortBeforeHeaders, { once: true });
      req.on('error', (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
      req.end();
    });
}

describe('DaemonAvailability stalled partial-body probe recovery (real local HTTP)', () => {
  it.each(['health', 'capabilities'] as const)(
    'aborts a probe stuck reading a partial %s body so offline -> online recovers promptly',
    async (stalledLeg) => {
      setNavigatorOnLine(true);
      let healthCalls = 0;
      let capabilitiesCalls = 0;
      let stalledAttempts = 0;
      const stalledResponses: http.ServerResponse[] = [];

      const server = http.createServer((req, res) => {
        const url = req.url ?? '/';
        if (url === '/health') {
          healthCalls += 1;
          if (stalledLeg === 'health' && stalledAttempts === 0) {
            stalledAttempts += 1;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.write('{"');
            stalledResponses.push(res);
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'ok' }));
          return;
        }
        if (url === '/capabilities') {
          capabilitiesCalls += 1;
          if (stalledLeg === 'capabilities' && stalledAttempts === 0) {
            stalledAttempts += 1;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.write('{"');
            stalledResponses.push(res);
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ features: ['body-abort-recovered'] }));
          return;
        }
        res.writeHead(404);
        res.end();
      });

      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        throw new Error('Failed to bind local test HTTP server');
      }
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      try {
        const connection = connectionWith(
          createNodeHttpFetch(),
          baseUrl,
          undefined,
          { probeTimeoutsMs: [100] },
        );

        // Start probe; wait until server has sent 200 headers + 2 bytes of the stalled leg.
        void connection.check();
        const deadline = Date.now() + 2_000;
        while (stalledAttempts === 0 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 10));
        }
        expect(stalledAttempts).toBe(1);
        // Wait briefly so the 200 headers and first 2 bytes arrive at the client
        // and the probe is parked inside response.json() rather than pre-header fetch.
        await new Promise((r) => setTimeout(r, 25));

        // Trigger offline -> online while the first probe is stuck reading the partial body.
        setNavigatorOnLine(false);
        window.dispatchEvent(new Event('offline'));
        expect(connection.getSnapshot()).toBe('unavailable');
        expect(connection.getReason()).toBe('offline');

        setNavigatorOnLine(true);
        window.dispatchEvent(new Event('online'));

        // Within 250ms (without releasing the stalled first response), the old body read
        // must have been aborted and the new probe must restore availability.
        await new Promise((r) => setTimeout(r, 250));
        expect(healthCalls).toBeGreaterThanOrEqual(2);
        if (stalledLeg === 'capabilities') {
          expect(capabilitiesCalls).toBeGreaterThanOrEqual(2);
        }
        expect(connection.getSnapshot()).toBe('available');
        expect(connection.recoveredCapabilities?.features).toEqual([
          'body-abort-recovered',
        ]);
      } finally {
        for (const r of stalledResponses) {
          try {
            r.destroy();
          } catch {
            // ignore
          }
        }
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );
});
