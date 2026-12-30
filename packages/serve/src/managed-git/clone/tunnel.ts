/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer } from 'node:http';
import { connect, type Socket } from 'node:net';
import { once } from 'node:events';

export async function openTunnel(path: string) {
  const sockets = new Set<Socket>();
  const server = createServer((req) => req.destroy());
  server.maxConnections = 8;
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.on('connect', (req, client, head) => {
    if (
      req.url !== 'github.com:443' ||
      head.length ||
      req.headers['proxy-authorization']
    ) {
      client.destroy();
      return;
    }
    const upstream = connect(path);
    const close = () => {
      upstream.destroy();
      client.destroy();
    };
    for (const stream of [client, upstream]) {
      stream.on('error', close);
      stream.on('close', close);
    }
    upstream.once('connect', () => {
      client.write('HTTP/1.1 200 Connection established\r\n\r\n');
      upstream.pipe(client).pipe(upstream);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    server.close();
    throw new Error('Clone unavailable');
  }
  return {
    proxy: `http://127.0.0.1:${addr.port}`,
    close() {
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}
