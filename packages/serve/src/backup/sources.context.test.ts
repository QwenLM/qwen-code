/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import nodeFs from 'node:fs';
import {
  mkdtemp,
  mkdir,
  open,
  realpath,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openNoFollow } from '@qwen-code/qwen-code-core/noFollowOpen';
import { streamBackupFiles } from './sources.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, open: vi.fn(fs.open) };
});

vi.mock('@qwen-code/qwen-code-core/noFollowOpen', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/qwen-code-core/noFollowOpen')
    >();
  return { ...actual, openNoFollow: vi.fn(actual.openNoFollow) };
});

const realNodeFsOpen = nodeFs.promises.open;

let base: string;
let qwenHome: string;
let runtimeRoot: string;
const sessionId = 'a1b2c3d4-0000-4000-8000-000000000000';
const line = `${JSON.stringify({ sessionId, uuid: 'u1', parentUuid: null, timestamp: '2026-01-01T00:00:00.000Z', cwd: '/work', version: '1', type: 'user' })}\n`;
const transcript = `projects/demo/chats/${sessionId}.jsonl`;

beforeEach(async () => {
  nodeFs.promises.open = open;
  base = await mkdtemp(join(await realpath(tmpdir()), 'backup-context-'));
  qwenHome = join(base, 'home');
  runtimeRoot = join(base, 'runtime');
  await mkdir(qwenHome);
  await mkdir(join(runtimeRoot, 'memories'), { recursive: true });
});

afterEach(async () => {
  nodeFs.promises.open = realNodeFsOpen;
  vi.mocked(open).mockReset();
  vi.mocked(openNoFollow).mockClear();
  await rm(base, { recursive: true, force: true });
});

async function put(root: string, path: string, data = '') {
  const target = join(root, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, data);
  return target;
}

async function collect(contextFileNames?: string[]) {
  const files = [];
  for await (const { path, source, chunks } of streamBackupFiles({
    qwenHome,
    runtimeRoot,
    contextFileNames,
  })) {
    const bufs: Buffer[] = [];
    for await (const chunk of chunks) bufs.push(Buffer.from(chunk));
    files.push({ source, path, data: Buffer.concat(bufs) });
  }
  return files;
}

async function withSessions() {
  const files = [];
  for await (const { path, source, size, chunks } of streamBackupFiles({
    qwenHome,
    runtimeRoot,
    includeSessions: true,
  })) {
    const bufs: Buffer[] = [];
    for await (const chunk of chunks) bufs.push(Buffer.from(chunk));
    expect(bufs.reduce((n, b) => n + b.length, 0)).toBe(size);
    files.push({ source, path, data: Buffer.concat(bufs) });
  }
  return files;
}

it('collects default AGENTS.md from qwenHome when QWEN.md is absent', async () => {
  await put(qwenHome, 'AGENTS.md', 'default agents body');
  await put(runtimeRoot, 'memories/topic.md', 'memory');
  const files = await withSessions();
  expect(files.map((f) => [f.source, f.path])).toEqual([
    ['global', 'AGENTS.md'],
    ['user-memory', 'memories/topic.md'],
  ]);
  expect(files[0].data.toString()).toBe('default agents body');
});

it('rejects loss of the next global context while streaming the first', async () => {
  await put(qwenHome, 'QWEN.md', 'first');
  const second = await put(qwenHome, 'AGENTS.md', 'second');
  async function consume() {
    for await (const file of streamBackupFiles({ qwenHome, runtimeRoot })) {
      if (file.path === 'QWEN.md') await unlink(second);
      for await (const chunk of file.chunks) void chunk;
    }
  }
  await expect(consume()).rejects.toMatchObject({ code: 'ENOENT' });
});

it('rejects a global context link redirected while its file is being copied', async () => {
  const link = join(qwenHome, 'QWEN.md');
  const first = await put(base, 'first.md', 'original');
  const second = await put(base, 'second.md', 'replacement');
  await symlink(first, link);
  async function consume() {
    for await (const file of streamBackupFiles({ qwenHome, runtimeRoot })) {
      await unlink(link);
      await symlink(second, link);
      for await (const chunk of file.chunks) void chunk;
    }
  }
  await expect(consume()).rejects.toThrow('Backup source path changed');
});

it.each(['', '\n', `${line.trimEnd().slice(0, -5)}`])(
  'omits transcripts with no complete records (#%#) without failing healthy data',
  async (emptyLike) => {
    await put(runtimeRoot, transcript, line);
    const emptyPath = `projects/demo/chats/${'e'.repeat(32)}.jsonl`;
    await put(runtimeRoot, emptyPath, emptyLike);
    const files = await withSessions();
    expect(files).toEqual([
      { source: 'sessions', path: transcript, data: Buffer.from(line) },
    ]);
  },
);

it('rejects growth in a memory file during copy instead of allowing growth like sessions', async () => {
  const target = await put(runtimeRoot, 'memories/topic.md', 'hello');
  const fs =
    await vi.importActual<typeof import('node:fs/promises')>(
      'node:fs/promises',
    );
  vi.mocked(open).mockImplementation(async (...args) => {
    const file = await fs.open(...args);
    if (String(args[0]) === target) {
      const stat = file.stat.bind(file);
      vi.spyOn(file, 'stat')
        .mockImplementationOnce(() => stat({ bigint: true }))
        .mockImplementationOnce(async () => {
          await fs.appendFile(target, ' extra');
          return stat({ bigint: true });
        });
    }
    return file;
  });
  await expect(collect()).rejects.toThrow('Backup source changed');
});

it('collects only bare .md global context names, case-insensitively', async () => {
  await put(qwenHome, 'QWEN.MD', 'upper');
  await put(qwenHome, 'CONTEXT.txt', 'txt');
  await put(qwenHome, 'AGENTS', 'noext');
  await put(qwenHome, '.ctx.md', 'dot');
  await put(runtimeRoot, 'memories/topic.md', 'memory');
  const files = await collect(['QWEN.MD', 'CONTEXT.txt', 'AGENTS', '.ctx.md']);
  expect(files.map((f) => [f.source, f.path])).toEqual([
    ['global', 'QWEN.MD'],
    ['user-memory', 'memories/topic.md'],
  ]);
  expect(files[0].data.toString()).toBe('upper');
});

it('collects all configured context names without a 16-name cap', async () => {
  const names = Array.from({ length: 17 }, (_, i) => `c${i + 1}.md`);
  for (const name of names) await put(qwenHome, name, `body-${name}`);
  await put(runtimeRoot, 'memories/topic.md', 'memory');
  const files = await collect(names);
  expect(files.filter((f) => f.source === 'global').map((f) => f.path)).toEqual(
    names,
  );
});

it('opens every source through core openNoFollow with nonBlocking', async () => {
  await put(qwenHome, 'QWEN.md', 'ctx');
  await put(runtimeRoot, 'memories/topic.md', 'mem');
  const files = await collect();
  expect(files).toHaveLength(2);
  expect(vi.mocked(openNoFollow)).toHaveBeenCalledWith(
    join(qwenHome, 'QWEN.md'),
    { nonBlocking: true },
  );
  expect(vi.mocked(openNoFollow)).toHaveBeenCalledWith(
    join(runtimeRoot, 'memories/topic.md'),
    { nonBlocking: true },
  );
});
