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
    // `observed.writable` is recorded, not asserted: it is a Node
    // implementation detail (measured `true` on 22.23.4 / 24.22.1 / 26.12.1
    // while `destroyed` was already true). Pinning it as an expectation
    // would invite "update the expectation" on a runtime that changes it,
    // which is also the edit that would silently bless dropping a disjunct.
    // The disjuncts are pinned by the value table below instead.
  });

  it.each([
    {
      label: 'response destroyed',
      res: { destroyed: true, socket: { writable: true } },
      expected: true,
    },
    {
      // A delivered response also reports destroyed; writableFinished is
      // what separates "the caller left" from "we already answered".
      label: 'response already delivered to a connected caller',
      res: {
        destroyed: true,
        writableFinished: true,
        socket: { writable: true },
      },
      expected: false,
    },
    {
      label: 'delivered and then the caller left',
      res: {
        destroyed: true,
        writableFinished: true,
        socket: { writable: false },
      },
      expected: false,
    },
    {
      label: 'socket writable end closed',
      res: { destroyed: false, socket: { writable: false } },
      expected: true,
    },
    {
      label: 'both halves connected',
      res: { destroyed: false, socket: { writable: true } },
      expected: false,
    },
    {
      label: 'no socket',
      res: { destroyed: false, socket: null },
      expected: false,
    },
    {
      label: 'destroyed without a socket',
      res: { destroyed: true, socket: null },
      expected: true,
    },
  ])('reads $label as disconnected=$expected', ({ res, expected }) => {
    // Each disjunct is pinned on its own: deleting
    // `|| res.socket?.writable === false` reds the socket-only row, and
    // deleting `res.destroyed` reds the destroyed-only rows.
    expect(
      isClientDisconnected(
        res as unknown as import('node:http').ServerResponse,
      ),
    ).toBe(expected);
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
