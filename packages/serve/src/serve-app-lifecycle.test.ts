/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer, get, request } from 'node:http';
import { connect as netConnect, type Socket as NetSocket } from 'node:net';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getServeAppLifecycle,
  installServeAppLifecycle,
} from './serve-app-lifecycle.js';
import { WorktreeRetentionFlushError } from './server/workspace-shutdown.js';

const servers = new Set<ReturnType<typeof createServer>>();

afterEach(async () => {
  await Promise.all(
    [...servers].map(
      (server) =>
        new Promise<void>((resolve) => {
          if (!server.listening) {
            resolve();
            return;
          }
          server.close(() => resolve());
        }),
    ),
  );
  servers.clear();
});

describe('ServeAppLifecycle', () => {
  it('opens boot only after the bound listener and host startup are ready', async () => {
    const app = express();
    const lifecycle = installServeAppLifecycle(app);
    let markReady: (() => void) | undefined;
    const startupReady = new Promise<void>((resolve) => {
      markReady = resolve;
    });
    const onAdmitted = vi.fn();
    const admitted = lifecycle.whenAdmitted().then(onAdmitted);
    const server = createServer(app);
    servers.add(server);
    lifecycle.bindServer(server, { startupReady });
    const boot = vi.fn(async () => undefined);
    lifecycle.setBootStarter(boot);

    server.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    expect(boot).not.toHaveBeenCalled();
    expect(onAdmitted).not.toHaveBeenCalled();
    markReady?.();
    await lifecycle.awaitBootAdmission();
    await admitted;
    expect(onAdmitted).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(boot).toHaveBeenCalledOnce());
  });

  it('rejects unbound, already-listening, and duplicate binding', async () => {
    const app = express();
    const lifecycle = installServeAppLifecycle(app);
    await expect(lifecycle.awaitBootAdmission()).rejects.toMatchObject({
      code: 'conversation_runtime_unavailable',
    });

    const listening = createServer(app);
    servers.add(listening);
    listening.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => listening.once('listening', resolve));
    expect(() => lifecycle.bindServer(listening)).toThrow(/before its first/);

    const otherApp = express();
    const otherLifecycle = installServeAppLifecycle(otherApp);
    const first = createServer(otherApp);
    const second = createServer(otherApp);
    servers.add(first);
    servers.add(second);
    otherLifecycle.bindServer(first);
    expect(() => otherLifecycle.bindServer(second)).toThrow(/one server/);

    const closedLifecycle = installServeAppLifecycle(express());
    await Promise.all([
      expect(closedLifecycle.whenAdmitted()).rejects.toThrow(),
      closedLifecycle.close(),
    ]);
    expect(() => closedLifecycle.bindServer(createServer())).toThrow(
      /before its first listen/,
    );
  });

  it('runs direct-embed cleanup after a pre-listen server error', async () => {
    const app = express();
    const lifecycle = installServeAppLifecycle(app);
    const server = createServer(app);
    servers.add(server);
    const drain = vi.fn(async () => undefined);
    const boot = vi.fn(async () => undefined);
    lifecycle.setAppDrain(drain);
    lifecycle.setBootStarter(boot);
    lifecycle.bindServer(server);

    server.emit('error', new Error('listen failed'));
    await lifecycle.close();

    expect(drain).toHaveBeenCalledOnce();
    expect(boot).not.toHaveBeenCalled();
  });

  it('waits for listener, app, and host drain before completing close', async () => {
    const app = express();
    const lifecycle = installServeAppLifecycle(app);
    const server = createServer(app);
    servers.add(server);
    let releaseApp: (() => void) | undefined;
    let releaseHost: (() => void) | undefined;
    const appDrain = new Promise<void>((resolve) => {
      releaseApp = resolve;
    });
    const hostDrain = new Promise<void>((resolve) => {
      releaseHost = resolve;
    });
    const closed = vi.fn();
    lifecycle.setAppDrain(() => appDrain);
    lifecycle.bindServer(server, { drainHost: () => hostDrain });
    server.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));

    const close = lifecycle.close().then(closed);
    await vi.waitFor(() => expect(server.listening).toBe(false));
    expect(closed).not.toHaveBeenCalled();
    releaseApp?.();
    await Promise.resolve();
    expect(closed).not.toHaveBeenCalled();
    releaseHost?.();
    await close;
    expect(closed).toHaveBeenCalledOnce();
  });

  it('uses the same cleanup when the embed closes the server directly', async () => {
    const app = express();
    const lifecycle = installServeAppLifecycle(app);
    const server = createServer(app);
    servers.add(server);
    const drain = vi.fn(async () => undefined);
    lifecycle.setAppDrain(drain);
    lifecycle.bindServer(server);
    server.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));

    server.close();
    await lifecycle.close();
    expect(drain).toHaveBeenCalledOnce();
    expect(getServeAppLifecycle(app)).toBe(lifecycle);
  });

  it('force-closes active connections when an embed listener is already closing', async () => {
    const app = express();
    let requestStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      requestStarted = resolve;
    });
    app.get('/hold', () => requestStarted?.());
    const lifecycle = installServeAppLifecycle(app);
    const server = createServer(app);
    servers.add(server);
    lifecycle.bindServer(server);
    server.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No address');
    const client = get(`http://127.0.0.1:${address.port}/hold`);
    client.on('error', () => undefined);
    await started;

    server.close();
    expect(server.listening).toBe(false);
    await lifecycle.close({ timeoutMs: 0 });

    expect(server.listening).toBe(false);
    client.destroy();
  });

  it('force-closes a non-answering upgraded peer when an embed listener is already closing', async () => {
    // waitForClosingListener() is the second force-close call site; only
    // closeListener() had an upgraded-peer pin. The upgrade is accepted raw
    // so no ws server owns the socket and only the tracked-destroy sweep
    // can release it.
    const app = express();
    const lifecycle = installServeAppLifecycle(app);
    const server = createServer(app);
    servers.add(server);
    server.on('upgrade', (_req, socket) => {
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
      );
    });
    lifecycle.bindServer(server);
    server.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No address');
    const client = await new Promise<NetSocket>((resolve, reject) => {
      const sock = netConnect(address.port, '127.0.0.1', () => {
        sock.write(
          'GET /acp HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
        );
      });
      sock.once('data', () => resolve(sock));
      sock.once('error', reject);
    });
    try {
      server.close();
      expect(server.listening).toBe(false);
      await lifecycle.close({ timeoutMs: 0 });
      expect(server.listening).toBe(false);
    } finally {
      client.destroy();
    }
  });

  it('prunes closed sockets before the shutdown force-close sweep', async () => {
    const lifecycle = installServeAppLifecycle(express());
    const server = createServer();
    servers.add(server);
    const accepted: NetSocket[] = [];
    server.on('connection', (socket) => accepted.push(socket));
    lifecycle.bindServer(server);
    server.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No address');
    const connectClient = () =>
      new Promise<NetSocket>((resolve, reject) => {
        const client = netConnect(address.port, '127.0.0.1', () =>
          resolve(client),
        );
        client.once('error', reject);
      });

    const firstClient = await connectClient();
    let secondClient: NetSocket | undefined;
    try {
      await vi.waitFor(() => expect(accepted).toHaveLength(1));
      const closedSocket = accepted[0]!;
      const closed = new Promise<void>((resolve) => {
        closedSocket.once('close', resolve);
      });
      firstClient.destroy();
      await closed;
      const destroyClosed = vi.spyOn(closedSocket, 'destroy');

      // A second live socket keeps the force timer necessary and observable.
      secondClient = await connectClient();
      await vi.waitFor(() => expect(accepted).toHaveLength(2));
      await lifecycle.close({ timeoutMs: 0 });

      expect(destroyClosed).not.toHaveBeenCalled();
    } finally {
      firstClient.destroy();
      secondClient?.destroy();
      await lifecycle.close({ timeoutMs: 0 }).catch(() => undefined);
    }
  });

  it('starts every drain and listener close when one drain throws synchronously', async () => {
    const app = express();
    const lifecycle = installServeAppLifecycle(app);
    const server = createServer(app);
    servers.add(server);
    const hostDrain = vi.fn(async () => undefined);
    lifecycle.setAppDrain(() => {
      throw new Error('app drain failed');
    });
    lifecycle.bindServer(server, { drainHost: hostDrain });
    server.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));

    await expect(lifecycle.close()).rejects.toThrow('app drain failed');
    expect(hostDrain).toHaveBeenCalledOnce();
    expect(server.listening).toBe(false);
  });

  it('keeps the listener and retries after pending ownership capture fails', async () => {
    const app = express();
    const lifecycle = installServeAppLifecycle(app);
    const server = createServer(app);
    servers.add(server);
    const hostDrain = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(
        new WorktreeRetentionFlushError([new Error('capture refused')]),
      )
      .mockResolvedValue(undefined);
    lifecycle.bindServer(server, { drainHost: hostDrain });
    server.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const options = { deferCloseUntilDrain: () => true };

    await expect(lifecycle.close(options)).rejects.toBeInstanceOf(
      WorktreeRetentionFlushError,
    );
    expect(server.listening).toBe(true);

    await expect(lifecycle.close(options)).resolves.toBeUndefined();
    expect(server.listening).toBe(false);
    expect(hostDrain).toHaveBeenCalledTimes(2);
  });

  it('tracks an explicit boot retry after the automatic attempt fails', async () => {
    const app = express();
    const lifecycle = installServeAppLifecycle(app);
    const server = createServer(app);
    servers.add(server);
    const automaticBoot = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error('first boot failed'))
      .mockResolvedValue(undefined);
    lifecycle.setBootStarter(automaticBoot);
    lifecycle.bindServer(server);
    server.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    await vi.waitFor(() => expect(automaticBoot).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(lifecycle.getBootPromise()).toBeUndefined());

    await expect(lifecycle.startBoot(automaticBoot)).resolves.toBeUndefined();
    expect(automaticBoot).toHaveBeenCalledTimes(2);
  });

  it('waits for an explicit boot retry before completing close', async () => {
    const app = express();
    const lifecycle = installServeAppLifecycle(app);
    const server = createServer(app);
    servers.add(server);
    let finishBoot: (() => void) | undefined;
    const bootPending = new Promise<void>((resolve) => {
      finishBoot = resolve;
    });
    const boot = vi.fn(() => bootPending);
    const closed = vi.fn();
    lifecycle.bindServer(server);
    server.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));

    const retry = lifecycle.startBoot(boot);
    await vi.waitFor(() => expect(boot).toHaveBeenCalledOnce());
    const close = lifecycle.close().then(closed);
    await vi.waitFor(() => expect(server.listening).toBe(false));
    expect(closed).not.toHaveBeenCalled();
    finishBoot?.();
    await retry;
    await close;
    expect(closed).toHaveBeenCalledOnce();
  });

  it('rejects a late boot after shutdown has sealed admission', async () => {
    const app = express();
    const lifecycle = installServeAppLifecycle(app);
    const server = createServer(app);
    servers.add(server);
    lifecycle.bindServer(server);
    server.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));

    await lifecycle.close();
    const boot = vi.fn(async () => undefined);
    await expect(lifecycle.startBoot(boot)).rejects.toMatchObject({
      code: 'conversation_runtime_unavailable',
    });
    expect(boot).not.toHaveBeenCalled();
  });

  it('maps host startup failure to the structured unavailable error', async () => {
    const app = express();
    const lifecycle = installServeAppLifecycle(app);
    const server = createServer(app);
    servers.add(server);
    let rejectStartup: ((error: Error) => void) | undefined;
    const startupReady = new Promise<void>((_resolve, reject) => {
      rejectStartup = reject;
    });
    lifecycle.bindServer(server, { startupReady });
    server.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));

    const admission = lifecycle.awaitBootAdmission();
    rejectStartup?.(new Error('private startup detail'));

    await expect(admission).rejects.toMatchObject({
      code: 'conversation_runtime_unavailable',
      retryable: true,
    });
  });

  it('keeps the request-handler fall-through for upgrades while no transport owns them', async () => {
    const app = express();
    app.use((_req, res) => {
      res.status(404).type('text/plain').send('Not Found');
    });
    const lifecycle = installServeAppLifecycle(app);
    const server = createServer(app);
    servers.add(server);
    lifecycle.bindServer(server);
    server.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const { port } = server.address() as { port: number };

    const req = request({
      host: '127.0.0.1',
      port,
      path: '/acp',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version': '13',
      },
    });
    const response = new Promise<number>((resolve, reject) => {
      req.on('response', (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('upgrade', (_res, socket) => {
        socket.destroy();
        reject(new Error('upgrade emitted instead of request fall-through'));
      });
      req.on('error', reject);
    });
    req.end();
    // A suppressed fall-through parks the upgrade with no response at all;
    // report that cause explicitly instead of burning the test timeout.
    let timer: NodeJS.Timeout | undefined;
    const bounded = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new Error(
              'upgrade request got no response; request-handler fall-through suppressed',
            ),
          ),
        2_000,
      );
    });
    try {
      const status = await Promise.race([response, bounded]);
      expect(status).toBe(404);
    } finally {
      clearTimeout(timer);
      req.destroy();
    }
    await lifecycle.close();
  });

  it('opens boot admission and runs drains cleanly in listener-less mode', async () => {
    const app = express();
    const lifecycle = installServeAppLifecycle(app);
    const events: string[] = [];
    lifecycle.addAppDrain(async () => {
      events.push('app-drain');
    });
    let markReady!: () => void;
    const startupReady = new Promise<void>((resolve) => {
      markReady = resolve;
    });
    lifecycle.bindListenerless({
      startupReady,
      drainHost: async () => {
        events.push('host-drain');
      },
    });
    const admission = lifecycle.awaitBootAdmission();
    markReady();
    await admission;
    await lifecycle.close();
    expect(events).toEqual(['app-drain', 'host-drain']);
  });

  it('reports listener closure accurately after drain errors, listener errors, and listener-less close', async () => {
    const app1 = express();
    const lifecycle1 = installServeAppLifecycle(app1);
    const server1 = createServer(app1);
    servers.add(server1);
    lifecycle1.bindServer(server1, {
      drainHost: async () => {
        throw new Error('ACP child process shutdown failed');
      },
    });
    await new Promise<void>((resolve) =>
      server1.listen(0, '127.0.0.1', resolve),
    );
    expect(lifecycle1.isListenerClosed()).toBe(false);
    await expect(lifecycle1.close()).rejects.toThrow(
      'ACP child process shutdown failed',
    );
    expect(lifecycle1.isListenerClosed()).toBe(true);

    const app2 = express();
    const lifecycle2 = installServeAppLifecycle(app2);
    const server2 = createServer(app2);
    servers.add(server2);
    lifecycle2.bindServer(server2);
    await new Promise<void>((resolve) =>
      server2.listen(0, '127.0.0.1', resolve),
    );
    const originalClose = server2.close.bind(server2);
    vi.spyOn(server2, 'close').mockImplementation(((
      cb?: (err?: Error) => void,
    ) => {
      cb?.(new Error('listener close error'));
      return server2;
    }) as typeof server2.close);
    await expect(lifecycle2.close()).rejects.toThrow('listener close error');
    expect(lifecycle2.isListenerClosed()).toBe(false);
    await new Promise<void>((resolve) => originalClose(() => resolve()));

    const app3 = express();
    const lifecycle3 = installServeAppLifecycle(app3);
    lifecycle3.bindListenerless({
      drainHost: async () => {
        throw new Error('host drain failed');
      },
    });
    expect(lifecycle3.isListenerClosed()).toBe(false);
    await expect(lifecycle3.close()).rejects.toThrow('host drain failed');
    expect(lifecycle3.isListenerClosed()).toBe(true);
  });

  it('treats a bound server that never listened as closed once sealed', async () => {
    const app = express();
    const lifecycle = installServeAppLifecycle(app);
    const server = createServer(app);
    servers.add(server);
    lifecycle.bindServer(server);

    expect(lifecycle.isListenerClosed()).toBe(false);
    lifecycle.sealBoot();
    expect(lifecycle.isListenerClosed()).toBe(true);
    // closeListener() shares this predicate, so the same controller must also
    // resolve without ever touching the never-opened socket.
    await expect(lifecycle.close()).resolves.toBeUndefined();
  });
});
