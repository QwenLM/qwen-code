/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, afterEach, describe, it, expect } from 'vitest';
import { createWriteStream } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import yazl from 'yazl';
import { readBundle } from './input.js';
import { sha } from './bundle.js';
const describeContent = (data: Buffer) => ({
  sizeBytes: data.length,
  digest: sha(data),
});
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'session-bundle-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});
const history = Buffer.from('native record\n');
const image = Buffer.from([255, 0, 128, 128, 55]);
const entry = 'artifacts/workspace/图表/a.png';
function manifest() {
  return {
    format: 'qwen-session',
    version: 1,
    sourceSessionId: '11111111-1111-4111-8111-111111111111',
    title: 'Example',
    exportedAt: '2026-01-02T00:00:00Z',
    transcript: describeContent(history),
    artifactMode: 'complete',
    artifacts: [
      {
        artifactId: 'abc',
        title: '图表',
        kind: 'image',
        storage: 'workspace',
        status: 'included',
        file: { entry, relativePath: '图表/a.png', ...describeContent(image) },
      },
    ],
  };
}
async function custom(add: (zip: yazl.ZipFile) => void) {
  const file = path.join(dir, 'incoming.zip');
  const zip = new yazl.ZipFile();
  const ready = pipeline(zip.outputStream, createWriteStream(file));
  add(zip);
  zip.end();
  await ready;
  return file;
}

describe('portable session archive', () => {
  it('reads the history without unpacking a skipped file', async () => {
    const file = await custom((zip) => {
      zip.addBuffer(Buffer.from(JSON.stringify(manifest())), 'manifest.json', {
        compress: false,
      });
      zip.addBuffer(history, 'session.jsonl');
      zip.addBuffer(Buffer.alloc(image.length), entry);
    });
    expect((await readBundle(file, 'x.zip')).history).toBe(history.toString());
    expect(await readdir(dir)).toEqual(['incoming.zip']);
    await expect(readBundle(file, 'x.zip', dir)).rejects.toThrow();
    expect(await readdir(dir)).toEqual(['incoming.zip']);
  });
  it.each([
    'duplicate',
    'unexpected',
    'link',
    'corrupt-history',
    'future',
    'diagnostic',
  ])('rejects %s archives even in history-only mode', async (kind) => {
    const file = await custom((zip) => {
      const info = manifest();
      if (kind === 'future') Object.assign(info, { version: 9 });
      if (kind !== 'diagnostic')
        zip.addBuffer(Buffer.from(JSON.stringify(info)), 'manifest.json', {
          compress: false,
        });
      zip.addBuffer(
        kind === 'corrupt-history' ? Buffer.alloc(history.length) : history,
        'session.jsonl',
      );
      zip.addBuffer(image, entry, kind === 'link' ? { mode: 0o120777 } : {});
      if (kind === 'duplicate') zip.addBuffer(history, 'session.jsonl');
      if (kind === 'unexpected') zip.addBuffer(image, 'private.txt');
    });
    await expect(readBundle(file, 'x.zip')).rejects.toThrow();
  });
});
