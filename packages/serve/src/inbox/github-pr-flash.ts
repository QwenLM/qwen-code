/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer } from 'node:http';
import { once } from 'node:events';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createPrBudget } from './github-pr-usage.js';

export async function listenPrFlash(
  directory: string,
  model: string,
  upstream: URL,
  apiKey: string,
  options: Parameters<typeof createPrBudget>[0],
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
          signal: controller.signal,
          headers: {
            authorization: `Bearer ${apiKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(data),
        });
        if (!response.ok || !response.body) {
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
        charge.finish();
      }
      res.end();
    } catch (error) {
      if (res.headersSent) res.destroy();
      else res.writeHead(error instanceof SyntaxError ? 400 : 502).end();
    }
  });
  server.maxConnections = 4;
  server.listen(join(directory, 'model.sock'));
  await once(server, 'listening');
  return async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  };
}
