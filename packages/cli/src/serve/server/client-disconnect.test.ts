/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { isClientDisconnected } from './client-disconnect.js';

describe('isClientDisconnected', () => {
  const servers: http.Server[] = [];

  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map((s) => new Promise((r) => s.close(r))),
    );
  });

  it('reports a caller that finished the POST and then closed the socket, where res.writable still reads true', async () => {
    // The regression this pins: guards keyed on `!res.writable` never fired,
    // because `writable` is an own data property that stays true after a
    // disconnect. Both readings are captured from the SAME response so the
    // negative control cannot drift from the positive one.
    let observed!: { disconnected: boolean; writable: boolean };
    const seen = new Promise<void>((resolve) => {
      const server = http.createServer((req, res) => {
        // Drain the body so the caller has finished sending before it closes,
        // which is the shape `req.aborted` misses.
        req.resume();
        res.once('close', () => {
          observed = {
            disconnected: isClientDisconnected(res),
            writable: res.writable,
          };
          resolve();
        });
      });
      servers.push(server);
      server.listen(0, '127.0.0.1', () => {
        const port = (server.address() as AddressInfo).port;
        const body = JSON.stringify({ worktree: { slug: 'x' } });
        const clientReq = http.request({
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: '/session',
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
          },
        });
        clientReq.on('error', () => {});
        clientReq.write(body);
        clientReq.end(() => clientReq.destroy());
      });
    });

    await seen;
    expect(observed.disconnected).toBe(true);
    // Negative control: the predicate this replaced would have said "still
    // writable" here, so the guard would not have run.
    expect(observed.writable).toBe(true);
  });

  it('reports false for a response whose caller is still connected', async () => {
    let observed!: boolean;
    const seen = new Promise<void>((resolve) => {
      const server = http.createServer((_req, res) => {
        observed = isClientDisconnected(res);
        resolve();
        res.statusMessage = 'OK';
        res.statusCode = 200;
        res.end('{}');
      });
      servers.push(server);
      server.listen(0, '127.0.0.1', () => {
        const port = (server.address() as AddressInfo).port;
        const clientReq = http.request({
          host: '127.0.0.1',
          port,
          method: 'GET',
          path: '/health',
        });
        clientReq.on('error', () => {});
        clientReq.on('response', (r) => r.resume());
        clientReq.end();
      });
    });

    await seen;
    expect(observed).toBe(false);
  });
});
