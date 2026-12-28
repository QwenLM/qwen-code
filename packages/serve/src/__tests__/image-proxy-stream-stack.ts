/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { connect } from 'node:net';

export const STREAM_TEST_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 8, 9, 10,
]);

export interface ArmedStream {
  started: Promise<void>;
  release: () => void;
}

export interface StreamingImageProxyStack {
  proxyPort: number;
  connects: () => number;
  openSockets: () => number;
  armStream: () => ArmedStream;
  close: () => Promise<void>;
}

async function listenLoopback(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Missing loopback port');
  }
  return address.port;
}

async function closeLoopback(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

export async function startStreamingImageProxyStack(): Promise<StreamingImageProxyStack> {
  let pending: {
    promise: Promise<void>;
    markStarted: () => void;
  } | null = null;
  const upstream = createServer(async (_req, res) => {
    res.writeHead(200, {
      'content-type': 'image/png',
      'content-length': STREAM_TEST_PNG.length,
    });
    if (pending) {
      const current = pending;
      pending = null;
      res.write(STREAM_TEST_PNG.subarray(0, 4));
      current.markStarted();
      await current.promise;
      res.end(STREAM_TEST_PNG.subarray(4));
      return;
    }
    res.end(STREAM_TEST_PNG);
  });
  const upstreamPort = await listenLoopback(upstream);

  let connects = 0;
  let openSockets = 0;
  const proxy = createServer((_req, res) => {
    res.statusCode = 502;
    res.end();
  });
  proxy.on('connect', (_req, clientSocket, head) => {
    connects += 1;
    openSockets += 1;
    clientSocket.once('close', () => {
      openSockets -= 1;
    });
    const upstreamSocket = connect(
      { host: '127.0.0.1', port: upstreamPort },
      () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) upstreamSocket.write(head);
        upstreamSocket.pipe(clientSocket);
        clientSocket.pipe(upstreamSocket);
      },
    );
    upstreamSocket.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstreamSocket.destroy());
    upstreamSocket.once('close', () => clientSocket.destroy());
    clientSocket.once('close', () => upstreamSocket.destroy());
  });
  const proxyPort = await listenLoopback(proxy);

  return {
    proxyPort,
    connects: () => connects,
    openSockets: () => openSockets,
    armStream: () => {
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      let release!: () => void;
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      pending = { promise, markStarted };
      return { started, release };
    },
    close: async () => {
      await Promise.all([closeLoopback(proxy), closeLoopback(upstream)]);
    },
  };
}
