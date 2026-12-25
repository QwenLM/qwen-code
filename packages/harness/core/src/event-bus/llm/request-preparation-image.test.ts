/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { ModelStreamMessage } from '../../provider/modelStreamRequest.js';
import { prepareImageFallbackMessages } from './request-preparation-image.js';
import { resolveSessionImagePath } from '../../utils/session-images.js';

it('reuses verified session images and recreates missing paths from inline data', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'image-fallback-'));
  try {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD/gAAAAASUVORK5CYII=', 'base64');
    const data = png.toString('base64');
    await writeFile(join(directory, 'existing.png'), png);
    await writeFile(join(directory, 'invalid.png'), 'text');
    await expect(resolveSessionImagePath(join(directory, 'nested'), '../existing.png')).resolves.toBeUndefined();
    const messages: ModelStreamMessage[] = [{ role: 'user', content: [
      { type: 'image', source: { type: 'base64', mediaType: 'image/png', data, sourcePath: 'existing.png' } },
      { type: 'image', source: { type: 'base64', mediaType: 'image/png', data, sourcePath: 'missing.png' } },
      { type: 'image', source: { type: 'base64', mediaType: 'image/png', data, sourcePath: 'invalid.png' } },
      { type: 'image', source: { type: 'url', url: `data:image/png;base64,${data}` } },
    ] }];
    const signal = new AbortController().signal;
    const [prepared] = await prepareImageFallbackMessages(messages, directory, signal);
    expect(prepared.role).toBe('user');
    if (prepared.role !== 'user' || typeof prepared.content === 'string') throw new Error('Expected user blocks');
    const paths = prepared.content.map((block) => block.type === 'image' && block.source.type === 'base64' && block.source.sourcePath);
    expect(paths[0]).toBe('existing.png');
    expect(paths[1]).toMatch(/^fallback-[a-f0-9]+\.png$/);
    expect(paths[2]).toBe(paths[1]);
    expect(paths[3]).toBe(paths[1]);
    expect(await readFile(join(directory, String(paths[1])))).toEqual(png);
    expect(prepared).not.toBe(messages[0]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
