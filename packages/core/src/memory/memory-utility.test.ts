/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import {
  MemoryUsageRecorder,
  readMemoryUsage,
  flushMemoryUsage,
} from './usage-ledger.js';
import { getUserAutoMemoryRoot, getAutoMemoryRoot } from './paths.js';
import { scanAutoMemoryIndexDocumentsFromRoot } from './structured-scan.js';
import { rebuildUserAutoMemoryIndex } from './indexer.js';
import { planUserBatch } from './dream-batch-planner.js';
import {
  applyDreamOperations,
  DREAM_OPERATIONS_FILENAME,
} from './dream-operations.js';
import { executeSearchMemory } from './search-memory.js';

let base: string;
let root: string;
const config = {
  getProjectRoot: () => base,
  getAutoMemoryPrompt: () => 'enabled',
} as unknown as Config;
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
  await flushMemoryUsage();
  vi.unstubAllEnvs();
  await fs.rm(base, { recursive: true, force: true });
});
it('merges reads per turn independently from committed exposure and skips maintenance', async () => {
  const file = path.join(root, 'old.md');
  const a = new MemoryUsageRecorder();
  const b = new MemoryUsageRecorder();
  a.record(config, file, 'read');
  a.record(config, file, 'read');
  a.record(config, file, 'surfaced');
  const first = flushMemoryUsage();
  b.record(config, file, 'read');
  a.beginTurn();
  a.record(config, file, 'read');
  a.record(
    { ...config, getAutoMemoryPrompt: () => '' } as Config,
    path.join(root, 'ignored.md'),
    'read',
  );
  for (const key of ['archive/test.md', 'MEMORY.md', '../team/file.md'])
    a.record(config, path.join(root, key), 'read');
  await Promise.all([first, flushMemoryUsage()]);
  const { entries } = await readMemoryUsage(root);
  expect([...entries.keys()]).toEqual(['old.md']);
  expect(entries.get('old.md')).toMatchObject({
    readCount: 3,
    surfacedCount: 1,
  });
  const project = getAutoMemoryRoot(base);
  await fs.mkdir(project, { recursive: true });
  a.record(config, path.join(project, 'old.md'), 'read');
  expect(
    (await readMemoryUsage(project)).entries.get('old.md')?.readCount,
  ).toBe(1);
});
it('does not follow a linked ledger and recovers malformed JSON', async () => {
  const ledger = path.join(base, 'user-memory-usage.json');
  const target = path.join(base, 'sentinel');
  await fs.writeFile(target, 'outside');
  await fs.symlink(target, ledger);
  const r = new MemoryUsageRecorder();
  r.record(config, path.join(root, 'x.md'), 'read');
  await flushMemoryUsage();
  expect(await fs.readFile(target, 'utf8')).toBe('outside');
  expect((await fs.lstat(ledger)).isSymbolicLink()).toBe(true);
  await fs.unlink(ledger);
  await fs.writeFile(ledger, '{');
  r.beginTurn();
  r.record(config, path.join(root, 'x.md'), 'read');
  expect((await readMemoryUsage(root)).entries.size).toBe(1);
  expect((await fs.readdir(base)).some((x) => x.endsWith('.corrupted'))).toBe(
    true,
  );
});
it('keeps explicitly fetched old files and recent topics after both budgets', async () => {
  const old = path.join(root, 'old.md');
  await fs.writeFile(old, body);
  await fs.utimes(old, 1, 1);
  await Promise.all(
    Array.from({ length: 260 }, async (_, i) => {
      const name = path.join(root, `fresh-${i}.md`);
      await fs.writeFile(name, body);
      await fs.utimes(name, Date.now() / 1000 - i, Date.now() / 1000 - i);
    }),
  );
  const scan = () => scanAutoMemoryIndexDocumentsFromRoot(root, 'user');
  expect((await scan()).omitted.some((x) => x.relativePath === 'old.md')).toBe(
    true,
  );
  const r = new MemoryUsageRecorder();
  const onBodyRead = vi.fn((file: string) => r.record(config, file, 'read'));
  const options = { projectRoot: base, onBodyRead };
  await executeSearchMemory({ mode: 'explore', scopes: ['user'] }, options);
  expect(onBodyRead).not.toHaveBeenCalled();
  await executeSearchMemory(
    { mode: 'fetch', refs: ['user:old.md', 'user:missing.md'] },
    options,
  );
  expect(onBodyRead).toHaveBeenCalledExactlyOnceWith(old);
  const index = await rebuildUserAutoMemoryIndex();
  expect(index.split('> WARNING')[0]).toContain('(old.md)');
  expect(index).toContain('61 of 261');
  for (let i = 0; i < 30; i++) expect(index).toContain(`(fresh-${i}.md)`);
});
it('rotates a bounded backlog after observation, protects pinned, active and surfaced files', () => {
  const doc = { valid: true, content: 'text', mtimeMs: 1, keywordCount: 2 };
  const snapshot = new Map<string, typeof doc>(
    Array.from({ length: 1300 }, (_, i) => [`${i}.md`, doc] as const),
  );
  snapshot.set('pinned/a.md', doc);
  const now = Date.now();
  const entries = new Map([
    [
      '0.md',
      { readCount: 1, lastReadAt: now, surfacedCount: 0, lastSurfacedAt: 0 },
    ],
    [
      '1.md',
      { readCount: 0, lastReadAt: 0, surfacedCount: 1, lastSurfacedAt: now },
    ],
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
it('requeues a contended batch exactly once alongside fresh reads', async () => {
  const lockfile = (await import('proper-lockfile')).default;
  const spy = vi
    .spyOn(lockfile, 'lock')
    .mockRejectedValueOnce(
      Object.assign(new Error('busy'), { code: 'ELOCKED' }),
    );
  const r = new MemoryUsageRecorder();
  const file = path.join(root, 'old.md');
  try {
    r.record(config, file, 'read');
    const writing = flushMemoryUsage();
    r.beginTurn();
    r.record(config, file, 'read');
    await writing;
    expect(spy).toHaveBeenCalledTimes(1);
  } finally {
    spy.mockRestore();
  }
  await flushMemoryUsage();
  await flushMemoryUsage();
  expect((await readMemoryUsage(root)).entries.get('old.md')?.readCount).toBe(
    2,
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
it('records usage when a user memory root is symlinked and accessed via realpath', async () => {
  const realStore = path.join(base, 'dotfiles-memories');
  await fs.mkdir(realStore, { recursive: true });
  await fs.rm(root, { recursive: true, force: true });
  await fs.symlink(realStore, root, 'dir');
  const realFile = path.join(realStore, 'rule.md');
  await fs.writeFile(realFile, body);
  const r = new MemoryUsageRecorder();
  r.record(config, realFile, 'read');
  r.record(config, path.join(root, 'rule.md'), 'read');
  expect((await readMemoryUsage(root)).entries.get('rule.md')?.readCount).toBe(
    1,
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
      await expect(fs.stat(path.join(base, 'old.md'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    }
  },
);
