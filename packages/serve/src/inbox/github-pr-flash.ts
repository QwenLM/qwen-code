/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer } from 'node:http';
import { once } from 'node:events';
import { lstat, unlink } from 'node:fs/promises';
import { connect } from 'node:net';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createPrBudget } from './github-pr-usage.js';

const DEFAULT_REQUEST_TIMEOUT_MS = 300_000;
const SOCKET_PROBE_TIMEOUT_MS = 1000;

async function clearStaleSocket(path: string) {
  const stats = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return;
    throw error;
  });
  if (!stats?.isSocket()) return;
  const live = await new Promise<boolean>((resolve, reject) => {
    const socket = connect(path);
    socket.setTimeout(SOCKET_PROBE_TIMEOUT_MS, () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', (error: NodeJS.ErrnoException) => {
      socket.destroy();
      if (error.code === 'ECONNREFUSED' || error.code === 'ENOENT')
        resolve(false);
      else reject(error);
    });
  });
  if (!live) {
    await unlink(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}

export async function listenPrFlash(
  directory: string,
  model: string,
  upstream: URL,
  apiKey: string,
  options: Parameters<typeof createPrBudget>[0] & {
    requestTimeoutMs?: number;
  },
) {
  const admit = createPrBudget(options);
  if (
    !model.trim() ||
    !apiKey ||
    upstream.protocol !== 'https:' ||
    upstream.username ||
    upstream.password ||
    upstream.search ||
    upstream.hash
  )
    throw new Error('Invalid Flash route');
  const target = new URL(upstream);
  target.pathname = target.pathname.replace(/\/$/, '') + '/chat/completions';
  const server = createServer(async (req, res) => {
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    try {
      if (
        req.method !== 'POST' ||
        req.url !== '/v1/chat/completions' ||
        req.headers['content-encoding']
      ) {
        res.writeHead(403).end();
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 8388608) {
          res.writeHead(413).end();
          return;
        }
        chunks.push(chunk);
      }
      const data: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (
        !data ||
        typeof data !== 'object' ||
        !('model' in data) ||
        data.model !== model ||
        'models' in data ||
        'fallback' in data ||
        'provider' in data
      ) {
        res.writeHead(403).end();
        return;
      }
      const stream = 'stream' in data && data.stream === true;
      const charge = admit(stream);
      if (!charge) {
        res.writeHead(429).end();
        return;
      }
      const deadline = new AbortController();
      const timer = setTimeout(() => {
        deadline.abort();
        res.destroy();
      }, options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
      try {
        if (stream) {
          const existing = 'stream_options' in data && data.stream_options;
          Object.assign(data, {
            stream_options: {
              ...(typeof existing === 'object' ? existing : {}),
              include_usage: true,
            },
          });
        }
        const response = await fetch(target, {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.any([controller.signal, deadline.signal]),
          headers: {
            authorization: `Bearer ${apiKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(data),
        });
        if (!response.ok) {
          try {
            charge.refuse();
            res.writeHead(response.status || 502).end();
          } finally {
            if (response.body) {
              void response.body.cancel().catch(() => {});
            }
          }
          return;
        }
        if (!response.body) {
          res.writeHead(502).end();
          return;
        }
        res.setHeader(
          'content-type',
          stream ? 'text/event-stream' : 'application/json',
        );
        const source = Readable.from(response.body);
        await pipeline(source, charge.meter, res, { end: false });
      } finally {
        clearTimeout(timer);
        charge.finish();
      }
      res.end();
    } catch (error) {
      if (res.headersSent || res.destroyed) res.destroy();
      else res.writeHead(error instanceof SyntaxError ? 400 : 502).end();
    }
  });
  server.maxConnections = 4;
  const socketPath = join(directory, 'model.sock');
  await clearStaleSocket(socketPath);
  server.listen(socketPath);
  await once(server, 'listening');
  return async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  };
}
