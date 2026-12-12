/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it, vi } from 'vitest';
import { RestSseTransport } from '../../src/daemon/RestSseTransport.js';

it.each(['headers', 'body'])(
  'withdraws mux during a real subscription POST waiting for %s',
  async (phase) => {
    const requests: string[] = [];
    let started!: () => void;
    const pending = new Promise<void>((resolve) => {
      started = resolve;
    });
    const server = createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      if (req.url === '/events/multiplex') {
        if (requests.length > 1) {
          res.writeHead(409);
          res.end('unexpected mux retry');
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'X-Qwen-SSE-Stream-Id': 'stream-1',
          'X-Qwen-Mux-Stream-Token': 'test-token',
        });
        res.write(': ready\n\n');
      } else if (req.method === 'POST') {
        req.resume();
        if (phase === 'body') res.write('{');
        else started();
      } else if (req.method === 'DELETE') {
        res.end('{}');
      } else {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(': heartbeat\n\n');
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const transport = new RestSseTransport(
      `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      undefined,
      async (url, init) => {
        const response = await fetch(url, init);
        if (init?.method === 'POST') setImmediate(started);
        return response;
      },
    );
    try {
      transport.setMultiplexEnabled(true);
      const callback = vi.fn();
      const task = transport
        .subscribeEvents('session', {
          onEpoch: callback,
          onEventStreamReady: callback,
          onSseStreamAccepted: callback,
        })
        .next();
      await pending;
      transport.setMultiplexEnabled(false);
      await expect(task).resolves.toMatchObject({ done: true });
      expect(callback).not.toHaveBeenCalled();
      await transport.subscribeEvents('session').next();
      expect(requests.filter((r) => !r.startsWith('DELETE'))).toEqual([
        'GET /events/multiplex',
        'POST /events/multiplex/stream-1/subscriptions',
        'GET /session/session/events',
      ]);
    } finally {
      transport.dispose();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);
