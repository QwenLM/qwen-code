/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { getUserAutoMemoryRoot } from './paths.js';
import { scanAutoMemoryIndexDocumentsFromRoot } from './structured-scan.js';
import { planUserBatch } from './dream-batch-planner.js';
import {
  applyDreamOperations,
  DREAM_OPERATIONS_FILENAME,
} from './dream-operations.js';

let base: string;
let root: string;
const body = `---
name: fixture
description: ${'useful '.repeat(20)}
type: user
category: basic_information
keywords: [fixture,example]
usage_scenarios: [testing]
---
hello`;
beforeEach(async () => {
  base = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'memory-utility-')),
  );
  vi.stubEnv('QWEN_CODE_MEMORY_BASE_DIR', base);
  vi.stubEnv('QWEN_CODE_MEMORY_LOCAL', '0');
  root = getUserAutoMemoryRoot();
  await fs.mkdir(root);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(base, { recursive: true, force: true });
});
it('rotates a bounded backlog after observation, protects pinned, active and surfaced files', () => {
  const doc = { valid: true, content: 'text', mtimeMs: 1, keywordCount: 2 };
  const snapshot = new Map<string, typeof doc>(
    Array.from({ length: 1300 }, (_, i) => [`${i}.md`, doc] as const),
  );
  snapshot.set('pinned/a.md', doc);
  const now = Date.now();
  const entries = new Map([
    ['0.md', { readCount: 1, lastReadAt: now, lastSurfacedAt: 0 }],
    ['1.md', { readCount: 0, lastReadAt: 0, lastSurfacedAt: now }],
  ]);
  const batch = (round: number, since = 1) =>
    planUserBatch(snapshot, { entries, since }, round, 120, now);
  expect(batch(0, now).archive.size).toBe(0);
  snapshot.set('latest.md', { ...doc, mtimeMs: now });
  expect(batch(1, now).prompt).toContain('latest.md');
  expect(batch(1, now).prompt).not.toEqual(batch(0, now).prompt);
  expect(batch(0).archive.size).toBe(15);
  expect(batch(0).prompt).not.toContain('pinned/a.md');
  expect(batch(0).archive.has('0.md')).toBe(false);
  expect(batch(0).archive.has('1.md')).toBe(false);
  expect([...batch(1).archive].some((k) => batch(0).archive.has(k))).toBe(
    false,
  );
});
it('cannot bypass the user archive allowlist with a plain deletion', async () => {
  const file = path.join(root, 'keep.md');
  await fs.writeFile(file, body);
  await fs.writeFile(
    path.join(root, DREAM_OPERATIONS_FILENAME),
    JSON.stringify({ version: 1, delete: ['keep.md'], operations: [] }),
  );
  await expect(
    applyDreamOperations(
      root,
      new Map([['keep.md', { content: body }]]),
      undefined,
      undefined,
      new Set(),
    ),
  ).rejects.toThrow('validated replacement');
  expect(await fs.readFile(file, 'utf8')).toBe(body);
});
it('cleans up newly created archive backups when a pre-unlink check fails', async () => {
  const first = path.join(root, 'a.md');
  const second = path.join(root, 'b.md');
  await fs.writeFile(first, body);
  await fs.writeFile(second, body);
  await fs.writeFile(
    path.join(root, DREAM_OPERATIONS_FILENAME),
    JSON.stringify({
      version: 1,
      delete: [],
      operations: [],
      archive: ['a.md', 'b.md'],
    }),
  );
  await expect(
    applyDreamOperations(
      root,
      new Map([
        ['a.md', { content: body }],
        ['b.md', { content: body }],
      ]),
      undefined,
      async () => {
        throw new Error('pre-delete failure');
      },
      new Set(['a.md', 'b.md']),
    ),
  ).rejects.toThrow('pre-delete failure');
  expect(await fs.readFile(first, 'utf8')).toBe(body);
  expect(await fs.readFile(second, 'utf8')).toBe(body);
  expect(await fs.readdir(path.join(root, 'archive'))).toEqual([]);
});
it('cleans up backups when source verification fails before any unlink', async () => {
  const first = path.join(root, 'a.md');
  const second = path.join(root, 'b.md');
  await fs.writeFile(first, body);
  await fs.writeFile(second, body);
  await fs.writeFile(
    path.join(root, DREAM_OPERATIONS_FILENAME),
    JSON.stringify({
      version: 1,
      delete: [],
      operations: [],
      archive: ['a.md', 'b.md'],
    }),
  );
  await expect(
    applyDreamOperations(
      root,
      new Map([
        ['a.md', { content: body }],
        ['b.md', { content: body }],
      ]),
      undefined,
      () => fs.writeFile(first, 'changed'),
      new Set(['a.md', 'b.md']),
    ),
  ).rejects.toThrow('Archive source changed');
  expect(await fs.readFile(first, 'utf8')).toBe('changed');
  expect(await fs.readFile(second, 'utf8')).toBe(body);
  expect(await fs.readdir(path.join(root, 'archive'))).toEqual([]);
});
it('keeps the backup when the source vanishes before unlink', async () => {
  const file = path.join(root, 'old.md');
  await fs.writeFile(file, body);
  await fs.writeFile(
    path.join(root, DREAM_OPERATIONS_FILENAME),
    JSON.stringify({
      version: 1,
      delete: [],
      operations: [],
      archive: ['old.md'],
    }),
  );
  await expect(
    applyDreamOperations(
      root,
      new Map([['old.md', { content: body }]]),
      undefined,
      () => fs.unlink(file),
      new Set(['old.md']),
    ),
  ).rejects.toThrow();
  expect(await fs.readFile(path.join(root, 'archive', 'old.md'), 'utf8')).toBe(
    body,
  );
});
it.each(['removed', 'corrupt'])(
  'keeps the source when the backup is %s',
  async (kind) => {
    const file = path.join(root, 'old.md');
    const backup = path.join(root, 'archive', 'old.md');
    await fs.writeFile(file, body);
    await fs.writeFile(
      path.join(root, DREAM_OPERATIONS_FILENAME),
      JSON.stringify({
        version: 1,
        delete: [],
        operations: [],
        archive: ['old.md'],
      }),
    );
    await expect(
      applyDreamOperations(
        root,
        new Map([['old.md', { content: body }]]),
        undefined,
        () =>
          kind === 'removed'
            ? fs.unlink(backup)
            : fs.writeFile(backup, 'corrupt'),
        new Set(['old.md']),
      ),
    ).rejects.toThrow();
    expect(await fs.readFile(file, 'utf8')).toBe(body);
  },
);
it.each(['collision', 'link', 'changed', 'ineligible'])(
  'archives safely: %s',
  async (kind) => {
    const file = path.join(root, 'old.md');
    await fs.writeFile(file, body);
    const dir = path.join(root, 'archive');
    if (kind === 'link') await fs.symlink(base, dir, 'dir');
    else await fs.mkdir(dir);
    if (kind === 'collision')
      await fs.writeFile(path.join(dir, 'old.md'), 'prior');
    await fs.writeFile(
      path.join(root, DREAM_OPERATIONS_FILENAME),
      JSON.stringify({
        version: 1,
        delete: [],
        operations: [],
        archive: ['old.md'],
      }),
    );
    const run = applyDreamOperations(
      root,
      new Map([['old.md', { content: body }]]),
      undefined,
      kind === 'changed' ? () => fs.writeFile(file, 'changed') : undefined,
      kind === 'ineligible' ? undefined : new Set(['old.md']),
    );
    if (kind === 'collision') {
      await run;
      expect(await fs.readFile(path.join(dir, 'old.md'), 'utf8')).toBe('prior');
      const saved = (await fs.readdir(dir)).find((k) => k !== 'old.md')!;
      expect(await fs.readFile(path.join(dir, saved), 'utf8')).toBe(body);
      expect(
        (await scanAutoMemoryIndexDocumentsFromRoot(root, 'user')).docs,
      ).toHaveLength(0);
    } else {
      await expect(run).rejects.toThrow();
      expect(await fs.readFile(file, 'utf8')).toBe(
        kind === 'changed' ? 'changed' : body,
      );
      if (kind === 'changed') expect(await fs.readdir(dir)).toEqual([]);
      await expect(fs.stat(path.join(base, 'old.md'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    }
  },
);
