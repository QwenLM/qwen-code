/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { channel } from 'node:diagnostics_channel';
import { AsyncLocalStorage } from 'node:async_hooks';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { Agent, buildConnector, fetch } from 'undici';
import {
  telemetryPublicIp,
  captureNetworkPhaseTiming,
  observeNetworkConnector,
  type NetworkPhaseTiming,
} from './network-phase-timing.js';

const publish = (name: string, message: unknown) =>
  channel(`undici:${name}`).publish(message);
afterEach(() => vi.restoreAllMocks());

describe('request-scoped network phase timing', () => {
  it('reports unknown instead of zero for native/custom transports and preserves errors', async () => {
    const report = vi.fn(() => {
      throw new Error('telemetry broken');
    });
    expect(await captureNetworkPhaseTiming(async () => 'ok', report)).toBe(
      'ok',
    );
    expect(report).toHaveBeenCalledWith({ transport_timing: 'unobserved' });
    const failure = new Error('original network failure');
    await expect(
      captureNetworkPhaseTiming(async () => {
        throw failure;
      }, report),
    ).rejects.toBe(failure);
  });

  it('separates DNS observation, TCP, TLS, dispatch and response waits without logging URLs', async () => {
    let clock = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
    const report = vi.fn();
    const request = { method: 'GET' };
    const socket = Object.assign(new EventEmitter(), {
      remoteAddress: '8.8.8.8',
    }) as unknown as Socket;
    let ready!: buildConnector.Callback;
    const connector = observeNetworkConnector((_options, callback) => {
      ready = callback;
      return socket;
    });
    await captureNetworkPhaseTiming(async () => {
      publish('request:create', { request });
      clock = 5;
      connector(
        { hostname: 'host.test', port: '443', protocol: 'https:' },
        () => {},
      );
      clock = 15;
      socket.emit('lookup');
      clock = 35;
      socket.emit('connect');
      clock = 65;
      ready(null, socket);
      clock = 70;
      publish('client:sendHeaders', { request, socket });
      clock = 75;
      publish('request:bodySent', { request });
      clock = 175;
      publish('request:headers', { request });
    }, report);
    expect(report).toHaveBeenCalledWith({
      transport_timing: 'undici',
      transport_request_count: 1,
      peer_ip: '8.8.8.8',
      connection_reused: false,
      dispatch_wait_ms: 70,
      connection_setup_ms: 60,
      connect_to_lookup_ms: 10,
      tcp_connect_ms: 20,
      tls_handshake_ms: 30,
      request_send_ms: 5,
      response_wait_ms: 100,
    });
    const reused = {};
    await captureNetworkPhaseTiming(async () => {
      publish('request:create', { request: reused });
      clock = 180;
      publish('client:sendHeaders', { request: reused, socket });
    }, report);
    expect(report.mock.calls[1][0]).toMatchObject({
      connection_reused: true,
      dispatch_wait_ms: 5,
    });
    expect(report.mock.calls[1][0]).not.toHaveProperty('connection_setup_ms');
    expect(report.mock.calls[1][0]).not.toHaveProperty('tls_handshake_ms');
  });

  it('does not merge redirects or nested requests into one connection measurement', async () => {
    const report = vi.fn();
    await captureNetworkPhaseTiming(async () => {
      for (let i = 0; i < 5; i++)
        publish('request:create', { request: { method: 'GET' } });
    }, report);
    expect(report).toHaveBeenCalledWith({
      transport_timing: 'multiple_requests',
      transport_request_count: 5,
    });
  });

  it('keeps failure phases missing when no socket dispatch was observed', async () => {
    const report = vi.fn();
    const failure = new Error('connect timeout');
    await expect(
      captureNetworkPhaseTiming(async () => {
        publish('request:create', { request: { method: 'GET' } });
        throw failure;
      }, report),
    ).rejects.toBe(failure);
    expect(report).toHaveBeenCalledWith({
      transport_timing: 'undici',
      transport_request_count: 1,
    });
  });

  it('correlates concurrent real requests and observes reuse without changing dispatchers', async () => {
    const server = createServer((req, res) => {
      setTimeout(
        () => {
          res.end('ok');
        },
        req.url === '/slow' ? 80 : 0,
      );
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const agent = new Agent({
      connect: observeNetworkConnector(buildConnector({})),
      connections: 1,
    });
    async function request(path: string): Promise<NetworkPhaseTiming> {
      let timing!: NetworkPhaseTiming;
      const response = await captureNetworkPhaseTiming(
        () => fetch(origin + path, { dispatcher: agent }),
        (value) => {
          timing = value;
        },
      );
      expect(await response.text()).toBe('ok');
      return timing;
    }
    try {
      const fresh = await request('/first');
      expect(fresh).toMatchObject({
        transport_timing: 'undici',
        connection_reused: false,
      });
      expect(fresh.connection_setup_ms).toBeGreaterThanOrEqual(0);
      expect(fresh.tcp_connect_ms).toBeGreaterThanOrEqual(0);
      expect(fresh.connect_to_lookup_ms).toBeUndefined();
      expect(fresh.tls_handshake_ms).toBeUndefined();
      const [slow, queued] = await Promise.all([
        request('/slow'),
        request('/queued'),
      ]);
      expect(slow.connection_reused).toBe(true);
      expect(queued.connection_reused).toBe(true);
      expect(slow.response_wait_ms).toBeGreaterThanOrEqual(50);
      expect(queued.dispatch_wait_ms).toBeGreaterThanOrEqual(50);
      expect(queued.connection_setup_ms).toBeUndefined();
    } finally {
      await agent.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

it('falls back to the unchanged connector when the observation clock fails', async () => {
  const socket = {} as Socket;
  const connect = vi.fn(() => socket);
  const observed = observeNetworkConnector(connect);
  const callback = vi.fn();
  const options = { hostname: '127.0.0.1', protocol: 'http:', port: '80' };
  vi.spyOn(performance, 'now').mockImplementation(() => {
    throw new Error('clock failed');
  });
  await captureNetworkPhaseTiming(async () => {
    expect(observed(options, callback)).toBe(socket);
    expect(connect).toHaveBeenCalledExactlyOnceWith(options, callback);
  }, vi.fn());
});

it('sends exactly once if observation context setup fails', async () => {
  vi.spyOn(AsyncLocalStorage.prototype, 'run').mockImplementationOnce(() => {
    throw new Error('context setup failed');
  });
  const send = vi.fn(async () => 'ok');
  await expect(captureNetworkPhaseTiming(send, vi.fn())).resolves.toBe('ok');
  expect(send).toHaveBeenCalledOnce();
});

it('never retries a send that throws synchronously', async () => {
  const error = new Error('original send failure');
  const send = vi.fn(() => {
    throw error;
  });
  await expect(captureNetworkPhaseTiming(send, vi.fn())).rejects.toBe(error);
  expect(send).toHaveBeenCalledOnce();
});

it('preserves connector failure and callback arguments exactly', async () => {
  const error = new Error('original connector failure');
  const callback = vi.fn();
  const options = { hostname: '127.0.0.1', protocol: 'http:', port: '80' };
  const connect = vi.fn((_options, cb) => cb(error, null));
  await captureNetworkPhaseTiming(async () => {
    observeNetworkConnector(connect)(options, callback);
    expect(callback).toHaveBeenCalledExactlyOnceWith(error, null);
    expect(connect).toHaveBeenCalledOnce();
  }, vi.fn());
});

it('preserves caller cancellation and closes the actual connection without retrying', async () => {
  let receive!: () => void;
  let count = 0;
  const received = new Promise<void>((resolve) => {
    receive = resolve;
  });
  const server = createServer(() => {
    count++;
    receive();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const agent = new Agent({
    connect: observeNetworkConnector(buildConnector({})),
  });
  const controller = new AbortController();
  const reason = new Error('caller cancelled');
  const report = vi.fn();
  const pending = captureNetworkPhaseTiming(
    () =>
      fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, {
        dispatcher: agent,
        signal: controller.signal,
      }),
    report,
  );
  try {
    await received;
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(count).toBe(1);
    expect(report).toHaveBeenCalledOnce();
    expect(report.mock.calls[0][0]).not.toHaveProperty('response_wait_ms');
  } finally {
    await agent.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('leaves connectors unchanged outside captures and releases subscriptions', async () => {
  const names = [
    'undici:request:create',
    'undici:client:sendHeaders',
    'undici:request:bodySent',
    'undici:request:headers',
  ];
  const before = names.map((name) => channel(name).hasSubscribers);
  const socket = {} as Socket;
  const connect = vi.fn(() => socket);
  const observed = observeNetworkConnector(connect);
  const options = { hostname: '127.0.0.1', protocol: 'http:', port: '80' };
  const callback = vi.fn();
  expect(observed(options, callback)).toBe(socket);
  expect(connect).toHaveBeenCalledExactlyOnceWith(options, callback);
  expect(names.map((name) => channel(name).hasSubscribers)).toEqual(before);
  let finish!: () => void;
  const pending = captureNetworkPhaseTiming(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    vi.fn(),
  );
  connect.mockClear();
  expect(observed(options, callback)).toBe(socket);
  expect(connect).toHaveBeenCalledExactlyOnceWith(options, callback);
  await captureNetworkPhaseTiming(async () => {}, vi.fn());
  expect(names.every((name) => channel(name).hasSubscribers)).toBe(true);
  finish();
  await pending;
  expect(names.map((name) => channel(name).hasSubscribers)).toEqual(before);
});

it('omits private and reserved IPs while retaining public destination addresses', () => {
  for (const address of [
    '10.0.0.1',
    '172.16.0.1',
    '192.168.1.1',
    '127.0.0.1',
    '169.254.1.1',
    '100.64.0.1',
    '198.18.0.1',
    '::1',
    'fc00::1',
    'fe80::1',
    '::ffff:10.0.0.1',
    'invalid',
  ]) {
    expect(telemetryPublicIp(address)).toBeUndefined();
  }
  expect(telemetryPublicIp('8.8.8.8')).toBe('8.8.8.8');
  expect(telemetryPublicIp('2606:4700:4700::1111')).toBe(
    '2606:4700:4700::1111',
  );
});
