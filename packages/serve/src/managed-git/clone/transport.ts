/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Readable } from 'node:stream';
import { run, type Context } from './clone.js';

export async function exchange(
  stream: Readable,
  ctx: Context,
  qwenVersion: string,
) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    if (!Buffer.isBuffer(chunk) || (size += chunk.length) > 65536)
      throw new Error('Invalid frame');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  const request: unknown = JSON.parse(bytes.toString('utf8'));
  if (!request || typeof request !== 'object' || !('gitClone' in request))
    throw new Error('Invalid frame');
  const inner = request.gitClone;
  if (
    !inner ||
    typeof inner !== 'object' ||
    !('url' in inner) ||
    typeof inner.url !== 'string'
  )
    throw new Error('Invalid frame');
  const input = { operation: 'cloneStart', url: inner.url } as const;
  const expected = {
    gitClone: {
      operation: input.operation,
      protocolVersion: 1,
      url: input.url,
    },
    protocolVersion: 1,
  };
  if (!bytes.equals(Buffer.from(JSON.stringify(expected))))
    throw new Error('Invalid frame');
  const answer = await run(ctx, input);
  return (
    JSON.stringify({
      protocolVersion: 1,
      ok: true,
      result: { qwenVersion, gitClone: { protocolVersion: 1, ...answer } },
    }) + '\n'
  );
}
