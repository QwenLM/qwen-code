/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const [tracePath, behavior, delayMs] = process.argv.slice(2);

function reply(id, body, done) {
  process.stdout.write(
    JSON.stringify({ jsonrpc: '2.0', id, ...body }) + '\n',
    done,
  );
}

const unsupported = { error: { code: -32601, message: 'Method not found' } };
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  appendFileSync(tracePath, JSON.stringify([process.pid, method]) + '\n');

  if (method === 'server/discover') {
    if (behavior === 'modern') {
      reply(id, {
        result: {
          supportedVersions: ['2026-07-28'],
          capabilities: { tools: {} },
        },
      });
    } else if (
      behavior === 'method-not-found' ||
      behavior === 'reply-then-close'
    ) {
      reply(id, unsupported);
    } else if (behavior === 'wrong-id') {
      reply('unrelated-probe', unsupported);
    }
  } else if (method === 'initialize') {
    if (behavior === 'close' || behavior === 'reply-then-close') {
      process.exit(0);
    } else {
      setTimeout(
        () =>
          reply(id, {
            result: {
              protocolVersion: '2025-06-18',
              capabilities: { tools: {} },
              serverInfo: { name: 'legacy-peer', version: '1' },
            },
          }),
        Number(delayMs),
      );
    }
  } else if (method === 'tools/call' && params.name === 'ping') {
    reply(id, { result: { content: [{ type: 'text', text: 'pong' }] } });
  }
});
